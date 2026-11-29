// pdf.js 5.x calls Map.prototype.getOrInsertComputed / getOrInsert (TC39 "Map.getOrInsert"
// proposal methods) without polyfilling them, and the Electron/Chromium runtime does not yet
// implement them natively. They are used while parsing AcroForm annotations and some content,
// so without this PDFs with form fields fail to render and getAnnotations throws. This module is
// imported by BOTH the main thread (main.tsx) and the pdf.js worker (pdfjs-worker.ts), since the
// worker runs in a separate realm with its own Map.prototype.
const proto = Map.prototype as unknown as Record<string, unknown>

if (typeof proto.getOrInsertComputed !== 'function') {
  proto.getOrInsertComputed = function (
    this: Map<unknown, unknown>,
    key: unknown,
    compute: (key: unknown) => unknown
  ) {
    if (!this.has(key)) this.set(key, compute(key))
    return this.get(key)
  }
}

if (typeof proto.getOrInsert !== 'function') {
  proto.getOrInsert = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (!this.has(key)) this.set(key, value)
    return this.get(key)
  }
}

// pdf.js 5.x's modern build also calls Math.sumPrecise (TC39 "Math.sumPrecise"), which Electron
// 38's Chromium does not implement either (the legacy build bundles core-js for it). It is in the
// AES-256 (security handler revision 6) password check, so without it EVERY AES-256 encrypted PDF
// failed to open ("UnknownErrorException: Math.sumPrecise is not a function") [measured: Electron
// run of an owner-password R6 file], and in TrueType font rebuilding and form-field text widths.
// Neumaier-compensated: exact for the integer sums the password check does, and as close as pdf.js
// needs for widths (a correctly rounded sum is not required there).
const math = Math as unknown as { sumPrecise?: (items: Iterable<number>) => number }

if (typeof math.sumPrecise !== 'function') {
  math.sumPrecise = function (items: Iterable<number>): number {
    let sum = 0
    let compensation = 0
    let any = false
    for (const x of items) {
      if (typeof x !== 'number') throw new TypeError('Math.sumPrecise: items must be numbers')
      any = true
      const t = sum + x
      compensation += Math.abs(sum) >= Math.abs(x) ? sum - t + x : x - t + sum
      sum = t
    }
    if (!any) return -0
    // An infinity or NaN: the plain sum already has the specified result (NaN for +∞ + −∞).
    return Number.isFinite(sum) ? sum + compensation : sum
  }
}

// A module (for the dynamic import in its test); it exports nothing.
export {}
