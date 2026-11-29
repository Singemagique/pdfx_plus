import { getDocument } from 'pdfjs-dist'
import { partitionPages, readManifest, stripExtension } from './format'
import { findConverter } from './convert'
import { isFreshImageImport } from './images'
import { rendererPdfjsAssetOptions } from './pdfjs-assets'
import { deserializeMirror, type ImportedMirror } from './mirror'
import { compareIntegrity, integrityOf, isCanonAlg, type IntegrityComparison } from './canonicalize'
import type { DocEntry, PageEntry, PdfSource } from '../types'
import { IMAGE_IMPORT_PRODUCER } from '../../../shared/ocr/triage'
import { protectionOf, type SourceProtection } from './protection'

interface PageSize {
  width: number
  height: number
}

export interface LoadedSource {
  source: PdfSource
  sizes: PageSize[]
}

export interface ExportPageRef {
  sourceKey: string
  bytes: Uint8Array
  pageIndex: number
  protection?: SourceProtection
  /** PdfSource.plaintext: build.ts may copy it even when pdf-lib takes it for encrypted. */
  plaintext?: true
}

// A crafted PDF can advertise an enormous page count (or a shared/cyclic page tree)
// to exhaust renderer memory; refuse to materialize an absurd number of pages.
const MAX_PAGES = 10_000

/** The file needs a password to open at all (a user password): PDFx cannot open it yet. */
export class PasswordRequiredError extends Error {
  constructor() {
    super('the PDF needs a password to open')
    this.name = 'PasswordRequiredError'
  }
}

/** The file is encrypted with a handler pdf.js cannot open (public-key /Adobe.PubSec, ...). */
export class UnsupportedProtectionError extends Error {
  constructor(detail: string) {
    super(`the PDF uses protection PDFx can't open (${detail})`)
    this.name = 'UnsupportedProtectionError'
  }
}

/**
 * The reason to show when opening a file failed because of its protection, or null for any other
 * failure: the import flashes ("Could not open X", "Could not add files", ...) append it.
 */
export function protectionFailure(error: unknown): string | null {
  if (error instanceof PasswordRequiredError)
    return 'it needs a password to open, which PDFx doesn’t support yet'
  if (error instanceof UnsupportedProtectionError)
    return 'it is protected in a way PDFx can’t open yet'
  return null
}

/** `message` with the protection reason of `error` appended (": …"), when there is one. */
export const withProtectionFailure = (message: string, error: unknown): string => {
  const why = protectionFailure(error)
  return why ? `${message}: ${why}` : message
}

type Pdf = PdfSource['pdf']

/** pdf.js on `bytes`, with the protection failures as their own errors. */
async function openPdf(bytes: Uint8Array): Promise<Pdf> {
  try {
    // The asset options carry pdf.js's wasm decoders (CCITT/JBIG2/JPX scans render blank without
    // them), standard font data and CJK CMaps — see ./pdfjs-assets.
    return await getDocument({ data: bytes.slice(), ...rendererPdfjsAssetOptions() }).promise
  } catch (e) {
    const err = e as { name?: unknown; message?: unknown } | null
    // A user password: pdf.js asks for it (code 1, "No password given") [measured].
    if (err?.name === 'PasswordException') throw new PasswordRequiredError()
    // A security handler other than /Standard: "unknown encryption method", or an unsupported /V.
    if (typeof err?.message === 'string' && /encryption|crypto method/i.test(err.message))
      throw new UnsupportedProtectionError(err.message)
    throw e
  }
}

/**
 * The /Encrypt /Filter pdf.js read (its own parse, so a name in #-escapes is caught too), null
 * when pdf.js decrypts nothing (no /Encrypt in the newest trailer), or undefined when pdf.js could
 * not read the metadata. Undefined counts as not encrypted here, but not as `plaintext`: pdf-lib
 * then refuses it at export if it takes it for encrypted (build.ts), so ciphertext never reaches
 * an output either way.
 */
