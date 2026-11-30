// The PR6 synth presets (DESIGN.md §3.9.1, §3.4): what the quality pipeline needs beyond PR1's
// set. Test-only, DOM-free; importing this module registers them (once per realm).
//
// - rot270page: the other quarter turn (orientation must pick 270 vs 90 from the band test).
// - skew5: a skew well past the 1° snap, inside the ±7° deskew range.
// - border-scan: a dark scanner frame and binder shadow along the page edges (border removal).
// - bilevel300: the clean page binarised at its own 300 DPI, so the image is placed exactly 1:1:
//   PR0b's bilevel codec case and part of the codec outcome gate. (PR0b measured PDFium 97.8%
//   exact on a 1:1 A4 placement with fractional pt sizes; on this exact integer placement PDFium
//   copies the bits with or without smoothing [measured, raster-core.node.test.ts].) The image is 1-bit Flate; CCITT and
//   JBIG2 decode to the same bits (PR0b), and PDFium smooths after decoding whatever the codec.
// - bilevel240: the same at 240 DPI, so the scan renders at 300 DPI = 1.25× native: inside the
//   NO_SMOOTHIMAGE rule's ≤ 1.5× range, where (unlike an exact 1:1 placement, which PDFium copies
//   bit for bit either way [measured, raster-core.node.test.ts]) smoothing changes the raster.
// - letter10pt: a full Letter page of 10 pt body text at 300 DPI (2550 × 3300 px): the §3.9.4 time
//   row's page (the design names A4; Letter is the same 8.4–8.7 MP class) and a full-page check.
// - smallprint6pt-letter (PR11 audit): a Letter page FILLED with smallprint6pt's 6 pt body, for
//   §3.9.4's `smallprint6pt` full-page time gate (smallprint6pt itself is a 432 × 180 pt strip,
//   1.35 MP at 300 DPI). Timing only (bench.ocr.test.ts); no tier-1 suite runs it.
// - smallprint6pt-blur / smallprint6pt-fax: 6 pt text degraded, where the adaptive pass has
//   something to win (§3.4.3: "PR6 measures what the pass gains on smallprint6pt + degradations").
// - photoLike-fit-letter (PR11 review): photoLike fitted onto a white Letter page, the way PDFx
//   imports a photo next to a Letter page (D4).
// - Dense pages for the 1.1.5 units (unit-plan.ts), whose passes are split along the layout:
//   smallprint6pt-letter (tier 1 now: one flowing block), twocol-letter7 (tier 1: two 7 pt
//   columns, so the reading order across units is checked), selftest-dense (the packaged
//   self-test's: a small 1-bit page that splits into three units or more), changebar-letter6
//   (tier 1: short vertical change bars just left of some lines, which the layout leaves out of the
//   lines and a unit must not read), rules-letter7 (tier 1: dense text
//   with horizontal rules, which keep the page whole: the "lay out, then Recognize reusing it"
//   path), and for the tier-2 A/B only: smallprint6pt-letter degraded (blur, noise, JPEG, fax,
//   skew, a quarter turn), letter8pt-noise, title-twocol-letter8 (a heading over two columns),
//   threecol-letter7-jpeg35 and blocks-letter7 (eighteen small blocks: too many to split).

import { getPreset, listPresets, registerPreset, type LayoutContext, type PresetDef } from './synth'

const PAGE = { width: 432, height: 180 }

function paragraphs(margin: number, size: number, leading: number): (ctx: LayoutContext) => void {
  return (ctx) => {
    const lines = ctx.wrap(ctx.bankWords(), ctx.width - 2 * margin, size)
    let baseline = ctx.height - margin - ctx.ascent(size)
    for (const words of lines) {
      if (baseline - ctx.descent(size) < margin) break
      ctx.line(words, margin, baseline, size)
      baseline -= leading
    }
  }
}

/**
 * `paragraphs`, but the word bank is repeated (reshuffled each time) until the lines reach the
 * bottom margin: one bank is about 400 words, a fifth of a Letter page at 6 pt.
 */
function fullPage(margin: number, size: number, leading: number): (ctx: LayoutContext) => void {
  return (ctx) => {
    const rows = Math.floor((ctx.height - 2 * margin) / leading) + 1
    let lines: string[][] = []
    const words: string[] = []
    while (lines.length < rows) {
      words.push(...ctx.bankWords())
      lines = ctx.wrap(words, ctx.width - 2 * margin, size)
    }
    let baseline = ctx.height - margin - ctx.ascent(size)
    for (const w of lines) {
      if (baseline - ctx.descent(size) < margin) break
      ctx.line(w, margin, baseline, size)
      baseline -= leading
    }
  }
}

