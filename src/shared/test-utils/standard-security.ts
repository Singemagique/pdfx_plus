// Test-only: a writer for PDFs encrypted with the Standard security handler (ISO 32000-1 7.6.3
// algorithms 2-5, ISO 32000-2 7.6.4.3 algorithm 2.B), for the encrypted-source tests (DESIGN.md
// §3.0 #17). Nothing here is committed binary data: every fixture is generated on each run, with
// fresh random keys, IVs and /ID.
//
// - `securityHandler`: the /Encrypt dictionary and the per-object cipher for R2 (RC4-40), R3
//   (RC4-128), R4 (AESV2, AES-128) and R6 (AESV3, AES-256), with an owner password, an optional user
//   password, a permission word /P, and the R4/R6 variants EncryptMetadata false and an /Identity
//   stream filter (streams left in the clear, strings still encrypted).
// - `encryptedDoc`: a small document (text, an image, an /Info /Title, an XMP stream) in either the
//   classic layout (one object per `obj`, an xref table) or the one Acrobat and Word write (the
//   objects in an encrypted object stream, a cross-reference stream).
// - `cipherWindowsFound`: the leak oracle for ciphertext, i.e. how many 16-byte windows of the
//   fixture's encrypted stream bodies an output still contains (an export that copies encrypted
//   streams into an unencrypted file).
// - `writePdf`: numbered objects with a classic xref table.

import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { zlibSync } from 'fflate'

const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex')
const md5 = (...b: Buffer[]): Buffer => createHash('md5').update(Buffer.concat(b)).digest()
const padPw = (pw: string): Buffer =>
  Buffer.concat([Buffer.from(pw, 'latin1'), PAD]).subarray(0, 32)

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i)
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255
    ;[s[i], s[j]] = [s[j], s[i]]
  }
  const out = Buffer.alloc(data.length)
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255
    j = (j + s[i]) & 255
    ;[s[i], s[j]] = [s[j], s[i]]
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255]
  }
  return out
}

const le32 = (v: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeInt32LE(v | 0)
  return b
}

function aesCbc(bits: number, key: Buffer, iv: Buffer, data: Buffer, pad = true): Buffer {
  const c = createCipheriv(`aes-${bits}-cbc`, key, iv)
  c.setAutoPadding(pad)
  return Buffer.concat([c.update(data), c.final()])
}

/** ISO 32000-2 Algorithm 2.B. */
export function hash2B(pw: Buffer, salt: Buffer, udata: Buffer): Buffer {
  let k = createHash('sha256')
    .update(Buffer.concat([pw, salt, udata]))
    .digest()
  for (let i = 0; ; i++) {
    const k1 = Buffer.concat(Array(64).fill(Buffer.concat([pw, k, udata])))
    const e = aesCbc(128, k.subarray(0, 16), k.subarray(16, 32), k1, false)
    let sum = 0
    for (let j = 0; j < 16; j++) sum += e[j]
    k = createHash(['sha256', 'sha384', 'sha512'][sum % 3])
      .update(e)
      .digest()
    if (i >= 63 && e[e.length - 1] <= i - 31) break
  }
  return k.subarray(0, 32)
}

/** Standard security handler revision: 2 RC4-40, 3 RC4-128, 4 AESV2 (AES-128), 6 AESV3 (AES-256). */
export type Revision = 2 | 3 | 4 | 6

export const REVISIONS: readonly Revision[] = [2, 3, 4, 6]

/** /P with nothing granted: bits 7-8 and 13-32 set (reserved), bits 3-6 and 9-12 clear. */
export const P_NONE = -3904

/** /P with every right granted (the "encrypted for no reason" file). */
export const P_ALL = -4

export interface HandlerOptions {
  /** R4 / R6: /EncryptMetadata false (the XMP stream stays in the clear). */
  encryptMetadata?: boolean
  /** R4 / R6: /StmF /Identity, so streams are not encrypted (strings still are). */
  identityStreams?: boolean
}

export interface Handler {
  /** The /Encrypt dictionary. */
  dict: string
  /** Encrypt one string or stream body of object `num` `gen`. */
  enc: (num: number, gen: number, data: Buffer) => Buffer
  /** Streams pass through `enc` (false under the /Identity stream filter). */
  streams: boolean
}

