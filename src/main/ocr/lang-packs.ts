// Language packs in main (DESIGN.md §3.2.5, §3.2.6; PR9). Electron-free: lang-host.ts injects
// `net.fetch` (Chromium networking: system proxy, PAC/WPAD, NTLM/Kerberos) and the directories, so
// every rule here runs in vitest with a fake fetch (lang-packs.node.test.ts).
//
// - Only catalogue languages (lang-manifest.json, compiled in). The renderer names a code; the
//   URL, the size and both SHA-256s come from the catalogue, never from the renderer or a server.
// - Download: `<code>.traineddata.gz.part` in userData/ocr/tessdata/4.0.0_best_int/, streamed and
//   hashed as it arrives, byte count and SHA-256 checked, fsync'd, then renamed into place (atomic
//   on one volume). Anything else deletes the .part. Connect timeout 15 s (headers), idle 30 s
//   (between chunks). A 407 (or a proxy sign-in the app's `login` handler had to refuse) is told
//   apart from being offline. Stale .part files are deleted at startup. One download per language.
// - Install from file…: a `.traineddata` or `.gz` under 100 MB. One of the bundled languages is
//   answered `bundled` (nothing to install). A file whose bytes or, for a .gz, gunzipped bytes match
//   a catalogue entry (both hashes compiled in) is installed as that language, in the form that
//   matched: the hash rule, unchanged.
// - Any other file (D6 follow-up, now that the engine is the patched upstream 5.5.5 build): the
//   user's own language file. Main gunzips it (once, off the main thread, bounded: under 100 MB raw
//   too), refuses one with no Tesseract table of contents or no LSTM model, cuts out an embedded
//   lang.config (it could set any engine parameter; tessdata-header.ts), stages the remaining raw
//   bytes as a `.part` in userData/ocr/tessdata-user/ (never next to the catalogue files) and
//   answers `needs-confirmation` with an opaque token; nothing reaches the engine yet.
//   Only when the renderer confirms (the user read "PDFx can't verify this file") does a throwaway
//   "pdfx-ocr-validate" utility process try it (lang-validate.ts: Init + one Recognize + the hOCR
//   parser, no stderr); a pass renames it to `<code>.traineddata` with a `<code>.json` sidecar (size,
//   SHA-256, sanitised label). The code is a USER_LANG_RE code minted from the SHA-256 (the same
//   file gets the same code). A declined, expired (5 min) or failed one is deleted; a trial that
//   could not judge the file (no engine, out of memory, a timeout) is `untested`, not
//   `invalid-file`. At startup a file is used only if it matches its sidecar AND still passes the
//   table-of-contents check, so nothing dropped into that folder gets a lang.config past it.
// - Admin-provisioned resources/ocr/tessdata/<code>.traineddata[.gz]: the catalogue hash rule only,
//   checked at startup; a file that does not match is ignored (admins cannot provision user files).
// - The utility process gets only `paths()` and `userRecords()` from here (main → init /
//   `languages`), and checks every file against the compiled hashes (catalogue) or the recorded
//   ones (user files) again before any thread sees it.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
  type FileHandle
} from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import {
  INSTALL_MAX_BYTES,
  MAX_USER_LANGS,
  UNTRUSTED_CONFIRM_MS,
  userLangLabel,
  type LangDownloadError,
  type LangDownloadResult,
  type LangInstallResult,
  type LangPackInfo,
  type LangProgress,
  type LangScript
} from '../../shared/ocr/lang-packs'
import { isUserLang, type UserLangRecord } from '../../shared/ocr/protocol'
import { checkUntrustedTraineddata, stripLangConfig } from '../../shared/ocr/tessdata-header'
import {
  ENGINE_DATA,
  LANG_CATALOGUE,
  LANG_MIRRORS,
  type CatalogueLang,
  type ManifestData
} from './process/engine-manifest'

/** The trial of a staged user file (lang-validate.ts in the app; a fake in tests). */
export type ValidateLang = (req: {
  code: string
  path: string
  bytes: number
  sha256: string
}) => Promise<{ ok: true } | { ok: false; reason: string }>

/** What a `<code>.json` sidecar of a user file holds. */
interface UserSidecar {
  label: string
  bytes: number
  sha256: string
  installedAt: string
}

interface UserInstalled extends UserLangRecord {
  path: string
  label: string
}

interface Staged {
  code: string
  part: string
  bytes: number
  sha256: string
  label: string
  timer: ReturnType<typeof setTimeout>
}

const SIDECAR_MAX_BYTES = 4096

/**
 * Trial outcomes that are not a verdict on the file: the engine (or its process) could not start,
 * or the trial ran out of memory or time (the computer's doing, or a damaged file's: the renderer's
 * copy says both). Everything else is the file's own.
 */
