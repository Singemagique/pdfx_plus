import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { SourceProtection } from './pdfx/protection'

export interface PdfSource {
  id: string
  bytes: Uint8Array
  pdf: PDFDocumentProxy
  /**
   * `'image'` when PDFx made these bytes from an imported image (imageToPdf's Producer marker,
   * read at load): such a source skips OCR triage and is auto-recognised (DESIGN.md §3.4.1, D4).
   */
  origin?: 'image'
  /**
   * Set when the file was encrypted (owner password only; pdfx/protection.ts): what its author
   * allowed. When `readable`, `bytes` and `pdf` are the DECRYPTED document, so nothing downstream
   * ever sees ciphertext; otherwise `bytes` are the original file and the source is view-only.
   */
  protection?: SourceProtection
  /**
   * Set when pdf.js read the file and found nothing to decrypt (no /Encrypt in its newest
   * trailer): the bytes are exactly what the viewer shows. pdf-lib takes trailer entries from every
   * cross-reference section, so a file "unprotected" by an appended update (an older trailer still
   * says /Encrypt) looks encrypted to it; the export copies such a source as it is (build.ts
   * `loadPlain`), as 1.1.4 did.
   */
  plaintext?: true
}

export interface PageEntry {
  id: string
  source: PdfSource
  pageIndex: number
  width: number
  height: number
}

export interface DocEntry {
  id: string
  name: string
  pages: PageEntry[]
}
