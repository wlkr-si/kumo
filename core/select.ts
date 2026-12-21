import { RecordingError, type IssueKind } from './capture.ts'

export class Refusal extends RecordingError {
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, kind: IssueKind, details: Record<string, unknown> = {}) {
    super(code, message, kind)
    this.details = details
  }
}

export type Timeline = {
  recordingId: string
  streamId: string
  starts: number[]
  ends: number[]
  nominal: number
  scale: number | null
}

export type Selection = {
  requested: number
  actual: number
  sampleId: string
  sample: { recordingId: string; streamId: string; index: number }
  interval: [number, number]
  gap: { start: number; end: number; distance: number } | null
  ticks: { scale: number; requested: number; actual: number; interval: [number, number] } | null
}

export const heldFactor = 1.5

export function span(timeline: Timeline): [number, number] | null {
  const { starts, ends, scale } = timeline
  if (!starts.length) return null
  const seconds = (u: number) => (scale ? u / scale : u)
  return [seconds(starts[0]), seconds(ends[ends.length - 1])]
}

const decimal = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/

function exactDecimal(input: number | string) {
  const text = typeof input === 'number' ? (Number.isFinite(input) ? String(input) : '') : input.trim()
  const match = decimal.exec(text)
  if (!match || !(match[2] || match[3]) || (match[4] && Math.abs(Number(match[4])) > 400))
    throw new Refusal('invalid_argument', 'Give --time as a decimal number of seconds.', 'request')
  const [, sign, whole, fraction = '', exponent = '0'] = match
  const shift = Number(exponent) - fraction.length
  let numerator = BigInt(`${whole}${fraction}` || '0') * (shift > 0 ? 10n ** BigInt(shift) : 1n)
  if (sign === '-') numerator = -numerator
  return { numerator, denominator: shift < 0 ? 10n ** BigInt(-shift) : 1n, seconds: Number(text) }
}

function floorDiv(a: bigint, b: bigint) {
  const q = a / b
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q
}

export function requestTime(input: number | string, scale: number | null) {
  const { numerator, denominator, seconds } = exactDecimal(input)
  if (!scale) return { seconds, units: seconds }
  const ticks = floorDiv(2n * numerator * BigInt(scale) + denominator, 2n * denominator)
  return { seconds, units: Number(ticks) }
}

export function selectTime(timeline: Timeline, time: number | string): Selection {
  const { starts, ends, nominal, scale, recordingId, streamId } = timeline
  const { seconds, units: t } = requestTime(time, scale)
  const toSeconds = (u: number) => (scale ? u / scale : u)
  const available = span(timeline)
  const n = starts.length
  if (!available || t < starts[0] || t >= ends[n - 1])
    throw new Refusal(
      'out_of_range',
      available
        ? `Choose a time from ${available[0]} s up to but not including ${available[1]} s.`
        : 'This recording has no image samples to select.',
      'request',
      { requested: seconds, available },
    )
  let lo = 0,
    hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= t) lo = mid
    else hi = mid - 1
  }
  const i = lo
  const start = starts[i]
  const next = i + 1 < n ? starts[i + 1] : ends[i]
  const end = Math.min(ends[i], next)
  const covered = end - start > heldFactor * nominal ? Math.min(end, start + nominal) : end
  const index = { recordingId, streamId, index: i }
  return {
    requested: seconds,
    actual: toSeconds(start),
    sampleId: `${recordingId}/${streamId}/${i}`,
    sample: index,
    interval: [toSeconds(start), toSeconds(end)],
    gap:
      t >= covered
        ? {
            start: toSeconds(covered),
            end: toSeconds(next),
            distance: Math.round((seconds - toSeconds(start)) * 1e9) / 1e9,
          }
        : null,
    ticks: scale ? { scale, requested: t, actual: start, interval: [start, end] } : null,
  }
}
