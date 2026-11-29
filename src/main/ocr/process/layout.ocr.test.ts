// Tier 1: `Tess.layout` against the REAL glue, where the 1.1.5 units path differs from any fake:
// pages Tesseract finds nothing on. `AnalyseLayout` then returns a wrapper around a null pointer (an
// object that is neither falsy nor `Module.NULL`, because wrappers are cached per class), and
// touching it traps and loses the engine. Such a page must read exactly as it did before units.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  createTess,
  fullPageParams,
  type Tess,
  type TessFactory
} from '../../../shared/ocr/engine/tess-core'
import type { Gray } from '../../../shared/ocr/preprocess/image'
import { REPO_ROOT, nodeModulesEnginePaths } from '../test-utils/engine-harness'
import { ENGINE_DATA } from './engine-manifest'
import { compileCore, gunzipTraineddata, loadGlue } from './engine-node'
import { recognizePage, type RecognizeOutcome } from './recognize-core'
import { UNIT_TUNING } from './unit-plan'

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
