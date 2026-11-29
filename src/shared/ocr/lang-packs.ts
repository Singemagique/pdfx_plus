// Language packs (DESIGN.md §3.2.5, PR9): what main tells the renderer about the downloadable
// languages and how a download or an Install from file… ended. Main owns the catalogue
// (src/main/ocr/lang-manifest.json), the files and the network; the renderer only ever names a
// language code (or an opaque confirmation token), never a path or a URL. DOM-free and
// Electron-free.
//
// The user's own language files (D6 follow-up): Install from file… of a .traineddata that is not in
// the catalogue is offered only behind an explicit "PDFx can't verify this file" confirmation; main
// stages the file, the engine tries it in a throwaway process, and it is installed under a
// USER_LANG_RE code (protocol.ts), listed apart from the catalogue and labelled "not verified".

/** IPC channels (main ⇄ renderer, `ipcMain.handle` / `webContents.send`). */
export const LANG_CHANNELS = {
  list: 'pdfx:ocr-langs',
  download: 'pdfx:ocr-lang-download',
  cancel: 'pdfx:ocr-lang-cancel',
  installFile: 'pdfx:ocr-lang-install-file',
  /** The user confirmed installing the unverified file a `needs-confirmation` result named. */
  installUntrusted: 'pdfx:ocr-lang-install-untrusted',
  /** The user declined it (main deletes the staged copy). */
  discardUntrusted: 'pdfx:ocr-lang-discard-untrusted',
  /** Remove one of the user's own language files. */
  removeUser: 'pdfx:ocr-lang-remove-user',
  /** main → renderer: download progress and list changes. */
  progress: 'pdfx:ocr-lang-progress'
} as const

/** ISO 15924 scripts the catalogue uses. */
export type LangScript = 'Latn' | 'Cyrl' | 'Grek' | 'Hans' | 'Hant' | 'Jpan' | 'Kore' | 'Deva'

/** CJK scripts: their labels carry "(printed text; photos may be less accurate)" (§3.2.5). */
export const CJK_SCRIPTS: ReadonlySet<string> = new Set(['Hans', 'Hant', 'Jpan', 'Kore'])

export interface LangPackInfo {
  code: string
  /** English name ("Russian"). */
  name: string
  /** Native name ("Русский"). */
  nativeName: string
  /** Absent for the user's own files (PDFx does not know what they are). */
  script?: LangScript
  /**
   * catalogue: one of PDFx's languages (bundled hashes); user: the user's own file, installed
   * behind the "can't verify" confirmation. Absent = catalogue.
   */
  origin?: 'catalogue' | 'user'
  /** The .traineddata.gz download size in bytes (a user file: its size on disk). */
  bytes: number
  /** Where a download comes from ("cdn.jsdelivr.net"): the consent names it. */
  host: string
  /**
   * The catalogue's download URL (from main's compiled catalogue). Shown, never fetched by the
   * renderer: where to get the file on another computer when this one can't download it.
   */
  url: string
  /**
   * installed: on this computer (downloaded, installed from a file, or provisioned by an admin in
   * resources/ocr/tessdata); available: can be downloaded; downloading: in progress.
   */
  state: 'installed' | 'available' | 'downloading'
  /** While downloading: bytes so far. */
  received?: number
}

export interface LangProgress {
  code: string
  received: number
  total: number
  /** The download ended (either way) or the installed set changed: re-read the list. */
  done?: boolean
}

/** Why a download did not finish. */
export type LangDownloadError =
  /** No connection, DNS failure, connection refused or reset. */
  | 'offline'
  /** The proxy asked for a sign-in PDFx cannot give (HTTP 407). */
  | 'proxy-auth'
  /** The host answered with an error status. */
  | 'http'
  /** No response within 15 s, or no data for 30 s. */
  | 'timeout'
  /** The file did not match the catalogue (size or SHA-256): deleted, nothing installed. */
  | 'verify'
  | 'cancelled'
  /** The file could not be written (disk full, permissions). */
  | 'disk'
  | 'unknown-language'

export type LangDownloadResult =
  | { ok: true; code: string }
  | { ok: false; error: LangDownloadError }

export type LangInstallError =
  /** 100 MB or more. */
  | 'too-large'
  /** Not .traineddata or .gz. */
  | 'wrong-type'
  /** Neither its bytes nor its gunzipped bytes match a catalogue entry (kept for older callers). */
  | 'unknown-file'
  /** The engine's trial refused the file: not a working Tesseract LSTM language file. */
  | 'invalid-file'
  /**
   * The trial could not judge the file: PDFx's engine did not start, or it ran out of memory or
   * time. Not a verdict on the file; nothing was installed.
   */
  | 'untested'
  /** There are MAX_USER_LANGS of the user's own files already. */
  | 'too-many'
  /** The confirmation came after the staged copy expired (5 minutes) or was discarded. */
  | 'expired'
  | 'unreadable'
  | 'disk'

export type LangInstallResult =
  | { ok: true; code: string }
  | { ok: false; error: LangInstallError }
  /** One of the languages PDFx ships with: nothing to install. */
  | { ok: false; error: 'bundled'; code: string }
  /**
   * Not a file PDFx knows: ask the user (the "can't verify" confirmation), then answer with
   * `installUntrusted(token)` or `discardUntrusted(token)`. `fileName` is sanitised for display;
   * `settingsIgnored`: the file carried its own engine settings (a lang.config), which main cut out.
   */
  | {
      ok: false
      error: 'needs-confirmation'
      token: string
      fileName: string
      bytes: number
      settingsIgnored: boolean
    }
  /** The user closed the file dialog. */
  | { ok: false; error: 'cancelled' }

/** The file a download installs (and the name to look for when getting it by hand). */
export const langFileName = (code: string): string => `${code}.traineddata.gz`

/** Install from file… refuses anything this size or larger, gzipped or once gunzipped (§3.2.5). */
export const INSTALL_MAX_BYTES = 100 * 1024 * 1024

/**
 * How many of their own files a user can have. All of these, the bundled languages and the whole
 * catalogue must fit in one message to the utility process (protocol.ts MAX_TESSDATA_LANGS).
 */
export const MAX_USER_LANGS = 24

/** A staged unverified file waits this long for the user's answer. */
export const UNTRUSTED_CONFIRM_MS = 5 * 60_000

/** A user file's label: at most this many characters. */
export const USER_LABEL_MAX = 40

/**
 * The display label of a user's language file, from its file name: the .traineddata(.gz) suffix
 * dropped, and every control, format (bidi overrides and isolates included), line/paragraph
 * separator, private-use and unassigned character removed, so the name cannot reorder or disguise
 * the "not verified" badge shown beside it. Whitespace collapsed; at most USER_LABEL_MAX
 * characters; "Language file" if nothing is left.
 */
export function userLangLabel(fileName: string): string {
  let s = fileName.replace(/\.gz$/i, '').replace(/\.traineddata$/i, '')
  s = s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu, '')
  s = s.replace(/\s+/gu, ' ').trim()
  const chars = [...s]
  if (chars.length > USER_LABEL_MAX) s = chars.slice(0, USER_LABEL_MAX - 1).join('') + '…'
  return s || 'Language file'
}
