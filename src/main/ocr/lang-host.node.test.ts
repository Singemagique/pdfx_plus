// lang-host.ts (PR9): the IPC guards around language packs. Only the app window's top frame is
// answered; only a catalogue-shaped code crosses; Install from file… opens main's own dialog (the
// renderer never names a path); downloads go through `net.fetch` in main; the `login` hook marks a
// proxy challenge on our download as a sign-in PDFx can't give, and leaves every other one alone.
// The same guards hold for the three channels behind the "can't verify" confirmation (D6): only a
// token main minted, or a user language code, crosses.

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const h = vi.hoisted(() => {
  const mainFrame = { id: 'top' }
  const webContents = { send: vi.fn(), mainFrame }
  return {
    handlers: new Map<string, Handler>(),
    appListeners: new Map<string, (...a: unknown[]) => void>(),
    userData: { current: '' },
    webContents,
    window: { webContents, isDestroyed: () => false },
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
    fetch: vi.fn(async () => ({ status: 404, ok: false, body: null }))
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: (n: string) => {
      if (n !== 'userData') throw new Error(n)
      return h.userData.current
    },
    isPackaged: false,
    on: (event: string, l: (...a: unknown[]) => void) => h.appListeners.set(event, l)
  },
  ipcMain: { handle: (c: string, fn: Handler) => h.handlers.set(c, fn) },
  dialog: { showOpenDialog: h.showOpenDialog },
  net: { fetch: h.fetch }
}))
vi.mock('../window', () => ({ getMainWindow: () => h.window }))

import { LANG_CHANNELS, type LangInstallResult } from '../../shared/ocr/lang-packs'
import { USER_LANG_RE } from '../../shared/ocr/protocol'
import { fakeTraineddata } from '../../shared/ocr/test-utils/fake-traineddata'
import {
  langPacks,
  langPacksDir,
  registerOcrLangs,
  setLangValidator,
  userLangDir
} from './lang-host'

const fromApp = { sender: h.webContents, senderFrame: h.webContents.mainFrame }
const fromSubframe = { sender: h.webContents, senderFrame: { id: 'iframe' } }
const fromOther = { sender: { mainFrame: {} }, senderFrame: {} }
const call = (channel: string, event: unknown, ...args: unknown[]): unknown =>
  h.handlers.get(channel)!(event, ...args)

const installed: Array<Record<string, string>> = []

beforeAll(() => {
  h.userData.current = mkdtempSync(join(tmpdir(), 'pdfx-langhost-'))
  registerOcrLangs((p) => installed.push(p))
})
afterAll(() => rmSync(h.userData.current, { recursive: true, force: true }))
beforeEach(() => {
  h.showOpenDialog.mockClear()
  h.fetch.mockClear()
})

