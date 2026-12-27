import type { Scan, XYZ } from './capture.ts'
import { Refusal } from './recording.ts'
import { checkSteps, cm, median, type Step, stepSummary } from './shift.ts'
import { levelPoints, levelTolerance } from './overlap.ts'
import { cameraPose, type DepthFrame, depthFrame, walkAxes, walkSelection } from './walkframes.ts'

const size = 0.4
const minimum = 6
const minShift = levelTolerance
const maxShift = 0.35
const faces = ['upward', 'downward'] as const
type Face = (typeof faces)[number]
type Shot = { frame: number; time: number; eye: XYZ; travel: number; order: number }
type Reading = { shot: Shot; at: XYZ }
type Cell = { face: Face; readings: Reading[] }
type Visit = { readings: Reading[]; at: XYZ; travel: number }
type Pair = { face: Face; earlier: Visit; later: Visit; change: number }
const sides = ['earlier', 'later'] as const
type Side = (typeof sides)[number]
const horizontal = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[2] - b[2])
const round = (n: number) => Number(n.toFixed(4)) || 0

function middle(points: XYZ[]): XYZ {
  return [0, 1, 2].map((k) => median(points.map((p) => p[k]))) as XYZ
}

function collect(frame: DepthFrame, shot: Shot, axis: ReturnType<typeof walkAxes>, cells: Map<string, Cell>) {
  const samples = levelPoints(frame)
  for (const face of faces) {
    const bins = new Map<string, XYZ[]>()
    for (const point of samples[face]) {
      const gap = (shot.eye[1] - point[1]) * (face === 'upward' ? 1 : -1)
      if (gap < 0.65 || gap > 2.3 || horizontal(shot.eye, point) > 3.2) continue
      const [x, , z] = axis(...point)
      const key = `${face}/${Math.floor(x / size)}/${Math.floor(z / size)}`
      const group = bins.get(key)
      if (group) group.push(point)
      else bins.set(key, [point])
    }
    for (const [key, group] of bins) {
      if (group.length < 5) continue
      const low = Math.floor(0.15 * group.length)
      group.sort((a, b) => a[1] - b[1])
      if (group[group.length - 1 - low][1] - group[low][1] > 0.06) continue
      const at = middle(group)
      const reading = { shot, at }
      const cell = cells.get(key)
      if (cell) cell.readings.push(reading)
      else cells.set(key, { face, readings: [reading] })
    }
  }
}

function visit(samples: Reading[]): Visit | null {
  if (samples.length < 2) return null
  const sorted = samples.slice().sort((a, b) => a.at[1] - b.at[1])
  let start = 0,
    end = 0
  for (let i = 0, j = 0; i < sorted.length; i++) {
    while (j < sorted.length && sorted[j].at[1] - sorted[i].at[1] <= 0.05) j++
    if (j - i > end - start) {
      start = i
      end = j
    }
  }
  if (end - start < 2 || end - start <= samples.length / 2) return null
  const readings = sorted.slice(start, end)
  return {
    readings,
    at: middle(readings.map((r) => r.at)),
    travel: median(readings.map((r) => r.shot.travel)),
  }
}

function pairsOf({ readings, face }: Cell, path: Shot[]) {
  if (readings.length < 4) return []
  const visits: Visit[] = []
  const add = (samples: Reading[]) => {
    const v = visit(samples)
    if (v) visits.push(v)
  }
  let start = 0
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1],
      b = readings[i]
    if (b.shot.travel - a.shot.travel < 5) continue
    let left = false
    for (let j = a.shot.order + 1; j < b.shot.order; j++)
      if (horizontal(a.at, path[j].eye) > 4) {
        left = true
        break
      }
    if (left) {
      add(readings.slice(start, i))
      start = i
    }
  }
  if (!start) return []
  add(readings.slice(start))
  const pairs: Pair[] = []
  for (let i = 0; i + 1 < visits.length; i++) {
    const earlier = visits[i],
      later = visits[i + 1]
    const change = later.at[1] - earlier.at[1]
    if (Math.abs(change) <= maxShift && horizontal(earlier.at, later.at) < 0.22)
      pairs.push({ face, earlier, later, change })
  }
  return pairs
}

function shared(a: Pair, b: Pair) {
  return (
    a.face === b.face &&
    Math.abs(a.earlier.travel - b.earlier.travel) < 4 &&
    Math.abs(a.later.travel - b.later.travel) < 4 &&
    horizontal(a.earlier.at, b.earlier.at) < 2.5
  )
}

