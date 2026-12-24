import type { Scan, XYZ } from './capture.ts'
import { type Photograph, type Photographs, strandsNear } from './strand.ts'
import {
  depthPixel,
  evenly,
  lightRatio,
  sameStrand,
  type Seen,
  seenIn,
  type Shot,
  shotOf,
  spaced,
  type Trace,
  verdict,
} from './trace.ts'

export type Doubt = { at: XYZ; look: 'flat' | 'width' | 'unseen'; photograph: Shot | null }

const settings = {
  step: 0.01,
  views: 60,
  photographs: 6,
  near: 1.8,
  stands: [0.0035, 0.025],
  least: 10,
  flat: 0.25,
  ends: 0.04,
  wider: 1.4,
  thinner: 0.68,
  run: 4,
  shown: 0.4,
  readings: 2,
}

const quantile = (values: number[], share: number) =>
  [...values].sort((a, b) => a - b)[Math.floor(share * (values.length - 1))]

function relief(seen: Seen, x: number, y: number, z: number, [nx, ny]: [number, number], trace: Trace) {
  const size = z * seen.pixel
  const at = (u: number) => {
    const [px, py] = [Math.round(x + nx * u), Math.round(y + ny * u)]
    if (px < 0 || py < 0 || px >= seen.width || py >= seen.height) return null
    const i = py * seen.width + px
    return seen.z[i] && Math.abs(seen.z[i] - z) < 0.08 ? i : null
  }
  const own = (u: number) => {
    const i = at(u)
    return i !== null && sameStrand(trace.colour, seen.rgba.subarray(4 * i, 4 * i + 3))
  }
  const reach = Math.ceil(0.02 / size) + 1
  let start: number | null = null
  for (let k = 0; k <= reach && start === null; k++) start = own(k) ? k : own(-k) ? -k : null
  if (start === null) return null
  let [low, high] = [start, start]
  while (high - low < 12 && own(high + 1)) high++
  while (high - low < 12 && own(low - 1)) low--
  const depthOf = (from: number, to: number) => {
    const all: number[] = []
    for (let u = from; u <= to; u++) {
      const i = at(u)
      if (i !== null) all.push(seen.z[i])
    }
    return all.length ? quantile(all, 0.5) : null
  }
  const wide = Math.max(1, Math.ceil(0.012 / size))
  const [left, right] = [depthOf(low - 1 - wide, low - 2), depthOf(high + 2, high + 1 + wide)]
  const middle = (low + high) / 2
  const inner = depthOf(Math.floor(middle), Math.ceil(middle))
  if (left === null || right === null || inner === null || Math.abs(left - right) > 0.02 + 0.01 * z)
    return null
  return (left + right) / 2 - inner
}

function stretches(odd: (boolean | null)[]) {
  const found: number[] = []
  let [from, count] = [-1, 0]
  for (let k = 0; k <= odd.length; k++) {
    if (odd[k]) {
      if (from < 0) from = k
      count++
    } else if (odd[k] === false || k === odd.length) {
      if (count >= settings.run) found.push(Math.round((from + k - 1) / 2))
      from = -1
      count = 0
    }
  }
  return found
}

const steady = (values: (number | null)[]) =>
  values.map((_, k) => {
    const near = values.slice(Math.max(0, k - 1), k + 2).flatMap((v) => (v === null ? [] : [v]))
    return near.length ? quantile(near, 0.5) : null
  })

