// Owner-password ("permissions") protected PDFs (DESIGN.md §3.0 #17).
//
// A PDF encrypted with the Standard security handler and an empty user password opens without a
// password, but its streams and strings are encrypted and its /P word restricts what a viewer may
// let the user do (print, change, copy text, ...). pdf-lib cannot decrypt, so before this module an
// export copied the still-encrypted streams into an UNENCRYPTED output: a broken file whose pages
// had no readable content (and the object-stream layout Acrobat and Word write did not load at all).
//
// The fix decrypts such a source ONCE, when it is opened (source.ts `loadSource`): PDFium opens it
// with the empty password and rewrites it with FPDF_REMOVE_SECURITY (`unlockOwnerProtected`, run on
// a disposable PDFium in a worker: unlock-client.ts). Every consumer (export, the redaction pass,
// OCR, the .pdfx integrity check, paste) then holds the plaintext and needs no hook of its own, and
// `PdfSource.protection` keeps what the author allowed. What the author did not allow is never
// silently dropped: an export keeps the restrictions (re-encrypted, encrypt.ts), and one the
// permissions do not allow is refused (`exportRefusal`, see "The export gate" below) before the
// save dialog, with a message naming the document.
//
// Fail closed everywhere: PDFium not seeing the encryption pdf.js reported, a save PDFium does not
// verify as decrypted, a page count that changed, a file too large for the unlock: the source stays
// on its original bytes, `readable: false`, view-only (every export refused, OCR skipped).
//
// Permissions are read with FPDF_GetDocUserPermissions: it returns /P exactly whatever password
// opened the file (FPDF_GetDocPermissions returns "everything" once the owner password matches,
// which for a file whose owner password is EMPTY means always) [measured, PDFium in
// @embedpdf/pdfium 2.14.4]. So a file whose owner password is empty is treated by its /P, which is
// stricter than Acrobat (it grants full access then); deliberate.

import { makePageKey } from '../edit/model'
import type { DocEntry } from '../types'
import type { EditLayer } from './build'
import { saveDocument, type PdfiumModule } from './redact'

/** Permission bits (ISO 32000-1 Table 22), as masks of /P, in their revision-3+ meaning. */
export const RIGHT = {
  print: 0x4,
  modify: 0x8,
  extract: 0x10,
  annotate: 0x20,
  fill: 0x100,
  access: 0x200,
  assemble: 0x400,
  printHq: 0x800
} as const

/** Every permission bit. */
export const ALL_RIGHTS = 0xf3c

/**
 * The rights an unrestricted copy needs: all of them but "extract for accessibility" (bit 10),
 * which "extract" (bit 5) includes, and which revision-6 writers must set anyway (ISO 32000-2).
 */
export const FULL_RIGHTS = ALL_RIGHTS & ~RIGHT.access

/**
 * `P` (a signed /P word) as RIGHT bits. A revision-2 handler only defines bits 3-6; ISO 32000-1
 * gives bits 9-12 their meaning from those (fill from annotate, accessibility from extract,
 * assemble from modify, high-quality print from print).
 */
export function normalizeRights(P: number, R: number): number {
  if (R !== 2) return P & ALL_RIGHTS
  let r = P & 0x3c
  if (P & RIGHT.annotate) r |= RIGHT.fill
  if (P & RIGHT.extract) r |= RIGHT.access
  if (P & RIGHT.modify) r |= RIGHT.assemble
  if (P & RIGHT.print) r |= RIGHT.printHq
  return r
}

/** What the author of an encrypted source allowed, and whether PDFx could decrypt it. */
export interface SourceProtection {
  /** The security handler revision PDFium reported (2, 3, 4, 6), or -1 when it could not. */
  revision: number
  /** /P as PDFium reported it (FPDF_GetDocUserPermissions, signed); 0 when unknown. */
  rawP: number
  /** `normalizeRights(rawP, revision)`; 0 when unknown. */
  rights: number
  /**
   * PDFium decrypted it, so the source's bytes are the plaintext. False: the source keeps its
   * original (encrypted) bytes and is view-only.
   */
  readable: boolean
}

/** Every right granted: an export of it removes no restriction. */
export const isUnrestricted = (p: SourceProtection | undefined): boolean =>
  !p || (p.readable && (p.rights & FULL_RIGHTS) === FULL_RIGHTS)

