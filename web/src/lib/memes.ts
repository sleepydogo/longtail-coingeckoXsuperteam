// Memecoins on Solana: the shapes of /api/memes/*, the tokens on the chart, and pure helpers.

import type { Candle } from './crypto.ts'

export type MemeRow = {
  pool: string
  name: string
  symbol: string
  token: string
  dex: string
  createdAt: string
  createdMs: number
  priceUsd: number | null
  reserveUsd: number | null
  mcUsd: number | null
  fdvUsd: number | null
  volumeM5: number | null
  volumeH1: number | null
  volumeH24: number | null
  buysM5: number | null
  sellsM5: number | null
  buysH1: number | null
  sellsH1: number | null
  changeH1: number | null
  changeH24: number | null
}

export type NewBody = { hours: number; capturedAt: string; minReserveUsd: number; rows: MemeRow[] }

export type OhlcvBody = {
  pool: string
  symbol: string
  name: string
  candles: Candle[]
  supply: number | null
  supplyBasis: 'mc' | 'fdv' | null
}

export type RotationCell = { reserve: number; change: number | null }
export type RotationBody = {
  hours: number
  columns: number[]
  bucketMs: number
  rows: { pool: string; symbol: string; name: string; cells: (RotationCell | null)[] }[]
  /** Liquidity of every tracked token per column; null when the column has no sample. */
  total: (number | null)[]
  samples: number
  sinceMs: number | null
  latestMs: number | null
}

export type Tf = '5m' | '15m' | '1h' | '4h' | '1d'
export const TFS: Tf[] = ['5m', '15m', '1h', '4h', '1d']
export const HOURS = [1, 4, 12, 24] as const
export type Hours = (typeof HOURS)[number]

export type ChartToken = { pool: string; ticker: string; name: string; image: string | null }

// Main Solana pools, as /api/tape resolves them; logos from coin-images.coingecko.com (allowed by the CSP).
export const KNOWN_TOKENS: ChartToken[] = [
  { pool: '5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9', ticker: 'BONK', name: 'Bonk', image: 'https://coin-images.coingecko.com/coins/images/28600/large/bonk.jpg' },
  { pool: 'EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx', ticker: 'WIF', name: 'dogwifhat', image: 'https://coin-images.coingecko.com/coins/images/33566/large/dogwifhat.jpg' },
  { pool: 'FRhB8L7Y9Qq41qZXYLtC2nw8An1RJfLLxRF2x9RwLLMo', ticker: 'POPCAT', name: 'Popcat', image: 'https://coin-images.coingecko.com/coins/images/33760/large/image.jpg' },
  { pool: 'Bzc9NZfMqkXR6fz1DBph7BDf9BroyEf6pnzESP7v5iiw', ticker: 'FARTCOIN', name: 'Fartcoin', image: 'https://coin-images.coingecko.com/coins/images/50891/large/fart.jpg' },
  { pool: 'FAqh648xeeaTqL7du49sztp9nfj5PjRQrfvaMccyd9cz', ticker: 'PENGU', name: 'Pudgy Penguins', image: 'https://coin-images.coingecko.com/coins/images/52622/large/PUDGY_PENGUINS_PENGU_PFP.png' },
  { pool: '3C5YE97HADPDxZehYq9Cis8AXr9aNyrUsczKzE1nDbW9', ticker: 'TRUMP', name: 'Official Trump', image: 'https://coin-images.coingecko.com/coins/images/53746/large/trump.png' },
]

export function mcCandles(candles: Candle[], supply: number): Candle[] {
  return candles.map((c) => ({ ...c, o: c.o * supply, h: c.h * supply, l: c.l * supply, c: c.c * supply }))
}

// Memecoin prices run from 1e-9 to dollars: keep 3 significant digits.
export function tinyUsd(n: number) {
  if (!Number.isFinite(n)) return '—'
  if (Math.abs(n) >= 1) return `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
  return `$${n.toPrecision(3)}`
}

export function age(createdMs: number, now: number) {
  const m = Math.max(0, Math.round((now - createdMs) / 60_000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}

// Token names are chosen by whoever launches the token: neutralize anything a spreadsheet would run as a formula.
export function csvText(value: string) {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return `"${safe.replaceAll('"', '""')}"`
}

function csvNum(value: number | null) {
  return value == null || !Number.isFinite(value) ? '""' : `"${value}"`
}

export function launchesCsv(rows: MemeRow[], capturedAt: string) {
  const head = [
    'captured_at', 'symbol', 'name', 'token', 'pool', 'dex', 'created_at', 'price_usd', 'market_cap_usd', 'fdv_usd',
    'liquidity_usd', 'volume_1h_usd', 'volume_24h_usd', 'buys_1h', 'sells_1h', 'change_1h_pct', 'change_24h_pct',
  ]
  const lines = rows.map((r) =>
    [
      csvText(capturedAt), csvText(r.symbol), csvText(r.name), csvText(r.token), csvText(r.pool), csvText(r.dex), csvText(r.createdAt),
      csvNum(r.priceUsd), csvNum(r.mcUsd), csvNum(r.fdvUsd), csvNum(r.reserveUsd), csvNum(r.volumeH1), csvNum(r.volumeH24),
      csvNum(r.buysH1), csvNum(r.sellsH1), csvNum(r.changeH1), csvNum(r.changeH24),
    ].join(','),
  )
  return [head.join(','), ...lines].join('\n')
}

export function downloadText(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}
