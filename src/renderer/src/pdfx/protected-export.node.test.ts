// Exports of owner-password ("permissions") protected sources (DESIGN.md §3.0 #17). Before 1.1.5
// copyExportPages loaded such a source with pdf-lib's `ignoreEncryption`, so the export copied the
// still-encrypted streams into an UNENCRYPTED file (no readable content, the ciphertext inside),
// and the object-stream layout failed to load at all. Now the source is decrypted when it is opened
// (loadSource), every export path builds from the plaintext, and the gate refuses what would drop a
// restriction. Each output here is read back by pdf.js and PDFium, and searched for the source's
// ciphertext.

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import 'pdfjs-dist/legacy/build/pdf.worker.mjs'

import { buildPdf, buildPdfx, type EditLayer } from './build'
import { integrityOf } from './canonicalize'
import { readManifest, type ExportPage } from './format'
import { unlockOwnerProtected } from './protection'
import { applyRedactedBytes, buildRedactedSources } from './redact-export'
import { importIntoDocs, loadSource, toExportPage } from './source'
import { unlockInWorker } from './unlock-client'
import { makePageKey, type Overlay } from '../edit/model'
import { extractorLeaks, rawLeaks } from './test-utils/leak-oracle'
import type { ProbePdfium } from './test-utils/ocr-layer'
import { loadTestPdfium } from '../test-utils/pdfium'
import type { DocEntry, PdfSource } from '../types'
import {
  P_ALL,
  P_NONE,
  REVISIONS,
  cipherWindowsFound,
  encryptedDoc,
  type EncryptedFixture,
  type Revision
} from '../../../shared/test-utils/standard-security'

vi.mock('pdfjs-dist', async () => await import('pdfjs-dist/legacy/build/pdf.mjs'))
vi.mock('./pdfjs-assets', () => ({ rendererPdfjsAssetOptions: () => ({ verbosity: 0 }) }))
vi.mock('./unlock-client', () => ({ unlockInWorker: vi.fn() }))

let pdfium: ProbePdfium

beforeAll(async () => {
  pdfium = await loadTestPdfium<ProbePdfium>()
})

beforeEach(() => {
  vi.mocked(unlockInWorker).mockImplementation(async (b) => unlockOwnerProtected(pdfium, b))
})

const LAYOUTS = ['classic', 'objstm'] as const

async function pdfjsTexts(bytes: Uint8Array): Promise<string[]> {
  const pdf = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise
  try {
    const out: string[] = []
    for (let i = 1; i <= pdf.numPages; i++) {
      const tc = await (await pdf.getPage(i)).getTextContent()
      out.push(tc.items.map((it) => ('str' in it ? it.str : '')).join(''))
    }
    return out
  } finally {
    await pdf.destroy()
  }
}

function pdfiumTexts(bytes: Uint8Array): string[] {
  const rt = pdfium.pdfium
  const ptr = rt.wasmExports.malloc(bytes.length)
  rt.HEAPU8.set(bytes, ptr)
  const doc = pdfium.FPDF_LoadMemDocument(ptr, bytes.length, '')
  try {
    expect(doc).not.toBe(0)
    expect(pdfium.FPDF_GetSecurityHandlerRevision(doc)).toBe(-1)
    const out: string[] = []
    for (let i = 0; i < pdfium.FPDF_GetPageCount(doc); i++) {
      const p = pdfium.FPDF_LoadPage(doc, i)
      const tp = pdfium.FPDFText_LoadPage(p)
      const n = pdfium.FPDFText_CountChars(tp)
      const buf = rt.wasmExports.malloc((n + 1) * 2)
      rt.HEAPU8.fill(0, buf, buf + (n + 1) * 2)
      if (n > 0) pdfium.FPDFText_GetText(tp, 0, n, buf)
      out.push(rt.UTF16ToString(buf).replace(/\s+/g, ' ').trim())
      rt.wasmExports.free(buf)
      pdfium.FPDFText_ClosePage(tp)
      pdfium.FPDF_ClosePage(p)
    }
    return out
  } finally {
    pdfium.FPDF_CloseDocument(doc)
    rt.wasmExports.free(ptr)
  }
}

