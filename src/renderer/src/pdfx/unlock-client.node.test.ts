// The renderer side of the owner-password unlock (unlock-client.ts), with a fake Worker: the size
// cap, each way a worker can end (an answer, an error, an unreadable message, a hang), and that the
// worker is always terminated and the wasm transferred, never shared.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class FakeWorker {
  static made: FakeWorker[] = []
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: ((e: { preventDefault: () => void }) => void) | null = null
  onmessageerror: (() => void) | null = null
  posted: { message: { wasm: ArrayBuffer; bytes: ArrayBuffer }; transfer: Transferable[] }[] = []
  terminate = vi.fn()
  constructor() {
    FakeWorker.made.push(this)
  }
  postMessage(message: { wasm: ArrayBuffer; bytes: ArrayBuffer }, transfer: Transferable[]): void {
    this.posted.push({ message, transfer })
  }
}

vi.mock('./unlock-worker?worker', () => ({ default: FakeWorker }))
vi.mock('@embedpdf/pdfium/pdfium.wasm?url', () => ({ default: 'pdfium.wasm' }))

const fetchMock = vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(8) }))

beforeEach(() => {
  FakeWorker.made = []
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** The module afresh (its wasm cache is module state). */
async function client(): Promise<typeof import('./unlock-client')> {
  vi.resetModules()
  return await import('./unlock-client')
}

/** Let the wasm fetch settle and the worker be made. */
const tick = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('unlockInWorker', () => {
  it('too large: answered at once, no worker, no wasm fetched', async () => {
    const { unlockInWorker, MAX_UNLOCK_BYTES } = await client()
    const big = { length: MAX_UNLOCK_BYTES + 1 } as Uint8Array
    expect(await unlockInWorker(big)).toEqual({ ok: false, reason: 'too-large' })
    expect(FakeWorker.made).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('an answer resolves, terminates the worker, and sends copies by transfer', async () => {
    const { unlockInWorker } = await client()
    const bytes = new Uint8Array([1, 2, 3])
    const p = unlockInWorker(bytes)
    await tick()
    const w = FakeWorker.made[0]
    const [{ message, transfer }] = w.posted
    expect(transfer).toEqual([message.bytes, message.wasm])
    expect(new Uint8Array(message.bytes)).toEqual(bytes)
    expect(message.bytes).not.toBe(bytes.buffer) // the caller keeps its own bytes
    const answer = { ok: true, bytes: new Uint8Array([9]), revision: 6, rawP: -4 }
    w.onmessage!({ data: answer })
    expect(await p).toBe(answer)
    expect(w.terminate).toHaveBeenCalledTimes(1)
  })

  it('a worker error is a crash, and terminates it', async () => {
    const { unlockInWorker } = await client()
    const p = unlockInWorker(new Uint8Array([1]))
    await tick()
    const w = FakeWorker.made[0]
    const preventDefault = vi.fn()
    w.onerror!({ preventDefault })
    expect(await p).toEqual({ ok: false, reason: 'crash' })
    expect(preventDefault).toHaveBeenCalled()
    expect(w.terminate).toHaveBeenCalledTimes(1)
    // A late answer changes nothing (the promise is settled, the worker terminated once).
    w.onmessage!({ data: { ok: true } })
    expect(w.terminate).toHaveBeenCalledTimes(1)
  })

  it('an unreadable message is a crash', async () => {
    const { unlockInWorker } = await client()
    const p = unlockInWorker(new Uint8Array([1]))
    await tick()
    FakeWorker.made[0].onmessageerror!()
    expect(await p).toEqual({ ok: false, reason: 'crash' })
  })

  it('a worker that never answers times out (view-only), and is terminated', async () => {
    vi.useFakeTimers()
    const { unlockInWorker, unlockTimeoutMs } = await client()
    const bytes = new Uint8Array(4 * 2 ** 20)
    const p = unlockInWorker(bytes)
    await tick()
    const w = FakeWorker.made[0]
    expect(unlockTimeoutMs(bytes.length)).toBe(22_000) // 20 s + 0.5 s per MiB
    await vi.advanceTimersByTimeAsync(21_999)
    expect(w.terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await p).toEqual({ ok: false, reason: 'timeout' })
    expect(w.terminate).toHaveBeenCalledTimes(1)
  })

  it('a failed wasm fetch is a crash, and the next unlock fetches again', async () => {
    const { unlockInWorker } = await client()
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    expect(await unlockInWorker(new Uint8Array([1]))).toEqual({ ok: false, reason: 'crash' })
    expect(FakeWorker.made).toHaveLength(0)
    const p = unlockInWorker(new Uint8Array([1]))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    FakeWorker.made[0].onmessage!({ data: { ok: false, reason: 'load', code: 4 } })
    expect(await p).toEqual({ ok: false, reason: 'load', code: 4 })
  })
})