const UNTESTED_REASONS: ReadonlySet<string> = new Set([
  'engine',
  'engine-unavailable',
  'bad-request',
  'oom',
  'timeout'
])

/** What `net.fetch` / global `fetch` resolve with, as far as a download needs it. */
export interface FetchResponseLike {
  readonly status: number
  readonly ok: boolean
  readonly body: ReadableStream<Uint8Array> | null
}

export type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<FetchResponseLike>

export interface LangPacksOptions {
  /** userData/ocr/tessdata/4.0.0_best_int (created on demand). */
  dir: string
  /** resources/ocr/tessdata when packaged (admin-provisioned files); null in dev. */
  adminDir: string | null
  fetch: FetchLike
  catalogue?: readonly CatalogueLang[]
  mirrors?: readonly string[]
  connectTimeoutMs?: number
  idleTimeoutMs?: number
  /** Minimum ms between two progress events per download. */
  progressMs?: number
  /**
   * userData/ocr/tessdata-user: the user's own (unverified) language files. Absent: Install from
   * file… refuses every file the catalogue does not know (`unknown-file`), as in 1.1.4.
   */
  userDir?: string
  /** The trial a staged user file must pass before it is installed (required with userDir). */
  validate?: ValidateLang
  /** The bundled languages' hashes (default ENGINE_DATA): Install from file… answers `bundled`. */
  bundled?: Readonly<Record<string, ManifestData>>
  /** How long a staged file waits for the user's answer (default UNTRUSTED_CONFIRM_MS). */
  confirmMs?: number
  /**
   * Called when the set of installed languages changes (main tells the utility process): every
   * non-bundled language's path, and the records of the user's own files among them.
   */
  onInstalled?: (paths: Record<string, string>, userData: Record<string, UserLangRecord>) => void
  /** Called on progress and when a download starts or ends (main tells the renderer). */
  onProgress?: (p: LangProgress) => void
  log?: (line: string) => void
  now?: () => number
}

export const CONNECT_TIMEOUT_MS = 15_000
export const IDLE_TIMEOUT_MS = 30_000

interface Installed {
  path: string
  source: 'download' | 'file' | 'admin'
}

interface Active {
  ctrl: AbortController
  received: number
  /** What callers get (an install that superseded the download reports as installed). */
  promise: Promise<LangDownloadResult>
  /** The transfer itself; settles once its file handle is closed and its .part is gone. */
  inner: Promise<LangDownloadResult>
  timedOut: boolean
  /** Stopped for good (cancel, or an Install from file… of the same language took over). */
  stopped: boolean
  /** Install from file… of the same language took over: its outcome is the download's. */
  superseded: Promise<LangInstallResult> | null
  proxyAuth: boolean
  url: string
}

/** A writer's own temporary file (never shared: `wx` refuses one that exists). */
const partFor = (final: string): string => `${final}.${randomUUID()}.part`

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

/** The host a URL names ("cdn.jsdelivr.net"), for the consent wording. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

class DownloadFailure extends Error {
  constructor(readonly kind: LangDownloadError) {
    super(kind)
  }
}

/** Errors that mean "no connection" (Chromium net:: codes and Node's undici/system codes). */
function isOffline(e: unknown): boolean {
  const s = `${(e as { message?: unknown })?.message ?? ''} ${String((e as { cause?: { code?: unknown } })?.cause?.code ?? '')}`
  return /INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|CONNECTION_(REFUSED|RESET|CLOSED|FAILED|TIMED_OUT)|NETWORK_CHANGED|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|fetch failed/i.test(
    s
  )
}

const isProxyAuthError = (e: unknown): boolean =>
  /PROXY_AUTH|ERR_TUNNEL_CONNECTION_FAILED/i.test(String((e as { message?: unknown })?.message))

export class LangPacks {
  private readonly catalogue: ReadonlyMap<string, CatalogueLang>
  private readonly mirrors: readonly string[]
  private readonly installed = new Map<string, Installed>()
  private readonly active = new Map<string, Active>()
  /** Install from file… writes in progress, per language (one writer per language at a time). */
  private readonly installing = new Map<string, Promise<LangInstallResult>>()
  /** The user's own language files, verified against their sidecars (code → file). */
  private readonly users = new Map<string, UserInstalled>()
  /** Staged unverified files waiting for the user's answer (token → staging). */
  private readonly staged = new Map<string, Staged>()
  /** One untrusted install at a time (staging, confirming or removing). */
  private userQueue: Promise<unknown> = Promise.resolve()
  private ready: Promise<void> | null = null

  constructor(private readonly o: LangPacksOptions) {
    this.catalogue = new Map((o.catalogue ?? LANG_CATALOGUE).map((l) => [l.code, l]))
    this.mirrors = o.mirrors ?? LANG_MIRRORS
  }

