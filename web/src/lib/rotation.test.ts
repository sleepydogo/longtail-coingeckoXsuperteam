import assert from 'node:assert/strict'
import { test } from 'node:test'

import { netChanges, shareStream } from './rotation.ts'

const cell = (reserve: number) => ({ reserve, change: null })
const body = {
  columns: [0, 10, 20, 30],
  total: [1000, null, 1000, 1200],
  rows: [
    { pool: 'A', symbol: 'A', name: 'a', cells: [cell(600), null, cell(400), cell(300)] },
    { pool: 'B', symbol: 'B', name: 'b', cells: [null, null, cell(200), cell(600)] },
  ],
}

test('the stream drops empty columns, adds Other and shares add up to one', () => {
  const s = shareStream(body, 2)
  assert.deepEqual(s.times, [0, 20, 30])
  assert.deepEqual(s.bands.map((b) => b.symbol), ['A', 'B', 'Other'])
  assert.deepEqual(s.bands[1].usd, [0, 200, 600])
  assert.deepEqual(s.bands[2].usd, [400, 400, 300])
  for (let k = 0; k < s.times.length; k++) assert.equal(Math.round(1e9 * s.bands.reduce((sum, b) => sum + b.share[k], 0)), 1e9)
})

test('net change is last minus first sample, inflows first, single samples skipped', () => {
  const rows = [...body.rows, { pool: 'C', symbol: 'C', name: 'c', cells: [null, null, null, cell(50)] }]
  const n = netChanges({ columns: body.columns, rows })
  assert.deepEqual(n.map((x) => [x.symbol, x.delta, x.firstMs, x.lastMs]), [['B', 400, 20, 30], ['A', -300, 0, 30]])
})
