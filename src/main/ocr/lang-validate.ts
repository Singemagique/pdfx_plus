// Main's side of the untrusted-language trial (DESIGN.md D6 follow-up; process/validate-lang.ts is
// the other side). Electron-free: host wiring injects utilityProcess.fork.
//
// Each trial forks its own short-lived "pdfx-ocr-validate" utility process (the OCR bundle with
// OCR_VALIDATE_ARG), separate from the OCR session's process and its supervisor: a file that
// crashes or exhausts the engine takes down only this child, never a running job, and never counts
// toward the session's crash-loop budget. The child gets the same environment rule as the session's
// (SystemRoot only, on Windows), its pipes are drained, and it is killed after its answer, on
// timeout, or if it says anything malformed. One trial at a time.

import type { ChildLike, ForkOptions } from './supervisor'
import {
  parseValidateToMain,
  type ValidateFailure,
  type ValidateRequest
} from '../../shared/ocr/protocol'

export const VALIDATE_SERVICE_NAME = 'pdfx-ocr-validate'
/** Init + one Recognize of the strip takes well under a second; a 100 MB model a few [est]. */
export const VALIDATE_TIMEOUT_MS = 45_000

/** What main can also report besides the child's own failure kinds. */
export type ValidateOutcome =
  | { ok: true }
  | { ok: false; reason: ValidateFailure | 'timeout' | 'crashed' | 'engine-unavailable' }

export interface ValidateHostDeps {
  fork(modulePath: string, args: string[], options: ForkOptions): ChildLike
  modulePath: string
  /** The process argument of validate mode (OCR_VALIDATE_ARG). */
  arg: string
  platform: string
  env: Record<string, string | undefined>
  timeoutMs?: number
  log?(line: string): void
}

let queue: Promise<unknown> = Promise.resolve()

/** Run one trial (queued behind any other). Resolves, never rejects. */
export function validateInChild(
  deps: ValidateHostDeps,
  req: ValidateRequest
): Promise<ValidateOutcome> {
  const run = queue.then(() => runOne(deps, req))
  queue = run.catch(() => {})
  return run
}

function runOne(deps: ValidateHostDeps, req: ValidateRequest): Promise<ValidateOutcome> {
  return new Promise((resolve) => {
    const env: Record<string, string> = {}
    if (deps.platform === 'win32' && deps.env.SystemRoot) env.SystemRoot = deps.env.SystemRoot
    let child: ChildLike
    try {
      child = deps.fork(deps.modulePath, [deps.arg], {
        serviceName: VALIDATE_SERVICE_NAME,
        stdio: 'pipe',
        env
      })
    } catch {
      resolve({ ok: false, reason: 'engine-unavailable' })
      return
    }
    let done = false
    let spawned = false
    let killWanted = false
    const kill = (): void => {
      killWanted = true
      if (!spawned) return // no pid yet: killed on 'spawn'
      try {
        child.kill()
      } catch {
        // already gone
      }
    }
    const finish = (r: ValidateOutcome): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (!r.ok) deps.log?.(`ocr: language file trial failed (${r.reason})`)
      kill()
      resolve(r)
    }
    const timer = setTimeout(
      () => finish({ ok: false, reason: 'timeout' }),
      deps.timeoutMs ?? VALIDATE_TIMEOUT_MS
    )
    for (const s of [child.stdout, child.stderr]) {
      s?.on('data', () => {})
      s?.on('error', () => {})
    }
    child.on('spawn', () => {
      spawned = true
      if (killWanted) {
        kill()
        return
      }
      try {
        child.postMessage({ validateLang: req })
      } catch {
        finish({ ok: false, reason: 'crashed' })
      }
    })
    child.on('message', (m) => {
      let msg: ReturnType<typeof parseValidateToMain>
      try {
        msg = parseValidateToMain(m)
      } catch {
        finish({ ok: false, reason: 'crashed' })
        return
      }
      const v = msg.validatedLang
      // A network attempt from the trial is a failure whatever else it says.
      if (v.tripwire !== 0) finish({ ok: false, reason: 'crashed' })
      else finish(v.ok ? { ok: true } : { ok: false, reason: v.reason ?? 'crashed' })
    })
    child.on('exit', () => {
      spawned = true
      finish({ ok: false, reason: 'crashed' })
    })
    child.on('error', () => finish({ ok: false, reason: 'crashed' }))
  })
}
