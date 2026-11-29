// Test-only: synthetic .traineddata containers (tessdata-header.ts reads their table of contents).

/**
 * A minimal Tesseract table of contents: 24 entries, the given components present with `size`
 * bytes each (filled with `seed`), in index order.
 */
export function fakeTraineddata(components: number[], size = 4000, seed = 1): Uint8Array {
  const n = 24
  const header = 4 + 8 * n
  const out = new Uint8Array(header + components.length * size)
  const view = new DataView(out.buffer)
  view.setInt32(0, n, true)
  for (let i = 0; i < n; i++) view.setBigInt64(4 + 8 * i, -1n, true)
  components.forEach((c, k) => view.setBigInt64(4 + 8 * c, BigInt(header + k * size), true))
  let x = seed * 7919
  for (let i = header; i < out.length; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    out[i] = x >>> 24
  }
  return out
}
