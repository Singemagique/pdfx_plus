// The language picker's Included / Installed / Download groups, the download consent, progress,
// the offline wording, Install from file… and the summary's "Needs Russian language data
// [Download]" row (PR9, DESIGN.md §3.2.5, §3.8), over the REAL OCR store and the REAL renderer
// language-pack store, with a scripted `window.api.ocrLangs`. The invariant under test throughout:
// no download request is made before the user presses Download in the consent prompt.

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { makePageKey } from '../../edit/model'
import { NULL_OCR_ACTIONS, OcrUiProvider } from '../../ocr/OcrContext'
import { createLangPacks, type LangPacksApi, type LangPacksStore } from '../../ocr/lang-packs'
import { createOcrStore, type OcrStore } from '../../ocr/ocr-store'
import {
  CJK_NOTE,
  INSTALL_INVALID,
  INSTALL_REFUSED,
  INSTALL_REFUSED_HINT,
  INSTALL_UNTESTED,
  NOT_VERIFIED,
  UNTRUSTED_COPY,
  consentCopy,
  downloadErrorCopy,
  offlineCopy
} from '../../ocr/ocr-ui'
import {
  FakeOcrPort,
  FakeText,
  doc,
  eagerIdle,
  nativeText,
  pageOf,
  settle,
  source,
  triaged
} from '../../ocr/test-utils/fake-ocr'
import type {
  LangDownloadResult,
  LangInstallResult,
  LangPackInfo,
  LangProgress
} from '../../../../shared/ocr/lang-packs'
import { defaultSettings, type Settings } from '../../../../shared/settings'
import type { DocEntry } from '../../types'
import { OcrSummaryPopover } from './OcrSummaryPopover'
import { RecognizeDialog } from './RecognizeDialog'
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const scan = source('scan')
const keys = [0, 1].map((i) => makePageKey(scan.id, i))
const docs: DocEntry[] = [doc('d1', [pageOf(scan, 0), pageOf(scan, 1)])]

const HOST = 'cdn.jsdelivr.net'
const lang = (
  code: string,
  name: string,
  nativeName: string,
  bytes: number,
  extra: Partial<LangPackInfo> = {}
): LangPackInfo => ({
  code,
  name,
  nativeName,
  script: 'Latn',
  bytes,
  host: HOST,
  url: `https://${HOST}/npm/@tesseract.js-data/${code}@1.0.0/4.0.0_best_int/${code}.traineddata.gz`,
  state: 'available',
  ...extra
})

/** A scripted `window.api.ocrLangs`. Downloads stay open until the test finishes them. */
class FakeLangApi implements LangPacksApi {
  items: LangPackInfo[] = [
    lang('rus', 'Russian', 'Русский', 2_679_598, { script: 'Cyrl' }),
    lang('jpn', 'Japanese', '日本語', 2_030_256, { script: 'Jpan' }),
    lang('ita', 'Italian', 'Italiano', 1_660_998, { state: 'installed' }),
    lang('pol', 'Polish', 'Polski', 2_642_356)
  ]
  downloads: string[] = []
  cancels: string[] = []
  installs = 0
  installResult: LangInstallResult = { ok: false, error: 'unknown-file' }
  /** What Install anyway answers (the trial in main). */
  untrustedResult: LangInstallResult = { ok: true, code: 'qab_cdef' }
  /** Holds Install anyway's answer (the trial is running) until it resolves. */
  trial: Promise<void> = Promise.resolve()
  untrusted: string[] = []
  discarded: string[] = []
  removed: string[] = []
  private finishers = new Map<string, (r: LangDownloadResult) => void>()
  private progressCb: ((p: LangProgress) => void) | null = null

  async list(): Promise<LangPackInfo[]> {
    return this.items.map((l) => ({ ...l }))
  }
  download(code: string): Promise<LangDownloadResult> {
    this.downloads.push(code)
    return new Promise((res) => this.finishers.set(code, res))
  }
  async cancel(code: string): Promise<void> {
    this.cancels.push(code)
    this.finish(code, { ok: false, error: 'cancelled' })
  }
  async installFromFile(): Promise<LangInstallResult> {
    this.installs++
    const r = this.installResult
    if (r.ok)
      this.items = this.items.map((l) => (l.code === r.code ? { ...l, state: 'installed' } : l))
    return r
  }
  async installUntrusted(token: string): Promise<LangInstallResult> {
    this.untrusted.push(token)
    await this.trial
    const r = this.untrustedResult
    if (r.ok)
      this.items = [
        ...this.items,
        {
          code: r.code,
          name: 'My Model',
          nativeName: 'My Model',
          origin: 'user',
          bytes: 9000,
          host: '',
          url: '',
          state: 'installed'
        }
      ]
    return r
  }
  async discardUntrusted(token: string): Promise<void> {
    this.discarded.push(token)
  }
  async removeUser(code: string): Promise<boolean> {
    this.removed.push(code)
    this.items = this.items.filter((l) => l.code !== code)
    return true
  }
  onProgress(cb: (p: LangProgress) => void): () => void {
    this.progressCb = cb
    return () => (this.progressCb = null)
  }
  progress(p: LangProgress): void {
    this.progressCb?.(p)
  }
  finish(code: string, r: LangDownloadResult): void {
    if (r.ok)
      this.items = this.items.map((l) => (l.code === code ? { ...l, state: 'installed' } : l))
    this.finishers.get(code)?.(r)
    this.finishers.delete(code)
  }
}

let root: Root
let container: HTMLDivElement
let port: FakeOcrPort
let store: OcrStore
let api: FakeLangApi
let packs: LangPacksStore
let current: Settings
let copied: string[]

