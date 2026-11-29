// A recognize worker_thread (DESIGN.md §3.3.1, §3.4.5–§3.4.6). It receives, once, the
// coordinator's compiled core (a WebAssembly.Module, SHA-checked there), the glue's directory and
// the verified .traineddata.gz files (SharedArrayBuffers), then one transferred grey bitmap per
// page. Per page: the PR6 pipeline (recognize-core.ts: preprocessing, orientation, deskew, the pass
// plan and retries over tess-core → hOCR → strict parse → RawOcr), posted back as small JSON with
// the copy's affine; the coordinator maps it to a packed OcrPage (map.ts). The watchdog, cancel-by-terminate, recycling
// (50 pages / any page > 12 MP) and the failure policy live in the coordinator.
//
// Engines are built per language set: a page whose job wants other languages ends the current
// engine and builds a new one (gunzip + Init, ~0.1–0.25 s; PR0). After an abort, a quit or a WASM
// OOM the module is never trusted again: the error goes back and the coordinator retires the thread.
//
// Units (1.1.5, unit-plan.ts): when the page splits a pass, the thread packs the units' pixels into
// one SharedArrayBuffer, posts `units` and the page waits (it is still this thread's task) until
// `units-done` brings their hOCR. Meanwhile the thread reads `unit` messages: the coordinator
// sends a thread that holds a waiting page ONLY that page's own units (anything else is refused
// here too, so another batch's languages can never swap or break the page's engine), and a unit
// of its own page that fails fails the page (the error goes back as the page's, so today's page
// policy applies). A thread without a page (a helper) reads any unit; on failure it answers
// `unit-error` and the coordinator retires it.
//
// The tripwire import must stay first: each thread is its own realm (§3.3.1).
import { tripwireCount, tripwireSelfCheck } from './no-network'
import { parentPort } from 'node:worker_threads'
import { createTess, type Tess, type TessFactory } from '../../../shared/ocr/engine/tess-core'
import { gunzipTraineddata, loadGlue, userManifest } from './engine-node'
import { describeRecognizeError, recognizePageAsync, recognizeRawPass1 } from './recognize-core'
import type { EngineAssets, FromRecognize, ToRecognize } from './thread-messages'
import { unitImage, unitParams, validRecipe, validSpan, type UnitSpan } from './unit-plan'

const port = parentPort
if (!port) throw new Error('recognize-thread must run in a worker_thread')

let assets: EngineAssets | null = null
/** `add-data` that arrived before `init` (the coordinator queues it behind init; belt and braces). */
const early: Record<string, SharedArrayBuffer> = {}
const earlyUser: NonNullable<EngineAssets['user']> = {}
let factory: TessFactory | null = null
let tess: Tess | null = null
let tessKey = ''

function post(msg: FromRecognize): void {
  port!.postMessage(msg)
}

/** The page waiting for a batch of its units, if any (one page per thread, one batch at a time). */
let held: {
  taskId: number
  batch: number
  resolve(hocr: string[]): void
  reject(e: unknown): void
} | null = null

/** Read one unit (see the header). */
async function readUnit(msg: Extract<ToRecognize, { type: 'unit' }>): Promise<void> {
  const own = held !== null && held.taskId === msg.taskId && held.batch === msg.batch
  const fail = (e: unknown): void =>
    post({
      type: 'unit-error',
      taskId: msg.taskId,
      batch: msg.batch,
      index: msg.index,
      ...describeRecognizeError(e),
      tripwire: tripwireCount()
    })
  if (held && !own) {
    fail(new Error('unit refused: a page is waiting on this thread'))
    return
  }
  try {
    if (!(msg.data instanceof SharedArrayBuffer)) throw new RangeError('unit data is not shared')
    const span: UnitSpan = { offset: msg.offset, width: msg.width, height: msg.height }
    if (!validSpan(span, msg.data.byteLength)) throw new RangeError('unit out of bounds')
    if (!validRecipe(msg.recipe)) throw new RangeError('bad unit recipe')
    // The page's own units run on the page's engine as it is: never rebuilt under it.
    const engine = own ? ownEngine(msg.langs) : await engineFor(msg.langs)
    const img = {
      width: span.width,
      height: span.height,
      data: new Uint8Array(msg.data, span.offset, span.width * span.height)
    }
    const r = engine.recognize(img, unitParams(msg.recipe))
    post({
      type: 'unit-result',
      taskId: msg.taskId,
      batch: msg.batch,
      index: msg.index,
      hocr: r.hocr,
      stderrLines: r.stderrLines,
      tripwire: tripwireCount()
    })
  } catch (e) {
    if (own && held) {
      // The page fails with this error (its engine may be broken now).
      const h = held
      held = null
      h.reject(e)
    } else fail(e)
  }
}

function ownEngine(langs: readonly string[]): Tess {
  if (!tess || tess.broken || tessKey !== langs.join('+'))
    throw new Error('the page engine is not the one its units need')
  return tess
}

