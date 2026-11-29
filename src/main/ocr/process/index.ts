// The "pdfx-ocr" utilityProcess entry (DESIGN.md §3.3.1). The supervisor forks this file's
// `?modulePath` bundle; it starts the raster and recognize worker_threads from their own
// `?modulePath` bundles (PR0 proved both load from inside app.asar with no asarUnpack).
//
// Nothing here imports `electron`: `process.parentPort` is a global in a utility process. The
// tripwire import must stay first so it runs before any other module of this realm.
import {
  allowThreadEntries,
  electronNetStubbed,
  tripwireCount,
  tripwireIntact,
  tripwireSelfCheck
} from './no-network'
import { readFile } from 'node:fs/promises'
import { availableParallelism, totalmem } from 'node:os'
import { Worker } from 'node:worker_threads'
import rasterThreadPath from './raster-thread?modulePath'
import recognizeThreadPath from './recognize-thread?modulePath'
import { threadOptions } from './budget'
import { Coordinator, type ParentLike, type WorkerLike } from './coordinator'
import { loadEngine, loadLanguage } from './engine-node'
import { OCR_SELFTEST_CRASH_ARG, OCR_SELFTEST_CRASH_DELAY_MS } from './selftest-arg'
import { OCR_VALIDATE_ARG } from './validate-arg'
import { runValidator } from './validate-lang'

// The only files a worker_thread may be started from in this realm (no-network.ts guards Worker).
allowThreadEntries([rasterThreadPath, recognizeThreadPath])
// Proven here, in the realm itself, before anything else runs; reported to main in `ready`.
const selfCheck = tripwireSelfCheck()

const parent = (process as unknown as { parentPort?: ParentLike }).parentPort
if (!parent) throw new Error('the OCR coordinator must run in an Electron utility process')

// The Emscripten glue's quit() sets process.exitCode; nothing in this process may leave a stale
// one behind, so a clean shutdown always exits 0 (§3.2.2).
process.exitCode = 0

function spawn(path: string): WorkerLike {
  // stdout/stderr of the threads go to this process's pipes, which the supervisor drains. The heap
  // caps turn most of a thread's V8 OOMs into ERR_WORKER_OUT_OF_MEMORY instead of a dead or hung
  // process; one big allocation past the cap still aborts the process (budget.ts).
  return new Worker(path, threadOptions())
}

const availableMemory = (): number => {
  const p = process as unknown as { availableMemory?: () => number }
  return typeof p.availableMemory === 'function' ? p.availableMemory() : totalmem() / 2
}

// A one-shot trial of an unverified language file (main's lang-validate.ts forked this child for
// it): no coordinator, no threads, no renderer port. Main kills it after the answer.
if (process.argv.includes(OCR_VALIDATE_ARG))
  runValidator(parent, {
    post: (msg) => parent.postMessage(msg),
    tripwire: tripwireCount,
    exit: (code) => process.exit(code)
  })
else startCoordinator(parent)

function startCoordinator(parent: ParentLike): void {
  new Coordinator({
    parent,
    spawnRaster: () => spawn(rasterThreadPath),
    spawnRecognize: () => spawn(recognizeThreadPath),
    loadPdfium: async (path) => WebAssembly.compile(await readFile(path)),
    loadEngine,
    loadLanguage,
    system: () => ({
      totalmem: totalmem(),
      availableMemory: availableMemory(),
      cpus: availableParallelism()
    }),
    tripwire: tripwireCount,
    tripwireIntact,
    electronNet: electronNetStubbed,
    selfCheck: () => selfCheck,
    rss: () => process.memoryUsage.rss(),
    exit: (code) => process.exit(code)
  })
}

// The self-test's crash phase only (selftest-arg.ts): main forked this child to crash.
if (process.argv.includes(OCR_SELFTEST_CRASH_ARG))
  setTimeout(() => (process as unknown as { crash(): void }).crash(), OCR_SELFTEST_CRASH_DELAY_MS)
