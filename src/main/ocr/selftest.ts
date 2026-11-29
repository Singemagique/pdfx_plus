// `pdfx --ocr-selftest <out.json>` (DESIGN.md §3.9.3 tier 1c). Main plays the renderer over a real
// port into the real utility process: open the embedded clean300 scan, triage it with PDFium in the
// raster thread (it must be `scanned`), render it, recognise it with the real engine from
// resources/ocr, and require the packed result (stamped with triage's class) to match the recorded
// replay exactly (selftest-fixture.ts). Then the same for the dense page, whose pass is split into
// units (1.1.5): exactly the recorded number must have been read, some of them by helper threads
// when the machine allows two threads or more. Then check every tripwire counter is 0. The shortcut
// check and the crash phase below run alongside it, on all three OSes in CI.
//
// This file is the session logic only (no Electron import), so it also runs in vitest against the
// coordinator; host.ts `runOcrSelftest` wires it to the packaged app and writes the report.

import { createHash } from 'node:crypto'

import {
  OCR_DISCONNECTED_CHANNEL,
  OCR_PORT_CHANNEL,
  OCR_PROTOCOL_VERSION,
  parseFromOcr,
  type FromOcr,
  type Heartbeat,
  type PageResult,
  type ToOcr,
  type TripwireSelfCheck
} from '../../shared/ocr/protocol'
import { unpack, type PackedOcrPage } from '../../shared/ocr/types'
import { SELFTEST, SELFTEST_DENSE, selftestPdf, type SelftestFixture } from './selftest-fixture'
import {
  BACKOFF_MS,
  LIVENESS_MS,
  type ExitInfo,
  type OcrSupervisor,
  type WebContentsLike
} from './supervisor'

/**
 * SHA-256 over everything a packed page says about its words: status, DPI, text and every array
 * (little-endian on every platform PDFx ships for), plus the line languages, and its provenance and
 * confidence: the languages and data hashes it was recognised with (sorted), the calibrated mean
 * and its source. Two runs agree on it only if they produced the same words at the same Float32
 * positions, stamped with the same manifest hashes.
 */
export function packedDigest(p: PackedOcrPage): string {
  const h = createHash('sha256')
  h.update(`${p.status}\n${p.renderDpi}\n${p.engineId}\n${p.text}\n`)
  for (const a of [p.wordOff, p.wordGeom, p.wordLine, p.lineGeom, p.charOff, p.charEdges]) {
    h.update(a ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(0))
    h.update('|')
  }
  h.update(JSON.stringify(p.lineLang ?? null))
  const hashes = Object.keys(p.dataHashes)
    .sort()
    .map((l) => [l, p.dataHashes[l]])
  h.update(
    JSON.stringify({
      langs: p.langs,
      dataHashes: hashes,
      meanConfCal: p.meanConfCal,
      confSource: p.confSource,
      pipelineVersion: p.pipelineVersion,
      pageClass: p.pageClass
    })
  )
  return h.digest('hex')
}

/** The copy text of a packed page (words by spaces, lines by newlines). */
export function packedCopyText(p: PackedOcrPage): string {
  return unpack(p)
    .lines.map((l) => l.words.map((w) => w.t).join(' '))
    .join('\n')
}

/** What the report carries about the page instead of its arrays. */
export interface SelftestPageSummary {
  status: string
  reason?: string
  renderDpi: number | null
  raster: { width: number; height: number } | null
  words: number
  digest: string | null
  digestMatches: boolean
  textMatches: boolean
  meanConfCal: number | null
  /** The class the recognised page was stamped with (triage's). */
  pageClass: string | null
}

export interface SelftestDenseSummary extends SelftestPageSummary {
  /** Units read during this phase: by the page's own thread and by helpers. */
  units: { own: number; helpers: number }
  /** The recognize threads the machine allowed before and after it (no helper runs at 1). */
  concurrency: { before: number; after: number }
}

