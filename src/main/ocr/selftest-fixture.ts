// The packaged self-test's pages (`pdfx --ocr-selftest`, DESIGN.md §3.9.3 tier 1c), each a synth
// preset (seed 1) as its image-only scanned PDF, with the exact packed result the pipeline must
// produce from it: `clean300`, and (1.1.5) `selftest-dense`, a small page dense enough for its pass
// to be split into units, so the packaged app's threads must share its pixels and read them apart.
// Both are written by `yarn ocr:record` (selftest.ocr.test.ts), which runs these very pages through
// the real coordinator and threads under Node; the packaged app (Electron's Node) must reproduce the
// digests exactly, which catches the glue or the JS pipeline drifting between runtimes.

import clean from './selftest-clean300.json'
import dense from './selftest-dense.json'

export interface SelftestFixture {
  preset: string
  seed: number
  /** The scanned PDF, base64. */
  pdfBase64: string
  /** The page frame (pt) and the DPI it is recognised at. */
  page: { width: number; height: number }
  dpi: number
  langs: string[]
  expected: {
    status: string
    words: number
    /** Units its passes are split into (0: read whole). */
    units: number
    /** SHA-256 of the packed page's arrays and text (`packedDigest`). */
    digest: string
    /** The recognised copy text (our own MIT sample text). */
    text: string
  }
}

export const SELFTEST: SelftestFixture = clean as SelftestFixture
export const SELFTEST_DENSE: SelftestFixture = dense as SelftestFixture

export function selftestPdf(f: SelftestFixture = SELFTEST): Uint8Array {
  return Uint8Array.from(Buffer.from(f.pdfBase64, 'base64'))
}
