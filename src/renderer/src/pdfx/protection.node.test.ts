// Owner-password PDFs (DESIGN.md §3.0 #17): the unlock (PDFium FPDF_REMOVE_SECURITY), the
// permission read-back, the fail-closed paths of loadSource, and the export gate's policy table.
// Fixtures: src/shared/test-utils/standard-security.ts (R2 RC4-40, R3 RC4-128, R4 AESV2, R6
// AESV3; classic and object-stream layouts), generated on every run.

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import 'pdfjs-dist/legacy/build/pdf.worker.mjs'

import {
  ALL_RIGHTS,
  RIGHT,
  allows,
  assertExportable,
  canModify,
  exportRefusal,
  isUnrestricted,
  normalizeRights,
  ocrPermitted,
  openNotice,
  outputRights,
  pageNeeds,
  ProtectedSourceError,
  restrictionNote,
  unlockOwnerProtected,
  unlockAndCheck,
  pageList,
  incomingNotice,
  canCopyText,
  pdfLibSeesEncryption,
  type SourceProtection
} from './protection'
import type { EditLayer } from './build'
import { makePageKey, type Overlay } from '../edit/model'
import type { PackedOcrPage } from '../../../shared/ocr/types'
import {
  loadSource,
  PasswordRequiredError,
  UnsupportedProtectionError,
  withProtectionFailure
} from './source'
import { unlockInWorker } from './unlock-client'
import { loadTestPdfium, type TextPdfium } from '../test-utils/pdfium'
import type { PdfiumModule } from './redact'
import type { DocEntry, PdfSource } from '../types'
import {
  P_ALL,
  P_NONE,
  REVISIONS,
  cipherWindowsFound,
  encryptedDoc,
  holdsText,
  staleEncryptDoc,
  writePdf,
  type Revision
} from '../../../shared/test-utils/standard-security'

// The renderer imports the browser build; under Node the legacy build is pdf.js's entry.
vi.mock('pdfjs-dist', async () => await import('pdfjs-dist/legacy/build/pdf.mjs'))
vi.mock('./pdfjs-assets', () => ({ rendererPdfjsAssetOptions: () => ({ verbosity: 0 }) }))
// The worker is the app's; the tests unlock with the test PDFium (the same pure function).
vi.mock('./unlock-client', () => ({ unlockInWorker: vi.fn() }))

let pdfium: TextPdfium

beforeAll(async () => {
  pdfium = await loadTestPdfium()
})

beforeEach(() => {
  vi.mocked(unlockInWorker).mockReset()
  vi.mocked(unlockInWorker).mockImplementation(async (b) => unlockAndCheck(pdfium, b))
})

interface PdfjsView {
  text: string[]
  title: unknown
  filter: unknown
  perms: number[] | null
}

async function pdfjsView(bytes: Uint8Array): Promise<PdfjsView> {
  const pdf = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise
  try {
    const text: string[] = []
    for (let i = 1; i <= pdf.numPages; i++) {
      const tc = await (await pdf.getPage(i)).getTextContent()
      text.push(tc.items.map((it) => ('str' in it ? it.str : '')).join(''))
    }
    const info = (await pdf.getMetadata()).info as Record<string, unknown>
    return { text, title: info.Title, filter: info.EncryptFilterName, perms: await pdf.getPermissions() } // prettier-ignore
  } finally {
    await pdf.destroy()
  }
}

/** PDFium's page-n text (whitespace-normalised), via the test module. */
function pdfiumText(bytes: Uint8Array, page: number): string {
  const rt = pdfium.pdfium
  const ptr = rt.wasmExports.malloc(bytes.length)
  rt.HEAPU8.set(bytes, ptr)
  const doc = pdfium.FPDF_LoadMemDocument(ptr, bytes.length, '')
  try {
    const p = pdfium.FPDF_LoadPage(doc, page)
    const tp = pdfium.FPDFText_LoadPage(p)
    const n = pdfium.FPDFText_CountChars(tp)
    const buf = rt.wasmExports.malloc((n + 1) * 2)
    rt.HEAPU8.fill(0, buf, buf + (n + 1) * 2)
    if (n > 0) pdfium.FPDFText_GetText(tp, 0, n, buf)
    const t = rt.UTF16ToString(buf).replace(/\s+/g, ' ').trim()
    rt.wasmExports.free(buf)
    pdfium.FPDFText_ClosePage(tp)
    pdfium.FPDF_ClosePage(p)
    return t
  } finally {
    pdfium.FPDF_CloseDocument(doc)
    rt.wasmExports.free(ptr)
  }
}

/**
 * No security handler in the trailer, for pdf-lib (which would refuse to load it otherwise) and
 * PDFium. (PDFium's rewrite keeps the old /Encrypt dictionary, and with the object-stream layout the
 * old cross-reference stream, as unreferenced objects: nothing reads them, and they hold only the
 * password check values, never content.)
 */
async function unencrypted(bytes: Uint8Array): Promise<boolean> {
  const lib = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  const rt = pdfium.pdfium
  const ptr = rt.wasmExports.malloc(bytes.length)
  rt.HEAPU8.set(bytes, ptr)
  const doc = pdfium.FPDF_LoadMemDocument(ptr, bytes.length, '')
  const rev = pdfium.FPDF_GetSecurityHandlerRevision(doc)
  pdfium.FPDF_CloseDocument(doc)
  rt.wasmExports.free(ptr)
  return !lib.isEncrypted && rev === -1
}

