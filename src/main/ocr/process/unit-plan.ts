// Units of a dense PSM 3 pass (1.1.5). Tesseract's LSTM time grows with the amount of text, and one
// Recognize runs on one thread, so a page full of small print was one long serial read.
// Splitting the pass along Tesseract's OWN layout (AnalyseLayout: blocks in reading order, their
// text lines) lets the pieces run on idle recognize threads; their words are moved back into the
// OCR copy's pixels and concatenated in that same reading order.
//
// Pure: the plan depends only on the page (the layout and the copy's pixels), never on how many
// threads there are, so a page reads the same whichever thread runs which unit.
//
// A unit is a run of lines of ONE text block, cut only at a row that is entirely white and lies
// strictly between two lines' boxes (never through a glyph), padded and clipped clear of every
// other block. Units are read with PSM 6 (one uniform block), so a crop is never laid out again:
// over 672 one-line pieces of body text, PSM 3 read fewer words than PSM 6 on 5, PSM 6 fewer than
// PSM 3 on 2, and neither read nothing [measured, Tesseract 5.5.5; no heading was among them].
// PSM 6 also joins more words on noisy, low-resolution print, and cutting the block up is not why:
// on 8 pages (7 Times) picked because splitting changed their joins, the whole read joined 26
// words, the units 39 and one PSM 6 read of the whole column 35. PSM 3 crops joined 29, but their
// mean CER was .0282: worse than the units' (.0210) on all 8, and the whole read's was .0267
// [measured, Tesseract 5.5.5].
//
// PSM 6 reads every mark in its crop, where PSM 3's layout leaves marks beside the text (change
// bars) out of the lines. So a crop keeps, on each row, only what lies within that row's line box
// (± lineMargin): beside it is white (`unitImage`). [measured, Tesseract 5.5.5: first pass, 62
// split pages (12 dense layouts and degradations, 3 fonts, seeds 1-2), stray-mark words / mean CER /
// pages whose CER is over the whole read's by 0.0005: whole read 36 / .00099 / -, plain crops 68 /
// .00106 / 6, with a 6 px margin 36 / .00102 / 0, with 2 px 36 / .00103 / 0. Pages with large
// initials lose what plain crops had gained: mean CER .00206 plain, .00234 at 6 px, .00228 whole.]
//
// The page is NOT split (null: one ordinary PSM 3 read, reusing the layout) when:
// - any block is not horizontal text Tesseract reads line by line: tables, vertical text,
//   equations, and also rules, pictures and noise blocks. This is a deliberate limit: a dense page
//   with a horizontal rule or a picture (a letterhead, an invoice) gets no speed-up. A text crop
//   that contains part of a rule would be read by PSM 6 without PSM 3's line removal;
//   The limit is wider than real rules: on blurred or tilted serif print Tesseract reports FALSE
//   horizontal rules inside the text (joined serifs), so those pages are read whole too
//   [measured, Tesseract 5.5.5, seeds 1-20 of the 6 pt Letter page: Helvetica 20/20 pages split
//   clean, blurred, tilted 2 degrees and noisy; Times 19/20 clean, 15/20 noisy, 0/20 blurred,
//   7/20 tilted]. Those are first passes. An adaptive pass is planned on its own, and the noisy
//   pages all got one: it split on 15/20 Helvetica and 0/20 Times pages [measured, the same
//   pages], so noisy print gains less time.
//   Telling a false rule from an underline PSM 3 would remove needs its own accuracy A/B;
// - two blocks overlap, or a padded crop cannot be clipped clear of the other blocks;
// - there are more blocks than units allowed (forms, newsletters: many small PSM 6 reads are
//   where PSM 6 and PSM 3 differ most), or a block holds less work than `minBlockWork` (a lone
//   heading or caption);
// - a line is taller than it is wide (sideways text the 90° test missed);
// - the whole page holds less than two units' work.

import {
  fullPageParams,
  type LayoutBlock,
  type LayoutBox,
  type TessParams
} from '../../../shared/ocr/engine/tess-core'
import type { PxBox, RawOcr } from '../../../shared/ocr/engine/types'
import { histogram, otsu, type Gray } from '../../../shared/ocr/preprocess/image'

