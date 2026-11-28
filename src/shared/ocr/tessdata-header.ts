// The table of contents of a .traineddata file (Tesseract's TessdataManager format), read without
// parsing any component: a little-endian int32 entry count, then one int64 offset per entry (−1 =
// absent), each component running to the next present offset or the end of the file. Tesseract
// (TessdataManager::LoadMemBuffer) reads the components back to back from the end of the table,
// sizing each by the offsets' differences, so this parser insists the first one starts there and
// the offsets ascend: then the [start, end) it reports is exactly what the engine reads.
//
// PDFx reads this for language files it cannot verify by hash (Install from file…, DESIGN.md D6)
// before the engine ever sees them:
// - an embedded `lang.config` (component 0) can set ANY Tesseract parameter at Init (debug output,
//   `user_words_file` / `user_patterns_file` paths, `tessedit_write_images`, …), before the
//   loader's own settings. Official upstream files carry one too (tessdata_best ara, chi_sim,
//   chi_tra, hin, jpn, kor, …: mostly harmless settings such as `preserve_interword_spaces 1`), and
//   so do some of PDFx's own catalogue files, which are trusted by hash. An unverified file's
//   lang.config is therefore removed (`stripLangConfig`) instead of the file being refused: its
//   built-in settings are ignored, and the trial and the engine only ever see the stripped bytes;
// - a file without an LSTM model (component 17) is refused: this engine has no legacy recogniser.
// DOM-free and Electron-free (main and the OCR utility process both run it).

/** Tesseract's TessdataType indices that matter here (tessdatamanager.h). */
export const TESSDATA_LANG_CONFIG = 0
export const TESSDATA_LSTM = 17
/** TESSDATA_NUM_ENTRIES in Tesseract 5.x (VERSION is 23). */
export const TESSDATA_MAX_ENTRIES = 24

export type TessdataProblem =
  /** Too short, a bad entry count, or offsets outside the file / not back to back / not ascending. */
  | 'not-traineddata'
  /** No LSTM model: a legacy-only file, which this engine cannot use. */
  | 'no-lstm'
  /** Carries its own engine settings (lang.config). */
  | 'has-config'

export interface TessdataToc {
  /** Index → [start, end) for every present component. */
  components: Map<number, [number, number]>
  /** The entry count and byte order the table was written with. */
  entries: number
  bigEndian: boolean
}

/** Read the table of contents, or say what is wrong with it. Never throws. */
export function readTessdataToc(bytes: Uint8Array): TessdataToc | { problem: TessdataProblem } {
  if (bytes.byteLength < 4) return { problem: 'not-traineddata' }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let swap = false
  let n = view.getInt32(0, true)
  // Tesseract also reads big-endian files: a count too large for little-endian is byte-swapped.
  if (n < 1 || n > TESSDATA_MAX_ENTRIES) {
    const be = view.getInt32(0, false)
    if (be < 1 || be > TESSDATA_MAX_ENTRIES) return { problem: 'not-traineddata' }
    swap = true
    n = be
  }
  const headerEnd = 4 + 8 * n
  if (bytes.byteLength < headerEnd) return { problem: 'not-traineddata' }
  const present: Array<[number, number]> = []
  for (let i = 0; i < n; i++) {
    const off = view.getBigInt64(4 + 8 * i, !swap)
    if (off === -1n) continue
    if (off < BigInt(headerEnd) || off > BigInt(bytes.byteLength))
      return { problem: 'not-traineddata' }
    present.push([i, Number(off)])
  }
  if (present.length === 0) return { problem: 'not-traineddata' }
  // The engine reads the first component from the end of the table, whatever its offset says.
  if (present[0][1] !== headerEnd) return { problem: 'not-traineddata' }
  const components = new Map<number, [number, number]>()
  for (let k = 0; k < present.length; k++) {
    const [i, start] = present[k]
    const end = k + 1 < present.length ? present[k + 1][1] : bytes.byteLength
    // Tesseract writes components in index order; anything else is not a file it wrote.
    if (end < start) return { problem: 'not-traineddata' }
    components.set(i, [start, end])
  }
  return { components, entries: n, bigEndian: swap }
}

/** null when the file may go on to the engine's trial; otherwise why not. */
export function checkUntrustedTraineddata(bytes: Uint8Array): TessdataProblem | null {
  const toc = readTessdataToc(bytes)
  if ('problem' in toc) return toc.problem
  if (toc.components.has(TESSDATA_LANG_CONFIG)) return 'has-config'
  const lstm = toc.components.get(TESSDATA_LSTM)
  if (!lstm || lstm[1] <= lstm[0]) return 'no-lstm'
  return null
}

/**
 * The same file without its lang.config (component 0): the entry set to −1, its bytes cut out and
 * every later offset moved back by as many, in the file's own byte order. A file without one comes
 * back as it is (`stripped: false`, the same bytes). Never throws.
 */
export function stripLangConfig(
  bytes: Uint8Array
): { bytes: Uint8Array; stripped: boolean } | { problem: TessdataProblem } {
  const toc = readTessdataToc(bytes)
  if ('problem' in toc) return toc
  const config = toc.components.get(TESSDATA_LANG_CONFIG)
  if (!config) return { bytes, stripped: false }
  const [start, end] = config
  const cut = end - start
  const out = new Uint8Array(bytes.byteLength - cut)
  out.set(bytes.subarray(0, start), 0)
  out.set(bytes.subarray(end), start)
  const view = new DataView(out.buffer)
  const le = !toc.bigEndian
  view.setBigInt64(4 + 8 * TESSDATA_LANG_CONFIG, -1n, le)
  for (const [i, [s]] of toc.components)
    if (i !== TESSDATA_LANG_CONFIG) view.setBigInt64(4 + 8 * i, BigInt(s - cut), le)
  return { bytes: out, stripped: true }
}
