// Main's side of the untrusted-language trial (lang-validate.ts): one throwaway
// "pdfx-ocr-validate" child per trial, forked with the validate argument and the session's
// environment rule, killed after its answer, on timeout, on a malformed answer or a network
// attempt, and reported 'crashed' when it dies first. Plus the shared table-of-contents check
// (tessdata-header.ts) and the trial messages' validators.

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  parseMainToValidate,
  parseValidateToMain,
  type ValidateRequest
} from '../../shared/ocr/protocol'
import {
  checkUntrustedTraineddata,
  readTessdataToc,
  stripLangConfig
} from '../../shared/ocr/tessdata-header'
import { VALIDATE_SERVICE_NAME, validateInChild, type ValidateHostDeps } from './lang-validate'
import { fakeTraineddata } from '../../shared/ocr/test-utils/fake-traineddata'
import type { ChildLike, ForkOptions } from './supervisor'

type Listener = (...a: unknown[]) => void

class FakeChild {
  readonly listeners = new Map<string, Listener[]>()
  readonly posted: unknown[] = []
  killed = 0
  pid: number | undefined = undefined
  stdout = { on: vi.fn() }
  stderr = { on: vi.fn() }
  on(event: string, l: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), l])
    return this
  }
  emit(event: string, ...a: unknown[]): void {
    for (const l of this.listeners.get(event) ?? []) l(...a)
  }
  postMessage(m: unknown): void {
    this.posted.push(m)
  }
  kill(): boolean {
    this.killed++
    return true
  }
}

const REQ: ValidateRequest = {
  code: 'qab_cdef',
  path: process.platform === 'win32' ? 'C:\\u\\x.part' : '/u/x.part',
  bytes: 10,
  sha256: 'a'.repeat(64),
  ocrCore: process.platform === 'win32' ? 'C:\\r\\ocr' : '/r/ocr'
}

function deps(over: Partial<ValidateHostDeps> = {}): {
  d: ValidateHostDeps
  children: FakeChild[]
  forks: Array<{ args: string[]; options: ForkOptions }>
} {
  const children: FakeChild[] = []
  const forks: Array<{ args: string[]; options: ForkOptions }> = []
  return {
    children,
    forks,
    d: {
      fork: (_m, args, options) => {
        forks.push({ args, options })
        const c = new FakeChild()
        children.push(c)
        return c as unknown as ChildLike
      },
      modulePath: '/bundle/index.js',
      arg: '--validate',
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', SECRET: 'x' },
      ...over
    }
  }
}

afterEach(() => vi.useRealTimers())