export async function checked(scan: Scan, read: Photographs, trace: Trace): Promise<Trace> {
  if (verdict(trace).status !== 'verified') return trace
  const points = spaced(trace.line, settings.step)
  const across = points.map((_, k) => [
    points[Math.max(0, k - 3)],
    points[Math.min(points.length - 1, k + 3)],
  ])
  const placed = scan.frames.map((f) =>
    points.map((p, k) => {
      const q = depthPixel(f, p)
      if (!q || q.z > settings.near || q.x < 3 || q.y < 3 || q.x > f.width - 4 || q.y > f.height - 4)
        return null
      const [a, b] = across[k].map((e) => depthPixel(f, e))
      const long = a && b ? Math.hypot(b.x - a.x, b.y - a.y) : 0
      return a && b && long > 1 ? { ...q, angle: Math.atan2(b.y - a.y, b.x - a.x) } : null
    }),
  )
  const covers = placed.map((all, n) => ({ n, count: all.filter(Boolean).length })).filter((v) => v.count > 5)
  const reliefs = points.map((): number[] => [])
  const best = points.map(() => ({ z: Infinity, n: -1 }))
  for (const { n } of evenly(covers, settings.views)) {
    const seen = await seenIn(scan, scan.frames[n])
    for (const [k, q] of placed[n].entries()) {
      if (!q) continue
      const i = Math.round(q.y) * seen.width + Math.round(q.x)
      if (!seen.z[i] || seen.z[i] < q.z - 0.04) continue
      if (q.z < best[k].z) best[k] = { z: q.z, n }
      const stands = relief(seen, q.x, q.y, q.z, [-Math.sin(q.angle), Math.cos(q.angle)], trace)
      if (stands !== null) reliefs[k].push(stands)
    }
  }
  const doubts: Doubt[] = []
  const [low, high] = settings.stands
  const inner = (k: number) => Math.min(k, points.length - 1 - k) * settings.step >= settings.ends
  const doubt = (odd: (boolean | null)[], look: Doubt['look']) => {
    for (const k of stretches(odd.map((o, k) => (inner(k) ? o : null)))) {
      if (doubts.some((d) => Math.hypot(...d.at.map((v, j) => v - points[k][j])) < 0.05)) continue
      const { n } = best[k]
      const q = n < 0 ? null : placed[n][k]
      doubts.push({ at: points[k], look, photograph: q ? shotOf(scan, n, q.x, q.y) : null })
    }
  }
  const heights = steady(reliefs.map((r) => (r.length >= settings.readings ? quantile(r, 0.5) : null)))
  const known = heights.flatMap((h) => (h !== null && h > low && h < high ? [h] : []))
  const usual = known.length >= settings.least ? quantile(known, 0.5) : null
  if (usual !== null)
    doubt(
      heights.map((h) => (h === null || h > high ? null : h < settings.flat * usual)),
      'flat',
    )
  const width = steady(await widthsAlong(scan, read, trace, placed, covers))
  const shown = width.filter((w) => w !== null).length / width.length
  if (shown < settings.shown)
    doubts.push({ at: points[points.length >> 1], look: 'unseen', photograph: null })
  doubt(
    width.map((w) => (w === null ? null : w > settings.wider || w < settings.thinner)),
    'width',
  )
  return doubts.length ? { ...trace, doubts } : trace
}

type Placed = ({ x: number; y: number; z: number; angle: number } | null)[]

async function widthsAlong(
  scan: Scan,
  read: Photographs,
  trace: Trace,
  placed: Placed[],
  covers: { n: number; count: number }[],
) {
  const count = placed[0]?.length ?? 0
  const widths = Array.from({ length: count }, (): number[] => [])
  const seenBy = new Array(count).fill(0)
  const taken = new Set<number>()
  const most = Math.min(18, settings.photographs + Math.round(0.04 * count))
  while (taken.size < most) {
    let best = { n: -1, gain: 0 }
    for (const { n } of covers) {
      const f = scan.frames[n]
      if (taken.has(n) || !f.jpegBytes) continue
      let gain = 0
      for (const [k, q] of placed[n].entries()) if (q) gain += 1 / (q.z * q.z) / (1 + 3 * seenBy[k])
      if (gain > best.gain) best = { n, gain }
    }
    if (best.n < 0) break
    taken.add(best.n)
    const f = scan.frames[best.n]
    const image = await read(f).catch(() => null)
    if (!image) continue
    const focal = (f.intrinsics[0] * image.width) / f.imageWidth
    const found = placed[best.n].map((q) =>
      q ? widthAt(image, image.width / f.width, q, focal, trace) : null,
    )
    const sizes = found.flatMap((s) => (s ? [s] : []))
    if (sizes.length < 5) continue
    const usual = quantile(sizes, 0.5)
    for (const [k, s] of found.entries()) {
      if (!s) continue
      seenBy[k]++
      widths[k].push(s / usual)
    }
  }
  return widths.map((v) => (v.length ? quantile(v, 0.5) : null))
}

function widthAt(
  image: Photograph,
  scale: number,
  { x, y, z, angle }: { x: number; y: number; z: number; angle: number },
  focal: number,
  trace: Trace,
) {
  const [px, py] = [x * scale, y * scale]
  const reach = Math.round(Math.min(40, 4 + (0.02 * focal) / z))
  const all = [0.004, 0.007, 0.012].flatMap((metres) =>
    strandsNear(image, px, py, angle, reach, {
      colour: trace.colour,
      width: Math.max(2.4, (metres * focal) / z),
    }),
  )
  const [s] = all.filter((one) => lightRatio(one.colour, trace.colour) < 2).sort((a, b) => b.score - a.score)
  return s ? (s.width * z) / focal : null
}
