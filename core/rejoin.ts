import { type PerspectiveCamera, project } from './camera.ts'
import { type Scan, type XYZ, transform } from './capture.ts'
import { cameraPath, continuous, type Eye } from './crossing.ts'
import { checkEdges } from './edgecheck.ts'
import { solve } from './linear.ts'
import { normal, rotate } from './overlap.ts'
import { turned, invert, multiply } from './places.ts'
import { checkSteps, median, type ShiftEvidence } from './shift.ts'
import {
  type WalkFrame,
  cameraPose,
  depthFrame,
  greyscale,
  unexpectedMovement,
  worldPoint,
} from './walkframes.ts'

type View = WalkFrame & { eye: XYZ; toward: XYZ; samples: XYZ[]; camera: PerspectiveCamera }
type Pair = { a: View; b: View; score: number }
const distance = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const focus = (v: View, move: XYZ): XYZ => v.eye.map((x, i) => x + move[i] + 1.6 * v.toward[i]) as XYZ
const zero: XYZ = [0, 0, 0]

async function views(scan: Scan, eyes: Eye[], to: number, breaks: Set<number>, direction: 1 | -1) {
  const spacing = Math.max(3, Math.round(0.8 * scan.info.hz))
  const anchor = direction === 1 ? to : to - 1
  const fit: View[] = [],
    check: View[] = []
  let next = 3
  for (let i = anchor; i >= 0 && i < eyes.length && fit.length + check.length < 56; i += direction) {
    const j = direction === 1 ? i : i + 1
    if (i !== anchor && (breaks.has(j) || !continuous(eyes, j))) break
    const span = distance(eyes[i].at, eyes[to].at)
    if (span > 4.2 || Math.abs(scan.frames[i].time - scan.frames[anchor].time) > 50) break
    if (span > 3.2 || Math.abs(i - anchor) < next) continue
    const image = await depthFrame(scan, i, { held: false })
    const { rgba: _, ...frame } = image
    const { width, height, lens: intrinsics } = frame
    const pose = cameraPose(frame.pose)
    const camera: PerspectiveCamera = {
      kind: 'perspective',
      pose,
      width,
      height,
      intrinsics,
      near: 0.15,
      far: 5,
    }
    const v: View = {
      ...frame,
      pose,
      grey: greyscale(image),
      camera,
      samples: [],
      eye: eyes[i].at,
      toward: [-pose[8], -pose[9], -pose[10]],
    }
    const step = Math.max(2, Math.round(Math.sqrt((width * height) / 1600)))
    for (let y = step >> 1; y < height; y += step)
      for (let x = step >> 1; x < width; x += step) {
        if (normal(v, x, y)) v.samples.push(worldPoint(v, x, y))
      }
    if (v.samples.length < 40) continue
    if ((fit.length + check.length) % 3 === 0) check.push(v)
    else fit.push(v)
    next = Math.abs(i - anchor) + spacing
  }
  return { fit, check }
}

function pairViews(a: View[], b: View[], shift: XYZ) {
  const all = a
    .flatMap((x) =>
      b.map((y) => ({
        a: x,
        b: y,
        score:
          distance(focus(x, shift), focus(y, zero)) +
          0.4 * distance(x.eye, y.eye) +
          0.5 * distance(x.toward, y.toward),
      })),
    )
    .filter((p) => p.score < 2.85)
    .sort((l, r) => l.score - r.score)
  const selected = new Set<Pair>()
  for (const group of [a, b])
    for (const f of group)
      for (const p of all.filter((p) => p.a === f || p.b === f).slice(0, 3)) selected.add(p)
  return [...selected]
}

