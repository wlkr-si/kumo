import { type Frame, type Scan, observations, requireValue, unproject } from './capture.ts'

type Grid = Awaited<ReturnType<typeof observations>>
type Filter = { confidence: number; near: number; far: number; pixelStep: number }

class Residuals {
  bins = new Map<number, number>()
  samples = 0
  add(metres: number) {
    const tick = Math.round(10000 * Math.abs(metres))
    this.bins.set(tick, (this.bins.get(tick) ?? 0) + 1)
    this.samples++
  }
  summary() {
    const sorted = Array.from(this.bins.keys()).sort((a, b) => a - b)
    const percentile = (fraction: number) => {
      let remaining = Math.ceil(this.samples * fraction)
      for (const tick of sorted) {
        remaining -= this.bins.get(tick) ?? 0
        if (remaining <= 0) return tick / 10
      }
      return null
    }
    return { compared: this.samples, medianMm: percentile(0.5), p90Mm: percentile(0.9) }
  }
}

function depthAt(grid: Grid, i: number, filter: Filter) {
  const c = grid.confidence[i]
  if (c < filter.confidence || c > 2) return 0
  const z = grid.depth.getFloat32(i * 4, true)
  return z >= filter.near && z <= filter.far ? z : 0
}

function compare(a: Frame, from: Grid, b: Frame, to: Grid, filter: Filter, all: Residuals) {
  const m = b.pose
  const [fx, fy, cx, cy] = b.intrinsics
  const errors = new Residuals()
  let eligible = 0,
    inView = 0
  for (let y = 0; y < a.height; y += filter.pixelStep) {
    for (let x = 0; x < a.width; x += filter.pixelStep) {
      const d = depthAt(from, y * a.width + x, filter)
      if (!d) continue
      eligible++
      const p = unproject(a, x, y, d)
      const dx = p[0] - m[12],
        dy = p[1] - m[13],
        dz = p[2] - m[14]
      const z = -(dx * m[8] + dy * m[9] + dz * m[10])
      if (z <= 0) continue
      const u = Math.round(((cx + ((dx * m[0] + dy * m[1] + dz * m[2]) * fx) / z) * b.width) / b.imageWidth)
      const v = Math.round(((cy - ((dx * m[4] + dy * m[5] + dz * m[6]) * fy) / z) * b.height) / b.imageHeight)
      if (u < 0 || v < 0 || u >= b.width || v >= b.height) continue
      inView++
      const actual = depthAt(to, v * b.width + u, filter)
      if (!actual) continue
      errors.add(actual - z)
      all.add(actual - z)
    }
  }
  return { eligible, inView, ...errors.summary() }
}

export async function quality(scan: Scan, filter: Filter) {
  requireValue(scan.frames.length >= 2, 'At least two complete depth frames are needed to compare views.')
  requireValue(
    [0, 1, 2].includes(filter.confidence) &&
      filter.near >= 0 &&
      filter.near < filter.far &&
      Number.isInteger(filter.pixelStep) &&
      filter.pixelStep >= 1 &&
      filter.pixelStep <= 128,
    'Check the depth filters.',
  )
  const residuals = new Residuals()
  const pairs = []
  let first = await observations(scan, scan.frames[0], false)
  let eligible = 0,
    inView = 0
  for (let i = 1; i < scan.frames.length; i++) {
    const a = scan.frames[i - 1],
      b = scan.frames[i]
    const second = await observations(scan, b, false)
    const stats = compare(a, first, b, second, filter, residuals)
    inView += stats.inView
    eligible += stats.eligible
    pairs.push({ from: i - 1, to: i, seconds: +(b.time - a.time).toFixed(4), ...stats })
    first = second
  }
  return {
    method:
      'Absolute axial depth difference at nearest pixel in next frame. Includes occlusions, motion and pose error. Not ground truth.',
    filters: filter,
    eligible,
    inView,
    comparableFraction: eligible ? +(residuals.samples / eligible).toFixed(5) : null,
    ...residuals.summary(),
    pairs,
  }
}
