// A dense pass split into units (recognize-core.ts + unit-plan.ts) with a scripted engine: when a
// pass is laid out at all, the units the driver gets, their merge back into the copy, the
// "Recognize reusing the layout" path, the records the replay cache keeps, and the synchronous
// and asynchronous drivers giving the same page.

import { describe, expect, it } from 'vitest'

import type { LayoutBlock, TessParams } from '../../../shared/ocr/engine/tess-core'
import type { GrayImage } from '../../../shared/ocr/engine/types'
import { hocr, words } from '../test-utils/seeing-engine'
import {
  recognizePage,
  recognizePageAsync,
  type RecognizeEngine,
  type RecognizeOutcome,
  type UnitStep
} from './recognize-core'
import { UNIT_TUNING } from './unit-plan'

const W = 1200
const H = 1300
const ROWS = 40
const rowY = (r: number): number => 20 + r * 32

/** 3,200 separate 4 × 4 marks in 40 rows: past the ink gate. */
function dense(): GrayImage {
  const data = new Uint8Array(W * H).fill(255)
  for (let r = 0; r < ROWS; r++)
    for (let k = 0; k < 80; k++) {
      const x = 10 + k * 14
      for (let dy = 0; dy < 4; dy++)
        data.fill(0, (rowY(r) + dy) * W + x, (rowY(r) + dy) * W + x + 4)
    }
  return { width: W, height: H, data }
}

/** The layout of `dense()` in the padded copy (16 px pad): one flowing block of 40 lines. */
function denseLayout(type = 1): LayoutBlock[] {
  const lines = Array.from({ length: ROWS }, (_, r) => ({
    x0: 16 + 8,
    x1: 16 + 1128,
    y0: 16 + rowY(r) - 2,
    y1: 16 + rowY(r) + 6
  }))
  return [{ type, box: { x0: 24, y0: lines[0].y0, x1: 1144, y1: lines[ROWS - 1].y1 }, lines }]
}

// Enough chars (≥ 30% of the 3,200 ink components) that Retry B never runs.
const PAGE = hocr(Array.from({ length: 6 }, () => words(25, 96)))
const UNIT = hocr([words(16, 95)])

interface Calls {
  layout: number
  laidOut: number
  recognize: { psm: number; width: number; height: number }[]
}

function engine(o: { layout?: LayoutBlock[] | null } = {}): {
  engine: RecognizeEngine
  calls: Calls
} {
  const calls: Calls = { layout: 0, laidOut: 0, recognize: [] }
  return {
    calls,
    engine: {
      recognize: (img: GrayImage, p: TessParams) => {
        calls.recognize.push({ psm: p.tessedit_pageseg_mode, width: img.width, height: img.height })
        return { hocr: p.tessedit_pageseg_mode === 6 ? UNIT : PAGE }
      },
      layout: () => {
        calls.layout++
        return o.layout === undefined ? denseLayout() : o.layout
      },
      recognizeLaidOut: () => {
        calls.laidOut++
        return { hocr: PAGE }
      }
    }
  }
}

const stable = (o: RecognizeOutcome): unknown => ({
  raw: o.raw,
  chosen: o.chosen,
  passes: o.passes.map(({ ms: _ms, ...p }) => p),
  plan: o.plan
})

