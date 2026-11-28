// The user's own language files (DESIGN.md D6 follow-up; lang-packs.ts): Install from file… of a
// file PDFx cannot verify. The catalogue's hash rule still wins; a bundled language's file is
// answered `bundled`; anything else is checked (table of contents, size), staged under
// userData/ocr/tessdata-user and only installed after the renderer's confirmation AND the engine
// trial (a fake here; the real one is tier 1, validate-lang.ocr.test.ts). Codes come from the
// SHA-256, labels are sanitised, sidecars are checked at startup, and Remove takes the file out.

import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { INSTALL_MAX_BYTES, userLangLabel } from '../../shared/ocr/lang-packs'
import { LANG_RE, USER_LANG_RE, type UserLangRecord } from '../../shared/ocr/protocol'
import { fakeTraineddata } from '../../shared/ocr/test-utils/fake-traineddata'
import { LangPacks, type ValidateLang } from './lang-packs'
import {
  ENGINE_DATA,
  LANG_CATALOGUE,
  type CatalogueLang,
  type ManifestData
} from './process/engine-manifest'

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

/** lstm (17), its dawgs, unicharset, recoder and version: what tessdata_best files carry. */
const LSTM_FILE = [17, 18, 19, 20, 21, 22, 23]

const CAT_RAW = fakeTraineddata(LSTM_FILE, 3000, 9)
const CAT_GZ = new Uint8Array(gzipSync(CAT_RAW))
const CATALOGUE: CatalogueLang = {
  code: 'aaa',
  name: 'AAA',
  nativeName: 'aaa',
  script: 'Latn',
  bcp47: 'und',
  bytes: CAT_GZ.length,
  sha256Gz: sha(CAT_GZ),
  rawBytes: CAT_RAW.length,
  sha256Raw: sha(CAT_RAW),
  urls: ['https://data.example/aaa.traineddata.gz']
}
const BUNDLED_RAW = fakeTraineddata(LSTM_FILE, 3000, 5)
const BUNDLED_GZ = new Uint8Array(gzipSync(BUNDLED_RAW))
const BUNDLED: Record<string, ManifestData> = {
  eng: {
    file: 'eng.traineddata.gz',
    source: '',
    bytes: BUNDLED_GZ.length,
    sha256: sha(BUNDLED_GZ),
    rawBytes: BUNDLED_RAW.length,
    rawSha256: sha(BUNDLED_RAW)
  }
}

let dirs: string[] = []
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
  vi.useRealTimers()
})

function setup(opts: { validate?: ValidateLang; confirmMs?: number; root?: string } = {}): {
  p: LangPacks
  root: string
  userDir: string
  validate: ReturnType<typeof vi.fn>
  installed: Array<{ paths: Record<string, string>; user: Record<string, UserLangRecord> }>
  src(name: string, bytes: Uint8Array): string
} {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), 'pdfx-userlangs-'))
  if (!opts.root) dirs.push(root)
  const userDir = join(root, 'ocr', 'tessdata-user')
  const installed: Array<{ paths: Record<string, string>; user: Record<string, UserLangRecord> }> =
    []
  const validate = vi.fn(opts.validate ?? (async () => ({ ok: true as const })))
  const p = new LangPacks({
    dir: join(root, 'ocr', 'tessdata', '4.0.0_best_int'),
    adminDir: null,
    userDir,
    validate,
    bundled: BUNDLED,
    confirmMs: opts.confirmMs,
    fetch: async () => {
      throw new Error('no network in this test')
    },
    catalogue: [CATALOGUE],
    mirrors: [],
    onInstalled: (paths, user) => installed.push({ paths, user })
  })
  const src = (name: string, bytes: Uint8Array): string => {
    const f = join(root, name)
    writeFileSync(f, bytes)
    return f
  }
  return { p, root, userDir, validate, installed, src }
}

const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : [])