/**
 * `n` columns of `size` pt text filling a Letter page between 54 pt margins (18 pt gutters), under
 * an optional two-line heading of `title` pt across the page.
 */
function columns(n: number, size: number, leading: number, title = 0): (c: LayoutContext) => void {
  return (ctx) => {
    const margin = 54
    const gutter = 18
    let top = ctx.height - margin
    if (title) {
      const tl = ctx.wrap(ctx.bankWords().slice(0, 12), ctx.width - 2 * margin, title)
      for (const w of tl.slice(0, 2)) {
        top -= ctx.ascent(title)
        ctx.line(w, margin, top, title)
        top -= title * 0.6
      }
      top -= 12
    }
    const colW = (ctx.width - 2 * margin - (n - 1) * gutter) / n
    const first = top - ctx.ascent(size)
    const perCol = Math.floor((first - ctx.descent(size) - margin) / leading) + 1
    let lines: string[][] = []
    const words: string[] = []
    while (lines.length < perCol * n) {
      words.push(...ctx.bankWords())
      lines = ctx.wrap(words, colW, size)
    }
    let k = 0
    for (let col = 0; col < n; col++)
      for (let r = 0; r < perCol; r++, k++)
        ctx.line(lines[k], margin + col * (colW + gutter), first - r * leading, size)
  }
}

/** Three groups of twelve 7 pt lines across the page, a 1 pt horizontal rule between groups. */
function ruledGroups(ctx: LayoutContext): void {
  const margin = 54
  const size = 7
  const leading = 8.5
  const words: string[] = []
  let lines: string[][] = []
  while (lines.length < 36) {
    words.push(...ctx.bankWords())
    lines = ctx.wrap(words, ctx.width - 2 * margin, size)
  }
  let baseline = ctx.height - margin - ctx.ascent(size)
  for (let g = 0; g < 3; g++) {
    for (let i = 0; i < 12; i++) {
      ctx.line(lines[g * 12 + i], margin, baseline, size)
      baseline -= leading
    }
    if (g < 2) {
      const y = baseline + leading - ctx.descent(size) - 9
      ctx.rule(margin, y, ctx.width - margin, y, 1)
      baseline -= 22
    }
  }
}

/** A Letter page of 6 pt lines, a short vertical bar 3 pt left of every twelfth one. */
function changeBars(ctx: LayoutContext): void {
  const margin = 54
  const size = 6
  const words: string[] = []
  let lines: string[][] = []
  while (lines.length < 85) {
    words.push(...ctx.bankWords())
    lines = ctx.wrap(words, ctx.width - 2 * margin, size)
  }
  for (let k = 0; k < 85; k++) {
    const y = ctx.height - margin - 8 - k * 8
    ctx.line(lines[k], margin, y, size)
    if (k % 12 === 4) ctx.rule(margin - 3, y - 2, margin - 3, y + 5, 0.8)
  }
}

/** A 3 × 6 grid of small blocks, five 7 pt lines each, far apart (a form or a newsletter). */
function smallBlocks(ctx: LayoutContext): void {
  const margin = 54
  const size = 7
  const leading = 8.5
  const cols = 3
  const rows = 6
  const gapX = 30
  const gapY = 40
  const w = (ctx.width - 2 * margin - (cols - 1) * gapX) / cols
  const h = (ctx.height - 2 * margin - (rows - 1) * gapY) / rows
  const words: string[] = []
  let lines: string[][] = []
  while (lines.length < cols * rows * 5) {
    words.push(...ctx.bankWords())
    lines = ctx.wrap(words, w, size)
  }
  let k = 0
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const top = ctx.height - margin - r * (h + gapY) - ctx.ascent(size)
      for (let i = 0; i < 5; i++)
        ctx.line(lines[k++], margin + c * (w + gapX), top - i * leading, size)
    }
}

const body = paragraphs(24, 11, 15)
const small = paragraphs(24, 6, 7.5)
const LETTER = { width: 612, height: 792 }
const smallLetter = fullPage(54, 6, 7.5)

/** A dense Letter-page preset (the units A/B). */
const dense = (
  id: string,
  layout: (c: LayoutContext) => void,
  ops: PresetDef['ops'],
  description: string
): PresetDef => ({
  id,
  description,
  font: 'helvetica',
  page: LETTER,
  renderDpi: 300,
  layout,
  ops
})

/** A short letter: ten lines of 11 pt body under a 54 pt top margin, the rest of the page empty. */
function shortLetter(ctx: LayoutContext): void {
  const size = 11
  const lines = ctx.wrap(ctx.bankWords(), ctx.width - 2 * 54, size)
  let baseline = ctx.height - 54 - ctx.ascent(size)
  for (const words of lines.slice(0, 10)) {
    ctx.line(words, 54, baseline, size)
    baseline -= 15
  }
}