async function encryptFilter(pdf: Pdf): Promise<string | null | undefined> {
  try {
    const { info } = await pdf.getMetadata()
    const f = (info as { EncryptFilterName?: unknown } | null)?.EncryptFilterName
    return typeof f === 'string' ? f : null
  } catch {
    return undefined
  }
}

/**
 * An owner-password source decrypted (protection.ts): the plaintext with pdf.js reopened on it, or,
 * whenever anything does not check out, the original bytes and document, view-only. The decrypted
 * document must still have the page count the user is shown and no encryption left in pdf.js's
 * eyes, or PDFium's rewrite has diverged from what pdf.js opened.
 */
async function unlockSource(
  bytes: Uint8Array,
  pdf: Pdf
): Promise<{ pdf: Pdf; bytes: Uint8Array; protection: SourceProtection }> {
  const { unlockInWorker } = await import('./unlock-client')
  const result = await unlockInWorker(bytes)
  const protection = protectionOf(result)
  const viewOnly = { pdf, bytes, protection: { ...protection, readable: false } }
  if (!result.ok) return viewOnly
  let plain: Pdf
  try {
    plain = await openPdf(result.bytes)
  } catch {
    return viewOnly
  }
  if (plain.numPages !== pdf.numPages || (await encryptFilter(plain)) !== null) {
    // (undefined, unreadable metadata, is not trusted either.)
    await release(plain)
    return viewOnly
  }
  await release(pdf)
  return { pdf: plain, bytes: result.bytes, protection }
}

/**
 * Free a pdf.js document this module no longer uses, in its worker. Not `pdf.destroy()`: every
 * document shares the app's one pdf.js worker port (main.tsx `GlobalWorkerOptions.workerPort`), and
 * a loading task's destroy() also destroys the PDFWorker cached for that port, so a getDocument
 * racing it throws "the worker is being destroyed" and the next one builds a new PDFWorker on the
 * port [code reading, pdf.js 5.7; sequential opens in the app survived it]. Only the document's
 * own transport is torn down (pdf.js internals, so guarded: when they are not there, the document
 * is left to the garbage collector, with its worker-side copy).
 */
async function release(pdf: Pdf): Promise<void> {
  const transport = (pdf as unknown as { _transport?: { destroy?: () => Promise<void> } })
    ._transport
  try {
    await transport?.destroy?.()
  } catch {
    // Nothing else holds it.
  }
}

/**
 * Open `bytes` as a source. `name` (the file's name without its extension) is kept on the
 * protection of an encrypted one, for the messages that name it.
 */
export async function loadSource(bytes: Uint8Array, name?: string): Promise<LoadedSource> {
  let pdf = await openPdf(bytes)
  if (pdf.numPages > MAX_PAGES) {
    throw new Error(`PDF declares ${pdf.numPages} pages; refusing to load more than ${MAX_PAGES}`)
  }
  let data = bytes
  let protection: SourceProtection | undefined
  const filter = await encryptFilter(pdf)
  // Encrypted (owner password only, or pdf.js would not have opened it): decrypt it once, here.
  if (typeof filter === 'string') {
    const unlocked = await unlockSource(bytes, pdf)
    pdf = unlocked.pdf
    data = unlocked.bytes
    protection = unlocked.protection
    if (name) protection.fileName = name
  }
  const source: PdfSource = { id: crypto.randomUUID(), bytes: data, pdf }
  if (protection) source.protection = protection
  else if (filter === null) source.plaintext = true
  if (await madeFromImage(bytes, pdf)) source.origin = 'image'
  const sizes: PageSize[] = []
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i)
    const viewport = page.getViewport({ scale: 1 })
    // Clamp degenerate/non-finite page dimensions to ≥ 1 so pageScale (fit / width) stays finite —
    // a MediaBox like [0 0 0 792] would otherwise give width 0 → ∞ scale → NaN overlay geometry.
    const dim = (v: number): number => (Number.isFinite(v) && v > 0 ? v : 1)
    sizes.push({ width: dim(viewport.width), height: dim(viewport.height) })
  }
  return { source, sizes }
}

