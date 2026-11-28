// The OCR store and protected sources (DESIGN.md §3.0 #17). An owner-password source is decrypted
// when it is opened (pdfx/protection.ts), so its PdfSource.bytes are the PLAINTEXT: when its
// permissions do not allow adding searchable text, those bytes must never reach the OCR process.
// The store guards that itself (`locked`): no Stage 0, no `open` whatever asks (a request, a
// Replace, automatic recognition after Find found a scan, the dialog's prepare), and every page is
// answered `protected` locally. Each case below asserts zero `open` posts.

import { afterEach, describe, expect, it } from 'vitest'

import { defaultSettings, type Settings } from '../../../shared/settings'
import { makePageKey } from '../edit/model'
import { RIGHT, type SourceProtection } from '../pdfx/protection'
import type { PdfSource } from '../types'
import { createOcrStore, type OcrStore } from './ocr-store'
import {
  FakeOcrPort,
  FakeText,
  doc,
  eagerIdle,
  nativeText,
  pageOf,
  settle,
  source
} from './test-utils/fake-ocr'

const keyOf = (s: PdfSource, i: number): string => makePageKey(s.id, i)

let stores: OcrStore[] = []
afterEach(() => {
  for (const s of stores) s.dispose()
  stores = []
})

function rig(settings: Partial<Settings> = {}, texts = new Map()) {
  const port = new FakeOcrPort()
  const text = new FakeText(texts)
  const all: Settings = { ...defaultSettings('en'), ...settings }
  const store = createOcrStore({ port, text, getSettings: async () => all, idle: eagerIdle })
  stores.push(store)
  return { store, port, text }
}

const protection = (rights: number): SourceProtection => ({
  revision: 6,
  rawP: -3904 | rights,
  rights,
  readable: true
})

/** A scanned (no native text) protected source of `n` pages. */
function protectedScan(id: string, n: number, texts: Map<string, unknown>, rights: number) {
  const s = source(id)
  s.protection = protection(rights)
  for (let i = 0; i < n; i++) texts.set(keyOf(s, i), nativeText(0))
  return s
}

/** Under the 1.1.4-parity rule every protected source is locked, whatever it grants. */
const GRANTS = [0, RIGHT.modify | RIGHT.extract, 0xf3c]

describe('a protected source the store may not send', () => {
  it.each(GRANTS)('rights %i: no Stage 0, no connect, no open, on its own', async (rights) => {
    const texts = new Map()
    const s = protectedScan('p', 3, texts, rights)
    const { store, port, text } = rig({}, texts)
    store.reconcile([doc('d', [0, 1, 2].map((i) => pageOf(s, i)))]) // prettier-ignore
    await settle(20)
    expect(text.reads).toEqual([]) // Stage 0 never read it
    expect(port.connects).toBe(0)
    expect(port.of('open')).toEqual([])
  })

  it('an explicit Recognize skips every page as protected, posting nothing', async () => {
    const texts = new Map()
    const s = protectedScan('p', 2, texts, 0)
    const { store, port } = rig({}, texts)
    store.reconcile([doc('d', [pageOf(s, 0), pageOf(s, 1)])])
    const id = store.recognize([keyOf(s, 0), keyOf(s, 1)])!
    await settle()
    expect(port.of('open')).toEqual([])
    expect(port.recognizes()).toEqual([])
    expect(store.getSnapshot().batches.find((b) => b.id === id)).toMatchObject({
      state: 'done',
      skipped: 2,
      recognized: 0,
      total: 2
    })
    expect(store.getPageState(keyOf(s, 0))).toMatchObject({ pageClass: 'protected', skip: 'protected' }) // prettier-ignore
  })

  it('Replace posts nothing either', async () => {
    const texts = new Map()
    const s = protectedScan('p', 1, texts, RIGHT.modify | RIGHT.extract)
    const { store, port } = rig({}, texts)
    store.reconcile([doc('d', [pageOf(s, 0)])])
    store.replace([keyOf(s, 0)], ['eng'])
    await settle()
    expect(port.of('open')).toEqual([])
    expect(port.recognizes()).toEqual([])
  })

  it('automatic recognition after Find found an empty page posts nothing', async () => {
    const texts = new Map()
    const s = protectedScan('p', 2, texts, 0xf3c)
    const { store, port, text } = rig({ 'ocr.autoRecognizeOpened': true }, texts)
    store.reconcile([doc('d', [pageOf(s, 0), pageOf(s, 1)])])
    await settle()
    // Find's full extraction stored page 2's (empty) text: what opens a normal source's gate.
    text.extracted(keyOf(s, 1), nativeText(0))
    await settle()
    expect(port.connects).toBe(0)
    expect(port.of('open')).toEqual([])
    // The automatic request still ran, and said why it did nothing.
    expect(store.getSnapshot().batches).toMatchObject([{ kind: 'auto', state: 'done', skipped: 2 }]) // prettier-ignore
  })

  it("the dialog's prepare answers its pages locally (protected), posting nothing", async () => {
    const texts = new Map()
    const s = protectedScan('p', 2, texts, 0)
    const { store, port } = rig({}, texts)
    store.reconcile([doc('d', [pageOf(s, 0), pageOf(s, 1)])])
    store.prepare([keyOf(s, 0)])
    await settle()
    expect(port.of('open')).toEqual([])
    expect(store.getPageState(keyOf(s, 1))).toMatchObject({ pageClass: 'protected', triaged: true })
  })

  it('next to an ordinary scan: only the ordinary bytes are opened', async () => {
    const texts = new Map()
    const locked = protectedScan('p', 1, texts, 0)
    const plain = source('scan')
    texts.set(keyOf(plain, 0), nativeText(0))
    const { store, port } = rig({}, texts)
    store.reconcile([doc('a', [pageOf(locked, 0)]), doc('b', [pageOf(plain, 0)])])
    store.recognize([keyOf(locked, 0), keyOf(plain, 0)])
    await settle()
    const opens = port.of('open')
    expect(opens).toHaveLength(1)
    expect(new Uint8Array(opens[0].bytes)).toEqual(plain.bytes)
  })
})
