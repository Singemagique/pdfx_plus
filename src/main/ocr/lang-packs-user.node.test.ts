// The user's own language files (DESIGN.md D6 follow-up; lang-packs.ts): Install from file… of a
// file PDFx cannot verify. The catalogue's hash rule still wins; a bundled language's file is
// answered `bundled`; anything else is checked (table of contents, size), staged under
// userData/ocr/tessdata-user and only installed after the renderer's confirmation AND the engine
// trial (a fake here; the real one is tier 1, validate-lang.ocr.test.ts). Codes come from the
// SHA-256, labels are sanitised, sidecars are checked at startup, and Remove takes the file out. An
// embedded lang.config is cut out before anything is staged, and refused in a file found at startup.

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** The options of every gunzip lang-packs.ts asks for (the real zlib does the work). */
const z = vi.hoisted(() => ({ gunzips: [] as Array<{ maxOutputLength?: number }> }))
vi.mock('node:zlib', async (original) => {
  const real = await original<typeof import('node:zlib')>()
  return {
    ...real,
    gunzip: (b: Uint8Array, o: { maxOutputLength?: number }, cb: () => void) => {
      z.gunzips.push(o)
      real.gunzip(b, o, cb as never)
    }
  }
})

import { INSTALL_MAX_BYTES, MAX_USER_LANGS, userLangLabel } from '../../shared/ocr/lang-packs'
import {
  LANG_RE,
  MAX_TESSDATA_LANGS,
  USER_LANG_RE,
  type UserLangRecord
} from '../../shared/ocr/protocol'
import { checkUntrustedTraineddata } from '../../shared/ocr/tessdata-header'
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
  z.gunzips.length = 0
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