/** What the report carries about the page's triage (never its native words). */
export interface SelftestTriageSummary {
  pageClass: string | null
  failure?: string
  refused?: string
  renderDpi: number | null
  effectiveDpi: number | null
  bitsPerPixel: number | null
}

/**
 * The class triage must give the self-test page: an image-only scan of the clean300 preset. The
 * recognised page carries it too, and the recorded digest covers it.
 */
export const SELFTEST_PAGE_CLASS = 'scanned'

/** The renderer end of the port, as main holds it (a MessagePortMain). */
export interface SelftestPort {
  on(event: 'message', listener: (e: { data: unknown }) => void): unknown
  /** The other end went away (the utility process died or was killed). */
  on(event: 'close', listener: () => void): unknown
  postMessage(msg: unknown): void
  start(): void
  close(): void
}

export interface SelftestReport {
  ok: boolean
  failures: string[]
  protocolVersion: number
  timingsMs: Record<string, number>
  opened: { pageCount: number } | null
  /** What triage said about the page (it runs first, as the renderer would run it). */
  triage: SelftestTriageSummary | null
  page: SelftestPageSummary | null
  /** The dense page, and who read its units. */
  dense: SelftestDenseSummary | null
  jobDone: { done: number; failed: number; cancelled: boolean } | null
  heartbeat: Heartbeat | null
  /** Every message the "renderer" received passed the protocol validator. */
  messagesValid: boolean
  messageCount: number
}

export const SELFTEST_DPI = SELFTEST.dpi

/**
 * Escape hatches the utility process's own self-check must have called (and seen trip). Any one
 * missing from `checked` means the check itself was cut down, which fails the self-test too.
 */
export const REQUIRED_CHILD_CHECKS = [
  'process._linkedBinding',
  'process.binding',
  'process.dlopen',
  'worker_threads.Worker',
  'child_process.spawn',
  'dgram.Socket',
  'dns.Resolver',
  'electron.net.isOnline'
] as const

/**
 * What the child said about its own tripwire in `ready`: in a utility process require('electron').net
 * exists (PR0), so all four members must be stubbed, and every required escape hatch must have
 * tripped when the child called it on itself.
 */
export function childTripwireFailures(
  electronNet: readonly string[] | null,
  selfCheck: TripwireSelfCheck | null
): string[] {
  const failures: string[] = []
  if ((electronNet ?? []).length !== 4)
    failures.push(`electron.net stubs: ${JSON.stringify(electronNet)}, expected 4`)
  if (!selfCheck) failures.push('no tripwire self-check from the utility process')
  else {
    if (selfCheck.failed.length > 0)
      failures.push(
        `tripwire self-check failed in the utility process: ${selfCheck.failed.join(', ')}`
      )
    const missing = REQUIRED_CHILD_CHECKS.filter((c) => !selfCheck.checked.includes(c))
    if (missing.length > 0) failures.push(`tripwire self-check skipped: ${missing.join(', ')}`)
  }
  return failures
}
const STEP_TIMEOUT_MS = 60_000

function summarise(p: PageResult, f: SelftestFixture): SelftestPageSummary {
  const rec = p.recognition
  const digest = rec ? packedDigest(rec) : null
  const s: SelftestPageSummary = {
    status: p.status,
    renderDpi: p.renderDpi,
    raster: p.raster,
    words: rec ? rec.wordOff.length - 1 : 0,
    digest,
    digestMatches: digest === f.expected.digest,
    textMatches: !!rec && packedCopyText(rec) === f.expected.text,
    meanConfCal: rec?.meanConfCal ?? null,
    pageClass: rec?.pageClass ?? null
  }
  if (p.reason) s.reason = p.reason
  return s
}

/**
 * What is wrong with the dense page's result ([] = nothing). With two threads or more a helper
 * always reads a unit: three units or more means two are queued while the page's own thread reads
 * the first, which is when the coordinator starts a helper (placeUnits). With one thread the page's
 * own reads them all. `concurrency` follows the memory available, so both readings must allow it.
 */
