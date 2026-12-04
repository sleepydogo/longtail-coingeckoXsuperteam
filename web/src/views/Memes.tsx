import { useCallback, useMemo, useState } from 'react'

import { useApi } from '../lib/api.ts'
import { compactUsd, signed } from '../lib/format.ts'
import {
  HOURS,
  KNOWN_TOKENS,
  TFS,
  age,
  downloadText,
  launchesCsv,
  mcCandles,
  tinyUsd,
  type ChartToken,
  type Hours,
  type MemeRow,
  type NewBody,
  type OhlcvBody,
  type RotationBody,
  type Tf,
} from '../lib/memes.ts'
import { NETWORKS, NETWORK_LABEL, sampleMentions, samplePosts, type Network } from '../lib/memes.sample.ts'
import { netChanges, shareStream, type NetChange } from '../lib/rotation.ts'
import { MemeChart } from '../ui/MemeChart.tsx'
import { ShareStream } from '../ui/ShareStream.tsx'

type Tab = 'chart' | 'launches' | 'rotation'
type Mode = 'price' | 'mc'

function Segmented<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(([key, text]) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
          {text}
        </button>
      ))}
    </div>
  )
}

const HOUR_OPTIONS = HOURS.map((h) => [h, `${h}h`] as [Hours, string])

export function Memes() {
  const [tab, setTab] = useState<Tab>('chart')
  const [token, setToken] = useState<ChartToken>(KNOWN_TOKENS[0])
  const [extra, setExtra] = useState<ChartToken | null>(null)

  function open(row: MemeRow) {
    const picked = { pool: row.pool, ticker: row.symbol, name: row.name, image: null }
    setExtra(picked)
    setToken(picked)
    setTab('chart')
  }

  return (
    <div className="memes-view">
      <header className="memes-head">
        <h1>Memes</h1>
        <Segmented<Tab>
          label="Memes screen"
          value={tab}
          options={[
            ['chart', 'Chart'],
            ['launches', 'Launches'],
            ['rotation', 'Rotation'],
          ]}
          onChange={setTab}
        />
      </header>
      {tab === 'chart' ? (
        <ChartTab token={token} tokens={extra ? [extra, ...KNOWN_TOKENS] : KNOWN_TOKENS} onToken={setToken} />
      ) : tab === 'launches' ? (
        <LaunchesTab onOpen={open} />
      ) : (
        <RotationTab />
      )}
    </div>
  )
}

function ChartTab({ token, tokens, onToken }: { token: ChartToken; tokens: ChartToken[]; onToken: (t: ChartToken) => void }) {
  const [tf, setTf] = useState<Tf>('1h')
  const [mode, setMode] = useState<Mode>('price')
  return (
    <>
      <div className="memes-bar">
        <div className="meme-chips" role="group" aria-label="Memecoins">
          {tokens.map((t) => (
            <button key={t.pool} type="button" className="meme-chip" aria-pressed={t.pool === token.pool} onClick={() => onToken(t)}>
              {t.image ? <img src={t.image} alt="" width={20} height={20} /> : <span className="meme-chip-dot" aria-hidden="true" />}
              <b>{t.ticker}</b>
            </button>
          ))}
        </div>
        <Segmented<Mode>
          label="Price or market cap"
          value={mode}
          options={[
            ['price', 'Price'],
            ['mc', 'MC'],
          ]}
          onChange={setMode}
        />
        <Segmented<Tf> label="Timeframe" value={tf} options={TFS.map((t) => [t, t])} onChange={setTf} />
      </div>
      <ChartBody key={`${token.pool}-${tf}`} token={token} tf={tf} mode={mode} />
    </>
  )
}