/** A solid logo across the middle of the page and two lines of 11 pt text under it. */
function logoAndFooter(ctx: LayoutContext): void {
  const size = 11
  ctx.rule(ctx.width / 2 - 90, ctx.height / 2 + 10, ctx.width / 2 + 90, ctx.height / 2 + 10, 110)
  const lines = ctx.wrap(ctx.bankWords(), ctx.width - 48, size)
  ctx.line(lines[0], 24, 44, size)
  ctx.line(lines[1], 24, 28, size)
}

/** A till receipt: nine 9 pt lines of `Item 3.37` (seeded amounts) at the top of a narrow slip. */
function receipt(ctx: LayoutContext): void {
  const size = 9
  let baseline = ctx.height - 24 - ctx.ascent(size)
  for (let i = 0; i < 9; i++) {
    const amount = `${1 + (ctx.rng() % 9)}.${String(ctx.rng() % 100).padStart(2, '0')}`
    ctx.line(['Item', amount], 24, baseline, size)
    baseline -= 13
  }
}

/** Body text inside a dark frame: thick rules on all four edges and a wide shadow on the left. */
function framed(ctx: LayoutContext): void {
  body(ctx)
  const w = ctx.width
  const h = ctx.height
  ctx.rule(0, 3, w, 3, 6)
  ctx.rule(0, h - 3, w, h - 3, 6)
  ctx.rule(w - 3, 0, w - 3, h, 6)
  ctx.rule(5, 0, 5, h, 10)
}

