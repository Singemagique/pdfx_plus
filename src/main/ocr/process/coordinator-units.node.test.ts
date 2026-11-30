// The coordinator's placement of split passes' units (1.1.5, unit-plan.ts) with scripted threads:
// the page's own thread reads only its own units, idle threads help (by page rank, capped at
// n − 1, n − 2 for a big page), a helper that dies or hangs gives its unit back, a unit that keeps
// failing is a failure of the page, whose retry is read whole (never split), cancel lets a helper
// finish and discards its answer, a thread reading a unit is never shed or handed a page, and units
// count towards the recycle. A helper that cannot start ends neither its page nor OCR, and one that
// hangs does not use up its page's time: its unit is read a second time. A page triage refuses never has its units read, and the user's own
// language files come and go while other pages' units are being read.

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Heartbeat, PageResult } from '../../../shared/ocr/protocol'
import { recognizeWatchdogMs } from './budget'
import { Coordinator, unitBytesCap } from './coordinator'
import {
  FakePort,
  INIT,
  LIMITS,
  harness,
  recognized,
  settle,
  triaged,
  unitRead,
  unitsOf,
  type FakeRecognizer,
  type Harness,
  type HarnessOptions,
  type RecognizeMsg,
  type UnitMsg
} from '../test-utils/fake-threads'
import { ENGINE_DATA } from './engine-manifest'
import type { FromRaster, FromRecognize } from './thread-messages'
import { UNIT_LANGS } from './unit-plan'

const PAGE = { userUnit: 1, width: 612, height: 792 }
const FAKE = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const

let live: Coordinator[] = []
afterEach(() => {
  for (const c of live) c.dispose()
  live = []
  vi.useRealTimers()
})

async function start(
  opts: HarnessOptions = {}
): Promise<{ h: Harness; c: Coordinator; port: FakePort }> {
  const h = harness(opts)
  const c = new Coordinator(h.deps)
  live.push(c)
  h.parent.send(INIT)
  const port = new FakePort()
  h.parent.send({ port: {} }, [port])
  await settle()
  return { h, c, port }
}

async function open(port: FakePort, src: string): Promise<void> {
  port.send({ open: { src, bytes: new Uint8Array(64).fill(0x25) } })
  await settle()
}

function recognize(
  port: FakePort,
  jobId: string,
  src: string,
  idx: number[],
  dpi = 72,
  page = PAGE
): void {
  port.send({
    recognize: {
      jobId,
      src,
      pages: idx.map((index) => ({ index, ...page })),
      opts: { langs: ['eng'], renderDpi: dpi }
    }
  })
}

const results = (port: FakePort): Array<{ jobId: string; index: number; page: PageResult }> =>
  port.of('result') as Array<{ jobId: string; index: number; page: PageResult }>

type Held = { msg: UnitMsg; thread: FakeRecognizer }

/** Every page splits its first pass into `k` units, except one asked to be read whole. */
const splitting =
  (k: number): HarnessOptions['recognize'] =>
  (m, t) =>
    m.noUnits ? recognized(m, t) : unitsOf(m, k)

/** Each time a thread was handed a page: was it told to read it whole? */
const runs = (h: Harness): boolean[] =>
  h.recognizers.flatMap((r) => r.jobs).map((j) => j.noUnits === true)

/** Which threads read which (task, unit). */
function placements(h: Harness): Array<{ thread: number; taskId: number; index: number }> {
  return h.recognizers.flatMap((r, thread) =>
    r.units.map((u) => ({ thread, taskId: u.taskId, index: u.index }))
  )
}