function ChartBody({ token, tf, mode }: { token: ChartToken; tf: Tf; mode: Mode }) {
  const state = useApi<OhlcvBody>(`/memes/ohlcv?pool=${token.pool}&tf=${tf}`)
  const [picked, setPicked] = useState<number | null>(null)
  const body = state.status === 'ready' ? state.data : null
  const mcReady = Boolean(body?.supply)
  const showMc = mode === 'mc' && mcReady

  const candles = useMemo(() => {
    if (!body) return []
    return showMc && body.supply ? mcCandles(body.candles, body.supply) : body.candles
  }, [body, showMc])
  // Mentions follow the price move, not the MC scale, so they come from the price candles.
  const social = useMemo(
    () => Object.fromEntries(NETWORKS.map((n) => [n, sampleMentions(token.pool, n, body?.candles ?? [])])) as Record<Network, number[]>,
    [body, token.pool],
  )
  const format = useCallback((v: number) => (showMc ? compactUsd(v) : tinyUsd(v)), [showMc])
  const onPick = useCallback((i: number) => setPicked(i), [])

  if (state.status === 'loading') return <p className="empty">Loading {token.ticker}…</p>
  if (state.status === 'error') return <p className="error">{state.message}</p>
  if (candles.length === 0) return <p className="empty">No candles for {token.ticker} yet.</p>

  const last = candles[candles.length - 1]
  const first = candles[0]
  const pickedCandle = picked == null ? null : candles[picked]

  return (
    <div className={`meme-stage ${pickedCandle ? 'with-posts' : ''}`}>
      <section className="panel meme-chart-panel">
        <header className="meme-chart-head">
          <h2>
            {token.ticker} <span className="muted">{token.name}</span>
          </h2>
          <p className="meme-figure num">
            <strong>{format(last.c)}</strong>
            <span className={last.c >= first.o ? 'up' : 'down'}>{signed((100 * (last.c - first.o)) / first.o, 1)}</span>
            <span className="muted small">
              {mode === 'mc' ? (mcReady ? (body?.supplyBasis === 'fdv' ? 'MC (FDV)' : 'MC') : 'No MC data · price') : 'Price'} · {tf} · CoinGecko
            </span>
          </p>
        </header>
        <MemeChart candles={candles} social={social} format={format} onPick={onPick} />
        <p className="hint">Click a candle to see its posts. X, TikTok and Instagram are sample data until the scrapers are connected.</p>
      </section>
      {pickedCandle && picked != null ? (
        <Posts token={token} time={pickedCandle.t} tf={tf} counts={NETWORKS.map((n) => social[n][picked])} onClose={() => setPicked(null)} />
      ) : null}
    </div>
  )
}

function Posts({ token, time, tf, counts, onClose }: { token: ChartToken; time: number; tf: Tf; counts: number[]; onClose: () => void }) {
  const posts = samplePosts(token.pool, token.ticker, time)
  const when = new Date(time * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  return (
    <aside className="panel meme-posts" aria-label={`Posts for the ${when} candle`}>
      <header>
        <h2>
          {when} <span className="muted small">· {tf} candle</span>
        </h2>
        <button type="button" className="btn" onClick={onClose} aria-label="Close posts">
          ✕
        </button>
      </header>
      <span className="meme-sample">Sample posts</span>
      {NETWORKS.map((n, i) => (
        <section key={n} className="meme-posts-net">
          <h3>
            <i className={`net-dot ${n}`} aria-hidden="true" /> {NETWORK_LABEL[n]} <span className="muted small num">{counts[i]} mentions</span>
          </h3>
          <ul>
            {posts
              .filter((p) => p.network === n)
              .map((p) => (
                <li key={p.id}>
                  <span className="muted small">
                    {p.handle} · ♥ {p.likes}
                  </span>
                  <p>{p.text}</p>
                </li>
              ))}
          </ul>
        </section>
      ))}
    </aside>
  )
}

function LaunchesTab({ onOpen }: { onOpen: (row: MemeRow) => void }) {
  const [hours, setHours] = useState<Hours>(1)
  return (
    <>
      <div className="memes-bar">
        <Segmented<Hours> label="Created in the last" value={hours} options={HOUR_OPTIONS} onChange={setHours} />
      </div>
      <Launches key={hours} hours={hours} onOpen={onOpen} />
    </>
  )
}

function Launches({ hours, onOpen }: { hours: Hours; onOpen: (row: MemeRow) => void }) {
  const state = useApi<NewBody>(`/memes/new?hours=${hours}`)
  if (state.status === 'loading') return <p className="empty">Loading launches…</p>
  if (state.status === 'error') return <p className="error">{state.message}</p>
  const { rows, capturedAt, minReserveUsd } = state.data
  const now = Date.parse(capturedAt)
  return (
    <section className="panel flush">
      <div className="meme-table-head">
        <h2>
          {rows.length} memecoins created in the last {hours}h <span className="muted small">· ≥ {compactUsd(minReserveUsd)} liquidity · by 24h volume</span>
        </h2>
        <button
          type="button"
          className="btn"
          disabled={rows.length === 0}
          onClick={() => downloadText(`memecoins-${hours}h.csv`, launchesCsv(rows, capturedAt), 'text/csv;charset=utf-8')}
        >
          Download CSV
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="empty">No launch in this window passed the filters.</p>
      ) : (
        <div className="scroll">
          <table className="meme-table">
            <thead>
              <tr>
                <th>Token</th>
                <th className="n">Age</th>
                <th className="n">MC</th>
                <th className="n">Liquidity</th>
                <th className="n">Vol 1h</th>
                <th className="n">Buys / sells 1h</th>
                <th className="n">1h</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.pool}
                  className="pick"
                  tabIndex={0}
                  onClick={() => onOpen(r)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onOpen(r)
                    }
                  }}
                >
                  <td title={r.token}>
                    <b>{r.symbol}</b> <span className="muted small">{r.name}</span> <span className="muted small mint">…{r.token.slice(-4)}</span>
                  </td>
                  <td className="n num">{age(r.createdMs, now)}</td>
                  <td className="n num">{r.mcUsd != null ? compactUsd(r.mcUsd) : r.fdvUsd != null ? `${compactUsd(r.fdvUsd)}*` : '—'}</td>
                  <td className="n num">{compactUsd(r.reserveUsd)}</td>
                  <td className="n num">{compactUsd(r.volumeH1)}</td>
                  <td className="n num">
                    {r.buysH1 ?? '—'} / {r.sellsH1 ?? '—'}
                  </td>
                  <td className={`n num ${r.changeH1 == null ? '' : r.changeH1 >= 0 ? 'up' : 'down'}`}>{r.changeH1 == null ? '—' : signed(r.changeH1, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="attrib">
        Data by Coingecko API
        <span>* FDV when CoinGecko has no market cap · click a row to open its chart</span>
      </p>
    </section>
  )
}