function extent(points: XYZ[]) {
  let a = points[0],
    b = a,
    length = 0
  for (const [i, start] of points.entries())
    for (let j = 0; j < i; j++) {
      const d = horizontal(start, points[j])
      if (d > length) {
        a = start
        b = points[j]
        length = d
      }
    }
  let low = 0,
    high = 0
  if (length)
    for (const p of points) {
      const d = ((p[0] - a[0]) * (b[2] - a[2]) - (p[2] - a[2]) * (b[0] - a[0])) / length
      low = Math.min(low, d)
      high = Math.max(high, d)
    }
  return { lengthMetres: round(length), widthMetres: round(high - low) }
}

function coverage(group: Pair[], side: Side) {
  const samples = group.flatMap((pair) => pair[side].readings)
  const shots = [...new Set(samples.map((r) => r.shot))].sort((a, b) => a.order - b.order)
  const cameraSpanMetres = extent(shots.map((s) => s.eye)).lengthMetres
  if (shots.length < 3 || cameraSpanMetres < 0.4) return null
  const at = middle(group.map((p) => p[side].at))
  if (group[0].face === 'upward' && shots.filter((s) => s.eye[1] - at[1] >= 1.1).length < 2) return null
  const seen = new Map<Shot, Map<Pair, Reading>>()
  for (const p of group)
    for (const reading of p[side].readings) {
      const byShot = seen.get(reading.shot)
      if (byShot) byShot.set(p, reading)
      else seen.set(reading.shot, new Map([[p, reading]]))
    }
  return { shots, seen, at, cameraSpanMetres }
}

type Coverage = NonNullable<ReturnType<typeof coverage>>

function pictures(earlier: Coverage, later: Coverage) {
  let first = earlier.shots[0],
    last = later.shots[0],
    best = 0
  for (const [a, left] of earlier.seen)
    for (const [b, right] of later.seen) {
      let common = 0
      for (const p of left.keys()) if (right.has(p)) common++
      const score = common + Math.min(left.size, right.size) / 100
      if (score > best) {
        best = score
        first = a
        last = b
      }
    }
  return { first, last }
}

function report(c: Coverage, shot: Shot) {
  const last = c.shots[c.shots.length - 1]
  return {
    frame: shot.frame,
    time: shot.time,
    firstFrame: c.shots[0].frame,
    lastFrame: last.frame,
    supportingFrames: c.shots.map((s) => s.frame),
    cameraSpanMetres: c.cameraSpanMetres,
    at: c.at.map(round) as XYZ,
  }
}

function steadyNearby(pairs: Pair[], group: Pair[], earlier: Coverage, later: Coverage) {
  let same = 0
  for (const p of pairs) {
    if (p.face !== group[0].face || Math.abs(p.change) > 0.04 || horizontal(earlier.at, p.earlier.at) > 2.5)
      continue
    if (
      !p.earlier.readings.some((r) => earlier.seen.has(r.shot)) ||
      !p.later.readings.some((r) => later.seen.has(r.shot))
    )
      continue
    if (++same >= 3) return true
  }
  return false
}

function describe(group: Pair[], pairs: Pair[]) {
  const change = median(group.map((p) => p.change))
  const disagreement = Math.abs(change) >= minShift
  if (!disagreement && Math.abs(change) > 0.04) return null
  const span = extent(group.map((p) => p.earlier.at))
  if (span.lengthMetres < 1.1 || span.widthMetres < 0.45) return null
  const earlier = coverage(group, 'earlier'),
    later = coverage(group, 'later')
  if (!earlier || !later || earlier.shots[earlier.shots.length - 1].order >= later.shots[0].order) return null
  if (disagreement && steadyNearby(pairs, group, earlier, later)) return null
  const { first, last } = pictures(earlier, later)
  const a = earlier.seen.get(first),
    b = later.seen.get(last)
  const cells = group.map((p) => ({
    earlier: p.earlier.at.map(round) as XYZ,
    later: p.later.at.map(round) as XYZ,
    earlierPoint: a?.get(p)?.at ?? null,
    laterPoint: b?.get(p)?.at ?? null,
    changeMetres: round(p.change),
  }))
  return {
    id: `return-${first.frame}-${last.frame}-${group[0].face}`,
    face: group[0].face,
    disagreement,
    earlier: report(earlier, first),
    later: report(later, last),
    changeMetres: round(change),
    medianDeviationMetres: round(median(group.map((p) => Math.abs(p.change - change)))),
    ...span,
    cells,
  }
}

export type ReturnView = NonNullable<ReturnType<typeof describe>>

