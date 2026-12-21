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

export function selectTime(timeline: Timeline, seconds: number): Selection {
  const { starts, ends, nominal, scale, recordingId, streamId } = timeline
  if (!Number.isFinite(seconds))
    throw new Refusal('invalid_argument', 'Give --time as a number of seconds.', 'request')
  const toSeconds = (u: number) => (scale ? u / scale : u)
  const t = scale ? Math.round(seconds * scale) : seconds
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
