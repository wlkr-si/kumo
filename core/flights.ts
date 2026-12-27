import type { XYZ } from './capture.ts'
import { turned } from './places.ts'
import { type FlightFit, repeatedDetail, walkAxes, type WalkFrame, worldPoint } from './walkframes.ts'

type Point = { x: number; y: number; z: number }
type Cell = Point & { key: number; hits: number; frames: number[] }
type Tread = Point & { angle: number; width: number; frames: number[] }
type Pair = { a: Tread; b: Tread }

const cache = new WeakMap<WalkFrame[], Tread[]>()
const stride = 65536
const minimumSteps = 6

function surfaces(frames: WalkFrame[]) {
  const cells = new Map<number, Cell>()
  const axes = walkAxes(frames.find((f) => !f.held)?.pose)
  for (const f of frames) {
    if (f.held) continue
    const {
      width,
      height,
      depth,
      pose,
      lens: [fx, fy, cx, cy],
    } = f
    const r = Math.max(1, Math.round(Math.max(width, height) / 64))
    for (let v = r; v < height - r; v += r)
      for (let u = r; u < width - r; u += r) {
        const j = v * width + u
        const d = depth[j]
        if (!d || d > 3.5 || !depth[j - r] || !depth[j + r] || !depth[j - r * width] || !depth[j + r * width])
          continue
        const a = (depth[j + r] - depth[j - r]) / (2 * r)
        const b = (depth[j + r * width] - depth[j - r * width]) / (2 * r)
        const nx = a * fx,
          ny = -b * fy,
          nz = d + a * (u - cx) + b * (v - cy)
        const up = pose[1] * nx + pose[5] * ny + pose[9] * nz
        if (up <= 0 || up * up < 0.95 ** 2 * (nx * nx + ny * ny + nz * nz)) continue
        const [x, y, z] = worldPoint(f, u, v)
        if (y > pose[13] - 0.3) continue
        const [column, h, row] = axes(x, y, z)
        const key =
          (Math.round(row / 0.05) * stride + Math.round(column / 0.05)) * stride + Math.round(h / 0.04)
        let c = cells.get(key)
        if (!c) {
          c = { x: 0, y: 0, z: 0, key, hits: 0, frames: [] }
          cells.set(key, c)
        }
        c.hits++
        c.x += (x - c.x) / c.hits
        c.y += (y - c.y) / c.hits
        c.z += (z - c.z) / c.hits
        if (c.frames.at(-1) !== f.index) c.frames.push(f.index)
      }
  }
  return cells
}

function run(a: Tread, b: Tread) {
  return Math.cos(a.angle) * (b.z - a.z) - Math.sin(a.angle) * (b.x - a.x)
}

function adjacent(a: Tread, b: Tread) {
  const rise = Math.abs(a.y - b.y)
  if (rise < 0.11 || rise > 0.25 || Math.abs(Math.sin(a.angle - b.angle)) > 0.25) return false
  const step = Math.abs(run(a, b))
  return step > 0.14 && step < 0.42 && Math.hypot(b.x - a.x, b.z - a.z) < 0.5
}

function treads(frames: WalkFrame[]) {
  const known = cache.get(frames)
  if (known) return known
  const cells = surfaces(frames)
  const levels: Tread[] = []
  for (const seed of [...cells.values()].sort((a, b) => b.hits - a.hits || a.key - b.key)) {
    if (!cells.delete(seed.key)) continue
    const group = [seed]
    for (const c of group)
      for (let i = -1; i <= 1; i++)
        for (let j = -1; j <= 1; j++)
          for (let k = -1; k <= 1; k++) {
            const near = cells.get(c.key + (i * stride + j) * stride + k)
            if (near && Math.abs(near.y - seed.y) < 0.04) {
              group.push(near)
              cells.delete(near.key)
            }
          }
    const n = group.length
    if (n < 15 || n > 1000) continue
    const mean = (key: keyof Point) => group.reduce((s, c) => s + c[key], 0) / n
    const x = mean('x'),
      y = mean('y'),
      z = mean('z')
    let xx = 0,
      zz = 0,
      xz = 0
    for (const c of group) {
      xx += (c.x - x) ** 2
      zz += (c.z - z) ** 2
      xz += (c.x - x) * (c.z - z)
    }
    const spread = Math.hypot(2 * xz, xx - zz)
    const width = Math.sqrt((6 * (xx + zz + spread)) / n)
    const depth = Math.sqrt((6 * (xx + zz - spread)) / n)
    if (!(depth > 0.07 && depth < 0.42 && width > Math.max(0.5, 1.8 * depth) && width < 2)) continue
    const angle = Math.atan2(2 * xz, xx - zz) / 2
    levels.push({ x, y, z, width, angle, frames: [...new Set(group.flatMap((c) => c.frames))] })
  }
  const result: Tread[] = []
  for (const a of levels) {
    const b = levels.find((other) => adjacent(a, other))
    if (!b) continue
    result.push({ ...a, angle: a.angle + (run(a, b) * (b.y - a.y) < 0 ? Math.PI : 0) })
  }
  cache.set(frames, result)
  return result
}