export const QUALITY_PRESETS: PresetDef[] = [
  {
    id: 'rot270page',
    description: 'content turned 90° clockwise',
    font: 'helvetica',
    page: PAGE,
    renderDpi: 300,
    layout: body,
    ops: [{ op: 'quarterTurns', turns: 3 }]
  },
  {
    id: 'skew5',
    description: '+5° tilt (counter-clockwise)',
    font: 'helvetica',
    page: PAGE,
    renderDpi: 300,
    layout: body,
    ops: [{ op: 'rotate', deg: 5 }]
  },
  {
    id: 'border-scan',
    description: 'body text inside a dark scanner frame and binder shadow',
    font: 'helvetica',
    page: PAGE,
    renderDpi: 300,
    layout: framed,
    ops: [{ op: 'noise', sigma: 6 }]
  },
  {
    id: 'bilevel300',
    description: '300 DPI binarised at 50%, placed 1:1 (1-bit image, the codec case)',
    font: 'helvetica',
    page: PAGE,
    renderDpi: 300,
    layout: body,
    ops: [{ op: 'binarize', threshold: 128 }]
  },
  {
    id: 'letter10pt',
    description: 'a full Letter page of 10 pt body text at 300 DPI',
    font: 'helvetica',
    page: { width: 612, height: 792 },
    renderDpi: 300,
    layout: paragraphs(54, 10, 13),
    ops: []
  },
  {
    id: 'smallprint6pt-letter',
    description: 'a Letter page filled with 6 pt body text, margin to margin, at 300 DPI',
    font: 'helvetica',
    page: { width: 612, height: 792 },
    renderDpi: 300,
    layout: fullPage(54, 6, 7.5),
    ops: []
  },
  {
    id: 'bilevel240',
    description: '240 DPI binarised at 50% (1-bit, rendered at 1.25× native)',
    font: 'helvetica',
    page: PAGE,
    renderDpi: 300,
    layout: body,
    ops: [
      { op: 'resample', dpi: 240 },
      { op: 'binarize', threshold: 128 }
    ]
  },
  {
    id: 'smallprint6pt-blur',
    description: '6 pt body text at 300 DPI, Gaussian blur σ = 0.8 px',
    font: 'helvetica',
    page: PAGE,
    renderDpi: 300,
    layout: small,
    ops: [{ op: 'blur', sigma: 0.8 }]
  },
  {
    id: 'smallprint6pt-fax',
    description: '6 pt body text resampled to 200 DPI and binarised (fax small print)',
    font: 'helvetica',
    page: PAGE,
    renderDpi: 300,
    layout: small,
    ops: [
      { op: 'resample', dpi: 200 },
      { op: 'binarize', threshold: 128 }
    ]
  },
  // PR6 review: orientation cases whose text is not where a fixed central band looks, or whose
  // short lines fool the 90° profile test, and a quarter turn together with a skew.
  {
    id: 'rot180-short-letter',
    description: 'a Letter page upside down, ten lines of text in its (now bottom) third only',
    font: 'helvetica',
    page: { width: 612, height: 792 },
    renderDpi: 300,
    layout: shortLetter,
    ops: [{ op: 'quarterTurns', turns: 2 }]
  },
  {
    id: 'rot180-logo',
    description: 'upside down: a solid logo across the middle, two text lines under it',
    font: 'helvetica',
    page: { width: 432, height: 288 },
    renderDpi: 300,
    layout: logoAndFooter,
    ops: [{ op: 'quarterTurns', turns: 2 }]
  },
  {
    id: 'receipt90',
    description: 'a narrow till receipt (nine short 9 pt lines) turned 90° counter-clockwise',
    font: 'helvetica',
    page: { width: 144, height: 360 },
    renderDpi: 300,
    layout: receipt,
    ops: [{ op: 'quarterTurns', turns: 1 }]
  },
  {
    id: 'rot90-skew2',
    description: 'content turned 90° counter-clockwise and tilted by a further 2°',
    font: 'helvetica',
    page: PAGE,
    renderDpi: 300,
    layout: body,
    ops: [
      { op: 'quarterTurns', turns: 1 },
      { op: 'rotate', deg: 2 }
    ]
  },
  // PR11 review: photoLike as PDFx imports a photo next to a Letter page (imageToPdf fits it onto
  // 612 × 792 pt, centred, D4): a tinted, unevenly lit photo inside a white margin. The whole-page
  // photo test read the margin as paper and skipped normalisation: 4 words of 116.
  {
    ...getPreset('photoLike'),
    id: 'photoLike-fit-letter',
    description: 'photoLike fitted onto a white Letter page (an imported photo, D4)',
    place: { width: 612, height: 792 }
  },
  dense('twocol-letter7', columns(2, 7, 8.5), [], 'two columns of 7 pt text filling a Letter page'),
  {
    ...dense('changebar-letter6', changeBars, [], '6 pt text with short change bars on its left'),
    // The font whose units read the most bars as words before they were left out of the crops.
    font: 'courier'
  },
  {
    ...dense(
      'selftest-dense',
      fullPage(24, 6, 7.5),
      [{ op: 'binarize', threshold: 128 }],
      'a small page filled with 6 pt text, 1-bit'
    ),
    page: { width: 432, height: 360 }
  },
  dense('rules-letter7', ruledGroups, [], 'three groups of 7 pt lines between horizontal rules'),
  dense(
    'smallprint6pt-letter-blur',
    smallLetter,
    [{ op: 'blur', sigma: 0.8 }],
    'smallprint6pt-letter, blur σ 0.8 px'
  ),
  dense(
    'smallprint6pt-letter-noise',
    smallLetter,
    [
      { op: 'noise', sigma: 12 },
      { op: 'saltPepper', p: 0.005 }
    ],
    'smallprint6pt-letter, Gaussian and salt-and-pepper noise'
  ),
  dense(
    'smallprint6pt-letter-jpeg35',
    smallLetter,
    [{ op: 'jpeg', quality: 35 }],
    'smallprint6pt-letter, JPEG q35'
  ),
  dense(
    'smallprint6pt-letter-fax',
    smallLetter,
    [
      { op: 'resample', dpi: 200 },
      { op: 'binarize', threshold: 128 }
    ],
    'smallprint6pt-letter resampled to 200 DPI and binarised'
  ),
  dense(
    'smallprint6pt-letter-skew2',
    smallLetter,
    [{ op: 'rotate', deg: 2 }],
    'smallprint6pt-letter tilted 2°'
  ),
  dense(
    'smallprint6pt-letter-rot90',
    smallLetter,
    [{ op: 'quarterTurns', turns: 1 }],
    'smallprint6pt-letter turned a quarter'
  ),
  dense(
    'letter8pt-noise',
    fullPage(54, 8, 10),
    [
      { op: 'noise', sigma: 12 },
      { op: 'saltPepper', p: 0.005 }
    ],
    'a Letter page filled with 8 pt text, with noise'
  ),
  dense('title-twocol-letter8', columns(2, 8, 10, 16), [], 'a 16 pt heading over two 8 pt columns'),
  dense(
    'threecol-letter7-jpeg35',
    columns(3, 7, 8.5, 14),
    [{ op: 'jpeg', quality: 35 }],
    'a 14 pt heading over three 7 pt columns, JPEG q35'
  ),
  dense('blocks-letter7', smallBlocks, [], 'eighteen small blocks of 7 pt text in a 3 × 6 grid')
]

for (const def of QUALITY_PRESETS) if (!listPresets().includes(def.id)) registerPreset(def)