describe('units: placement', () => {
  it('n = 1: every unit runs on the page’s own thread, and the page resumes with them in order', async () => {
    const { h, port } = await start({ threads: 1, recognize: splitting(4) })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(80)
    expect(h.recognizers).toHaveLength(1)
    const t = h.recognizers[0]
    expect(t.units.map((u) => u.index)).toEqual([0, 1, 2, 3])
    expect(t.unitsDone).toHaveLength(1)
    expect(t.unitsDone[0].hocr).toEqual(['u0', 'u1', 'u2', 'u3'])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    // The units go with their recipe, the page's languages and the batch's shared buffer.
    expect(t.units[0]).toMatchObject({ langs: ['eng'], recipe: { thresholding: 0, dpi: 72 } })
    expect(t.units[0].data).toBeInstanceOf(SharedArrayBuffer)
  })

  it('idle threads help, at most n − 1 of them, and each unit is read exactly once', async () => {
    const { h, c, port } = await start({ threads: 3, recognize: splitting(8) })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(120)
    expect(h.recognizers.length).toBe(3)
    const p = placements(h)
    expect(p.map((x) => x.index).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(new Set(p.map((x) => x.thread)).size).toBe(3)
    expect(h.recognizers[0].unitsDone[0].hocr).toEqual([
      'u0',
      'u1',
      'u2',
      'u3',
      'u4',
      'u5',
      'u6',
      'u7'
    ])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    expect(c.snapshot()).toMatchObject({ unitsRunning: 0, helpers: 0 })
    // The heartbeat counts them, by who read them.
    h.parent.send({ heartbeat: {} })
    const own = p.filter((x) => x.thread === 0).length
    expect((h.parent.of('heartbeat') as Heartbeat[]).at(-1)!.units).toEqual({
      own,
      helpers: 8 - own
    })
  })

  it('answers out of order still resume the page with the units in order', async () => {
    const held: { msg: UnitMsg; thread: FakeRecognizer }[] = []
    const { h, port } = await start({
      threads: 2,
      recognize: splitting(3),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(60)
    // The owner and one helper each hold a unit; answer the helper's first.
    expect(held.map((x) => x.msg.index)).toEqual([0, 1])
    for (const x of [...held].reverse()) x.thread.reply(unitRead(x.msg, x.thread))
    await settle(60)
    for (const x of held.slice(2)) x.thread.reply(unitRead(x.msg, x.thread))
    await settle(60)
    expect(h.recognizers[0].unitsDone[0].hocr).toEqual(['u0', 'u1', 'u2'])
  })

  it('a thread holding a page only ever reads its own page’s units', async () => {
    const { h, port } = await start({ threads: 2, recognize: splitting(5) })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0, 1])
    await settle(150)
    // Two pages on two threads: no thread was idle, so nobody helped.
    for (const r of h.recognizers)
      for (const u of r.units) expect(r.jobs.some((j) => j.taskId === u.taskId)).toBe(true)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok', 'ok'])
  })

  it('a free helper goes to the better-ranked page', async () => {
    // Pages answer `units` only when told; helpers hold their units.
    const pagesHeld: {
      msg: Parameters<NonNullable<HarnessOptions['recognize']>>[0]
      t: FakeRecognizer
    }[] = []
    const unitsHeld: { msg: UnitMsg; thread: FakeRecognizer }[] = []
    const { h, port } = await start({
      threads: 3,
      recognize: (msg, t) => {
        pagesHeld.push({ msg, t })
        return 'hang'
      },
      unit: (msg, thread) => {
        unitsHeld.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    await open(port, 'b')
    recognize(port, 'first', 'a', [0])
    recognize(port, 'second', 'b', [0])
    await settle(60)
    expect(pagesHeld).toHaveLength(2)
    const [a, b] = pagesHeld
    // The worse-ranked page splits first and gets the idle third thread.
    b.t.reply(unitsOf(b.msg, 4))
    await settle(40)
    a.t.reply(unitsOf(a.msg, 4))
    await settle(40)
    const helper = h.recognizers[2]
    expect(helper.units.map((u) => u.taskId)).toEqual([b.msg.taskId])
    // The helper answers: its next unit is the better-ranked page's.
    const first = unitsHeld.find((x) => x.thread === helper)!
    helper.reply(unitRead(first.msg, helper))
    await settle(40)
    expect(helper.units.map((u) => u.taskId)).toEqual([b.msg.taskId, a.msg.taskId])
  })

  it('a big page gets at most n − 2 helpers (none at n = 2)', async () => {
    for (const [threads, maxHelpers] of [
      [2, 0],
      [4, 2]
    ] as const) {
      const { h, port } = await start({
        threads,
        recognize: splitting(8),
        unit: () => 'hang',
        budgets: { bigPagePixels: 1000 }
      })
      await open(port, 'a')
      recognize(port, 'j', 'a', [0])
      await settle(80)
      const owner = h.recognizers.find((r) => r.jobs.length > 0)!
      const helpers = h.recognizers.filter((r) => r !== owner && r.units.length > 0)
      expect(helpers.length).toBe(maxHelpers)
      expect(owner.units).toHaveLength(1)
    }
  })

  it('a big page waits for a helper still reading a cancelled page’s unit', async () => {
    const held: Held[] = []
    const { h, port } = await start({
      threads: 3,
      budgets: { bigPagePixels: 1_000_000 },
      recognize: (m, t) => (m.width * m.height > 1_000_000 ? recognized(m, t) : unitsOf(m, 4)),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(60)
    const helpers = h.recognizers.slice(1).filter((r) => r.units.length > 0)
    expect(helpers).toHaveLength(2)
    port.send({ cancel: 'j' })
    await settle(20)
    recognize(port, 'k', 'a', [1], 72, { userUnit: 1, width: 1224, height: 1584 })
    await settle(60)
    const big = (): number =>
      h.recognizers.flatMap((r) => r.jobs).filter((j) => j.width * j.height > 1_000_000).length
    expect(big()).toBe(0)
    for (const x of held.filter((y) => helpers.includes(y.thread)))
      x.thread.reply(unitRead(x.msg, x.thread))
    await settle(80)
    expect(big()).toBe(1)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('after n drops, no new page starts while n threads are still busy', async () => {
    const held: Held[] = []
    let started = 0
    const { h, port } = await start({
      threads: 4,
      recognize: (m) => (++started === 1 ? unitsOf(m, 4) : 'hang'),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(80)
    h.parent.send({ limits: { ...LIMITS, onBattery: true } }) // n = 2
    await settle(20)
    recognize(port, 'k', 'a', [1])
    await settle(60)
    // One helper answers: the page's thread and the other helpers are still at least n = 2.
    const x = held.find((y) => y.thread !== h.recognizers[0])!
    x.thread.reply(unitRead(x.msg, x.thread))
    await settle(60)
    expect(started).toBe(1)
  })

  it('a freed thread reads a waiting unit before it starts a new page', async () => {
    const pages: {
      msg: Parameters<NonNullable<HarnessOptions['recognize']>>[0]
      t: FakeRecognizer
    }[] = []
    const { h, port } = await start({
      threads: 2,
      recognize: (msg, t) => {
        pages.push({ msg, t })
        return 'hang'
      },
      unit: () => 'hang'
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0, 1, 2])
    await settle(80)
    expect(pages).toHaveLength(2)
    pages[0].t.reply(unitsOf(pages[0].msg, 4))
    await settle(40)
    pages[1].t.reply(recognized(pages[1].msg, pages[1].t))
    await settle(60)
    expect(h.recognizers[1].units.map((u) => u.taskId)).toEqual([pages[0].msg.taskId])
    expect(pages).toHaveLength(2)
  })

  it('one queued unit never spawns a thread', async () => {
    const { h, port } = await start({
      threads: 4,
      recognize: splitting(2),
      unit: () => 'hang'
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(80)
    expect(h.recognizers).toHaveLength(1)
  })

  it('a page that does not split never spawns a helper', async () => {
    const { h, port } = await start({ threads: 4 })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(60)
    expect(h.recognizers).toHaveLength(1)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })
})

describe('units: failures', () => {
  it('a helper that dies gives its unit back; the page still completes', async () => {
    let crashed = false
    const { h, port } = await start({
      threads: 2,
      recognize: splitting(4),
      unit: (msg, t) => {
        if (msg.index === 1 && !crashed) {
          crashed = true
          return 'crash'
        }
        return unitRead(msg, t)
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(150)
    expect(crashed).toBe(true)
    expect(placements(h).filter((p) => p.index === 1)).toHaveLength(2)
    expect(h.recognizers[0].unitsDone[0].hocr).toEqual(['u0', 'u1', 'u2', 'u3'])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a helper that errs is retired, and an OOM-shaped unit error halves n', async () => {
    let failed = false
    const { h, c, port } = await start({
      threads: 4,
      recognize: splitting(6),
      unit: (msg, t): FromRecognize => {
        if (t !== h.recognizers[0] && !failed) {
          failed = true
          return {
            type: 'unit-error',
            taskId: msg.taskId,
            batch: msg.batch,
            index: msg.index,
            name: 'OcrOutOfMemory',
            message: 'out of memory: Recognize returned -1',
            tripwire: 0
          }
        }
        return unitRead(msg, t)
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(200)
    expect(failed).toBe(true)
    expect(h.recognizers.some((r) => r.terminated && r.units.length > 0)).toBe(true)
    expect(c.snapshot().concurrency).toBe(2)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a unit that fails twice on helpers: the page is read again, whole', async () => {
    const ownerHeld: UnitMsg[] = []
    const { h, port } = await start({
      threads: 3,
      recognize: splitting(4),
      unit: (msg, t) => {
        if (t === h.recognizers[0]) {
          ownerHeld.push(msg)
          return 'hang' // the page's own thread stays on its first unit
        }
        return msg.index === 2 ? 'crash' : unitRead(msg, t)
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(300)
    expect(ownerHeld.map((u) => u.index)).toEqual([0])
    expect(placements(h).filter((p) => p.index === 2 && p.thread !== 0)).toHaveLength(2)
    expect(h.recognizers[0].terminated).toBe(true) // it was waiting for the units
    expect(runs(h)).toEqual([false, true])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('every helper crashing (own thread healthy but slower): the page is still read, whole', async () => {
    const { h, port } = await start({
      threads: 4,
      recognize: splitting(8),
      unit: (_msg, t) => (t === h.recognizers[0] ? 'hang' : 'crash')
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(400)
    expect(runs(h).filter((whole) => !whole)).toHaveLength(1)
    expect(runs(h).filter((whole) => whole)).toHaveLength(1)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('the whole-page retry keeps the retry limit: failing again fails the page', async () => {
    const { h, port } = await start({
      threads: 2,
      recognize: (m) => (m.noUnits ? 'crash' : unitsOf(m, 3)),
      unit: (_msg, t) => (t === h.recognizers[0] ? 'hang' : 'crash')
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(300)
    expect(runs(h).filter((whole) => whole)).toHaveLength(1)
    expect(runs(h)).toHaveLength(2)
    expect(results(port)[0].page).toMatchObject({ status: 'failed', reason: 'recognize-crash' })
  })

  it('helpers that always OOM halve n until the page’s own thread reads alone', async () => {
    const { h, c, port } = await start({
      threads: 4,
      recognize: splitting(8),
      unit: (msg, t): FromRecognize =>
        t === h.recognizers[0]
          ? unitRead(msg, t)
          : {
              type: 'unit-error',
              taskId: msg.taskId,
              batch: msg.batch,
              index: msg.index,
              name: 'OcrOutOfMemory',
              message: 'out of memory: Init',
              tripwire: 0
            }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(400)
    expect(c.snapshot().concurrency).toBe(1)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a unit failing in the adaptive pass keeps the first result, with no retry', async () => {
    const { h, port } = await start({
      threads: 1,
      recognize: (m, t) => {
        if (m.reuse) return unitsOf(m, 2)
        const r = recognized(m, t) as Extract<FromRecognize, { type: 'result' }>
        r.result.adaptive = { dpi: 144, measured: 10, script: 'xheight' }
        return r
      },
      unit: () => 'crash'
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(200)
    expect(h.recognizers.flatMap((r) => r.jobs).map((j) => !!j.reuse)).toEqual([false, true])
    expect(results(port)[0].page).toMatchObject({ status: 'ok', renderDpi: 72 })
  })

  it.each([
    ['error', {}],
    // What the thread answers when it refuses a unit: never expected for its own, never retried.
    ['unit-error', { batch: 1, index: 1 }]
  ])(
    'a unit failing on the page’s own thread (`%s`) fails the page: re-queued once, read whole',
    async (type, more) => {
      const { h, port } = await start({
        threads: 1,
        recognize: splitting(2),
        unit: (msg, t) =>
          msg.index === 1
            ? ({
                type,
                taskId: msg.taskId,
                ...more,
                name: 'RuntimeError',
                message: 'unreachable',
                tripwire: 0
              } as FromRecognize)
            : unitRead(msg, t)
      })
      await open(port, 'a')
      recognize(port, 'j', 'a', [0])
      await settle(150)
      expect(h.recognizers[0].units.map((u) => u.index)).toEqual([0, 1])
      expect(runs(h)).toEqual([false, true])
      expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    }
  )

  it('the page’s own thread dying on a unit: the same', async () => {
    const { h, port } = await start({
      threads: 1,
      recognize: splitting(2),
      unit: () => 'crash'
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(150)
    expect(runs(h)).toEqual([false, true])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a page that dies before it splits (in the layout) is read whole the second time', async () => {
    const { h, port } = await start({
      threads: 1,
      recognize: (m, t) => (m.noUnits ? recognized(m, t) : 'crash')
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(150)
    expect(runs(h)).toEqual([false, true])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a helper that hangs hits the unit watchdog, is retired, and its unit goes back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    let hung = false
    const { h, port } = await start({
      threads: 2,
      recognize: splitting(3),
      unit: (msg, t) => {
        if (t !== h.recognizers[0] && !hung) {
          hung = true
          return 'hang'
        }
        return unitRead(msg, t)
      }
    })
    await open(port, 'a')
    // A Letter page at 300 DPI: its page watchdog (126 s) outlasts a unit's (60 s).
    recognize(port, 'j', 'a', [0], 300)
    await settle(80)
    expect(hung).toBe(true)
    expect(results(port)).toHaveLength(0)
    vi.advanceTimersByTime(recognizeWatchdogMs(100) + 1)
    await settle(120)
    expect(h.recognizers[1].terminated).toBe(true)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a unit that hangs two helpers: the page is read whole, before its own watchdog', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { h, port } = await start({
      threads: 2,
      recognize: splitting(3),
      unit: () => 'hang'
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0], 300)
    await settle(80)
    for (let i = 0; i < 2; i++) {
      expect(runs(h)).toEqual([false])
      vi.advanceTimersByTime(recognizeWatchdogMs(100) + 1)
      await settle(80)
    }
    expect(runs(h).sort()).toEqual([false, true])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a unit’s watchdog ends with it: it never retires the helper during its next unit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const held: Held[] = []
    const { h, port } = await start({
      threads: 2,
      recognize: splitting(5),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0], 300)
    await settle(80)
    const helper = h.recognizers[1]
    vi.advanceTimersByTime(40_000)
    const x = held.find((y) => y.thread === helper)!
    helper.reply(unitRead(x.msg, helper))
    await settle(40)
    expect(helper.units).toHaveLength(2)
    vi.advanceTimersByTime(30_000) // 70 s after the first unit, 30 s into the second
    await settle(40)
    expect(helper.terminated).toBe(false)
  })

  it.each([
    ['an error', new Error('Cannot find module'), 4],
    [
      'out of memory',
      Object.assign(new Error('Worker terminated due to reaching memory limit'), {
        code: 'ERR_WORKER_OUT_OF_MEMORY'
      }),
      1
    ]
  ])(
    'helpers that die before they start (%s): the page’s own thread reads every unit, OCR stays on',
    async (_, err, n) => {
      const { h, c, port } = await start({
        threads: 4,
        recognize: splitting(8),
        holdRecognizeReady: true
      })
      await open(port, 'a')
      // Two pages in turn: what the first one's helpers did is not held against the second.
      for (const index of [0, 1]) {
        recognize(port, `j${index}`, 'a', [index])
        await settle(40)
        h.recognizers[0].releaseReady()
        for (let round = 0; round < 10; round++) {
          await settle(60)
          for (const r of h.recognizers.slice(1)) if (!r.terminated) r.crash(err)
        }
      }
      expect(results(port).map((r) => r.page.status)).toEqual(['ok', 'ok'])
      expect(runs(h)).toEqual([false, false]) // split, and never read again
      // Each page: the three helpers started together, and none after the first death.
      expect(h.recognizers).toHaveLength(n === 1 ? 4 : 7)
      expect(h.parent.of('fatal')).toEqual([])
      expect(c.snapshot().concurrency).toBe(n)
    }
  )

  it('a helper that never started does not charge its unit: one failure later, it is not yet two', async () => {
    const held: Held[] = []
    let crashed = false
    const { h, port } = await start({
      threads: 3,
      recognize: splitting(4),
      holdRecognizeReady: true,
      unit: (msg, thread) => {
        if (msg.index === 0) {
          held.push({ msg, thread })
          return 'hang' // the page's own thread stays on its first unit
        }
        if (msg.index !== 1 || crashed) return unitRead(msg, thread)
        crashed = true
        return 'crash'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(80)
    const own = h.recognizers[0]
    own.releaseReady()
    await settle(80)
    h.recognizers[1].crash() // it was to read unit 1
    await settle(80)
    h.recognizers[2].releaseReady() // after its own unit it reads unit 1, and dies
    await settle(150)
    expect(crashed).toBe(true)
    own.reply(unitRead(held[0].msg, own))
    await settle(150)
    expect(own.unitsDone.map((d) => d.hocr)).toEqual([['u0', 'u1', 'u2', 'u3']])
    expect(runs(h)).toEqual([false])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('helpers that hang as they start: the same, when their watchdogs fire', async () => {
    vi.useFakeTimers({ toFake: [...FAKE] })
    const { h, port } = await start({
      threads: 4,
      recognize: splitting(8),
      holdRecognizeReady: true
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0], 300)
    await settle(80)
    h.recognizers[0].releaseReady()
    await settle(150)
    expect(h.recognizers).toHaveLength(4)
    expect(results(port)).toHaveLength(0)
    vi.advanceTimersByTime(recognizeWatchdogMs(100) + 1)
    await settle(150)
    expect(h.recognizers.map((r) => r.terminated)).toEqual([false, true, true, true])
    expect(h.parent.of('fatal')).toEqual([])
    expect(runs(h)).toEqual([false])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a thread that cannot start for a page still counts towards giving up', async () => {
    const { h, port } = await start({ threads: 1, holdRecognizeReady: true })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0, 1])
    for (let round = 0; round < 10; round++) {
      await settle(60)
      for (const r of h.recognizers) if (!r.terminated) r.crash()
    }
    expect(h.recognizers).toHaveLength(3)
    expect(h.parent.of('fatal')).toHaveLength(1)
  })

  /**
   * A Letter page at 200 DPI (its watchdog and a unit's are both 60 s) in `k` units: the page's own
   * thread starts with unit 0, the helpers with units 1 up. Reads `hold` picks are kept in `held`.
   */
  const at200 = async (
    threads: number,
    k: number,
    hold: (index: number, read: number) => boolean
  ) => {
    vi.useFakeTimers({ toFake: [...FAKE] })
    expect(recognizeWatchdogMs(1700 * 2200)).toBe(recognizeWatchdogMs(100))
    const held: Held[] = []
    const reads = new Array<number>(k).fill(0)
    const s = await start({
      threads,
      recognize: splitting(k),
      unit: (msg, thread) => {
        if (!hold(msg.index, ++reads[msg.index])) return unitRead(msg, thread)
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(s.port, 'a')
    recognize(s.port, 'j', 'a', [0], 200)
    await settle(150)
    const done = (): string[][] => s.h.recognizers[0].unitsDone.map((d) => d.hocr)
    const answer = async (x: Held): Promise<void> => {
      x.thread.reply(unitRead(x.msg, x.thread))
      await settle(150)
    }
    const advance = async (ms: number): Promise<void> => {
      vi.advanceTimersByTime(ms)
      await settle(150)
    }
    return { ...s, held, reads, done, answer, advance }
  }

  it('a hung helper does not use up its page’s time: the page’s thread reads its unit too', async () => {
    const { h, port, reads, done, advance } = await at200(2, 4, (i, read) => i === 1 && read === 1)
    await advance(29_000)
    expect(reads).toEqual([1, 1, 1, 1])
    await advance(2_000) // half the page's 60 s have passed
    expect(reads).toEqual([1, 2, 1, 1])
    expect(h.recognizers[0].units.map((u) => u.index)).toEqual([0, 2, 3, 1])
    expect(done()).toEqual([['u0', 'u1', 'u2', 'u3']])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    // The hung helper is still retired by its own watchdog.
    expect(h.recognizers[1].terminated).toBe(false)
    await advance(30_000)
    expect(h.recognizers[1].terminated).toBe(true)
    expect(runs(h)).toEqual([false])
  })

  it.each([0, 1])(
    'an idle thread, not the page’s own, reads a late unit, once; either answer (%i) will do',
    async (first) => {
      const { h, port, held, reads, done, answer, advance } = await at200(3, 6, (i) => i === 1)
      await advance(31_000)
      expect(reads).toEqual([1, 2, 1, 1, 1, 1])
      expect(held.map((x) => h.recognizers.indexOf(x.thread))).toEqual([1, 2])
      await advance(20_000)
      expect(reads[1]).toBe(2)
      await answer(held[first])
      expect(done()).toEqual([['u0', 'u1', 'u2', 'u3', 'u4', 'u5']])
      expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    }
  )

  it('a late unit answered while the page’s thread reads it: the page resumes once, after both', async () => {
    const { c, port, held, done, answer, advance } = await at200(2, 4, (i) => i === 1)
    await advance(31_000)
    const [helper, own] = held
    await answer(helper)
    expect(done()).toEqual([]) // its thread is still reading
    expect(results(port)).toHaveLength(0)
    expect(c.snapshot()).toMatchObject({ unitsRunning: 1, helpers: 0 })
    // The first answer counts.
    own.thread.reply({ ...unitRead(own.msg, own.thread), hocr: 'second' } as FromRecognize)
    await settle(150)
    expect(done()).toEqual([['u0', 'u1', 'u2', 'u3']])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    expect(c.snapshot()).toMatchObject({ unitsRunning: 0, helpers: 0 })
  })

  it('a late helper that dies during the second read: that answer takes the unit off the queue', async () => {
    const { h, port, held, reads, done, answer, advance } = await at200(
      3,
      5,
      (i) => i === 1 || i === 2
    )
    await advance(31_000) // both helpers are late: the page's own thread reads unit 1
    expect(reads).toEqual([1, 2, 1, 1, 1])
    held[0].thread.crash()
    await settle(150)
    expect(reads).toEqual([1, 2, 1, 1, 1]) // queued again, but one unit starts no thread
    await answer(held[2])
    expect(reads).toEqual([1, 2, 2, 1, 1]) // then unit 2, not unit 1 a third time
    await answer(held[3])
    expect(done()).toEqual([['u0', 'u1', 'u2', 'u3', 'u4']])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    expect(runs(h)).toEqual([false])
  })

  it('a late helper that dies after the second read: its unit is not read again', async () => {
    const { h, port, held, reads, done, answer, advance } = await at200(
      4,
      5,
      (i, read) => i === 2 || (i === 1 && read === 1)
    )
    await advance(31_000) // the idle thread reads unit 1, then unit 2, which is held again
    expect(reads).toEqual([1, 2, 2, 1, 1])
    held[0].thread.crash()
    await settle(150)
    expect(reads).toEqual([1, 2, 2, 1, 1])
    await answer(held[2])
    expect(done()).toEqual([['u0', 'u1', 'u2', 'u3', 'u4']])
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    expect(runs(h)).toEqual([false])
  })

  it('a unit is late after half of what its page has left; a helper’s next unit starts afresh', async () => {
    const { h, held, reads, answer, advance } = await at200(2, 5, (i) => i < 3)
    expect(held.map((x) => x.msg.index)).toEqual([0, 1])
    await advance(20_000)
    await answer(held[1]) // the helper goes on to unit 2, with 40 s left for the page
    await answer(held[0]) // the page's own thread reads units 3 and 4
    expect(reads).toEqual([1, 1, 1, 1, 1])
    await advance(19_000)
    expect(reads).toEqual([1, 1, 1, 1, 1])
    await advance(2_000)
    expect(reads).toEqual([1, 1, 2, 1, 1])
    expect(h.recognizers[1].terminated).toBe(false)
  })

  it('a malformed `units` message fails the page like a thread error (bounds, recipe, cap)', async () => {
    const bad: Array<(m: FromRecognize & { type: 'units' }) => void> = [
      (m) => (m.units[1] = { offset: 100, width: 11, height: 10 }), // past the buffer
      (m) => (m.units = [m.units[0]]), // one unit is not a split
      (m) => (m.recipe = { thresholding: 1 as 0, dpi: 300 }),
      (m) => (m.data = new SharedArrayBuffer(unitBytesCap({ width: 612, height: 792 }) + 1))
    ]
    for (const mutate of bad) {
      const { h, port } = await start({
        threads: 2,
        recognize: (m, t) => {
          if (m.noUnits) return recognized(m, t)
          const u = unitsOf(m, 2) as FromRecognize & { type: 'units' }
          mutate(u)
          return u
        }
      })
      await open(port, 'a')
      recognize(port, 'j', 'a', [0])
      await settle(120)
      expect(runs(h)).toEqual([false, true]) // re-queued once, like an error, and read whole
      expect(h.recognizers.flatMap((r) => r.units)).toHaveLength(0)
      expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    }
  })
})

describe('units: pages triage refuses', () => {
  const refuseAll: HarnessOptions['rasterTriage'] = (msg, thread) => {
    const m = triaged(msg, thread) as Extract<FromRaster, { type: 'triaged' }>
    const pages = m.pages.map((p) => ({
      ...p,
      pageClass: 'protected' as const,
      renderDpi: null,
      raster: null
    }))
    return { ...m, pages }
  }

  it('a verdict that arrives while the page is laid out: none of its units is read', async () => {
    const page: { msg: RecognizeMsg; t: FakeRecognizer }[] = []
    const { h, port } = await start({
      threads: 3,
      rasterTriage: refuseAll,
      recognize: (msg, t) => {
        page.push({ msg, t })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(60)
    port.send({ triage: { src: 'a', pages: [0] } })
    await settle(60)
    expect(results(port)).toEqual([])
    page[0].t.reply(unitsOf(page[0].msg, 6))
    await settle(60)
    expect(h.recognizers.flatMap((r) => r.units)).toEqual([])
    expect(results(port).map((r) => r.page.status)).toEqual(['skipped-protected'])
    // The thread cannot resume without its units, and the page is not tried again.
    expect(page[0].t.terminated).toBe(true)
    expect(page).toHaveLength(1)
  })

  it('a verdict that arrives while its units are read: no other unit of it starts', async () => {
    const held: Held[] = []
    const { h, c, port } = await start({
      threads: 3,
      rasterTriage: refuseAll,
      recognize: splitting(6),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(60)
    expect(held.map((x) => x.msg.index)).toEqual([0, 1, 2])
    const owner = h.recognizers[0]
    port.send({ triage: { src: 'a', pages: [0] } })
    await settle(60)
    expect(results(port).map((r) => r.page.status)).toEqual(['skipped-protected'])
    expect(owner.terminated).toBe(true)
    // The helpers finish what they were reading, the answers go nowhere, and both are kept.
    for (const x of held.slice(1)) x.thread.reply(unitRead(x.msg, x.thread))
    await settle(60)
    expect(held).toHaveLength(3)
    expect(h.recognizers.slice(1).map((r) => r.terminated)).toEqual([false, false])
    expect(c.snapshot()).toMatchObject({ unitsRunning: 0, helpers: 0, recognizing: 0 })
    expect(results(port)).toHaveLength(1)
  })
})

describe('units and the user’s own language files', () => {
  const CODE = 'qab_cdef'
  const FILE =
    process.platform === 'win32'
      ? 'C:\\u\\tessdata-user\\qab_cdef.traineddata'
      : '/u/tessdata-user/qab_cdef.traineddata'
  const userFile = (bytes: number): object => ({
    languages: {
      tessdata: { [CODE]: FILE },
      userData: { [CODE]: { bytes, sha256: 'a'.repeat(64) } }
    }
  })
  const withUserFiles = async (
    opts: HarnessOptions,
    system?: Harness['deps']['system']
  ): Promise<{ h: Harness; c: Coordinator; port: FakePort }> => {
    const h = harness(opts)
    h.deps.loadLanguage = async (_l, _p, user) => ({
      data: new SharedArrayBuffer(8),
      sha256: user!.sha256
    })
    if (system) h.deps.system = system
    const c = new Coordinator(h.deps)
    live.push(c)
    h.parent.send(INIT)
    const port = new FakePort()
    h.parent.send({ port: {} }, [port])
    await settle()
    await open(port, 'a')
    return { h, c, port }
  }
  const recognizeIn = (port: FakePort, jobId: string, langs: string[], index: number): void =>
    port.send({
      recognize: {
        jobId,
        src: 'a',
        pages: [{ index, ...PAGE }],
        opts: { langs, renderDpi: 72 }
      }
    })

  it('only bundled languages are split: remove-data can never end a waiting page’s engine', () => {
    expect(UNIT_LANGS.size).toBeGreaterThan(0)
    for (const l of UNIT_LANGS) expect(Object.hasOwn(ENGINE_DATA, l), l).toBe(true)
  })

  it('removing a file while units run: every thread drops it, the units keep their language', async () => {
    const held: Held[] = []
    const { h, port } = await withUserFiles({
      threads: 2,
      recognize: (m, t) => (m.langs.includes(CODE) ? recognized(m, t) : unitsOf(m, 4)),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    h.parent.send(userFile(4096))
    await settle(60)
    // Two pages in the user's language leave two threads holding that file's engine; one then
    // reads the English page, the other helps it.
    recognizeIn(port, 'u1', [CODE], 1)
    recognizeIn(port, 'u2', [CODE], 2)
    await settle(80)
    recognize(port, 'j', 'a', [0])
    await settle(80)
    expect(h.recognizers).toHaveLength(2)
    expect(held.map((x) => x.msg.index)).toEqual([0, 1])
    h.parent.send({ languages: { tessdata: {} } })
    await settle(40)
    for (const r of h.recognizers) expect(r.removedData).toEqual([[CODE]])
    // A page asking for the removed file ends; the split page goes on, in its own language only.
    recognizeIn(port, 'gone', [CODE], 3)
    for (let i = 0; i < 4; i++) {
      held[i].thread.reply(unitRead(held[i].msg, held[i].thread))
      await settle(40)
    }
    expect(held.map((x) => x.msg.langs)).toEqual([['eng'], ['eng'], ['eng'], ['eng']])
    const status = (job: string): string | undefined =>
      results(port).find((r) => r.jobId === job)?.page.status
    expect(['u1', 'u2', 'j', 'gone'].map(status)).toEqual(['ok', 'ok', 'ok', 'needs-language'])
    expect(h.recognizers.map((r) => r.terminated)).toEqual([false, false])
  })

  it('a large file lowers n, and with it the helpers', async () => {
    const helpers = async (bytes: number | null): Promise<number> => {
      const { h, c, port } = await withUserFiles(
        { recognize: splitting(8), unit: () => 'hang' },
        () => ({ totalmem: 8 * 2 ** 30, availableMemory: 4 * 2 ** 30, cpus: 8 })
      )
      if (bytes !== null) h.parent.send(userFile(bytes))
      await settle(60)
      recognize(port, 'j', 'a', [0])
      await settle(80)
      const s = c.snapshot()
      expect(s.helpers).toBe(s.concurrency - 1)
      return s.helpers
    }
    expect(await helpers(90 * 2 ** 20)).toBeLessThan(await helpers(null))
  })
})

describe('units: cancel, shedding, recycling', () => {
  it('cancel drops the batch: the helper finishes its unit, the answer is discarded, the thread is reused', async () => {
    const held: { msg: UnitMsg; thread: FakeRecognizer }[] = []
    let split = true
    const { h, port } = await start({
      threads: 2,
      recognize: (m, t) => (split ? unitsOf(m, 3) : recognized(m, t)),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(60)
    const helper = h.recognizers[1]
    expect(helper.units).toHaveLength(1)
    port.send({ cancel: 'j' })
    await settle(40)
    expect(h.recognizers[0].terminated).toBe(true) // the page's thread, as today
    expect(helper.terminated).toBe(false) // the helper finishes instead
    split = false
    recognize(port, 'k', 'a', [1])
    await settle(40)
    // Still reading the cancelled page's unit: the new page went to another thread.
    expect(helper.jobs).toHaveLength(0)
    const x = held.find((y) => y.thread === helper)!
    helper.reply(unitRead(x.msg, helper))
    await settle(80)
    expect(
      results(port)
        .filter((r) => r.jobId === 'k')
        .map((r) => r.page.status)
    ).toEqual(['ok'])
    expect(helper.terminated).toBe(false)
  })

  it('a thread reading a unit is not shed when n drops; it goes once it answers', async () => {
    const held: { msg: UnitMsg; thread: FakeRecognizer }[] = []
    const { h, c, port } = await start({
      threads: 4,
      recognize: splitting(5),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(80)
    // The page's thread and n − 1 = 3 helpers (a helper is only spawned for ≥ 2 queued units).
    expect(c.snapshot().helpers).toBe(3)
    // Battery: n = 2. Nobody is shed while reading.
    h.parent.send({ limits: { ...LIMITS, onBattery: true } })
    await settle(20)
    expect(h.recognizers.filter((r) => r.terminated)).toHaveLength(0)
    for (let round = 0; round < 3; round++) {
      for (const x of held.splice(0)) x.thread.reply(unitRead(x.msg, x.thread))
      await settle(80)
    }
    expect(c.snapshot().recognizeThreads).toBeLessThanOrEqual(2)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('the page’s own thread dying drops its batch: re-queued once, the helper’s answer discarded', async () => {
    const held: { msg: UnitMsg; thread: FakeRecognizer }[] = []
    let pageRuns = 0
    const { h, port } = await start({
      threads: 2,
      recognize: (m, t) => (++pageRuns === 1 ? unitsOf(m, 3) : recognized(m, t)),
      unit: (msg, thread) => {
        held.push({ msg, thread })
        return 'hang'
      }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(60)
    const [owner, helper] = h.recognizers
    owner.crash()
    await settle(60)
    const x = held.find((y) => y.thread === helper)!
    helper.reply(unitRead(x.msg, helper))
    await settle(80)
    expect(pageRuns).toBe(2) // today's policy: respawn and re-queue once
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    expect(helper.terminated).toBe(false)
  })

  it('a helper failing on a dropped batch never charges the page being read again', async () => {
    const { h, port } = await start({
      threads: 2,
      recognize: (m) => (m.noUnits ? 'hang' : unitsOf(m, 3)),
      unit: () => 'hang'
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(60)
    const [owner, first] = h.recognizers
    // The unit fails once (charged), and a second helper reads it...
    first.crash()
    await settle(60)
    const second = h.recognizers[2]
    expect(second.units.map((u) => u.index)).toEqual(first.units.map((u) => u.index))
    // ...when the page's own thread dies: the page is read again, whole, on another thread.
    owner.crash()
    await settle(60)
    const reader = h.recognizers.find((r) => r.jobs.some((j) => j.noUnits))!
    // The old unit's second failure is nobody's.
    second.crash()
    await settle(60)
    expect(results(port)).toHaveLength(0)
    expect(reader.terminated).toBe(false)
    reader.reply(recognized(reader.jobs[0], reader))
    await settle(60)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('prefers an idle thread whose engine already has the batch’s languages', async () => {
    const { h, port } = await start({ threads: 3, recognize: splitting(2) })
    await open(port, 'a')
    // Two single pages first, in German and in English, leave two idle threads with engines.
    port.send({
      recognize: {
        jobId: 'd',
        src: 'a',
        pages: [{ index: 1, ...PAGE }],
        opts: { langs: ['deu'], renderDpi: 72 }
      }
    })
    port.send({
      recognize: {
        jobId: 'e',
        src: 'a',
        pages: [{ index: 2, ...PAGE }],
        opts: { langs: ['eng'], renderDpi: 72 }
      }
    })
    await settle(150)
    const deuThread = h.recognizers.findIndex((r) => r.jobs.some((j) => j.langs[0] === 'deu'))
    const before = placements(h).length
    // An English page splits: its helper is the thread that last read English, not the German one.
    recognize(port, 'j', 'a', [0])
    await settle(150)
    const helpers = placements(h)
      .slice(before)
      .filter((p) => !h.recognizers[p.thread].jobs.some((j) => j.taskId === p.taskId))
    expect(helpers.length).toBeGreaterThan(0)
    for (const p of helpers) expect(p.thread).not.toBe(deuThread)
  })

  it('units count towards the recycle', async () => {
    const { h, port } = await start({
      threads: 2,
      recognize: splitting(6),
      budgets: { recyclePages: 2 }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(200)
    // A helper read two units, then was retired; a new one took over.
    const helpers = h.recognizers.slice(1)
    expect(helpers.some((r) => r.terminated && r.units.length === 2)).toBe(true)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
  })

  it('a page’s own units count towards its thread’s recycle', async () => {
    const { h, port } = await start({
      threads: 1,
      recognize: splitting(6),
      budgets: { recyclePages: 5 }
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(120)
    expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    expect(h.recognizers[0].terminated).toBe(true)
  })
})