describe('validateInChild', () => {
  it('forks its own child (own service name, the validate argument, SystemRoot only) and kills it after the answer', async () => {
    const { d, children, forks } = deps()
    const p = validateInChild(d, REQ)
    await Promise.resolve()
    expect(forks).toEqual([
      {
        args: ['--validate'],
        options: {
          serviceName: VALIDATE_SERVICE_NAME,
          stdio: 'pipe',
          env: { SystemRoot: 'C:\\Windows' }
        }
      }
    ])
    const c = children[0]
    expect(c.posted).toEqual([]) // nothing before 'spawn'
    c.pid = 42
    c.emit('spawn')
    expect(c.posted).toEqual([{ validateLang: REQ }])
    c.emit('message', { validatedLang: { ok: true, tripwire: 0 } })
    expect(await p).toEqual({ ok: true })
    expect(c.killed).toBe(1)
  })

  it('passes on the child’s verdict, and treats a network attempt or a malformed answer as a crash', async () => {
    for (const [answer, want] of [
      [
        { validatedLang: { ok: false, reason: 'init', tripwire: 0 } },
        { ok: false, reason: 'init' }
      ],
      [{ validatedLang: { ok: true, tripwire: 1 } }, { ok: false, reason: 'crashed' }],
      [{ validatedLang: { ok: true, tripwire: 0, extra: 1 } }, { ok: false, reason: 'crashed' }],
      [
        { validatedLang: { ok: false, reason: 'nope', tripwire: 0 } },
        { ok: false, reason: 'crashed' }
      ]
    ] as const) {
      const { d, children } = deps()
      const p = validateInChild(d, REQ)
      await Promise.resolve()
      children[0].emit('spawn')
      children[0].emit('message', answer)
      expect(await p).toEqual(want)
      expect(children[0].killed).toBe(1)
    }
  })

  it('a child that dies first is "crashed"; one that never answers is killed on timeout', async () => {
    const a = deps()
    const pa = validateInChild(a.d, REQ)
    await Promise.resolve()
    a.children[0].emit('spawn')
    a.children[0].emit('exit', 134)
    expect(await pa).toEqual({ ok: false, reason: 'crashed' })

    vi.useFakeTimers()
    const b = deps({ timeoutMs: 1000 })
    const pb = validateInChild(b.d, REQ)
    await vi.advanceTimersByTimeAsync(0)
    b.children[0].emit('spawn')
    await vi.advanceTimersByTimeAsync(1001)
    expect(await pb).toEqual({ ok: false, reason: 'timeout' })
    expect(b.children[0].killed).toBe(1)
  })

  it('timed out before it had spawned: killed as soon as it does, and never sent the file', async () => {
    vi.useFakeTimers()
    const { d, children } = deps({ timeoutMs: 1000 })
    const p = validateInChild(d, REQ)
    await vi.advanceTimersByTimeAsync(1001)
    expect(await p).toEqual({ ok: false, reason: 'timeout' })
    const [c] = children
    expect(c.killed).toBe(0) // no pid to kill yet
    c.emit('spawn')
    expect(c.posted).toEqual([])
    expect(c.killed).toBe(1)
  })

  it('a fork that throws is "engine-unavailable"; trials run one at a time', async () => {
    const bad = deps({
      fork: () => {
        throw new Error('no utility process')
      }
    })
    expect(await validateInChild(bad.d, REQ)).toEqual({ ok: false, reason: 'engine-unavailable' })
    const { d, children } = deps()
    const p1 = validateInChild(d, REQ)
    const p2 = validateInChild(d, REQ)
    await new Promise((r) => setTimeout(r, 0))
    expect(children).toHaveLength(1)
    children[0].emit('spawn')
    children[0].emit('message', { validatedLang: { ok: true, tripwire: 0 } })
    await p1
    await new Promise((r) => setTimeout(r, 0))
    expect(children).toHaveLength(2)
    children[1].emit('spawn')
    children[1].emit('message', { validatedLang: { ok: true, tripwire: 0 } })
    expect(await p2).toEqual({ ok: true })
  })
})

describe('the trial messages', () => {
  it('main → trial: a user code, absolute paths, a SHA-256; nothing else', () => {
    expect(parseMainToValidate({ validateLang: REQ })).toEqual({ validateLang: REQ })
    for (const bad of [
      { ...REQ, code: 'eng' },
      { ...REQ, path: 'x.part' },
      { ...REQ, sha256: 'x' },
      { ...REQ, bytes: 0 },
      { ...REQ, extra: 1 }
    ])
      expect(() => parseMainToValidate({ validateLang: bad })).toThrow()
  })

  it('trial → main: ok, a known reason, the tripwire count', () => {
    expect(
      parseValidateToMain({ validatedLang: { ok: false, reason: 'stderr', tripwire: 0 } })
    ).toEqual({
      validatedLang: { ok: false, reason: 'stderr', tripwire: 0 }
    })
    expect(() => parseValidateToMain({ validatedLang: { ok: true } })).toThrow()
    expect(() => parseValidateToMain({ validatedLang: { ok: 1, tripwire: 0 } })).toThrow()
  })
})