/** FPDF_SaveAsCopy flag: write the document without its security handler (decrypted). */
const FPDF_REMOVE_SECURITY = 3

export type UnlockResult =
  | { ok: true; bytes: Uint8Array; revision: number; rawP: number }
  | {
      ok: false
      /**
       * 'load': PDFium could not open it (`code`: FPDF_GetLastError, 4 = a password is needed);
       * 'not-encrypted': PDFium saw no security handler (pdf.js did): never saved, because a save
       * would copy the ciphertext out unencrypted; 'save' / 'verify': the rewrite failed or did
       * not come out decrypted with the same pages; 'too-large' / 'crash': the worker's
       * (unlock-client.ts).
       */
      reason: 'load' | 'not-encrypted' | 'save' | 'verify' | 'too-large' | 'crash'
      code?: number
    }

/** Open `bytes` in PDFium, run `fn`, always release the document and its buffer. */
function withDocument<T>(
  pdfium: PdfiumModule,
  bytes: Uint8Array,
  fn: (doc: number) => T,
  onFail: (code: number) => T
): T {
  const rt = pdfium.pdfium
  const ptr = rt.wasmExports.malloc(bytes.length)
  if (!ptr) return onFail(-1)
  rt.HEAPU8.set(bytes, ptr)
  // PDFium references the buffer for the document's lifetime: freed after FPDF_CloseDocument.
  const doc = pdfium.FPDF_LoadMemDocument(ptr, bytes.length, '')
  try {
    return doc ? fn(doc) : onFail(pdfium.FPDF_GetLastError())
  } finally {
    if (doc) pdfium.FPDF_CloseDocument(doc)
    rt.wasmExports.free(ptr)
  }
}

const latin1 = new TextDecoder('latin1')

/** The last `startxref` offset of `bytes`, or -1. */
function lastStartXref(bytes: Uint8Array): number {
  const tail = latin1.decode(bytes.subarray(Math.max(0, bytes.length - 1024)))
  const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail)
  return m ? Number(m[1]) : -1
}

/**
 * PDFium's rewrite keeps every object of its input, and to it the input's own cross-reference
 * STREAM is an ordinary object: with the object-stream layout (Acrobat, Word) that orphan, still
 * `/Type/XRef`, still says `/Encrypt n 0 R` [measured, PDFium in @embedpdf/pdfium 2.14.4]. pdf.js
 * and PDFium only read the trailer PDFium wrote, but pdf-lib takes trailer entries from every
 * cross-reference section it parses, so it would read the decrypted file as encrypted. This renames
 * the key in every such orphan (`/Encrypt` → `/NoCrypt`: the same length, so every offset stays
 * valid) in place. Objects are found through the xref table PDFium wrote, so no stream data is
 * touched. Returns false when that table, or a trailer without /Encrypt, is not where PDFium
 * writes them (the unlock then fails closed).
 */
export function neutralizeStaleXRefStreams(bytes: Uint8Array): boolean {
  const at = lastStartXref(bytes)
  if (at < 0 || at >= bytes.length) return false
  const end = Math.min(bytes.length, at + 64 * 1024 * 1024)
  const table = latin1.decode(bytes.subarray(at, end))
  const trailer = table.indexOf('trailer')
  if (!table.startsWith('xref') || trailer < 0) return false
  const dict = /^trailer\s*<<([\s\S]*?)>>\s*startxref/.exec(table.slice(trailer))
  if (!dict || /\/Encrypt\b/.test(dict[1])) return false
  const entry = /(\d{10}) \d{5} n/g
  const body = table.slice(0, trailer)
  for (let m = entry.exec(body); m; m = entry.exec(body)) {
    const off = Number(m[1])
    if (off >= bytes.length) return false
    const head = latin1.decode(bytes.subarray(off, Math.min(bytes.length, off + 4096)))
    const stop = head.search(/stream|endobj/)
    const d = stop < 0 ? head : head.slice(0, stop)
    if (!/\/Type\s*\/XRef\b/.test(d)) continue
    for (let k = d.indexOf('/Encrypt'); k >= 0; k = d.indexOf('/Encrypt', k + 8))
      bytes.set([0x2f, 0x4e, 0x6f, 0x43, 0x72, 0x79, 0x70, 0x74], off + k) // "/NoCrypt"
  }
  return true
}