export function denseFailures(d: SelftestDenseSummary): string[] {
  const e = SELFTEST_DENSE.expected
  const out: string[] = []
  if (d.status !== e.status) out.push(`dense page: status ${d.status} (${d.reason ?? '-'})`)
  if (!d.digestMatches || !d.textMatches) out.push('dense page: differs from the recorded replay')
  const { own, helpers } = d.units
  if (own + helpers !== e.units)
    out.push(`dense page: ${own} + ${helpers} units read, expected ${e.units} in all`)
  if (helpers === 0 && Math.min(d.concurrency.before, d.concurrency.after) >= 2)
    out.push(`dense page: no helper read a unit (concurrency ${d.concurrency.after})`)
  return out
}

/**
 * Run the session over `port`. Every step fails at once, instead of after STEP_TIMEOUT_MS, when
 * `abort` rejects (host.ts: the supervisor went fatal, e.g. an engine file failed its manifest
 * check) or the port's other end closes; the failure is that reason.
 */
export async function selftestSession(
  port: SelftestPort,
  heartbeat: () => Promise<Heartbeat>,
  now: () => number = () => performance.now(),
  abort?: Promise<never>
): Promise<SelftestReport> {
  const failures: string[] = []
  const timingsMs: Record<string, number> = {}
  const received: FromOcr[] = []
  let messagesValid = true
  const waiters: Array<{ pred: (m: FromOcr) => boolean; resolve: (m: FromOcr) => void }> = []
  let aborted: Error | null = null
  const onAbort = new Set<(e: Error) => void>()
  let closing = false
  const fail = (e: Error): void => {
    if (aborted || closing) return
    aborted = e
    for (const r of [...onAbort]) r(e)
  }
  abort?.catch((e: unknown) => fail(e instanceof Error ? e : new Error('aborted')))
  port.on('close', () => fail(new Error('the utility process closed the port')))
  /** `p`, unless the session is aborted first. */
  const unlessAborted = <T>(p: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (aborted) return reject(aborted)
      const off = (e: Error): void => reject(e)
      onAbort.add(off)
      p.then(
        (v) => {
          onAbort.delete(off)
          resolve(v)
        },
        (e: unknown) => {
          onAbort.delete(off)
          reject(e)
        }
      )
    })

  port.on('message', (e) => {
    let m: FromOcr
    try {
      m = parseFromOcr(e.data)
    } catch {
      messagesValid = false
      return
    }
    received.push(m)
    for (const w of [...waiters])
      if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1)
        w.resolve(m)
      }
  })
  port.start()

  const wait = (what: string, pred: (m: FromOcr) => boolean): Promise<FromOcr> =>
    new Promise((resolve, reject) => {
      const found = received.find(pred)
      if (found) return resolve(found)
      if (aborted) return reject(aborted)
      const done = (): void => {
        clearTimeout(timer)
        onAbort.delete(off)
        const i = waiters.indexOf(waiter)
        if (i >= 0) waiters.splice(i, 1)
      }
      const off = (e: Error): void => {
        done()
        reject(e)
      }
      const waiter = {
        pred,
        resolve: (m: FromOcr) => {
          done()
          resolve(m)
        }
      }
      const timer = setTimeout(() => {
        done()
        reject(new Error(`timed out waiting for ${what}`))
      }, STEP_TIMEOUT_MS)
      onAbort.add(off)
      waiters.push(waiter)
    })
  const send = (m: ToOcr): void => port.postMessage(m)
  const errorOf = (m: FromOcr): string | null => ('error' in m ? m.error.code : null)

  let opened: SelftestReport['opened'] = null
  let triage: SelftestTriageSummary | null = null
  let page: SelftestPageSummary | null = null
  let dense: SelftestDenseSummary | null = null
  let jobDone: SelftestReport['jobDone'] = null
  let hb: Heartbeat | null = null
  try {
    let t = now()
    send({ open: { src: 'selftest', bytes: selftestPdf() } })
    const o = await wait('opened', (m) => 'opened' in m || 'error' in m)
    timingsMs.open = now() - t
    if ('opened' in o) opened = { pageCount: o.opened.pageCount }
    else throw new Error(`open failed: ${errorOf(o)}`)
    if (opened.pageCount !== 1) failures.push(`page count ${opened.pageCount}, expected 1`)

    // Triage first (PDFium in the raster thread, §3.4.1): the coordinator keeps the class and
    // stamps it on the recognised page.
    t = now()
    send({ triage: { src: 'selftest', pages: [0] } })
    const tr = await wait('triaged', (m) => ('triaged' in m && m.triaged.done) || 'error' in m)
    timingsMs.triage = now() - t
    if (!('triaged' in tr)) throw new Error(`triage failed: ${errorOf(tr)}`)
    const tp = received
      .flatMap((m) => ('triaged' in m ? m.triaged.pages : []))
      .find((p) => p.index === 0)
    if (tp) {
      triage = {
        pageClass: tp.pageClass,
        renderDpi: tp.renderDpi,
        effectiveDpi: tp.effectiveDpi,
        bitsPerPixel: tp.bitsPerPixel
      }
      if (tp.failure) triage.failure = tp.failure
      if (tp.refused) triage.refused = tp.refused
      if (tp.pageClass !== SELFTEST_PAGE_CLASS)
        failures.push(
          `triage class ${tp.pageClass ?? `none (${tp.failure ?? '-'})`}, expected ${SELFTEST_PAGE_CLASS}`
        )
    } else failures.push('no triage result for page 0')

    t = now()
    send({
      recognize: {
        jobId: 'selftest-1',
        src: 'selftest',
        pages: [{ index: 0, userUnit: 1, ...SELFTEST.page }],
        opts: { langs: SELFTEST.langs, renderDpi: SELFTEST_DPI }
      }
    })
    const done = await wait('jobDone', (m) => 'jobDone' in m || 'error' in m)
    timingsMs.recognize = now() - t
    if ('jobDone' in done) {
      const { done: d, failed, cancelled } = done.jobDone
      jobDone = { done: d, failed, cancelled }
    } else throw new Error(`recognize failed: ${errorOf(done)}`)
    const r = received.find((m) => 'result' in m)
    const result: PageResult | null = r && 'result' in r ? r.result.page : null
    page = result ? summarise(result, SELFTEST) : null

    const w = Math.round((SELFTEST.page.width * SELFTEST_DPI) / 72)
    const h = Math.round((SELFTEST.page.height * SELFTEST_DPI) / 72)
    if (!page) failures.push('no page result')
    else {
      if (page.status !== SELFTEST.expected.status)
        failures.push(`page status ${page.status} (${page.reason ?? '-'})`)
      if (page.raster?.width !== w || page.raster?.height !== h)
        failures.push(`raster ${JSON.stringify(page.raster)}, expected ${w}x${h}`)
      if (page.words !== SELFTEST.expected.words)
        failures.push(`${page.words} words, expected ${SELFTEST.expected.words}`)
      if (triage?.pageClass && page.pageClass !== triage.pageClass)
        failures.push(`page stamped ${page.pageClass}, triage said ${triage.pageClass}`)
      // The exact replay (§3.9.3 1c): the same words at the same Float32 positions as under Node.
      if (!page.digestMatches) failures.push('recognised page differs from the recorded replay')
      if (!page.textMatches) failures.push('recognised text differs from the recorded replay')
    }

    // The dense page: its units cross between real threads in this runtime.
    const before = await unlessAborted(heartbeat())
    t = now()
    const src = 'selftest-dense'
    send({ open: { src, bytes: selftestPdf(SELFTEST_DENSE) } })
    const od = await wait(
      'the dense page to open',
      (m) => ('opened' in m && m.opened.src === src) || 'error' in m
    )
    if (!('opened' in od)) throw new Error(`dense page: open failed: ${errorOf(od)}`)
    send({ triage: { src, pages: [0] } })
    const td = await wait(
      'the dense page’s triage',
      (m) => ('triaged' in m && m.triaged.src === src && m.triaged.done) || 'error' in m
    )
    if (!('triaged' in td)) throw new Error(`dense page: triage failed: ${errorOf(td)}`)
    send({
      recognize: {
        jobId: src,
        src,
        pages: [{ index: 0, userUnit: 1, ...SELFTEST_DENSE.page }],
        opts: { langs: SELFTEST_DENSE.langs, renderDpi: SELFTEST_DENSE.dpi }
      }
    })
    const dd = await wait(
      'the dense page',
      (m) => ('jobDone' in m && m.jobDone.jobId === src) || 'error' in m
    )
    if (!('jobDone' in dd)) throw new Error(`dense page: recognize failed: ${errorOf(dd)}`)
    timingsMs.dense = now() - t

    t = now()
    hb = await unlessAborted(heartbeat())
    timingsMs.heartbeat = now() - t
    const rd = received.find((m) => 'result' in m && m.result.jobId === src)
    if (rd && 'result' in rd) {
      dense = {
        ...summarise(rd.result.page, SELFTEST_DENSE),
        units: {
          own: hb.units.own - before.units.own,
          helpers: hb.units.helpers - before.units.helpers
        },
        concurrency: { before: before.concurrency, after: hb.concurrency }
      }
      failures.push(...denseFailures(dense))
    } else failures.push('dense page: no result')
    const tw = hb.tripwire
    if (tw.process !== 0 || tw.raster !== 0 || tw.recognize !== 0)
      failures.push(`network tripwire fired: ${JSON.stringify(tw)}`)
    if (!hb.tripwireIntact) failures.push('a tripwire stub was replaced in the utility process')
  } catch (e) {
    failures.push(e instanceof Error ? e.message : 'session failed')
  } finally {
    closing = true
    port.close()
  }
  if (!messagesValid) failures.push('a message failed the protocol validator')
  return {
    ok: failures.length === 0,
    failures,
    protocolVersion: OCR_PROTOCOL_VERSION,
    timingsMs,
    opened,
    triage,
    page,
    dense,
    jobDone,
    heartbeat: hb,
    messagesValid,
    messageCount: received.length
  }
}

