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
// silently dropped: an export that would remove a restriction is refused (`exportRefusal`), before
// the save dialog, with a message naming the document.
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

import type { DocEntry } from '../types'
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

/** Which save path asks (useExport). */
export type ExportKind = 'pdf' | 'pdfx' | 'zip' | 'sign'

/** An export refused because of a source's protection. Its message is the user-facing copy. */
export class ProtectedSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProtectedSourceError'
  }
}

/** The restrictions `rights` imposes, in words ("printing, copying text and changes"). */
export function deniedList(rights: number): string {
  const has = (bit: number): boolean => (rights & bit) !== 0
  const denied: string[] = []
  if (!has(RIGHT.print)) denied.push('printing')
  else if (!has(RIGHT.printHq)) denied.push('high-quality printing')
  if (!has(RIGHT.extract)) denied.push('copying text')
  if (!has(RIGHT.modify)) denied.push('changes')
  else if (!has(RIGHT.assemble)) denied.push('rearranging pages')
  // "Annotate" includes filling in form fields; "fill" alone allows only that.
  if (!has(RIGHT.annotate)) denied.push(has(RIGHT.fill) ? 'comments' : 'comments and form filling')
  if (denied.length < 2) return denied.join('')
  return `${denied.slice(0, -1).join(', ')} and ${denied[denied.length - 1]}`
}

/** The refusal copy for a page of document `name` whose source has `p` (not unrestricted). */
export function refusalMessage(name: string, p: SourceProtection): string {
  if (!p.readable) return `“${name}” is protected, and PDFx couldn’t prepare it for export.`
  return `“${name}” is protected: its permissions don’t allow ${deniedList(p.rights)}, and PDFx can’t yet save a copy that keeps those restrictions.`
}

/**
 * Why exporting `docs` must be refused, or null. Every page of a source whose author restricted
 * anything is refused for every kind of export: the output would be written unencrypted, so it
 * would silently drop the restriction. Names the first document holding such a page.
 */
export function exportRefusal(
  docs: readonly DocEntry[],
  _kind: ExportKind
): { message: string } | null {
  for (const doc of docs)
    for (const page of doc.pages) {
      const p = page.source.protection
      if (p && !isUnrestricted(p)) return { message: refusalMessage(doc.name, p) }
    }
  return null
}

/**
 * The backstop inside build.ts: throw when any page's source is not unrestricted (the hooks check
 * `exportRefusal` first, so this names no document).
 */
export function assertExportable(pages: readonly { protection?: SourceProtection }[]): void {
  for (const page of pages)
    if (page.protection && !isUnrestricted(page.protection))
      throw new ProtectedSourceError(refusalMessage('A protected source PDF', page.protection))
}

/**
 * Whether the OCR store may send the source to recognition. Every protected source stays
 * `protected` for now (1.1.4 parity): its plaintext bytes never leave the renderer.
 */
export const ocrPermitted = (p: SourceProtection | undefined): boolean => !p
