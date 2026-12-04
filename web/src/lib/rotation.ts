// Liquidity rotation from the sampler's history: share of total liquidity per column, and net change per token.
import type { RotationBody } from './memes.ts'

export const TOP_BANDS = 7

export type Band = { key: string; symbol: string; name: string; slot: number | null; usd: number[]; share: number[] }
export type Stream = { times: number[]; totals: number[]; bands: Band[] }

/** Columns without any sample are dropped; a top token with no sample in a kept column was not tracked yet and counts as 0. */
export function shareStream(body: Pick<RotationBody, 'columns' | 'rows' | 'total'>, top = TOP_BANDS): Stream {
  const kept = body.columns.flatMap((_, i) => (body.total[i] != null && body.total[i]! > 0 ? [i] : []))
  const totals = kept.map((i) => body.total[i]!)
  const bands: Band[] = body.rows.slice(0, top).map((r, slot) => {
    const usd = kept.map((i) => r.cells[i]?.reserve ?? 0)
    return { key: r.pool, symbol: r.symbol, name: r.name, slot, usd, share: usd.map((v, k) => v / totals[k]) }
  })
  const otherUsd = totals.map((total, k) => Math.max(0, total - bands.reduce((sum, b) => sum + b.usd[k], 0)))
  if (otherUsd.some((v) => v > 0)) {
    bands.push({ key: 'other', symbol: 'Other', name: 'Every other tracked token', slot: null, usd: otherUsd, share: otherUsd.map((v, k) => v / totals[k]) })
  }
  return { times: kept.map((i) => body.columns[i]), totals, bands }
}

export type NetChange = { key: string; symbol: string; name: string; first: number; last: number; firstMs: number; lastMs: number; delta: number }

/** Last minus first sampled liquidity inside the window, tokens with at least two samples, biggest inflow first. */
export function netChanges(body: Pick<RotationBody, 'columns' | 'rows'>): NetChange[] {
  return body.rows
    .flatMap((r) => {
      const seen = r.cells.flatMap((c, i) => (c ? [{ reserve: c.reserve, at: body.columns[i] }] : []))
      if (seen.length < 2) return []
      const a = seen[0]
      const b = seen[seen.length - 1]
      return [{ key: r.pool, symbol: r.symbol, name: r.name, first: a.reserve, last: b.reserve, firstMs: a.at, lastMs: b.at, delta: b.reserve - a.reserve }]
    })
    .sort((x, y) => y.delta - x.delta)
}
