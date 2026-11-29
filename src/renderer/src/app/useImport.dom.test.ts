// useImport's open notice for protected PDFs (pdfx/protection.ts `incomingNotice`): said when a
// protected file opens, AND when its pages land in a document that is already open (Add pages, a
// drop into a document), so restricted pages never arrive silently and first show at export.

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useImport } from './useImport'
import { importIntoDocs, loadIncomingPages } from '../pdfx/source'
import type { SourceProtection } from '../pdfx/protection'
import type { Collection } from './useCollection'
import type { DocEntry, PageEntry, PdfSource } from '../types'

vi.mock('../pdfx/source', () => ({
  importIntoDocs: vi.fn(),
  loadIncomingPages: vi.fn(),
  protectionFailure: () => null,
  withProtectionFailure: (m: string) => m
}))
vi.mock('../pdfx/convert', () => ({ findConverter: () => null }))
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CLEAN = { tampered: false, changedPages: [] }
const prot = (rights: number, fileName?: string): SourceProtection => ({
  revision: 6,
  rawP: -3904 | rights,
  rights,
  readable: true,
  ...(fileName ? { fileName } : {})
})
const sourceOf = (id: string, protection?: SourceProtection): PdfSource => {
  const s: PdfSource = { id, bytes: new Uint8Array(), pdf: null as never }
  if (protection) s.protection = protection
  return s
}
const pagesOf = (s: PdfSource, n = 1): PageEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `${s.id}-${i}`,
    source: s,
    pageIndex: i,
    width: 1,
    height: 1
  }))
const docOf = (name: string, s: PdfSource): DocEntry => ({ id: name, name, pages: pagesOf(s) })
const file = (name: string) => ({ name, data: new Uint8Array([0x25, 0x50, 0x44, 0x46]) })

let root: Root
let container: HTMLDivElement
let openFiles: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  openFiles = vi.fn(async () => [file('Secret.pdf')])
  Object.defineProperty(window, 'api', {
    value: {
      onFilesOpened: () => () => {},
      rendererReady: async () => {},
      openFiles,
      confirmIntegrity: async () => 0
    },
    configurable: true,
    writable: true
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function mount(docs: DocEntry[], flash: (m: string) => void) {
  const collection = {
    setDocs: vi.fn(),
    docsRef: { current: docs },
    appendPagesToDoc: vi.fn(),
    insertPagesIntoDoc: vi.fn(),
    spliceDocsAfter: vi.fn()
  }
  let api: ReturnType<typeof useImport> | null = null
  function Probe(): null {
    api = useImport(collection as unknown as Collection, vi.fn(), vi.fn(), flash)
    return null
  }
  await act(async () => root.render(createElement(Probe)))
  return { api: api!, collection }
}

describe('useImport: the protected-PDF notice', () => {
  it('Open: flashes the notice of a protected file', async () => {
    const flash = vi.fn()
    vi.mocked(importIntoDocs).mockResolvedValue({
      docs: [docOf('Contract', sourceOf('c', prot(0x400)))],
      mirror: null,
      integrity: CLEAN
    })
    const { api } = await mount([], flash)
    await act(async () => api.addFiles([file('Contract.pdf')]))
    expect(flash).toHaveBeenCalledWith(
      '“Contract” is protected: its pages can be exported and reordered, but not changed.'
    )
  })

  it('Open of several: every protected one is counted, not only the first', async () => {
    const flash = vi.fn()
    vi.mocked(importIntoDocs)
      .mockResolvedValueOnce({ docs: [docOf('A', sourceOf('a', prot(0x400)))], mirror: null, integrity: CLEAN }) // prettier-ignore
      .mockResolvedValueOnce({ docs: [docOf('B', sourceOf('b', prot(0x8)))], mirror: null, integrity: CLEAN }) // prettier-ignore
    const { api } = await mount([], flash)
    await act(async () => api.addFiles([file('A.pdf'), file('B.pdf')]))
    expect(flash).toHaveBeenCalledWith(
      '“A” is protected: its pages can be exported and reordered, but not changed. · and 1 more protected document'
    )
  })

  it('Add pages: pages of a protected PDF in an open document are announced, by file', async () => {
    const flash = vi.fn()
    const mine = docOf('Mine', sourceOf('m'))
    const added = pagesOf(sourceOf('s', prot(0, 'Secret')), 2)
    vi.mocked(loadIncomingPages).mockResolvedValue(added)
    const { api, collection } = await mount([mine], flash)
    await act(async () => api.addPagesToDoc('Mine'))
    expect(collection.appendPagesToDoc).toHaveBeenCalledWith('Mine', added)
    expect(flash).toHaveBeenCalledWith(
      '“Secret” is protected: its permissions don’t allow changes or copying its pages.'
    )
  })

  it('Add pages of an unprotected PDF says nothing', async () => {
    const flash = vi.fn()
    vi.mocked(loadIncomingPages).mockResolvedValue(pagesOf(sourceOf('p')))
    const { api } = await mount([docOf('Mine', sourceOf('m'))], flash)
    await act(async () => api.addPagesToDoc('Mine'))
    expect(flash).not.toHaveBeenCalled()
  })

  it('a drop into an open document announces the protected pages it placed', async () => {
    const flash = vi.fn()
    const mine = docOf('Mine', sourceOf('m'))
    vi.mocked(importIntoDocs).mockResolvedValue({
      docs: [docOf('Secret', sourceOf('s', prot(0x8, 'Secret')))],
      mirror: null,
      integrity: CLEAN
    })
    const { api, collection } = await mount([mine], flash)
    await act(
      async () =>
      api.handleExternalDropFiles([file('Secret.pdf')], { kind: 'into', docId: 'Mine', index: 1 } as never) // prettier-ignore
    )
    expect(collection.insertPagesIntoDoc).toHaveBeenCalled()
    expect(flash).toHaveBeenCalledWith(
      expect.stringMatching(/^“Secret” is protected: exports keep its restrictions \(no printing/)
    )
  })
})