function fit(pairs: Pair[]) {
  const mean = (side: keyof Pair, k: keyof Point) =>
    pairs.reduce((sum, p) => sum + p[side][k], 0) / pairs.length
  const ax = mean('a', 'x'),
    az = mean('a', 'z'),
    bx = mean('b', 'x'),
    bz = mean('b', 'z')
  let dot = 0,
    cross = 0
  for (const { a, b } of pairs) {
    dot += (a.x - ax) * (b.x - bx) + (a.z - az) * (b.z - bz)
    cross += (a.z - az) * (b.x - bx) - (a.x - ax) * (b.z - bz)
  }
  return { ax, az, bx, bz, y: mean('b', 'y') - mean('a', 'y'), yaw: Math.atan2(cross, dot) }
}

type Pose = ReturnType<typeof fit>

function matches(pool: Pair[], { ax, az, bx, bz, y, yaw }: Pose) {
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  const close: (Pair & { cost: number })[] = []
  for (const { a, b } of pool) {
    const dy = a.y + y - b.y
    if (Math.abs(dy) > 0.05) continue
    const dx = c * (a.x - ax) + s * (a.z - az) + bx - b.x
    const dz = c * (a.z - az) - s * (a.x - ax) + bz - b.z
    if (dx * dx + dz * dz > 0.25 ** 2) continue
    const facing = Math.cos(a.angle - b.angle - yaw)
    if (facing < 0.97) continue
    close.push({ a, b, cost: dx * dx + dz * dz + 16 * dy * dy + 0.2 * (1 - facing) })
  }
  const kept: typeof close = []
  for (const p of close.sort((a, b) => a.cost - b.cost))
    if (!kept.some((q) => Math.abs(p.a.y - q.a.y) < 0.09 || Math.abs(p.b.y - q.b.y) < 0.09)) kept.push(p)
  return kept
}

function staircase(steps: Tread[]) {
  if (steps[steps.length - 1].y - steps[0].y < 0.8) return false
  const links: Tread[] = []
  const runs: Tread[] = []
  for (let i = 1; i < steps.length; i++) {
    const a = steps[i - 1],
      b = steps[i]
    const rise = b.y - a.y
    if (rise > 1.2 || Math.hypot(a.x - b.x, a.z - b.z) > 3 * rise + 0.6) return false
    if (!adjacent(a, b) || run(a, b) <= 0) continue
    links.push(a)
    if (i > 1 && adjacent(a, steps[i - 2]) && run(a, steps[i - 2]) < 0) runs.push(a)
  }
  return runs.some((p) => links.some((q) => Math.cos(p.angle - q.angle) < 0.65))
}

export function flightFits(from: WalkFrame[], to: WalkFrame[]): FlightFit[] {
  const left = treads(from)
  if (left.length < minimumSteps || left.length > 64) return []
  const right = treads(to)
  if (right.length < minimumSteps || right.length > 64) return []
  const pool = left.flatMap((a) =>
    right.filter((b) => Math.abs(a.width - b.width) < 0.4).map((b) => ({ a, b })),
  )
  const candidates: { pairs: Pair[]; pose: Pose; error: number }[] = []
  for (const { a, b } of pool) {
    const yaw = a.angle - b.angle
    let pairs = matches(pool, { ax: a.x, az: a.z, bx: b.x, bz: b.z, y: b.y - a.y, yaw })
    if (pairs.length < minimumSteps - 1) continue
    for (let i = 0; i < 2 && pairs.length >= minimumSteps - 1; i++) pairs = matches(pool, fit(pairs))
    pairs = pairs.filter((p) => pairs.some((q) => adjacent(p.a, q.a) && adjacent(p.b, q.b)))
    if (pairs.length < minimumSteps) continue
    pairs.sort((p, q) => p.a.y - q.a.y)
    if (!staircase(pairs.map((p) => p.a)) || !staircase(pairs.map((p) => p.b))) continue
    const pose = fit(pairs)
    const verified = matches(pairs, pose)
    if (verified.length !== pairs.length) continue
    const error = verified.reduce((s, p) => s + p.cost, 0) / pairs.length
    if (error < 0.12 ** 2) candidates.push({ pairs, pose, error })
  }
  const results: FlightFit[] = []
  for (const { pairs, pose } of candidates.sort(
    (a, b) => b.pairs.length - a.pairs.length || a.error - b.error,
  )) {
    const { ax, az, bx, bz, y, yaw } = pose
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    if (
      results.some(
        ({ transform: m }) =>
          Math.abs(m[13] - y) < 0.08 &&
          Math.hypot(m[0] - c, m[8] - s) <= 0.05 &&
          Math.hypot(m[0] * ax + m[8] * az + m[12] - bx, m[0] * az - m[8] * ax + m[14] - bz) < 0.12,
      )
    )
      continue
    const transform = turned((yaw * 180) / Math.PI, [bx - c * ax - s * az, y, bz - c * az + s * ax])
    const frames = (side: keyof Pair) =>
      [...new Set(pairs.flatMap((p) => p[side].frames))].sort((a, b) => a - b)
    const a = frames('a'),
      b = frames('b')
    if (a.length < 2 || b.length < 2) continue
    if (results.length >= 8) repeatedDetail()
    const point = ({ x, y, z }: Point): XYZ => [x, y, z]
    results.push({ transform, treads: pairs.map(({ a, b }) => ({ a: point(a), b: point(b) })) })
  }
  return results
}
