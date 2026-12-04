import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'

import type { InsightItem, ScreenerRow } from './lib/api.ts'
import type { TapeBody } from './lib/crypto.ts'
import type { SessionAsset } from './lib/data.ts'
import { buildCardPayload, downloadCard, downloadCryptoCsv, downloadCsv } from './lib/exportDesk.ts'
import { signed, usd } from './lib/format.ts'
import { introPending, introSeen } from './lib/intro.ts'
import { apiMessage, capturedAt, ledgerRow, priorRow, useLiveDesk, type DeskBody } from './lib/live.ts'
import { EMPTY_MOOD, type NewsMood } from './lib/mood.ts'
import { gsap, prefersReducedMotion, useGSAP } from './lib/motion.ts'
import { easyOf, readOf } from './lib/read.ts'
import { dailyLine, priorLine, sinceLine } from './lib/script.ts'
import { currentTheme, setTheme, type Theme } from './lib/theme.ts'
import { readWatch, writeWatch, type CoinChoice, type StockChoice, type Watch } from './lib/watch.ts'
import { Brand } from './ui/Brand.tsx'
import { Intro } from './ui/Intro.tsx'
import { Onboard } from './ui/Onboard.tsx'
import { Decision, Rail } from './ui/Read.tsx'
import { TapeChart } from './ui/Tape.tsx'
import { Tour } from './ui/Tour.tsx'
import { Scoreboard } from './views/Scoreboard.tsx'
import { Screener } from './views/Screener.tsx'

// The Memes view carries lightweight-charts; load it only when opened.
const Memes = lazy(() => import('./views/Memes.tsx').then((m) => ({ default: m.Memes })))

type Mode = 'easy' | 'advanced'
type View = 'screener' | 'desk' | 'oracle' | 'memes'

const DEFAULT_WATCH: Watch = { stocks: [], cryptos: ['bitcoin', 'ethereum', 'solana'] }

function storedMode(): Mode {
  const query = new URLSearchParams(window.location.search).get('mode')
  if (query === 'advanced' || query === 'easy') return query
  return localStorage.getItem('macro-mode') === 'advanced' ? 'advanced' : 'easy'
}

function initialView(): View {
  const query = new URLSearchParams(window.location.search).get('view')
  if (query === 'desk' || query === 'oracle' || query === 'screener' || query === 'memes') return query
  if (new URLSearchParams(window.location.search).get('tour') === '1') return 'desk'
  return 'screener'
}

const SESSION = { open: 'Session', closed: 'After hours', weekend: 'Weekend' } as const

function dash(value: number | null, text: string) {
  return value == null ? '—' : text
}

function mondayText(body: DeskBody, asset: SessionAsset) {
  const row = ledgerRow(body, asset)
  if (!row) return '—'
  if (!row.anchored) return 'reconstructed, no anchor'
  return dash(row.check, signed(row.check ?? 0))
}

function readVisit() {
  const raw = localStorage.getItem('macro-visit')
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { at?: number; gaps?: Record<string, number> }
    return parsed.at && parsed.gaps ? { at: parsed.at, gaps: parsed.gaps } : null
  } catch {
    return null
  }
}

function initialTourDismissed() {
  const tour = new URLSearchParams(window.location.search).get('tour')
  if (tour === '0') return true
  if (tour === '1') return false
  return Boolean(localStorage.getItem('macro-tour'))
}