  /**
   * Startup: delete stale `.part` files, then find the installed and admin-provisioned languages
   * whose bytes match the catalogue. Idempotent; everything else waits for it.
   */
  init(): Promise<void> {
    this.ready ??= this.scan()
    return this.ready
  }

  private async scan(): Promise<void> {
    await mkdir(this.o.dir, { recursive: true }).catch(() => {})
    let names: string[] = []
    try {
      names = await readdir(this.o.dir)
    } catch {
      names = []
    }
    for (const n of names)
      if (n.endsWith('.part')) await rm(join(this.o.dir, n), { force: true }).catch(() => {})
    const found = new Map<string, Installed>()
    const look = async (dir: string, source: Installed['source']): Promise<void> => {
      for (const code of this.catalogue.keys()) {
        if (found.has(code)) continue
        for (const name of [`${code}.traineddata.gz`, `${code}.traineddata`]) {
          const path = join(dir, name)
          const r = await this.matchFile(path).catch(() => null)
          if (r && r.code === code && r.form === (name.endsWith('.gz') ? 'gz' : 'raw')) {
            found.set(code, { path, source })
            break
          }
        }
      }
    }
    await look(this.o.dir, 'download')
    if (this.o.adminDir) await look(this.o.adminDir, 'admin')
    for (const [code, i] of found) if (!this.installed.has(code)) this.installed.set(code, i)
    const users = await this.scanUsers()
    if (found.size > 0 || users > 0) this.notifyInstalled()
  }

  /**
   * The user's own files: stale `.part`s go; each `<code>.json` sidecar whose `<code>.traineddata`
   * still has exactly the recorded size and SHA-256, and still passes the table-of-contents check
   * (no lang.config, an LSTM model), is installed. Anything else is ignored (never deleted: the
   * user may have put it there), and so is everything past the first MAX_USER_LANGS, by code.
   */
  private async scanUsers(): Promise<number> {
    const dir = this.o.userDir
    if (!dir) return 0
    let names: string[] = []
    try {
      names = await readdir(dir)
    } catch {
      return 0
    }
    for (const n of names)
      if (n.endsWith('.part')) await rm(join(dir, n), { force: true }).catch(() => {})
    let n = 0
    for (const name of names.sort()) {
      if (this.users.size >= MAX_USER_LANGS) break
      const m = /^(q[a-t][a-z]_[a-z]{4})\.json$/.exec(name)
      if (!m || this.users.has(m[1])) continue
      const code = m[1]
      const rec = await this.readSidecar(join(dir, name)).catch(() => null)
      if (!rec) continue
      const path = join(dir, `${code}.traineddata`)
      try {
        const s = await stat(path)
        if (!s.isFile() || s.size !== rec.bytes) continue
        const bytes = new Uint8Array(await readFile(path))
        if (sha256(bytes) !== rec.sha256) continue
        // The sidecar only says the file is the one it names: a pair PDFx did not write could still
        // carry a lang.config, so the rule for new files holds here too.
        if (checkUntrustedTraineddata(bytes) !== null) continue
      } catch {
        continue
      }
      this.users.set(code, { path, bytes: rec.bytes, sha256: rec.sha256, label: rec.label })
      n++
    }
    return n
  }

  private async readSidecar(path: string): Promise<UserSidecar | null> {
    const s = await stat(path)
    if (!s.isFile() || s.size > SIDECAR_MAX_BYTES) return null
    const v = JSON.parse(await readFile(path, 'utf8')) as Partial<UserSidecar>
    if (
      typeof v.label !== 'string' ||
      typeof v.bytes !== 'number' ||
      !Number.isInteger(v.bytes) ||
      v.bytes <= 0 ||
      v.bytes >= INSTALL_MAX_BYTES ||
      typeof v.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(v.sha256)
    )
      return null
    // The label is shown in the UI: sanitised again, whatever the file says.
    return {
      label: userLangLabel(v.label),
      bytes: v.bytes,
      sha256: v.sha256,
      installedAt: String(v.installedAt ?? '')
    }
  }

  private notifyInstalled(): void {
    this.o.onInstalled?.(this.paths(), this.userRecords())
  }

  /** The verified installed languages, for the utility process (code → absolute path). */
  paths(): Record<string, string> {
    return Object.fromEntries([
      ...[...this.installed].map(([c, i]) => [c, i.path]),
      ...[...this.users].map(([c, u]) => [c, u.path])
    ])
  }

  /** The user's own files among `paths()`: what the utility process checks them against. */
  userRecords(): Record<string, UserLangRecord> {
    return Object.fromEntries(
      [...this.users].map(([c, u]) => [c, { bytes: u.bytes, sha256: u.sha256 }])
    )
  }

