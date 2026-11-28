// The unit planner (unit-plan.ts) on synthetic layouts: balanced cuts at white rows strictly
// between lines, columns kept apart, every refusal (non-text blocks, overlap, too many blocks, a
// small block, sideways lines, too little work, a crop that cannot be clipped), determinism, and
// the thread-link checks.

import { describe, expect, it } from 'vitest'

import type { LayoutBlock, LayoutBox } from '../../../shared/ocr/engine/tess-core'
import type { Gray } from '../../../shared/ocr/preprocess/image'
import {
  UNIT_TUNING,
  cropGray,
  lineWork,
  offsetRaw,
  planUnits,
  unitLangs,
  unitParams,
  validRecipe,
  validSpan,
  validSpans,
  type Unit
} from './unit-plan'

/** A white page with each line box filled black (so every gap row between lines is white). */
function page(w: number, h: number, lines: LayoutBox[]): Gray {
  const data = new Uint8Array(w * h).fill(255)
  for (const l of lines) for (let y = l.y0; y < l.y1; y++) data.fill(0, y * w + l.x0, y * w + l.x1)
  return { width: w, height: h, data }
}

/** `n` lines of height `lh` every `pitch` px from `top`, spanning x0..x1. */
function lines(n: number, x0: number, x1: number, top: number, lh = 25, pitch = 35): LayoutBox[] {
  return Array.from({ length: n }, (_, i) => ({
    x0,
    x1,
    y0: top + i * pitch,
    y1: top + i * pitch + lh
  }))
}

const block = (ls: LayoutBox[], type = 1): LayoutBlock => ({
  type,
  box: {
    x0: Math.min(...ls.map((l) => l.x0)),
    y0: ls[0].y0,
    x1: Math.max(...ls.map((l) => l.x1)),
    y1: ls[ls.length - 1].y1
  },
  lines: ls
})

const covers = (u: Unit, l: LayoutBox): boolean =>
  u.box.x0 <= l.x0 && u.box.x1 >= l.x1 && u.box.y0 <= l.y0 && u.box.y1 >= l.y1

describe('planUnits', () => {
  // A full page of small print: one flowing block, 90 lines of 2,000 px (2,880 work each).
  const L = lines(90, 100, 2100, 60)
  const img = page(2200, 3300, L)
  const one = [block(L)]

  it('splits one block into K ≈ W / minUnitWork balanced units, cut at white rows between lines', () => {
    const units = planUnits(one, img)!
    const W = L.reduce((s, l) => s + lineWork(l), 0)
    expect(units).toHaveLength(
      Math.min(UNIT_TUNING.maxUnits, Math.floor(W / UNIT_TUNING.minUnitWork))
    )
    // Every line lies wholly in exactly one unit, in order.
    for (const l of L) expect(units.filter((u) => covers(u, l))).toHaveLength(1)
    // Each cut row lies strictly between two lines and is white.
    for (let i = 1; i < units.length; i++) {
      const y = units[i].box.y0
      expect(units[i - 1].box.y1).toBe(y)
      expect(L.some((l) => y >= l.y0 && y < l.y1)).toBe(false)
      for (let x = units[i].box.x0; x < units[i].box.x1; x++)
        expect(img.data[y * img.width + x]).toBe(255)
    }
    // Balanced to within one line of the target.
    const target = W / units.length
    for (const u of units) expect(Math.abs(u.work - target)).toBeLessThanOrEqual(lineWork(L[0]))
    // Padded, clipped to the image.
    expect(units[0].box).toMatchObject({ x0: 100 - UNIT_TUNING.pad, y0: 60 - UNIT_TUNING.pad })
  })

  it('depends only on the page (the same plan every time)', () => {
    expect(planUnits(one, img)).toEqual(planUnits(one, img))
  })

  it('keeps two columns apart: units of each column, in reading order, clear of the other', () => {
    const left = lines(80, 100, 1050, 60)
    const right = lines(80, 1150, 2100, 60)
    const im = page(2200, 3000, [...left, ...right])
    const blocks = [block(left), block(right)]
    const units = planUnits(blocks, im)!
    expect(units.length).toBeGreaterThanOrEqual(2)
    const first = units.filter((u) => u.box.x1 <= 1150)
    const second = units.filter((u) => u.box.x0 >= 1050)
    expect(first.length + second.length).toBe(units.length)
    // Reading order: every left unit before every right one.
    expect(units.indexOf(first[first.length - 1])).toBeLessThan(units.indexOf(second[0]))
    for (const u of first) expect(u.box.x1).toBeLessThanOrEqual(blocks[1].box.x0)
    for (const u of second) expect(u.box.x0).toBeGreaterThanOrEqual(blocks[0].box.x1)
  })

  it('never cuts through ink: a speck in a gap, or lines that touch, leave that gap uncut', () => {
    const tight = lines(90, 100, 2100, 60, 35, 35) // no gap rows at all
    expect(planUnits([block(tight)], page(2200, 3300, tight))).toBeNull()
    // One black pixel in every gap: no white row anywhere.
    const im = page(2200, 3300, L)
    for (let i = 0; i + 1 < L.length; i++) {
      for (let y = L[i].y1; y < L[i + 1].y0; y++) im.data[y * im.width + 1000] = 0
    }
    expect(planUnits(one, im)).toBeNull()
  })

  it('refuses tables, rules, pictures, vertical text and equations: the page stays whole', () => {
    for (const type of [4, 5, 6, 7, 9, 10, 11, 12, 13, 14])
      expect(
        planUnits([block(L), block(lines(1, 100, 2100, 3250, 4), type)], img),
        `${type}`
      ).toBeNull()
    for (const type of [0, 2, 3, 8])
      expect(planUnits([block(L, type)], img), `${type}`).not.toBeNull()
  })

  it('refuses overlapping blocks, too many blocks, a small block and too little work', () => {
    const a = lines(40, 100, 2100, 60)
    const b = lines(40, 100, 2100, 60 + 39 * 35) // overlaps a's last line
    expect(planUnits([block(a), block(b)], page(2200, 3300, [...a, ...b]))).toBeNull()
    // 13 blocks.
    const many = Array.from({ length: 13 }, (_, i) => block(lines(6, 100, 2100, 60 + i * 240)))
    expect(
      planUnits(
        many,
        page(
          2200,
          3300,
          many.flatMap((m) => m.lines)
        )
      )
    ).toBeNull()
    // A one-line heading block (work < minBlockWork) over a big body.
    const heading = [{ x0: 100, x1: 700, y0: 20, y1: 60 }]
    const body = lines(80, 100, 2100, 120)
    expect(lineWork(heading[0])).toBeLessThan(UNIT_TUNING.minBlockWork)
    expect(
      planUnits([block(heading, 2), block(body)], page(2200, 3300, [...heading, ...body]))
    ).toBeNull()
    // A page with less than two units' work.
    const short = lines(12, 100, 2100, 60)
    expect(planUnits([block(short)], page(2200, 3300, short))).toBeNull()
    expect(planUnits([], img)).toBeNull()
  })

  it('refuses sideways lines (taller than wide), even in a flowing block', () => {
    const tall = Array.from({ length: 60 }, (_, i) => ({
      x0: 100 + i * 30,
      x1: 120 + i * 30,
      y0: 100,
      y1: 3000
    }))
    expect(planUnits([block(tall)], page(2200, 3300, tall))).toBeNull()
  })

  it('shrinks a pad that would reach into another block', () => {
    // Two columns 20 px apart: the 16 px pads would reach into the other block.
    const left = lines(80, 100, 1090, 60)
    const right = lines(80, 1110, 2100, 60)
    const units = planUnits([block(left), block(right)], page(2200, 3000, [...left, ...right]))!
    expect(units.length).toBeGreaterThanOrEqual(2)
    for (const u of units) expect(u.box.x1 <= 1110 || u.box.x0 >= 1090).toBe(true)
  })
})

