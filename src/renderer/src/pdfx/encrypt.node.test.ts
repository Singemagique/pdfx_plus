// The revision-6 writer that keeps a protected source's restrictions in an export (encrypt.ts).
// It is new crypto code, so every case is checked by two independent decryptors (pdf.js and
// PDFium), by reading the permissions back from both, and by decrypting /Perms by hand. Outputs
// are never compared byte for byte: key, IVs and /ID are random on every run.

import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createDecipheriv } from 'node:crypto'
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts, degrees } from 'pdf-lib' // prettier-ignore
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import 'pdfjs-dist/legacy/build/pdf.worker.mjs'

import { encryptPdf, permissionWord } from './encrypt'
import { integrityOf } from './canonicalize'
import { buildPdfx } from './build'
import { readManifest } from './format'
import { ALL_RIGHTS, RIGHT, unlockOwnerProtected } from './protection'
import { loadTestPdfium, type TextPdfium } from '../test-utils/pdfium'
import { hash2B, holdsText } from '../../../shared/test-utils/standard-security'

// Algorithm 2.B rounds on every output: the default 5 s is tight under the parallel suite.
vi.setConfig({ testTimeout: 60_000 })

let pdfium: TextPdfium
beforeAll(async () => {
  pdfium = await loadTestPdfium()
})

/** pdf.js 'perms' codes (PermissionFlag) for our RIGHT bits. */
const PDFJS_FLAG: Record<number, number> = {
  [RIGHT.print]: 4,
  [RIGHT.modify]: 8,
  [RIGHT.extract]: 16,
  [RIGHT.annotate]: 32,
  [RIGHT.fill]: 256,
  [RIGHT.access]: 512,
  [RIGHT.assemble]: 1024,
  [RIGHT.printHq]: 2048
}

async function summary(bytes: Uint8Array) {
  const pdf = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise
  try {
    const pages = []
    for (let i = 1; i <= pdf.numPages; i++) {
      const pg = await pdf.getPage(i)
      const ann = (await pg.getAnnotations()).map((a) => ({
        t: a.subtype,
        c: (a as { contentsObj?: { str?: string } }).contentsObj?.str,
        f: a.fieldName,
        v: a.fieldValue
      }))
      const tc = await pg.getTextContent()
      const text = tc.items.map((x) => ('str' in x ? x.str : '')).join('')
      pages.push({ view: pg.view, rotate: pg.rotate, ann, text })
    }
    const outline = (await pdf.getOutline())?.map((o) => o.title)
    const atts = (await pdf.getAttachments()) as Record<string, { content: Uint8Array }> | null
    const att = Object.fromEntries(
      Object.entries(atts ?? {}).map(([k, v]) => [k, new TextDecoder().decode(v.content)])
    )
    const md = await pdf.getMetadata()
    const info = md.info as { Title?: string; EncryptFilterName?: string | null }
    return { pages, outline, att, title: info.Title, perms: await pdf.getPermissions(), filter: info.EncryptFilterName } // prettier-ignore
  } finally {
    await pdf.destroy()
  }
}

/** PDFium's revision and /P (as FPDF_GetDocUserPermissions reports it), opened with ''. */
function pdfiumPerms(bytes: Uint8Array): { revision: number; P: number } {
  const rt = pdfium.pdfium
  const ptr = rt.wasmExports.malloc(bytes.length)
  rt.HEAPU8.set(bytes, ptr)
  const doc = pdfium.FPDF_LoadMemDocument(ptr, bytes.length, '')
  try {
    expect(doc).not.toBe(0)
    return {
      revision: pdfium.FPDF_GetSecurityHandlerRevision(doc),
      P: pdfium.FPDF_GetDocUserPermissions(doc) | 0
    }
  } finally {
    pdfium.FPDF_CloseDocument(doc)
    rt.wasmExports.free(ptr)
  }
}

/** The /Encrypt dictionary of `bytes` (pdf-lib, which does not decrypt). */
async function encryptDict(bytes: Uint8Array): Promise<PDFDict> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  return doc.context.lookup(doc.context.trailerInfo.Encrypt, PDFDict)
}

const hexOf = (d: PDFDict, k: string): Buffer =>
  Buffer.from((d.get(PDFName.of(k)) as PDFHexString).asBytes())

/** Algorithm 2.A with the empty user password, then Algorithm 10 backwards: /Perms decrypted. */
function decryptPerms(d: PDFDict): Buffer {
  const U = hexOf(d, 'U')
  const key = hash2B(Buffer.alloc(0), U.subarray(40, 48), Buffer.alloc(0))
  const dk = createDecipheriv('aes-256-cbc', key, Buffer.alloc(16))
  dk.setAutoPadding(false)
  const fileKey = Buffer.concat([dk.update(hexOf(d, 'UE')), dk.final()])
  const dp = createDecipheriv('aes-256-ecb', fileKey, null)
  dp.setAutoPadding(false)
  return Buffer.concat([dp.update(hexOf(d, 'Perms')), dp.final()])
}