export type { LayoutBlock, LayoutBox }

/**
 * How a unit is read: PSM 6 at the pass's DPI with the pass's thresholding. This, not raw
 * Tesseract variables, is what crosses between threads; the thread that reads the unit builds the
 * parameters itself (`unitParams`).
 */
export interface UnitRecipe {
  thresholding: 0 | 2
  /** The pass's `user_defined_dpi` (an integer). */
  dpi: number
}

/** The parameters a unit is read with. */
export function unitParams(r: UnitRecipe): TessParams {
  return { ...fullPageParams(r.dpi), tessedit_pageseg_mode: 6, thresholding_method: r.thresholding }
}

/** Is `r` a recipe a unit may be read with (checked on both sides of the thread link)? */
export function validRecipe(r: unknown): r is UnitRecipe {
  const x = r as Partial<UnitRecipe> | null
  return (
    typeof x === 'object' &&
    x !== null &&
    (x.thresholding === 0 || x.thresholding === 2) &&
    Number.isInteger(x.dpi) &&
    x.dpi! >= 50 &&
    x.dpi! <= 1200
  )
}

/** Where one unit's pixels lie in a batch's shared buffer (rows packed). */
export interface UnitSpan {
  offset: number
  width: number
  height: number
}

/**
 * Are `spans` well-formed units of a `byteLength`-byte buffer: integer sizes, in order, disjoint,
 * inside it, with at least 2 and at most `maxUnits` of them, the buffer no bigger than `maxBytes`?
 */
export function validSpans(spans: unknown, byteLength: number, maxBytes: number): boolean {
  if (!Array.isArray(spans) || spans.length < 2 || spans.length > UNIT_TUNING.maxUnits) return false
  if (!(byteLength <= maxBytes)) return false
  let end = 0
  for (const s of spans as Partial<UnitSpan>[]) {
    if (typeof s !== 'object' || s === null) return false
    const { offset, width, height } = s
    if (!Number.isInteger(offset) || !Number.isInteger(width) || !Number.isInteger(height))
      return false
    if (offset! < end || width! < 1 || height! < 1) return false
    end = offset! + width! * height!
    if (end > byteLength) return false
  }
  return true
}

/** Is one span inside a `byteLength`-byte buffer (the reading thread's own check)? */
export function validSpan(s: UnitSpan, byteLength: number): boolean {
  return (
    Number.isInteger(s.offset) &&
    Number.isInteger(s.width) &&
    Number.isInteger(s.height) &&
    s.offset >= 0 &&
    s.width >= 1 &&
    s.height >= 1 &&
    s.offset + s.width * s.height <= byteLength
  )
}

export interface Unit {
  /** The crop in the OCR copy's pixels (x1/y1 exclusive). */
  box: PxBox
  /** Its text lines, in the copy's pixels: what `unitImage` keeps of the crop. */
  lines: LayoutBox[]
  /** Σ lineWork of its lines. */
  work: number
}

/**
 * PolyBlockTypes split into units: unknown, flowing, heading, pull-out and caption text. Every
 * other type (equation 4/5, table 6, vertical text 7, images 9–11, rules 12/13, noise 14) keeps
 * the page whole.
 */
export const TEXT_TYPES: ReadonlySet<number> = new Set([0, 1, 2, 3, 8])

/**
 * Languages whose dense pages are split. Only `eng` has been measured (the units A/B); dense
 * right-to-left, CJK and Indic pages, and the other Latin packs, stay whole until measured. Only
 * bundled languages may be listed: a file the user can remove would take the engine of a page
 * waiting for its units with it (recognize-thread.ts, `remove-data`).
 */
export const UNIT_LANGS: ReadonlySet<string> = new Set(['eng'])

export const UNIT_TUNING = {
  /**
   * Despeckle ink components below which a pass is never laid out at all: smallprint6pt-letter has
   * 14,849. Some sparser pages pass it (6 pt Times strips printed as a fax, up to 3,106): they are
   * laid out, do not split, and read as they would whole [measured: the tier-2 sweep].
   */
  minInk: 3000,
  /**
   * The work one unit aims at. One thread read 25k of it in 1.1 s (the fastest tenth) to 1.4 s (the
   * median) [measured, Tesseract 5.5.5, 672 units on a busy i9-12900K].
   */
  minUnitWork: 20000,
  /** A text block with less work than this keeps the page whole (≈ 2 lines of body text). */
  minBlockWork: 2000,
  /** At most this many units, and at most this many blocks on a page that is split. */
  maxUnits: 12,
  /** Margin around each crop (clipped against the image and the other blocks). */
  pad: 16,
  /** What `unitImage` keeps of the page left and right of a line's box (px). */
  lineMargin: 6
} as const

