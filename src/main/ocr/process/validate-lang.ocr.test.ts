// Tier 1 (DESIGN.md D6 follow-up): the trial an unverified language file must pass before it is
// installed (validate-lang.ts), run on the REAL core (the vendored files, manifest-checked) with
// fixtures made here from the bundled eng model; no binary is checked in.
// - eng with one byte of its version string changed: unknown to every hash, but a working model:
//   Init 0, one Recognize of the trial strip 0, the hOCR (carrying the user code as its `lang`)
//   parses, no stderr → accepted.
// - eng truncated, random bytes, a bare header, eng with its LSTM model overwritten, eng with an
//   embedded lang.config: refused, without the engine printing anything first where the table of
//   contents already says no. With that lang.config cut out, as main does first, it is accepted.

import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'

import {
  readTessdataToc,
  stripLangConfig,
  TESSDATA_LSTM
} from '../../../shared/ocr/tessdata-header'
import { REPO_ROOT } from '../test-utils/engine-harness'
import { ENGINE_CORE, ENGINE_DATA } from './engine-manifest'
import { trialStrip, validateLanguage } from './validate-lang'

const OCR_CORE = dirname(join(REPO_ROOT, ENGINE_CORE.wasm.source))
const ENG = new Uint8Array(gunzipSync(readFileSync(join(REPO_ROOT, ENGINE_DATA.eng.source))))
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
const tmp = mkdtempSync(join(tmpdir(), 'pdfx-validate-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

async function trial(name: string, bytes: Uint8Array, code = 'qab_cdef') {
  const path = join(tmp, `${name}.part`)
  writeFileSync(path, bytes)
  return validateLanguage({
    validateLang: { code, path, bytes: bytes.length, sha256: sha(bytes), ocrCore: OCR_CORE }
  })
}

function component(bytes: Uint8Array, index: number): [number, number] {
  const toc = readTessdataToc(bytes)
  if ('problem' in toc) throw new Error(toc.problem)
  const c = toc.components.get(index)
  if (!c) throw new Error(`no component ${index}`)
  return c
}

describe('the trial of an unverified language file (real core)', () => {
  it('the trial strip is real-looking text', () => {
    const s = trialStrip()
    expect(s.width * s.height).toBe(s.data.length)
    const ink = s.data.reduce((n, v) => n + (v === 0 ? 1 : 0), 0)
    expect(ink / s.data.length).toBeGreaterThan(0.05)
  })

  it('accepts a working model PDFx has no hash for (eng with its version string edited)', async () => {
    const edited = new Uint8Array(ENG)
    const [start, end] = component(edited, 23) // VERSION
    expect(end - start).toBeGreaterThan(3)
    edited[start] = edited[start] === 0x34 ? 0x35 : 0x34
    expect(sha(edited)).not.toBe(ENGINE_DATA.eng.rawSha256)
    expect(await trial('edited', edited)).toEqual({ ok: true })
  }, 60_000)

  it('refuses files that are not working LSTM models', async () => {
    const cases: Array<[string, Uint8Array]> = [
      ['truncated', ENG.slice(0, Math.floor(ENG.length * 0.6))],
      ['random', Uint8Array.from({ length: 1 << 20 }, (_, i) => (i * 2654435761) >>> 24)],
      ['header', ENG.slice(0, 256)]
    ]
    for (const [name, bytes] of cases) {
      const r = await trial(name, bytes)
      expect(r, name).toEqual({ ok: false, reason: 'not-traineddata' })
    }
    // A valid table of contents with a destroyed LSTM model: the engine itself must say no.
    const broken = new Uint8Array(ENG)
    const [ls, le] = component(broken, TESSDATA_LSTM)
    broken.fill(0xff, ls, Math.min(le, ls + 4096))
    const r = await trial('broken-lstm', broken)
    expect(r).toEqual({ ok: false, reason: 'init' })
  }, 120_000)

  it('refuses an embedded lang.config and a mismatching file before the engine sees it', async () => {
    // Prepend a lang.config component (index 0) by rebuilding the table of contents.
    const toc = readTessdataToc(ENG)
    if ('problem' in toc) throw new Error(toc.problem)
    const config = new TextEncoder().encode('tessedit_write_images 1\n')
    const n = 24
    const header = 4 + 8 * n
    const parts: Array<[number, Uint8Array]> = [[0, config]]
    for (const [i, [s, e]] of [...toc.components].sort((a, b) => a[0] - b[0]))
      parts.push([i, ENG.slice(s, e)])
    const total = header + parts.reduce((t, [, b]) => t + b.length, 0)
    const out = new Uint8Array(total)
    const view = new DataView(out.buffer)
    view.setInt32(0, n, true)
    for (let i = 0; i < n; i++) view.setBigInt64(4 + 8 * i, -1n, true)
    let off = header
    for (const [i, b] of parts) {
      view.setBigInt64(4 + 8 * i, BigInt(off), true)
      out.set(b, off)
      off += b.length
    }
    expect(await trial('config', out)).toEqual({ ok: false, reason: 'has-config' })
    // What main stages instead: every other component byte for byte, and a working model again.
    const stripped = stripLangConfig(out)
    if ('problem' in stripped) throw new Error(stripped.problem)
    const at = (b: Uint8Array, i: number): string => sha(b.slice(...component(b, i)))
    for (const i of toc.components.keys()) expect(at(stripped.bytes, i), `${i}`).toBe(at(ENG, i))
    expect(await trial('stripped', stripped.bytes)).toEqual({ ok: true })

    const path = join(tmp, 'swapped.part')
    writeFileSync(path, ENG)
    expect(
      await validateLanguage({
        validateLang: {
          code: 'qab_cdef',
          path,
          bytes: ENG.length,
          sha256: '0'.repeat(64),
          ocrCore: OCR_CORE
        }
      })
    ).toEqual({ ok: false, reason: 'mismatch' })
    expect(await validateLanguage({ validateLang: { code: 'eng' } })).toEqual({
      ok: false,
      reason: 'bad-request'
    })
  }, 60_000)
})
