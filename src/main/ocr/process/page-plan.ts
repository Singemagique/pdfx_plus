// The per-page decisions between the raster thread and the recognize thread (DESIGN.md §3.4.2,
// §3.4.3), as pure functions, so the coordinator and the tier-1 page harness take them the same
// way: the render DPI and flags of the first render, whether and at what DPI the adaptive pass
// re-renders, which of the two results is kept, and the pixel → overlay affine of the result.

import { pixelToOverlay, type Affine } from '../../../shared/ocr/map'
import { compose } from '../../../shared/ocr/preprocess/geometry'
import { fitRaster, type PixelCaps, type TriagePage } from '../../../shared/ocr/triage'
import { FPDF_RENDER_NO_SMOOTHIMAGE, RENDER_FLAGS } from './raster-core'
import {
  ADAPTIVE_MAX_DPI,
  charCount,
  passScore,
  type AdaptiveRequest,
  type RecognizeOutcome
} from './recognize-core'

/** The DPI a page renders at when nothing better is known (no triage, no request DPI). */
export const DEFAULT_RENDER_DPI = 300

/**
 * PR6's A/B of FPDF_RENDER_NO_SMOOTHIMAGE (§3.4.2) for pages whose dominant image is 1-bit and
 * rendered at ≤ 1.5× its native density, scored by the codec outcome gate's rule (Find recall
 * first, then CER) [measured, pipeline.ocr.test.ts, adaptive pass off on both sides]:
 * - fax200 (1.5×), bilevel240 (1.25×), bilevel300 (exact 1:1): recall 100% and CER 0 either way.
 *   (At an exact integer 1:1 placement PDFium copies the bits with or without the flag.)
 * - smallprint6pt-fax (6 pt at 200 DPI, 1.5×): smoothing on 99.1% / CER 0.27%, off 97.4% / 0.58%.
 * So smoothing stays ON (the flag is never passed); the rule and the flag plumbing stay, so a
 * future codec fixture or the real corpus can flip this constant.
 */
export const NO_SMOOTH_1BIT = false
/** Above this render scale over native, smoothing stays on (upscaled 1-bit edges turn blocky). */
export const NO_SMOOTH_MAX_SCALE = 1.5

/** The render flags for a page: 0, plus NO_SMOOTHIMAGE for a 1-bit image at ≤ 1.5× native. */
export function renderFlagsFor(
  t: Pick<TriagePage, 'bitsPerPixel' | 'effectiveDpi'> | undefined,
  renderDpi: number,
  noSmooth1Bit = NO_SMOOTH_1BIT
): number {
  if (!noSmooth1Bit || !t || t.bitsPerPixel !== 1 || !t.effectiveDpi) return RENDER_FLAGS
  return renderDpi <= NO_SMOOTH_MAX_SCALE * t.effectiveDpi
    ? RENDER_FLAGS | FPDF_RENDER_NO_SMOOTHIMAGE
    : RENDER_FLAGS
}

/** The adaptive pass gains nothing below this DPI ratio (a re-render within 5% is the same). */
const MIN_GAIN = 1.05

/**
 * The adaptive re-render (§3.4.3): `request.dpi` capped at 600 DPI, at 2 × native for image-origin
 * pages, then at the pixel caps; null when that leaves no real gain over `renderDpi`.
 */
export function adaptiveRender(
  request: AdaptiveRequest,
  renderDpi: number,
  frame: { width: number; height: number },
  t: Pick<TriagePage, 'imageOrigin' | 'effectiveDpi'> | undefined,
  caps: PixelCaps
): { dpi: number; width: number; height: number } | null {
  let dpi = Math.min(ADAPTIVE_MAX_DPI, request.dpi)
  if (t?.imageOrigin && t.effectiveDpi) dpi = Math.min(dpi, 2 * t.effectiveDpi)
  dpi = Math.floor(dpi * 100) / 100
  const fit = fitRaster(frame.width, frame.height, dpi, caps)
  if (!(fit.dpi >= MIN_GAIN * renderDpi)) return null
  return fit
}

/**
 * When the page is noisy (at least `specksPerInk` specks per ink component) and the first read is
 * already good (char-weighted mean raw confidence ≥ `rawMean`), the adaptive read must score more
 * than `lead` times as much: on noisy print a bigger raster often scores a fraction of a percent
 * higher and reads worse. Anywhere else any lead wins, as before: on clean fax print (at most 0.12
 * specks per ink component) the small leads are real gains.
 *
 * [measured: 6 pt strips and Letter pages with 12 kinds of damage (noise, fax, low resolution, blur,
 * JPEG), up to 3 fonts. `rawMean` and `lead` were chosen on seeds 1-10: of 169 pages that got an
 * adaptive read, any lead keeps 27 that read better (by CER) and 24 that read worse; this rule keeps
 * 20 and 0. `specksPerInk` came later, after a sweep showed the rule without it cost clean fax pages
 * .0004 of recall: clean fax has at most 0.12, the noisy presets 0.27 or more, and it changes no
 * choice on seeds 1-10. On seeds used for neither (301-310 strips, 301-304 Letter pages split and
 * whole; 168 adaptive reads): any lead keeps 32 better and 31 worse, the rule 16 and 2; mean recall
 * .97442 to .97659, mean CER .01617 to .01551; clean fax unchanged. The cost is the small true gains
 * it turns down on print that is both noisy and well read. On those seeds the CER of low-resolution
 * noisy print rose by .0003 (its recall rose too, by .0014), and the recall of lightly noisy strips
 * fell by .0002 (their CER fell too, by .0001). Synthetic pages only.]
 */
export const KEEP_ADAPTIVE = { specksPerInk: 0.2, rawMean: 88, lead: 1.02 } as const

/**
 * Keep the adaptive result only when it scores higher (Σ conf × chars, §3.4.5), and clearly higher
 * when the page is noisy and its first read good (KEEP_ADAPTIVE): between two good reads of a noisy
 * page a small lead says nothing. The same rule for split and whole pages: splitting moves a score
 * by ~0.2%, which must not be what decides there.
 */
export function keepAdaptive(first: RecognizeOutcome, second: RecognizeOutcome): boolean {
  const score = passScore(first.raw)
  const { specks, ink } = first.stats
  const clearLead =
    specks >= KEEP_ADAPTIVE.specksPerInk * ink &&
    score >= KEEP_ADAPTIVE.rawMean * charCount(first.raw)
  return passScore(second.raw) > score * (clearLead ? KEEP_ADAPTIVE.lead : 1)
}

/** The affine from a result's OCR-copy pixels to the overlay frame (pt, bottom-left origin). */
export function overlayAffine(
  outcome: Pick<RecognizeOutcome, 'toSource'>,
  frame: { width: number; height: number },
  raster: { width: number; height: number }
): Affine {
  return compose(outcome.toSource, pixelToOverlay(frame, raster))
}