/** A document with what a viewer reads beside page text (see summary()). */
async function richDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const p1 = doc.addPage([400, 500])
  p1.drawText('Rich page one', { x: 40, y: 450, size: 18, font })
  const p2 = doc.addPage([400, 500])
  p2.setRotation(degrees(90))
  p2.setCropBox(20, 30, 300, 400)
  p2.drawText('Rotated cropped', { x: 40, y: 300, size: 18, font })
  const tf = doc.getForm().createTextField('name.first')
  tf.setText('Zoë Secret')
  tf.addToPage(p1, { x: 40, y: 380, width: 200, height: 24 })
  const note = doc.context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [300, 400, 320, 420], Contents: PDFString.of('Sticky secret note') }) // prettier-ignore
  p1.node.set(PDFName.of('Annots'), doc.context.obj([...(p1.node.Annots()?.asArray() ?? []), doc.context.register(note)])) // prettier-ignore
  await doc.attach(new TextEncoder().encode('{"attached":"secret"}'), 'data.json', { mimeType: 'application/json' }) // prettier-ignore
  doc.setTitle('Rich Títle')
  const outline = doc.context.register(doc.context.obj({}))
  const item = doc.context.register(doc.context.obj({ Title: PDFHexString.fromText('Chapter Secret'), Parent: outline, Dest: [p1.ref, PDFName.of('Fit')] })) // prettier-ignore
  const od = doc.context.lookup(outline, PDFDict)
  od.set(PDFName.of('First'), item)
  od.set(PDFName.of('Last'), item)
  doc.catalog.set(PDFName.of('Outlines'), outline)
  return doc.save()
}

describe('encryptPdf (R6, AESV3, empty user password)', () => {
  const RIGHTS = [0, RIGHT.modify | RIGHT.extract, RIGHT.assemble | RIGHT.print, ALL_RIGHTS & ~RIGHT.printHq] // prettier-ignore

  it.each(RIGHTS)(
    'rights %i read back identically in pdf.js, PDFium and /Perms',
    async (rights) => {
      const out = await encryptPdf(await richDoc(), rights)
      const P = permissionWord(rights)
      // /P: a signed int32, reserved bits set, bits 1-2 clear, bit 10 always granted.
      expect(P).toBeLessThan(0)
      expect(P & 0x3).toBe(0)
      expect(P & 0xfffff0c0).toBe(0xfffff0c0 | 0)
      expect(P & RIGHT.access).toBe(RIGHT.access)
      expect(pdfiumPerms(out)).toEqual({ revision: 6, P })
      const view = await summary(out)
      expect(view.filter).toBe('Standard')
      const granted = Object.entries(PDFJS_FLAG)
        .filter(([bit]) => P & Number(bit))
        .map(([, flag]) => flag)
        .sort((a, b) => a - b)
      expect([...(view.perms ?? [])].sort((a, b) => a - b)).toEqual(granted)
      // /Perms holds the same P and says the metadata is encrypted.
      const d = await encryptDict(out)
      expect((d.get(PDFName.of('P')) as unknown as { asNumber(): number }).asNumber()).toBe(P)
      const perms = decryptPerms(d)
      expect(perms.readInt32LE(0)).toBe(P)
      expect(perms.subarray(4, 8)).toEqual(Buffer.from([0xff, 0xff, 0xff, 0xff]))
      expect(perms.subarray(8, 12).toString('latin1')).toBe('Tadb')
    }
  )

  it('the rich document reads the same in pdf.js, encrypted and decrypted by PDFium', async () => {
    const plain = await richDoc()
    const out = await encryptPdf(plain, RIGHT.modify | RIGHT.extract)
    const a = await summary(plain)
    const b = await summary(out)
    expect({ ...b, perms: null, filter: null }).toEqual({ ...a, perms: null, filter: null })
    const dec = unlockOwnerProtected(pdfium, out)
    if (!dec.ok) throw new Error(dec.reason)
    expect(dec.revision).toBe(6)
    expect(await summary(dec.bytes)).toEqual(a)
  })

  it('leaves no plaintext: strings (latin1, UTF-16BE), streams, Producer, attachment', async () => {
    const out = await encryptPdf(await richDoc(), 0)
    for (const s of ['Rich page one', 'Sticky secret note', 'Chapter Secret', 'Zoë Secret', 'Rich Títle', 'pdf-lib', '"attached"', 'name.first']) // prettier-ignore
      expect(holdsText(out, s), s).toBe(false)
    // No object streams or cross-reference streams (both would need their own handling).
    expect(holdsText(out, '/ObjStm')).toBe(false)
    expect(holdsText(out, '/XRef')).toBe(false)
    expect(holdsText(out, '/Extensions')).toBe(true) // ADBE extension level 8 (AESV3)
  })

  it('a .pdfx: the integrity record matches the content PDFium decrypts, and pdf.js reads the manifest', async () => {
    const plain = await richDoc()
    const pdfx = await buildPdfx([{ name: 'A', pages: [0, 1].map((pageIndex) => ({ sourceKey: 's', bytes: plain, pageIndex })) }], 'T') // prettier-ignore
    const out = await encryptPdf(pdfx, RIGHT.assemble)
    const pdf = await getDocument({ data: out.slice(), verbosity: 0 }).promise
    const manifest = await readManifest(pdf as never)
    await pdf.destroy()
    expect(manifest?.documents).toEqual([{ name: 'A', pages: 2 }])
    const dec = unlockOwnerProtected(pdfium, out)
    if (!dec.ok) throw new Error(dec.reason)
    expect((await integrityOf(dec.bytes)).flattenedSha256).toBe(
      manifest?.integrity?.flattenedSha256
    )
  })

  it('costs tens of ms on a small document [measured on this run]', async () => {
    const plain = await richDoc()
    const t0 = performance.now()
    await encryptPdf(plain, 0)
    const ms = performance.now() - t0
    console.log(`encryptPdf: ${ms.toFixed(1)} ms for ${plain.length} B`)
    expect(ms).toBeLessThan(2000)
  })
})
