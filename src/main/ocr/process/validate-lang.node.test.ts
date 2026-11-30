// The trial of an unverified language file (validate-lang.ts), tier 0: every rule that decides it,
// over the REAL loader (tess-core.ts) with a scripted core, so the shapes the real core can't be
// made to show on demand are covered: output on stderr, hOCR that does not parse, an allocation
// failure, an abort, a glue exit, a core that does not load. The real core runs in tier 1
// (validate-lang.ocr.test.ts).

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import type { TessFactory } from '../../../shared/ocr/engine/tess-core'
import { fakeTraineddata } from '../../../shared/ocr/test-utils/fake-traineddata'
import { validateLanguage, type TrialEngine } from './validate-lang'

const EMPTY_WASM = new WebAssembly.Module(
  new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
)

const OK_HOCR =
  "<div class='ocr_page' id='page_1' title='image \"\"; bbox 0 0 620 122; ppageno 0; scan_res 300 300'></div>"

interface Script {
  initRc?: number
  recognizeRc?: number
  hocr?: string
  stderr?: { during: 'Init' | 'Recognize'; lines: string[] }
  /** What Recognize throws. */
  throws?: unknown
  /** SetImageFile reports that no 8-bit image was set. */
  imageRejected?: boolean
}

/** A core whose API follows `script` (the surface tess-core.ts drives, nothing more). */
function core(script: Script): { engine: TrialEngine; calls: string[] } {
  const calls: string[] = []
  const factory: TessFactory = async (o) => {
    await new Promise<void>((resolve) => {
      o.instantiateWasm({}, () => resolve())
    })
    const print = (during: 'Init' | 'Recognize'): void => {
      if (script.stderr?.during === during) script.stderr.lines.forEach((l) => o.printErr(l))
    }
    return {
      FS: { mkdir: () => {}, writeFile: () => {}, unlink: () => {} },
      TessBaseAPI: class {
        SetVariable(): boolean {
          return true
        }
        Init(_path: string, langs: string): number {
          calls.push(`Init ${langs}`)
          print('Init')
          return script.initRc ?? 0
        }
        SetImageFile(): boolean {
          return script.imageRejected !== true
        }
        Recognize(): number {
          calls.push('Recognize')
          print('Recognize')
          if (script.throws) throw script.throws
          return script.recognizeRc ?? 0
        }
        GetHOCRText(): string {
          return script.hocr ?? OK_HOCR
        }
        // A trial never lays a page out: the calls would show up in `calls`.
        AnalyseLayout(): number {
          calls.push('AnalyseLayout')
          return -1
        }
        LayoutValue(): number {
          calls.push('LayoutValue')
          return -1
        }
        End(): void {
          calls.push('End')
        }
      }
    }
  }
  return {
    calls,
    engine: { compileCore: async () => EMPTY_WASM, loadGlue: () => factory }
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'pdfx-trial-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
afterEach(() => {
  ;(process as { exitCode?: number }).exitCode = undefined
})

const FILE = fakeTraineddata([17, 18, 21, 22, 23], 300)

function trial(engine: TrialEngine, bytes: Uint8Array = FILE): ReturnType<typeof validateLanguage> {
  const path = join(tmp, 'staged.part')
  writeFileSync(path, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return validateLanguage(
    { validateLang: { code: 'qab_cdef', path, bytes: bytes.length, sha256, ocrCore: tmp } },
    engine
  )
}

describe('what decides the trial', () => {
  it('passes: Init 0, Recognize 0, hOCR that parses, nothing on stderr; the engine is ended', async () => {
    const { engine, calls } = core({})
    expect(await trial(engine)).toEqual({ ok: true })
    expect(calls).toEqual(['Init qab_cdef', 'Recognize', 'End'])
  })

  it('one line on stderr refuses it, in Init or in Recognize, however well the rest went', async () => {
    for (const during of ['Init', 'Recognize'] as const) {
      const { engine } = core({ stderr: { during, lines: ['Warning: something odd'] } })
      expect(await trial(engine), during).toEqual({ ok: false, reason: 'stderr' })
    }
  })

  it('hOCR that does not parse refuses it', async () => {
    const { engine } = core({ hocr: '<div class="ocr_page"><script>alert(1)</script>' })
    expect(await trial(engine)).toEqual({ ok: false, reason: 'parse' })
  })

  it('Init and Recognize failures, out of memory and aborts are told apart', async () => {
    const abort = new WebAssembly.RuntimeError('Aborted(native code called abort())')
    const cases: Array<[string, Script]> = [
      ['init', { initRc: -1 }],
      ['recognize', { imageRejected: true }],
      ['recognize', { hocr: '' }],
      // The loader takes any non-zero Recognize for out of memory (PR0b); so does the trial.
      ['oom', { recognizeRc: -1 }],
      [
        'oom',
        {
          hocr: '',
          stderr: {
            during: 'Recognize',
            lines: ['Error in pixCreateNoInit: pixdata_malloc fail for data']
          }
        }
      ],
      ['abort', { throws: abort }],
      ['abort', { throws: { name: 'ExitStatus', message: 'exit(7)', status: 7 } }]
    ]
    for (const [reason, script] of cases)
      expect(await trial(core(script).engine), reason).toEqual({ ok: false, reason })
  })

  it('a core that does not load is "engine" (not the file’s fault)', async () => {
    const { engine } = core({})
    const broken = (): never => {
      throw new Error('core: SHA-256 mismatch')
    }
    for (const e of [
      { ...engine, compileCore: async () => broken() },
      { ...engine, loadGlue: broken }
    ])
      expect(await trial(e)).toEqual({ ok: false, reason: 'engine' })
  })

  it('a file the table of contents refuses never reaches the engine', async () => {
    const { engine, calls } = core({})
    for (const [reason, bytes] of [
      ['has-config', fakeTraineddata([0, 17], 300)],
      ['no-lstm', fakeTraineddata([1, 2, 3], 300)],
      ['not-traineddata', new Uint8Array([0x1f, 0x8b, 8, 0])]
    ] as const)
      expect(await trial(engine, bytes), reason).toEqual({ ok: false, reason })
    expect(calls).toEqual([])
  })
})