describe('the table of contents of an unverified file', () => {
  it('accepts an LSTM file; refuses no LSTM model, a lang.config, and anything malformed', () => {
    expect(checkUntrustedTraineddata(fakeTraineddata([17, 18, 21, 22, 23]))).toBeNull()
    expect(checkUntrustedTraineddata(fakeTraineddata([1, 3, 13]))).toBe('no-lstm')
    expect(checkUntrustedTraineddata(fakeTraineddata([0, 17]))).toBe('has-config')
    expect(checkUntrustedTraineddata(new Uint8Array(3))).toBe('not-traineddata')
    expect(checkUntrustedTraineddata(new Uint8Array(400).fill(0xff))).toBe('not-traineddata')
    // An offset past the end of the file.
    const f = fakeTraineddata([17])
    new DataView(f.buffer).setBigInt64(4 + 8 * 17, BigInt(f.length + 10), true)
    expect(checkUntrustedTraineddata(f)).toBe('not-traineddata')
    // A big-endian file (Tesseract reads those too).
    const le = fakeTraineddata([17, 23], 100)
    const be = new Uint8Array(le)
    const v = new DataView(be.buffer)
    v.setInt32(0, 24, false)
    for (let i = 0; i < 24; i++)
      v.setBigInt64(4 + 8 * i, new DataView(le.buffer).getBigInt64(4 + 8 * i, true), false)
    const toc = readTessdataToc(be)
    expect('components' in toc && [...toc.components.keys()]).toEqual([17, 23])
  })

  it('refuses a layout the engine would read differently: components not back to back, in order', () => {
    const at = (f: Uint8Array, entry: number, offset: number): Uint8Array => {
      const out = new Uint8Array(f)
      new DataView(out.buffer).setBigInt64(4 + 8 * entry, BigInt(offset), true)
      return out
    }
    const f = fakeTraineddata([17, 21, 23], 100)
    const header = 4 + 8 * 24
    expect(checkUntrustedTraineddata(f)).toBeNull()
    // Descending offsets.
    expect(checkUntrustedTraineddata(at(f, 21, header + 250))).toBe('not-traineddata')
    // An offset inside the table (with another component where the table ends).
    expect(checkUntrustedTraineddata(at(f, 21, 4))).toBe('not-traineddata')
    expect(checkUntrustedTraineddata(at(f, 17, 4))).toBe('not-traineddata')
    // A gap before the first component: Tesseract reads from the end of the table regardless.
    expect(checkUntrustedTraineddata(at(f, 17, header + 8))).toBe('not-traineddata')
  })

  it('stripLangConfig cuts component 0 out and keeps every other byte, in either byte order', () => {
    const entry = (b: Uint8Array, i: number, le = true): number =>
      Number(new DataView(b.buffer, b.byteOffset).getBigInt64(4 + 8 * i, le))
    const header = 4 + 8 * 24
    const le = fakeTraineddata([0, 17, 23], 100)
    const swapped = new Uint8Array(le)
    const v = new DataView(swapped.buffer)
    v.setInt32(0, 24, false)
    for (let i = 0; i < 24; i++) v.setBigInt64(4 + 8 * i, BigInt(entry(le, i)), false)
    for (const [f, little] of [
      [le, true],
      [swapped, false]
    ] as const) {
      const before = new Uint8Array(f)
      expect(checkUntrustedTraineddata(f)).toBe('has-config')
      const r = stripLangConfig(f)
      if ('problem' in r) throw new Error(r.problem)
      expect(r.stripped).toBe(true)
      expect([0, 17, 23, 5].map((i) => entry(r.bytes, i, little))).toEqual([
        -1,
        header,
        header + 100,
        -1
      ])
      expect(Buffer.from(r.bytes.subarray(header))).toEqual(Buffer.from(f.subarray(header + 100)))
      expect(checkUntrustedTraineddata(r.bytes)).toBeNull()
      expect(Buffer.from(f)).toEqual(Buffer.from(before)) // the input is left alone
    }
    // An empty lang.config is an entry all the same.
    const empty = fakeTraineddata([17, 23], 100)
    new DataView(empty.buffer).setBigInt64(4, BigInt(header), true)
    expect(checkUntrustedTraineddata(empty)).toBe('has-config')
    const e = stripLangConfig(empty)
    expect('bytes' in e && checkUntrustedTraineddata(e.bytes)).toBeNull()
    // Nothing to strip: the same bytes back. Not a traineddata: the reason.
    const plain = fakeTraineddata([17])
    expect(stripLangConfig(plain)).toEqual({ bytes: plain, stripped: false })
    expect(stripLangConfig(new Uint8Array(3))).toEqual({ problem: 'not-traineddata' })
  })
})
