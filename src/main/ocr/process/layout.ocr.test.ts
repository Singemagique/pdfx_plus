// Tier 1: `Tess.layout` against the REAL core, where the 1.1.5 units path differs from any fake:
// - pages Tesseract finds nothing on (AnalyseLayout returns a null iterator, which the core's
//   wrapper turns into −1) must read exactly as they did before units;
// - a Recognize that reuses a layout, and a Recognize after a layout nobody reused, give the hOCR of
//   a fresh engine;
// - when an allocation fails in the layout, the engine reads nothing more: a Recognize after it can
//   report a page with no words as a success;
// - the C++ wrapper (build/ocr-core/glue/wrapper.cpp) checks the bounds of every value it hands out
//   and frees Tesseract's iterator.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  createTess,
  fullPageParams,
  type LayoutBlock,
  type Tess,
  type TessApi,
  type TessError,
  type TessFactory
} from '../../../shared/ocr/engine/tess-core'
import type { Gray } from '../../../shared/ocr/preprocess/image'
import { REPO_ROOT, nodeModulesEnginePaths } from '../test-utils/engine-harness'
import { ENGINE_DATA } from './engine-manifest'
import { compileCore, gunzipTraineddata, loadGlue } from './engine-node'
import { recognizePage, type RecognizeOutcome } from './recognize-core'
import { TEXT_TYPES, UNIT_TUNING, planUnits } from './unit-plan'
import { trialStrip } from './validate-lang'

const W = 1275
const H = 1650
const DPI = 150

/** Black `w` × `h` marks every `px` × `py` pixels on a white page. */
function marks(w: number, h: number, px: number, py: number): Gray {
  const data = new Uint8Array(W * H).fill(255)
  for (let y = 60; y + h < H - 60; y += py)
    for (let x = 60; x + w < W - 60; x += px)
      for (let d = 0; d < h; d++) data.fill(0, (y + d) * W + x, (y + d) * W + x + w)
  return { width: W, height: H, data }
}

let wasmModule: WebAssembly.Module
let factory: TessFactory
let eng: Uint8Array

beforeAll(async () => {
  const paths = nodeModulesEnginePaths()
  wasmModule = await compileCore(paths.ocrCore)
  factory = loadGlue(paths.ocrCore)
  eng = gunzipTraineddata(
    'eng',
    new Uint8Array(readFileSync(join(REPO_ROOT, ENGINE_DATA.eng.source)))
  )
})

const engine = (): Promise<Tess> =>
  createTess({ factory, wasmModule, traineddata: { eng } }, ['eng'])

/** An engine with the glue's own API object, to call it directly. */
async function rawEngine(): Promise<{ tess: Tess; api: TessApi }> {
  const apis: TessApi[] = []
  const tess = await createTess(
    {
      factory: async (o) => {
        const m = await factory(o)
        const Api = m.TessBaseAPI
        function Keep(): TessApi {
          apis.push(new Api())
          return apis[0]
        }
        m.TessBaseAPI = Keep as unknown as typeof Api
        return m
      },
      wasmModule,
      traineddata: { eng }
    },
    ['eng']
  )
  return { tess, api: apis[0] }
}

/** An engine whose memory refuses to grow past `limit.bytes`, as under memory pressure. */
async function cappedEngine(limit: { bytes: number }): Promise<Tess> {
  return createTess(
    {
      factory: (o) =>
        factory({
          ...o,
          instantiateWasm: (imports, done) =>
            o.instantiateWasm(imports, (inst, mod) => {
              const memory = Object.values(inst.exports).find(
                (x) => x instanceof WebAssembly.Memory
              )!
              // The glue's own heap growth calls this, and takes a throw as "no memory".
              memory.grow = (pages) => {
                if (memory.buffer.byteLength + pages * 65536 > limit.bytes)
                  throw new RangeError('WebAssembly.Memory.grow(): Unable to grow instance memory')
                return WebAssembly.Memory.prototype.grow.call(memory, pages)
              }
              done(inst, mod)
            })
        }),
      wasmModule,
      traineddata: { eng }
    },
    ['eng']
  )
}

/** A 2200 × 2900 page of bitmap text in four blocks, past the ink gate. */
function dense(): Gray {
  const width = 2200
  const height = 2900
  const data = new Uint8Array(width * height).fill(255)
  const words = ['HELLO', 'WORLD', 'RED', 'OLDER', 'WHEEL', 'LOWER', 'HOLE', 'DOOR', 'WE', 'HEROD']
  let w = 0
  for (const top of [100, 1500])
    for (const left of [60, 1140])
      for (let line = 0; line < 26; line++) {
        let text = ''
        for (; text.length < 44; w += 3) text += words[(w + line * line) % words.length] + ' '
        const strip = trialStrip(text.slice(0, 44).trimEnd(), 3)
        for (let y = 0; y < 21; y++)
          data.set(
            strip.data.subarray((40 + y) * strip.width + 40, (41 + y) * strip.width - 40),
            (top + line * 50 + y) * width + left
          )
      }
  return { width, height, data }
}