/** The output reads correctly in both shipped engines and carries none of the ciphertext. */
async function expectClean(out: Uint8Array, f: EncryptedFixture, text: string[]): Promise<void> {
  expect(cipherWindowsFound(out, f.cipher)).toBe(0)
  expect((await PDFDocument.load(out, { ignoreEncryption: true })).isEncrypted).toBe(false)
  expect(await pdfjsTexts(out)).toEqual(text)
  expect(pdfiumTexts(out)).toEqual(text)
}

const docOf = (name: string, source: PdfSource, indices = [0, 1]): DocEntry => ({
  id: name,
  name,
  pages: indices.map((pageIndex) => ({ id: `${name}-${pageIndex}`, source, pageIndex, width: 612, height: 792 })) // prettier-ignore
})
const exportPages = (doc: DocEntry): ExportPage[] => doc.pages.map(toExportPage)

describe('encrypted bytes never reach an output', () => {
  for (const layout of LAYOUTS)
    it.each(REVISIONS)(
      `R%i ${layout}: still-encrypted bytes are refused, not copied`,
      async (R) => {
        const f = encryptedDoc(R, { layout, P: P_ALL })
        const page: ExportPage = { sourceKey: 's', bytes: f.bytes, pageIndex: 0 }
        await expect(buildPdf([page])).rejects.toThrow(/still encrypted/)
        await expect(buildPdfx([{ name: 'A', pages: [page] }], 'T')).rejects.toThrow(
          /still encrypted/
        )
      }
    )
})

describe('a fully permitted encrypted source exports through every path', () => {
  for (const layout of LAYOUTS)
    it.each(REVISIONS)(`R%i ${layout}: PDF, ZIP entry, Sign input, .pdfx`, async (R) => {
      const f = encryptedDoc(R, { layout, P: P_ALL, pages: 2 })
      const { source } = await loadSource(f.bytes)
      expect(source.protection).toMatchObject({ revision: R, readable: true })
      const doc = docOf('Doc', source)
      // Export PDF (pages reordered) and a ZIP entry (one buildPdf per document).
      const swapped = [...exportPages(doc)].reverse()
      await expectClean(await buildPdf(swapped), f, [f.text[1], f.text[0]])
      // The Sign path builds the same flat PDF, stripping signature fields.
      const flat = await buildPdf(exportPages(doc), undefined, { stripSignatureFields: true })
      await expectClean(flat, f, f.text)
      // .pdfx: the integrity record is over the plaintext, and it reopens untampered.
      const pdfx = await buildPdfx([{ name: 'Doc', pages: exportPages(doc) }], 'T')
      await expectClean(pdfx, f, f.text)
      const reopened = await importIntoDocs('T.pdfx', pdfx)
      expect(reopened.integrity.tampered).toBe(false)
      expect(reopened.docs.map((d) => d.name)).toEqual(['Doc'])
      await source.pdf.destroy()
    })

  it('a reopened .pdfx with edits keeps them, and a content edit is still caught', async () => {
    const f = encryptedDoc(6, { layout: 'objstm', P: P_ALL })
    const { source } = await loadSource(f.bytes)
    const doc = docOf('Doc', source)
    const key = makePageKey(source.id, 0)
    const highlight: Overlay = {
      id: 'h1',
      pageKey: key,
      z: 0,
      createdAt: 0,
      geom: { x: 70, y: 690, w: 200, h: 30, rotation: 0, opacity: 1 },
      type: 'highlight',
      color: { r: 1, g: 1, b: 0 }
    }
    const edits: EditLayer = { overlays: new Map([[key, [highlight]]]), attachments: new Map() }
    const pdfx = await buildPdfx([{ name: 'Doc', pages: exportPages(doc) }], 'T', edits)
    const pdf = await getDocument({ data: pdfx.slice(), verbosity: 0 }).promise
    const manifest = await readManifest(pdf as never)
    await pdf.destroy()
    expect(manifest?.integrity?.flattenedSha256).toBe((await integrityOf(pdfx)).flattenedSha256)
    const clean = await importIntoDocs('T.pdfx', pdfx)
    expect(clean.integrity.tampered).toBe(false)
    expect(clean.mirror?.overlays).toHaveLength(1)
    // Rewrite page 2's content (the manifest and its record stay): the gate must still fire.
    const lib = await PDFDocument.load(pdfx)
    const page = lib.getPage(1)
    const forged = PDFRawStream.of(lib.context.obj({}), new TextEncoder().encode('0 0 m 9 9 l S'))
    page.node.set(PDFName.of('Contents'), lib.context.register(forged))
    const tampered = await importIntoDocs('T.pdfx', await lib.save())
    expect(tampered.integrity).toEqual({ tampered: true, changedPages: [2] })
    await source.pdf.destroy()
  })
})

