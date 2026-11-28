import { useCallback, useEffect } from 'react'
import { findConverter } from '../pdfx/convert'
import {
  importIntoDocs,
  loadIncomingPages,
  protectionFailure,
  withProtectionFailure
} from '../pdfx/source'
import type { ImportedMirror } from '../pdfx/mirror'
import type { IntegrityComparison } from '../pdfx/canonicalize'
import { dedupeNames } from './names'
import { incomingNotice } from '../pdfx/protection'
import type { DocEntry, PageEntry } from '../types'
import { applyExternalDrop } from './external-drop'
import type { Collection } from './useCollection'
import type { DropTarget } from '../canvas/layout'
import type { IncomingFile } from './types'

export type GateDecision = 'cancel' | 'load' | 'skip'

/**
 * Asks the user what to do about tampered edits and resolves to the index of the button they chose:
 * 0 = open without the edits, 1 = load them anyway, 2 = cancel the open. Injected so the mapping can
 * be tested without a `window.api` stub — the button order itself lives in the main process.
 */
export type ConfirmIntegrity = (detail: string) => Promise<number>

/**
 * Tamper gate for a .pdfx's saved edits (shared by File→Open and drop). With no mirror there's
 * nothing to load. If the content still matches the hash the edits were saved against, load them.
 * If it changed, prompt: the user can load the (possibly stale/forged) edits anyway, open without
 * them, or cancel the open entirely.
 */
export async function tamperGate(
  mirror: ImportedMirror | null,
  integrity: IntegrityComparison,
  confirm: ConfirmIntegrity
): Promise<GateDecision> {
  if (!mirror) return 'skip'
  if (!integrity.tampered) return 'load'
  const changed = integrity.changedPages
  const detail =
    changed.length === 0
      ? 'The document content changed since these edits were saved.'
      : changed.length > 10
        ? `${changed.length} pages changed since these edits were saved.`
        : `Page${changed.length > 1 ? 's' : ''} ${changed.join(', ')} changed since these edits were saved.`
  const choice = await confirm(detail)
  return choice === 2 ? 'cancel' : choice === 1 ? 'load' : 'skip'
}

/**
 * The open notice of the protected documents among `docs` (pdfx/protection.ts `incomingNotice`),
 * or null: said when they open, so their restrictions are known before anyone edits them.
 */
export const protectedNotice = (docs: readonly DocEntry[]): string | null => incomingNotice(docs)

/** `tamperGate` bound to the real dialog. */
const gate = (
  mirror: ImportedMirror | null,
  integrity: IntegrityComparison
): Promise<GateDecision> =>
  tamperGate(mirror, integrity, (detail) => window.api.confirmIntegrity(detail))

export function useImport(
  collection: Collection,
  loadEditState: (s: ImportedMirror) => void,
  setBusy: (busy: boolean) => void,
  flash: (message: string) => void
) {
  const { setDocs, docsRef, appendPagesToDoc, insertPagesIntoDoc, spliceDocsAfter } = collection

  const addFiles = useCallback(
    async (files: IncomingFile[]) => {
      if (files.length === 0) return
      setBusy(true)
      const failed: string[] = []
      /** Why the protected ones failed (a password is needed, …), by file name. */
      const why = new Map<string, string>()
      const opened: DocEntry[] = []
      for (const file of files) {
        try {
          const conv = findConverter(file.name, file.data)
          const name = conv ? conv.rename(file.name) : file.name
          const data = conv
            ? await conv.toPdf(file.name, file.data, undefined, file.path)
            : file.data
          const { docs: entries, mirror, integrity } = await importIntoDocs(name, data)
          const decision = await gate(mirror, integrity)
          if (decision === 'cancel') continue // Cancel → don't open this file at all
          setDocs((prev) => [...prev, ...dedupeNames(prev, entries)])
          opened.push(...entries)
          if (decision === 'load' && mirror) loadEditState(mirror)
        } catch (error) {
          console.error(`Failed to import ${file.name}`, error)
          failed.push(file.name)
          const reason = protectionFailure(error)
          if (reason) why.set(file.name, reason)
        }
      }
      setBusy(false)
      const notice = protectedNotice(opened)
      if (failed.length === 1 && why.has(failed[0]))
        flash(`Could not open ${failed[0]}: ${why.get(failed[0])}`)
      else if (failed.length > 0)
        flash(
          `Could not open ${failed.join(', ')}${why.size ? ' (password-protected PDFs aren’t supported yet)' : ''}`
        )
      else if (notice) flash(notice)
    },
    [flash, setBusy, setDocs, loadEditState]
  )

  useEffect(() => {
    const unsubscribe = window.api.onFilesOpened((files) => void addFiles(files))
    void window.api.rendererReady()
    return unsubscribe
  }, [addFiles])

  const openViaDialog = useCallback(async () => {
    await addFiles(await window.api.openFiles())
  }, [addFiles])

  const addPagesToDoc = useCallback(
    async (docId: string) => {
      const files = await window.api.openFiles()
      if (files.length === 0) return
      const doc = docsRef.current.find((d) => d.id === docId)
      if (!doc) return
      setBusy(true)
      try {
        const reference = doc.pages[doc.pages.length - 1]
        const ref = reference ? { width: reference.width, height: reference.height } : undefined
        const pages = await loadIncomingPages(files, ref)
        appendPagesToDoc(docId, pages)
        // Pages of a protected PDF in the user's own document: said now, not first at export.
        const notice = incomingNotice([], pages)
        if (notice) flash(notice)
      } catch (error) {
        console.error('Add page failed', error)
        flash(withProtectionFailure('Could not add pages', error))
      } finally {
        setBusy(false)
      }
    },
    [flash, setBusy, docsRef, appendPagesToDoc]
  )

  const handleExternalDropFiles = useCallback(
    async (files: IncomingFile[], target: DropTarget | null) => {
      if (files.length === 0) return
      if (docsRef.current.length === 0 || !target) {
        await addFiles(files)
        return
      }
      setBusy(true)
      try {
        // What the drop places, for the open notice (addFiles, when it routes there, says its own).
        const placedDocs: DocEntry[] = []
        const placedPages: PageEntry[] = []
        const dropped = await applyExternalDrop(files, target, {
          docs: docsRef.current,
          addFiles,
          insertPagesIntoDoc: (docId, index, entries) => {
            placedPages.push(...entries)
            insertPagesIntoDoc(docId, index, entries)
          },
          spliceDocsAfter: (anchor, newDocs) => {
            placedDocs.push(...newDocs)
            spliceDocsAfter(anchor, newDocs)
          }
        })
        const notice = incomingNotice(placedDocs, placedPages)
        if (notice) flash(notice)
        // Load the saved edits carried by any dropped .pdfx (the pages are already placed, so a
        // tamper "cancel" here just skips the edits rather than removing the pages).
        for (const { mirror, integrity } of dropped) {
          if ((await gate(mirror, integrity)) === 'load' && mirror) loadEditState(mirror)
        }
      } catch (error) {
        console.error('Drop failed', error)
        flash(withProtectionFailure('Could not add files', error))
      } finally {
        setBusy(false)
      }
    },
    [addFiles, insertPagesIntoDoc, spliceDocsAfter, flash, setBusy, docsRef, loadEditState]
  )

  return { addFiles, openViaDialog, addPagesToDoc, handleExternalDropFiles }
}