beforeEach(async () => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  port = new FakeOcrPort()
  current = defaultSettings('en')
  store = createOcrStore({
    port,
    text: new FakeText(new Map(keys.map((k) => [k, nativeText(0)] as const))),
    getSettings: async () => current,
    setSettings: async (patch) => {
      current = { ...current, ...patch }
      return current
    },
    idle: eagerIdle,
    notifyMs: 0
  })
  store.reconcile(docs)
  await settle()
  const src = port.of('open')[0].src
  port.emit({ triaged: { src, pages: [0, 1].map((i) => triaged(i, 'scanned')), done: true } })
  await settle()
  api = new FakeLangApi()
  copied = []
  packs = createLangPacks(api, async (t) => {
    copied.push(t)
  })
  await settle()
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  store.dispose()
  packs.dispose()
  vi.restoreAllMocks()
})

async function render(child: React.ReactElement): Promise<void> {
  await act(async () =>
    root.render(
      createElement(OcrUiProvider, {
        value: { store, supply: null, actions: NULL_OCR_ACTIONS, langs: packs },
        docs,
        children: child
      } as never)
    )
  )
  await act(async () => settle())
}

const openDialog = (): Promise<void> =>
  render(
    createElement(RecognizeDialog, {
      mode: 'recognize',
      focusDocId: 'd1',
      focusPageKey: keys[0],
      inFullView: true,
      docs,
      onClose: vi.fn()
    })
  )

const q = <T extends Element = HTMLElement>(sel: string): T | null =>
  container.querySelector<T>(sel)
const button = (t: string | RegExp): HTMLButtonElement | undefined =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    typeof t === 'string' ? b.textContent === t : t.test(b.textContent ?? '')
  )
const click = (el: Element | null | undefined): Promise<void> =>
  act(async () => {
    ;(el as HTMLElement).click()
    await settle()
  })
const type = (el: HTMLInputElement, value: string): Promise<void> =>
  act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
  })

/** The picker's groups and their options' text, in order. */
function groups(): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = []
  for (const el of q('.ocr-picker-list')?.children ?? []) {
    if (el.classList.contains('ocr-picker-group')) out.push([el.textContent!, []])
    else if (el.getAttribute('role') === 'option') out.at(-1)![1].push(el.textContent!)
  }
  return out
}

const chips = (): string[] =>
  [...container.querySelectorAll('.ocr-lang-chip')].map((c) => c.textContent!)

describe('the picker’s groups', () => {
  it('Included, Installed and Download, with native names, sizes, host and the CJK label', async () => {
    await openDialog()
    await click(button('+ Add language'))
    expect(groups()).toEqual([
      ['Included', ['Deutsch — German', 'Français — French', 'Español — Spanish']],
      ['Installed', ['Italiano — Italian']],
      [
        'Download',
        [
          `日本語 — Japanese2.0 MB from ${HOST}${CJK_NOTE}`,
          `Polski — Polish2.6 MB from ${HOST}`,
          `Русский — Russian2.7 MB from ${HOST}`
        ]
      ]
    ])
    expect(button('Install from file…')).toBeDefined()
    expect(api.downloads).toEqual([])
    // With the Download group the list gets more room (styles.css .ocr-picker-list-tall).
    expect(q('.ocr-picker-list')?.classList.contains('ocr-picker-list-tall')).toBe(true)
    await type(q<HTMLInputElement>('input[aria-label="Search languages"]')!, 'ital')
    expect(q('.ocr-picker-list')?.classList.contains('ocr-picker-list-tall')).toBe(false)
  })

  it('search covers every group, by native or English name', async () => {
    await openDialog()
    await click(button('+ Add language'))
    const search = q<HTMLInputElement>('input[aria-label="Search languages"]')!
    await type(search, 'russ')
    expect(groups()).toEqual([['Download', [`Русский — Russian2.7 MB from ${HOST}`]]])
    await type(search, 'русс')
    expect(groups()).toEqual([['Download', [`Русский — Russian2.7 MB from ${HOST}`]]])
    await type(search, 'ital')
    expect(groups()).toEqual([['Installed', ['Italiano — Italian']]])
    await type(search, 'klingon')
    expect(groups()).toEqual([])
    expect(q('.ocr-picker-list')?.textContent).toBe('No other languages')
  })

  it('an installed language is added like an included one', async () => {
    await openDialog()
    await click(button('+ Add language'))
    await click(button('Italiano — Italian'))
    expect(chips()).toEqual(['English', 'Italiano — Italian'])
  })
})

describe('download consent', () => {
  it('asks first, in the design’s words; Cancel makes no request', async () => {
    await openDialog()
    await click(button('+ Add language'))
    await click(button(/Русский/))
    expect(q('.ocr-lang-prompt-text')?.textContent).toBe(
      'Download Russian language data (2.7 MB) from cdn.jsdelivr.net? It’s stored on this computer and used offline after that.'
    )
    expect(consentCopy({ name: 'Russian', bytes: 2_679_598, host: HOST })).toBe(
      q('.ocr-lang-prompt-text')?.textContent
    )
    expect(api.downloads).toEqual([])
    await click(button('Cancel'))
    expect(q('.ocr-lang-prompt')).toBeNull()
    expect(groups().map((g) => g[0])).toEqual(['Included', 'Installed', 'Download'])
    expect(api.downloads).toEqual([])
  })

  it('Download → progress → installed: the language becomes a chip', async () => {
    await openDialog()
    await click(button('+ Add language'))
    await click(button(/Русский/))
    await click(button('Download'))
    expect(api.downloads).toEqual(['rus'])
    await act(async () => {
      api.progress({ code: 'rus', received: 1_339_799, total: 2_679_598 })
      await settle()
    })
    expect(q('.ocr-lang-prompt [role="status"]')?.textContent).toBe(
      'Downloading Russian language data… 50%'
    )
    expect(q('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50')
    await act(async () => {
      api.finish('rus', { ok: true, code: 'rus' })
      await settle()
    })
    expect(chips()).toEqual(['English', 'Русский — Russian'])
    expect(q('.ocr-picker')).toBeNull()
    // The picker now lists it as installed.
    await click(button('+ Add language'))
    expect(
      groups()
        .find((g) => g[0] === 'Download')?.[1]
        .some((o) => o.includes('Русский'))
    ).toBe(false)
  })

  it('Stop cancels the download', async () => {
    await openDialog()
    await click(button('+ Add language'))
    await click(button(/Polski/))
    await click(button('Download'))
    await click(button('Stop'))
    expect(api.cancels).toEqual(['pol'])
    expect(chips()).toEqual(['English'])
  })

  it('offline: the design’s offline wording, before any request and after a failed one', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await openDialog()
    await click(button('+ Add language'))
    await click(button(/Русский/))
    expect(q('.ocr-lang-prompt-text')?.textContent).toBe(
      'Connect to the internet once to add Russian, or choose a language that’s already installed.'
    )
    expect(offlineCopy('Russian')).toBe(q('.ocr-lang-prompt-text')?.textContent)
    expect(api.downloads).toEqual([])
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    await click(button('Try anyway'))
    await act(async () => {
      api.finish('rus', { ok: false, error: 'offline' })
      await settle()
    })
    expect(q('.ocr-lang-prompt [role="alert"]')?.textContent).toBe(offlineCopy('Russian'))
    expect(button('Try again')).toBeDefined()
  })
})