/** Install `bytes` as a user file (the fake trial accepts it) and return its code. */
async function installed(s: ReturnType<typeof setup>, name: string, bytes: Uint8Array) {
  const r = await s.p.installFile(s.src(name, bytes))
  if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
  const done = await s.p.installUntrusted(r.token)
  if (!done.ok) throw new Error(`not installed: ${done.error}`)
  return done.code
}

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
    expect(Object.keys(r).sort()).toEqual([
      'bytes',
      'error',
      'fileName',
      'ok',
      'settingsIgnored',
      'token'
    ])
    expect(r.settingsIgnored).toBe(false)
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

  it('a trial that could not judge the file is "untested", never "invalid-file"', async () => {
    for (const [reason, error] of [
      ['engine', 'untested'],
      ['engine-unavailable', 'untested'],
      ['bad-request', 'untested'],
      ['oom', 'untested'],
      ['timeout', 'untested'],
      ['init', 'invalid-file'],
      ['recognize', 'invalid-file'],
      ['stderr', 'invalid-file'],
      ['abort', 'invalid-file'],
      ['crashed', 'invalid-file']
    ] as const) {
      const {
        p,
        src,
        userDir,
        installed: told
      } = setup({
        validate: async () => ({ ok: false, reason })
      })
      const r = await p.installFile(src('x.traineddata', fakeTraineddata(LSTM_FILE)))
      if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
      expect(await p.installUntrusted(r.token), reason).toEqual({ ok: false, error })
      // Either way nothing is installed and the staged copy is gone.
      expect(files(userDir)).toEqual([])
      expect(told).toEqual([])
    }
  })

  it('an embedded lang.config is cut out first: the trial, the hash, the code and the disk only see the rest', async () => {
    const s = setup()
    const withConfig = fakeTraineddata([0, ...LSTM_FILE], 3000, 6)
    const header = 4 + 8 * 24
    const r = await s.p.installFile(s.src('kor.traineddata', withConfig))
    if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
    expect(r).toMatchObject({ settingsIgnored: true, bytes: withConfig.length - 3000 })
    // Staged without it already, before anyone is asked.
    const [part] = files(s.userDir)
    const staged = new Uint8Array(readFileSync(join(s.userDir, part)))
    expect(checkUntrustedTraineddata(staged)).toBeNull()
    expect(staged.length).toBe(withConfig.length - 3000)
    // Every other component's bytes are untouched.
    expect(Buffer.from(staged.subarray(header))).toEqual(
      Buffer.from(withConfig.subarray(header + 3000))
    )
    const done = await s.p.installUntrusted(r.token)
    if (!done.ok) throw new Error('not installed')
    expect(s.validate.mock.calls[0][0]).toMatchObject({
      bytes: staged.length,
      sha256: sha(staged)
    })
    expect(s.p.userRecords()).toEqual({
      [done.code]: { bytes: staged.length, sha256: sha(staged) }
    })
    expect(
      readFileSync(join(s.userDir, `${done.code}.traineddata`)).equals(Buffer.from(staged))
    ).toBe(true)
    // The same file again (gzipped this time) is the same language: no second confirmation.
    expect(await s.p.installFile(s.src('again.gz', new Uint8Array(gzipSync(withConfig))))).toEqual({
      ok: true,
      code: done.code
    })
    // Nothing but a lang.config: no model is left.
    expect(await s.p.installFile(s.src('c.traineddata', fakeTraineddata([0])))).toEqual({
      ok: false,
      error: 'invalid-file'
    })
  })

  it('a .gz is gunzipped once, with the cap, whatever it turns out to be', async () => {
    const { p, src } = setup()
    const gz = (raw: Uint8Array): Uint8Array => new Uint8Array(gzipSync(raw, { level: 1 }))
    const cap = { maxOutputLength: INSTALL_MAX_BYTES - 1 }
    for (const [name, raw, want] of [
      ['unknown', fakeTraineddata(LSTM_FILE, 900, 11), { error: 'needs-confirmation' }],
      ['bundled', BUNDLED_RAW, { error: 'bundled', code: 'eng' }],
      ['catalogue', CAT_RAW, { ok: true, code: 'aaa' }]
    ] as const) {
      z.gunzips.length = 0
      expect(await p.installFile(src(`${name}.gz`, gz(raw))), name).toMatchObject(want)
      expect(z.gunzips, name).toHaveLength(1)
      expect(z.gunzips[0], name).toMatchObject(cap)
    }
    // The exact bundled and catalogue downloads need no gunzip at all.
    z.gunzips.length = 0
    expect(await p.installFile(src('b.gz', BUNDLED_GZ))).toMatchObject({ error: 'bundled' })
    expect(await p.installFile(src('c.gz', CAT_GZ))).toMatchObject({ ok: true })
    expect(z.gunzips).toEqual([])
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

  it('refuses before any confirmation: not a traineddata, no LSTM model, not a gzip', async () => {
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
    expect(
      await p.installFile(src('g.gz', new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2])))
    ).toEqual({ ok: false, error: 'invalid-file' })
    expect(files(userDir)).toEqual([])
    expect(validate).not.toHaveBeenCalled()
  })

  it('a gzip that inflates past 100 MB is "too-large": zlib itself is told to stop at the cap', async () => {
    const { p, src, userDir } = setup()
    const bomb = gzipSync(new Uint8Array(INSTALL_MAX_BYTES + 1024))
    expect(bomb.length).toBeLessThan(200_000)
    expect(await p.installFile(src('bomb.gz', bomb))).toEqual({ ok: false, error: 'too-large' })
    expect(z.gunzips).toHaveLength(1)
    // Large chunks: each one is a trip through a thread pool other work may be queued on.
    expect(z.gunzips[0]).toEqual({ maxOutputLength: INSTALL_MAX_BYTES - 1, chunkSize: 1 << 20 })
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

  it('startup: a sidecar’s label is sanitised again, whatever the file says', async () => {
    const first = setup()
    const code = await installed(first, 'l.traineddata', fakeTraineddata(LSTM_FILE, 1200, 12))
    const sidecar = join(first.userDir, `${code}.json`)
    const v = JSON.parse(readFileSync(sidecar, 'utf8')) as object
    writeFileSync(sidecar, JSON.stringify({ ...v, label: '\u202Eevil\u2066x' }))
    const again = setup({ root: first.root })
    await again.p.init()
    expect(again.p.list().find((l) => l.code === code)).toMatchObject({
      name: 'evilx',
      nativeName: 'evilx'
    })
  })

  it('startup: a pair PDFx did not write is not used if the file has a lang.config or no model', async () => {
    const s = setup()
    mkdirSync(s.userDir, { recursive: true })
    const put = (code: string, raw: Uint8Array): void => {
      writeFileSync(join(s.userDir, `${code}.traineddata`), raw)
      writeFileSync(
        join(s.userDir, `${code}.json`),
        JSON.stringify({ label: code, bytes: raw.length, sha256: sha(raw), installedAt: '' })
      )
    }
    put('qaa_aaaa', fakeTraineddata([0, ...LSTM_FILE]))
    put('qaa_bbbb', fakeTraineddata([1, 2, 3]))
    put('qaa_cccc', new Uint8Array(500).fill(7))
    put('qaa_good', fakeTraineddata(LSTM_FILE))
    await s.p.init()
    expect(Object.keys(s.p.userRecords())).toEqual(['qaa_good'])
    expect(Object.keys(s.p.paths())).toEqual(['qaa_good'])
    // Ignored, never deleted.
    expect(files(s.userDir)).toHaveLength(8)
  })

  it('a code another file already has is never reused: the next one from the hash', async () => {
    const x = fakeTraineddata(LSTM_FILE, 1000, 21)
    const first = setup()
    const code = await installed(first, 'x.traineddata', x)
    expect(await first.p.removeUser(code)).toBe(true)
    // Another file now lives under the code x's hash gives.
    const other = fakeTraineddata(LSTM_FILE, 1000, 22)
    const path = join(first.userDir, `${code}.traineddata`)
    writeFileSync(path, other)
    writeFileSync(
      join(first.userDir, `${code}.json`),
      JSON.stringify({ label: 'other', bytes: other.length, sha256: sha(other), installedAt: '' })
    )
    const again = setup({ root: first.root })
    const second = await installed(again, 'x.traineddata', x)
    expect(second).toMatch(USER_LANG_RE)
    expect(second).not.toBe(code)
    expect(again.p.userRecords()).toEqual({
      [code]: { bytes: other.length, sha256: sha(other) },
      [second]: { bytes: x.length, sha256: sha(x) }
    })
    expect(readFileSync(path).equals(Buffer.from(other))).toBe(true)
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

  it('never offers more files than one message to the utility process can name', async () => {
    // One language too many and the coordinator drops the whole `init`: no OCR at all.
    expect(
      Object.keys(ENGINE_DATA).length + LANG_CATALOGUE.length + MAX_USER_LANGS
    ).toBeLessThanOrEqual(MAX_TESSDATA_LANGS)

    const s = setup()
    const file = (seed: number): Uint8Array => fakeTraineddata(LSTM_FILE, 200, 100 + seed)
    const codes: string[] = []
    for (let i = 0; i < MAX_USER_LANGS - 1; i++)
      codes.push(await installed(s, `m${i}.traineddata`, file(i)))
    // Two questions open for the last place: the second answer is refused, its copy deleted.
    const asked = [MAX_USER_LANGS, MAX_USER_LANGS + 1].map((i) =>
      s.p.installFile(s.src(`m${i}.traineddata`, file(i)))
    )
    const [a, b] = (await Promise.all(asked)).map((r) => {
      if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
      return r.token
    })
    const last = await s.p.installUntrusted(a)
    if (!last.ok) throw new Error(`not installed: ${last.error}`)
    s.validate.mockClear()
    expect(await s.p.installUntrusted(b)).toEqual({ ok: false, error: 'too-many' })
    expect(s.validate).not.toHaveBeenCalled()
    expect(files(s.userDir).filter((f) => f.endsWith('.part'))).toEqual([])
    expect(Object.keys(s.p.userRecords())).toHaveLength(MAX_USER_LANGS)

    // Full: refused before anything is staged. One already installed is still recognised.
    expect(await s.p.installFile(s.src('x.traineddata', file(999)))).toEqual({
      ok: false,
      error: 'too-many'
    })
    expect(files(s.userDir)).toHaveLength(2 * MAX_USER_LANGS)
    expect(await s.p.installFile(join(s.root, 'm0.traineddata'))).toEqual({
      ok: true,
      code: codes[0]
    })

    // A folder holding more than that (copied from elsewhere): the first ones by code are used.
    const extra = file(999)
    writeFileSync(join(s.userDir, 'qtz_zzzz.traineddata'), extra)
    writeFileSync(
      join(s.userDir, 'qtz_zzzz.json'),
      JSON.stringify({ label: 'x', bytes: extra.length, sha256: sha(extra) })
    )
    const again = setup({ root: s.root })
    await again.p.init()
    expect(Object.keys(again.p.userRecords()).sort()).toEqual([...codes, last.code].sort())

    // Removing one makes room again.
    await s.p.removeUser(codes[0])
    expect(await installed(s, 'y.traineddata', file(1000))).toMatch(USER_LANG_RE)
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