async function engineFor(langs: readonly string[]): Promise<Tess> {
  if (!assets || !factory) throw new Error('engine not initialised')
  const key = langs.join('+')
  if (tess && !tess.broken && tessKey === key) return tess
  tess?.end()
  tess = null
  const traineddata: Record<string, Uint8Array> = {}
  for (const l of langs) {
    const gz = Object.hasOwn(assets.data, l) ? assets.data[l] : undefined
    if (!gz) throw new Error(`language ${l} is not available`)
    const user = assets.user && Object.hasOwn(assets.user, l) ? assets.user[l] : undefined
    // A user's own file: raw only, checked against its record (never the manifest).
    traineddata[l] = user
      ? gunzipTraineddata(l, new Uint8Array(gz), userManifest(user))
      : gunzipTraineddata(l, new Uint8Array(gz))
  }
  tess = await createTess({ factory, wasmModule: assets.module, traineddata }, langs)
  tessKey = key
  return tess
}

async function handle(msg: ToRecognize): Promise<void> {
  if (msg.type === 'add-data') {
    // Checked by the coordinator; checked again (gz and raw) when an engine is built from it.
    if (assets)
      assets = {
        ...assets,
        data: { ...assets.data, ...msg.data },
        user: { ...assets.user, ...msg.user }
      }
    else {
      Object.assign(early, msg.data)
      Object.assign(earlyUser, msg.user)
    }
    return
  }
  if (msg.type === 'remove-data') {
    for (const l of msg.langs) {
      delete early[l]
      delete earlyUser[l]
    }
    if (assets) {
      const data = { ...assets.data }
      const user = { ...assets.user }
      for (const l of msg.langs) {
        delete data[l]
        delete user[l]
      }
      assets = { ...assets, data, user }
    }
    // Never the engine of a page waiting for its units: only `eng` pages are split (UNIT_LANGS),
    // and `eng` is bundled, so it is never removed.
    if (tess && tess.langs.some((l) => msg.langs.includes(l))) {
      tess.end()
      tess = null
      tessKey = ''
    }
    return
  }
  if (msg.type === 'init') {
    assets = {
      ...msg.engine,
      data: { ...msg.engine.data, ...early },
      user: { ...msg.engine.user, ...earlyUser }
    }
    // SHA-checked here, in the realm that runs it, immediately before the require.
    factory = loadGlue(assets.coreDir)
    post({ type: 'ready', tripwire: tripwireCount(), selfCheckFailed: tripwireSelfCheck().failed })
    return
  }
  if (msg.type === 'unit') return readUnit(msg)
  if (msg.type === 'units-done') {
    if (held && held.taskId === msg.taskId && held.batch === msg.batch) {
      const h = held
      held = null
      h.resolve(msg.hocr)
    }
    return
  }
  try {
    // One page per thread: the coordinator never sends a page to a thread holding one.
    if (held) throw new Error('a page is already waiting on this thread')
    const data = new Uint8Array(msg.data)
    if (data.length !== msg.width * msg.height) throw new RangeError('bitmap size mismatch')
    const engine = await engineFor(msg.langs)
    let stderrLines = 0
    const counted = {
      recognize: (
        img: Parameters<Tess['recognize']>[0],
        params: Parameters<Tess['recognize']>[1]
      ) => {
        const r = engine.recognize(img, params)
        stderrLines += r.stderrLines
        return r
      },
      layout: (img: Parameters<Tess['layout']>[0], params: Parameters<Tess['layout']>[1]) => {
        const before = engine.stderrCount
        const blocks = engine.layout(img, params)
        stderrLines += engine.stderrCount - before
        return blocks
      },
      recognizeLaidOut: () => {
        const r = engine.recognizeLaidOut()
        stderrLines += r.stderrLines
        return r
      }
    }
    const img = { width: msg.width, height: msg.height, data }
    let batch = 0
    const result = msg.rawPass1
      ? recognizeRawPass1(counted, img, msg.dpi, msg.returnHocr === true)
      : await recognizePageAsync(counted, img, msg.dpi, {
          returnHocr: msg.returnHocr === true,
          reuse: msg.reuse,
          adaptive: msg.adaptive,
          prior: msg.editRotation,
          calibration: msg.calibration,
          langs: msg.langs,
          noUnits: msg.noUnits,
          units: (step) =>
            new Promise<string[]>((resolve, reject) => {
              // The crops go straight into one shared buffer: no copy per thread that reads them.
              let total = 0
              for (const { box: b } of step.units) total += (b.x1 - b.x0) * (b.y1 - b.y0)
              const sab = new SharedArrayBuffer(total)
              const view = new Uint8Array(sab)
              let offset = 0
              const units = step.units.map((u) => {
                const c = unitImage(step.source, u, view, offset)
                const s = { offset, width: c.width, height: c.height }
                offset += c.width * c.height
                return s
              })
              held = { taskId: msg.taskId, batch: ++batch, resolve, reject }
              post({
                type: 'units',
                taskId: msg.taskId,
                batch,
                data: sab,
                units,
                recipe: step.recipe,
                tripwire: tripwireCount()
              })
            })
        })
    post({
      type: 'result',
      taskId: msg.taskId,
      result,
      heap: engine.heapBytes(),
      stderrLines,
      tripwire: tripwireCount()
    })
  } catch (e) {
    if (held?.taskId === msg.taskId) held = null
    post({
      type: 'error',
      taskId: msg.taskId,
      ...describeRecognizeError(e),
      tripwire: tripwireCount()
    })
  }
}

port.on('message', (msg: ToRecognize) => {
  handle(msg).catch((e: unknown) => {
    // Only init can get here (recognize catches its own errors). Rethrow outside the promise so the
    // thread dies with an 'error' event and the coordinator respawns it.
    setImmediate(() => {
      throw e
    })
  })
})
