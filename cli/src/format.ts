/**
 * Small display helpers shared by the commands' output and the TUI. Times are
 * shown in UTC: the server's buckets and the free allowance's day are UTC.
 */

export const num = (n: number) => n.toLocaleString('en-US')

/** A latency percentile (a bucket's upper bound): "≤250ms", "≤2.5s", ">10s", or "–". */
export const latency = (ms: number | null): string => {
  if (ms === null) return '–'
  if (ms === Infinity) return '>10s'
  return ms < 1_000 ? `≤${ms}ms` : `≤${ms / 1_000}s`
}

/** "3d 4h", "3h 12m", "12m", "40s". */
export const duration = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1_000))
  const d = Math.floor(s / 86_400)
  const h = Math.floor((s % 86_400) / 3_600)
  const m = Math.floor((s % 3_600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m`
  return `${s}s`
}

/** "14:02 UTC". */
export const clock = (iso: string) => `${iso.slice(11, 16)} UTC`

/** "14:00–15:00 UTC". */
export const span = (from: string, to: string) => `${from.slice(11, 16)}–${to.slice(11, 16)} UTC`

export const percent = (part: number, whole: number) => `${Math.round((100 * part) / Math.max(1, whole))}%`

const SPARKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const

/** One character per value, scaled to the largest; zero is a dot (▁ means "some"). */
export const sparkline = (values: number[]): string => {
  const max = Math.max(1, ...values)
  return values
    .map((v) => (v <= 0 ? '·' : SPARKS[Math.min(SPARKS.length - 1, Math.floor((v / max) * SPARKS.length))]))
    .join('')
}

/** "█████░░░░░" filled by part/whole. */
export const bar = (part: number, whole: number, width = 20): string => {
  const filled = Math.min(width, Math.round((width * part) / Math.max(1, whole)))
  return '█'.repeat(filled) + '░'.repeat(width - filled)
}