describe('Install from file…', () => {
  it('a refused file says so in the design’s words; nothing is added', async () => {
    await openDialog()
    await click(button('+ Add language'))
    await click(button('Install from file…'))
    expect(api.installs).toBe(1)
    expect(q('.ocr-picker-footer [role="status"]')?.textContent).toBe(
      `${INSTALL_REFUSED} ${INSTALL_REFUSED_HINT}`
    )
    expect(INSTALL_REFUSED).toBe('This file isn’t one of the language files PDFx knows.')
    expect(chips()).toEqual(['English'])
  })

  it('an accepted file adds its language', async () => {
    api.installResult = { ok: true, code: 'pol' }
    await openDialog()
    await click(button('+ Add language'))
    await click(button('Install from file…'))
    expect(chips()).toEqual(['English', 'Polski — Polish'])
    expect(api.downloads).toEqual([])
  })
})

const NEEDS = {
  ok: false,
  error: 'needs-confirmation',
  token: 'f'.repeat(32),
  fileName: 'My Model',
  bytes: 9000,
  settingsIgnored: false
} as const satisfies LangInstallResult

/** One of the user's own files, as main lists it. */
const own = (code = 'qab_cdef', name = 'My Model'): LangPackInfo => ({
  code,
  name,
  nativeName: name,
  origin: 'user',
  bytes: 9000,
  host: '',
  url: '',
  state: 'installed'
})