  /** The catalogue as the picker shows it, then the user's own files. */
  list(): LangPackInfo[] {
    const users: LangPackInfo[] = [...this.users].map(([code, u]) => ({
      code,
      name: u.label,
      nativeName: u.label,
      origin: 'user',
      bytes: u.bytes,
      host: '',
      url: '',
      state: 'installed'
    }))
    return [...this.catalogueList(), ...users]
  }

  private catalogueList(): LangPackInfo[] {
    return [...this.catalogue.values()].map((l) => {
      const a = this.active.get(l.code)
      const info: LangPackInfo = {
        code: l.code,
        name: l.name,
        nativeName: l.nativeName,
        script: l.script as LangScript,
        bytes: l.bytes,
        host: hostOf(this.urlsFor(l)[0] ?? ''),
        url: this.urlsFor(l)[0] ?? '',
        state: this.installed.has(l.code) ? 'installed' : a ? 'downloading' : 'available'
      }
      if (a && !this.installed.has(l.code)) info.received = a.received
      return info
    })
  }

  private urlsFor(l: CatalogueLang): string[] {
    return [...l.urls, ...this.mirrors.map((m) => m.replaceAll('{code}', l.code))]
  }

  // -------------------------------------------------------------------------------------------
  // Download.

  /**
   * Download one catalogue language (the renderer asked the user first; nothing here ever runs
   * on its own). Resolves, never rejects. A second call while one runs joins it; a call while an
   * Install from file… of the same language is writing waits for it (and is then usually done).
   */
  download(code: string): Promise<LangDownloadResult> {
    const entry = this.catalogue.get(code)
    if (!entry) return Promise.resolve({ ok: false, error: 'unknown-language' })
    if (this.installed.has(code)) return Promise.resolve({ ok: true, code })
    const running = this.active.get(code)
    if (running) return running.promise
    const installing = this.installing.get(code)
    if (installing) return installing.then(() => this.download(code))
    const a: Active = {
      ctrl: new AbortController(),
      received: 0,
      promise: Promise.resolve({ ok: false, error: 'cancelled' }),
      inner: Promise.resolve({ ok: false, error: 'cancelled' }),
      timedOut: false,
      stopped: false,
      superseded: null,
      proxyAuth: false,
      url: ''
    }
    this.active.set(code, a)
    a.inner = this.run(entry, a)
    a.promise = a.inner
      .then(async (r): Promise<LangDownloadResult> => {
        // Install from file… of this language stopped the transfer and installed it instead.
        if (!r.ok && a.superseded) {
          const ir = await a.superseded
          if (ir.ok) return { ok: true, code }
        }
        return r
      })
      .finally(() => {
        if (this.active.get(code) === a) this.active.delete(code)
        this.o.onProgress?.({ code, received: a.received, total: entry.bytes, done: true })
      })
    this.o.onProgress?.({ code, received: 0, total: entry.bytes })
    return a.promise
  }

  /** Stop a download (its .part is deleted). */
  cancel(code: string): void {
    const a = this.active.get(code)
    if (!a) return
    a.stopped = true
    a.ctrl.abort()
  }

  /**
   * The app's `login` handler saw a proxy ask for credentials for `url`: if it is one of our
   * downloads, remember it (the request then fails as a sign-in PDFx can't give, not as offline).
   * Returns whether the URL is ours.
   */
  proxyAuthRequested(url: string): boolean {
    for (const a of this.active.values())
      if (a.url && (a.url === url || hostOf(a.url) === hostOf(url))) {
        a.proxyAuth = true
        return true
      }
    return false
  }

  /** Is any download running for this URL's host? (lang-host's `login` handler asks.) */
  isDownloadHost(url: string): boolean {
    const h = hostOf(url)
    return !!h && [...this.active.values()].some((a) => hostOf(a.url) === h)
  }

  private async run(entry: CatalogueLang, a: Active): Promise<LangDownloadResult> {
    await this.init()
    const urls = this.urlsFor(entry)
    let last: LangDownloadError = 'offline'
    for (const url of urls) {
      if (a.stopped || (a.ctrl.signal.aborted && !a.timedOut))
        return { ok: false, error: 'cancelled' }
      const r = await this.fetchOne(entry, a, url)
      if (r.ok) return r
      last = r.error
      // A wrong file from one host may be a bad mirror; anything the user did, or that the next
      // host can't fix (the proxy, the disk), ends the download.
      if (r.error === 'cancelled' || r.error === 'proxy-auth' || r.error === 'disk') return r
      if (a.stopped) return { ok: false, error: 'cancelled' }
      a.ctrl = new AbortController()
      a.timedOut = false
    }
    return { ok: false, error: last }
  }