// ---------------------------------------------------------------------------------------------
// The shortcut check (§3.8, §3.9.3 1c): Ctrl/Cmd+Shift+R sent to a HIDDEN app window with
// webContents.sendInputEvent must make main send `pdfx:menu` 'recognize-text' to the renderer
// exactly once, through window.ts's own before-input-event handler (the toolkit's
// watchWindowShortcuts preventDefaults every Ctrl/Cmd+R in packaged builds, and menu accelerators
// do not fire on a hidden window, PR0/PR0b). The driver counts that send at webContents.send and
// does not forward it (nothing should start recognising in a hidden window), so what passes is
// "main sent it once", not "the renderer handled it". selftest-shortcut.ts drives the real window;
// this is the verdict.

/** The chord menu.ts shows on Recognize Text… (shown only: window.ts delivers the key). */
export const RECOGNIZE_ACCELERATOR = 'CommandOrControl+Shift+R'

/** The parts of an Electron MenuItem the check reads. */
export interface MenuItemLike {
  id?: string
  label?: string
  accelerator?: string
  registerAccelerator?: boolean
  submenu?: { items: MenuItemLike[] } | null
}

/**
 * menu.ts's Document item, anywhere in the menu: id 'recognize-text' (the MenuAction), labelled
 * "Recognize Text…", SHOWING Ctrl/Cmd+Shift+R and NOT registering it (a registered accelerator
 * would fire a second Recognize in dev builds, menu.ts).
 */
