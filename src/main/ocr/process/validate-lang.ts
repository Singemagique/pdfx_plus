// The trial of a language file PDFx cannot verify by hash (Install from file…, DESIGN.md D6 follow-
// up). Runs in a SEPARATE, short-lived "pdfx-ocr-validate" utility process that main forks with
// OCR_VALIDATE_ARG (index.ts), never in main and never in the OCR session's own process: whatever
// the file does to the engine (an abort, an out-of-memory, a V8 fatal error that takes the whole
// process down) ends this process only. The session's jobs, its respawn budget and its concurrency
// never see it, and main kills this process after the answer or a timeout.
//
// The trial, in order (any failure ends it): the file has exactly the size and SHA-256 main staged;
// its table of contents is a traineddata with an LSTM model and no embedded lang.config; the
// SHA-checked core loads; Init returns 0; one Recognize of a small built-in text strip returns 0;
// the hOCR it produced parses; and the engine printed nothing on stderr throughout. (Main cut any
// lang.config out before it staged the file; a file that still has one was not staged by it.) The
// no-network tripwire is installed in this realm as in every OCR realm.

import {
  createTess,
  fullPageParams,
  TessError,
  type TessFactory
} from '../../../shared/ocr/engine/tess-core'
import type { GrayImage } from '../../../shared/ocr/engine/types'
import { parseHocr } from '../../../shared/ocr/hocr'
import {
  parseMainToValidate,
  type ValidateFailure,
  type ValidateToMain
} from '../../../shared/ocr/protocol'
import { checkUntrustedTraineddata } from '../../../shared/ocr/tessdata-header'
import { compileCore, isGzip, loadGlue, readVerified } from './engine-node'

// A 5×7 bitmap font for the trial strip: enough real-looking text for the layout analysis to find a
// line and the LSTM to run over it. Recognition quality does not matter, only that it runs.
const GLYPHS: Record<string, string[]> = {
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110']
}

/** The trial strip: "HELLO WORLD 123" in black on white, 6 px per font pixel (≈ 10 pt at 300 DPI). */
export function trialStrip(text = 'HELLO WORLD 123', scale = 6): GrayImage {
  const margin = 40
  const advance = 6 * scale
  const width = margin * 2 + text.length * advance
  const height = margin * 2 + 7 * scale
  const data = new Uint8Array(width * height).fill(255)
  for (let c = 0; c < text.length; c++) {
    const g = GLYPHS[text[c]]
    if (!g) continue
    for (let gy = 0; gy < 7; gy++)
      for (let gx = 0; gx < 5; gx++) {
        if (g[gy][gx] !== '1') continue
        for (let y = 0; y < scale; y++) {
          const row = (margin + gy * scale + y) * width
          const x0 = margin + c * advance + gx * scale
          data.fill(0, row + x0, row + x0 + scale)
        }
      }
  }
  return { width, height, data }
}

export interface ValidateDeps {
  post(msg: ValidateToMain): void
  tripwire(): number
  exit(code: number): void
}

const fail = (reason: ValidateFailure): { ok: false; reason: ValidateFailure } => ({
  ok: false,
  reason
})

/** Where the trial's engine comes from: the SHA-checked core (a scripted one in tests). */
export interface TrialEngine {
  compileCore(dir: string): Promise<WebAssembly.Module>
  loadGlue(dir: string): TessFactory
}

/** Run the trial for one `validateLang` message. Resolves with the answer; never rejects. */
export async function validateLanguage(
  data: unknown,
  engine: TrialEngine = { compileCore, loadGlue }
): Promise<{ ok: true } | { ok: false; reason: ValidateFailure }> {
  let req: ReturnType<typeof parseMainToValidate>['validateLang']
  try {
    req = parseMainToValidate(data).validateLang
  } catch {
    return fail('bad-request')
  }
  let raw: Uint8Array<ArrayBuffer>
  try {
    raw = await readVerified(req.path, { bytes: req.bytes, sha256: req.sha256 }, 'language file')
  } catch {
    return fail('mismatch')
  }
  // Stored raw by main; a gzip here was never staged by it.
  if (isGzip(raw)) return fail('not-traineddata')
  const problem = checkUntrustedTraineddata(raw)
  if (problem) return fail(problem)
  let factory: TessFactory
  let wasmModule: WebAssembly.Module
  try {
    wasmModule = await engine.compileCore(req.ocrCore)
    factory = engine.loadGlue(req.ocrCore)
  } catch {
    return fail('engine')
  }
  let stderr = 0
  let hocr: string
  try {
    const tess = await createTess(
      {
        factory,
        wasmModule,
        traineddata: { [req.code]: raw },
        stderr: () => {
          stderr++
        }
      },
      [req.code]
    )
    try {
      hocr = tess.recognize(trialStrip(), fullPageParams(300)).hocr
    } finally {
      tess.end()
    }
  } catch (e) {
    if (e instanceof TessError) {
      if (e.kind === 'oom') return fail('oom')
      if (e.kind === 'init') return fail('init')
      if (e.kind === 'abort' || e.kind === 'exit') return fail('abort')
    }
    return fail('recognize')
  }
  if (stderr > 0) return fail('stderr')
  try {
    parseHocr(hocr)
  } catch {
    return fail('parse')
  }
  return { ok: true }
}

/** The validate-mode entry: answer the first message, then exit (main kills it anyway). */
export function runValidator(
  parent: { on(event: 'message', listener: (e: { data: unknown }) => void): unknown },
  deps: ValidateDeps
): void {
  let started = false
  parent.on('message', (e) => {
    if (started) return
    started = true
    void validateLanguage(e.data)
      .catch(() => fail('recognize'))
      .then((r) => {
        deps.post({ validatedLang: { ...r, tripwire: deps.tripwire() } })
        // Give the message a moment to leave before the process goes.
        setTimeout(() => deps.exit(0), 100)
      })
  })
}
