// Re-encrypt an export so it keeps the restrictions of its protected sources (DESIGN.md §3.0 #17,
// protection.ts `outputRights`): the Standard security handler, revision 6 (AESV3, AES-256), an
// EMPTY user password (it opens like its sources did), a random owner password that is thrown away,
// and /P = the rights to keep. ISO 32000-2 7.6.4 (Algorithms 2.B, 8, 9, 10); WebCrypto only, so it
// runs in the renderer and in Node. Checked on every test run by two independent decryptors
// (pdf.js and PDFium) and by reading the rights back (encrypt.node.test.ts).
//
// It runs on the SAVED export (`encryptPdf(bytes, rights)`), after every pdf-lib embedder has
// written its streams, so nothing can add plaintext afterwards. Every string and every stream is
// encrypted, orphans included; the /Encrypt dictionary and the trailer /ID are not (they are not
// encrypted by definition). The output is saved without object streams (each object's strings
// are encrypted in place) and without regenerating form field appearances.

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRawStream,
  PDFStream,
  PDFString,
  type PDFObject
} from 'pdf-lib'

import { RIGHT } from './protection'

const subtle = globalThis.crypto.subtle
const rnd = (n: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(n))
const cat = (...a: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(a.reduce((s, x) => s + x.length, 0))
  let o = 0
  for (const x of a) {
    out.set(x, o)
    o += x.length
  }
  return out
}
const buf = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer
const hex = (u: Uint8Array): string =>
  Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('')

/** AES-CBC with `key`; without `pad`, the input is block-aligned and WebCrypto's pad block is cut. */
async function aesCbcWith(
  key: CryptoKey,
  iv: Uint8Array,
  data: Uint8Array,
  pad: boolean
): Promise<Uint8Array> {
  const out = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: buf(iv) }, key, buf(data)))
  return pad ? out : out.subarray(0, data.length)
}

const aesKey = (raw: Uint8Array): Promise<CryptoKey> =>
  subtle.importKey('raw', buf(raw), 'AES-CBC', false, ['encrypt'])

const sha = async (alg: string, d: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await subtle.digest(alg, buf(d)))

/** ISO 32000-2 Algorithm 2.B (the hash of a revision-6 password). */
async function hash2B(pw: Uint8Array, salt: Uint8Array, udata: Uint8Array): Promise<Uint8Array> {
  let k = await sha('SHA-256', cat(pw, salt, udata))
  for (let i = 0; ; i++) {
    const block = cat(pw, k, udata)
    const k1 = new Uint8Array(block.length * 64)
    for (let j = 0; j < 64; j++) k1.set(block, j * block.length)
    const e = await aesCbcWith(await aesKey(k.subarray(0, 16)), k.subarray(16, 32), k1, false)
    let sum = 0
    for (let j = 0; j < 16; j++) sum += e[j]
    k = await sha(['SHA-256', 'SHA-384', 'SHA-512'][sum % 3], e)
    if (i >= 63 && e[e.length - 1] <= i - 31) break
  }
  return k.subarray(0, 32)
}

/**
 * /P for `rights` (protection.ts RIGHT bits): a signed 32-bit word with the reserved bits set
 * (bits 7, 8 and 13-32) and bits 1-2 clear, and bit 10 (extraction for accessibility) always set,
 * as ISO 32000-2 requires of revision-6 writers.
 */
export function permissionWord(rights: number): number {
  return (rights & 0xf3c) | 0xfffff0c0 | RIGHT.access | 0
}