/** Two six-line paragraphs of bitmap text with a full-width rule between them. */
function ruled(): Gray {
  const data = new Uint8Array(W * H).fill(255)
  // Another word order on every line: gaps that line up would be read as columns.
  const words = ['HELLO', 'WORLD', 'RED', 'OLDER', 'WHEEL', 'LOWER', 'HOLE', 'DOOR', 'WE', 'HEROD']
  let w = 0
  for (const top of [100, 500])
    for (let line = 0; line < 6; line++) {
      let text = ''
      for (; text.length < 48; w += 3) text += words[(w + line * line) % words.length] + ' '
      const strip = trialStrip(text.slice(0, 48).trimEnd(), 3)
      // The text's own rows: trialStrip puts a 40 px margin around 7 × 3 px of glyphs.
      for (let y = 0; y < 21; y++)
        data.set(
          strip.data.subarray((40 + y) * strip.width, (41 + y) * strip.width),
          (top + line * 40 + y) * W + 100
        )
    }
  for (let y = 400; y < 405; y++) data.fill(0, y * W + 140, y * W + 1000)
  return { width: W, height: H, data }
}

const stable = (o: RecognizeOutcome): unknown => ({
  raw: o.raw,
  chosen: o.chosen,
  passes: o.passes.map(({ ms: _ms, ...p }) => p),
  stats: o.stats
})