export function securityHandler(
  R: Revision,
  owner: string,
  user: string,
  P: number,
  id0: Buffer,
  opts: HandlerOptions = {}
): Handler {
  const encMeta = opts.encryptMetadata !== false
  const metaKey = encMeta ? '' : ' /EncryptMetadata false'
  const stmF = opts.identityStreams ? '/Identity' : '/StdCF'
  if (R === 6) {
    const fileKey = randomBytes(32)
    const upw = Buffer.from(user, 'utf8')
    const opw = Buffer.from(owner, 'utf8')
    const uvs = randomBytes(8)
    const uks = randomBytes(8)
    const U = Buffer.concat([hash2B(upw, uvs, Buffer.alloc(0)), uvs, uks])
    const UE = aesCbc(256, hash2B(upw, uks, Buffer.alloc(0)), Buffer.alloc(16), fileKey, false)
    const ovs = randomBytes(8)
    const oks = randomBytes(8)
    const O = Buffer.concat([hash2B(opw, ovs, U), ovs, oks])
    const OE = aesCbc(256, hash2B(opw, oks, U), Buffer.alloc(16), fileKey, false)
    const perms = Buffer.concat([
      le32(P),
      Buffer.from([0xff, 0xff, 0xff, 0xff]),
      Buffer.from(encMeta ? 'Tadb' : 'Fadb'),
      randomBytes(4)
    ])
    const c = createCipheriv('aes-256-ecb', fileKey, null)
    c.setAutoPadding(false)
    const Perms = Buffer.concat([c.update(perms), c.final()])
    return {
      dict: `<< /Filter /Standard /V 5 /R 6 /Length 256 /P ${P} /O <${O.toString('hex')}> /U <${U.toString('hex')}> /OE <${OE.toString('hex')}> /UE <${UE.toString('hex')}> /Perms <${Perms.toString('hex')}> /CF << /StdCF << /CFM /AESV3 /AuthEvent /DocOpen /Length 32 >> >> /StmF ${stmF} /StrF /StdCF${metaKey} >>`,
      enc: (_num, _gen, data) => {
        const iv = randomBytes(16)
        return Buffer.concat([iv, aesCbc(256, fileKey, iv, data)])
      },
      streams: !opts.identityStreams
    }
  }
  // R2 is RC4-40 (5-byte key, no 50/19 rounds, Algorithm 4 for U); R3/R4 use a 16-byte key.
  const r2 = R === 2
  const len = r2 ? 5 : 16
  // Algorithm 3: O.
  let h = md5(padPw(owner || user))
  if (!r2) for (let i = 0; i < 50; i++) h = md5(h)
  const okey = h.subarray(0, len)
  let O = rc4(okey, padPw(user))
  if (!r2) for (let i = 1; i <= 19; i++) O = rc4(Buffer.from(okey.map((b) => b ^ i)), O)
  // Algorithm 2: the file key (R4 without metadata encryption also hashes 0xFFFFFFFF).
  const extra = R === 4 && !encMeta ? [Buffer.from([0xff, 0xff, 0xff, 0xff])] : []
  let k = md5(padPw(user), O, le32(P), id0, ...extra)
  if (!r2) for (let i = 0; i < 50; i++) k = md5(k.subarray(0, len))
  const key = k.subarray(0, len)
  // Algorithm 4 (R2) or 5 (R3, R4): U.
  let U: Buffer
  if (r2) U = rc4(key, PAD)
  else {
    let x = rc4(key, md5(PAD, id0))
    for (let i = 1; i <= 19; i++) x = rc4(Buffer.from(key.map((b) => b ^ i)), x)
    U = Buffer.concat([x, Buffer.alloc(16)])
  }
  const objKey = (num: number, gen: number, aes: boolean): Buffer =>
    md5(
      key,
      Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255]),
      aes ? Buffer.from('sAlT', 'latin1') : Buffer.alloc(0)
    ).subarray(0, Math.min(len + 5, 16))
  if (R === 4)
    return {
      dict: `<< /Filter /Standard /V 4 /R 4 /Length 128 /P ${P} /O <${O.toString('hex')}> /U <${U.toString('hex')}> /CF << /StdCF << /CFM /AESV2 /AuthEvent /DocOpen /Length 16 >> >> /StmF ${stmF} /StrF /StdCF${metaKey} >>`,
      enc: (num, gen, data) => {
        const iv = randomBytes(16)
        return Buffer.concat([iv, aesCbc(128, objKey(num, gen, true), iv, data)])
      },
      streams: !opts.identityStreams
    }
  return {
    dict: r2
      ? `<< /Filter /Standard /V 1 /R 2 /Length 40 /P ${P} /O <${O.toString('hex')}> /U <${U.toString('hex')}> >>`
      : `<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${P} /O <${O.toString('hex')}> /U <${U.toString('hex')}> >>`,
    enc: (num, gen, data) => rc4(objKey(num, gen, false), data),
    streams: true
  }
}

