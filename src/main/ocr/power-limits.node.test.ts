import { describe, expect, it } from 'vitest'

import { powerLimits } from './power-limits'
import { concurrency, defaultBudgets } from './process/budget'

const sys = { totalmem: 32e9, availableMemory: 16e9, cpus: 8 }
/** The recognize threads a machine with these power readings runs. */
const threads = (
  platform: string,
  power: Partial<Parameters<typeof powerLimits>[1]> = {}
): number =>
  concurrency(
    sys,
    {
      ...powerLimits(platform, {
        onBattery: false,
        thermal: 'unknown',
        speedLimit: 100,
        ...power
      }),
      divisor: 1
    },
    defaultBudgets(platform)
  )

describe('power limits', () => {
  it('Windows ignores the speed limit: it follows CPU load, not throttling', () => {
    for (const speedLimit of [79, 64, 50]) {
      expect(
        powerLimits('win32', { onBattery: false, thermal: 'unknown', speedLimit }).speedLimit
      ).toBe(100)
      expect(threads('win32', { speedLimit })).toBe(4)
    }
  })

  it('macOS keeps the reported limit: one thread under 80', () => {
    expect(threads('darwin', { speedLimit: 80 })).toBe(4)
    expect(threads('darwin', { speedLimit: 79 })).toBe(1)
  })

  it('the battery and thermal rules apply on every platform', () => {
    for (const platform of ['win32', 'darwin', 'linux']) {
      expect(threads(platform, { onBattery: true })).toBe(2)
      expect(threads(platform, { thermal: 'serious' })).toBe(1)
    }
  })
})
