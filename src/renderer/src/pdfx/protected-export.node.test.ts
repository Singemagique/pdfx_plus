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
import { ALL_RIGHTS, RIGHT, unlockAndCheck, unlockOwnerProtected } from './protection'
import { encryptPdf, permissionWord } from './encrypt'
import { withOcrLayer } from './ocr-export'
import { handPage } from './test-utils/ocr-layer'
import { pack } from '../../../shared/ocr/types'
import type { BuildReport } from './build'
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
  holdsText,
  staleEncryptDoc,
  type EncryptedFixture,
  type Revision
} from '../../../shared/test-utils/standard-security'

vi.mock('pdfjs-dist', async () => await import('pdfjs-dist/legacy/build/pdf.mjs'))
vi.mock('./pdfjs-assets', () => ({ rendererPdfjsAssetOptions: () => ({ verbosity: 0 }) }))
vi.mock('./unlock-client', () => ({ unlockInWorker: vi.fn() }))

// Every R6 output costs a few Algorithm 2.B rounds, and the matrices build many: the default 5 s
// is too tight when the whole suite runs in parallel.
vi.setConfig({ testTimeout: 60_000 })

let pdfium: ProbePdfium

beforeAll(async () => {
  pdfium = await loadTestPdfium<ProbePdfium>()
})