describe('Install from file… of a file PDFx can’t verify (D6)', () => {
  const openQuestion = async (): Promise<void> => {
    await openDialog()
    await click(button('+ Add language'))
    await click(button('Install from file…'))
    expect(q('.ocr-untrusted')).not.toBeNull()
  }

  it('asks first, with Cancel as the default; Cancel discards the staged file', async () => {
    api.installResult = NEEDS
    await openDialog()
    await click(button('+ Add language'))
    await click(button('Install from file…'))
    const box = q('.ocr-untrusted[role="alertdialog"]')
    expect(box).not.toBeNull()
    expect(box!.querySelector('h3')?.textContent).toBe(UNTRUSTED_COPY.title)
    expect(box!.textContent).toContain(UNTRUSTED_COPY.body('My Model'))
    expect(box!.textContent).toContain('Only use language files from sources you trust.')
    expect(document.activeElement?.textContent).toBe(UNTRUSTED_COPY.cancel)
    expect(api.untrusted).toEqual([])
    await click(button(UNTRUSTED_COPY.cancel))
    expect(api.discarded).toEqual([NEEDS.token])
    expect(q('.ocr-untrusted')).toBeNull()
    expect(chips()).toEqual(['English'])
  })

  it('Install anyway runs the trial; the language is added with a separate "Not verified" badge, and Remove takes it out', async () => {
    api.installResult = NEEDS
    await openDialog()
    await click(button('+ Add language'))
    await click(button('Install from file…'))
    await click(button(UNTRUSTED_COPY.confirm))
    expect(api.untrusted).toEqual([NEEDS.token])
    // The chip: the label, and the badge as its own element.
    const chip = [...container.querySelectorAll('.ocr-lang-chip')].at(-1)!
    expect(chip.querySelector('.ocr-badge-unverified')?.textContent).toBe(NOT_VERIFIED)
    expect(chip.textContent).toContain('My Model')
    // The picker lists it in its own group, with Remove.
    await click(button('+ Add language'))
    expect(groups().map(([g]) => g)).not.toContain('Your language files') // chosen already
    const x = container.querySelectorAll<HTMLButtonElement>('.ocr-lang-x')
    await click(x[x.length - 1])
    if (!q('.ocr-picker-list')) await click(button('+ Add language'))
    expect(groups().map(([g]) => g)).toContain('Your language files')
    const row = q('.ocr-picker-user')
    expect(row?.querySelector('.ocr-badge-unverified')?.textContent).toBe(NOT_VERIFIED)
    await click(row!.querySelector<HTMLButtonElement>('.ocr-picker-remove'))
    expect(api.removed).toEqual(['qab_cdef'])
    expect(q('.ocr-picker-user')).toBeNull()
  })

  it('a file that fails its trial says so; nothing is added', async () => {
    api.installResult = NEEDS
    api.untrustedResult = { ok: false, error: 'invalid-file' }
    await openDialog()
    await click(button('+ Add language'))
    await click(button('Install from file…'))
    await click(button(UNTRUSTED_COPY.confirm))
    expect(q('.ocr-picker-footer [role="status"]')?.textContent).toBe(INSTALL_INVALID)
    expect(chips()).toEqual(['English'])
    // The note is about that file: typing in the search puts it away.
    await type(q<HTMLInputElement>('input[aria-label="Search languages"]')!, 'it')
    expect(q('.ocr-picker-footer [role="status"]')).toBeNull()
  })

  describe('focus after Install anyway, when the picker stays open: the search box', () => {
    /** Install anyway pressed by keyboard, with React scheduling its render as the app does. */
    const installAnyway = async (): Promise<void> => {
      await click(button('Install from file…'))
      const confirm = button(UNTRUSTED_COPY.confirm)!
      confirm.focus()
      const env = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
      env.IS_REACT_ACT_ENVIRONMENT = false
      try {
        confirm.click()
        // Not inside act(), which renders at other times than the app: a focus call that comes
        // too early (before the search box is back) must fail here too.
        await vi.waitFor(() =>
          expect(q('.ocr-picker-footer [role="status"]')?.textContent).toBeTruthy()
        )
        await settle()
      } finally {
        env.IS_REACT_ACT_ENVIRONMENT = true
      }
      expect(q('.ocr-untrusted')).toBeNull()
    }
    const status = (): string | null | undefined =>
      q('.ocr-picker-footer [role="status"]')?.textContent
    const search = (): Element | null => q('input[aria-label="Search languages"]')

    beforeEach(() => {
      api.installResult = NEEDS
    })

    it('its language is chosen already (a missing file added back)', async () => {
      await store.setSettings({ 'ocr.languages': ['eng', 'qab_cdef'] })
      await openDialog()
      await click(button('+ Add language'))
      await installAnyway()
      expect(status()).toBe('“My Model” (not verified) is installed.')
      expect(chips()).toEqual(['English', `My Model${NOT_VERIFIED}`])
      expect(search()).not.toBeNull()
      expect(document.activeElement).toBe(search())
    })

    it('the most languages are chosen already, so it is not added', async () => {
      // "+ Add language" is gone then: the list shows when the language a chip's [Download] is
      // asking about leaves the catalogue.
      await store.setSettings({ 'ocr.languages': ['eng', 'deu', 'rus'] })
      await openDialog()
      await click(q('.ocr-lang-chip-download'))
      api.items = api.items.filter((l) => l.code !== 'rus')
      await act(async () => {
        await packs.refresh()
      })
      expect(button('+ Add language')).toBeUndefined()
      await installAnyway()
      expect(status()).toContain('“My Model” (not verified) is installed. To use it, remove')
      expect(chips()).toHaveLength(3)
      expect(chips().join()).not.toContain('My Model')
      expect(search()).not.toBeNull()
      expect(document.activeElement).toBe(search())
    })

    it('the trial refused the file', async () => {
      api.untrustedResult = { ok: false, error: 'invalid-file' }
      await openDialog()
      await click(button('+ Add language'))
      await installAnyway()
      expect(status()).toBe(INSTALL_INVALID)
      expect(search()).not.toBeNull()
      expect(document.activeElement).toBe(search())
    })
  })

  it('a trial that could not run does not blame the file', async () => {
    api.installResult = NEEDS
    for (const fails of [false, true]) {
      if (fails)
        api.installUntrusted = async () => {
          throw new Error('the call itself failed')
        }
      else api.untrustedResult = { ok: false, error: 'untested' }
      await openQuestion()
      await click(button(UNTRUSTED_COPY.confirm))
      expect(q('.ocr-picker-footer [role="status"]')?.textContent).toBe(INSTALL_UNTESTED)
      expect(INSTALL_UNTESTED).not.toContain('isn’t a working')
      expect(chips()).toEqual(['English'])
      await act(async () => root.render(createElement('div')))
    }
  })

  it('says when the file’s own engine settings are left out, and only then', async () => {
    api.installResult = NEEDS
    await openQuestion()
    expect(q('.ocr-untrusted')!.textContent).not.toContain('lang.config')
    await click(button(UNTRUSTED_COPY.cancel))
    api.installResult = { ...NEEDS, settingsIgnored: true }
    await click(button('Install from file…'))
    expect(q('.ocr-untrusted')!.textContent).toContain(UNTRUSTED_COPY.settingsIgnored)
  })

  it('nothing else goes ahead while the question is open or the file is being tested', async () => {
    api.installResult = NEEDS
    let finish!: () => void
    api.trial = new Promise((res) => (finish = res))
    await openDialog()
    const recognize = (): HTMLButtonElement => button(/^Recognize \d+ pages?$/)!
    expect(recognize().disabled).toBe(false)
    await click(button('+ Add language'))
    await click(button('Install from file…'))
    expect(recognize().disabled).toBe(true)
    await click(button(UNTRUSTED_COPY.confirm))
    expect(q('.ocr-untrusted [role="status"]')?.textContent).toBe(UNTRUSTED_COPY.testing)
    expect(recognize().disabled).toBe(true)
    expect(button('+ Add language')!.disabled).toBe(true)
    await act(async () => {
      finish()
      await settle()
    })
    expect(recognize().disabled).toBe(false)
    expect(chips()).toEqual(['English', `My Model${NOT_VERIFIED}`])
    // Answered by Install anyway: closing the picker afterwards declined nothing.
    expect(api.discarded).toEqual([])
  })

  it('closing the dialog with the question open discards the staged file at once', async () => {
    api.installResult = NEEDS
    await openQuestion()
    expect(api.discarded).toEqual([])
    await act(async () => root.render(createElement('div')))
    expect(api.discarded).toEqual([NEEDS.token])
    // Declined already: closing afterwards does not answer twice.
    await openQuestion()
    await click(button(UNTRUSTED_COPY.cancel))
    await act(async () => root.render(createElement('div')))
    expect(api.discarded).toEqual([NEEDS.token, NEEDS.token])
  })

  it('closing the dialog during the trial discards nothing: main has the answer already', async () => {
    api.installResult = NEEDS
    api.trial = new Promise(() => {})
    await openQuestion()
    await click(button(UNTRUSTED_COPY.confirm))
    await act(async () => root.render(createElement('div')))
    expect(api.discarded).toEqual([])
    expect(api.untrusted).toEqual([NEEDS.token])
  })

  it('a file dialog that outlives this one: its staged file is discarded too', async () => {
    let answer!: (r: LangInstallResult) => void
    api.installFromFile = () => new Promise((res) => (answer = res))
    await openDialog()
    await click(button('+ Add language'))
    await click(button('Install from file…'))
    await act(async () => root.render(createElement('div')))
    expect(api.discarded).toEqual([])
    await act(async () => {
      answer(NEEDS)
      await settle()
    })
    expect(api.discarded).toEqual([NEEDS.token])
  })

  it('closing the picker, or a chip’s [Download], answers the question with no: never stuck', async () => {
    await store.setSettings({ 'ocr.languages': ['eng', 'rus'] })
    api.installResult = NEEDS
    await openQuestion()
    await click(button('+ Add language'))
    expect(q('.ocr-picker')).toBeNull()
    expect(api.discarded).toEqual([NEEDS.token])
    expect(button(/^Recognize \d+ pages?$/)!.disabled).toBe(false)
    await click(button('+ Add language'))
    expect(q('.ocr-untrusted')).toBeNull()
    await click(button('Install from file…'))
    await click(q('.ocr-lang-chip-download'))
    expect(q('.ocr-untrusted')).toBeNull()
    expect(q('.ocr-lang-prompt')).not.toBeNull()
    expect(api.discarded).toEqual([NEEDS.token, NEEDS.token])
    expect(button(/^Recognize \d+ pages?$/)!.disabled).toBe(false)
  })

  it('Remove also takes the file out of the saved languages (English when none is left)', async () => {
    for (const [saved, left] of [
      [['deu', 'qab_cdef'], ['deu']],
      [['qab_cdef'], ['eng']]
    ]) {
      api.items = [...api.items.filter((l) => l.origin !== 'user'), own()]
      await packs.refresh()
      await store.setSettings({ 'ocr.languages': saved })
      await settle()
      await openDialog()
      // Chosen: the picker offers it (with Remove) once its chip is taken off.
      const xs = (): HTMLButtonElement[] => [
        ...container.querySelectorAll<HTMLButtonElement>('.ocr-lang-x')
      ]
      if (saved.length === 1) {
        await click(button('+ Add language'))
        await click(button('Deutsch — German'))
        await click(xs()[0])
      } else await click(xs()[1])
      await click(button('+ Add language'))
      await click(q('.ocr-picker-remove'))
      expect(api.removed.at(-1)).toBe('qab_cdef')
      expect(current['ocr.languages']).toEqual(left)
      expect(q('.ocr-picker-footer [role="status"]')?.textContent).toBe(
        'Removed “My Model” (not verified).'
      )
      await act(async () => root.render(createElement('div')))
    }
  })

  it('a download prompt never installs an unverified file: its staged copy is discarded', async () => {
    api.installResult = NEEDS
    await startRussian()
    await act(async () => {
      api.finish('rus', { ok: false, error: 'proxy-auth' })
      await settle()
    })
    await click(q('.ocr-lang-prompt .ocr-lang-install'))
    expect(api.discarded).toEqual([NEEDS.token])
    expect(api.untrusted).toEqual([])
    expect(q('.ocr-lang-manual [role="status"]')?.textContent).toBe(
      'That file isn’t PDFx’s Russian language data. Russian needs rus.traineddata.gz, from the address above.'
    )
    // One of the user's own files, picked again by mistake: named as theirs, marked, never its code.
    api.items = [...api.items, own()]
    await act(async () => {
      await packs.refresh()
      await settle()
    })
    api.installResult = { ok: true, code: 'qab_cdef' }
    await click(q('.ocr-lang-prompt .ocr-lang-install'))
    expect(q('.ocr-lang-manual [role="status"]')?.textContent).toBe(
      'That file is your own language file “My Model” (not verified); it’s installed. Russian needs rus.traineddata.gz.'
    )
  })
})

