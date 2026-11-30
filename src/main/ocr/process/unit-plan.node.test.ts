// The unit planner (unit-plan.ts) on synthetic layouts: balanced cuts at white rows strictly
// between lines, columns kept apart, every refusal (non-text blocks, overlap, too many blocks, a
// small block, sideways lines, too little work, a crop that cannot be clipped), determinism, and
// the thread-link checks.

import { describe, expect, it } from 'vitest'

import type { LayoutBlock, LayoutBox } from '../../../shared/ocr/engine/tess-core'
import type { Gray } from '../../../shared/ocr/preprocess/image'
import {
  UNIT_TUNING,
  lineWork,
  offsetRaw,
  planUnits,
  unitImage,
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
    expect(units.flatMap((u) => u.lines)).toEqual(L)
    for (const u of units) for (const l of u.lines) expect(covers(u, l)).toBe(true)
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

  it('refuses a block with one sideways line (taller than wide) that would otherwise split', () => {
    const normal = lines(80, 100, 2100, 60)
    expect(planUnits([block(normal)], page(2200, 3300, normal))).not.toBeNull()
    const withTall = [...normal, { x0: 100, x1: 120, y0: 2900, y1: 2990 }]
    expect(planUnits([block(withTall)], page(2200, 3300, withTall))).toBeNull()
  })

  it('keeps two blocks whole when the page holds less than two units’ work', () => {
    // Enough for a block each (minBlockWork), and two blocks would be two units.
    const a = lines(5, 100, 2100, 60)
    const b = lines(5, 100, 2100, 600)
    for (const ls of [a, b])
      expect(ls.reduce((s, l) => s + lineWork(l), 0)).toBeGreaterThan(UNIT_TUNING.minBlockWork)
    expect(planUnits([block(a), block(b)], page(2200, 1000, [...a, ...b]))).toBeNull()
  })

  it('never cuts inside touching line boxes, even at a row that is white there', () => {
    const boxes = lines(90, 100, 2100, 60, 35, 35)
    const ink = lines(90, 100, 2100, 65, 25, 35)
    expect(planUnits([block(boxes)], page(2200, 3300, ink))).toBeNull()
  })

  it('splits stacked blocks closer than the pad, each clipped at the other', () => {
    const a = lines(40, 100, 2100, 60)
    const b = lines(40, 100, 2100, 60 + 40 * 35 - 2)
    const blocks = [block(a), block(b)]
    const units = planUnits(blocks, page(2200, 3300, [...a, ...b]))!
    expect(units.length).toBeGreaterThanOrEqual(2)
    for (const u of units)
      expect(u.box.y1 <= blocks[1].box.y0 || u.box.y0 >= blocks[0].box.y1).toBe(true)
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

describe('unitImage', () => {
  const M = UNIT_TUNING.lineMargin
  // Two lines, the second indented, on an all-black page: what is kept shows up black.
  const a = { x0: 40, x1: 90, y0: 10, y1: 20 }
  const b = { x0: 60, x1: 80, y0: 31, y1: 40 }
  const black = { width: 120, height: 60, data: new Uint8Array(120 * 60) }
  const unit = { box: { x0: 20, y0: 0, x1: 110, y1: 50 }, lines: [a, b] }
  const c = unitImage(black, unit)
  /** The kept columns of page row `y`. */
  const kept = (y: number, crop = c): [number, number] | null => {
    const row = [...crop.data.subarray(y * crop.width, (y + 1) * crop.width)]
    const first = row.indexOf(0)
    return first < 0 ? null : [first + 20, row.lastIndexOf(0) + 1 + 20]
  }

  it('keeps each row within its own line’s box ± lineMargin, white beside it', () => {
    expect(c).toMatchObject({ width: 90, height: 50 })
    for (const y of [10, 19]) expect(kept(y)).toEqual([a.x0 - M, a.x1 + M])
    for (const y of [31, 39]) expect(kept(y)).toEqual([b.x0 - M, b.x1 + M])
    expect(new Set(c.data)).toEqual(new Set([0, 255]))
  })

  it('a row between lines belongs to the nearest (both, halfway); above and below, to the end ones', () => {
    for (const y of [0, 20, 24]) expect(kept(y)).toEqual([a.x0 - M, a.x1 + M])
    for (const y of [26, 30, 49]) expect(kept(y)).toEqual([b.x0 - M, b.x1 + M])
    // Row 25 is 6 px from both: the union, so nothing of either is lost, whichever comes first.
    const left = { ...a, x0: 40, x1: 70 }
    const right = { ...b, x0: 60, x1: 90 }
    for (const ls of [
      [left, right],
      [right, left]
    ])
      expect(kept(25, unitImage(black, { ...unit, lines: ls }))).toEqual([40 - M, 90 + M])
  })

  it('never reads outside the crop, however wide the line', () => {
    const wide = { box: { x0: 50, y0: 12, x1: 60, y1: 15 }, lines: [a] }
    expect([...unitImage(black, wide).data]).toEqual(new Array(30).fill(0))
  })

  it('drops a mark beside a line that the layout left out of it (a change bar)', () => {
    const bar = { x0: 24, x1: 28, y0: 8, y1: 22 }
    const img = page(120, 60, [a, b, bar])
    const crop = unitImage(img, unit)
    let ink = 0
    for (const v of crop.data) if (v === 0) ink++
    expect(ink).toBe(50 * 10 + 20 * 9) // both lines whole, none of the bar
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
    const unit = { box: { x0: 2, y0: 2, x1: 6, y1: 5 }, lines: [{ x0: 2, y0: 3, x1: 5, y1: 4 }] }
    const c = unitImage(img, unit, out, 10)
    expect(c).toMatchObject({ width: 4, height: 3 })
    expect([...out.subarray(10, 22)]).toEqual([
      255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255
    ])
    expect([...out.subarray(0, 10), ...out.subarray(22)].every((v) => v === 0)).toBe(true)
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
