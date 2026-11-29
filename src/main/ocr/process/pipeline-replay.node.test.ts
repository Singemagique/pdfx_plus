// Tier 0 (DESIGN.md §3.9.3): the PR6 pipeline replayed without the engine. Each recorded tier-1
// page (pipeline-cache.ts) runs through the same harness as tier 1 (PDFium triage, triage DPI,
// PDFium raster, preprocessing, orientation, deskew, the pass plan, the adaptive re-render,
// mapping) with a recognizer that answers from the recording and checks every call asks for
// exactly the recorded input (parameters, size and pixels). So a change to any engine-free step
// fails here, deterministically, and the outcome (orientation, skew, kept pass, words) must be the
// recorded one.

import { describe, expect, it } from 'vitest'

import { copyFidelity } from '../../../shared/ocr/test-utils/metrics'
import { loadNodeSynthDeps } from '../../../shared/ocr/test-utils/node-deps'
import { copyText, scorePage } from '../../../shared/ocr/test-utils/ocr-eval'
import '../../../shared/ocr/test-utils/quality-presets'
import { synthesize, type SynthGt } from '../../../shared/ocr/test-utils/synth'
import { pageHarness, type PageRun } from '../test-utils/page-harness'
import {
  decodeHocr,
  readPipelineEntryById,
  replayRecognizer,
  type PipelineEntry
} from '../test-utils/pipeline-cache'

/** Dense tier-1 pages recorded both split and whole (pipeline.ocr.test.ts `-whole` specs). */
const UNIT_AB = ['smallprint6pt-letter', 'twocol-letter7', 'changebar-letter6', 'rules-letter7']

const REPLAYED = [
  'clean300',
  'skew2',
  'rot180page',
  'rot90page',
  'noise',
  'photoLike',
  // PR11 review: a photo on a white Letter page is normalised in its own box (photoRegion).
  'photoLike-fit-letter',
  'border-scan',
  'smallprint6pt',
  'smallprint6pt-fax',
  'numbers-table',
  // PR6 review: the band on the text, the quarter-turn band test, a turn with a skew, the prior.
  'rot180-short-letter',
  'rot180-logo',
  'receipt90',
  'rot90-skew2',
  'rot180page-edit180',
  // 1.1.5 units: split pages (and a dense page laid out but read whole), each beside its 1.1.4 read.
  ...UNIT_AB.flatMap((id) => [id, `${id}-whole`])
]

type Replayed = { run: PageRun; gt: SynthGt; entry: PipelineEntry }
const replays = new Map<string, Promise<Replayed>>()

/** Replay one recorded page through the harness, once (the A/B gates read the same replays). */
function replay(id: string): Promise<Replayed> {
  let p = replays.get(id)
  if (!p) replays.set(id, (p = replayPage(id)))
  return p
}

async function replayPage(id: string): Promise<Replayed> {
  const entry = readPipelineEntryById(id)
  const deps = await loadNodeSynthDeps()
  const r = await synthesize({ preset: entry.spec.preset, seed: entry.spec.seed }, deps)
  const rec = replayRecognizer(entry)
  const harness = await pageHarness(rec)
  const run = await harness.run(r.pdfBytes, r.gt.page, {
    langs: entry.spec.langs,
    ...(entry.spec.noUnits ? { noUnits: true } : {}),
    ...(entry.spec.editRotation ? { editRotation: entry.spec.editRotation } : {})
  })
  expect(rec.remaining()).toBe(0)
  return { run, gt: r.gt, entry }
}

describe('the PR6 pipeline replays its recordings exactly', () => {
  it.each(REPLAYED)(
    '%s',
    async (id) => {
      const { run, entry } = await replay(id)
      expect({
        orientation: run.page.orientation,
        skewDeg: run.page.skewDeg,
        kept: run.kept,
        keptDpi: run.raster.dpi,
        words: run.page.lines.reduce((n, l) => n + l.words.length, 0)
      }).toEqual(entry.outcome)
      expect([run.firstRaster.width, run.firstRaster.height, run.firstRaster.dpi]).toEqual([
        entry.firstRaster.width,
        entry.firstRaster.height,
        entry.firstRaster.dpi
      ])
    },
    60_000
  )
})

// The units A/B gates (1.1.5), on the recordings: each dense page split into units must read at
// least as well as the same page read whole on the 1.1.4 path (recorded beside it, record-only in
// tier 1): Find recall not lower, CER at most +0.0005, median IoU at most −0.005 lower, no joins
// or double newlines. A dense page that refuses to split must come out exactly as read whole: its
// "Recognize reusing the layout" gives the 1.1.4 pass 1's hOCR byte for byte.
const AB_TOLERANCE = { cer: 0.0005, iou: 0.005 } as const

describe('units A/B: split pages read at least as well as read whole', () => {
  it.each(UNIT_AB)(
    '%s',
    async (id) => {
      const split = await replay(id)
      const whole = await replay(`${id}-whole`)
      const score = async (x: { run: PageRun; gt: SynthGt }) => ({
        ...(await scorePage(x.run.page, x.gt)),
        fid: copyFidelity(
          x.gt.lines.map((l) => l.text.split(' ')),
          copyText(x.run.page)
        )
      })
      const a = await score(split)
      const b = await score(whole)
      expect(a.recall).toBeGreaterThanOrEqual(b.recall)
      expect(a.cer).toBeLessThanOrEqual(b.cer + AB_TOLERANCE.cer)
      expect(a.medianIou ?? 0).toBeGreaterThanOrEqual((b.medianIou ?? 0) - AB_TOLERANCE.iou)
      expect([a.fid.joins, a.fid.doubleNewlinesWithinLine]).toEqual([0, 0])
      const kinds = split.entry.recognitions.map((r) => r.kind ?? 'recognize')
      if (kinds.includes('laid-out')) {
        // Read whole after the layout: the very hOCR of the 1.1.4 read.
        const laidOut = split.entry.recognitions.find((r) => r.kind === 'laid-out')!
        const pass1 = whole.entry.recognitions.find((r) => r.id === 'pass1')!
        expect(decodeHocr(laidOut)).toBe(decodeHocr(pass1))
        expect(split.run.page).toEqual(whole.run.page)
      } else expect(split.entry.recognitions.some((r) => r.id.includes('#u'))).toBe(true)
    },
    120_000
  )
})