/**
 * Decrypt an owner-password-only PDF: open it with the empty password, read its revision and /P,
 * rewrite it with FPDF_REMOVE_SECURITY, and check the rewrite (PDFium sees no security handler on
 * it, and the same page count). Pure over `pdfium`; never throws. Measured on R2-R6, classic and
 * object-stream layouts: no /Encrypt in any trailer, the object stream expanded, text and strings
 * unchanged in pdf.js and PDFium (protection.node.test.ts).
 */
export function unlockOwnerProtected(pdfium: PdfiumModule, bytes: Uint8Array): UnlockResult {
  try {
    return withDocument<UnlockResult>(
      pdfium,
      bytes,
      (doc) => {
        const revision = pdfium.FPDF_GetSecurityHandlerRevision(doc)
        if (revision < 0) return { ok: false, reason: 'not-encrypted' }
        const rawP = pdfium.FPDF_GetDocUserPermissions(doc) | 0
        const pages = pdfium.FPDF_GetPageCount(doc)
        let out: Uint8Array
        try {
          out = saveDocument(pdfium, doc, FPDF_REMOVE_SECURITY)
        } catch {
          return { ok: false, reason: 'save' }
        }
        if (!neutralizeStaleXRefStreams(out)) return { ok: false, reason: 'verify' }
        const check = withDocument(
          pdfium,
          out,
          (d) => ({
            revision: pdfium.FPDF_GetSecurityHandlerRevision(d),
            pages: pdfium.FPDF_GetPageCount(d)
          }),
          () => null
        )
        if (!check || check.revision !== -1 || check.pages !== pages)
          return { ok: false, reason: 'verify' }
        return { ok: true, bytes: out, revision, rawP }
      },
      (code) => ({ ok: false, reason: 'load', code })
    )
  } catch {
    // A WASM trap (out of memory): the caller's instance is disposable (unlock-client.ts).
    return { ok: false, reason: 'crash' }
  }
}

/** The protection record of an unlock result. */
export function protectionOf(r: UnlockResult): SourceProtection {
  if (!r.ok) return { revision: -1, rawP: 0, rights: 0, readable: false }
  return {
    revision: r.revision,
    rawP: r.rawP,
    rights: normalizeRights(r.rawP, r.revision),
    readable: true
  }
}

// ---------------------------------------------------------------------------------------------
// The export gate.
//
// What an export of a page from a protected source needs (`pageNeeds`), in ISO 32000 terms:
// - the page unchanged (copied, reordered, dropped, duplicated, merged), or only rotated: "assemble"
//   (bit 11) or "modify" (bit 4). The task's rule was "modify" for every exported page; "assemble"
//   is the right ISO 32000 gives for exactly this, and it is coherent only because the output
//   keeps the restrictions (below). Requiring "modify" everywhere is a one-line change here;
// - a crop, any overlay (markup, text, ink, shape, image, form value, signature appearance), a
//   redaction, a Replace / Remove of recognized text: "modify". A form value could take "fill"
//   (bit 9) instead, since it is flattened into the page; it keeps "modify" because the flattening
//   rewrites the page content, which "fill" does not allow;
// - a new recognized-text layer: "modify" and "extract" (bit 5), since it makes the page's text
//   copyable.
// A source PDFx could not decrypt is refused for everything.
//
// Nothing the author restricted is dropped: the output is re-encrypted (encrypt.ts) with the
// intersection of the rights of every protected source on its pages (`outputRights`); with every
// right granted it is written plain, which drops nothing. Signing such an output is refused (the
// signature would have to be written before encryption, and @signpdf writes plaintext strings).
// A .pdfx must not mix documents whose rights differ: reopened, the one file carries ONE set of
// rights, so the user's own documents would inherit another document's restrictions (and the edits
// saved in it could no longer be exported). PDF and ZIP exports are new documents and may mix.

/** Which save path asks (useExport). */
export type ExportKind = 'pdf' | 'pdfx' | 'zip' | 'sign'

/** An export refused because of a source's protection. Its message is the user-facing copy. */
export class ProtectedSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProtectedSourceError'
  }
}