export function hasRecognizeMenuItem(items: readonly MenuItemLike[] | undefined): boolean {
  for (const i of items ?? []) {
    if (
      i.id === 'recognize-text' &&
      i.label === 'Recognize Text…' &&
      i.accelerator === RECOGNIZE_ACCELERATOR &&
      i.registerAccelerator === false
    )
      return true
    if (hasRecognizeMenuItem(i.submenu?.items)) return true
  }
  return false
}

/** What the driver saw on the hidden window. */
export interface ShortcutObservation {
  /**
   * The application menu has the Recognize Text… item, showing Ctrl/Cmd+Shift+R without
   * registering it (`hasRecognizeMenuItem`).
   */
  menuItem: boolean
  /** `pdfx:menu` 'recognize-text' sends for the platform's chord (meta on darwin, control elsewhere). */
  sends: number
  /** Ctrl+Shift+R on darwin (must not fire; Cmd is the chord there); null elsewhere. */
  wrongModifierSends: number | null
  /** KeyR keyDowns our probe listener saw on the window (the input reached it). */
  keyDowns: number
  /** The window loaded the renderer before the keys were sent. */
  loaded: boolean
}

export interface ShortcutReport extends ShortcutObservation {
  status: 'pass' | 'fail'
  message: string
}

/**
 * Required on every OS (window.ts has the handler, menu.ts the item): pass only on exactly one
 * 'recognize-text' per press of the platform's chord (Cmd+Shift+R on darwin, Ctrl+Shift+R
 * elsewhere), none for Ctrl+Shift+R on darwin, and the Document menu's Recognize Text… item
 * present. Anything else fails; there is no skip.
 */