function select(pairs: Pair[]) {
  const groups: Pair[][] = []
  for (const p of pairs) {
    const use = groups.find(
      ([q]) =>
        shared(p, q) &&
        Math.abs(p.change - q.change) < 0.04 &&
        sides.every((side) => Math.abs(p[side].at[1] - q[side].at[1]) < 0.05),
    )
    if (use) use.push(p)
    else groups.push([p])
  }
  const views: ReturnView[] = []
  let close: ReturnView | undefined
  for (const group of groups.sort((a, b) => b.length - a.length)) {
    if (group.length < minimum) break
    const view = describe(group, pairs)
    if (!view) continue
    if (!view.disagreement) {
      close ??= view
      continue
    }
    if (!views.some((v) => v.id === view.id)) views.push(view)
    if (views.length === 4) break
  }
  if (!views.length && close) views.push(close)
  return views
}

export async function readReturns(scan: Scan) {
  const { indices, extra } = walkSelection(scan)
  const selected = indices.concat(extra).sort((a, b) => a - b)
  const path: Shot[] = []
  const cells = new Map<string, Cell>()
  const axis = walkAxes(selected.length ? cameraPose(scan.frames[selected[0]].pose) : undefined)
  let travel = 0
  for (const index of selected) {
    const frame = await depthFrame(scan, index, { held: true })
    frame.pose = cameraPose(frame.pose)
    const eye = frame.pose.slice(12, 15) as XYZ
    const prev = path.at(-1)?.eye
    if (prev) travel += Math.hypot(eye[0] - prev[0], eye[1] - prev[1], eye[2] - prev[2])
    const shot = { frame: index, time: scan.frames[index].time, eye, travel, order: path.length }
    path.push(shot)
    collect(frame, shot, axis, cells)
  }
  const pairs = [...cells.values()].flatMap((cell) => pairsOf(cell, path))
  const views = select(pairs)
  return { sampledFrames: path.length, comparedCells: pairs.length, views, motion: await checkSteps(scan) }
}

type Survey = Awaited<ReturnType<typeof readReturns>>

export const difference = (n: number) =>
  Math.abs(n) < 0.0005 ? 'Less than 0.1 cm apart' : `${cm(n)} ${n > 0 ? 'higher' : 'lower'} on return`

function describeVisit(view: ReturnView) {
  const { id, earlier, later, changeMetres, face, disagreement, cells } = view
  const say = `Across ${cells.length} ${face}-facing patches, the two visits measured ${difference(changeMetres).toLowerCase()} at the median. Compare frames ${earlier.frame} and ${later.frame}.`
  return { id, earlier, later, changeMetres, face, disagreement, patches: cells.length, say }
}

function describeStep({ id, from, to, distanceMetres }: Step) {
  return { id, from, to, distanceMetres }
}

export async function returnAlert(scan: Scan) {
  const { views, motion } = await readReturns(scan)
  const visit = views[0]?.disagreement ? describeVisit(views[0]) : undefined
  const steps = motion.evidence.map(({ step }) => describeStep(step))
  const primary = visit ?? steps[0]
  if (!primary) return
  const shift = steps.map((s) => `${cm(s.distanceMetres)} between frames ${s.from} and ${s.to}`).join(', ')
  const note = shift
    ? `Possible tracking ${steps.length === 1 ? 'shift' : 'shifts'} of ${shift}. Check the original views.`
    : ''
  const say = [visit?.say, note].filter(Boolean).join(' ')
  return { ...primary, steps, say }
}

export function chooseReturn(survey: Survey, id?: string) {
  const { views, sampledFrames, comparedCells, motion } = survey
  const selected =
    id ?? (views[0]?.disagreement ? views[0].id : (motion.evidence[0]?.step.id ?? views[0]?.id))
  const view = views.find((v) => v.id === selected)
  const shift = motion.evidence.find((e) => e.step.id === selected)
  const steps = motion.evidence.map(({ step }) => describeStep(step))
  if (!view && !shift && id !== undefined)
    throw new Refusal(
      'unknown_view',
      'Choose a return visit or step from this recording, or omit --view to list the available views.',
      'request',
      { views: [...views, ...steps].map((v) => v.id) },
    )
  const say = shift
    ? stepSummary(shift.step)
    : view
      ? describeVisit(view).say
      : 'There are too few consistent observations to compare a broad surface on separate visits or verify a sudden shift. Look for a walk that comes back to the same clear floor from several positions.'
  return {
    use: 'comparison-only',
    status: shift
      ? 'possible_shift'
      : !view
        ? 'insufficient_overlap'
        : view.disagreement
          ? 'disagreement'
          : 'close_here',
    sampledFrames,
    comparedCells,
    selected: selected ?? null,
    steps,
    step: shift?.step,
    points: shift?.points,
    motionBreaks: motion.breaks,
    testedSteps: motion.tested,
    views: views.map(describeVisit),
    view: view ?? null,
    say,
  }
}
