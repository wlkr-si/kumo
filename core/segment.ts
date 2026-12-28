import type { XYZ } from './capture.ts'
import type { View } from './home.ts'
import { type Flat, type Grid, planCell } from './plan.ts'

type Votes = { met: number; past: number }
type Cut = { at: number } | { at: number; votes: Votes; met: number; past: number }

export class Segment {
  private readonly heights: Votes[] = []
  private readonly cuts: Cut[] = [{ at: 0 }, { at: 1 }]
  readonly from: Flat
  readonly to: Flat

  constructor(from: Flat, to: Flat) {
    this.from = from
    this.to = to
  }

  private cut(t: number) {
    if (t > 0 && t < 1) this.cuts.push({ at: t })
  }

  grid(grid: Grid) {
    for (const axis of [0, 1]) {
      const x = this.from[axis]
      const y = this.to[axis]
      const origin = axis ? grid.z : grid.x
      const first = Math.floor((Math.min(x, y) - origin) / planCell)
      const last = Math.floor((Math.max(x, y) - origin) / planCell)
      for (let n = first + 1; n <= last; n++) this.cut((origin + n * planCell - x) / (y - x))
    }
  }

  within(radius: number, a: Flat, b = a) {
    const [x, z] = this.from
    const dx = this.to[0] - x,
      dz = this.to[1] - z
    const length2 = dx * dx + dz * dz
    if (!length2) return
    const circle = ([px, pz]: Flat) => {
      const u = px - x,
        v = pz - z
      const t = (u * dx + v * dz) / length2
      const square = radius * radius - (u * u + v * v) + length2 * t * t
      if (square < 0) return
      const delta = Math.sqrt(square / length2)
      this.cut(t - delta)
      this.cut(t + delta)
    }
    circle(a)
    if (a === b) return
    circle(b)
    const nx = a[1] - b[1],
      nz = b[0] - a[0]
    const rate = dx * nx + dz * nz
    if (!rate) return
    const centre = (a[0] - x) * nx + (a[1] - z) * nz
    const limit = radius * Math.hypot(nx, nz)
    this.cut((centre + limit) / rate)
    this.cut((centre - limit) / rate)
  }

  depth(views: View[], from: XYZ, to: XYZ, nearest: number, margin: number) {
    const votes = { met: 0, past: 0 }
    this.heights.push(votes)
    for (const view of views) voteBreaks(view, from, to, nearest, margin, this.cuts, votes)
    return votes
  }

  firstHit(blocked: (point: Flat) => boolean) {
    const [x, z] = this.from
    const dx = this.to[0] - x,
      dz = this.to[1] - z
    for (const height of this.heights) {
      height.met = 0
      height.past = 0
    }
    this.cuts.sort((a, b) => a.at - b.at)
    for (let i = 1; i < this.cuts.length; i++) {
      const cut = this.cuts[i - 1]
      const low = cut.at,
        high = this.cuts[i].at
      if ('votes' in cut) {
        cut.votes.met += cut.met
        cut.votes.past += cut.past
      }
      if (high - low < 1e-9) continue
      const t = (low + high) / 2
      const spot: Flat = [x + dx * t, z + dz * t]
      if (blocked(spot)) return spot
    }
  }
}

function voteBreaks(
  { pose, lens, width, height, depth }: View,
  from: XYZ,
  to: XYZ,
  nearest: number,
  margin: number,
  cuts: Cut[],
  votes: Votes,
) {
  const dx = from[0] - pose[12],
    dy = from[1] - pose[13],
    dz = from[2] - pose[14]
  const vx = to[0] - from[0],
    vy = to[1] - from[1],
    vz = to[2] - from[2]
  const k = -(dx * pose[8] + dy * pose[9] + dz * pose[10])
  const rate = -(vx * pose[8] + vy * pose[9] + vz * pose[10])
  if (Math.max(k, k + rate) < nearest) return
  const low = k < nearest ? (nearest - k) / rate : 0
  const high = k + rate < nearest ? (nearest - k) / rate : 1
  if (low >= high) return
  const x = lens[0] * (dx * pose[0] + dy * pose[1] + dz * pose[2])
  const u = lens[0] * (vx * pose[0] + vy * pose[1] + vz * pose[2])
  const y = -lens[1] * (dx * pose[4] + dy * pose[5] + dz * pose[6])
  const v = -lens[1] * (vx * pose[4] + vy * pose[5] + vz * pose[6])
  const cx = lens[2] + 0.5,
    cy = lens[3] + 0.5
  const start = 1 / (k + rate * low),
    end = 1 / (k + rate * high)
  const px = cx + (x + u * low) * start,
    qx = cx + (x + u * high) * end
  const py = cy + (y + v * low) * start,
    qy = cy + (y + v * high) * end
  const x0 = Math.min(px, qx),
    x1 = Math.max(px, qx)
  const y0 = Math.min(py, qy),
    y1 = Math.max(py, qy)
  if (x1 < 0 || x0 >= width || y1 < 0 || y0 >= height) return
  const borders = [low, high]
  const pixels = (a: number, b: number, limit: number, c: number, p: number, speed: number) => {
    for (let i = Math.max(0, Math.ceil(a)); i <= Math.min(limit, b); i++) {
      const t = ((i - c) * k - p) / (speed - (i - c) * rate)
      if (t > low && t < high) borders.push(t)
    }
  }
  pixels(x0, x1, width, cx, x, u)
  pixels(y0, y1, height, cy, y, v)
  borders.sort((a, b) => a - b)
  let previous = 0
  const change = (at: number, status: number) => {
    if (previous === status) return
    cuts.push({
      at,
      votes,
      met: Number(status === 1) - Number(previous === 1),
      past: Number(status === 2) - Number(previous === 2),
    })
    previous = status
  }
  for (let n = 1; n < borders.length; n++) {
    const a = borders[n - 1],
      b = borders[n]
    if (b <= a) continue
    const t = (a + b) / 2
    const z = k + rate * t
    const i = Math.floor(cx + (x + u * t) / z),
      j = Math.floor(cy + (y + v * t) / z)
    const d = i < 0 || j < 0 || i >= width || j >= height ? 0 : depth[j * width + i]
    if (!d) {
      change(a, 0)
      continue
    }
    const near = (d - margin - k) / rate,
      far = (d + margin - k) / rate
    const start = rate < 0 ? far : near,
      end = rate < 0 ? near : far
    const begins = start > a && start < b
    const ends = end > a && end < b
    if (begins || ends) {
      change(a, begins ? (rate > 0 ? 2 : 0) : 1)
      if (begins) change(start, 1)
      if (ends) change(end, rate > 0 ? 0 : 2)
    } else change(a, d > z + margin ? 2 : d > z - margin ? 1 : 0)
  }
  if (high < 1) change(high, 0)
}