const LAYOUTS = ['classic', 'objstm'] as const
/** Modify + extract granted, nothing else. */
const P_MODIFY_EXTRACT = P_NONE | RIGHT.modify | RIGHT.extract

describe('unlockOwnerProtected: every cipher, both layouts', () => {
  for (const layout of LAYOUTS)
    it.each(REVISIONS)(
      `R%i, ${layout} layout: decrypted, same content, no ciphertext`,
      async (R) => {
        const f = encryptedDoc(R, { layout, P: P_MODIFY_EXTRACT })
        // pdf.js sees the encryption of the input (what loadSource keys on).
        expect((await pdfjsView(f.bytes)).filter).toBe('Standard')
        const r = unlockOwnerProtected(pdfium, f.bytes)
        if (!r.ok) throw new Error(`unlock failed: ${r.reason}`)
        expect(r.revision).toBe(R)
        expect(r.rawP).toBe(P_MODIFY_EXTRACT)
        const out = r.bytes
        expect(await unencrypted(out)).toBe(true)
        expect(cipherWindowsFound(out, f.cipher)).toBe(0)
        if (layout === 'objstm') expect(holdsText(out, '/ObjStm')).toBe(false) // expanded
        const view = await pdfjsView(out)
        expect(view.filter).toBeNull()
        expect(view.text).toEqual(f.text)
        expect(view.title).toBe(f.title)
        expect(view.perms).toBeNull() // pdf.js: no restrictions on an unencrypted file
        f.text.forEach((t, i) => expect(pdfiumText(out, i)).toBe(t))
      }
    )

  it.each([4, 6] as const)('R%i with /EncryptMetadata false', async (R) => {
    const f = encryptedDoc(R, { encryptMetadata: false })
    const r = unlockOwnerProtected(pdfium, f.bytes)
    if (!r.ok) throw new Error(`unlock failed: ${r.reason}`)
    const view = await pdfjsView(r.bytes)
    expect(view.text).toEqual(f.text)
    expect(view.title).toBe(f.title)
    expect(await unencrypted(r.bytes)).toBe(true)
    expect(holdsText(r.bytes, `SECRETENC-XMP-R${R}`)).toBe(true)
    expect(cipherWindowsFound(r.bytes, f.cipher)).toBe(0)
  })

  it.each([4, 6] as const)(
    'R%i with an /Identity stream filter: pdf.js opens it, PDFium does not',
    async (R) => {
      // StmF /Identity with StrF /StdCF: valid, but PDFium requires StmF = StrF (error 4, as for a
      // password) [measured]. The unlock fails, so loadSource keeps it view-only (below).
      const f = encryptedDoc(R, { identityStreams: true })
      expect((await pdfjsView(f.bytes)).text).toEqual(f.text)
      expect(unlockOwnerProtected(pdfium, f.bytes)).toMatchObject({ ok: false, reason: 'load' })
    }
  )

  it('reads /P exactly for every permission word (FPDF_GetDocUserPermissions)', () => {
    const words = [P_NONE, P_ALL, P_NONE | RIGHT.print, P_MODIFY_EXTRACT, P_NONE | RIGHT.assemble]
    for (const R of REVISIONS)
      for (const P of words) {
        const r = unlockOwnerProtected(pdfium, encryptedDoc(R, { P, pages: 1 }).bytes)
        expect(r.ok && r.rawP).toBe(P)
      }
  })

  it('an EMPTY owner password still reports /P (stricter than Acrobat, deliberate)', () => {
    const r = unlockOwnerProtected(pdfium, encryptedDoc(6, { owner: '', P: P_NONE }).bytes)
    expect(r.ok && r.rawP).toBe(P_NONE)
  })

  it('a user password cannot be unlocked (PDFium error 4)', () => {
    for (const R of REVISIONS)
      expect(unlockOwnerProtected(pdfium, encryptedDoc(R, { user: 'u' }).bytes)).toEqual({
        ok: false,
        reason: 'load',
        code: 4
      })
  })

  it('fails closed, and never saves, when PDFium sees no security handler', () => {
    const save = vi.spyOn(pdfium, 'FPDF_SaveAsCopy')
    const blind = new Proxy(pdfium, {
      get: (t, k) => (k === 'FPDF_GetSecurityHandlerRevision' ? () => -1 : Reflect.get(t, k))
    }) as unknown as PdfiumModule
    expect(unlockOwnerProtected(blind, encryptedDoc(3).bytes)).toEqual({
      ok: false,
      reason: 'not-encrypted'
    })
    expect(save).not.toHaveBeenCalled()
    save.mockRestore()
  })

  it('fails closed when the rewrite still has /Encrypt in its trailer', () => {
    // A module whose "remove security" save keeps the security handler (flags 3 → 2): the trailer
    // check in neutralizeStaleXRefStreams refuses it before PDFium is asked again.
    const keeps = new Proxy(pdfium, {
      get: (t, k) =>
        k === 'FPDF_SaveAsCopy'
          ? (doc: number, fw: number) => t.FPDF_SaveAsCopy(doc, fw, 2)
          : Reflect.get(t, k)
    }) as unknown as PdfiumModule
    expect(unlockOwnerProtected(keeps, encryptedDoc(6).bytes)).toEqual({
      ok: false,
      reason: 'verify'
    })
  })

  /** `pdfium` with export `name` answering `second(real)` from its second call on. */
  function secondCall(name: string, second: (real: number) => number): PdfiumModule {
    let calls = 0
    return new Proxy(pdfium, {
      get: (t, k) =>
        k === name
          ? (d: number) => {
              const real = (t as unknown as Record<string, (d: number) => number>)[name](d)
              return ++calls === 1 ? real : second(real)
            }
          : Reflect.get(t, k)
    }) as unknown as PdfiumModule
  }

  it('fails closed when PDFium still sees a security handler on the rewrite', () => {
    const blind = secondCall('FPDF_GetSecurityHandlerRevision', () => 6)
    expect(unlockOwnerProtected(blind, encryptedDoc(6, { P: P_ALL }).bytes)).toEqual({
      ok: false,
      reason: 'verify'
    })
  })

  it('fails closed when the rewrite has another page count', () => {
    const more = secondCall('FPDF_GetPageCount', (n) => n + 1)
    expect(unlockOwnerProtected(more, encryptedDoc(3, { P: P_ALL }).bytes)).toEqual({
      ok: false,
      reason: 'verify'
    })
  })
})

