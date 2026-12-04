import { useEffect, useRef } from 'react'
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type MouseEventParams,
  type UTCTimestamp,
} from 'lightweight-charts'

import type { Candle } from '../lib/crypto.ts'
import { NETWORKS, NETWORK_LABEL, type Network } from '../lib/memes.sample.ts'

type Handles = { chart: IChartApi; candles: ISeriesApi<'Candlestick'>; social: Record<Network, ISeriesApi<'Histogram'>> }

const NETWORK_TOKEN: Record<Network, string> = { x: '--s1', tiktok: '--s2', instagram: '--s3' }

// Lightweight Charts paints on canvas and needs real colors, so the CSS tokens are read and re-read on theme change.
function paint(h: Handles) {
  const css = getComputedStyle(document.documentElement)
  const v = (name: string) => css.getPropertyValue(name).trim()
  h.chart.applyOptions({
    layout: { background: { type: ColorType.Solid, color: v('--bg') }, textColor: v('--muted'), panes: { separatorColor: v('--line') } },
    grid: { vertLines: { color: v('--line') }, horzLines: { color: v('--line') } },
    rightPriceScale: { borderColor: v('--line') },
    timeScale: { borderColor: v('--line') },
  })
  h.candles.applyOptions({ upColor: v('--pos'), downColor: v('--neg'), wickUpColor: v('--pos'), wickDownColor: v('--neg'), borderVisible: false })
  for (const n of NETWORKS) h.social[n].applyOptions({ color: v(NETWORK_TOKEN[n]) })
}

export function MemeChart({
  candles,
  social,
  format,
  onPick,
}: {
  candles: Candle[]
  social: Record<Network, number[]>
  format: (value: number) => string
  onPick: (index: number) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const handles = useRef<Handles | null>(null)

  useEffect(() => {
    if (!host.current) return
    const chart = createChart(host.current, {
      autoSize: true,
      crosshair: { mode: CrosshairMode.Normal },
      timeScale: { timeVisible: true, secondsVisible: false },
      localization: { locale: 'en-US' },
    })
    const h: Handles = {
      chart,
      candles: chart.addSeries(CandlestickSeries, {}, 0),
      social: Object.fromEntries(
        NETWORKS.map((n, i) => [
          n,
          chart.addSeries(HistogramSeries, { title: `${NETWORK_LABEL[n]} · sample`, priceFormat: { type: 'volume' }, priceLineVisible: false }, i + 1),
        ]),
      ) as Handles['social'],
    }
    chart.panes().forEach((pane, i) => pane.setStretchFactor(i === 0 ? 3 : 1))
    handles.current = h
    paint(h)
    const repaint = () => paint(h)
    const observer = new MutationObserver(repaint)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', repaint)
    return () => {
      observer.disconnect()
      media.removeEventListener('change', repaint)
      handles.current = null
      chart.remove()
    }
  }, [])

  useEffect(() => {
    const h = handles.current
    if (!h) return
    const time = (t: number) => t as UTCTimestamp
    h.candles.applyOptions({ priceFormat: { type: 'custom', formatter: format, minMove: 1e-12 } })
    h.candles.setData(candles.map((c) => ({ time: time(c.t), open: c.o, high: c.h, low: c.l, close: c.c })))
    for (const n of NETWORKS) h.social[n].setData(candles.map((c, i) => ({ time: time(c.t), value: social[n][i] ?? 0 })))
    h.chart.timeScale().fitContent()
  }, [candles, social, format])

  useEffect(() => {
    const h = handles.current
    if (!h) return
    const onClick = (param: MouseEventParams) => {
      if (param.time == null) return
      const index = candles.findIndex((c) => c.t === param.time)
      if (index >= 0) onPick(index)
    }
    h.chart.subscribeClick(onClick)
    return () => h.chart.unsubscribeClick(onClick)
  }, [candles, onPick])

  return <div ref={host} className="meme-chart" role="img" aria-label="Price candles with X, TikTok and Instagram mentions per candle" />
}