describe('Install from file… of a file PDFx cannot verify', () => {
  it('the catalogue hash rule still wins, and a bundled language is answered `bundled`', async () => {
    const { p, src, userDir, validate } = setup()
    expect(await p.installFile(src('x.traineddata', CAT_RAW))).toEqual({ ok: true, code: 'aaa' })
    expect(await p.installFile(src('e.traineddata.gz', BUNDLED_GZ))).toEqual({
      ok: false,
      error: 'bundled',
      code: 'eng'
    })
    expect(await p.installFile(src('e.traineddata', BUNDLED_RAW))).toEqual({
      ok: false,
      error: 'bundled',
      code: 'eng'
    })
    // Re-compressed copy of the bundled file: still recognised by its gunzipped bytes.
    const regz = new Uint8Array(gzipSync(BUNDLED_RAW, { level: 1 }))
    expect(await p.installFile(src('e2.gz', regz))).toMatchObject({ error: 'bundled' })
    expect(files(userDir)).toEqual([])
    expect(validate).not.toHaveBeenCalled()
  })

  it('stages an unknown file and asks; nothing reaches the trial before the confirmation', async () => {
    const { p, src, userDir, validate, installed } = setup()
    const raw = fakeTraineddata(LSTM_FILE)
    const r = await p.installFile(src('My Model.traineddata', raw))
    expect(r).toMatchObject({ ok: false, error: 'needs-confirmation', fileName: 'My Model' })
    if (r.ok || r.error !== 'needs-confirmation') throw new Error('unreachable')
    expect(r.token).toMatch(/^[0-9a-f]{32}$/)
    expect(r.bytes).toBe(raw.length)
    // The renderer never gets a path: only the token, the sanitised name and the size.
    expect(Object.keys(r).sort()).toEqual(['bytes', 'error', 'fileName', 'ok', 'token'])
    expect(validate).not.toHaveBeenCalled()
    const staged = files(userDir)
    expect(staged).toHaveLength(1)
    expect(staged[0]).toMatch(/^q[a-t][a-z]_[a-z]{4}\.traineddata\.[0-9a-f-]{36}\.part$/)
    expect(installed).toEqual([])
    expect(p.list().some((l) => l.origin === 'user')).toBe(false)

    const done = await p.installUntrusted(r.token)
    if (!done.ok) throw new Error(`not installed: ${done.error}`)
    expect(done.code).toMatch(USER_LANG_RE)
    expect(done.code).toMatch(LANG_RE)
    expect(validate).toHaveBeenCalledTimes(1)
    const req = validate.mock.calls[0][0] as { code: string; path: string; bytes: number }
    expect(req).toMatchObject({ code: done.code, bytes: raw.length, sha256: sha(raw) })
    expect(req.path.endsWith('.part')).toBe(true)
    expect(files(userDir)).toEqual([`${done.code}.json`, `${done.code}.traineddata`])
    const sidecar = JSON.parse(readFileSync(join(userDir, `${done.code}.json`), 'utf8'))
    expect(sidecar).toMatchObject({ label: 'My Model', bytes: raw.length, sha256: sha(raw) })
    // Told to the utility process with its record; listed as the user's own, never the catalogue.
    expect(installed.at(-1)!.user).toEqual({ [done.code]: { bytes: raw.length, sha256: sha(raw) } })
    expect(installed.at(-1)!.paths[done.code]).toBe(join(userDir, `${done.code}.traineddata`))
    expect(p.list().find((l) => l.code === done.code)).toMatchObject({
      origin: 'user',
      name: 'My Model',
      state: 'installed'
    })
    // The same token never works twice.
    expect(await p.installUntrusted(r.token)).toEqual({ ok: false, error: 'expired' })
  })

  it('a gzipped unknown file is stored raw; the same file again is the same code (no copy)', async () => {
    const { p, src, userDir } = setup()
    const raw = fakeTraineddata(LSTM_FILE, 2000, 3)
    const r = await p.installFile(src('m.traineddata.gz', new Uint8Array(gzipSync(raw))))
    if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
    const done = await p.installUntrusted(r.token)
    if (!done.ok) throw new Error('not installed')
    expect(readFileSync(join(userDir, `${done.code}.traineddata`)).equals(Buffer.from(raw))).toBe(
      true
    )
    expect(await p.installFile(src('again.traineddata', raw))).toEqual({
      ok: true,
      code: done.code
    })
    expect(files(userDir)).toHaveLength(2)
  })

  it('a failed trial installs nothing and deletes the staged copy', async () => {
    const { p, src, userDir, installed } = setup({
      validate: async () => ({ ok: false, reason: 'init' })
    })
    const r = await p.installFile(src('bad.traineddata', fakeTraineddata(LSTM_FILE)))
    if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
    expect(await p.installUntrusted(r.token)).toEqual({ ok: false, error: 'invalid-file' })
    expect(files(userDir)).toEqual([])
    expect(installed).toEqual([])
  })

  it('declined or expired: the staged copy goes and the token is dead', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { p, src, userDir } = setup({ confirmMs: 1000 })
    const a = await p.installFile(src('a.traineddata', fakeTraineddata(LSTM_FILE, 1000, 1)))
    const b = await p.installFile(src('b.traineddata', fakeTraineddata(LSTM_FILE, 1000, 2)))
    if (a.ok || a.error !== 'needs-confirmation' || b.ok || b.error !== 'needs-confirmation')
      throw new Error('expected confirmations')
    expect(files(userDir)).toHaveLength(2)
    await p.discardUntrusted(a.token)
    expect(files(userDir)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1001)
    vi.useRealTimers()
    for (let i = 0; i < 100 && files(userDir).length > 0; i++)
      await new Promise((res) => setTimeout(res, 5))
    expect(files(userDir)).toEqual([])
    expect(await p.installUntrusted(a.token)).toEqual({ ok: false, error: 'expired' })
    expect(await p.installUntrusted(b.token)).toEqual({ ok: false, error: 'expired' })
  })

  it('refuses before any confirmation: not a traineddata, no LSTM model, an embedded lang.config', async () => {
    const { p, src, userDir, validate } = setup()
    expect(await p.installFile(src('x.traineddata', new Uint8Array(5000).fill(7)))).toEqual({
      ok: false,
      error: 'invalid-file'
    })
    // A legacy-only file (unicharset, inttemp, …): this engine has no legacy recogniser.
    expect(await p.installFile(src('l.traineddata', fakeTraineddata([1, 2, 3, 13])))).toEqual({
      ok: false,
      error: 'invalid-file'
    })
    expect(await p.installFile(src('c.traineddata', fakeTraineddata([0, ...LSTM_FILE])))).toEqual({
      ok: false,
      error: 'has-config'
    })
    expect(
      await p.installFile(src('g.gz', new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2])))
    ).toEqual({ ok: false, error: 'invalid-file' })
    expect(files(userDir)).toEqual([])
    expect(validate).not.toHaveBeenCalled()
  })

  it('a gzip that inflates past 100 MB is stopped at the cap ("too-large"), never inflated whole', async () => {
    const { p, src, userDir } = setup()
    const bomb = gzipSync(new Uint8Array(INSTALL_MAX_BYTES + 1024))
    expect(bomb.length).toBeLessThan(200_000)
    expect(await p.installFile(src('bomb.gz', bomb))).toEqual({ ok: false, error: 'too-large' })
    expect(files(userDir)).toEqual([])
  })

  it('startup: a file matching its sidecar is installed; a changed one or a bad sidecar is ignored', async () => {
    const first = setup()
    const raw = fakeTraineddata(LSTM_FILE, 1500, 4)
    const r = await first.p.installFile(first.src('k.traineddata', raw))
    if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
    const done = await first.p.installUntrusted(r.token)
    if (!done.ok) throw new Error('not installed')
    // A stale .part from a crash is swept at the next start.
    writeFileSync(join(first.userDir, 'qaa_aaaa.traineddata.x.part'), 'x')

    const again = setup({ root: first.root })
    await again.p.init()
    expect(again.p.userRecords()).toEqual({ [done.code]: { bytes: raw.length, sha256: sha(raw) } })
    expect(again.installed.at(-1)!.user).toHaveProperty(done.code)
    expect(files(first.userDir)).toEqual([`${done.code}.json`, `${done.code}.traineddata`])

    // The file changed behind PDFx's back: not used.
    const changed = new Uint8Array(raw)
    changed[raw.length - 1] ^= 1
    writeFileSync(join(first.userDir, `${done.code}.traineddata`), changed)
    const third = setup({ root: first.root })
    await third.p.init()
    expect(third.p.userRecords()).toEqual({})

    // A sidecar that is not ours (bad hash, oversized) is ignored too.
    writeFileSync(
      join(first.userDir, `${done.code}.json`),
      JSON.stringify({ label: 'x', bytes: 1 })
    )
    const fourth = setup({ root: first.root })
    await fourth.p.init()
    expect(fourth.p.list().filter((l) => l.origin === 'user')).toEqual([])
  })

  it('Remove deletes the file and its sidecar and tells the utility process', async () => {
    const { p, src, userDir, installed } = setup()
    const r = await p.installFile(src('r.traineddata', fakeTraineddata(LSTM_FILE, 1000, 8)))
    if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
    const done = await p.installUntrusted(r.token)
    if (!done.ok) throw new Error('not installed')
    expect(await p.removeUser('eng')).toBe(false)
    expect(await p.removeUser(done.code)).toBe(true)
    expect(files(userDir)).toEqual([])
    expect(installed.at(-1)).toEqual({ paths: {}, user: {} })
    expect(p.list().some((l) => l.code === done.code)).toBe(false)
    expect(await p.removeUser(done.code)).toBe(false)
  })

  it('without a user directory (1.1.4 behaviour) an unknown file is refused outright', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pdfx-userlangs-'))
    dirs.push(root)
    const p = new LangPacks({
      dir: join(root, 'd'),
      adminDir: null,
      bundled: {},
      fetch: async () => {
        throw new Error('no network')
      },
      catalogue: [CATALOGUE]
    })
    const f = join(root, 'u.traineddata')
    writeFileSync(f, fakeTraineddata(LSTM_FILE))
    expect(await p.installFile(f)).toEqual({ ok: false, error: 'unknown-file' })
  })
})