export function shortcutVerdict(o: ShortcutObservation): ShortcutReport {
  const chord = 'Ctrl/Cmd+Shift+R'
  const seen = `the key reached the hidden window ${o.keyDowns} time(s)`
  const fail = (why: string): ShortcutReport => ({ ...o, status: 'fail', message: why })
  if (!o.loaded) return fail(`the hidden window never loaded the renderer; ${seen}`)
  if (!o.menuItem)
    return fail(
      `the application menu has no Recognize Text… item showing ${RECOGNIZE_ACCELERATOR} ` +
        `(unregistered); ${seen}`
    )
  if (o.keyDowns === 0) return fail(`sendInputEvent never reached the hidden window`)
  if (o.sends !== 1)
    return fail(`${chord} sent 'recognize-text' ${o.sends} time(s) for one press, expected 1`)
  if (o.wrongModifierSends)
    return fail(`Ctrl+Shift+R on darwin sent 'recognize-text' ${o.wrongModifierSends} time(s)`)
  return {
    ...o,
    status: 'pass',
    message: `${chord} made main send 'recognize-text' to the renderer once; ${seen}`
  }
}

// ---------------------------------------------------------------------------------------------
// The crash phase (§4 PR11, R22, R23): a second supervisor (its own serviceName) forks one child
// that crashes itself with process.crash() (process/selftest-arg.ts). The supervisor must notice
// it (an exit, a child-process-gone, or on Linux a silent hang its liveness check kills), tell the
// owner 'crashed', respawn a clean child after the backoff and hand over a fresh port, and that
// child must answer a heartbeat with every tripwire at 0.