/** A line's work: its length in line heights × 36 (≈ chars × 18), independent of the DPI. */
export const lineWork = (l: LayoutBox): number => ((l.x1 - l.x0) * 36) / Math.max(1, l.y1 - l.y0)

const intersects = (a: PxBox, b: PxBox): boolean =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1

/** Does every langs entry allow units (the request's languages, an input of the plan)? */
export function unitLangs(langs: readonly string[] | undefined): boolean {
  return !!langs && langs.length > 0 && langs.every((l) => UNIT_LANGS.has(l))
}

/**
 * Units per block: one each, then the rest to whichever block has the most work per unit
 * (D'Hondt), so the units come out about W / K each.
 */
function allocate(works: number[], k: number): number[] {
  const n = works.map(() => 1)
  for (let left = k - works.length; left > 0; left--) {
    let best = 0
    for (let i = 1; i < works.length; i++)
      if (works[i] / (n[i] + 1) > works[best] / (n[best] + 1)) best = i
    n[best]++
  }
  return n
}

/** The units of one pass over `img` laid out as `blocks`, or null to read it whole. */
export function planUnits(blocks: readonly LayoutBlock[], img: Gray): Unit[] | null {
  const T = UNIT_TUNING
  if (blocks.length === 0 || blocks.length > T.maxUnits) return null
  for (const b of blocks) {
    if (!TEXT_TYPES.has(b.type) || b.lines.length === 0) return null
    for (const l of b.lines) if (l.y1 - l.y0 > l.x1 - l.x0 || l.y1 <= l.y0) return null
  }
  for (let i = 0; i < blocks.length; i++)
    for (let j = i + 1; j < blocks.length; j++)
      if (intersects(blocks[i].box, blocks[j].box)) return null
  const works = blocks.map((b) => b.lines.reduce((s, l) => s + lineWork(l), 0))
  if (works.some((w) => w < T.minBlockWork)) return null
  const W = works.reduce((a, b) => a + b, 0)
  if (W < 2 * T.minUnitWork) return null
  const K = Math.max(blocks.length, Math.min(T.maxUnits, Math.floor(W / T.minUnitWork)))
  const per = allocate(works, K)

  const t = otsu(histogram(img))
  const white = (y: number, x0: number, x1: number): boolean => {
    const o = y * img.width
    for (let x = x0; x < x1; x++) if (img.data[o + x] < t) return false
    return true
  }

  const units: Unit[] = []
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi]
    const others = blocks.filter((o) => o !== b).map((o) => o.box)
    const cx0 = Math.max(0, b.box.x0 - T.pad)
    const cx1 = Math.min(img.width, b.box.x1 + T.pad)
    // A cut after line i: the white row nearest the middle of the gap strictly between line i's
    // box and line i + 1's (none when they touch or overlap).
    const cutAfter = (i: number): number | null => {
      const lo = b.lines[i].y1
      const hi = b.lines[i + 1].y0 // exclusive
      if (hi <= lo) return null
      const mid = (lo + hi - 1) >> 1
      for (let d = 0; mid - d >= lo || mid + d < hi; d++) {
        for (const y of d === 0 ? [mid] : [mid - d, mid + d])
          if (y >= lo && y < hi && y > 0 && y < img.height && white(y, cx0, cx1)) return y
      }
      return null
    }
    // Cumulative work after each line; cut at the feasible gap nearest each target i·W_b/k.
    const cum: number[] = []
    let acc = 0
    for (const l of b.lines) cum.push((acc += lineWork(l)))
    const cuts: { after: number; y: number }[] = []
    for (let i = 1; i < per[bi]; i++) {
      const target = (works[bi] * i) / per[bi]
      const from = cuts.length ? cuts[cuts.length - 1].after + 1 : 0
      let best: { after: number; y: number } | null = null
      let bestD = Infinity
      for (let j = from; j < b.lines.length - 1; j++) {
        const d = Math.abs(cum[j] - target)
        if (d >= bestD) continue
        const y = cutAfter(j)
        if (y === null) continue
        best = { after: j, y }
        bestD = d
      }
      if (best) cuts.push(best)
    }
    let y0 = b.box.y0 - T.pad
    let prev = -1
    for (let k = 0; k <= cuts.length; k++) {
      const last = k === cuts.length
      const y1 = last ? b.box.y1 + T.pad : cuts[k].y
      const upto = last ? b.lines.length - 1 : cuts[k].after
      const box: PxBox = {
        x0: cx0,
        y0: Math.max(0, y0),
        x1: cx1,
        y1: Math.min(img.height, y1)
      }
      // Shrink the pad on the side that touches another block; still touching: read whole.
      for (const o of others) {
        if (!intersects(box, o)) continue
        if (o.x1 <= b.box.x0) box.x0 = Math.max(box.x0, o.x1)
        else if (o.x0 >= b.box.x1) box.x1 = Math.min(box.x1, o.x0)
        else if (o.y1 <= b.box.y0) box.y0 = Math.max(box.y0, o.y1)
        else if (o.y0 >= b.box.y1) box.y1 = Math.min(box.y1, o.y0)
        if (intersects(box, o)) return null
      }
      if (box.x1 <= box.x0 || box.y1 <= box.y0) return null
      units.push({
        box,
        lines: b.lines.slice(prev + 1, upto + 1),
        work: cum[upto] - (prev >= 0 ? cum[prev] : 0)
      })
      prev = upto
      y0 = y1
    }
  }
  return units.length >= 2 ? units : null
}