/** Serialise numbered objects (1..n) with a classic xref table; `trailerExtra` joins the trailer. */
export function writePdf(objs: (string | Buffer)[], trailerExtra = ''): Uint8Array {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')]
  const offs: number[] = []
  let len = parts[0].length
  objs.forEach((o, i) => {
    const b = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`),
      Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1'),
      Buffer.from('\nendobj\n')
    ])
    offs.push(len)
    parts.push(b)
    len += b.length
  })
  const xref = [
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`,
    ...offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)
  ].join('')
  parts.push(
    Buffer.from(
      `${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${trailerExtra} >>\nstartxref\n${len}\n%%EOF\n`,
      'latin1'
    )
  )
  return new Uint8Array(Buffer.concat(parts))
}

const streamObj = (dict: string, data: Buffer): Buffer =>
  Buffer.concat([Buffer.from(`${dict}\nstream\n`), data, Buffer.from('\nendstream')])

export interface EncryptedFixture {
  bytes: Uint8Array
  /** The ciphertext bodies of every encrypted stream (`cipherWindowsFound` looks for them). */
  cipher: Buffer[]
  /** Page n's text line, in page order. */
  text: string[]
  /** The /Info /Title in the clear. */
  title: string
}

export interface EncryptedDocOptions extends HandlerOptions {
  /** Default `P_NONE`. */
  P?: number
  /** Default 'owner-pw'; '' makes an owner password nobody needs (PDFium then grants everything). */
  owner?: string
  /** A user password (the file cannot be opened without it). Default none. */
  user?: string
  /** Default 2. */
  pages?: number
  /** The image side, px. Default 64. */
  img?: number
  /** /Rotate of every page. */
  rotate?: number
  /** 'classic' (default) or 'objstm': objects in an encrypted object stream + an xref stream. */
  layout?: 'classic' | 'objstm'
  /** 'objstm' only: more keys for the cross-reference stream's dictionary (e.g. a long /Index). */
  xrefExtra?: string
}

/** The marker every fixture page and title starts with (the plaintext leak oracle looks for it). */
export const SECRET = 'SECRETENC'

/**
 * `pages` pages, each a Helvetica line `SECRETENC-R<R>-P<n>` over a grey image, with an /Info
 * /Title `SECRETENC-TITLE-R<R>` and an XMP /Metadata stream, encrypted with revision `R` (0: not
 * encrypted at all, the control).
 */
