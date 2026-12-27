import type { Scan, XYZ } from './capture.ts'
import { nearbyDetails } from './landmarks.ts'
import { quality } from './quality.ts'
import { cm, median, type ReturnView } from './revisit.ts'
import { cameraPose, depthFrame, greyscale, isPose, type WalkFrame } from './walkframes.ts'

type Pairs = ReturnType<typeof nearbyDetails>
const round = (x: number) => Number(x.toFixed(4)) || 0
const gap = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const reach = 0.05

function broad(matches: Pairs) {
  if (matches.length < 8) return false
  const farthest = (p: XYZ) => matches.reduce((q, r) => (gap(p, q.a) >= gap(p, r.a) ? q : r)).a
  const a = farthest(matches[0].a),
    b = farthest(a),
    length = gap(a, b)
  if (length < 0.8) return false
  let wide = 0
  for (const { a: point } of matches) {
    const along = (gap(point, a) ** 2 + length ** 2 - gap(point, b) ** 2) / (2 * length)
    if (gap(point, a) ** 2 - along ** 2 > 0.22 ** 2) wide++
  }
  return wide >= 2
}

function displacement(matches: Pairs) {
  if (matches.length < 8) return null
  let support: Pairs = []
  for (const p of matches) {
    const near = matches.filter((q) => gap(p.change, q.change) <= reach)
    if (near.length > support.length) support = near
  }
  if (support.length * 2 <= matches.length) return null
  const move = [0, 1, 2].map(
    (k) => support.reduce((total, p) => total + p.change[k], 0) / support.length,
  ) as XYZ
  return move
}

function check(matches: Pairs, move: XYZ) {
  const agree = matches.filter((p) => gap(p.change, move) <= reach)
  if (agree.length * 2 <= matches.length || !broad(agree)) return null
  const before = median(matches.map((p) => Math.hypot(...p.change)))
  const after = median(matches.map((p) => gap(p.change, move)))
  if (after > reach || after > 0.5 * before) return null
  return {
    matched: matches.length,
    agreeing: agree.length,
    medianMetres: round(before),
    remainingMetres: round(after),
  }
}

async function detail(scan: Scan, index: number): Promise<WalkFrame> {
  const image = await depthFrame(scan, index, { held: false })
  const { rgba: _, ...frame } = image
  return { ...frame, pose: cameraPose(frame.pose), grey: greyscale(image) }
}

async function candidates(scan: Scan, start: number, end: number) {
  const frames = scan.frames
    .slice(start, end + 1)
    .map((frame) => ({ ...frame, pose: isPose(frame) ? cameraPose(frame.pose) : frame.pose }))
  const { pairs } = await quality({ ...scan, frames }, { near: 0.15, far: 5, confidence: 1, pixelStep: 4 })
  return pairs
    .filter(
      (p) =>
        p.compared >= 160 &&
        p.compared >= 0.4 * p.eligible &&
        p.seconds > 0 &&
        p.seconds <= 0.55 &&
        isPose(frames[p.from]) &&
        isPose(frames[p.to]) &&
        (p.medianMm ?? 0) >= 50,
    )
    .map((p) => ({ index: start + p.from, axialMedianMm: p.medianMm as number, samples: p.compared }))
}

export async function checkInterval(scan: Scan, view: ReturnView) {
  const first = view.earlier.lastFrame,
    last = view.later.firstFrame
  const ranges =
    last - first > 1200
      ? [
          [first, first + 600],
          [last - 600, last],
        ]
      : [[first, last]]
  const tested = ranges.map(([firstFrame, lastFrame]) => ({ firstFrame, lastFrame }))
  const options: Awaited<ReturnType<typeof candidates>> = []
  for (const [a, b] of ranges) if (b > a) options.push(...(await candidates(scan, a, b)))
  const possible = options.sort((a, b) => b.axialMedianMm - a.axialMedianMm).slice(0, 6)
  for (const { index: i, axialMedianMm, samples } of possible) {
    if (i === 0 || i + 2 >= scan.frames.length) continue
    const sequence = scan.frames.slice(i - 1, i + 3)
    if (
      !sequence.every(isPose) ||
      sequence.some(
        (f, k) => k > 0 && (f.time <= sequence[k - 1].time || f.time - sequence[k - 1].time > 0.55),
      )
    )
      continue
    const a = await detail(scan, i),
      b = await detail(scan, i + 1)
    const pairs = nearbyDetails(a, b)
    const move = displacement(pairs)
    if (
      !move ||
      Math.hypot(...move) < 0.07 ||
      Math.abs(move[1]) < 0.04 ||
      Math.abs(move[1] - view.changeMetres) > 0.05
    )
      continue
    const fit = check(pairs, move)
    if (!fit) continue
    const before = await detail(scan, i - 1),
      after = await detail(scan, i + 2)
    const control = check(nearbyDetails(before, after), move)
    if (!control) continue
    const nearby = [nearbyDetails(before, a), nearbyDetails(b, after)].map(displacement)
    if (!nearby.every((d) => d && Math.hypot(...d) < 0.04)) continue
    return {
      tested,
      possibleShift: {
        from: i,
        to: i + 1,
        fromTime: scan.frames[i].time,
        toTime: scan.frames[i + 1].time,
        change: move.map(round) as XYZ,
        distanceMetres: round(Math.hypot(...move)),
        axialMedianMm,
        samples,
        fit,
        check: { from: i - 1, to: i + 2, ...control },
      },
    }
  }
  return { tested, possibleShift: null }
}

export type IntervalCheck = Awaited<ReturnType<typeof checkInterval>>

export function returnSummary(say: string, interval?: IntervalCheck) {
  const move = interval?.possibleShift
  if (!interval) return `${say} This check covers only this area and these visits.`
  const reason = move
    ? `Between frames ${move.from} and ${move.to}, ${move.fit.agreeing} of ${move.fit.matched} details shifted together by ${cm(move.distanceMetres)}. This could be a tracking jump. The same offset reduced the median gap in frames ${move.check.from} and ${move.check.to} from ${cm(move.check.medianMetres)} to ${cm(move.check.remainingMetres)}.`
    : 'No single tracking jump was confirmed in the frames checked. Motion, different surfaces or gradual drift could explain the difference.'
  return `${say} ${reason} The walk and all placements are unchanged.`
}