  private async fetchOne(
    entry: CatalogueLang,
    a: Active,
    url: string
  ): Promise<LangDownloadResult> {
    const connectMs = this.o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    const idleMs = this.o.idleTimeoutMs ?? IDLE_TIMEOUT_MS
    const final = join(this.o.dir, `${entry.code}.traineddata.gz`)
    const part = partFor(final)
    const signal = a.ctrl.signal
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = (ms: number): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        a.timedOut = true
        a.ctrl.abort()
      }, ms)
    }
    a.url = url
    a.received = 0
    a.proxyAuth = false
    let fh: FileHandle | null = null
    let renamed = false
    const now = this.o.now ?? Date.now
    let lastProgress = -Infinity
    try {
      arm(connectMs)
      let res: FetchResponseLike
      try {
        res = await this.o.fetch(url, { signal })
      } catch (e) {
        throw this.classify(e, a)
      }
      if (res.status === 407 || a.proxyAuth) throw new DownloadFailure('proxy-auth')
      if (!res.ok || !res.body) throw new DownloadFailure('http')
      arm(idleMs)
      try {
        await mkdir(this.o.dir, { recursive: true })
        fh = await open(part, 'wx', 0o600)
      } catch {
        throw new DownloadFailure('disk')
      }
      const hash = createHash('sha256')
      const reader = res.body.getReader()
      // A timeout or cancel must end a read that is waiting on a stalled body, whether or not the
      // body itself watches the signal: cancelling the reader settles the pending read.
      const onAbort = (): void => void reader.cancel().catch(() => {})
      signal.addEventListener('abort', onAbort, { once: true })
      let drained = false
      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>
          try {
            chunk = await reader.read()
          } catch (e) {
            throw this.classify(e, a)
          }
          if (chunk.done) {
            drained = true
            break
          }
          if (signal.aborted) throw this.classify(new Error('aborted'), a)
          const bytes = chunk.value
          arm(idleMs)
          a.received += bytes.byteLength
          // More than the catalogue says: never write past it.
          if (a.received > entry.bytes) throw new DownloadFailure('verify')
          hash.update(bytes)
          try {
            await fh.write(bytes)
          } catch {
            throw new DownloadFailure('disk')
          }
          const t = now()
          if (t - lastProgress >= (this.o.progressMs ?? 100)) {
            lastProgress = t
            this.o.onProgress?.({ code: entry.code, received: a.received, total: entry.bytes })
          }
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
        // Leaving early (timeout, cancel, too many bytes, a write error): stop the transfer too.
        if (!drained) await reader.cancel().catch(() => {})
        reader.releaseLock?.()
      }
      clearTimeout(timer)
      if (signal.aborted) throw this.classify(new Error('aborted'), a)
      // Truncated, or not the catalogue's file: deleted, nothing installed.
      if (a.received !== entry.bytes || hash.digest('hex') !== entry.sha256Gz)
        throw new DownloadFailure('verify')
      try {
        await fh.sync()
        await fh.close()
        fh = null
        await rename(part, final)
        renamed = true
      } catch {
        throw new DownloadFailure('disk')
      }
      await this.syncDir()
      await rm(join(this.o.dir, `${entry.code}.traineddata`), { force: true }).catch(() => {})
      this.installed.set(entry.code, { path: final, source: 'download' })
      this.notifyInstalled()
      return { ok: true, code: entry.code }
    } catch (e) {
      const kind = e instanceof DownloadFailure ? e.kind : this.classify(e, a).kind
      if (kind !== 'cancelled') this.o.log?.(`ocr: download of ${entry.code} failed (${kind})`)
      return { ok: false, error: kind }
    } finally {
      clearTimeout(timer)
      await fh?.close().catch(() => {})
      if (!renamed) await rm(part, { force: true }).catch(() => {})
    }
  }

  private classify(e: unknown, a: Active): DownloadFailure {
    if (e instanceof DownloadFailure) return e
    if (a.proxyAuth || isProxyAuthError(e)) return new DownloadFailure('proxy-auth')
    if (a.ctrl.signal.aborted) return new DownloadFailure(a.timedOut ? 'timeout' : 'cancelled')
    if (isOffline(e)) return new DownloadFailure('offline')
    return new DownloadFailure('offline')
  }

  /** fsync the directory after the rename where the OS allows it (not on Windows). */
  private async syncDir(): Promise<void> {
    if (process.platform === 'win32') return
    let d: FileHandle | null = null
    try {
      d = await open(this.o.dir, 'r')
      await d.sync()
    } catch {
      // Best effort: some filesystems refuse a directory fsync.
    } finally {
      await d?.close().catch(() => {})
    }
  }

  // -------------------------------------------------------------------------------------------
  // Install from file… and the hash rule.

  /**
   * Which catalogue language a file is, by its bytes or (for gzip) its gunzipped bytes, or null.
   * Bounded: files of INSTALL_MAX_BYTES or more are not read, and gunzipping stops past the
   * largest raw size PDFx knows.
   */
  async matchFile(
    path: string
  ): Promise<{ code: string; form: 'gz' | 'raw'; bytes: Uint8Array } | null> {
    const s = await stat(path)
    if (!s.isFile() || s.size >= INSTALL_MAX_BYTES) return null
    const bytes = new Uint8Array(await readFile(path))
    const direct = this.matchBytes(bytes)
    if (direct || !isGzipBytes(bytes)) return direct
    // A re-compressed copy of a catalogue file: its gunzipped bytes may still match.
    const unzipped = await gunzipBounded(bytes, this.maxKnownRaw())
    return 'raw' in unzipped ? this.matchBytes(unzipped.raw) : null
  }

  /** The largest raw file PDFx has a hash for (at least 1: zlib takes no smaller cap). */
  private maxKnownRaw(): number {
    const known = [...this.catalogue.values(), ...Object.values(this.o.bundled ?? ENGINE_DATA)]
    return Math.max(1, ...known.map((l) => l.rawBytes))
  }

  /** The catalogue entry these exact bytes are (as they are: nothing is gunzipped here). */
  private matchBytes(
    bytes: Uint8Array
  ): { code: string; form: 'gz' | 'raw'; bytes: Uint8Array } | null {
    const h = sha256(bytes)
    for (const l of this.catalogue.values()) {
      if (bytes.byteLength === l.bytes && h === l.sha256Gz)
        return { code: l.code, form: 'gz', bytes }
      if (bytes.byteLength === l.rawBytes && h === l.sha256Raw)
        return { code: l.code, form: 'raw', bytes }
    }
    return null
  }

  /** Install from file… (main chose the path in its own open dialog; never a renderer path). */
  async installFile(path: string): Promise<LangInstallResult> {
    await this.init()
    const lower = basename(path).toLowerCase()
    if (!(lower.endsWith('.traineddata') || extname(lower) === '.gz'))
      return { ok: false, error: 'wrong-type' }
    let size: number
    try {
      const s = await stat(path)
      if (!s.isFile()) return { ok: false, error: 'unreadable' }
      size = s.size
    } catch {
      return { ok: false, error: 'unreadable' }
    }
    if (size >= INSTALL_MAX_BYTES) return { ok: false, error: 'too-large' }
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await readFile(path))
    } catch {
      return { ok: false, error: 'unreadable' }
    }
    let raw = bytes
    let bundled = this.matchBundled(bytes)
    let m = bundled ? null : this.matchBytes(bytes)
    if (!bundled && !m && isGzipBytes(bytes)) {
      // Gunzipped once for every check below, off the main thread. Bounded: a "zip bomb" stops at
      // the cap instead of filling memory (the largest size PDFx knows, when nothing else would
      // be taken anyway).
      const cap = this.takesUserFiles() ? INSTALL_MAX_BYTES - 1 : this.maxKnownRaw()
      const unzipped = await gunzipBounded(bytes, cap)
      if ('error' in unzipped)
        return { ok: false, error: this.takesUserFiles() ? unzipped.error : 'unknown-file' }
      raw = unzipped.raw
      // A re-compressed copy of a bundled or catalogue file.
      bundled = this.matchBundled(raw)
      m = bundled ? null : this.matchBytes(raw)
    }
    if (bundled) return { ok: false, error: 'bundled', code: bundled }
    if (!m) return this.stageUntrusted(path, raw)
    return this.installMatch(m)
  }

  private async installMatch(m: {
    code: string
    form: 'gz' | 'raw'
    bytes: Uint8Array
  }): Promise<LangInstallResult> {
    // One writer per language: wait for another install of it, then take over from a download of
    // it (stopped, its file closed and deleted before this one writes).
    for (let prev = this.installing.get(m.code); prev; prev = this.installing.get(m.code))
      await prev
    const a = this.active.get(m.code)
    const run = (async (): Promise<LangInstallResult> => {
      if (a) {
        a.stopped = true
        a.ctrl.abort()
        await a.inner
      }
      return this.writeInstall(m)
    })()
    // The stopped download reports this install's outcome (installed → ok).
    if (a) a.superseded = run
    this.installing.set(m.code, run)
    try {
      return await run
    } finally {
      if (this.installing.get(m.code) === run) this.installing.delete(m.code)
    }
  }

  private async writeInstall(m: {
    code: string
    form: 'gz' | 'raw'
    bytes: Uint8Array
  }): Promise<LangInstallResult> {
    const name = m.form === 'gz' ? `${m.code}.traineddata.gz` : `${m.code}.traineddata`
    const other = m.form === 'gz' ? `${m.code}.traineddata` : `${m.code}.traineddata.gz`
    const final = join(this.o.dir, name)
    const part = partFor(final)
    let fh: FileHandle | null = null
    try {
      await mkdir(this.o.dir, { recursive: true })
      fh = await open(part, 'wx', 0o600)
      await fh.writeFile(m.bytes)
      await fh.sync()
      await fh.close()
      fh = null
      await rename(part, final)
    } catch {
      await fh?.close().catch(() => {})
      await rm(part, { force: true }).catch(() => {})
      return { ok: false, error: 'disk' }
    }
    await this.syncDir()
    // One file per language: the form that matched replaces the other.
    await rm(join(this.o.dir, other), { force: true }).catch(() => {})
    this.installed.set(m.code, { path: final, source: 'file' })
    this.notifyInstalled()
    this.o.onProgress?.({ code: m.code, received: 0, total: 0, done: true })
    return { ok: true, code: m.code }
  }

  /** Are these exact bytes one of the bundled languages' files (gz or raw)? Its code, or null. */
  private matchBundled(bytes: Uint8Array): string | null {
    const h = sha256(bytes)
    for (const [code, d] of Object.entries(this.o.bundled ?? ENGINE_DATA))
      if (
        (bytes.byteLength === d.bytes && h === d.sha256) ||
        (bytes.byteLength === d.rawBytes && h === d.rawSha256)
      )
        return code
    return null
  }

  // -------------------------------------------------------------------------------------------
  // The user's own language files (D6 follow-up).

  /** Serialise every user-file operation (codes, staging and the sidecars stay consistent). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.userQueue.then(fn)
    this.userQueue = run.catch(() => {})
    return run
  }

  /** Whether files the catalogue does not know are offered at all (else: `unknown-file`). */
  private takesUserFiles(): boolean {
    return !!this.o.userDir && !!this.o.validate
  }

  /**
   * A file PDFx does not know (already gunzipped): check its table of contents, cut out its
   * lang.config, stage the rest and ask the renderer to confirm. Nothing reaches the engine before
   * that.
   */
  private stageUntrusted(path: string, bytes: Uint8Array): Promise<LangInstallResult> {
    const dir = this.o.userDir
    if (!dir || !this.o.validate) return Promise.resolve({ ok: false, error: 'unknown-file' })
    return this.serial(async (): Promise<LangInstallResult> => {
      // Its own engine settings never reach the engine: cut out before anything is staged, so the
      // hash, the code, the trial and the installed file are all of the stripped bytes.
      const s = stripLangConfig(bytes)
      if ('problem' in s || checkUntrustedTraineddata(s.bytes) !== null)
        return { ok: false, error: 'invalid-file' }
      const raw = s.bytes
      const sha = sha256(raw)
      const code = this.codeFor(sha)
      // The same file again: already installed under its code.
      if (this.users.get(code)?.sha256 === sha) return { ok: true, code }
      if (this.users.size >= MAX_USER_LANGS) return { ok: false, error: 'too-many' }
      const label = userLangLabel(basename(path))
      const part = join(dir, `${code}.traineddata.${randomUUID()}.part`)
      let fh: FileHandle | null = null
      try {
        await mkdir(dir, { recursive: true })
        fh = await open(part, 'wx', 0o600)
        await fh.writeFile(raw)
        await fh.sync()
        await fh.close()
        fh = null
      } catch {
        await fh?.close().catch(() => {})
        await rm(part, { force: true }).catch(() => {})
        return { ok: false, error: 'disk' }
      }
      const token = randomBytes(16).toString('hex')
      const timer = setTimeout(
        () => void this.discardUntrusted(token),
        this.o.confirmMs ?? UNTRUSTED_CONFIRM_MS
      )
      ;(timer as { unref?: () => void }).unref?.()
      this.staged.set(token, { code, part, bytes: raw.byteLength, sha256: sha, label, timer })
      return {
        ok: false,
        error: 'needs-confirmation',
        token,
        fileName: label,
        bytes: raw.byteLength,
        settingsIgnored: s.stripped
      }
    })
  }

  /**
   * A USER_LANG_RE code for a file: "q" + [a-t] + [a-z] + "_" + 4 × [a-z], read off its SHA-256, so
   * the same file always gets the same code; on the (rare) clash with another installed or staged
   * file, the next bytes of the hash, then a hash of the hash.
   */
  private codeFor(sha: string): string {
    const taken = new Map<string, string>()
    for (const [c, u] of this.users) taken.set(c, u.sha256)
    for (const s of this.staged.values()) taken.set(s.code, s.sha256)
    let digest = Buffer.from(sha, 'hex')
    for (;;) {
      for (let off = 0; off + 6 <= digest.length; off += 6) {
        const b = digest.subarray(off, off + 6)
        const letter = (x: number, n = 26): string => String.fromCharCode(97 + (x % n))
        const code = `q${letter(b[0], 20)}${letter(b[1])}_${[...b.subarray(2, 6)].map((x) => letter(x)).join('')}`
        const owner = taken.get(code)
        if (owner === undefined || owner === sha) return code
      }
      digest = createHash('sha256').update(digest).digest()
    }
  }

  /**
   * The user confirmed (the renderer showed "PDFx can't verify this file"): try the staged file in
   * the throwaway validation process, and install it only if it passes.
   */
  installUntrusted(token: string): Promise<LangInstallResult> {
    return this.serial(async (): Promise<LangInstallResult> => {
      const s = this.staged.get(token)
      if (!s || !this.o.userDir || !this.o.validate) return { ok: false, error: 'expired' }
      this.staged.delete(token)
      clearTimeout(s.timer)
      // Checked again: another staged file may have taken the last place since.
      if (this.users.size >= MAX_USER_LANGS && !this.users.has(s.code)) {
        await rm(s.part, { force: true }).catch(() => {})
        return { ok: false, error: 'too-many' }
      }
      const dir = this.o.userDir
      let verdict: Awaited<ReturnType<ValidateLang>>
      try {
        verdict = await this.o.validate({
          code: s.code,
          path: s.part,
          bytes: s.bytes,
          sha256: s.sha256
        })
      } catch {
        verdict = { ok: false, reason: 'crashed' }
      }
      if (!verdict.ok) {
        await rm(s.part, { force: true }).catch(() => {})
        this.o.log?.(`ocr: an unverified language file failed its trial (${verdict.reason})`)
        return {
          ok: false,
          error: UNTESTED_REASONS.has(verdict.reason) ? 'untested' : 'invalid-file'
        }
      }
      const final = join(dir, `${s.code}.traineddata`)
      const sidecar: UserSidecar = {
        label: s.label,
        bytes: s.bytes,
        sha256: s.sha256,
        installedAt: new Date((this.o.now ?? Date.now)()).toISOString()
      }
      try {
        await rename(s.part, final)
        await writeFile(join(dir, `${s.code}.json`), JSON.stringify(sidecar), { mode: 0o600 })
      } catch {
        await rm(s.part, { force: true }).catch(() => {})
        await rm(final, { force: true }).catch(() => {})
        return { ok: false, error: 'disk' }
      }
      this.users.set(s.code, { path: final, bytes: s.bytes, sha256: s.sha256, label: s.label })
      this.notifyInstalled()
      this.o.onProgress?.({ code: s.code, received: 0, total: 0, done: true })
      return { ok: true, code: s.code }
    })
  }

  /** The user declined (or the confirmation expired): the staged copy goes. */
  discardUntrusted(token: string): Promise<void> {
    const s = this.staged.get(token)
    if (!s) return Promise.resolve()
    this.staged.delete(token)
    clearTimeout(s.timer)
    return rm(s.part, { force: true }).catch(() => {})
  }

  /** Remove one of the user's own files (and tell the utility process: it is no longer offered). */
  removeUser(code: string): Promise<boolean> {
    if (!isUserLang(code) || !this.o.userDir) return Promise.resolve(false)
    const dir = this.o.userDir
    return this.serial(async () => {
      if (!this.users.has(code)) return false
      this.users.delete(code)
      await rm(join(dir, `${code}.json`), { force: true }).catch(() => {})
      await rm(join(dir, `${code}.traineddata`), { force: true }).catch(() => {})
      this.notifyInstalled()
      this.o.onProgress?.({ code, received: 0, total: 0, done: true })
      return true
    })
  }
}

const isGzipBytes = (b: Uint8Array): boolean => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b

const gunzipAsync = promisify(gunzip)

/**
 * Every output chunk is one trip through the libuv thread pool, queued behind whatever else uses it:
 * zlib's 16 KB default makes 6,400 of them for a 100 MB file, 1 MiB makes 100 (and is about four
 * times as fast on an idle pool).
 */
const GUNZIP_CHUNK = 1 << 20

/** Gunzip to at most `max` bytes, off the main thread; zlib stops once it would pass that. */
async function gunzipBounded(
  bytes: Uint8Array,
  max: number
): Promise<{ raw: Uint8Array } | { error: 'too-large' | 'invalid-file' }> {
  try {
    const b = await gunzipAsync(bytes, { maxOutputLength: max, chunkSize: GUNZIP_CHUNK })
    // A plain Uint8Array over the same memory: no second copy of a file this large.
    return { raw: new Uint8Array(b.buffer, b.byteOffset, b.byteLength) }
  } catch (e) {
    const code = (e as { code?: unknown }).code
    return { error: code === 'ERR_BUFFER_TOO_LARGE' ? 'too-large' : 'invalid-file' }
  }
}
