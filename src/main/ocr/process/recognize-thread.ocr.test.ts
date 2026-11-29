// Tier 1: the unit branches of the REAL recognize thread (bundled the way `?modulePath` bundles it),
// driven by hand with messages the coordinator never sends. A thread whose page waits for its units
// reads only that page's own units, on the page's own engine, with a checked span and recipe;
// anything else is refused or fails the page. No fake can prove the thread keeps its side of that.

import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'

import type { GrayImage } from '../../../shared/ocr/engine/types'
import { loadNodeSynthDeps } from '../../../shared/ocr/test-utils/node-deps'
import '../../../shared/ocr/test-utils/quality-presets'
import { synthesize } from '../../../shared/ocr/test-utils/synth'
import { bundleEntry, type Bundled } from '../test-utils/bundle'
import { nodeModulesEnginePaths } from '../test-utils/engine-harness'
import { threadOptions } from './budget'
import type { LoadedEngine } from './coordinator'
import { loadEngine } from './engine-node'
import type { FromRecognize, ToRecognize } from './thread-messages'

type UnitMsg = Extract<ToRecognize, { type: 'unit' }>

let img: GrayImage
let bundle: Bundled
let engine: LoadedEngine
let worker: Worker | null = null

beforeAll(async () => {
  img = (await synthesize({ preset: 'twocol-letter7', seed: 1 }, await loadNodeSynthDeps())).raster
  bundle = await bundleEntry(fileURLToPath(new URL('./recognize-thread.ts', import.meta.url)))
  engine = await loadEngine(nodeModulesEnginePaths())
})
afterEach(async () => {
  await worker?.terminate()
  worker = null
})
afterAll(() => bundle?.dispose())

/** Start a thread and bring it to a page (task 1) waiting for its units. */
async function waitingPage(): Promise<{
  post(m: ToRecognize): void
  next(pred: (m: FromRecognize) => boolean): Promise<FromRecognize>
  unit(over?: Partial<UnitMsg>): UnitMsg
}> {
  const w = new Worker(bundle.file, threadOptions())
  worker = w
  const got: FromRecognize[] = []
  w.on('message', (m: FromRecognize) => got.push(m))
  const post = (m: ToRecognize): void => w.postMessage(m)
  const next = async (pred: (m: FromRecognize) => boolean): Promise<FromRecognize> => {
    for (const end = Date.now() + 60_000; Date.now() < end; ) {
      const m = got.find(pred)
      if (m) return m
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('the thread did not answer')
  }
  post({ type: 'init', engine: engine.assets })
  await next((m) => m.type === 'ready')
  const data = new Uint8Array(img.width * img.height)
  data.set(img.data.subarray(0, data.length))
  const { width, height } = img
  post({ type: 'recognize', taskId: 1, width, height, dpi: 300, data: data.buffer, langs: ['eng'] })
  const u = (await next((m) => m.type === 'units')) as Extract<FromRecognize, { type: 'units' }>
  expect(u.units.length).toBeGreaterThanOrEqual(2)
  return {
    post,
    next,
    unit: (over = {}) => ({
      type: 'unit',
      taskId: 1,
      batch: u.batch,
      index: 0,
      data: u.data,
      ...u.units[0],
      langs: ['eng'],
      recipe: u.recipe,
      ...over
    })
  }
}

it('refuses another page’s unit while its page waits, and the page is unharmed', async () => {
  const t = await waitingPage()
  t.post(t.unit({ taskId: 99, langs: ['deu'] }))
  expect(await t.next((m) => 'taskId' in m && m.taskId === 99)).toMatchObject({
    type: 'unit-error',
    taskId: 99
  })
  t.post(t.unit())
  expect(await t.next((m) => 'index' in m && m.taskId === 1)).toMatchObject({
    type: 'unit-result',
    index: 0
  })
})

it('never rebuilds the page’s engine for its own unit: other languages fail the page', async () => {
  const t = await waitingPage()
  t.post(t.unit({ langs: ['deu'] }))
  expect(await t.next((m) => m.type !== 'ready' && m.type !== 'units')).toMatchObject({
    type: 'error',
    taskId: 1
  })
})

it.each([
  ['a span outside the buffer', { offset: 1e9 }],
  // A typed array would quietly round this one down and read it.
  ['a fractional span', { offset: 0.5 }],
  ['an unknown thresholding', { recipe: { thresholding: 1 as 0, dpi: 300 } }]
])('%s on its own unit fails the page', async (_, over) => {
  const t = await waitingPage()
  t.post(t.unit(over))
  expect(await t.next((m) => m.type !== 'ready' && m.type !== 'units')).toMatchObject({
    type: 'error',
    taskId: 1
  })
})