describe('one of the user’s own files that is gone', () => {
  // A code no list in this file has named: what a restart after the file changed looks like.
  const GONE = 'qeb_znzd'

  it('its chip and the warning never show the internal code, and offer no download', async () => {
    await store.setSettings({ 'ocr.languages': ['eng', GONE] })
    await settle()
    await openDialog()
    expect(chips()).toEqual(['English', 'Your language file · not installed'])
    expect(q('.ocr-lang-chip-download')).toBeNull()
    expect(q('.ocr-lang-missing')?.textContent).toBe(
      'A language file you added is no longer available. Add it again with Install from file…, or remove it, before recognizing.'
    )
    expect(container.innerHTML).not.toContain(GONE)
  })

  describe('Install from file… beside the warning, with the most languages chosen', () => {
    // Not GONE: installing it here names it for the rest of this file.
    const BACK = 'qfb_back'
    const install = (): HTMLButtonElement | undefined => button('Install from file…')
    const note = (): string | null | undefined => q('.ocr-missing-note[role="status"]')?.textContent
    const warning = (): string | null | undefined => q('.ocr-lang-missing')?.textContent

    /** Press a focused button outside act() (React renders when the app would), until `done`. */
    const press = async (el: HTMLButtonElement | undefined, done: () => void): Promise<void> => {
      const env = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
      env.IS_REACT_ACT_ENVIRONMENT = false
      try {
        el!.focus()
        el!.click()
        await vi.waitFor(done)
        await settle()
      } finally {
        env.IS_REACT_ACT_ENVIRONMENT = true
      }
    }
    const ask = (): Promise<void> =>
      press(install(), () => expect(q('.ocr-untrusted')).not.toBeNull())

    beforeEach(async () => {
      api.installResult = NEEDS
      api.untrustedResult = { ok: true, code: BACK }
      await store.setSettings({ 'ocr.languages': ['eng', 'deu', BACK] })
      await openDialog()
      expect(chips()).toHaveLength(3)
      expect(chips()[2]).toContain('· not installed')
      expect(warning()).toContain('Add it again with Install from file…')
      expect(button('+ Add language')).toBeUndefined() // so there is no way into the picker
    })

    it('the file added back clears its mark; focus stays in the dialog', async () => {
      await ask()
      expect(document.activeElement?.textContent).toBe(UNTRUSTED_COPY.cancel)
      expect(install()).toBeUndefined() // one question at a time
      expect(button(/^Recognize \d+ pages?$/)!.disabled).toBe(true)
      expect(api.untrusted).toEqual([])
      await press(button(UNTRUSTED_COPY.confirm), () => expect(note()).toBeTruthy())
      expect(api.untrusted).toEqual([NEEDS.token])
      expect(note()).toBe('“My Model” (not verified) is installed.')
      expect(chips()).toEqual(['English', 'Deutsch — German', `My Model${NOT_VERIFIED}`])
      expect(warning()).toBeUndefined()
      expect(install()).toBeUndefined()
      expect(q('.ocr-picker')).toBeNull() // never the list, which could add nothing
      expect(document.activeElement).toBe(q('[aria-label="Remove My Model"]'))
      expect(button(/^Recognize \d+ pages?$/)!.disabled).toBe(false)
      expect(container.innerHTML).not.toContain(BACK)
    })

    it('a file main already knows needs no question', async () => {
      api.items = [...api.items, { ...own(BACK), state: 'available' }]
      api.installResult = { ok: true, code: BACK }
      await press(install(), () => expect(note()).toBeTruthy())
      expect(note()).toBe('“My Model” (not verified) is installed.')
      expect(chips()[2]).toBe(`My Model${NOT_VERIFIED}`)
      expect(document.activeElement).toBe(q('[aria-label="Remove My Model"]'))
    })

    it('Cancel and Esc discard the staged file, and focus goes back to the button', async () => {
      await ask()
      await press(button(UNTRUSTED_COPY.cancel), () => expect(q('.ocr-untrusted')).toBeNull())
      expect(api.discarded).toEqual([NEEDS.token])
      expect(document.activeElement).toBe(install())
      await ask()
      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
        )
      })
      expect(q('.ocr-untrusted')).toBeNull()
      expect(api.discarded).toEqual([NEEDS.token, NEEDS.token])
      expect(document.activeElement).toBe(install())
      // Opening the picker (a chip's ✕ makes room for it) is a no as well.
      await ask()
      await click(q('[aria-label="Remove English"]'))
      await click(button('+ Add language'))
      expect(q('.ocr-untrusted')).toBeNull()
      expect(q('.ocr-picker-list')).not.toBeNull()
      expect(api.discarded).toHaveLength(3)
      expect(api.untrusted).toEqual([])
    })

    it('a refused file says so beside the button, which keeps the focus', async () => {
      api.untrustedResult = { ok: false, error: 'invalid-file' }
      await ask()
      await press(button(UNTRUSTED_COPY.confirm), () => expect(note()).toBeTruthy())
      expect(note()).toBe(INSTALL_INVALID)
      expect(chips()[2]).toContain('· not installed')
      expect(document.activeElement).toBe(install())
    })

    it('with room, a different file is added and takes the focus, as any added language does', async () => {
      api.untrustedResult = { ok: true, code: 'qhb_room' }
      await click(q('[aria-label="Remove English"]'))
      await ask()
      await press(button(UNTRUSTED_COPY.confirm), () => expect(q('.ocr-untrusted')).toBeNull())
      expect(chips()).toHaveLength(3)
      expect(chips()[1]).toContain('· not installed')
      expect(chips()[2]).toBe(`My Model${NOT_VERIFIED}`)
      // Three again, so "+ Add language" is gone: the last chip's ✕, as for any language added.
      expect(document.activeElement).toBe([...container.querySelectorAll('.ocr-lang-x')].at(-1))
    })

    it('a different file is installed but not added: the limit holds, and the note says what to do', async () => {
      api.untrustedResult = { ok: true, code: 'qgb_othr' }
      await ask()
      await press(button(UNTRUSTED_COPY.confirm), () => expect(note()).toBeTruthy())
      expect(note()).toBe(
        '“My Model” (not verified) is installed. To use it, remove a language, then choose it with “+ Add language”.'
      )
      expect(chips()).toHaveLength(3)
      expect(chips()[2]).toContain('· not installed')
      expect(document.activeElement).toBe(install())
    })
  })

  /** Both pages ended needs-language for `langs`; show the summary. */
  const summaryFor = async (langs: string[]): Promise<void> => {
    store.recognize(keys, { langs })
    await settle()
    const r = port.recognizes().at(-1)!
    for (const index of [0, 1])
      port.emit({
        result: {
          jobId: r.jobId,
          src: r.src,
          index,
          page: { status: 'needs-language', renderDpi: null, raster: null, recognition: null }
        }
      })
    port.emit({ jobDone: { jobId: r.jobId, done: 2, failed: 0, cancelled: false } })
    await settle()
    await render(createElement(OcrSummaryPopover, { anchor: null, docId: 'd1', onClose: vi.fn() }))
  }
  const row = (): string | null | undefined =>
    document.querySelector('.ocr-summary-text')?.textContent
  const downloads = (): HTMLButtonElement[] =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => b.textContent === 'Download'
    )

  it('the summary offers no Download for it', async () => {
    await summaryFor(['eng', GONE])
    expect(row()).toBe(
      'Needs a language file you added (no longer available). Add it again with Install from file… in Recognize Text.'
    )
    expect(downloads()).toEqual([])
  })

  it('nor when main still lists it, as anything but installed', async () => {
    api.items = [...api.items, { ...own('qac_cdef', 'Old'), state: 'available' }]
    await packs.refresh()
    await summaryFor(['eng', 'qac_cdef'])
    expect(row()).toContain('“Old” (not verified)')
    expect(downloads()).toEqual([])
  })

  it('a catalogue language listed after it can still be downloaded; the pages wait for the rest', async () => {
    await summaryFor([GONE, 'rus'])
    expect(row()).toBe(
      'Needs Russian language data, and a language file you added (no longer available). Add it again with Install from file… in Recognize Text.'
    )
    const before = port.recognizes().length
    await act(async () => {
      downloads()[0].click()
      await settle()
    })
    expect(document.querySelector('.ocr-lang-prompt-text')?.textContent).toContain('Russian')
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.ocr-lang-prompt .primary')!.click()
      await settle()
    })
    await act(async () => {
      api.finish('rus', { ok: true, code: 'rus' })
      await settle()
    })
    // The file is still missing: recognising again now could only fail the same way.
    expect(port.recognizes()).toHaveLength(before)
    expect(row()).not.toContain('Russian')
    expect(downloads()).toEqual([])
  })
})