beforeEach(() => {
  vi.mocked(unlockInWorker).mockImplementation(async (b) => unlockAndCheck(pdfium, b))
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

/** PDFium's text per page (opened with the empty password), its revision and /P. */
function pdfiumRead(bytes: Uint8Array): { text: string[]; revision: number; P: number } {
  const rt = pdfium.pdfium
  const ptr = rt.wasmExports.malloc(bytes.length)
  rt.HEAPU8.set(bytes, ptr)
  const doc = pdfium.FPDF_LoadMemDocument(ptr, bytes.length, '')
  try {
    expect(doc).not.toBe(0)
    const revision = pdfium.FPDF_GetSecurityHandlerRevision(doc)
    const P = pdfium.FPDF_GetDocUserPermissions(doc) | 0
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
    return { text: out, revision, P }
  } finally {
    pdfium.FPDF_CloseDocument(doc)
    rt.wasmExports.free(ptr)
  }
}

/**
 * The output reads correctly in both shipped engines (with the empty password) and carries none of
 * the source's ciphertext; `rights` null: written plain, else re-encrypted (R6) keeping `rights`.
 */
async function expectClean(
  out: Uint8Array,
  f: EncryptedFixture,
  text: string[],
  rights: number | null = null
): Promise<void> {
  expect(cipherWindowsFound(out, f.cipher)).toBe(0)
  expect((await PDFDocument.load(out, { ignoreEncryption: true })).isEncrypted).toBe(
    rights !== null
  )
  expect(await pdfjsTexts(out)).toEqual(text)
  const read = pdfiumRead(out)
  expect(read.text).toEqual(text)
  if (rights === null) expect(read.revision).toBe(-1)
  else expect({ revision: read.revision, P: read.P }).toEqual({ revision: 6, P: permissionWord(rights) }) // prettier-ignore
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

describe('sources pdf-lib alone takes for encrypted', () => {
  it('an object-stream file with a cross-reference dictionary longer than 4 KiB exports', async () => {
    // 1.1.5 before the fix: the unlock "succeeded", then every export failed after the save
    // dialog with "the source PDF is still encrypted" (the stale /Encrypt was not renamed).
    const f = encryptedDoc(6, { layout: 'objstm', P: P_ALL, xrefExtra: `/Pad [${'0 '.repeat(3000)}]` }) // prettier-ignore
    const { source } = await loadSource(f.bytes)
    expect(source.protection?.readable).toBe(true)
    await expectClean(await buildPdf(exportPages(docOf('Doc', source))), f, f.text)
    await source.pdf.destroy()
  })

  it('a plaintext file whose OLDER trailer says /Encrypt exports, as in 1.1.4', async () => {
    const f = staleEncryptDoc()
    const { source } = await loadSource(f.bytes)
    const out = await buildPdf(exportPages(docOf('Doc', source)))
    expect(await pdfjsTexts(out)).toEqual(f.text)
    expect((await PDFDocument.load(out)).isEncrypted).toBe(false)
    // Without the flag pdf.js's reading gives, the same bytes are still refused, never copied.
    const page: ExportPage = { sourceKey: 's', bytes: f.bytes, pageIndex: 0 }
    await expect(buildPdf([page])).rejects.toThrow(/still encrypted/)
    await source.pdf.destroy()
  })

  it('integrityOf refuses encrypted bytes (a view-only .pdfx is never hashed as ciphertext)', async () => {
    await expect(integrityOf(encryptedDoc(6).bytes)).rejects.toThrow(/encrypted/)
  })
})

describe('a restricted source exports what its permissions allow, and keeps its restrictions', () => {
  const OCR = pack(
    handPage([{ y: 300, size: 20, words: [{ t: 'Recognized', x: 40, w: 140 }] }], {
      engineId: 'test/enc',
      langs: ['eng']
    })
  )
  const highlight = (key: string): Overlay => ({
    id: 'h',
    pageKey: key,
    z: 0,
    createdAt: 0,
    geom: { x: 70, y: 690, w: 200, h: 30, rotation: 0, opacity: 1 },
    type: 'highlight',
    color: { r: 1, g: 1, b: 0 }
  })
  const base = (): EditLayer => ({ overlays: new Map(), attachments: new Map() })
  const EDITS: Record<string, (key: string) => EditLayer | undefined> = {
    none: () => undefined,
    rotate: (k) => ({ ...base(), rotations: new Map([[k, 90]]) }),
    overlay: (k) => ({ ...base(), overlays: new Map([[k, [highlight(k)]]]) }),
    crop: (k) => ({ ...base(), crops: new Map([[k, { x: 10, y: 10, w: 500, h: 700 }]]) }),
    ocrLayer: (k) => ({ ...base(), ocr: new Map([[k, OCR]]) })
  }
  const GRANTS: Record<string, number> = {
    nothing: 0,
    assemble: RIGHT.assemble,
    modify: RIGHT.modify,
    'modify+extract': RIGHT.modify | RIGHT.extract,
    all: ALL_RIGHTS
  }
  const ALLOWED: Record<string, string[]> = {
    nothing: [],
    assemble: ['none', 'rotate'],
    modify: ['none', 'rotate', 'overlay', 'crop'],
    'modify+extract': Object.keys(EDITS),
    all: Object.keys(EDITS)
  }

  it.each(Object.keys(GRANTS))('R6 granting %s: rights × edits through buildPdf', async (grant) => {
    const rights = GRANTS[grant]
    const f = encryptedDoc(6, { P: P_NONE | rights })
    const { source } = await loadSource(f.bytes)
    const key = makePageKey(source.id, 0)
    for (const [edit, layer] of Object.entries(EDITS)) {
      const run = buildPdf(exportPages(docOf('Doc', source)), layer(key))
      if (!ALLOWED[grant].includes(edit)) {
        await expect(run, `${grant} / ${edit}`).rejects.toThrow(/is protected/)
        continue
      }
      const out = await run
      const kept = grant === 'all' ? null : rights | RIGHT.access
      if (edit !== 'ocrLayer') {
        await expectClean(out, f, f.text, kept)
        continue
      }
      // The new layer is searchable in both engines, beside the page's own text.
      expect(cipherWindowsFound(out, f.cipher)).toBe(0)
      const [p1] = await pdfjsTexts(out)
      expect(p1).toContain('Recognized')
      expect(p1).toContain(f.text[0])
      expect(pdfiumRead(out).text[0]).toContain('Recognized')
    }
    await source.pdf.destroy()
  })

  it('.pdfx, ZIP entries, a merged PDF and Sign', async () => {
    const f = encryptedDoc(6, { P: P_NONE | RIGHT.assemble | RIGHT.print })
    const { source } = await loadSource(f.bytes)
    const own = encryptedDoc(0)
    const { source: mine } = await loadSource(own.bytes)
    const locked = docOf('Locked', source)
    const plain = docOf('Mine', mine)
    const keep = RIGHT.assemble | RIGHT.print | RIGHT.access
    // .pdfx of the restricted document alone: re-encrypted, record tagged for decryption.
    const pdfx = await buildPdfx([{ name: 'Locked', pages: exportPages(locked) }], 'T')
    await expectClean(pdfx, f, f.text, keep)
    const pdf = await getDocument({ data: pdfx.slice(), verbosity: 0 }).promise
    const manifest = await readManifest(pdf as never)
    await pdf.destroy()
    expect(manifest?.integrity?.canonAlg).toBe('pdfx-canon/1+decrypt')
    // ... but not mixed with the user's own document.
    await expect(
      buildPdfx([{ name: 'Mine', pages: exportPages(plain) }, { name: 'Locked', pages: exportPages(locked) }], 'T') // prettier-ignore
    ).rejects.toThrow(/of its own/)
    // A merged PDF is one new document: it keeps the restrictions, for every page.
    const merged = await buildPdf([...exportPages(plain), ...exportPages(locked)])
    await expectClean(merged, f, [...own.text, ...f.text], keep)
    // ZIP: one buildPdf per document, each with its own rights.
    await expectClean(await buildPdf(exportPages(plain)), own, own.text, null)
    await expectClean(await buildPdf(exportPages(locked)), f, f.text, keep)
    // Sign: never an output that would keep a restriction.
    await expect(
      buildPdf(exportPages(locked), undefined, { requireUnrestricted: true })
    ).rejects.toThrow(/can’t sign/)
    await expectClean(
      await buildPdf(exportPages(plain), undefined, { requireUnrestricted: true }),
      own,
      own.text,
      null
    )
    await source.pdf.destroy()
    await mine.pdf.destroy()
  })

  it('a restricted .pdfx reopens decrypted, untampered, with its edits; a forged page is caught', async () => {
    const grant = RIGHT.modify | RIGHT.assemble | RIGHT.annotate
    const f = encryptedDoc(4, { layout: 'objstm', P: P_NONE | grant })
    const { source } = await loadSource(f.bytes)
    const key = makePageKey(source.id, 0)
    const edits: EditLayer = { ...base(), overlays: new Map([[key, [highlight(key)]]]) }
    const pdfx = await buildPdfx([{ name: 'Doc', pages: exportPages(docOf('Doc', source)) }], 'T', edits) // prettier-ignore
    expect(cipherWindowsFound(pdfx, f.cipher)).toBe(0)
    const reopened = await importIntoDocs('T.pdfx', pdfx)
    expect(reopened.integrity).toEqual({ tampered: false, changedPages: [] })
    expect(reopened.mirror?.overlays).toHaveLength(1)
    const back = reopened.docs[0].pages[0].source.protection
    expect(back).toMatchObject({ revision: 6, readable: true, rights: grant | RIGHT.access })
    // Forge page 2 in the plaintext, encrypt it again the same way: the gate still fires.
    const dec = unlockOwnerProtected(pdfium, pdfx)
    if (!dec.ok) throw new Error(dec.reason)
    const lib = await PDFDocument.load(dec.bytes)
    const forged = PDFRawStream.of(lib.context.obj({}), new TextEncoder().encode('0 0 m 9 9 l S'))
    lib.getPage(1).node.set(PDFName.of('Contents'), lib.context.register(forged))
    const reEncrypted = await encryptPdf(await lib.save(), grant)
    const tampered = await importIntoDocs('T.pdfx', reEncrypted)
    expect(tampered.integrity).toEqual({ tampered: true, changedPages: [2] })
    await source.pdf.destroy()
  })

  it('a PDFx text layer on a page that may not change is kept when recognized text is excluded', async () => {
    // An OCR'd PDFx export, later encrypted by its owner without "modify".
    const plain = encryptedDoc(0, { pages: 1 })
    const ocrd = await buildPdf([{ sourceKey: 'o', bytes: plain.bytes, pageIndex: 0 }], {
      ...base(),
      ocr: new Map([[makePageKey('o', 0), OCR]])
    })
    const grant = RIGHT.assemble | RIGHT.print | RIGHT.extract
    const exclude = withOcrLayer(base(), undefined, { include: false }) // ocrPassthrough: 'drop'
    for (const [rights, keeps] of [
      [grant, true],
      [null, false]
    ] as const) {
      const bytes = rights === null ? ocrd : await encryptPdf(ocrd, rights)
      const { source } = await loadSource(bytes)
      const doc = docOf('Doc', source, [0])
      const report: BuildReport = { keptProtectedOcr: 0 }
      const out = await buildPdf(exportPages(doc), exclude, { report })
      expect((await pdfjsTexts(out))[0].includes('Recognized'), `protected: ${keeps}`).toBe(keeps)
      expect(report.keptProtectedOcr).toBe(keeps ? 1 : 0)
      const report2: BuildReport = { keptProtectedOcr: 0 }
      const pdfx = await buildPdfx([{ name: 'Doc', pages: exportPages(doc) }], 'T', exclude, { report: report2 }) // prettier-ignore
      expect((await pdfjsTexts(pdfx))[0].includes('Recognized')).toBe(keeps)
      expect(report2.keptProtectedOcr).toBe(keeps ? 1 : 0)
      await source.pdf.destroy()
    }
  })

  it('a source PDFx could not decrypt is refused for everything', async () => {
    const { source } = await loadSource(encryptedDoc(6, { identityStreams: true }).bytes)
    expect(source.protection?.readable).toBe(false)
    const doc = docOf('Doc', source)
    await expect(buildPdf(exportPages(doc))).rejects.toThrow(/couldn’t prepare/)
    await expect(buildPdfx([{ name: 'Doc', pages: exportPages(doc) }], 'T')).rejects.toThrow(/couldn’t prepare/) // prettier-ignore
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
    const edits: EditLayer = { ...base(), overlays: new Map([[red.pageKey, [red]]]) }
    await expect(buildRedactedSources(edits, [doc], { pdfium })).rejects.toThrow(/could not be prepared/) // prettier-ignore
    await source.pdf.destroy()
  })
})

describe('redaction of a permitted encrypted source (the leak oracle)', () => {
  const MODIFY = P_NONE | RIGHT.modify
  const cases: [Revision, (typeof LAYOUTS)[number], number][] = [
    [3, 'classic', P_ALL],
    [6, 'classic', P_ALL],
    [6, 'objstm', P_ALL],
    [3, 'classic', MODIFY],
    [6, 'objstm', MODIFY]
  ]
  it.each(cases)(
    'R%i %s, /P %i: the redacted line is gone from the file and both extractors',
    async (R, layout, P) => {
      const f = encryptedDoc(R, { layout, P })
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
      expect(cipherWindowsFound(out, f.cipher)).toBe(0)
      const secret = { words: [f.text[0]], uniqueCps: [] }
      expect(await rawLeaks(out, secret)).toEqual([])
      // A restricted output is encrypted: the oracle also reads what a viewer decrypts.
      const dec =
        P === P_ALL ? { ok: true as const, bytes: out } : unlockOwnerProtected(pdfium, out)
      if (!dec.ok) throw new Error(dec.reason)
      expect(await rawLeaks(dec.bytes, secret)).toEqual([])
      expect(await extractorLeaks(pdfium, dec.bytes, secret)).toEqual([])
      expect((await pdfjsTexts(out))[1]).toBe(f.text[1])
      await source.pdf.destroy()
    }
  )
})

describe('redaction and a recognized-text layer on a protected source (the leak oracle)', () => {
  it.each([3, 6] as Revision[])(
    'R%i granting changes and copying text: nothing under the box survives',
    async (R) => {
      const grant = RIGHT.modify | RIGHT.extract
      const f = encryptedDoc(R, { P: P_NONE | grant })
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
      // Recognized words: one under the box (with the native line), one well clear of it.
      const ocr = new Map([
        [
          key,
          pack(
            handPage(
              [
                { y: 700, size: 20, words: [{ t: 'Hiddenword', x: 100, w: 140 }] },
                { y: 300, size: 20, words: [{ t: 'Keptword', x: 100, w: 120 }] }
              ],
              { engineId: 'test/enc', langs: ['eng'] }
            )
          )
        ]
      ])
      const redacted = await buildRedactedSources(edits, [doc], { pdfium, report: true })
      const layer = withOcrLayer(edits, ocr, { include: true, removed: redacted.removed })
      const out = await buildPdf(applyRedactedBytes(exportPages(doc), redacted), layer)
      // Restricted: re-encrypted, keeping changes and copying text (and accessibility).
      expect(pdfiumRead(out)).toMatchObject({ revision: 6, P: permissionWord(grant) })
      const dec = unlockOwnerProtected(pdfium, out)
      if (!dec.ok) throw new Error(dec.reason)
      const secret = { words: [f.text[0], 'Hiddenword'], uniqueCps: [] }
      // The encrypted file holds no plaintext at all; the oracle proper reads the decrypted one
      // (on ciphertext its font-table rule would parse noise).
      for (const w of secret.words) expect(holdsText(out, w)).toBe(false)
      expect(await rawLeaks(dec.bytes, secret)).toEqual([])
      expect(await extractorLeaks(pdfium, dec.bytes, secret)).toEqual([])
      expect((await pdfjsTexts(out))[0]).toContain('Keptword')
      expect(cipherWindowsFound(out, f.cipher)).toBe(0)
      await source.pdf.destroy()
    }
  )
})
