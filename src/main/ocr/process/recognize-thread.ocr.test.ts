// Tier 1: the unit branches of the REAL recognize thread (bundled the way `?modulePath` bundles it),
// driven by hand with messages the coordinator never sends. A thread whose page waits for its units
// reads only that page's own units, on the page's own engine, with a checked span and recipe;
// anything else is refused or fails the page. The user's own language files (D6) can be removed
// whatever the thread is doing. No fake can prove the thread keeps its side of that.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'

import type { GrayImage } from '../../../shared/ocr/engine/types'
import { loadNodeSynthDeps } from '../../../shared/ocr/test-utils/node-deps'
import '../../../shared/ocr/test-utils/quality-presets'
import { synthesize } from '../../../shared/ocr/test-utils/synth'
import { readTessdataToc } from '../../../shared/ocr/tessdata-header'
import { bundleEntry, type Bundled } from '../test-utils/bundle'
import { REPO_ROOT, nodeModulesEnginePaths } from '../test-utils/engine-harness'
import { threadOptions } from './budget'
import type { LoadedEngine } from './coordinator'
import { ENGINE_DATA } from './engine-manifest'
import { loadEngine } from './engine-node'
import type { FromRecognize, ToRecognize } from './thread-messages'
import { trialStrip } from './validate-lang'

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

interface Thread {
  post(m: ToRecognize): void
  next(pred: (m: FromRecognize) => boolean): Promise<FromRecognize>
}

/** Start a thread with the repo's engine. */
async function ready(): Promise<Thread> {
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
  return { post, next }
}

/** Start a thread and bring it to a page (task 1) waiting for its units. */
async function waitingPage(): Promise<
  Thread & { units: number; unit(over?: Partial<UnitMsg>): UnitMsg }
> {
  const { post, next } = await ready()
  const data = new Uint8Array(img.width * img.height)
  data.set(img.data.subarray(0, data.length))
  const { width, height } = img
  post({ type: 'recognize', taskId: 1, width, height, dpi: 300, data: data.buffer, langs: ['eng'] })
  const u = (await next((m) => m.type === 'units')) as Extract<FromRecognize, { type: 'units' }>
  expect(u.units.length).toBeGreaterThanOrEqual(2)
  return {
    post,
    next,
    units: u.units.length,
    unit: (over = {}) => ({
      type: 'unit',
      taskId: 1,
      batch: u.batch,
      index: 0,
      data: u.data,
      ...u.units[over.index ?? 0],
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

const CODE = 'qab_cdef'

/** A user's own file: eng with one byte of its version string changed (no catalogue hash). */
function addUserFile(): Extract<ToRecognize, { type: 'add-data' }> {
  const raw = new Uint8Array(gunzipSync(readFileSync(join(REPO_ROOT, ENGINE_DATA.eng.source))))
  const toc = readTessdataToc(raw)
  if ('problem' in toc) throw new Error(toc.problem)
  const [version] = toc.components.get(23)!
  raw[version] = raw[version] === 0x34 ? 0x35 : 0x34
  const data = new SharedArrayBuffer(raw.length)
  new Uint8Array(data).set(raw)
  const sha256 = createHash('sha256').update(raw).digest('hex')
  return {
    type: 'add-data',
    data: { [CODE]: data },
    user: { [CODE]: { bytes: raw.length, sha256 } }
  }
}

it('a helper loads exactly its unit’s languages; the user file it held can go while it reads', async () => {
  const t = await ready()
  const strip = trialStrip()
  const { width, height } = strip
  const data = new SharedArrayBuffer(width * height)
  new Uint8Array(data).set(strip.data)
  const unit = (index: number, langs: string[]): ToRecognize => ({
    type: 'unit',
    taskId: 7,
    batch: 1,
    index,
    data,
    offset: 0,
    width,
    height,
    langs,
    recipe: { thresholding: 0, dpi: 300 }
  })
  const answer = (index: number): Promise<FromRecognize> =>
    t.next((m) => 'index' in m && m.index === index)
  t.post(addUserFile())
  // A unit in the user's own language: read with that file, the only engine the thread has now.
  t.post(unit(0, [CODE]))
  expect(await answer(0)).toMatchObject({ type: 'unit-result', stderrLines: 0 })
  // Another page's unit, and the file is removed while its engine is being built.
  t.post(unit(1, ['eng']))
  t.post({ type: 'remove-data', langs: [CODE] })
  const eng = await answer(1)
  expect(eng).toMatchObject({ type: 'unit-result', stderrLines: 0 })
  t.post(unit(2, [CODE]))
  t.post(unit(3, ['eng']))
  expect(await answer(2)).toMatchObject({
    type: 'unit-error',
    message: expect.stringMatching(/not available/)
  })
  expect(await answer(3)).toEqual({ ...eng, index: 3 })
})

it('removing a user file leaves a page waiting for its units alone', async () => {
  const t = await waitingPage()
  t.post(addUserFile())
  t.post({ type: 'remove-data', langs: [CODE] })
  const hocr: string[] = []
  for (let index = 0; index < t.units; index++) {
    t.post(t.unit({ index }))
    const m = await t.next((x) => 'index' in x && x.index === index)
    expect(m).toMatchObject({ type: 'unit-result' })
    if (m.type === 'unit-result') hocr.push(m.hocr)
  }
  t.post({ type: 'units-done', taskId: 1, batch: t.unit().batch, hocr })
  expect(await t.next((m) => m.type === 'result' || m.type === 'error')).toMatchObject({
    type: 'result',
    taskId: 1
  })
}, 60_000)
