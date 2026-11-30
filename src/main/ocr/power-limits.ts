// The power limits main sends the utility process (DESIGN.md §3.3.3), as a pure function (no
// Electron import; host.ts passes in powerMonitor's readings).

import type { OcrHostLimits, ThermalState } from '../../shared/ocr/protocol'

/**
 * The CPU speed limit OCR reacts to (under 80 it runs one recognize thread).
 *
 * Windows: always 100. Electron's `speed-limit-change` there follows how BUSY the CPU is, not how
 * much it is throttled: at 45–71% load it fell from 100 to 60 within 30 s, and at 100% load it
 * stayed at exactly 50, while Windows' own frequency limit (CallNtPowerInformation's MhzLimit)
 * equalled the maximum on every core [measured: Electron 38.8.6, i9-12900K, 24 threads; the load
 * and the two limits logged together for the first range]. OCR is itself such a load, so reacting
 * to it would stop the helpers that read a dense page's units, and cut an ordinary multi-page job
 * to one thread, just because the machine is working. The battery rule, the below-normal process
 * priority and the thread caps (budget.ts `concurrency`) still apply. Windows has no thermal state
 * either (`unknown`), so nothing there reports real throttling; the firmware slows the cores itself.
 *
 * macOS: the kernel's real throttling limit, as reported.
 */
export function cpuSpeedLimit(platform: string, reported: number): number {
  return platform === 'win32' ? 100 : reported
}

/** `init` and `limits` messages carry these; the supervisor adds its own divisor. */
export function powerLimits(
  platform: string,
  power: { onBattery: boolean; thermal: ThermalState; speedLimit: number }
): Omit<OcrHostLimits, 'divisor'> {
  return {
    onBattery: power.onBattery,
    thermal: power.thermal,
    speedLimit: cpuSpeedLimit(platform, power.speedLimit)
  }
}