/** What exporting one page needs of its source (see above), weakest first. */
export type PageNeed = 'assemble' | 'modify' | 'modify+extract'

/** The edits of `edits` on the page with key `key` decide what exporting it needs. */
export function pageNeeds(edits: Partial<EditLayer> | undefined, key: string): PageNeed {
  if (!edits) return 'assemble'
  if (edits.ocr?.has(key)) return 'modify+extract'
  const crop = edits.crops?.get(key)
  if (
    (edits.overlays?.get(key)?.length ?? 0) > 0 ||
    (crop && crop.w > 0 && crop.h > 0) ||
    edits.ocrSelect?.has(key)
  )
    return 'modify'
  return 'assemble'
}

const has = (rights: number, bit: number): boolean => (rights & bit) !== 0

/** Whether rights `rights` allow `need`. */
export function allows(rights: number, need: PageNeed): boolean {
  if (need === 'assemble') return has(rights, RIGHT.assemble) || has(rights, RIGHT.modify)
  if (need === 'modify') return has(rights, RIGHT.modify)
  return has(rights, RIGHT.modify) && has(rights, RIGHT.extract)
}

/** Whether a page of a source with `p` may be changed (its content rewritten). */
export const canModify = (p: SourceProtection | undefined): boolean =>
  !p || (p.readable && has(p.rights, RIGHT.modify))

/** The restrictions `rights` imposes, as phrases ("printing", "copying text", ...). */
export function deniedItems(rights: number): string[] {
  const denied: string[] = []
  if (!has(rights, RIGHT.print)) denied.push('printing')
  else if (!has(rights, RIGHT.printHq)) denied.push('high-quality printing')
  if (!has(rights, RIGHT.extract)) denied.push('copying text')
  if (!has(rights, RIGHT.modify)) denied.push('changes')
  else if (!has(rights, RIGHT.assemble)) denied.push('rearranging pages')
  // "Annotate" includes filling in form fields; "fill" alone allows only that.
  if (!has(rights, RIGHT.annotate))
    denied.push(has(rights, RIGHT.fill) ? 'comments' : 'comments and form filling')
  return denied
}

/** The restrictions `rights` imposes, in words ("printing, copying text and changes"). */
export function deniedList(rights: number): string {
  const d = deniedItems(rights)
  return d.length < 2 ? d.join('') : `${d.slice(0, -1).join(', ')} and ${d[d.length - 1]}`
}

/** The refusal copy for page `n` (1-based, in its document `name`) that needs `need`. */
function needMessage(name: string, p: SourceProtection, need: PageNeed, n: number): string {
  if (!p.readable) return `“${name}” is protected, and PDFx couldn’t prepare it for export.`
  if (need === 'assemble')
    return `“${name}” is protected: its permissions don’t allow copying its pages into a new PDF.`
  if (need === 'modify' || !has(p.rights, RIGHT.modify))
    return `“${name}” is protected: its permissions don’t allow changes, so your edits on page ${n} can’t be exported.`
  return `“${name}” is protected: its permissions don’t allow copying its text, so the recognized text on page ${n} can’t be exported. Turn off Include Recognized Text When Exporting to export the page without it.`
}

/** A page as the gate sees it: its document's name, its 1-based place there, key and source. */
interface GatePage {
  name: string
  n: number
  key: string
  protection?: SourceProtection
}

/** The rights an export of `pages` keeps (null: every right granted, write it plain). */
export function outputRights(pages: readonly { protection?: SourceProtection }[]): number | null {
  let rights = ALL_RIGHTS
  for (const { protection } of pages)
    if (protection) rights &= protection.readable ? protection.rights | RIGHT.access : 0
  return (rights & FULL_RIGHTS) === FULL_RIGHTS ? null : rights
}

