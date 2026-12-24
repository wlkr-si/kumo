import type { Scan, XYZ } from './capture.ts'
import type { PlanAnswer } from './drawplan.ts'
import { surface } from './geometry.ts'

type Measured = PlanAnswer['measurements'][number]
type Shape = Awaited<ReturnType<typeof surface>>

const wallGap = 0.35
const slack = 0.05

export function spoken({ metres, low, high, atLeast, atMost }: Measured) {
  const least = Math.floor(low * 100 + 1e-6) / 100
  if (atLeast || high === null) return { words: 'at least', size: least.toFixed(2), range: null }
  const range = `${low.toFixed(2)} to ${high.toFixed(2)}`
  return { words: atMost ? 'up to' : '', size: metres.toFixed(2), range }
}

function firstHit({ positions, indices }: Shape, from: XYZ, way: XYZ, reach: number): XYZ | null {
  const cross = (a: XYZ, b: XYZ): XYZ => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ]
  const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const corner = (i: number): XYZ => {
    const at = 3 * indices[i]
    return [positions[at], positions[at + 1], positions[at + 2]]
  }
  const less = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
  let nearest = reach
  let found = false
  for (let i = 0; i < indices.length; i += 3) {
    const a = corner(i)
    const u = less(corner(i + 1), a)
    const v = less(corner(i + 2), a)
    const p = cross(way, v)
    const scale = dot(u, p)
    if (Math.abs(scale) < 1e-12) continue
    const s = less(from, a)
    const x = dot(s, p) / scale
    if (x < 0 || x > 1) continue
    const q = cross(s, u)
    const y = dot(way, q) / scale
    if (y < 0 || x + y > 1) continue
    const t = dot(v, q) / scale
    if (t < 0 || t > nearest) continue
    nearest = t
    found = true
  }
  return found ? [from[0] + way[0] * nearest, from[1] + way[1] * nearest, from[2] + way[2] * nearest] : null
}

export async function briefPlan(plan: PlanAnswer, scan: Scan) {
  const { camera, heights, floor, issues, unlabelled, reference } = plan
  const shape = scan.meshes.length ? await surface(scan) : null
  const middle = (ends: number[][]) =>
    [0, 1].map((k) => ends.reduce((sum, end) => sum + end[k], 0) / ends.length)
  const landmark = (from: XYZ, way: XYZ, reach: number) => {
    const hit = shape && firstHit(shape, from, way, reach)
    if (!hit) return { point: null, inPlan: null }
    return {
      point: hit.map((v) => Number(v.toFixed(3)) + 0),
      inPlan: [hit[0] - camera.origin[0], hit[2] - camera.origin[1]].map((v) =>
        Math.round(v * camera.pixelsPerMetre),
      ),
    }
  }
  const facing = new Map(plan.walls.map((wall) => [wall.id, wall.facing]))
  const onWall = (wall: string, ends: number[][], low: number | null, high: number | null) => {
    const [x, z] = middle(ends)
    const [a, b] = facing.get(wall) ?? [0, 0]
    if (low === null || high === null || !(a || b)) return { point: null, inPlan: null }
    return landmark([x + a * wallGap, (low + high) / 2, z + b * wallGap], [-a, 0, -b], wallGap + 2 * slack)
  }
  const onTop = (corners: number[][], bottom: number | null, top: number | null) => {
    const [x, z] = middle(corners)
    if (top === null) return { point: null, inPlan: null }
    return landmark([x, top + slack, z], [0, -1, 0], top - (bottom ?? 0) + 2 * slack)
  }
  return {
    recordingId: plan.recordingId,
    units: plan.units,
    measurements: plan.measurements.map((m) => {
      const { words, size, range } = spoken(m)
      const say = `${words} ${size} m${range ? `, likely ${range} m` : ''}`.trim()
      return { id: m.id, say, how: m.how, frames: m.source.frames?.best.map((f) => f.index) }
    }),
    walls: plan.walls.map(({ id, from, to, parts, seenHeights }) => ({
      id,
      from,
      to,
      parts: parts.map((p) => p.status),
      ...onWall(id, [from.at, to.at], seenHeights?.[0] ?? null, seenHeights?.[1] ?? null),
    })),
    openings: plan.openings.map(({ id, kind, wall, from, to, bottom, top, ...rest }) => ({
      id,
      kind,
      wall,
      bottom,
      top,
      ...('walked' in rest ? { walked: rest.walked } : {}),
      ...onWall(wall, [from, to], bottom, top),
    })),
    things: [...plan.furniture, ...plan.items].map(({ id, kind, corners, sides, bottom, top, ...rest }) => ({
      id,
      kind,
      ...('on' in rest ? { on: rest.on } : {}),
      sides,
      ...onTop(corners, bottom, top),
    })),
    heights,
    floor,
    issues,
    unlabelled,
    reference,
  }
}