export interface CrashPhaseReport {
  ok: boolean
  failures: string[]
  /** How the supervisor classified the crashed child ('hung' on a Linux child that never exits). */
  firstExit: ExitInfo | null
  /** What the owner was told (`ocr:disconnected` reasons). */
  disconnects: string[]
  spawnCount: number
  /** A second port arrived (the respawned child was ready). */
  respawned: boolean
  heartbeat: Heartbeat | null
  /** From connect to the crash being classified, and to the respawned child's heartbeat. */
  detectMs: number | null
  totalMs: number
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Slack over the liveness window for the hung-child path: the kill, the backoff and a respawn. */
export const CRASH_DETECT_SLACK_MS = 20_000

/**
 * Run the crash phase on `sup`, which must fork its FIRST child with OCR_SELFTEST_CRASH_ARG and
 * every later one without (SupervisorDeps.forkArgs). Disposes `sup` before it returns.
 */
export async function crashPhase(
  sup: OcrSupervisor,
  closePort: (port: unknown) => void = (p) => (p as { close(): void }).close()
): Promise<CrashPhaseReport> {
  const t0 = Date.now()
  const failures: string[] = []
  const ports: unknown[] = []
  const disconnects: string[] = []
  // The owner is a stand-in renderer: the supervisor hands it ports and tells it about the crash,
  // exactly as it would the app window (the real window path is the shortcut check's).
  const wc: WebContentsLike = {
    id: -1,
    isDestroyed: () => false,
    postMessage: (channel, _message, transfer) => {
      if (channel === OCR_PORT_CHANNEL) ports.push(transfer?.[0])
    },
    send: (channel, ...args) => {
      if (channel === OCR_DISCONNECTED_CHANNEL)
        disconnects.push(String((args[0] as { reason?: unknown } | undefined)?.reason))
    },
    on: () => wc,
    removeListener: () => wc
  }
  const until = async (what: string, pred: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms
    while (!pred()) {
      if (sup.state === 'fatal') {
        failures.push(`OCR went fatal while waiting for ${what}`)
        return false
      }
      if (Date.now() > end) {
        failures.push(`timed out waiting for ${what}`)
        return false
      }
      await sleep(50)
    }
    return true
  }
  let firstExit: ExitInfo | null = null
  let heartbeat: Heartbeat | null = null
  let detectMs: number | null = null
  try {
    await crashAndRespawn()
  } catch (e) {
    failures.push(e instanceof Error ? e.message : 'crash phase failed')
  } finally {
    // Whatever happened above (a heartbeat that threw included): exactly one respawn, no loop.
    if (sup.spawnCount !== 2) failures.push(`${sup.spawnCount} child(ren) forked, expected 2`)
    if (disconnects.includes('crash-loop')) failures.push('the supervisor reported a crash loop')
    sup.dispose()
    for (const p of ports)
      try {
        closePort(p)
      } catch {
        // Already closed with its child.
      }
  }
  return {
    ok: failures.length === 0,
    failures,
    firstExit,
    disconnects,
    spawnCount: sup.spawnCount,
    respawned: ports.length >= 2,
    heartbeat,
    detectMs,
    totalMs: Date.now() - t0
  }

  // Connect, see the first child crash and be classified, then the respawned child's fresh port
  // and heartbeat. (A function declaration: hoisted above the try that calls it.)
  async function crashAndRespawn(): Promise<void> {
    sup.connect(wc)
    if (await until('the crashing child to hand over its port', () => ports.length >= 1, 30_000)) {
      // A crashed Linux child may never exit (R23); the liveness check then kills it as 'hung'.
      const noticed = await until(
        'the supervisor to notice the crash',
        () => sup.lastExit !== null,
        LIVENESS_MS + CRASH_DETECT_SLACK_MS
      )
      if (noticed) {
        detectMs = Date.now() - t0
        firstExit = { ...sup.lastExit! }
        if (!disconnects.includes('crashed'))
          failures.push(`the owner was told ${JSON.stringify(disconnects)}, expected 'crashed'`)
        const back = await until(
          'the respawned child to hand over a fresh port',
          () => ports.length >= 2,
          BACKOFF_MS[0] + 30_000
        )
        if (back) {
          if (ports[1] === ports[0]) failures.push('the respawned child reused the old port')
          heartbeat = await sup.requestHeartbeat()
          const tw = heartbeat.tripwire
          if (tw.process !== 0 || tw.raster !== 0 || tw.recognize !== 0)
            failures.push(`network tripwire fired in the respawned child: ${JSON.stringify(tw)}`)
        }
      }
    }
  }
}