export function encryptedDoc(R: Revision | 0, opts: EncryptedDocOptions = {}): EncryptedFixture {
  const id0 = randomBytes(16)
  const sh: Handler = R
    ? securityHandler(R, opts.owner ?? 'owner-pw', opts.user ?? '', opts.P ?? P_NONE, id0, opts)
    : { dict: '', enc: (_n, _g, d) => d, streams: false }
  const pages = opts.pages ?? 2
  const side = opts.img ?? 64
  const cipher: Buffer[] = []
  const text: string[] = []
  const title = `${SECRET}-TITLE-R${R}`
  const encStream = (num: number, data: Buffer, meta = false): Buffer => {
    const skip = !R || !sh.streams || (meta && opts.encryptMetadata === false)
    if (skip) return data
    const c = sh.enc(num, 0, data)
    cipher.push(c)
    return c
  }
  const encString = (num: number, s: string): string =>
    `<${(R ? sh.enc(num, 0, Buffer.from(s, 'latin1')) : Buffer.from(s, 'latin1')).toString('hex')}>`

  // Objects: 1 catalog, 2 pages, 3 font, 4 metadata, then per page: page, content, image; then
  // info, then (if encrypted) the /Encrypt dictionary.
  const objs = new Map<number, string | Buffer>()
  const xmp = Buffer.from(
    `<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${SECRET}-XMP-R${R}</dc:title></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="r"?>`
  )
  objs.set(1, '<< /Type /Catalog /Pages 2 0 R /Metadata 4 0 R >>')
  objs.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
  const xmpBody = encStream(4, xmp, true)
  objs.set(4, streamObj(`<< /Type /Metadata /Subtype /XML /Length ${xmpBody.length} >>`, xmpBody))
  const kids: string[] = []
  let num = 5
  for (let i = 0; i < pages; i++) {
    const [pn, cn, imn] = [num, num + 1, num + 2]
    num += 3
    kids.push(`${pn} 0 R`)
    const line = `${SECRET}-R${R}-P${i + 1}`
    text.push(line)
    const content = encStream(
      cn,
      Buffer.from(
        zlibSync(
          Buffer.from(`q 200 0 0 200 100 400 cm /Im0 Do Q BT /F1 24 Tf 72 700 Td (${line}) Tj ET`),
          { level: 6 }
        )
      )
    )
    const px = Buffer.alloc(side * side)
    for (let k = 0; k < px.length; k++) px[k] = (k * 7 + i * 31) & 255
    const img = encStream(imn, Buffer.from(zlibSync(px, { level: 6 })))
    const rotate = opts.rotate ? ` /Rotate ${opts.rotate}` : ''
    objs.set(
      pn,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${rotate} /Contents ${cn} 0 R /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 ${imn} 0 R >> >> >>`
    )
    objs.set(cn, streamObj(`<< /Length ${content.length} /Filter /FlateDecode >>`, content))
    objs.set(
      imn,
      streamObj(
        `<< /Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${img.length} >>`,
        img
      )
    )
  }
  objs.set(2, `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`)
  const infoNum = num
  const encNum = num + 1
  objs.set(infoNum, `<< /Title ${encString(infoNum, title)} /Producer (fixture) >>`)
  if (R) objs.set(encNum, sh.dict)
  const id = `/ID [<${id0.toString('hex')}> <${id0.toString('hex')}>]`

  if ((opts.layout ?? 'classic') === 'classic') {
    const list = [...objs.keys()].sort((a, b) => a - b).map((k) => objs.get(k)!)
    const enc = R ? ` /Encrypt ${encNum} 0 R ${id}` : ''
    return { bytes: writePdf(list, ` /Info ${infoNum} 0 R${enc}`), cipher, text, title }
  }
  if (!R) throw new Error('the objstm layout is for encrypted fixtures')
  // Object-stream layout: every non-stream object except /Encrypt goes into one object stream
  // (encrypted as a whole: the strings inside it are NOT encrypted on their own, ISO 32000-1
  // 7.6.3.1), then a cross-reference stream, which is never encrypted.
  const inner: [number, string][] = []
  const outer = new Map<number, Buffer>()
  for (const [k, v] of objs) {
    if (k === encNum) outer.set(k, Buffer.from(v as string, 'latin1'))
    else if (typeof v === 'string')
      inner.push([k, k === infoNum ? `<< /Title (${title}) /Producer (fixture) >>` : v])
    else outer.set(k, v)
  }
  let head = ''
  let body = ''
  for (const [n, s] of inner) {
    head += `${n} ${body.length} `
    body += s + '\n'
  }
  const objStmNum = encNum + 1
  const xrefNum = encNum + 2
  const objStm = encStream(objStmNum, Buffer.from(zlibSync(Buffer.from(head + body), { level: 6 })))
  outer.set(
    objStmNum,
    streamObj(
      `<< /Type /ObjStm /N ${inner.length} /First ${head.length} /Filter /FlateDecode /Length ${objStm.length} >>`,
      objStm
    )
  )
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')]
  let len = parts[0].length
  const offs = new Map<number, number>()
  for (const [n, b] of [...outer].sort((a, c) => a[0] - c[0])) {
    offs.set(n, len)
    const x = Buffer.concat([Buffer.from(`${n} 0 obj\n`), b, Buffer.from('\nendobj\n')])
    parts.push(x)
    len += x.length
  }
  const xrefOff = len
  const row = (t: number, a: number, b: number): Buffer => {
    const r = Buffer.alloc(7)
    r[0] = t
    r.writeUInt32BE(a, 1)
    r.writeUInt16BE(b, 5)
    return r
  }
  const rows: Buffer[] = []
  for (let n = 0; n <= xrefNum; n++) {
    const idx = inner.findIndex(([k]) => k === n)
    if (n === 0) rows.push(row(0, 0, 65535))
    else if (idx >= 0) rows.push(row(2, objStmNum, idx))
    else if (n === xrefNum) rows.push(row(1, xrefOff, 0))
    else rows.push(row(1, offs.get(n)!, 0))
  }
  const xdata = Buffer.concat(rows)
  parts.push(
    Buffer.from(
      `${xrefNum} 0 obj\n<< /Type /XRef /Size ${xrefNum + 1} /W [1 4 2] /Root 1 0 R /Info ${infoNum} 0 R /Encrypt ${encNum} 0 R ${id}${opts.xrefExtra ? ` ${opts.xrefExtra}` : ''} /Length ${xdata.length} >>\nstream\n`
    ),
    xdata,
    Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefOff}\n%%EOF\n`)
  )
  return { bytes: new Uint8Array(Buffer.concat(parts)), cipher, text, title }
}