describe('units: when a pass is laid out', () => {
  it('a dense English PSM 3 pass is split; the units are PSM 6 crops, merged in order', () => {
    const { engine: e, calls } = engine()
    const out = recognizePage(e, dense(), 300, { langs: ['eng'] })
    expect(out.stats.ink).toBeGreaterThanOrEqual(UNIT_TUNING.minInk)
    expect(calls.layout).toBe(1)
    expect(calls.laidOut).toBe(0)
    const k = out.passes[0].units!
    expect(k).toBeGreaterThanOrEqual(2)
    expect(calls.recognize).toHaveLength(k)
    expect(calls.recognize.every((c) => c.psm === 6)).toBe(true)
    // One line per unit, moved by its crop's origin; reading order = unit order.
    expect(out.raw.lines).toHaveLength(k)
    const ys = out.raw.lines.map((l) => l.bbox.y0)
    expect([...ys].sort((a, b) => a - b)).toEqual(ys)
    expect(out.raw.lines[0].bbox.x0).toBe(100 + (24 - UNIT_TUNING.pad))
    expect(out.raw.meanConf).toBe(95)
  })

  it('a pass that does not split is one Recognize reusing the layout', () => {
    const { engine: e, calls } = engine({ layout: denseLayout(6) }) // a table
    const out = recognizePage(e, dense(), 300, { langs: ['eng'], returnHocr: true })
    expect([calls.layout, calls.laidOut, calls.recognize.length]).toEqual([1, 1, 0])
    expect(out.passes[0].units).toBeUndefined()
    expect(out.recognitions!.map((r) => [r.id, r.kind])).toEqual([
      ['pass1', 'layout'],
      ['pass1', 'laid-out']
    ])
    expect(JSON.parse(out.hocr![0])).toEqual(denseLayout(6))
  })

  it('no iterator from AnalyseLayout: a fresh Recognize, never a reuse', () => {
    const { engine: e, calls } = engine({ layout: null })
    recognizePage(e, dense(), 300, { langs: ['eng'] })
    expect([calls.layout, calls.laidOut]).toEqual([1, 0])
    expect(calls.recognize.map((c) => c.psm)).toEqual([3])
  })

  it('is never laid out: below the ink gate, other languages, no languages, noUnits', () => {
    const sparse: GrayImage = { width: 400, height: 300, data: new Uint8Array(400 * 300).fill(255) }
    for (const [img, opts] of [
      [sparse, { langs: ['eng'] }],
      [dense(), { langs: ['deu'] }],
      [dense(), { langs: ['eng', 'ara'] }],
      [dense(), {}],
      [dense(), { langs: ['eng'], noUnits: true }]
    ] as const) {
      const { engine: e, calls } = engine()
      recognizePage(e, img, 300, opts)
      expect(calls.layout).toBe(0)
      expect(calls.recognize[0].psm).toBe(3)
    }
  })

  it('only PSM 3 passes are laid out, never a band read', () => {
    const laidOut: number[] = []
    const bad = hocr([words(16, 20)])
    const out = recognizePage(
      {
        recognize: () => ({ hocr: bad }),
        layout: (_img: GrayImage, p: TessParams) => {
          laidOut.push(p.tessedit_pageseg_mode)
          return denseLayout()
        },
        recognizeLaidOut: () => ({ hocr: bad })
      },
      dense(),
      300,
      { langs: ['eng'] }
    )
    expect(out.passes.map((p) => p.id)).toContain('band')
    expect(laidOut.length).toBeGreaterThan(0)
    expect(new Set(laidOut)).toEqual(new Set([3]))
  })

  it('records the layout, then each unit (`pass1#u<i>`), for the replay cache', () => {
    const { engine: e } = engine()
    const out = recognizePage(e, dense(), 300, { langs: ['eng'], returnHocr: true })
    const k = out.passes[0].units!
    expect(out.recognitions!.map((r) => r.id)).toEqual([
      'pass1',
      ...Array.from({ length: k }, (_, i) => `pass1#u${i}`)
    ])
    expect(out.recognitions![0].kind).toBe('layout')
    expect(out.recognitions![1]).toMatchObject({ params: { tessedit_pageseg_mode: 6 } })
    expect(out.hocr!.slice(1).every((h) => h === UNIT)).toBe(true)
  })
})

describe('units: the drivers', () => {
  it('the async driver hands each split pass to its caller and gives the same page', async () => {
    const sync = recognizePage(engine().engine, dense(), 300, { langs: ['eng'] })
    const steps: UnitStep[] = []
    const { engine: e, calls } = engine()
    const out = await recognizePageAsync(e, dense(), 300, {
      langs: ['eng'],
      units: async (step) => {
        steps.push(step)
        // Answered out of order, as threads would: the results are still by index.
        const res = await Promise.all(
          step.units.map(
            (_, i) =>
              new Promise<string>((r) => setTimeout(() => r(UNIT), (step.units.length - i) * 2))
          )
        )
        return res
      }
    })
    expect(steps).toHaveLength(1)
    expect(steps[0].recipe).toEqual({ thresholding: 0, dpi: 300 })
    expect(calls.recognize).toHaveLength(0) // nothing ran on the page's own engine
    expect(stable(out)).toEqual(stable(sync))
  })

  it('a Sauvola adaptive pass gives its units that thresholding and DPI', async () => {
    const steps: UnitStep[] = []
    await recognizePageAsync(engine().engine, dense(), 461, {
      langs: ['eng'],
      reuse: { plan: { quarterTurns: 0, skewDeg: 0 }, recipe: { psm: 3, thresholding: 2 } },
      units: async (step) => {
        steps.push(step)
        return step.units.map(() => UNIT)
      }
    })
    expect(steps.map((s) => s.recipe)).toEqual([{ thresholding: 2, dpi: 461 }])
  })

  it('the merged mean confidence is over the words of every unit', async () => {
    const out = await recognizePageAsync(engine().engine, dense(), 300, {
      langs: ['eng'],
      units: async (step) => step.units.map((_, i) => hocr([words(30, i === 0 ? 99 : 91)]))
    })
    const k = out.passes[0].units!
    expect(out.raw.meanConf).toBeCloseTo((99 + 91 * (k - 1)) / k, 6)
  })

  it('a caller answering the wrong number of units fails the page', async () => {
    await expect(
      recognizePageAsync(engine().engine, dense(), 300, {
        langs: ['eng'],
        units: async () => [UNIT]
      })
    ).rejects.toThrow(/do not match/)
  })
})