/**
 * The pixels a unit is read from (rows packed), into `out` at `offset` when given: the crop, white
 * on each row outside the line the row belongs to (± lineMargin). A row belongs to the line(s) it
 * crosses, or else to the nearest (both, when halfway), so accents and descenders beyond a line's
 * box are kept. The only place a unit's pixels are made: the thread link, the in-order driver and
 * the replay records all read exactly these.
 */
export function unitImage(
  img: Gray,
  unit: Pick<Unit, 'box' | 'lines'>,
  out?: Uint8Array,
  offset = 0
): Gray {
  const b = unit.box
  const w = b.x1 - b.x0
  const h = b.y1 - b.y0
  const d = out ? out.subarray(offset, offset + w * h) : new Uint8Array(w * h)
  d.fill(255)
  for (let y = b.y0; y < b.y1; y++) {
    let best = Infinity
    let x0 = b.x0
    let x1 = b.x1
    for (const l of unit.lines) {
      const dist = y < l.y0 ? l.y0 - y : y >= l.y1 ? y - l.y1 + 1 : 0
      if (dist < best) {
        best = dist
        x0 = l.x0
        x1 = l.x1
      } else if (dist === best) {
        x0 = Math.min(x0, l.x0)
        x1 = Math.max(x1, l.x1)
      }
    }
    const from = Math.max(b.x0, x0 - UNIT_TUNING.lineMargin)
    const to = Math.min(b.x1, x1 + UNIT_TUNING.lineMargin)
    if (from < to)
      d.set(
        img.data.subarray(y * img.width + from, y * img.width + to),
        (y - b.y0) * w + from - b.x0
      )
  }
  return { width: w, height: h, data: d }
}

/**
 * A unit's lines moved from its crop's pixels into the copy's (by the crop's origin). Baselines
 * are relative to the line box (types.ts) and move with it; x-heights and sizes do not change.
 */
export function offsetRaw(raw: RawOcr, dx: number, dy: number): RawOcr['lines'] {
  const m = (x: PxBox): PxBox => ({ x0: x.x0 + dx, x1: x.x1 + dx, y0: x.y0 + dy, y1: x.y1 + dy })
  return raw.lines.map((l) => ({
    ...l,
    bbox: m(l.bbox),
    words: l.words.map((w) => ({
      ...w,
      bbox: m(w.bbox),
      ...(w.chars ? { chars: w.chars.map(m) } : {})
    }))
  }))
}