describe('restricted and unreadable sources are refused by every build', () => {
  it.each([P_NONE, P_NONE | 0x8 | 0x10, P_ALL & ~0x4])('P=%i', async (P) => {
    const { source } = await loadSource(encryptedDoc(6, { P }).bytes)
    const pages = exportPages(docOf('Doc', source))
    await expect(buildPdf(pages)).rejects.toThrow(/is protected/)
    await expect(buildPdfx([{ name: 'Doc', pages }], 'T')).rejects.toThrow(/is protected/)
    await source.pdf.destroy()
  })

  it('a source PDFium could not decrypt', async () => {
    const { source } = await loadSource(encryptedDoc(6, { identityStreams: true }).bytes)
    expect(source.protection?.readable).toBe(false)
    const doc = docOf('Doc', source)
    await expect(buildPdf(exportPages(doc))).rejects.toThrow(/couldn’t prepare/)
    // The redaction pass never takes its (encrypted) bytes either.
    const red: Overlay = {
      id: 'r',
      pageKey: makePageKey(source.id, 0),
      z: 0,
      createdAt: 0,
      geom: { x: 60, y: 690, w: 400, h: 40, rotation: 0, opacity: 1 },
      type: 'redaction',
      fill: { r: 0, g: 0, b: 0 }
    }
    const edits: EditLayer = { overlays: new Map([[red.pageKey, [red]]]), attachments: new Map() }
    await expect(buildRedactedSources(edits, [doc], { pdfium })).rejects.toThrow(/could not be prepared/) // prettier-ignore
    await source.pdf.destroy()
  })
})

describe('redaction of a permitted encrypted source (the leak oracle)', () => {
  const cases: [Revision, (typeof LAYOUTS)[number]][] = [
    [3, 'classic'],
    [6, 'classic'],
    [6, 'objstm']
  ]
  it.each(cases)(
    'R%i %s: the redacted line is gone from the file and both extractors',
    async (R, layout) => {
      const f = encryptedDoc(R, { layout, P: P_ALL })
      const { source } = await loadSource(f.bytes)
      const doc = docOf('Doc', source)
      const key = makePageKey(source.id, 0)
      const red: Overlay = {
        id: 'r',
        pageKey: key,
        z: 0,
        createdAt: 0,
        geom: { x: 60, y: 690, w: 400, h: 40, rotation: 0, opacity: 1 },
        type: 'redaction',
        fill: { r: 0, g: 0, b: 0 }
      }
      const edits: EditLayer = { overlays: new Map([[key, [red]]]), attachments: new Map() }
      const redacted = await buildRedactedSources(edits, [doc], { pdfium, report: true })
      expect(redacted.has(source.id)).toBe(true)
      const out = await buildPdf(applyRedactedBytes(exportPages(doc), redacted), edits)
      const secret = { words: [f.text[0]], uniqueCps: [] }
      expect(await rawLeaks(out, secret)).toEqual([])
      expect(await extractorLeaks(pdfium, out, secret)).toEqual([])
      expect(cipherWindowsFound(out, f.cipher)).toBe(0)
      expect((await pdfjsTexts(out))[1]).toBe(f.text[1])
      await source.pdf.destroy()
    }
  )
})