describe('summary: "Needs Russian language data [Download]"', () => {
  it('names the language, asks, downloads, then recognises the pages again with their languages', async () => {
    // Recognition asked for English + Russian, which is not installed: needs-language.
    store.recognize(keys, { langs: ['eng', 'rus'] })
    await settle()
    const r = port.recognizes().at(-1)!
    for (const i of [0, 1])
      port.emit({
        result: {
          jobId: r.jobId,
          src: r.src,
          index: i,
          page: { status: 'needs-language', renderDpi: null, raster: null, recognition: null }
        }
      })
    port.emit({ jobDone: { jobId: r.jobId, done: 2, failed: 0, cancelled: false } })
    await settle()
    await render(createElement(OcrSummaryPopover, { anchor: null, docId: 'd1', onClose: vi.fn() }))
    const rows = [...document.querySelectorAll('.ocr-summary-text')].map((e) => e.textContent)
    expect(rows).toEqual(['Needs Russian language data', 'Needs Russian language data'])
    const before = port.recognizes().length
    await act(async () => {
      ;[...document.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent === 'Download')!
        .click()
      await settle()
    })
    expect(document.querySelector('.ocr-lang-prompt-text')?.textContent).toBe(
      consentCopy({ name: 'Russian', bytes: 2_679_598, host: HOST })
    )
    expect(api.downloads).toEqual([])
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.ocr-lang-prompt .primary')!.click()
      await settle()
    })
    expect(api.downloads).toEqual(['rus'])
    await act(async () => {
      api.finish('rus', { ok: true, code: 'rus' })
      await settle()
    })
    const again = port.recognizes().slice(before)
    expect(again).toHaveLength(1)
    expect(again[0].opts.langs).toEqual(['eng', 'rus'])
    expect(again[0].pages.map((p) => p.index).sort()).toEqual([0, 1])
  })
})