function fitBridge(pairs: Pair[], { step, points }: ShiftEvidence, origin: XYZ) {
  let pose = turned(0, step.change)
  let used = 0,
    condition = 0
  for (let pass = 0; pass < 8; pass++) {
    const radius = pass < 3 ? 0.12 : 0.08
    const cutoff = pass < 3 ? 0.024 : 0.012
    const sums = Array.from({ length: 4 }, () => [0, 0, 0, 0])
    const pull = [0, 0, 0, 0]
    const reverse = invert(pose)
    used = 0
    function add(row: number[], weight: number) {
      for (let i = 0; i < 4; i++) {
        const w = weight * row[i]
        for (let j = 0; j < 4; j++) sums[i][j] += w * row[j]
        pull[i] += w * row[4]
      }
    }
    function accumulate(start: View, end: View, back: boolean) {
      const change = back ? reverse : pose
      const rows: number[][] = []
      let possible = 0
      for (const p of start.samples) {
        const next = transform(change, ...p)
        const pixel = project(end.camera, next)
        if (!pixel?.inside) continue
        const u = Math.round(pixel.x),
          v = Math.round(pixel.y)
        const n = normal(end, u, v)
        if (!n) continue
        possible++
        const point = worldPoint(end, u, v)
        if (distance(point, next) > radius) continue
        const gap = (point[0] - next[0]) * n[0] + (point[1] - next[1]) * n[1] + (point[2] - next[2]) * n[2]
        const [a, b, c] = back ? rotate(pose, n) : n
        const q = back ? p : next
        rows.push([a, b, c, (q[2] - origin[2]) * a - (q[0] - origin[0]) * c, back ? -gap : gap])
      }
      if (possible < 45 || rows.length < Math.max(20, 0.12 * possible)) return
      used += rows.length
      for (const row of rows) add(row, Math.min(1, cutoff / Math.abs(row[4])))
    }
    for (const { a, b } of pairs) {
      accumulate(a, b, false)
      accumulate(b, a, true)
    }
    if (used < 500) return null
    if (pass === 7) {
      const weights = sums.map(
        (_, i) =>
          solve(
            sums,
            sums.map((_, j) => (i === j ? 1 : 0)),
          )?.[i] ?? Infinity,
      )
      condition = 1 / (Math.max(...weights) * used)
      if (!(condition >= 0.08)) return null
    }
    for (const { a, b } of points) {
      const p = transform(pose, ...a)
      const w = ((0.03 * used) / points.length) * Math.min(1, 0.03 / distance(p, b))
      add([1, 0, 0, p[2] - origin[2], b[0] - p[0]], w)
      add([0, 1, 0, 0, b[1] - p[1]], w)
      add([0, 0, 1, origin[0] - p[0], b[2] - p[2]], w)
    }
    for (let j = 0; j < 4; j++) sums[j][j] += 0.0005 * used
    const inc = solve(sums, pull)
    if (!inc?.every(Number.isFinite)) return null
    const spin = turned((inc[3] * 180) / Math.PI, zero)
    const dest = rotate(spin, origin)
    for (let j = 0; j < 3; j++) spin[12 + j] = origin[j] + inc[j] - dest[j]
    pose = multiply(spin, pose)
  }
  const medianMetres = median(points.map(({ a, b }) => distance(transform(pose, ...a), b)))
  const yawDegrees = (Math.atan2(pose[8], pose[0]) * 180) / Math.PI
  const change = transform(pose, ...origin).map((x, i) => x - origin[i]) as XYZ
  if (medianMetres > 0.045 || Math.abs(yawDegrees) > 3.5 || distance(change, step.change) > 0.06) return null
  return { pose, used, condition, change, yawDegrees, medianMetres }
}

function corroborate(pairs: Pair[], pose: number[]) {
  const reverse = invert(pose)
  const forwardDepth = { samples: 0, before: 0, after: 0 }
  const reverseDepth = { ...forwardDepth }
  function check(a: View, b: View, m: number[], totals: typeof forwardDepth) {
    const gap = (point: XYZ) => {
      const p = project(b.camera, point)
      if (!p?.inside) return null
      const d = b.depth[Math.round(p.y) * b.width + Math.round(p.x)]
      return d ? Math.abs(d - p.depth) : null
    }
    const adjust = (point: XYZ) => transform(m, ...point)
    let samples = 0,
      before = 0,
      after = 0
    for (const point of a.samples) {
      const x = gap(point),
        y = gap(adjust(point))
      if (x === null || y === null) continue
      samples++
      if (x < 0.04) before++
      if (y < 0.04) after++
    }
    if (samples < 50) return null
    totals.samples += samples
    totals.before += before
    totals.after += after
    if (after < 0.2 * samples || after <= before + 0.025 * samples) return null
    const edges = checkEdges(a, b, adjust)
    if (
      edges.agreedAfter <
        Math.max(90, 1.5 * edges.agreedBefore, 0.04 * edges.samples, 0.5 * edges.opposing) ||
      edges.improved < Math.max(5, 2 * edges.worsened)
    )
      return null
    return { samples, before, after, edges }
  }
  const support = pairs.flatMap(({ a, b }) => {
    const forward = check(a, b, pose, forwardDepth)
    const backward = check(b, a, reverse, reverseDepth)
    return forward && backward ? [{ from: a.index, to: b.index, forward, backward }] : []
  })
  for (const { samples, before, after } of [forwardDepth, reverseDepth])
    if (after < 0.15 * samples || after <= Math.max(1.25 * before, before + 0.025 * samples)) return null
  if (!support.some((p) => support.some((q) => q.from !== p.from && q.to !== p.to))) return null
  return { forwardDepth, reverseDepth, support }
}