describe('lang-host IPC', () => {
  it('registers its channels and keeps packs under userData/ocr/tessdata/4.0.0_best_int', () => {
    for (const c of [
      LANG_CHANNELS.list,
      LANG_CHANNELS.download,
      LANG_CHANNELS.cancel,
      LANG_CHANNELS.installFile,
      LANG_CHANNELS.installUntrusted,
      LANG_CHANNELS.discardUntrusted,
      LANG_CHANNELS.removeUser
    ])
      expect(h.handlers.has(c), c).toBe(true)
    expect(langPacksDir()).toBe(join(h.userData.current, 'ocr', 'tessdata', '4.0.0_best_int'))
  })

  it('answers the app window’s top frame only', async () => {
    const list = (await call(LANG_CHANNELS.list, fromApp)) as Array<{ code: string }>
    expect(list.map((l) => l.code)).toContain('rus')
    expect(await call(LANG_CHANNELS.list, fromSubframe)).toEqual([])
    expect(await call(LANG_CHANNELS.list, fromOther)).toEqual([])
    expect(await call(LANG_CHANNELS.download, fromSubframe, 'rus')).toEqual({
      ok: false,
      error: 'cancelled'
    })
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('takes a language code and nothing else; downloads go through net.fetch', async () => {
    for (const bad of ['../x', 'https://evil.example/x.gz', 42, null, 'RUS'])
      expect(() => call(LANG_CHANNELS.download, fromApp, bad)).toThrow(/invalid language code/)
    expect(await call(LANG_CHANNELS.download, fromApp, 'ara')).toEqual({
      ok: false,
      error: 'unknown-language'
    })
    expect(h.fetch).not.toHaveBeenCalled()
    expect(await call(LANG_CHANNELS.download, fromApp, 'rus')).toEqual({ ok: false, error: 'http' })
    expect(h.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = h.fetch.mock.calls[0] as unknown as [string, { signal: AbortSignal }]
    expect(url).toBe(
      'https://cdn.jsdelivr.net/npm/@tesseract.js-data/rus@1.0.0/4.0.0_best_int/rus.traineddata.gz'
    )
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('only the app window’s top frame can stop a download', async () => {
    // A request that never answers until it is aborted.
    h.fetch.mockImplementationOnce(
      ((_url: string, init: { signal: AbortSignal }) =>
        new Promise((_, reject) =>
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          )
        )) as unknown as () => Promise<{ status: number; ok: boolean; body: null }>
    )
    let settled = false
    const r = (call(LANG_CHANNELS.download, fromApp, 'ukr') as Promise<unknown>).then((x) => {
      settled = true
      return x
    })
    const state = (): string | undefined =>
      langPacks()
        .list()
        .find((l) => l.code === 'ukr')?.state
    for (let i = 0; i < 400 && h.fetch.mock.calls.length === 0; i++)
      await new Promise((res) => setTimeout(res, 5))
    expect(state()).toBe('downloading')
    await call(LANG_CHANNELS.cancel, fromSubframe, 'ukr')
    await call(LANG_CHANNELS.cancel, fromOther, 'ukr')
    await new Promise((res) => setTimeout(res, 30))
    expect(settled).toBe(false)
    expect(state()).toBe('downloading')
    await call(LANG_CHANNELS.cancel, fromApp, 'ukr')
    expect(await r).toEqual({ ok: false, error: 'cancelled' })
    expect(state()).toBe('available')
  })

  it('Install from file… uses main’s own dialog and the chosen file only', async () => {
    expect(await call(LANG_CHANNELS.installFile, fromApp, '/renderer/path.gz')).toEqual({
      ok: false,
      error: 'cancelled'
    })
    expect(h.showOpenDialog).toHaveBeenCalledTimes(1)
    const f = join(h.userData.current, 'not-a-language.traineddata')
    writeFileSync(f, 'nope')
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [f] })
    // Not a catalogue file, and not a Tesseract file at all: refused before any confirmation.
    expect(await call(LANG_CHANNELS.installFile, fromApp)).toEqual({
      ok: false,
      error: 'invalid-file'
    })
    expect(await call(LANG_CHANNELS.installFile, fromSubframe)).toEqual({
      ok: false,
      error: 'cancelled'
    })
    expect(h.showOpenDialog).toHaveBeenCalledTimes(2)
    expect(installed).toEqual([])
  })

  describe('the user’s own files (installUntrusted, discardUntrusted, removeUser)', () => {
    const validate = vi.fn(async () => ({ ok: true as const }))
    const staged = (): string[] =>
      (existsSync(userLangDir()) ? readdirSync(userLangDir()) : []).filter((f) =>
        f.endsWith('.part')
      )
    let seed = 40
    /** Stage a new unverified file through the real channel; its token. */
    const stage = async (): Promise<string> => {
      const f = join(h.userData.current, `model-${++seed}.traineddata`)
      writeFileSync(f, fakeTraineddata([17, 18, 21, 22, 23], 500, seed))
      h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [f] })
      const r = (await call(LANG_CHANNELS.installFile, fromApp)) as LangInstallResult
      if (r.ok || r.error !== 'needs-confirmation') throw new Error('expected a confirmation')
      expect(staged()).toHaveLength(1)
      return r.token
    }
    beforeEach(() => {
      validate.mockClear()
      setLangValidator(validate)
    })

    it('a confirmation from anywhere but the app window’s top frame does nothing', async () => {
      const token = await stage()
      for (const from of [fromSubframe, fromOther]) {
        expect(await call(LANG_CHANNELS.installUntrusted, from, token)).toEqual({
          ok: false,
          error: 'cancelled'
        })
        expect(await call(LANG_CHANNELS.discardUntrusted, from, token)).toBeUndefined()
      }
      // Neither tried, installed nor deleted: the question is still the user's to answer.
      expect(validate).not.toHaveBeenCalled()
      expect(staged()).toHaveLength(1)
      await call(LANG_CHANNELS.discardUntrusted, fromApp, token)
      expect(staged()).toEqual([])
      expect(await call(LANG_CHANNELS.installUntrusted, fromApp, token)).toEqual({
        ok: false,
        error: 'expired'
      })
      expect(validate).not.toHaveBeenCalled()
    })

    it('takes a token main could have minted and nothing else', async () => {
      const token = await stage()
      const bad = ['x', token.slice(1), `${token}0`, token.toUpperCase() + '!', '../a', 42, null]
      for (const t of [...bad, 'G'.repeat(32), { token }]) {
        expect(() => call(LANG_CHANNELS.installUntrusted, fromApp, t)).toThrow(/invalid token/)
        await expect(call(LANG_CHANNELS.discardUntrusted, fromApp, t)).rejects.toThrow(
          /invalid token/
        )
      }
      expect(validate).not.toHaveBeenCalled()
      expect(staged()).toHaveLength(1)
      await call(LANG_CHANNELS.discardUntrusted, fromApp, token)
    })

    it('confirmed: the trial runs, the file is installed; only the app window can remove it, by its code', async () => {
      const token = await stage()
      const r = (await call(LANG_CHANNELS.installUntrusted, fromApp, token)) as LangInstallResult
      if (!r.ok) throw new Error(r.error)
      expect(validate).toHaveBeenCalledTimes(1)
      expect(r.code).toMatch(USER_LANG_RE)
      expect(installed.at(-1)).toHaveProperty(r.code)
      const listed = (): boolean =>
        langPacks()
          .list()
          .some((l) => l.code === r.code)
      for (const from of [fromSubframe, fromOther])
        expect(await call(LANG_CHANNELS.removeUser, from, r.code)).toBe(false)
      for (const bad of ['eng', 'rus', '../a', `${r.code}/../x`, r.code.toUpperCase(), 42, null])
        expect(() => call(LANG_CHANNELS.removeUser, fromApp, bad)).toThrow(/invalid code/)
      expect(listed()).toBe(true)
      expect(await call(LANG_CHANNELS.removeUser, fromApp, r.code)).toBe(true)
      expect(listed()).toBe(false)
      expect(installed.at(-1)).not.toHaveProperty(r.code)
      expect(readdirSync(userLangDir())).toEqual([])
    })
  })

  it('the login hook only notes proxy challenges with no page behind them', () => {
    const login = h.appListeners.get('login')!
    const spy = vi.spyOn(langPacks(), 'proxyAuthRequested')
    login(
      { preventDefault: vi.fn() },
      null,
      { url: 'https://cdn.jsdelivr.net/x' },
      { isProxy: false }
    )
    login({}, { id: 1 }, { url: 'https://cdn.jsdelivr.net/x' }, { isProxy: true })
    expect(spy).not.toHaveBeenCalled()
    const event = { preventDefault: vi.fn() }
    login(event, null, { url: 'https://cdn.jsdelivr.net/x' }, { isProxy: true })
    expect(spy).toHaveBeenCalledWith('https://cdn.jsdelivr.net/x')
    // Electron's default (cancel the sign-in) stands: PDFx never supplies credentials.
    expect(event.preventDefault).not.toHaveBeenCalled()
  })
})