export default function App() {
  const [view, setView] = useState<View>(initialView)
  const [theme, setThemeState] = useState<Theme>(currentTheme)
  const [watch, setWatch] = useState<Watch>(() => readWatch() ?? DEFAULT_WATCH)
  const [entered, setEntered] = useState(() => !introPending())
  const [editing, setEditing] = useState(false)
  const [catalog, setCatalog] = useState<{ stocks: StockChoice[]; cryptos: CoinChoice[] } | null>(null)
  const [catalogMessage, setCatalogMessage] = useState('')
  const desk = useLiveDesk(!editing ? watch.stocks : null)
  const root = useRef<HTMLDivElement>(null)
  const body = desk.body
  const assets = useMemo(() => body?.assets ?? [], [body])
  const [assetId, setAssetId] = useState('')
  const [copied, setCopied] = useState(false)
  const [mode, setMode] = useState<Mode>(storedMode)
  const [tourDismissed, setTourDismissed] = useState(initialTourDismissed)
  const [tourManual, setTourManual] = useState(false)
  const [coinId, setCoinId] = useState('')
  const [adHocCoin, setAdHocCoin] = useState<CoinChoice | null>(null)
  const [pickedScreenerRow, setPickedScreenerRow] = useState<ScreenerRow | null>(null)
  const [focus, setFocus] = useState<'stock' | 'coin'>('stock')
  const [visit] = useState<{ at: number; gaps: Record<string, number> } | null>(readVisit)
  const [newsState, setNewsState] = useState<{
    coin: string
    headlines: { title: string; url: string; source: string }[]
    mood: NewsMood
  }>({ coin: '', headlines: [], mood: EMPTY_MOOD })
  const [insightsState, setInsightsState] = useState<{ coin: string; items: InsightItem[] }>({ coin: '', items: [] })
  const [communityState, setCommunityState] = useState<{ key: string; mood: NewsMood; detail: string }>({
    key: '',
    mood: EMPTY_MOOD,
    detail: 'Loading the community…',
  })
  const [coinTapeState, setCoinTapeState] = useState<{ coin: string; body: TapeBody | null; error: string }>({
    coin: '',
    body: null,
    error: '',
  })

  const asset = useMemo(() => {
    if (assets.length === 0) return null
    const picked = assets.find((item) => item.id === assetId)
    if (picked) return picked
    const names = body?.book?.names ?? {}
    const distance = (item: SessionAsset) => {
      if (item.gap == null) return -1
      const medianGap = names[item.id]?.medianGap
      return medianGap == null ? Math.abs(item.gap) : Math.abs(item.gap - medianGap)
    }
    const sided = assets.filter((item) => item.tape?.side)
    const pooled = assets.filter((item) => item.pool.address)
    const universe = sided.length > 0 ? sided : pooled.length > 0 ? pooled : assets
    return universe.reduce((best, item) => {
      if (sided.length > 0) return (item.tape?.score ?? 0) > (best.tape?.score ?? 0) ? item : best
      return distance(item) > distance(best) ? item : best
    })
  }, [assets, assetId, body?.book])

  const coins = useMemo(() => {
    const listed = (catalog?.cryptos ?? []).filter((item) => watch.cryptos.includes(item.id))
    if (adHocCoin && !listed.some((item) => item.id === adHocCoin.id)) {
      return [...listed, adHocCoin]
    }
    return listed
  }, [catalog, watch.cryptos, adHocCoin])

  const coin = coins.find((item) => item.id === coinId) ?? (adHocCoin && adHocCoin.id === coinId ? adHocCoin : null)
  const tourOpen = view === 'desk' && (tourManual || (desk.status === 'ready' && Boolean(asset) && !tourDismissed))

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/catalog', { signal: controller.signal })
      .then(async (response) => {
        const payload = (await response.json()) as { stocks?: StockChoice[]; cryptos?: CoinChoice[]; message?: string }
        if (!response.ok || !payload.stocks || !payload.cryptos) {
          setCatalogMessage(apiMessage(payload.message))
          return
        }
        setCatalog({ stocks: payload.stocks, cryptos: payload.cryptos })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
        setCatalogMessage('CoinGecko did not respond.')
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (assets.length === 0) return
    const gaps: Record<string, number> = {}
    for (const item of assets) if (item.gap != null) gaps[item.id] = item.gap
    localStorage.setItem('macro-visit', JSON.stringify({ at: Date.now(), gaps }))
  }, [assets])

  useEffect(() => {
    if (focus !== 'coin' || !coin) return
    const controller = new AbortController()
    const query = new URLSearchParams({ tf: '1d', coin: coin.id, label: coin.ticker })
    fetch(`/api/tape?${query}`, { signal: controller.signal })
      .then(async (response) => {
        const payload = (await response.json()) as TapeBody & { message?: string }
        if (controller.signal.aborted) return
        if (!response.ok) {
          setCoinTapeState({ coin: coin.id, body: null, error: payload.message || 'The tape did not load.' })
          return
        }
        setCoinTapeState({ coin: coin.id, body: payload, error: '' })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
        setCoinTapeState({ coin: coin.id, body: null, error: 'The tape did not load.' })
      })
    return () => controller.abort()
  }, [focus, coin])

  const coinTape = focus === 'coin' && coin && coinTapeState.coin === coin.id ? coinTapeState.body : null

  const newsCoin = focus === 'coin' && coinId ? coinId : (asset?.coinId ?? '')
  useEffect(() => {
    if (!newsCoin) return
    const controller = new AbortController()
    fetch(`/api/news?coin=${encodeURIComponent(newsCoin)}`, { signal: controller.signal })
      .then(async (response) => {
        const payload = (await response.json()) as { headlines?: { title: string; url: string; source: string }[]; mood?: NewsMood }
        if (controller.signal.aborted) return
        if (!response.ok) {
          setNewsState({ coin: newsCoin, headlines: [], mood: EMPTY_MOOD })
          return
        }
        setNewsState({ coin: newsCoin, headlines: payload.headlines ?? [], mood: payload.mood ?? EMPTY_MOOD })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
        setNewsState({ coin: newsCoin, headlines: [], mood: EMPTY_MOOD })
      })
    fetch(`/api/insights?coin=${encodeURIComponent(newsCoin)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          if (!controller.signal.aborted) setInsightsState({ coin: newsCoin, items: [] })
          return
        }
        const payload = (await response.json()) as { insights?: InsightItem[] }
        if (!controller.signal.aborted) {
          setInsightsState({ coin: newsCoin, items: payload.insights ?? [] })
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setInsightsState({ coin: newsCoin, items: [] })
      })
    return () => controller.abort()
  }, [newsCoin])

  const headlines = newsCoin && newsState.coin === newsCoin ? newsState.headlines : []
  const mood = newsCoin && newsState.coin === newsCoin ? newsState.mood : EMPTY_MOOD
  const insights = newsCoin && insightsState.coin === newsCoin ? insightsState.items : []

  const communitySymbol = focus === 'coin' && coin ? coin.ticker : (asset?.ticker ?? '')
  const communityKind = focus === 'coin' && coin ? 'crypto' : 'stock'
  const communityKey = communitySymbol ? `${communityKind}:${communitySymbol}` : ''
  useEffect(() => {
    if (!communitySymbol) return
    const controller = new AbortController()
    const query = new URLSearchParams({ symbol: communitySymbol, kind: communityKind })
    fetch(`/api/community?${query}`, { signal: controller.signal })
      .then(async (response) => {
        const payload = (await response.json()) as { mood?: NewsMood; detail?: string; message?: string }
        if (controller.signal.aborted) return
        if (!response.ok || !payload.mood) {
          setCommunityState({
            key: communityKey,
            mood: EMPTY_MOOD,
            detail: payload.message || 'The community stream did not respond.',
          })
          return
        }
        setCommunityState({
          key: communityKey,
          mood: payload.mood,
          detail: payload.detail || 'Stocktwits.',
        })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
        setCommunityState({
          key: communityKey,
          mood: EMPTY_MOOD,
          detail: 'The community stream did not respond.',
        })
      })
    return () => controller.abort()
  }, [communityKey, communitySymbol, communityKind])

  const community = !communitySymbol
    ? { mood: EMPTY_MOOD, detail: 'No symbol for this name. The needle stays in the middle.' }
    : communityState.key === communityKey
      ? { mood: communityState.mood, detail: communityState.detail }
      : { mood: EMPTY_MOOD, detail: 'Loading the community…' }

  const activeScreenerRow =
    pickedScreenerRow &&
    ((focus === 'coin' && coin && pickedScreenerRow.id === coin.id && pickedScreenerRow.universe !== 'rwa') ||
      (focus === 'stock' && asset && pickedScreenerRow.id === asset.id && pickedScreenerRow.universe === 'rwa'))
      ? pickedScreenerRow
      : null

  const prior = asset && body ? priorLine(priorRow(body, asset)) : null
  const nameBook = asset && body?.book ? (body.book.names[asset.id] ?? null) : null
  const daily = asset ? dailyLine(asset, nameBook) : null
  const since = asset ? sinceLine(asset, visit) : null
  const read = readOf(asset, coin, focus, {
    coinTape,
    mood,
    insightsCount: insights.length,
    screenerRow: activeScreenerRow,
  })
  const plain = easyOf(asset, coin, focus, mood, community.mood, {
    coinTape,
    insightsCount: insights.length,
    screenerRow: activeScreenerRow,
  })
  const note = focus === 'stock' ? (since || daily || prior) : null
  const script = [
    mode === 'easy' ? plain.say : read.say,
    `Conviction: ${read.convictionScore}/100 (${read.convictionLabel})`,
    mode === 'easy' ? null : note,
    'Data by CoinGecko API',
  ]
    .filter(Boolean)
    .join('\n')

  const session = body ? SESSION[body.session] : 'Session book'
  const explorer =
    body?.memo?.signature != null
      ? `https://explorer.solana.com/tx/${body.memo.signature}${body.memo.cluster === 'devnet' ? '?cluster=devnet' : ''}`
      : null

  const activeTape = focus === 'coin' ? (coinTape?.reading ?? null) : (asset?.tape ?? null)

  async function copy() {
    if (!script) return
    await navigator.clipboard.writeText(script)
    setCopied(true)
  }

  function exportPng() {
    const payload = buildCardPayload({
      focus,
      asset,
      coin,
      coinTape,
      convictionScore: read.convictionScore,
    })
    if (payload) void downloadCard(payload)
  }

  function choose(next: Mode) {
    setMode(next)
    localStorage.setItem('macro-mode', next)
  }

  function closeTour() {
    localStorage.setItem('macro-tour', '1')
    setTourDismissed(true)
    setTourManual(false)
  }

  function saveWatch(next: Watch, guide: boolean) {
    writeWatch(next)
    setWatch(next)
    setEditing(false)
    setAssetId('')
    setCoinId('')
    setView('desk')
    if (guide) {
      setTourDismissed(false)
      setTourManual(true)
    }
  }

  function openScreenerRow(row: ScreenerRow) {
    setPickedScreenerRow(row)
    setCopied(false)
    if (row.universe === 'rwa') {
      if (watch.stocks.length > 0 && !watch.stocks.includes(row.id)) {
        const nextWatch = { ...watch, stocks: [...watch.stocks, row.id].slice(0, 16) }
        setWatch(nextWatch)
      }
      setAssetId(row.id)
      setFocus('stock')
    } else {
      const choice: CoinChoice = {
        id: row.id,
        ticker: row.ticker,
        name: row.name,
        image: row.image,
        price: row.price,
        change: row.change24h,
        category: row.universe === 'solana' ? 'solana' : 'major',
        marketCap: row.marketCap,
        volume24h: row.volume24h,
        change24h: row.change24h,
      }
      setAdHocCoin(choice)
      setCoinId(row.id)
      setFocus('coin')
    }
    setView('desk')
  }

  function openCoinChoice(picked: CoinChoice) {
    setPickedScreenerRow(null)
    setCopied(false)
    setAdHocCoin(picked)
    setCoinId(picked.id)
    setFocus('coin')
    setView('desk')
  }

  useGSAP(
    () => {
      if (view !== 'desk' || !body || (!asset && !coin) || prefersReducedMotion()) return
      gsap.from('.stage .block', { y: 14, opacity: 0, duration: 0.35, stagger: 0.04, ease: 'power3.out', clearProps: 'transform,opacity' })
    },
    { scope: root, dependencies: [view, body?.fetchedAt, body?.frozenAt, mode, focus] },
  )

  const intro = entered ? null : (
    <Intro
      onDone={() => {
        introSeen()
        setEntered(true)
      }}
    />
  )

  if (editing) {
    return (
      <>
        <Onboard
          stocks={catalog?.stocks ?? []}
          cryptos={catalog?.cryptos ?? []}
          initial={watch}
          message={catalog ? '' : catalogMessage || 'Loading the names…'}
          canClose
          onClose={() => setEditing(false)}
          onDone={saveWatch}
        />
        {intro}
      </>
    )
  }

  const tape =
    focus === 'coin' && coin
      ? { pool: null, coin: coin.id, label: coin.ticker }
      : { pool: asset?.pool.address ?? null, coin: null, label: asset ? `${asset.ticker} pool` : 'pool' }

  const activeBookClass = view === 'desk' ? `book mode-${mode}` : 'book mode-advanced'

  return (
    <>
      <div className={activeBookClass} ref={root}>
        <div className="frame">
          <header className="book-top">
            <div className="book-mark">
              <Brand />
              <span className={`book-session ${body?.session ?? ''}`}>
                <i />
                {session}
              </span>
              <p className="product-line">24/7 Solana RWAs &amp; global crypto intelligence. Deterministic scoring, zero fabricated prints.</p>
            </div>
            <div className="book-tools">
              <nav className="top-nav" aria-label="Primary views">
                {(
                  [
                    ['screener', 'Screener'],
                    ['desk', 'Desk'],
                    ['oracle', 'Oracle & Treasuries'],
                    ['memes', 'Memes'],
                  ] as [View, string][]
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={view === key ? 'on' : ''}
                    aria-current={view === key ? 'page' : undefined}
                    onClick={() => setView(key)}
                  >
                    {label}
                  </button>
                ))}
              </nav>
              {view === 'desk' ? (
                <div className="mode-switch" role="group" aria-label="Mode" data-tour="mode">
                  <button type="button" aria-pressed={mode === 'easy'} className={mode === 'easy' ? 'on' : ''} onClick={() => choose('easy')}>
                    Easy
                  </button>
                  <button type="button" aria-pressed={mode === 'advanced'} className={mode === 'advanced' ? 'on' : ''} onClick={() => choose('advanced')}>
                    Advanced
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                className="btn theme-toggle"
                aria-pressed={theme === 'dark'}
                aria-label="Night mode"
                title={theme === 'dark' ? 'Switch to day mode' : 'Switch to night mode'}
                onClick={() => {
                  const next = theme === 'dark' ? 'light' : 'dark'
                  setTheme(next)
                  setThemeState(next)
                }}
              >
                <span aria-hidden="true">{theme === 'dark' ? '☀' : '☾'}</span>
              </button>
              <button type="button" className="btn" onClick={() => setEditing(true)} disabled={!catalog}>
                Following
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setView('desk')
                  setTourManual(true)
                }}
                disabled={!asset && !coin}
              >
                Guide
              </button>
            </div>
          </header>

          {view === 'screener' ? (
            <Screener onOpenRow={openScreenerRow} onOpenCoinChoice={openCoinChoice} />
          ) : view === 'memes' ? (
            <Suspense fallback={<p className="book-wait">Loading memes…</p>}>
              <Memes />
            </Suspense>
          ) : view === 'oracle' ? (
            <div className="oracle-wrap">
              <Scoreboard />
            </div>
          ) : desk.status !== 'ready' || !body ? (
            <p className="book-wait">{desk.message || 'Loading the book…'}</p>
          ) : !asset && !coin ? (
            <div className="book-wait">
              <p>None of the followed names have a Solana mint yet.</p>
              <div className="book-actions">
                <button type="button" className="btn" onClick={() => setEditing(true)} disabled={!catalog}>
                  Following
                </button>
                <button type="button" className="btn ink" onClick={() => saveWatch(DEFAULT_WATCH, false)}>
                  Use the leading names
                </button>
              </div>
            </div>
          ) : (
            <div className="read">
              <Rail
                assets={assets}
                selectedId={asset?.id ?? ''}
                coins={coins}
                coinId={coin?.id ?? ''}
                focus={focus}
                onPick={(id) => {
                  setAssetId(id)
                  setFocus('stock')
                  setCopied(false)
                }}
                onPickCoin={(id) => {
                  setCoinId(id)
                  setFocus('coin')
                  setCopied(false)
                }}
              />
              <div className="stage">
                <section className="block">
                  {mode === 'advanced' ? <p className="block-kicker">Call</p> : null}
                  <Decision
                    asset={asset}
                    coin={coin}
                    focus={focus}
                    coinTape={coinTape}
                    mood={mood}
                    insightsCount={insights.length}
                    screenerRow={activeScreenerRow}
                    community={community}
                    mode={mode}
                  />
                </section>
                {mode === 'advanced' ? (
                  <section className="block">
                    <p className="block-kicker">Tape</p>
                    <TapeChart
                      pool={tape.pool}
                      coin={tape.coin}
                      label={tape.label}
                      prefetchedDaily={focus === 'coin' && coin ? coinTapeState : null}
                    />
                  </section>
                ) : null}
                {mode === 'advanced' && activeTape ? (
                  <section className="block">
                    <p className="block-kicker">Score</p>
                    <ul className="score">
                      {(
                        [
                          ['Manipulation', activeTape.factors.manipulation, 25],
                          ['Structure', activeTape.factors.structure, 25],
                          ['Zone', activeTape.factors.zone, 20],
                          ['POI', activeTape.factors.poi, 15],
                          ['Volume', activeTape.factors.volume, 15],
                        ] as const
                      ).map(([name, value, cap]) => (
                        <li key={name}>
                          <span>{name}</span>
                          <b>
                            {value}
                            <small>/{cap}</small>
                          </b>
                          <i>
                            <span style={{ width: `${(value / cap) * 100}%` }} />
                          </i>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                {mode === 'advanced' ? (
                  <section className="block">
                    <p className="block-kicker">Headlines &amp; Insights</p>
                    <div className="news" aria-label="News">
                      {headlines.length === 0 && insights.length === 0 ? (
                        <p className="fine">None.</p>
                      ) : (
                        <>
                          {headlines.slice(0, 3).map((item) => (
                            <a key={item.url} href={item.url} target="_blank" rel="noreferrer">
                              <b>{item.title}</b>
                              <small>{item.source}</small>
                            </a>
                          ))}
                          {insights.slice(0, 3).map((item, idx) => (
                            <div key={`${item.postedAt}-${idx}`} className="insight-item">
                              <b>{item.title}</b>
                              <small>CoinGecko Insight · {item.postedAt.slice(0, 10)}</small>
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  </section>
                ) : null}
                <div className="book-actions" data-tour="actions">
                  <button type="button" className="btn" onClick={() => void copy()}>
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                  <button type="button" className="btn" onClick={exportPng}>
                    PNG
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      if (focus === 'coin' && coin) {
                        downloadCryptoCsv(coin, coinTape, read.convictionScore, new Date().toISOString())
                      } else if (body) {
                        downloadCsv(assets, capturedAt(body))
                      }
                    }}
                  >
                    CSV
                  </button>
                </div>
                {mode === 'advanced' ? (
                  <section className="block">
                    {focus === 'stock' && assets.length > 0 ? (
                      <details className="fold">
                        <summary>The weekend book</summary>
                        <section className="ledger">
                          <div className="scroll">
                            <table>
                              <thead>
                                <tr>
                                  <th>Ticker</th>
                                  <th className="n">Close</th>
                                  <th className="n">Solana</th>
                                  <th className="n">Gap</th>
                                  <th className="n">Issuers</th>
                                  <th className="n">Reserve</th>
                                  <th className="n">Trades</th>
                                  <th className="n">Monday</th>
                                </tr>
                              </thead>
                              <tbody>
                                {assets.map((item) => (
                                  <tr
                                    key={item.id}
                                    className={item.id === asset?.id ? 'pick selected' : 'pick'}
                                    onClick={() => {
                                      setAssetId(item.id)
                                      setFocus('stock')
                                    }}
                                  >
                                    <td>
                                      <b>{item.ticker}</b>
                                    </td>
                                    <td className="n">
                                      <a href={item.api.chart} target="_blank" rel="noreferrer">
                                        {dash(item.sessionClose, usd(item.sessionClose ?? 0))}
                                      </a>
                                    </td>
                                    <td className="n">
                                      <a href={item.api.chart} target="_blank" rel="noreferrer">
                                        {dash(item.priceNow, usd(item.priceNow ?? 0))}
                                      </a>
                                    </td>
                                    <td className={item.gap == null ? 'n' : item.gap >= 0 ? 'n up' : 'n down'}>
                                      {dash(item.gap, signed(item.gap ?? 0))}
                                    </td>
                                    <td className="n">{dash(item.paritySpan, signed(item.paritySpan ?? 0))}</td>
                                    <td className="n">
                                      {item.api.pools ? (
                                        <a href={item.api.pools} target="_blank" rel="noreferrer">
                                          {item.pool.reserveUsd == null || !(item.pool.reserveUsd > 0) ? '—' : usd(item.pool.reserveUsd)}
                                        </a>
                                      ) : (
                                        '—'
                                      )}
                                    </td>
                                    <td className="n">
                                      {item.api.trades ? (
                                        <a href={item.api.trades} target="_blank" rel="noreferrer">
                                          {item.trades.partial ? 'no cross' : `${item.trades.offHours} / ${item.trades.session}`}
                                        </a>
                                      ) : (
                                        '—'
                                      )}
                                    </td>
                                    <td className="n">{mondayText(body, item)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </section>
                      </details>
                    ) : null}
                    <details className="fold">
                      <summary>Where the numbers come from</summary>
                      <p>The gap is the Solana print against the saved New York close. An empty close stays empty.</p>
                      <p>Crypto coins without a qualifying Solana DEX pool fall back to CoinGecko global spot OHLC (labeled as proxy).</p>
                      <p>The shadow is a ±1σ historical volatility cone past the last closed candle, not a forecast.</p>
                      {focus === 'coin' && coin ? (
                        <p className="audit-links">
                          Audit links (no key):{' '}
                          <a href={`/api/tape?coin=${encodeURIComponent(coin.id)}&tf=1d`} target="_blank" rel="noreferrer">
                            Tape JSON
                          </a>
                          {' · '}
                          <a href={`/api/news?coin=${encodeURIComponent(coin.id)}`} target="_blank" rel="noreferrer">
                            News JSON
                          </a>
                          {' · '}
                          <a href={`/api/insights?coin=${encodeURIComponent(coin.id)}`} target="_blank" rel="noreferrer">
                            Insights JSON
                          </a>
                        </p>
                      ) : asset?.tape?.ohlcv ? (
                        <p className="audit-links">
                          Audit links (no key):{' '}
                          <a href={asset.tape.ohlcv} target="_blank" rel="noreferrer">
                            Pool OHLCV
                          </a>
                          {' · '}
                          <a href={asset.api.chart} target="_blank" rel="noreferrer">
                            RWA Chart
                          </a>
                          {asset.api.pools ? (
                            <>
                              {' · '}
                              <a href={asset.api.pools} target="_blank" rel="noreferrer">
                                Pools
                              </a>
                            </>
                          ) : null}
                        </p>
                      ) : null}
                      <p className="attrib">
                        Data by Coingecko API
                        <span>
                          {explorer ? (
                            <a href={explorer} target="_blank" rel="noreferrer">
                              Memo on Solana
                            </a>
                          ) : (
                            'Each figure links its request, without the key.'
                          )}
                        </span>
                      </p>
                    </details>
                  </section>
                ) : (
                  <p className="attrib">
                    Data by Coingecko API
                    <span>
                      {explorer ? (
                        <a href={explorer} target="_blank" rel="noreferrer">
                          Memo on Solana
                        </a>
                      ) : (
                        'Each figure links its request, without the key.'
                      )}
                    </span>
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
        <Tour open={tourOpen} stamp={`${view}:${mode}:${asset?.id ?? ''}:${coin?.id ?? ''}:${focus}`} onClose={closeTour} />
      </div>
      {intro}
    </>
  )
}