const active = (): string | null | undefined =>
  document.activeElement === document.body ? '<body>' : document.activeElement?.textContent
const key = (k: string): Promise<void> =>
  act(async () => {
    ;(document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
    )
    await settle()
  })
const startRussian = async (): Promise<void> => {
  await openDialog()
  await click(button('+ Add language'))
  await click(button(/Русский/))
  await click(button('Download'))
}

describe('a download never runs out of sight', () => {
  it('Esc while downloading stops it and keeps the prompt; the next Esc closes the prompt', async () => {
    await startRussian()
    expect(q('.ocr-lang-prompt [role="status"]')).not.toBeNull()
    await key('Escape')
    expect(api.cancels).toEqual(['rus'])
    // Still the prompt, back at its consent, with focus on Download.
    expect(q('.ocr-lang-prompt-text')?.textContent).toBe(
      consentCopy({ name: 'Russian', bytes: 2_679_598, host: HOST })
    )
    expect(active()).toBe('Download')
    await key('Escape')
    expect(q('.ocr-lang-prompt')).toBeNull()
    expect(api.cancels).toEqual(['rus'])
  })

  it('closing the dialog while downloading stops the download', async () => {
    await startRussian()
    await act(async () => {
      root.render(createElement('div'))
      await settle()
    })
    expect(api.cancels).toEqual(['rus'])
  })

  it('a running download shows on its picker row', async () => {
    await openDialog()
    await click(button('+ Add language'))
    await act(async () => {
      api.progress({ code: 'pol', received: 264_236, total: 2_642_356 })
      await settle()
    })
    expect(groups().find((g) => g[0] === 'Download')?.[1]).toContain(
      'Polski — PolishDownloading… 10%'
    )
  })

  it('the summary row: Esc while downloading stops it and leaves the popover open', async () => {
    store.recognize(keys, { langs: ['eng', 'rus'] })
    await settle()
    const r = port.recognizes().at(-1)!
    port.emit({
      result: {
        jobId: r.jobId,
        src: r.src,
        index: 0,
        page: { status: 'needs-language', renderDpi: null, raster: null, recognition: null }
      }
    })
    port.emit({ jobDone: { jobId: r.jobId, done: 1, failed: 0, cancelled: false } })
    await settle()
    const onClose = vi.fn()
    await render(createElement(OcrSummaryPopover, { anchor: null, docId: 'd1', onClose }))
    const btn = (t: string): HTMLButtonElement =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t)!
    await act(async () => {
      btn('Download').click()
      await settle()
    })
    await act(async () => {
      btn('Download').click()
      await settle()
    })
    expect(api.downloads).toEqual(['rus'])
    expect(active()).toBe('Stop')
    await key('Escape')
    expect(api.cancels).toEqual(['rus'])
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('focus follows the prompt’s state', () => {
  it('Download → Stop; stopped → Download; failed → Try again', async () => {
    await startRussian()
    expect(active()).toBe('Stop')
    await click(button('Stop'))
    expect(active()).toBe('Download')
    await click(button('Download'))
    expect(active()).toBe('Stop')
    await act(async () => {
      api.finish('rus', { ok: false, error: 'timeout' })
      await settle()
    })
    expect(q('.ocr-lang-prompt [role="alert"]')?.textContent).toBe(
      'The download of Russian language data stopped responding. Try again, or choose a language that’s already installed.'
    )
    expect(active()).toBe('Try again')
  })
})

describe('the connection can change while the prompt is open', () => {
  it('going offline shows the offline wording; coming back shows the consent again', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    await openDialog()
    await click(button('+ Add language'))
    await click(button(/Русский/))
    expect(button('Download')).toBeDefined()
    onLine.mockReturnValue(false)
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
      await settle()
    })
    expect(q('.ocr-lang-prompt-text')?.textContent).toBe(offlineCopy('Russian'))
    expect(button('Try anyway')).toBeDefined()
    expect(q('.ocr-lang-url')?.textContent).toContain('rus.traineddata.gz')
    onLine.mockReturnValue(true)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
      await settle()
    })
    expect(q('.ocr-lang-prompt-text')?.textContent).toBe(
      consentCopy({ name: 'Russian', bytes: 2_679_598, host: HOST })
    )
    expect(button('Try anyway')).toBeUndefined()
  })
})