/**
 * Whether imageToPdf made these bytes: its Producer marker (DESIGN.md §3.4.1), read at creation
 * time only, i.e. on the array imageToPdf itself just returned. A file opened from disk is never
 * image-origin whatever its Producer says (a crafted one would skip triage); its pages still go
 * through Stage 0 and triage, which reads the /PDFxImportedImage mark for the DPI rule. The only
 * change the OCR triage makes to loading; a PDF without readable metadata is not an image import.
 */
async function madeFromImage(bytes: Uint8Array, pdf: PdfSource['pdf']): Promise<boolean> {
  if (!isFreshImageImport(bytes)) return false
  try {
    const { info } = await pdf.getMetadata()
    return (info as { Producer?: unknown } | null)?.Producer === IMAGE_IMPORT_PRODUCER
  } catch {
    return false
  }
}

export function pagesFromSource(
  source: PdfSource,
  sizes: PageSize[],
  indices: number[]
): PageEntry[] {
  return indices.map((pageIndex) => ({
    id: crypto.randomUUID(),
    source,
    pageIndex,
    width: sizes[pageIndex].width,
    height: sizes[pageIndex].height
  }))
}

export interface ImportResult {
  docs: DocEntry[]
  mirror: ImportedMirror | null
  /** pdfx-canon/1 tamper check; when `tampered`, the importer gates loading the (stale) edit mirror. */
  integrity: IntegrityComparison
}

const CLEAN: IntegrityComparison = { tampered: false, changedPages: [] }

/** Recompute pdfx-canon/1 over the bytes and compare to the manifest record (PRD §4.6 tamper gate). */
async function checkIntegrity(
  bytes: Uint8Array,
  record?: { canonAlg: string; flattenedSha256: string; pageHashes: string[] }
): Promise<IntegrityComparison> {
  if (!isCanonAlg(record?.canonAlg)) return CLEAN // unknown/absent alg → can't prove tampering
  try {
    return compareIntegrity(await integrityOf(bytes), record)
  } catch {
    return CLEAN // recompute failed → can't prove tampering, so don't block
  }
}

export async function importIntoDocs(filename: string, bytes: Uint8Array): Promise<ImportResult> {
  const { source, sizes } = await loadSource(bytes, stripExtension(filename))
  const manifest = await readManifest(source.pdf)
  const docs = partitionPages(manifest, source.pdf.numPages, stripExtension(filename)).map(
    (part) => ({
      id: crypto.randomUUID(),
      name: part.name,
      pages: pagesFromSource(source, sizes, part.indices)
    })
  )
  return {
    docs,
    mirror: manifest ? deserializeMirror(manifest, docs) : null,
    // The source's bytes: the plaintext of an encrypted .pdfx (the record was computed before
    // encryption), never the ciphertext.
    integrity: await checkIntegrity(source.bytes, manifest?.integrity)
  }
}

export const toExportPage = (page: PageEntry): ExportPageRef => {
  const ref: ExportPageRef = {
    sourceKey: page.source.id,
    bytes: page.source.bytes,
    pageIndex: page.pageIndex
  }
  if (page.source.protection) ref.protection = page.source.protection
  else if (page.source.plaintext) ref.plaintext = true
  return ref
}

export async function loadIncomingPages(
  files: { name: string; data: Uint8Array; path?: string }[],
  reference?: PageSize
): Promise<PageEntry[]> {
  const entries: PageEntry[] = []
  for (const file of files) {
    const conv = findConverter(file.name, file.data)
    const bytes = conv ? await conv.toPdf(file.name, file.data, reference, file.path) : file.data
    const { source, sizes } = await loadSource(
      bytes,
      stripExtension(conv ? conv.rename(file.name) : file.name)
    )
    entries.push(
      ...pagesFromSource(
        source,
        sizes,
        sizes.map((_, i) => i)
      )
    )
  }
  return entries
}
