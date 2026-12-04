// Sample social presence until the scrapers exist: mentions and posts per candle, seeded per token and network.
// Not derived from any real social data; every social pane and the posts panel say "sample".

export type Network = 'x' | 'tiktok' | 'instagram'
export const NETWORKS: Network[] = ['x', 'tiktok', 'instagram']
export const NETWORK_LABEL: Record<Network, string> = { x: 'X', tiktok: 'TikTok', instagram: 'Instagram' }

export type SamplePost = { id: string; network: Network; handle: string; text: string; likes: number }

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hash(text: string) {
  let h = 2166136261
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  return h >>> 0
}

const SCALE: Record<Network, number> = { x: 420, tiktok: 160, instagram: 70 }

// Mentions per candle; louder on candles with a bigger move so the panes are not flat noise.
export function sampleMentions(key: string, network: Network, candles: { t: number; o: number; c: number }[]) {
  const r = rng(hash(`${key}:${network}`))
  const base = SCALE[network] * (0.5 + r())
  return candles.map((c) => {
    const move = c.o > 0 ? Math.abs(c.c - c.o) / c.o : 0
    return Math.round(base * (0.6 + r() * 0.8) * (1 + Math.min(4, move * 40)))
  })
}

const HANDLES = ['@sample_trencher', '@sample_clipfarm', '@sample_degen', '@sample_memewatch', '@sample_ct_intern', '@sample_chartguy']
const LINES = [
  (t: string) => `$${t} chart waking up again`,
  (t: string) => `everyone on my feed is posting $${t} right now`,
  (t: string) => `$${t} memes are getting out of hand 😭`,
  (t: string) => `bought a small bag of $${t}, not financial advice`,
  (t: string) => `this $${t} edit is going to be everywhere tomorrow`,
  (t: string) => `$${t} holders after this candle:`,
]

export function samplePosts(key: string, ticker: string, time: number): SamplePost[] {
  const r = rng(hash(`${key}:${time}`))
  return NETWORKS.flatMap((network) =>
    Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => ({
      id: `${network}-${time}-${i}`,
      network,
      handle: HANDLES[Math.floor(r() * HANDLES.length)],
      text: LINES[Math.floor(r() * LINES.length)](ticker),
      likes: Math.round(r() * 2400),
    })),
  )
}
