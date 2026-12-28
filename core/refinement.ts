import { type Scan, transform } from './capture.ts'
import { cameraPath, continuous } from './crossing.ts'
import type { Home } from './home.ts'
import { compare, patches, rotate } from './overlap.ts'
import { invert, multiply } from './places.ts'
import { type CameraTrack, reframe } from './reframe.ts'
import { type Stop, stop, trajectory } from './trajectory.ts'
import { cameraPose, type DepthFrame, motionBreaks, walkSelection } from './walkframes.ts'

type Check = DepthFrame & { time: number }
export type TrackInput = { recordingId: string; breaks: number[]; stops: Stop[]; checks: Check[] }
export function sampleTrack(scan: Scan, recordingId: string, into: number[]) {
  const { indices } = walkSelection(scan)
  const fit = new Set(indices.filter((_, i) => i % 4 !== 2))
  const eyes = cameraPath(scan)
  const breaks = [
    ...new Set([
      ...motionBreaks(scan.frames),
      ...eyes.filter((_, i) => i && !continuous(eyes, i)).map((e) => e.frame),
    ]),
  ].sort((a, b) => a - b)
  const walk: TrackInput = { recordingId, breaks, stops: [], checks: [] }
  const add = ({ index, pose, lens, width, height, depth }: DepthFrame) => {
    const time = scan.frames[index].time
    const view = {
      index,
      pose: multiply(into, cameraPose(pose)),
      lens,
      width,
      height,
      depth,
      held: !fit.has(index),
    }
    if (view.held) walk.checks.push({ ...view, time })
    else walk.stops.push(stop(view, time, breaks.filter((f) => f <= index).length))
  }
  return { walk, add }
}

type Joined = { from: string; to: string }
const empty = () => ({
  sampled: 0,
  before: 0,
  after: 0,
  gained: 0,
  lost: 0,
  beforeFree: 0,
  afterFree: 0,
  beforeMissing: 0,
  afterMissing: 0,
})
type Counts = ReturnType<typeof empty>
function add(total: Counts, score: Counts) {
  for (const k of Object.keys(total) as (keyof Counts)[]) total[k] += score[k]
}
function checks(walk: TrackInput, track: CameraTrack, prior?: CameraTrack) {
  return walk.checks.map((f) => {
    const pose = reframe(track, f.index, f.time, f.pose)
    const original = prior ? { ...f, pose: reframe(prior, f.index, f.time, f.pose) } : f
    return { original, adjusted: { ...f, pose }, delta: multiply(pose, invert(original.pose)) }
  })
}
function comparePaths(left: ReturnType<typeof checks>, right: ReturnType<typeof checks>) {
  const count = empty()
  let supported = 0
  const free = new Set<Check>()
  const losses: { frame: number; before: number; after: number }[] = []
  for (const { original, delta } of left) {
    const set = left === right ? right.filter((b) => Math.abs(original.time - b.original.time) > 12) : right
    const before = set.map((b) => b.original),
      after = set.map((b) => b.adjusted)
    const score = empty()
    for (const { point, n } of patches(original, 24)) {
      const a = compare(before, point, n, free)
      const b = compare(after, transform(delta, ...point), rotate(delta, n), free)
      const old = !!a.offset && Math.abs(a.offset.gap) <= 0.035
      const next = !!b.offset && Math.abs(b.offset.gap) <= 0.035
      score.sampled++
      if (old) score.before++
      if (next) score.after++
      if (next && !old) score.gained++
      if (old && !next) score.lost++
      if (!a.offset) score.beforeMissing++
      if (!b.offset) score.afterMissing++
      if (a.past && !a.met) score.beforeFree++
      if (b.past && !b.met) score.afterFree++
    }
    add(count, score)
    if (score.after >= 12) supported++
    if (score.before > score.after)
      losses.push({ frame: original.index, before: score.before, after: score.after })
  }
  return {
    ...count,
    frames: left.length,
    supportedFrames: supported,
    worseFrames: losses.length,
    worst: losses.sort((a, b) => b.before - b.after - (a.before - a.after))[0] ?? null,
  }
}
export function compareTracks(
  walks: TrackInput[],
  tracks: CameraTrack[],
  pairs: Joined[],
  prior?: CameraTrack[],
) {
  const views = new Map(walks.map((w, i) => [w.recordingId, checks(w, tracks[i], prior?.[i])]))
  const comparisons = []
  for (const { from, to } of [...pairs, ...walks.map((w) => ({ from: w.recordingId, to: w.recordingId }))]) {
    const a = views.get(from),
      b = views.get(to)
    if (!a || !b) continue
    comparisons.push({ from, to, ...comparePaths(a, b) })
    if (a !== b) comparisons.push({ from: to, to: from, ...comparePaths(b, a) })
  }
  const total = empty()
  for (const c of comparisons) if (c.from !== c.to) add(total, c)
  const sparse =
    comparisons.length !== pairs.length * 2 + walks.length ||
    comparisons.some((c) => c.from !== c.to && (c.after < 100 || c.supportedFrames < 3))
  const worse = comparisons.some(
    (c) =>
      c.after + Math.max(20, 0.03 * c.before) < c.before ||
      c.afterFree > c.beforeFree + Math.max(20, 0.025 * c.before),
  )
  return { comparisons, total, sparse, worse }
}