describe('the rewrite pdf-lib reads (neutralizeStaleXRefStreams, unlockAndCheck)', () => {
  // PDFium writes dictionary keys sorted, so in the orphaned cross-reference stream a long key
  // before /Type (a long /Index in a file updated many times; /Pad here) pushes /Type far from the
  // object's start. Before 1.1.5's fix the scan read 4 KiB per object, missed /Type /XRef, left
  // /Encrypt in place, and pdf-lib took the decrypted file for encrypted: every export of it
  // failed late, after the save dialog ("the source PDF is still encrypted").
  it.each(REVISIONS)('R%i: a cross-reference dictionary longer than 4 KiB', async (R) => {
    const f = encryptedDoc(R, { layout: 'objstm', P: P_ALL, xrefExtra: `/Pad [${'0 '.repeat(3000)}]` }) // prettier-ignore
    const r = unlockOwnerProtected(pdfium, f.bytes)
    if (!r.ok) throw new Error(`unlock failed: ${r.reason}`)
    expect(await pdfLibSeesEncryption(r.bytes)).toBe(false)
    expect(await unencrypted(r.bytes)).toBe(true)
    expect((await pdfjsView(r.bytes)).text).toEqual(f.text)
  })

  it('anything the scan still misses fails closed at open (view-only), never late at export', async () => {
    // A name holding "stream" before /Type ends the scan of that dictionary early: the stale
    // /Encrypt stays, PDFium is satisfied, and only pdf-lib's view catches it.
    const f = encryptedDoc(6, { layout: 'objstm', P: P_ALL, xrefExtra: '/Pad /stream' })
    const r = unlockOwnerProtected(pdfium, f.bytes)
    expect(r.ok).toBe(true)
    expect(r.ok && (await pdfLibSeesEncryption(r.bytes))).toBe(true)
    expect(await unlockAndCheck(pdfium, f.bytes)).toEqual({ ok: false, reason: 'verify' })
    const { source } = await loadSource(f.bytes, 'Odd')
    expect(source.protection).toMatchObject({ readable: false, fileName: 'Odd' })
    expect(openNotice('Odd', source.protection)).toBe(
      '“Odd” is protected: PDFx can show it but not export it.'
    )
    await source.pdf.destroy()
  })

  it('pdfLibSeesEncryption: false for a plain file and for bytes pdf-lib cannot parse', async () => {
    expect(await pdfLibSeesEncryption(encryptedDoc(0).bytes)).toBe(false)
    expect(await pdfLibSeesEncryption(encryptedDoc(6).bytes)).toBe(true)
    expect(await pdfLibSeesEncryption(new TextEncoder().encode('not a pdf'))).toBe(false)
  })
})

describe('normalizeRights', () => {
  it('R3+ keeps the permission bits as they are', () => {
    expect(normalizeRights(P_ALL, 3)).toBe(ALL_RIGHTS)
    expect(normalizeRights(P_NONE, 6)).toBe(0)
    expect(normalizeRights(P_NONE | RIGHT.assemble, 4)).toBe(RIGHT.assemble)
    expect(normalizeRights(P_MODIFY_EXTRACT, 6)).toBe(RIGHT.modify | RIGHT.extract)
  })

  it('R2 gives bits 9-12 their meaning from bits 3-6', () => {
    const table: [number, number][] = [
      [RIGHT.print, RIGHT.print | RIGHT.printHq],
      [RIGHT.modify, RIGHT.modify | RIGHT.assemble],
      [RIGHT.extract, RIGHT.extract | RIGHT.access],
      [RIGHT.annotate, RIGHT.annotate | RIGHT.fill]
    ]
    for (const [bit, rights] of table) expect(normalizeRights(P_NONE | bit, 2)).toBe(rights)
    // Bits 9-12 written into an R2 /P mean nothing.
    expect(normalizeRights(P_NONE | RIGHT.assemble | RIGHT.fill, 2)).toBe(0)
    expect(normalizeRights(P_ALL, 2)).toBe(ALL_RIGHTS)
  })
})

