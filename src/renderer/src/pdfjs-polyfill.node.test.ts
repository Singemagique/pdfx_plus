// The pdf.js polyfills (pdfjs-polyfill.ts): installed only when the runtime lacks the method, as
// Electron 38's Chromium does. Math.sumPrecise is what pdf.js's AES-256 password check needs.

import { describe, expect, it, vi } from 'vitest'

describe('Math.sumPrecise polyfill', () => {
  it('is installed when missing and sums like the proposal on what pdf.js passes', async () => {
    const math = Math as unknown as { sumPrecise?: (items: Iterable<number>) => number }
    const native = math.sumPrecise
    delete math.sumPrecise
    try {
      vi.resetModules()
      await import('./pdfjs-polyfill')
      const sum = math.sumPrecise!
      expect(typeof sum).toBe('function')
      // pdf.js PDF20: the first 16 bytes of an AES block, mod 3.
      const bytes = Uint8Array.from({ length: 16 }, (_, i) => (i * 37 + 200) & 255)
      expect(sum(bytes.slice(0, 16) as unknown as Iterable<number>)).toBe(
        bytes.reduce((a, b) => a + b, 0)
      )
      expect(sum([0.1, 0.2, 0.3])).toBe(0.6) // a plain loop gives 0.6000000000000001
      expect(sum([1e20, 1, -1e20])).toBe(1)
      expect(Object.is(sum([]), -0)).toBe(true)
      expect(sum([Infinity, 1])).toBe(Infinity)
      expect(sum([Infinity, -Infinity])).toBeNaN()
      expect(() => sum(['1' as unknown as number])).toThrow(TypeError)
    } finally {
      if (native) math.sumPrecise = native
      else delete math.sumPrecise
    }
  })
})