export async function roomJoin(scan: Scan, at: number, window: number[], conflicts: number[]) {
  const first = window[0],
    last = window[window.length - 1]
  const adjacent = new Set<number>()
  if (first > 0 && !conflicts.some((i) => i < at)) adjacent.add(first)
  if (last + 1 < scan.frames.length && !conflicts.some((i) => i > at)) adjacent.add(last + 1)
  const { breaks, evidence } = await checkSteps(scan, adjacent)
  const near = breaks.filter((t) => adjacent.has(t)).sort((a, b) => Math.abs(a - at) - Math.abs(b - at))
  const to = near[0]
  if (to === undefined) return null
  const from = to - 1
  const refused = (reason: string) => ({ status: 'unconfirmed' as const, from, to, reason })
  const item = evidence.find((q) => q.step.to === to)
  const eyes = cameraPath(scan)
  const predicted = unexpectedMovement(scan.frames, to)
  if (!item || !predicted || !continuous(eyes, to)) return refused('unverified_shift')
  const origin = eyes[to].at
  if (distance(eyes[at].at, origin) > 3.2 || Math.abs(scan.frames[at].time - scan.frames[to].time) > 50)
    return refused('outside_region')
  const other = new Set(breaks)
  const before = await views(scan, eyes, to, other, -1),
    after = await views(scan, eyes, to, other, 1)
  const pairs = pairViews(before.fit, after.fit, item.step.change)
  const fit = fitBridge(pairs, item, origin)
  if (!fit || distance(predicted, fit.change) > 0.06) return refused('unstable_fit')
  const checks = pairViews(before.check, after.check, item.step.change)
  const confirmation = corroborate(checks, fit.pose)
  if (!confirmation) return refused('insufficient_confirmation')
  const earlier = at >= to
  const matrix = earlier ? fit.pose : invert(fit.pose)
  let length = 0
  const frames = scan.frames.slice()
  for (let i = earlier ? from : to; i >= 0 && i < eyes.length; i += earlier ? -1 : 1) {
    const j = earlier ? i + 1 : i
    if (j !== to && (other.has(j) || !continuous(eyes, j))) break
    const f = scan.frames[i]
    if (Math.abs(f.time - scan.frames[to].time) > 50 || Math.abs(f.time - scan.frames[at].time) > 120) break
    const eye = transform(matrix, ...eyes[i].at)
    if (distance(eye, eyes[at].at) > 4.5 || distance(eyes[i].at, origin) > 4.2) break
    frames[i] = { ...f, pose: multiply(matrix, cameraPose(f.pose)) }
    length++
  }
  if (length < 3) return refused('outside_region')
  const correction = {
    status: 'applied' as const,
    from,
    to,
    adjusted: earlier ? ('earlier' as const) : ('later' as const),
    transform: matrix,
    yawDegrees: earlier ? fit.yawDegrees : -fit.yawDegrees,
    shift: item.step,
    fit: {
      frames: [...new Set(pairs.flatMap(({ a, b }) => [a.index, b.index]))].sort((a, b) => a - b),
      samples: fit.used,
      condition: fit.condition,
      landmarkMedianMetres: fit.medianMetres,
    },
    checkedPairs: checks.length,
    ...confirmation,
  }
  return {
    status: 'ready' as const,
    scan: { ...scan, frames },
    first: earlier ? to - length : to,
    last: earlier ? from : to + length - 1,
    correction,
  }
}
