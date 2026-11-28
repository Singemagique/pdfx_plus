// The coordinator's placement of split passes' units (1.1.5, unit-plan.ts) with scripted threads:
// the page's own thread reads only its own units, idle threads help (by page rank, capped at
// n − 1, n − 2 for a big page), a helper that dies or hangs gives its unit back, a unit that fails
// twice fails the page, cancel lets a helper finish and discards its answer, a thread reading a
// unit is never shed or handed a page, and units count towards the recycle.

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PageResult } from '../../../shared/ocr/protocol'
import { recognizeWatchdogMs } from './budget'
import { Coordinator, unitBytesCap } from './coordinator'
import {
  FakePort,
  INIT,
  LIMITS,
  harness,
  recognized,
  settle,
  unitRead,
  unitsOf,
  type FakeRecognizer,
  type Harness,
  type HarnessOptions,
  type UnitMsg
} from '../test-utils/fake-threads'
import type { FromRecognize } from './thread-messages'

const PAGE = { userUnit: 1, width: 612, height: 792 }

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

function recognize(port: FakePort, jobId: string, src: string, idx: number[], dpi = 72): void {
  port.send({
    recognize: {
      jobId,
      src,
      pages: idx.map((index) => ({ index, ...PAGE })),
      opts: { langs: ['eng'], renderDpi: dpi }
    }
  })
}

const results = (port: FakePort): Array<{ jobId: string; index: number; page: PageResult }> =>
  port.of('result') as Array<{ jobId: string; index: number; page: PageResult }>

/** Every page splits its first pass into `k` units. */
const splitting =
  (k: number): HarnessOptions['recognize'] =>
  (m) =>
    unitsOf(m, k)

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

  it('a free helper goes to the better-ranked page, ties to the batch with fewer units running', async () => {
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

  it('a unit that fails twice on helpers fails the page (owner busy elsewhere)', async () => {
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
    expect(results(port)[0].page).toMatchObject({ status: 'failed', reason: 'recognize-crash' })
    expect(h.recognizers[0].terminated).toBe(true)
  })

  it('a unit failing on the page’s own thread is a page error: re-queued once', async () => {
    let pageRuns = 0
    const { port } = await start({
      threads: 1,
      recognize: (m) => {
        pageRuns++
        return pageRuns === 1 ? unitsOf(m, 2) : recognized(m, { tripwire: 0 } as FakeRecognizer)
      },
      unit: (msg, t) =>
        msg.index === 1
          ? {
              type: 'error',
              taskId: msg.taskId,
              name: 'RuntimeError',
              message: 'unreachable',
              tripwire: 0
            }
          : unitRead(msg, t)
    })
    await open(port, 'a')
    recognize(port, 'j', 'a', [0])
    await settle(150)
    expect(pageRuns).toBe(2)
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

  it('a malformed `units` message fails the page like a thread error (bounds, recipe, cap)', async () => {
    const bad: Array<(m: FromRecognize & { type: 'units' }) => void> = [
      (m) => (m.units[1] = { offset: 100, width: 11, height: 10 }), // past the buffer
      (m) => (m.units = [m.units[0]]), // one unit is not a split
      (m) => (m.recipe = { thresholding: 1 as 0, dpi: 300 }),
      (m) => (m.data = new SharedArrayBuffer(unitBytesCap({ width: 612, height: 792 }) + 1))
    ]
    for (const mutate of bad) {
      let runs = 0
      const { h, port } = await start({
        threads: 2,
        recognize: (m, t) => {
          runs++
          if (runs > 1) return recognized(m, t)
          const u = unitsOf(m, 2) as FromRecognize & { type: 'units' }
          mutate(u)
          return u
        }
      })
      await open(port, 'a')
      recognize(port, 'j', 'a', [0])
      await settle(120)
      expect(runs).toBe(2) // re-queued once, like an error
      expect(h.recognizers.flatMap((r) => r.units)).toHaveLength(0)
      expect(results(port).map((r) => r.page.status)).toEqual(['ok'])
    }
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
})