describe('userLangLabel', () => {
  it('drops the suffixes, control and bidi/format characters, and caps the length', () => {
    expect(userLangLabel('Klingon.traineddata.gz')).toBe('Klingon')
    expect(userLangLabel('Klingon.traineddata')).toBe('Klingon')
    // U+202E RIGHT-TO-LEFT OVERRIDE, U+2066 LRI, U+200B ZWSP, a newline, a NUL.
    expect(userLangLabel('a‮b⁦c​d\ne\u0000f.traineddata')).toBe('abcdef')
    expect(userLangLabel('‮⁩.traineddata')).toBe('Language file')
    const long = userLangLabel(`${'x'.repeat(100)}.traineddata`)
    expect([...long]).toHaveLength(40)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('user language codes', () => {
  it('fit every existing language grammar and never name a Tesseract language', () => {
    for (const code of ['qaa_aaaa', 'qtz_zzzz', 'qab_cdef']) {
      expect(code).toMatch(USER_LANG_RE)
      expect(code).toMatch(LANG_RE)
      // The hOCR `lang` grammar (hocr.ts), which Tesseract fills with the Init language.
      expect(code).toMatch(/^[a-z]{2,3}(?:_[a-z]{3,4})?$/)
    }
    for (const code of ['qua_aaaa', 'qaa', 'eng', 'chi_sim']) expect(code).not.toMatch(USER_LANG_RE)
    for (const l of [...LANG_CATALOGUE.map((c) => c.code), ...Object.keys(ENGINE_DATA)])
      expect(l).not.toMatch(USER_LANG_RE)
  })
})
