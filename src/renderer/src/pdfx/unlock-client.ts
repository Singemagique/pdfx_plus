// Renderer side of the owner-password unlock (protection.ts). Each encrypted source is decrypted by
// a PDFium of its own in a dedicated Worker that is terminated afterwards, never by the shared
// instance the redaction pass uses (pdfium.ts):
// - WASM memory never shrinks, and the unlock needs about twice the file [measured, Node: a 63 MB
//   file peaked at 134 MB], so the shared instance would keep that for the whole session;
// - PDFium aborts when its heap runs out (DESIGN.md §3.0 #15), and an aborted instance is not safe
//   to reuse: a crash here only ends this worker, and the source opens view-only;
// - the decrypt itself (about 24 MB/s for AES-256, 44 MB/s for RC4 [measured, Node]) stays off the
//   renderer thread.
// The page calls this only for a file pdf.js reported as encrypted (source.ts).
import UnlockWorker from './unlock-worker?worker'
import wasmUrl from '@embedpdf/pdfium/pdfium.wasm?url'
import type { UnlockResult } from './protection'

/**
 * The largest encrypted file the unlock takes on. Its PDFium heap holds the file and its rewrite
 * (about 2x) plus PDFium's own structures, and a PDFium heap aborted at 1.6 GB in PR0 [measured];
 * 512 MiB keeps the peak near 1.1 GB [est]. A larger encrypted file opens view-only.
 */
export const MAX_UNLOCK_BYTES = 512 * 1024 * 1024

let wasm: Promise<ArrayBuffer> | null = null

function wasmBinary(): Promise<ArrayBuffer> {
  if (!wasm)
    wasm = fetch(wasmUrl)
      .then((r) => r.arrayBuffer())
      .catch((e) => {
        wasm = null
        throw e
      })
  return wasm
}

/**
 * How long one unlock may take before its worker is terminated and the source opens view-only:
 * a crafted file can keep PDFium looping, and the open waits on the unlock (busy overlay held).
 * 20 s plus 0.5 s per MiB [est]: the decrypt runs at 24-44 MB/s and the pdf-lib check is a parse
 * [measured, Node], so a genuine file stays far inside it; 512 MiB gets about 4.6 min.
 */
export const unlockTimeoutMs = (size: number): number => 20_000 + (500 * size) / 2 ** 20

/** Decrypt `bytes` (owner password only) in a throwaway worker. Never throws. */
export async function unlockInWorker(bytes: Uint8Array): Promise<UnlockResult> {
  if (bytes.length > MAX_UNLOCK_BYTES) return { ok: false, reason: 'too-large' }
  let bin: ArrayBuffer
  try {
    bin = await wasmBinary()
  } catch {
    return { ok: false, reason: 'crash' }
  }
  return new Promise<UnlockResult>((resolve) => {
    const worker = new UnlockWorker()
    let settled = false
    const done = (r: UnlockResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.terminate()
      resolve(r)
    }
    const timer = setTimeout(
      () => done({ ok: false, reason: 'timeout' }),
      unlockTimeoutMs(bytes.length)
    )
    worker.onmessage = (e: MessageEvent<UnlockResult>) => done(e.data)
    worker.onerror = (e) => {
      e.preventDefault()
      done({ ok: false, reason: 'crash' })
    }
    worker.onmessageerror = () => done({ ok: false, reason: 'crash' })
    const copy = bytes.slice()
    const module = bin.slice(0)
    worker.postMessage({ wasm: module, bytes: copy.buffer }, [copy.buffer, module])
  })
}