describe('tier 1: layout on the real glue', () => {
  it('a blank page: null, nothing to reuse, and the engine still reads', async () => {
    const t = await engine()
    const blank: Gray = { width: W, height: H, data: new Uint8Array(W * H).fill(255) }
    expect(t.layout(blank, fullPageParams(DPI))).toBeNull()
    expect(() => t.recognizeLaidOut()).toThrow(/fresh layout/)
    expect(t.broken).toBe(false)
    expect(t.recognize(blank, fullPageParams(DPI)).hocr).toContain('ocr_page')
    t.end()
  })

  it('text and a rule: blocks with their lines; reusing the layout changes nothing', async () => {
    const img = ruled()
    const params = fullPageParams(DPI)
    const fresh = await engine()
    const want = fresh.recognize(img, params).hocr
    expect(want.match(/class='ocrx_word'/g)!.length).toBeGreaterThan(20)
    fresh.end()

    const t = await engine()
    const blocks = t.layout(img, params)!
    const text = blocks.filter((b) => TEXT_TYPES.has(b.type))
    // Every one of the 12 printed lines is in a text block's line (some are cut at word gaps).
    for (const top of [100, 500])
      for (let y = top + 10; y < top + 240; y += 40)
        expect(text.some((b) => b.lines.some((l) => l.y0 < y && y < l.y1))).toBe(true)
    expect(blocks.map((b) => b.type)).toContain(12) // the rule
    // A fresh engine's first Recognize reuses the layout.
    expect(t.recognizeLaidOut().hocr === want).toBe(true)
    // The same after another page, and for a plain Recognize after a layout nobody reused.
    t.recognize(marks(25, 2, 42, 12), params)
    expect(t.layout(img, params)).toEqual(blocks)
    expect(t.recognizeLaidOut().hocr === want).toBe(true)
    expect(t.layout(img, params)).toEqual(blocks)
    expect(t.recognize(img, params).hocr === want).toBe(true)
    expect(t.stderrCount).toBe(0)
    t.end()
  })

  it('memory that cannot grow during the layout: OOM-shaped, whole or missing, never a read', async () => {
    const img = dense()
    const params = fullPageParams(300)
    const blank: Gray = { width: 1200, height: 1600, data: new Uint8Array(1200 * 1600).fill(255) }
    // Each engine has read another page before, like a thread in use.
    const used = async (limit: { bytes: number }): Promise<Tess> => {
      const t = await cappedEngine(limit)
      t.recognize(blank, params)
      return t
    }
    const free = await used({ bytes: Infinity })
    const from = free.heapBytes()
    const want = free.layout(img, params)!
    const to = free.heapBytes()
    expect(planUnits(want, img)).not.toBeNull()
    expect(to).toBeGreaterThan(from)
    free.end()

    let oom = 0
    const steps = 8
    for (let i = 0; i < steps; i++) {
      const limit = { bytes: Infinity }
      const t = await used(limit)
      expect(t.heapBytes()).toBe(from)
      limit.bytes = from + Math.round(((to - from) * i) / steps / 65536) * 65536
      const at = `limit ${limit.bytes}`
      let failed: unknown = null
      let blocks: LayoutBlock[] | null = null
      let reads = 0
      // The whole pipeline, with memory back as soon as the layout has returned.
      try {
        recognizePage(
          {
            recognize: (g, p) => {
              reads++
              return t.recognize(g, p)
            },
            layout: (g, p) => {
              try {
                blocks = t.layout(g, p)
                return blocks
              } finally {
                limit.bytes = Infinity
              }
            },
            recognizeLaidOut: () => t.recognizeLaidOut()
          },
          img,
          300,
          { langs: ['eng'], adaptive: false }
        )
      } catch (e) {
        failed = e
      }
      // The layout ran (memory is back), and either it is the whole layout or the page fails.
      expect(limit.bytes, at).toBe(Infinity)
      if (failed === null) {
        expect(blocks, at).toEqual(want)
        continue
      }
      expect(failed, at).toMatchObject({ kind: expect.stringMatching(/^(oom|abort)$/) })
      if ((failed as TessError).kind === 'oom') oom++
      expect(reads, at).toBe(0)
      expect(t.broken, at).toBe(true)
      expect(() => t.recognize(img, params), at).toThrow(/no longer trusted/)
    }
    expect(oom).toBeGreaterThan(0)
  })

  it('the wrapper gives −1 for a row or field that does not exist', async () => {
    const { tess, api } = await rawEngine()
    expect(api.AnalyseLayout()).toBe(-1) // no image yet
    expect(api.LayoutValue(0, 0)).toBe(-1)
    const img = ruled()
    const rows = tess.layout(img, fullPageParams(DPI))!.reduce((n, b) => n + 1 + b.lines.length, 0)
    expect(api.AnalyseLayout()).toBe(rows)
    for (let f = 0; f < 6; f++) expect(api.LayoutValue(rows - 1, f)).toBeGreaterThanOrEqual(0)
    const max = 2 ** 31 - 1
    for (const [row, field] of [
      [-1, 0],
      [rows, 0],
      [max, 0],
      [-max - 1, 0],
      [715_827_883, 0], // × 6 fields wraps past 2^32
      [0, -1],
      [0, 6],
      [0, max],
      [0, -max - 1]
    ])
      expect(api.LayoutValue(row, field), `${row}, ${field}`).toBe(-1)
    // A blank page: no layout, and the last one's rows are gone.
    expect(
      tess.layout(
        { width: W, height: H, data: new Uint8Array(W * H).fill(255) },
        fullPageParams(DPI)
      )
    ).toBeNull()
    expect(api.LayoutValue(0, 0)).toBe(-1)
    tess.end()
  })

  it('the wrapper frees the iterator: 100,000 layouts do not grow the heap', async () => {
    const { tess, api } = await rawEngine()
    // One short line, so a layout of the image already loaded takes microseconds.
    expect(tess.layout(trialStrip(), fullPageParams(300))).not.toBeNull()
    for (let i = 0; i < 1000; i++) api.AnalyseLayout()
    const before = tess.heapBytes()
    for (let i = 0; i < 100_000; i++) if (api.AnalyseLayout() < 2) throw new Error('lost layout')
    expect(tess.heapBytes()).toBe(before)
    tess.end()
  })

  it.each([
    ['a dot grid', () => marks(4, 4, 14, 14)],
    ['hatching', () => marks(25, 2, 42, 12)]
  ])('%s past the ink gate, with no blocks: reads exactly as without units', async (_, make) => {
    const img = make()
    const t = await engine()
    let layouts = 0
    const units = recognizePage(
      {
        recognize: (i, p) => t.recognize(i, p),
        layout: (i, p) => {
          layouts++
          const blocks = t.layout(i, p)
          expect(blocks).toBeNull()
          return blocks
        },
        recognizeLaidOut: () => t.recognizeLaidOut()
      },
      img,
      DPI,
      { langs: ['eng'] }
    )
    expect(units.stats.ink).toBeGreaterThanOrEqual(UNIT_TUNING.minInk)
    expect(layouts).toBeGreaterThan(0)
    expect(t.broken).toBe(false)
    t.end()
    const w = await engine()
    const whole = recognizePage(w, img, DPI, { langs: ['eng'], noUnits: true })
    expect(stable(units)).toEqual(stable(whole))
    w.end()
  })
})
