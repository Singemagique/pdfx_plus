import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usePaste } from './usePaste'
import { imageToPdf } from '../pdfx/images'
import { importIntoDocs, loadIncomingPages } from '../pdfx/source'
import type { Collection } from './useCollection'
import type { DocEntry, PageEntry, PdfSource } from '../types'

vi.mock('../pdfx/images', () => ({ imageToPdf: vi.fn() }))
vi.mock('../pdfx/source', () => ({
  importIntoDocs: vi.fn(),
  loadIncomingPages: vi.fn(),
  loadSource: vi.fn(),
  pagesFromSource: vi.fn(),
  withProtectionFailure: (m: string) => m
}))
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

/** An empty collection with nothing selected, so the paste takes the "new document" branch. */
const emptyCollection = () =>
  ({
    docs: [],
    selected: null,
    setDocs: vi.fn(),
    insertPagesAfter: vi.fn(),
    pasteAfterSelected: vi.fn()
  }) as unknown as Collection

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  Object.defineProperty(window, 'api', {
    value: {
      readClipboardFiles: vi.fn(async () => []),
      readClipboardImage: vi.fn(async () => PNG)
    },
    configurable: true,
    writable: true
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

/** Mount usePaste in a throwaway component and hand back its handlePaste. */
async function mountPaste(
  setBusy: (busy: boolean) => void,
  flash: (message: string) => void
): Promise<() => Promise<void>> {
  let captured: (() => Promise<void>) | null = null
  const Harness = (): null => {
    captured = usePaste(
      emptyCollection(),
      vi.fn(async () => {}),
      setBusy,
      flash
    ).handlePaste
    return null
  }
  await act(async () => {
    root.render(createElement(Harness))
  })
  if (!captured) throw new Error('handlePaste was never produced')
  return captured
}

describe('pasteImage holds `busy` like its pasteFiles sibling', () => {
  it('raises and clears busy around a clipboard-image paste', async () => {
    const busyCalls: boolean[] = []
    vi.mocked(imageToPdf).mockResolvedValue(new Uint8Array([1]))
    vi.mocked(importIntoDocs).mockResolvedValue({
      docs: [],
      mirror: null,
      integrity: { tampered: false, changedPages: [] }
    })

    const handlePaste = await mountPaste((b) => busyCalls.push(b), vi.fn())
    await act(async () => {
      await handlePaste()
    })

    expect(importIntoDocs).toHaveBeenCalled()
    // Not just "busy was touched": it must go up before the work and come back down after.
    expect(busyCalls).toEqual([true, false])
  })

  it('still clears busy when the image paste fails', async () => {
    const busyCalls: boolean[] = []
    const flash = vi.fn()
    vi.mocked(imageToPdf).mockRejectedValue(new Error('bad png'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const handlePaste = await mountPaste((b) => busyCalls.push(b), flash)
    await act(async () => {
      await handlePaste()
    })

    expect(flash).toHaveBeenCalledWith('Could not paste image')
    expect(busyCalls).toEqual([true, false])
    consoleError.mockRestore()
  })
})

describe('pasted pages of a protected PDF are announced (pdfx/protection.ts incomingNotice)', () => {
  const sourceOf = (id: string, rights?: number): PdfSource => {
    const s: PdfSource = { id, bytes: new Uint8Array(), pdf: null as never }
    if (rights !== undefined)
      s.protection = { revision: 6, rawP: -3904 | rights, rights, readable: true, fileName: 'Secret' } // prettier-ignore
    return s
  }
  const pageOf = (s: PdfSource): PageEntry => ({ id: `${s.id}-0`, source: s, pageIndex: 0, width: 1, height: 1 }) // prettier-ignore

  /** Paste one file after the selected page of document "Mine"; returns insertPagesAfter. */
  async function pasteAfterPage(flash: (m: string) => void): Promise<ReturnType<typeof vi.fn>> {
    window.api.readClipboardFiles = vi.fn(async () => [{ name: 'Secret.pdf', data: new Uint8Array([1]) }]) // prettier-ignore
    const mine: DocEntry = { id: 'Mine', name: 'Mine', pages: [pageOf(sourceOf('m'))] }
    const insertPagesAfter = vi.fn()
    const collection = {
      docs: [mine],
      selected: { docId: 'Mine', pageId: 'm-0' },
      setDocs: vi.fn(),
      insertPagesAfter,
      pasteAfterSelected: vi.fn()
    } as unknown as Collection
    let handle: (() => Promise<void>) | null = null
    const Harness = (): null => {
      handle = usePaste(
        collection,
        vi.fn(async () => {}),
        vi.fn(),
        flash
      ).handlePaste
      return null
    }
    await act(async () => root.render(createElement(Harness)))
    await act(async () => handle!())
    return insertPagesAfter
  }

  it('by their protected file', async () => {
    const flash = vi.fn()
    vi.mocked(loadIncomingPages).mockResolvedValue([pageOf(sourceOf('s', 0x400))])
    expect(await pasteAfterPage(flash)).toHaveBeenCalled()
    expect(flash).toHaveBeenCalledWith(
      '“Secret” is protected: its pages can be exported and reordered, but not changed.'
    )
  })

  it('an unprotected PDF says nothing', async () => {
    const flash = vi.fn()
    vi.mocked(loadIncomingPages).mockResolvedValue([pageOf(sourceOf('p'))])
    await pasteAfterPage(flash)
    expect(flash).not.toHaveBeenCalled()
  })
})