function RotationTab() {
  const [hours, setHours] = useState<Hours>(4)
  return (
    <>
      <div className="memes-bar">
        <Segmented<Hours> label="Window" value={hours} options={HOUR_OPTIONS} onChange={setHours} />
      </div>
      <Rotation key={hours} hours={hours} />
    </>
  )
}

function hhmm(ms: number) {
  return new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
}

function Rotation({ hours }: { hours: Hours }) {
  const state = useApi<RotationBody>(`/memes/rotation?hours=${hours}`)
  if (state.status === 'loading') return <p className="empty">Loading liquidity history…</p>
  if (state.status === 'error') return <p className="error">{state.message}</p>
  const body = state.data
  const stream = shareStream(body)
  const changes = netChanges(body)
  const since = body.sinceMs
    ? ` since ${new Date(body.sinceMs).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}`
    : ''
  return (
    <div className="rotation">
      <section className="panel">
        <header className="rotation-head">
          <h2>Share of liquidity · last {hours}h</h2>
          <p className="muted small">A band that widens is taking liquidity from the rest. Top 7 tokens by liquidity now.</p>
        </header>
        {stream.times.length < 2 ? (
          <p className="empty">Not enough history yet. The sampler stores a snapshot every 5 minutes.</p>
        ) : (
          <ShareStream stream={stream} />
        )}
      </section>
      <section className="panel">
        <header className="rotation-head">
          <h2>Liquidity change · last {hours}h</h2>
          <p className="muted small">First to last snapshot in the window, top 15 tokens.</p>
        </header>
        {changes.length === 0 ? <p className="empty">Needs two snapshots of the same token.</p> : <FlowBars changes={changes} />}
      </section>
      <p className="attrib">
        Recorded by our sampler from Coingecko API
        <span>
          {body.samples} snapshots{since} · pool liquidity in USD, it also moves with the price of SOL
        </span>
      </p>
    </div>
  )
}

function FlowBars({ changes }: { changes: NetChange[] }) {
  const max = Math.max(...changes.map((c) => Math.abs(c.delta)), 1)
  return (
    <ul className="flow-bars">
      {changes.map((c) => {
        const width = `${(50 * Math.abs(c.delta)) / max}%`
        const pct = c.first > 0 ? ` (${signed((100 * c.delta) / c.first, 0)})` : ''
        const text = `${c.symbol}: ${compactUsd(c.first)} at ${hhmm(c.firstMs)} → ${compactUsd(c.last)} at ${hhmm(c.lastMs)}`
        return (
          <li key={c.key} title={`${c.name} · ${text}`}>
            <span className="flow-name">
              <b>{c.symbol}</b> <span className="muted small mint">…{c.key.slice(-4)}</span>
            </span>
            <span className="flow-track" aria-hidden="true">
              <i className={c.delta >= 0 ? 'in' : 'out'} style={c.delta >= 0 ? { left: '50%', width } : { right: '50%', width }} />
            </span>
            <span className={`flow-value num ${c.delta >= 0 ? 'up' : 'down'}`} aria-label={text}>
              {c.delta >= 0 ? '+' : '−'}
              {compactUsd(Math.abs(c.delta))}
              <span className="muted small">{pct}</span>
            </span>
          </li>
        )
      })}
    </ul>
  )
}