describe('when this computer can’t download: the file, its address, Install from file…', () => {
  const rusUrl = `https://${HOST}/npm/@tesseract.js-data/rus@1.0.0/4.0.0_best_int/rus.traineddata.gz`

  it('a proxy sign-in names the file and its address, offers Copy link and Install from file…, no Try again', async () => {
    await startRussian()
    await act(async () => {
      api.finish('rus', { ok: false, error: 'proxy-auth' })
      await settle()
    })
    const alert = (): string | null | undefined => q('.ocr-lang-prompt [role="alert"]')?.textContent
    expect(alert()).toBe(downloadErrorCopy('proxy-auth', { code: 'rus', name: 'Russian' }))
    expect(alert()).toContain('rus.traineddata.gz')
    expect(alert()).toContain('Install from file…')
    expect(button('Try again')).toBeUndefined()
    expect(q('.ocr-lang-url')?.textContent).toBe(rusUrl)
    expect(active()).toBe('Install from file…')
    await click(button('Copy link'))
    expect(copied).toEqual([rusUrl])
    expect(q('.ocr-lang-manual [role="status"]')?.textContent).toBe('Link copied.')
    // A wrong file is refused with the name of the right one.
    await click(q('.ocr-lang-prompt .ocr-lang-install'))
    expect(api.installs).toBe(1)
    expect(q('.ocr-lang-manual [role="status"]')?.textContent).toBe(
      `${INSTALL_REFUSED} Russian needs rus.traineddata.gz, from the address above.`
    )
    // The right file installs the language.
    api.installResult = { ok: true, code: 'rus' }
    await click(q('.ocr-lang-prompt .ocr-lang-install'))
    expect(chips()).toEqual(['English', 'Русский — Russian'])
    expect(q('.ocr-lang-prompt')).toBeNull()
  })

  it('verify and disk errors keep Try again and show no manual route', async () => {
    for (const error of ['verify', 'disk'] as const) {
      await startRussian()
      await act(async () => {
        api.finish('rus', { ok: false, error })
        await settle()
      })
      expect(button('Try again')).toBeDefined()
      expect(q('.ocr-lang-manual')).toBeNull()
      await act(async () => root.render(createElement('div')))
    }
  })
})

describe('the CJK quality note at consent', () => {
  it('Japanese’s consent says photos may be less accurate', async () => {
    await openDialog()
    await click(button('+ Add language'))
    await click(button(/日本語/))
    expect(q('.ocr-lang-prompt-text')?.textContent).toBe(
      'Download Japanese language data (2.0 MB) from cdn.jsdelivr.net? It’s stored on this computer and used offline after that. Works best on printed text; photos may be less accurate.'
    )
  })
})

describe('a chosen language that isn’t installed', () => {
  it('is marked on its chip with [Download] and a warning, before anything is recognized', async () => {
    await store.setSettings({ 'ocr.languages': ['eng', 'rus'] })
    await settle()
    await openDialog()
    expect(chips()).toEqual(['English', 'Русский — Russian · not installedDownload'])
    expect(q('.ocr-lang-missing')?.textContent).toBe(
      'Russian language data isn’t installed yet. Download it, or remove the language, before recognizing.'
    )
    expect(api.downloads).toEqual([])
    await click(button('Download'))
    expect(q('.ocr-lang-prompt-text')?.textContent).toBe(
      consentCopy({ name: 'Russian', bytes: 2_679_598, host: HOST })
    )
    // Cancel from a chip's prompt closes the picker altogether.
    await click(button('Cancel'))
    expect(q('.ocr-picker')).toBeNull()
    await click(button('Download'))
    await click(q('.ocr-lang-prompt .primary'))
    expect(api.downloads).toEqual(['rus'])
    await act(async () => {
      api.finish('rus', { ok: true, code: 'rus' })
      await settle()
    })
    expect(chips()).toEqual(['English', 'Русский — Russian'])
    expect(q('.ocr-lang-missing')).toBeNull()
    expect(q('.ocr-picker')).toBeNull()
  })

  it('an installed or bundled choice is not marked', async () => {
    await store.setSettings({ 'ocr.languages': ['eng', 'deu', 'ita'] })
    await settle()
    await openDialog()
    expect(chips()).toEqual(['English', 'Deutsch — German', 'Italiano — Italian'])
    expect(q('.ocr-lang-missing')).toBeNull()
  })
})