export function refine(group: number, walks: TrackInput[], pairs: Joined[]) {
  if (
    !pairs.length ||
    pairs.length !== walks.length - 1 ||
    walks.some((w) => w.stops.length < 18 || w.checks.length < 6)
  )
    return {
      group,
      applied: false,
      code: 'insufficient_walks',
      message: 'Use two automatically joined walks with more overlapping views.',
      tracks: [],
      comparisons: [],
    }
  const adjusted = trajectory(walks.map((w) => w.stops))
  const tracks = walks.map(({ recordingId, breaks }, i) => ({ recordingId, breaks, knots: adjusted[i] }))
  let maxShift = 0,
    maxYaw = 0
  for (const { knots } of tracks)
    for (const { shift, yaw } of knots) {
      maxShift = Math.max(maxShift, Math.hypot(...shift))
      maxYaw = Math.max(maxYaw, (Math.abs(yaw) * 180) / Math.PI)
    }
  if (!(maxShift <= 0.4 && maxYaw <= 6))
    return {
      group,
      applied: false,
      code: 'large_adjustment',
      message: 'A large change in placement needs a closer look. Compare a smaller overlapping area.',
      tracks: [],
      comparisons: [],
    }
  const { comparisons, total, sparse, worse } = compareTracks(walks, tracks, pairs)
  const enough = total.after - total.before >= Math.max(60, 0.03 * total.before)
  const code = sparse ? 'sparse_overlap' : worse ? 'conflicting_views' : !enough ? 'no_gain' : 'checked'
  const messages = {
    sparse_overlap: 'Too few separate views confirm every join. Try recordings with more overlap.',
    conflicting_views: 'One part of the walk lost support. Compare the recordings locally.',
    no_gain: 'Keep the original placement. Separate views show little improvement.',
    checked: 'Compare the reconstruction with the original home. Use the recording for measurements.',
  }
  const applied = code === 'checked'
  return {
    group,
    applied,
    code,
    message: messages[code],
    maxShiftMetres: maxShift,
    maxYawDegrees: maxYaw,
    tracks: applied ? tracks : [],
    comparisons,
    total,
  }
}
export type Refinement = ReturnType<typeof refine>

export function refineGroup(home: Home, group: number, walks: TrackInput[]) {
  const ids = new Set(walks.map((w) => w.recordingId))
  const pairs = home.joins.flatMap(({ how, found }) =>
    how === 'computed' && found?.walk && ids.has(found.from) && ids.has(found.to)
      ? [{ from: found.from, to: found.to }]
      : [],
  )
  return refine(group, walks, pairs)
}

export function describeRefinement({ tracks, ...r }: Refinement) {
  return {
    ...r,
    tracks: tracks.map(({ recordingId, breaks, knots }) => ({ recordingId, breaks, frames: knots.length })),
  }
}