const prot = (rights: number, readable = true): SourceProtection => ({
  revision: 6,
  rawP: P_NONE | rights,
  rights,
  readable
})

function docWith(name: string, protection?: SourceProtection): DocEntry {
  const source = { id: name, bytes: new Uint8Array(), pdf: null as never } as PdfSource
  if (protection) source.protection = protection
  return { id: name, name, pages: [{ id: `${name}-p`, source, pageIndex: 0, width: 1, height: 1 }] }
}

describe('the export gate', () => {
  const KINDS = ['pdf', 'pdfx', 'zip', 'sign'] as const
  const key = (name: string): string => makePageKey(name, 0)
  const overlay = (name: string, type: 'highlight' | 'redaction' = 'highlight'): Overlay =>
    ({
      id: `${type}-${name}`,
      pageKey: key(name),
      z: 0,
      createdAt: 0,
      geom: { x: 1, y: 1, w: 10, h: 10, rotation: 0, opacity: 1 },
      type,
      ...(type === 'redaction' ? { fill: { r: 0, g: 0, b: 0 } } : { color: { r: 1, g: 1, b: 0 } })
    }) as Overlay
  const OCR_PAGE = {} as PackedOcrPage
  /** The edit layers of the matrix, on the page of document `name`. */
  const EDITS: Record<string, (name: string) => Partial<EditLayer> | undefined> = {
    none: () => undefined,
    rotate: (n) => ({ overlays: new Map(), rotations: new Map([[key(n), 90]]) }),
    overlay: (n) => ({ overlays: new Map([[key(n), [overlay(n)]]]) }),
    crop: (n) => ({ overlays: new Map(), crops: new Map([[key(n), { x: 0, y: 0, w: 5, h: 5 }]]) }),
    redaction: (n) => ({ overlays: new Map([[key(n), [overlay(n, 'redaction')]]]) }),
    removeText: (n) => ({ overlays: new Map(), ocrSelect: new Map([[key(n), null]]) }),
    ocrLayer: (n) => ({ overlays: new Map(), ocr: new Map([[key(n), OCR_PAGE]]) })
  }
  const RIGHTS: Record<string, number> = {
    nothing: 0,
    assemble: RIGHT.assemble,
    modify: RIGHT.modify,
    'modify+extract': RIGHT.modify | RIGHT.extract,
    all: ALL_RIGHTS
  }
  /** Which edits each grant allows (the rest are refused). */
  const ALLOWED: Record<string, string[]> = {
    nothing: [],
    assemble: ['none', 'rotate'],
    modify: ['none', 'rotate', 'overlay', 'crop', 'redaction', 'removeText'],
    'modify+extract': Object.keys(EDITS),
    all: Object.keys(EDITS)
  }

  it('the rights × edits matrix (PDF and ZIP)', () => {
    for (const [grant, rights] of Object.entries(RIGHTS))
      for (const [edit, layer] of Object.entries(EDITS))
        for (const kind of ['pdf', 'zip'] as const) {
          const refusal = exportRefusal([docWith('P', prot(rights))], layer('P'), kind)
          expect(refusal === null, `${grant} / ${edit} / ${kind}`).toBe(
            ALLOWED[grant].includes(edit)
          )
        }
  })

  it('pageNeeds / allows', () => {
    expect(pageNeeds(undefined, 'k')).toBe('assemble')
    expect(pageNeeds(EDITS.rotate('P'), key('P'))).toBe('assemble')
    expect(pageNeeds(EDITS.overlay('P'), key('P'))).toBe('modify')
    expect(pageNeeds(EDITS.overlay('P'), key('Q'))).toBe('assemble') // another page's edit
    expect(pageNeeds(EDITS.ocrLayer('P'), key('P'))).toBe('modify+extract')
    expect(allows(RIGHT.modify, 'assemble')).toBe(true) // modify implies assembling
    expect(allows(RIGHT.extract, 'modify+extract')).toBe(false)
  })

  it('names the document, the page and what is missing', () => {
    const docs = [docWith('Mine'), docWith('Contract', prot(0))]
    expect(exportRefusal(docs, undefined, 'pdf')?.message).toBe(
      '“Contract” is protected: its permissions don’t allow copying its pages into a new PDF.'
    )
    expect(
      exportRefusal([docWith('C', prot(RIGHT.assemble))], EDITS.overlay('C'), 'pdf')?.message
    ).toBe(
      '“C” is protected: its permissions don’t allow changes, so your edits on page 1 can’t be exported.'
    )
    expect(
      exportRefusal([docWith('C', prot(RIGHT.modify))], EDITS.ocrLayer('C'), 'pdf')?.message
    ).toMatch(
      /^“C” is protected: its permissions don’t allow copying its text, so the recognized text on page 1 can’t be exported\./
    )
    expect(
      exportRefusal([docWith('Odd', prot(ALL_RIGHTS, false))], undefined, 'pdfx')?.message
    ).toBe('“Odd” is protected, and PDFx couldn’t prepare it for export.')
  })

  it('Sign: refused whenever the output would keep a restriction', () => {
    expect(
      exportRefusal([docWith('A'), docWith('B', prot(ALL_RIGHTS))], undefined, 'sign')
    ).toBeNull()
    expect(
      exportRefusal([docWith('B', prot(ALL_RIGHTS & ~RIGHT.access))], undefined, 'sign')
    ).toBeNull()
    expect(
      exportRefusal([docWith('B', prot(ALL_RIGHTS & ~RIGHT.print))], undefined, 'sign')?.message
    ).toBe('“B” is protected; PDFx can’t sign a copy that keeps its restrictions yet.')
  })

  it('.pdfx: never mixes documents whose rights differ', () => {
    const restricted = (n: string): DocEntry => docWith(n, prot(RIGHT.modify | RIGHT.assemble))
    // Alone, or with documents restricted the same way: fine.
    expect(exportRefusal([restricted('A')], undefined, 'pdfx')).toBeNull()
    expect(exportRefusal([restricted('A'), restricted('B')], undefined, 'pdfx')).toBeNull()
    // With the user's own document: refused (it would inherit the restrictions on reopen).
    expect(exportRefusal([docWith('Mine'), restricted('A')], undefined, 'pdfx')?.message).toBe(
      '“A” is protected: save it as a .pdfx of its own, or export the collection as PDF or ZIP, so its restrictions don’t pass to the other documents.'
    )
    expect(
      exportRefusal([restricted('A'), docWith('B', prot(RIGHT.modify))], undefined, 'pdfx')
    ).not.toBeNull()
    // A PDF or a ZIP of the same collection is a new document: allowed.
    expect(exportRefusal([docWith('Mine'), restricted('A')], undefined, 'pdf')).toBeNull()
    expect(exportRefusal([docWith('Mine'), restricted('A')], undefined, 'zip')).toBeNull()
  })

  it('outputRights: the intersection, extraction for accessibility always kept, null when full', () => {
    expect(outputRights([{}, { protection: prot(ALL_RIGHTS) }])).toBeNull()
    expect(outputRights([{ protection: prot(ALL_RIGHTS & ~RIGHT.access) }])).toBeNull()
    expect(outputRights([{}, { protection: prot(RIGHT.modify | RIGHT.print) }])).toBe(
      RIGHT.modify | RIGHT.print | RIGHT.access
    )
    expect(
      outputRights([
        { protection: prot(RIGHT.modify | RIGHT.print) },
        { protection: prot(RIGHT.modify | RIGHT.extract) }
      ])
    ).toBe(RIGHT.modify | RIGHT.access)
    expect(outputRights([{ protection: prot(ALL_RIGHTS, false) }])).toBe(0) // keeps nothing
  })

  it('the saved note and the open notice', () => {
    const r = prot(RIGHT.modify | RIGHT.assemble | RIGHT.annotate | RIGHT.fill)
    expect(restrictionNote([docWith('Mine'), docWith('Contract', r)], 'pdf')).toBe(
      ' · keeps the restrictions of “Contract” (no printing, no copying text)'
    )
    expect(restrictionNote([docWith('Mine'), docWith('Contract', prot(ALL_RIGHTS))], 'pdf')).toBe(
      ''
    )
    expect(restrictionNote([docWith('Mine'), docWith('Contract', r)], 'zip')).toContain(
      '“Contract”'
    )
    expect(openNotice('A', undefined)).toBeNull()
    expect(openNotice('A', prot(ALL_RIGHTS))).toBeNull()
    expect(openNotice('A', r)).toBe(
      '“A” is protected: exports keep its restrictions (no printing, no copying text).'
    )
    expect(openNotice('A', prot(RIGHT.assemble))).toBe(
      '“A” is protected: its pages can be exported and reordered, but not changed.'
    )
    expect(openNotice('A', prot(RIGHT.print))).toBe(
      '“A” is protected: its permissions don’t allow changes or copying its pages.'
    )
    expect(openNotice('A', prot(ALL_RIGHTS, false))).toBe(
      '“A” is protected: PDFx can show it but not export it.'
    )
  })

  it('the build backstop throws ProtectedSourceError on the same rules', () => {
    const page = (protection?: SourceProtection) => ({ sourceKey: 'P', pageIndex: 0, protection })
    expect(() => assertExportable([page(), page(prot(ALL_RIGHTS))], undefined, 'pdf')).not.toThrow()
    expect(() => assertExportable([page(prot(RIGHT.assemble))], undefined, 'pdf')).not.toThrow()
    expect(() => assertExportable([page(prot(RIGHT.assemble))], EDITS.overlay('P'), 'pdf')).toThrow(ProtectedSourceError) // prettier-ignore
    expect(() => assertExportable([page(prot(RIGHT.modify))], undefined, 'sign')).toThrow(ProtectedSourceError) // prettier-ignore
    expect(() => assertExportable([page(prot(ALL_RIGHTS, false))], undefined, 'zip')).toThrow(ProtectedSourceError) // prettier-ignore
  })

  it('isUnrestricted / canModify / ocrPermitted', () => {
    expect(isUnrestricted(undefined)).toBe(true)
    expect(isUnrestricted(prot(ALL_RIGHTS))).toBe(true)
    expect(isUnrestricted(prot(RIGHT.modify))).toBe(false)
    expect(canModify(prot(RIGHT.modify))).toBe(true)
    expect(canModify(prot(RIGHT.modify, false))).toBe(false)
    // OCR: only a decrypted source whose permissions allow changes AND copying text.
    expect(ocrPermitted(undefined)).toBe(true)
    expect(ocrPermitted(prot(ALL_RIGHTS))).toBe(true)
    expect(ocrPermitted(prot(RIGHT.modify | RIGHT.extract))).toBe(true)
    expect(ocrPermitted(prot(RIGHT.modify))).toBe(false)
    expect(ocrPermitted(prot(RIGHT.extract | RIGHT.assemble))).toBe(false)
    expect(ocrPermitted(prot(ALL_RIGHTS, false))).toBe(false)
  })

  it('every kind lets an unprotected collection through', () => {
    for (const kind of KINDS)
      expect(exportRefusal([docWith('A')], EDITS.ocrLayer('A'), kind)).toBeNull()
  })

  /** Document `name`: its own two pages (source `name`), then `from`'s pages (Add pages). */
  function withAdded(name: string, from: DocEntry): DocEntry {
    const own = docWith(name).pages[0]
    const mine = [own, { ...own, id: `${name}-p2`, pageIndex: 1 }]
    const added = [from.pages[0], { ...from.pages[0], id: `${from.name}-p2`, pageIndex: 1 }]
    return { id: name, name, pages: [...mine, ...added] }
  }
  /** A protected file (source id 'P') opened as document `fileName`. */
  const protectedFile = (fileName: string | undefined, rights: number): DocEntry => ({
    ...docWith('P', { ...prot(rights), ...(fileName ? { fileName } : {}) }),
    name: fileName ?? 'P'
  })

  it('pages added from a protected PDF: the refusal names their pages and their file', () => {
    // Before: “Mine” is protected: … (about the user's own document, with no page to remove).
    const mine = withAdded('Mine', protectedFile('Secret', 0))
    expect(exportRefusal([mine], undefined, 'pdf')?.message).toBe(
      'Pages 3–4 of “Mine” come from the protected “Secret”, whose permissions don’t allow copying its pages into a new PDF.'
    )
    const ko = (n: number) => makePageKey('P', n)
    const one = withAdded('Mine', protectedFile(undefined, RIGHT.assemble))
    const edits = { overlays: new Map([[ko(1), [{ ...overlay('P'), pageKey: ko(1) }]]]) }
    expect(exportRefusal([one], edits, 'pdf')?.message).toBe(
      'Page 4 of “Mine” comes from a protected PDF, whose permissions don’t allow changes, so your edits on it can’t be exported.'
    )
    const text = withAdded('Mine', protectedFile('Scan', RIGHT.modify))
    const ocr = {
      overlays: new Map(),
      ocr: new Map([
        [ko(0), OCR_PAGE],
        [ko(1), OCR_PAGE]
      ])
    }
    expect(exportRefusal([text], ocr, 'pdf')?.message).toBe(
      'Pages 3–4 of “Mine” come from the protected “Scan”, whose permissions don’t allow copying its text, so the recognized text on them can’t be exported. Turn off Include Recognized Text When Exporting to export the page without it.'
    )
    const odd = withAdded('Mine', protectedFile('Odd', ALL_RIGHTS))
    odd.pages[2].source.protection!.readable = false
    expect(exportRefusal([odd], undefined, 'zip')?.message).toBe(
      'Pages 3–4 of “Mine” come from the protected “Odd”, which PDFx couldn’t prepare for export.'
    )
  })

  it('a document of one protected source lists every refused page', () => {
    const doc = withAdded('C', protectedFile('C', RIGHT.assemble))
    doc.pages = doc.pages.slice(2) // only C's pages
    const ko = (n: number) => makePageKey('P', n)
    const edits = {
      overlays: new Map([
        [ko(0), [{ ...overlay('P'), pageKey: ko(0) }]],
        [ko(1), [{ ...overlay('P'), pageKey: ko(1) }]]
      ])
    }
    expect(exportRefusal([doc], edits, 'pdf')?.message).toBe(
      '“C” is protected: its permissions don’t allow changes, so your edits on pages 1–2 can’t be exported.'
    )
  })

  it('.pdfx: a document mixing protected and other pages says to move them', () => {
    const mine = withAdded('Mine', protectedFile('Secret', RIGHT.modify | RIGHT.assemble))
    // Saving “Mine” alone is refused the same way, so "save it as a .pdfx of its own" was wrong.
    expect(exportRefusal([mine], undefined, 'pdfx')?.message).toBe(
      '“Mine” has pages from the protected “Secret” mixed with other pages: export it as PDF or ZIP, or move those pages into a document of their own.'
    )
    expect(exportRefusal([mine], undefined, 'pdf')).toBeNull()
  })

  it('pageList', () => {
    expect(pageList([3])).toBe('page 3')
    expect(pageList([4, 3, 3])).toBe('pages 3–4')
    expect(pageList([1, 3, 4, 5, 9])).toBe('pages 1, 3–5, 9')
    expect(pageList([1, 3, 5, 7, 9, 11, 13])).toBe('pages 1, 3, 5, 7, 9 and others')
  })

  it('the saved note names the protected file, and counts the other ZIP entries', () => {
    const mine = withAdded('Mine', protectedFile('Secret', RIGHT.modify | RIGHT.assemble))
    expect(restrictionNote([mine], 'pdf')).toMatch(/^ · keeps the restrictions of “Secret” \(/)
    // Two entries restricted differently: the first entry's own list, and the other counted.
    const a = docWith('A', prot(ALL_RIGHTS & ~RIGHT.print))
    const b = docWith('B', prot(ALL_RIGHTS & ~RIGHT.extract))
    expect(restrictionNote([docWith('Plain'), a, b], 'zip')).toBe(
      ' · keeps the restrictions of “A” (no printing); 1 more ZIP entry keeps restrictions too'
    )
    expect(restrictionNote([docWith('Plain'), a, b], 'pdf')).toBe(
      ' · keeps the restrictions of “A” and 1 more (no printing, no copying text)'
    )
  })

  it('isUnrestricted: everything but extraction for accessibility is unrestricted', () => {
    expect(isUnrestricted(prot(ALL_RIGHTS & ~RIGHT.access))).toBe(true)
    expect(openNotice('A', prot(ALL_RIGHTS & ~RIGHT.access))).toBeNull()
  })

  it('canCopyText: "extract" on a decrypted source', () => {
    expect(canCopyText(undefined)).toBe(true)
    expect(canCopyText(prot(RIGHT.extract))).toBe(true)
    expect(canCopyText(prot(ALL_RIGHTS & ~RIGHT.extract))).toBe(false)
    expect(canCopyText(prot(ALL_RIGHTS, false))).toBe(false)
  })
})

describe('incomingNotice (open, Add pages, paste, drop)', () => {
  it('one notice per protected source; the others counted', () => {
    const a = docWith('A', prot(RIGHT.assemble))
    const b = docWith('B', prot(RIGHT.modify | RIGHT.assemble))
    expect(incomingNotice([docWith('Plain'), a, b])).toBe(
      '“A” is protected: its pages can be exported and reordered, but not changed. · and 1 more protected document'
    )
    // A .pdfx split into documents is one source: one notice.
    const split = { ...a, id: 'A2', name: 'A part 2' }
    expect(incomingNotice([a, split])).toBe(
      '“A” is protected: its pages can be exported and reordered, but not changed.'
    )
    expect(incomingNotice([docWith('Plain'), docWith('Full', prot(ALL_RIGHTS))])).toBeNull()
  })

  it('pages added into a document are named by their protected file', () => {
    const added = docWith('x', { ...prot(RIGHT.print), fileName: 'Secret' }).pages
    expect(incomingNotice([], added)).toBe(
      '“Secret” is protected: its permissions don’t allow changes or copying its pages.'
    )
    expect(incomingNotice([], docWith('y').pages)).toBeNull()
  })
})

describe('loadSource decrypts an owner-password source once, at open', () => {
  it.each([3, 6] as Revision[])(
    'R%i: plaintext bytes, a reopened pdf.js, the protection',
    async (R) => {
      const f = encryptedDoc(R, { P: P_MODIFY_EXTRACT, pages: 3 })
      const { source, sizes } = await loadSource(f.bytes)
      expect(unlockInWorker).toHaveBeenCalledTimes(1)
      expect(source.protection).toEqual({
        revision: R,
        rawP: P_MODIFY_EXTRACT,
        rights: RIGHT.modify | RIGHT.extract,
        readable: true
      })
      expect(source.bytes).not.toBe(f.bytes)
      expect(cipherWindowsFound(source.bytes, f.cipher)).toBe(0)
      expect(await unencrypted(source.bytes)).toBe(true)
      expect(sizes).toHaveLength(3)
      const info = (await source.pdf.getMetadata()).info as Record<string, unknown>
      expect(info.EncryptFilterName).toBeNull()
      const tc = await (await source.pdf.getPage(2)).getTextContent()
      expect(tc.items.map((it) => ('str' in it ? it.str : '')).join('')).toBe(f.text[1])
      await source.pdf.destroy()
    }
  )

  it("never destroys a pdf.js document (that would tear down the app's shared worker port)", async () => {
    // Every document shares main.tsx's GlobalWorkerOptions.workerPort, and PDFDocumentProxy
    // destroy() also destroys the PDFWorker pdf.js caches for that port (source.ts `release`).
    const probe = await getDocument({ data: encryptedDoc(0).bytes, verbosity: 0 }).promise
    const proto = Object.getPrototypeOf(probe) as { destroy(): Promise<void> }
    await probe.destroy()
    const destroy = vi.spyOn(proto, 'destroy')
    const { source } = await loadSource(encryptedDoc(6, { layout: 'objstm', P: P_ALL }).bytes)
    vi.mocked(unlockInWorker).mockResolvedValueOnce({ ok: true, bytes: encryptedDoc(0, { pages: 1 }).bytes, revision: 6, rawP: P_ALL }) // prettier-ignore
    await loadSource(encryptedDoc(6).bytes) // the rejected-reopen path releases one too
    expect(destroy).not.toHaveBeenCalled()
    destroy.mockRestore()
    expect(source.pdf.numPages).toBe(2)
    await source.pdf.destroy()
  })

  it('an unencrypted file is never unlocked and carries no protection', async () => {
    const { source } = await loadSource(encryptedDoc(0).bytes, 'Plain')
    expect(unlockInWorker).not.toHaveBeenCalled()
    expect(source.protection).toBeUndefined()
    expect(source.plaintext).toBe(true) // pdf.js read it and decrypts nothing
    await source.pdf.destroy()
  })

  it('keeps the protected file’s name on its protection', async () => {
    const { source } = await loadSource(encryptedDoc(6, { P: P_NONE }).bytes, 'Secret')
    expect(source.protection).toMatchObject({ readable: true, fileName: 'Secret' })
    expect(source.plaintext).toBeUndefined()
    await source.pdf.destroy()
  })

  it('an older trailer’s /Encrypt (an appended "remove security" update) is plaintext', async () => {
    const f = staleEncryptDoc()
    // pdf.js reads the newest trailer only; pdf-lib takes /Encrypt from any trailer it parses.
    expect((await pdfjsView(f.bytes)).filter).toBeNull()
    expect(await pdfLibSeesEncryption(f.bytes)).toBe(true)
    const { source } = await loadSource(f.bytes)
    expect(unlockInWorker).not.toHaveBeenCalled()
    expect(source.protection).toBeUndefined()
    expect(source.plaintext).toBe(true)
    await source.pdf.destroy()
  })

  it('a failed unlock leaves the original bytes, view-only', async () => {
    vi.mocked(unlockInWorker).mockResolvedValue({ ok: false, reason: 'too-large' })
    const f = encryptedDoc(6)
    const { source } = await loadSource(f.bytes)
    expect(source.bytes).toBe(f.bytes)
    expect(source.protection).toEqual({ revision: -1, rawP: 0, rights: 0, readable: false })
    expect(source.pdf.numPages).toBe(2) // still viewable through pdf.js
    await source.pdf.destroy()
  })

  it('a "decrypted" document with another page count is not trusted', async () => {
    const other = encryptedDoc(0, { pages: 1 }).bytes
    vi.mocked(unlockInWorker).mockResolvedValue({
      ok: true,
      bytes: other,
      revision: 6,
      rawP: P_ALL
    })
    const f = encryptedDoc(6)
    const { source } = await loadSource(f.bytes)
    expect(source.bytes).toBe(f.bytes)
    expect(source.protection?.readable).toBe(false)
    await source.pdf.destroy()
  })

  it('a "decrypted" document pdf.js still sees as encrypted is not trusted', async () => {
    const still = encryptedDoc(3).bytes
    vi.mocked(unlockInWorker).mockResolvedValue({
      ok: true,
      bytes: still,
      revision: 3,
      rawP: P_ALL
    })
    const { source } = await loadSource(encryptedDoc(3).bytes)
    expect(source.protection?.readable).toBe(false)
    await source.pdf.destroy()
  })

  it('a file pdf.js opens but PDFium cannot decrypt opens view-only', async () => {
    const f = encryptedDoc(6, { identityStreams: true })
    const { source } = await loadSource(f.bytes)
    expect(source.bytes).toBe(f.bytes)
    expect(source.protection?.readable).toBe(false)
    expect(exportRefusal([{ id: 'd', name: 'Odd', pages: [{ id: 'p', source, pageIndex: 0, width: 1, height: 1 }] }], undefined, 'pdf')).not.toBeNull() // prettier-ignore
    await source.pdf.destroy()
  })

  it('a user-password file is refused with PasswordRequiredError (pdf.js PasswordException)', async () => {
    await expect(loadSource(encryptedDoc(6, { user: 'u' }).bytes)).rejects.toBeInstanceOf(
      PasswordRequiredError
    )
    expect(unlockInWorker).not.toHaveBeenCalled()
  })

  it('a public-key (/Adobe.PubSec) file is refused with UnsupportedProtectionError', async () => {
    const bytes = writePdf(
      [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
        '<< /Filter /Adobe.PubSec /SubFilter /adbe.pkcs7.s5 /V 4 /R 4 /Recipients [<00>] >>'
      ],
      ' /Encrypt 4 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]'
    )
    await expect(loadSource(bytes)).rejects.toBeInstanceOf(UnsupportedProtectionError)
  })
})

describe('the import flashes say why a protected file did not open', () => {
  it('a password, an unsupported handler, anything else', async () => {
    const pw = await loadSource(encryptedDoc(3, { user: 'u' }).bytes).catch((e: unknown) => e)
    expect(withProtectionFailure('Could not open a.pdf', pw)).toBe(
      'Could not open a.pdf: it needs a password to open, which PDFx doesn’t support yet'
    )
    expect(withProtectionFailure('Could not paste', new UnsupportedProtectionError('x'))).toBe(
      'Could not paste: it is protected in a way PDFx can’t open yet'
    )
    expect(withProtectionFailure('Could not add files', new Error('Invalid PDF'))).toBe(
      'Could not add files'
    )
  })
})