/**
 * A plaintext document "unprotected" by an appended update, as some "remove security" tools
 * write it: the original section, then an update whose trailer adds an /Encrypt dictionary
 * (R3), then a newest update whose trailer has none. pdf.js reads only the newest trailer, so it
 * decrypts nothing and shows the plaintext; pdf-lib takes /Encrypt from any trailer it parses.
 */
export function staleEncryptDoc(): EncryptedFixture {
  const base = encryptedDoc(0)
  const head = Buffer.from(base.bytes)
  const tail = head.toString('latin1')
  const size = Number(/\/Size (\d+)/.exec(tail)![1])
  const info = Number(/\/Info (\d+) 0 R/.exec(tail)![1])
  const prev = Number(/startxref\n(\d+)/.exec(tail)![1])
  const id0 = randomBytes(16)
  const id = `/ID [<${id0.toString('hex')}> <${id0.toString('hex')}>]`
  const sh = securityHandler(3, 'owner-pw', '', P_ALL, id0)
  let len = head.length
  const objOff = len
  const obj = `${size} 0 obj\n${sh.dict}\nendobj\n`
  len += obj.length
  const x1 = len
  const up1 = `xref\n${size} 1\n${String(objOff).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size + 1} /Root 1 0 R /Info ${info} 0 R /Encrypt ${size} 0 R ${id} /Prev ${prev} >>\nstartxref\n${x1}\n%%EOF\n`
  len += up1.length
  const up2 = `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size ${size + 1} /Root 1 0 R /Info ${info} 0 R /Prev ${x1} >>\nstartxref\n${len}\n%%EOF\n`
  return {
    ...base,
    bytes: new Uint8Array(Buffer.concat([head, Buffer.from(obj + up1 + up2, 'latin1')]))
  }
}

/** How many 16-byte windows (one every 64 bytes) of `needles` occur in `hay`. */
export function cipherWindowsFound(hay: Uint8Array, needles: readonly Buffer[]): number {
  const h = Buffer.from(hay.buffer, hay.byteOffset, hay.byteLength)
  let found = 0
  for (const n of needles) {
    for (let o = 16; o + 16 <= n.length; o += 64) {
      if (h.indexOf(n.subarray(o, o + 16)) >= 0) found++
    }
  }
  return found
}

/** Whether `hay` holds `needle` as latin1 bytes or as UTF-16BE (a PDF text string). */
export function holdsText(hay: Uint8Array, needle: string): boolean {
  const h = Buffer.from(hay.buffer, hay.byteOffset, hay.byteLength)
  const be = Buffer.alloc(needle.length * 2)
  for (let i = 0; i < needle.length; i++) be.writeUInt16BE(needle.charCodeAt(i), i * 2)
  return h.includes(Buffer.from(needle, 'latin1')) || h.includes(be)
}
