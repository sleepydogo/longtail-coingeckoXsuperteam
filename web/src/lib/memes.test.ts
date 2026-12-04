import assert from 'node:assert/strict'
import { test } from 'node:test'

import { csvText, launchesCsv, mcCandles, tinyUsd, type MemeRow } from './memes.ts'
import { sampleMentions, samplePosts } from './memes.sample.ts'

test('market-cap candles are price candles times the supply, volume untouched', () => {
  const [c] = mcCandles([{ t: 1, o: 1, h: 2, l: 0.5, c: 1.5, v: 7 }], 1000)
  assert.deepEqual(c, { t: 1, o: 1000, h: 2000, l: 500, c: 1500, v: 7 })
})

test('tiny prices keep three significant digits', () => {
  assert.equal(tinyUsd(0.0000020571), '$0.00000206')
  assert.equal(tinyUsd(1234.5), '$1,234.5')
})

test('csv text cells cannot start a spreadsheet formula', () => {
  assert.equal(csvText('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`)
  assert.equal(csvText('+1'), `"'+1"`)
  assert.equal(csvText('@cmd'), `"'@cmd"`)
  assert.equal(csvText('BONK'), '"BONK"')
})

test('the launches csv has one line per row and leaves missing numbers empty', () => {
  const row = { pool: 'P', name: '=evil', symbol: 'EV', token: 'T', dex: 'pumpswap', createdAt: '2026-12-04T19:48:16Z', createdMs: 0, priceUsd: 0.5, reserveUsd: null } as MemeRow
  const lines = launchesCsv([row], '2026-12-04T20:00:00.000Z').split('\n')
  assert.equal(lines.length, 2)
  assert.ok(lines[0].startsWith('captured_at,symbol,name'))
  assert.ok(lines[1].includes(`"'=evil"`))
  assert.ok(lines[1].includes('"0.5",""'))
})

test('sample social data is stable per token, network and candle', () => {
  const candles = [{ t: 1, o: 1, c: 1.1 }, { t: 2, o: 1.1, c: 1 }]
  assert.deepEqual(sampleMentions('P', 'x', candles), sampleMentions('P', 'x', candles))
  assert.notDeepEqual(sampleMentions('P', 'x', candles), sampleMentions('P', 'tiktok', candles))
  assert.deepEqual(samplePosts('P', 'EV', 60), samplePosts('P', 'EV', 60))
})
