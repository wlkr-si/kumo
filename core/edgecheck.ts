import { project, type PerspectiveCamera } from './camera.ts'
import type { XYZ } from './capture.ts'
import { type WalkFrame, worldPoint } from './walkframes.ts'

function gradient({ grey: g, width: w }: WalkFrame, i: number) {
  const a = g[i + 2 + 2 * w] - g[i - 2 - 2 * w]
  const b = g[i + 2 - 2 * w] - g[i - 2 + 2 * w]
  const x = (a + b + 2 * (g[i + 2] - g[i - 2])) / 8
  const y = (a - b + 2 * (g[i + 2 * w] - g[i - 2 * w])) / 8
  return { x, y, size: Math.hypot(x, y) }
}

export function checkEdges(from: WalkFrame, to: WalkFrame, change: XYZ | ((point: XYZ) => XYZ)) {
  const { pose, width, height, lens: intrinsics } = to
  const camera: PerspectiveCamera = {
    kind: 'perspective',
    pose,
    width,
    height,
    intrinsics,
    near: 0.15,
    far: 5,
  }
  const locate = (point: XYZ) => {
    const pixel = project(camera, point)
    if (!pixel?.inside) return null
    const x = Math.round(pixel.x),
      y = Math.round(pixel.y)
    if (x < 2 || y < 2 || x + 2 >= width || y + 2 >= height) return null
    const i = y * width + x
    return to.depth[i] ? { i, gap: Math.abs(to.depth[i] - pixel.depth) } : null
  }
  const tiles = new Int32Array(12 * 12)
  let samples = 0,
    agreedBefore = 0,
    agreedAfter = 0,
    opposing = 0
  for (let y = 2; y + 2 < from.height; y++)
    for (let x = 2; x + 2 < from.width; x++) {
      const i = y * from.width + x
      if (!from.depth[i]) continue
      const a = gradient(from, i)
      if (a.size < 6) continue
      const p = worldPoint(from, x, y)
      const old = locate(p)
      if (!old) continue
      const next = locate(
        typeof change === 'function' ? change(p) : [p[0] + change[0], p[1] + change[1], p[2] + change[2]],
      )
      if (!next) continue
      samples++
      const match = (target: typeof old) => {
        if (target.gap > 0.045) return 0
        const b = gradient(to, target.i)
        if (b.size < 4) return 0
        const dot = (a.x * b.x + a.y * b.y) / (a.size * b.size)
        if (dot < -0.65) return -1
        return Number(dot > 0.65 && Math.abs(from.grey[i] - to.grey[target.i]) <= 25)
      }
      const before = Number(match(old) > 0)
      const result = match(next)
      const after = Number(result > 0)
      if (result < 0) opposing++
      agreedBefore += before
      agreedAfter += after
      tiles[Math.floor((12 * y) / from.height) * 12 + Math.floor((12 * x) / from.width)] += after - before
    }
  let improved = 0,
    worsened = 0
  const rows = new Set<number>(),
    columns = new Set<number>()
  for (const [i, gain] of tiles.entries()) {
    if (gain >= 4) {
      improved++
      rows.add(Math.floor(i / 12))
      columns.add(i % 12)
    }
    if (gain <= -4) worsened++
  }
  return {
    samples,
    agreedBefore,
    agreedAfter,
    improved,
    worsened,
    opposing,
    rows: rows.size,
    columns: columns.size,
  }
}

export function supportsShift(counts: ReturnType<typeof checkEdges>) {
  const { samples, agreedAfter, agreedBefore, improved, worsened } = counts
  return (
    samples >= 160 &&
    agreedAfter >= Math.max(80, 0.12 * samples, 1.6 * agreedBefore) &&
    agreedAfter >= 2 * counts.opposing &&
    counts.rows >= 4 &&
    counts.columns >= 4 &&
    improved >= 8 &&
    improved >= 4 * worsened
  )
}