/** The /Encrypt entries of a revision-6 handler with an empty user password and /P `P`. */
async function handler(
  P: number
): Promise<{ fileKey: Uint8Array; entries: Record<string, string | number> }> {
  const fileKey = rnd(32)
  const user = new Uint8Array(0)
  // The owner password: random, never stored or shown. Nobody can lift the restrictions with it.
  const owner = new TextEncoder().encode(hex(rnd(16)))
  const [uvs, uks, ovs, oks] = [rnd(8), rnd(8), rnd(8), rnd(8)]
  const zero = new Uint8Array(16)
  const U = cat(await hash2B(user, uvs, new Uint8Array(0)), uvs, uks)
  const UE = await aesCbcWith(await aesKey(await hash2B(user, uks, new Uint8Array(0))), zero, fileKey, false) // prettier-ignore
  const O = cat(await hash2B(owner, ovs, U), ovs, oks)
  const OE = await aesCbcWith(await aesKey(await hash2B(owner, oks, U)), zero, fileKey, false)
  // Algorithm 10: /Perms = AES-256-ECB(P (LE, 8 bytes: high word all ones), 'T' (metadata is
  // encrypted), 'adb', 4 random); ECB of one block is CBC with a zero IV.
  const perms = new Uint8Array(16)
  new DataView(perms.buffer).setInt32(0, P, true)
  perms.set([0xff, 0xff, 0xff, 0xff], 4)
  perms.set(new TextEncoder().encode('Tadb'), 8)
  perms.set(rnd(4), 12)
  const Perms = await aesCbcWith(await aesKey(fileKey), zero, perms, false)
  return {
    fileKey,
    entries: { O: hex(O), U: hex(U), OE: hex(OE), UE: hex(UE), Perms: hex(Perms) }
  }
}

/**
 * `bytes` (an unencrypted PDF pdf-lib saved) encrypted with revision 6, keeping `rights`
 * (protection.ts RIGHT bits; bit 10 is always granted). See the header.
 */
export async function encryptPdf(bytes: Uint8Array, rights: number): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false })
  const ctx = doc.context
  const P = permissionWord(rights)
  const { fileKey, entries } = await handler(P)
  // One key for every string and stream (Algorithm 1.A: revision 6 uses the file key as is).
  const key = await aesKey(fileKey)
  const enc = async (data: Uint8Array): Promise<Uint8Array> => {
    const iv = rnd(16)
    return cat(iv, await aesCbcWith(key, iv, data, true))
  }
  const walk = async (o: PDFObject): Promise<PDFObject> => {
    if (o instanceof PDFString || o instanceof PDFHexString)
      return PDFHexString.of(hex(await enc(o.asBytes())))
    if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) o.set(i, await walk(o.get(i)))
      return o
    }
    if (o instanceof PDFDict) {
      for (const [k, v] of o.entries()) o.set(k, await walk(v))
      return o
    }
    return o
  }
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFStream) {
      const dict = (await walk(obj.dict.clone(ctx))) as PDFDict
      const data = await enc(obj.getContents())
      dict.set(PDFName.of('Length'), ctx.obj(data.length))
      ctx.assign(ref, PDFRawStream.of(dict, data))
    } else ctx.assign(ref, await walk(obj))
  }
  // AESV3 is ISO 32000-2 (Adobe's extension level 8 of PDF 1.7); pdf-lib writes a 1.7 header.
  doc.catalog.set(
    PDFName.of('Extensions'),
    ctx.obj({ ADBE: { BaseVersion: PDFName.of('1.7'), ExtensionLevel: 8 } })
  )
  ctx.trailerInfo.Encrypt = ctx.register(
    ctx.obj({
      Filter: 'Standard',
      V: 5,
      R: 6,
      Length: 256,
      P,
      O: PDFHexString.of(entries.O as string),
      U: PDFHexString.of(entries.U as string),
      OE: PDFHexString.of(entries.OE as string),
      UE: PDFHexString.of(entries.UE as string),
      Perms: PDFHexString.of(entries.Perms as string),
      CF: { StdCF: { CFM: 'AESV3', AuthEvent: 'DocOpen', Length: 32 } },
      StmF: 'StdCF',
      StrF: 'StdCF'
    })
  )
  const id = PDFHexString.of(hex(rnd(16)))
  ctx.trailerInfo.ID = ctx.obj([id, id])
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false, addDefaultPage: false })
}
