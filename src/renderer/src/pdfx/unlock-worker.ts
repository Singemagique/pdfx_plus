// Worker entry of the owner-password unlock (unlock-client.ts): a PDFium of its own, used for one
// document and thrown away with the worker. Bundled by Vite through the `?worker` import.
import { init } from '@embedpdf/pdfium'
import { unlockOwnerProtected, type UnlockResult } from './protection'
import type { PdfiumModule } from './redact'

interface Scope {
  onmessage: ((e: MessageEvent<{ wasm: ArrayBuffer; bytes: ArrayBuffer }>) => void) | null
  postMessage(message: UnlockResult, transfer?: Transferable[]): void
}
const scope = self as unknown as Scope

scope.onmessage = async (e) => {
  let result: UnlockResult
  try {
    const mod = await init({ wasmBinary: e.data.wasm })
    mod.PDFiumExt_Init()
    result = unlockOwnerProtected(mod as unknown as PdfiumModule, new Uint8Array(e.data.bytes))
  } catch {
    result = { ok: false, reason: 'crash' }
  }
  scope.postMessage(result, result.ok ? [result.bytes.buffer as ArrayBuffer] : [])
}