describe('the thread link', () => {
  it('builds PSM 6 parameters from a recipe and checks recipes, spans and buffers', () => {
    expect(unitParams({ thresholding: 2, dpi: 461 })).toEqual({
      tessedit_pageseg_mode: 6,
      user_defined_dpi: 461,
      preserve_interword_spaces: 1,
      hocr_char_boxes: 1,
      thresholding_method: 2
    })
    expect(validRecipe({ thresholding: 0, dpi: 300 })).toBe(true)
    for (const r of [
      null,
      {},
      { thresholding: 1, dpi: 300 },
      { thresholding: 0, dpi: 300.5 },
      { thresholding: 0, dpi: 9999 }
    ])
      expect(validRecipe(r)).toBe(false)
    const s = (
      offset: number,
      width = 10,
      height = 10
    ): { offset: number; width: number; height: number } => ({
      offset,
      width,
      height
    })
    expect(validSpans([s(0), s(100)], 200, 200)).toBe(true)
    expect(validSpans([s(0)], 200, 200)).toBe(false) // one unit is no split
    expect(validSpans([s(0), s(50)], 200, 200)).toBe(false) // overlapping
    expect(validSpans([s(0), s(150)], 200, 200)).toBe(false) // past the end
    expect(validSpans([s(0), s(100)], 200, 199)).toBe(false) // over the cap
    expect(validSpans([s(0), s(100, 0)], 200, 200)).toBe(false)
    expect(
      validSpans(
        Array.from({ length: 13 }, (_, i) => s(i * 100)),
        1300,
        1300
      )
    ).toBe(false)
    expect(validSpan(s(100), 200)).toBe(true)
    expect(validSpan(s(101), 200)).toBe(false)
    expect(validSpan(s(-1), 200)).toBe(false)
  })

  it('splits only pages in measured languages', () => {
    expect(unitLangs(['eng'])).toBe(true)
    for (const l of [undefined, [], ['deu'], ['eng', 'ara'], ['chi_sim']])
      expect(unitLangs(l)).toBe(false)
  })

  it('crops into a shared buffer and moves a unit’s words back into the copy', () => {
    const img = page(20, 10, [{ x0: 2, y0: 3, x1: 5, y1: 4 }])
    const out = new Uint8Array(100)
    const c = cropGray(img, { x0: 2, y0: 2, x1: 6, y1: 5 }, out, 10)
    expect(c).toMatchObject({ width: 4, height: 3 })
    expect([...out.subarray(10, 22)]).toEqual([
      255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255
    ])
    const moved = offsetRaw(
      {
        lines: [
          {
            kind: 'ocr_line',
            bbox: { x0: 1, y0: 1, x1: 9, y1: 4 },
            baseline: { slope: 0, intercept: -1 },
            xHeight: 2,
            size: 3,
            words: [
              {
                text: 'a',
                bbox: { x0: 1, y0: 1, x1: 3, y1: 4 },
                conf: 90,
                chars: [{ x0: 1, y0: 1, x1: 3, y1: 4 }]
              }
            ]
          }
        ],
        meanConf: 90,
        confSource: 'word'
      },
      100,
      200
    )
    expect(moved[0].bbox).toEqual({ x0: 101, y0: 201, x1: 109, y1: 204 })
    expect(moved[0].words[0].chars).toEqual([{ x0: 101, y0: 201, x1: 103, y1: 204 }])
    // Baselines are relative to the line box: unchanged.
    expect(moved[0].baseline).toEqual({ slope: 0, intercept: -1 })
  })
})