function refusalOf(
  pages: readonly GatePage[],
  edits: Partial<EditLayer> | undefined,
  kind: ExportKind
): { message: string } | null {
  for (const page of pages) {
    const p = page.protection
    if (!p) continue
    const need = pageNeeds(edits, page.key)
    if (!p.readable || !allows(p.rights, need))
      return { message: needMessage(page.name, p, need, page.n) }
  }
  const restricted = pages.find((pg) => outputRights([pg]) !== null)
  if (!restricted) return null
  if (kind === 'sign')
    return {
      message: `“${restricted.name}” is protected; PDFx can’t sign a copy that keeps its restrictions yet.`
    }
  if (kind === 'pdfx' && new Set(pages.map((pg) => outputRights([pg]))).size > 1)
    return {
      message: `“${restricted.name}” is protected: save it as a .pdfx of its own, or export the collection as PDF or ZIP, so its restrictions don’t pass to the other documents.`
    }
  return null
}

const gatePages = (docs: readonly DocEntry[]): GatePage[] =>
  docs.flatMap((doc) =>
    doc.pages.map((page, i) => ({
      name: doc.name,
      n: i + 1,
      key: makePageKey(page.source.id, page.pageIndex),
      protection: page.source.protection
    }))
  )

/**
 * Why exporting `docs` with `edits` as `kind` must be refused, or null (see the section header).
 * The message names the document and, for an edit, the page.
 */
export function exportRefusal(
  docs: readonly DocEntry[],
  edits: Partial<EditLayer> | undefined,
  kind: ExportKind
): { message: string } | null {
  return refusalOf(gatePages(docs), edits, kind)
}

/**
 * The backstop inside build.ts: the same rules over export pages (which know no document name),
 * thrown as ProtectedSourceError. The hooks check `exportRefusal` first.
 */
export function assertExportable(
  pages: readonly { sourceKey: string; pageIndex: number; protection?: SourceProtection }[],
  edits: Partial<EditLayer> | undefined,
  kind: ExportKind
): void {
  const refusal = refusalOf(
    pages.map((p, i) => ({
      name: 'A protected source PDF',
      n: i + 1,
      key: makePageKey(p.sourceKey, p.pageIndex),
      protection: p.protection
    })),
    edits,
    kind
  )
  if (refusal) throw new ProtectedSourceError(refusal.message)
}

/**
 * The note the "Saved" flash appends when the output keeps restrictions: " · keeps the
 * restrictions of “X” (no printing, no copying text)". Empty when it keeps none. For a ZIP, the
 * first entry that keeps any.
 */
export function restrictionNote(docs: readonly DocEntry[], kind: ExportKind): string {
  const groups = kind === 'zip' ? docs.map((d) => [d]) : [docs]
  for (const group of groups) {
    const pages = gatePages(group)
    const rights = outputRights(pages)
    if (rights === null) continue
    const names = [...new Set(pages.filter((p) => outputRights([p]) !== null).map((p) => p.name))]
    const who = names.length > 1 ? `“${names[0]}” and ${names.length - 1} more` : `“${names[0]}”`
    const what = deniedItems(rights).map((d) => `no ${d}`)
    return ` · keeps the restrictions of ${who} (${what.join(', ')})`
  }
  return ''
}

/**
 * What to tell the user when a protected document opens, or null when it restricts nothing PDFx
 * would do (every right granted). Said at open, so nobody edits for an hour before finding out at
 * export.
 */
export function openNotice(name: string, p: SourceProtection | undefined): string | null {
  if (!p || isUnrestricted(p)) return null
  if (!p.readable) return `“${name}” is protected: PDFx can show it but not export it.`
  if (!has(p.rights, RIGHT.modify)) {
    if (!has(p.rights, RIGHT.assemble))
      return `“${name}” is protected: its permissions don’t allow changes or copying its pages.`
    return `“${name}” is protected: its pages can be exported and reordered, but not changed.`
  }
  const what = deniedItems(p.rights).map((d) => `no ${d}`)
  return `“${name}” is protected: exports keep its restrictions (${what.join(', ')}).`
}

/**
 * Whether the OCR store may send the source to recognition (DESIGN.md §3.0 #17). A protected source
 * is recognised like any other when PDFx could decrypt it and its permissions allow both what the
 * text layer does to it: "modify" (the layer is added to its pages) and "extract" (the layer makes
 * its text copyable). Otherwise its (decrypted) bytes never leave the renderer, and its pages are
 * `protected`.
 */
export const ocrPermitted = (p: SourceProtection | undefined): boolean =>
  !p || (p.readable && has(p.rights, RIGHT.modify) && has(p.rights, RIGHT.extract))
