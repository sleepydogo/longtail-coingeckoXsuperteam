import { useLayoutEffect, useRef, useState } from 'react'

import { compactUsd } from '../lib/format.ts'
import type { Stream } from '../lib/rotation.ts'

const H = 300
const PAD = { top: 8, right: 96, bottom: 24, left: 40 }
const LABEL_MIN_SHARE = 0.06
const LABEL_GAP = 15

const color = (slot: number | null) => (slot == null ? 'var(--viz-other)' : `var(--viz-${slot + 1})`)
const pct = (v: number) => `${(100 * v).toFixed(v < 0.1 ? 1 : 0)}%`
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })

/** 100% stacked area: each band is a token's share of all tracked liquidity, rank 1 at the bottom. */
export function ShareStream({ stream }: { stream: Stream }) {
  const host = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [hover, setHover] = useState<number | null>(null)

  useLayoutEffect(() => {
    const el = host.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const { times, totals, bands } = stream
  const n = times.length
  const plotW = Math.max(0, width - PAD.left - PAD.right)
  const plotH = H - PAD.top - PAD.bottom
  const x = (k: number) => PAD.left + (n === 1 ? plotW / 2 : (k * plotW) / (n - 1))
  const y = (share: number) => PAD.top + plotH * (1 - share)

  // Cumulative bottoms and tops per band, rank 1 at the bottom.
  const lower: number[][] = []
  const upper: number[][] = []
  bands.forEach((b, i) => {
    lower[i] = i === 0 ? times.map(() => 0) : upper[i - 1]
    upper[i] = lower[i].map((v, k) => v + b.share[k])
  })
  const area = (i: number) => {
    const top = upper[i].map((v, k) => `${x(k).toFixed(1)},${y(v).toFixed(1)}`)
    const bottom = lower[i].map((v, k) => `${x(k).toFixed(1)},${y(v).toFixed(1)}`).reverse()
    return `M${top.join('L')}L${bottom.join('L')}Z`
  }

  // Direct labels at the right edge for bands big enough to hold one, nudged apart.
  const labels: { i: number; y: number }[] = []
  bands.forEach((b, i) => {
    if (b.share[n - 1] >= LABEL_MIN_SHARE) labels.push({ i, y: y((lower[i][n - 1] + upper[i][n - 1]) / 2) })
  })
  labels.sort((a, b) => b.y - a.y)
  for (let j = 1; j < labels.length; j++) labels[j].y = Math.min(labels[j].y, labels[j - 1].y - LABEL_GAP)

  const ticks = Math.min(n, Math.max(2, Math.floor(plotW / 90)))
  const tickIdx = n < 2 ? [0] : Array.from({ length: ticks }, (_, j) => Math.round((j * (n - 1)) / (ticks - 1)))

  function onMove(e: React.PointerEvent<SVGRectElement>) {
    const box = e.currentTarget.getBoundingClientRect()
    const k = n === 1 ? 0 : Math.round(((e.clientX - box.left) / box.width) * (n - 1))
    setHover(Math.max(0, Math.min(n - 1, k)))
  }

  return (
    <div className="stream">
      <ul className="viz-legend" aria-label="Legend">
        {bands.map((b) => (
          <li key={b.key}>
            <i style={{ background: color(b.slot) }} aria-hidden="true" />
            {b.symbol}
          </li>
        ))}
      </ul>
      <div ref={host} className="stream-plot">
        {width > 0 ? (
          <svg width={width} height={H} role="img" aria-label={`Share of tracked liquidity per token, ${hhmm(times[0])} to ${hhmm(times[n - 1])}`}>
            {[0, 0.5, 1].map((v) => (
              <g key={v}>
                <line x1={PAD.left} x2={PAD.left + plotW} y1={y(v)} y2={y(v)} className="viz-grid" />
                <text x={PAD.left - 6} y={y(v)} dy="0.32em" textAnchor="end" className="viz-tick">
                  {pct(v)}
                </text>
              </g>
            ))}
            {bands.map((b, i) => (
              <path key={b.key} d={area(i)} fill={color(b.slot)} className="stream-band" />
            ))}
            {tickIdx.map((k) => (
              <text key={k} x={x(k)} y={H - 6} textAnchor={k === 0 ? 'start' : k === n - 1 ? 'end' : 'middle'} className="viz-tick">
                {hhmm(times[k])}
              </text>
            ))}
            {labels.map(({ i, y: ly }) => (
              <text key={bands[i].key} x={PAD.left + plotW + 8} y={ly} dy="0.32em" className="viz-label">
                {bands[i].symbol} <tspan className="viz-tick">{pct(bands[i].share[n - 1])}</tspan>
              </text>
            ))}
            {hover != null ? <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + plotH} className="viz-cross" /> : null}
            <rect
              x={PAD.left}
              y={PAD.top}
              width={plotW}
              height={plotH}
              fill="transparent"
              onPointerMove={onMove}
              onPointerLeave={() => setHover(null)}
            />
          </svg>
        ) : null}
        {hover != null ? (
          <div className="viz-tip" style={{ left: Math.min(x(hover) + 12, Math.max(0, width - 220)) }} role="status">
            <b>{hhmm(times[hover])}</b> <span className="muted">· {compactUsd(totals[hover])} tracked</span>
            <table>
              <tbody>
                {bands
                  .map((b, i) => ({ b, i }))
                  .reverse()
                  .map(({ b }) => (
                    <tr key={b.key}>
                      <td>
                        <i style={{ background: color(b.slot) }} aria-hidden="true" /> {b.symbol}
                      </td>
                      <td className="num">{pct(b.share[hover])}</td>
                      <td className="num muted">{compactUsd(b.usd[hover])}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </div>
  )
}
