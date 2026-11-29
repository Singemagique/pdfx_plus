// Tier 1 (DESIGN.md D6 follow-up): one of the user's own language files in a REAL recognize thread
// with the real core. `add-data` with its record makes it usable; `remove-data` takes it out for
// good: an engine already built from it is ended, not kept for the next page that asks for it.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, expect, it } from 'vitest'

import { readTessdataToc } from '../../../shared/ocr/tessdata-header'
import { disposeBundles, REPO_ROOT, startEngineThread } from '../test-utils/engine-harness'
import { ENGINE_DATA } from './engine-manifest'
import { trialStrip } from './validate-lang'

afterAll(disposeBundles)

it('a removed user file leaves the thread at once, even with its engine already built', async () => {
  // eng with one byte of its version string changed: a working model no catalogue hash knows.
  const raw = new Uint8Array(gunzipSync(readFileSync(join(REPO_ROOT, ENGINE_DATA.eng.source))))
  const toc = readTessdataToc(raw)
  if ('problem' in toc) throw new Error(toc.problem)
  const [version] = toc.components.get(23)!
  raw[version] = raw[version] === 0x34 ? 0x35 : 0x34
  const data = new SharedArrayBuffer(raw.length)
  new Uint8Array(data).set(raw)
  const code = 'qab_cdef'
  const sha256 = createHash('sha256').update(raw).digest('hex')

  const t = await startEngineThread()
  try {
    const page = (langs: string[]): ReturnType<typeof t.recognize> =>
      t.recognize(trialStrip(), 300, langs, false, { rawPass1: true })
    await expect(page([code])).rejects.toThrow(/not available/)
    t.send({
      type: 'add-data',
      data: { [code]: data },
      user: { [code]: { bytes: raw.length, sha256 } }
    })
    await page([code])
    await page([code]) // the same engine, reused
    t.send({ type: 'remove-data', langs: [code] })
    await expect(page([code])).rejects.toThrow(/not available/)
    // The thread itself is fine, for every other language.
    await page(['eng'])
    expect(t.tripwire).toBe(0)
  } finally {
    await t.dispose()
  }
}, 60_000)
