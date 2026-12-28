import { transform, type XYZ } from './capture.ts'
import { solve } from './linear.ts'
import { patches, rotate } from './overlap.ts'
import { multiply, turned } from './places.ts'
import { cells, surfaceGrid } from './surfacegrid.ts'
import type { DepthFrame } from './walkframes.ts'

type Patch = ReturnType<typeof patches>[number]
type Grid = ReturnType<typeof grid>
const dot = (u: XYZ, v: XYZ) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2]

export function roomSamples(frames: DepthFrame[], centre: XYZ, radius: number) {
  const samples: Patch[] = []
  for (const f of frames) {
    for (const hit of patches(f, 15)) {
      const p = hit.point
      if ((p[0] - centre[0]) ** 2 + (p[1] - centre[1]) ** 2 + (p[2] - centre[2]) ** 2 < radius * radius)
        samples.push(hit)
    }
  }
  return samples
}

function grid(samples: Patch[], size: number) {
  const found = cells(Math.max(1, samples.length))
  const bins: Patch[] = []
  const count = new Uint32Array(samples.length)
  for (const { point, n } of samples) {
    const x = Math.floor(point[0] / size),
      y = Math.floor(point[1] / size),
      z = Math.floor(point[2] / size)
    let i = found.find(x, y, z)
    if (i < 0) {
      i = bins.length
      found.add(x, y, z, i)
      bins.push({ point: [0, 0, 0], n: [0, 0, 0] })
    }
    count[i]++
    for (let k = 0; k < 3; k++) {
      bins[i].point[k] += point[k]
      bins[i].n[k] += n[k]
    }
  }
  const points: Patch[] = []
  for (const [i, p] of bins.entries()) {
    const length = Math.hypot(...p.n)
    if (length < 0.9 * count[i]) continue
    for (let k = 0; k < 3; k++) {
      p.point[k] /= count[i]
      p.n[k] /= length
    }
    points.push(p)
  }
  const idx = surfaceGrid(Float32Array.from(points.flatMap((p) => p.point)), size, true)
  const ids = new Int32Array(27)
  return (p: XYZ, n: XYZ) => {
    const count = idx.near(Math.floor(p[0] / size), Math.floor(p[1] / size), Math.floor(p[2] / size), ids)
    let gap = size * size
    let closest: Patch | undefined
    for (let i = 0; i < count; i++) {
      const q = points[ids[i]]
      const d = (p[0] - q.point[0]) ** 2 + (p[1] - q.point[1]) ** 2 + (p[2] - q.point[2]) ** 2
      if (d < gap && dot(n, q.n) > 0.88) {
        gap = d
        closest = q
      }
    }
    return closest
  }
}

function step(samples: Patch[], near: Grid, origin: XYZ, pose: number[], scale: number) {
  const a = Array.from({ length: 4 }, () => [0, 0, 0, 0])
  const b = [0, 0, 0, 0]
  let weight = 0,
    matches = 0
  for (const hit of samples) {
    const p = transform(pose, ...hit.point)
    const q = near(p, rotate(pose, hit.n))
    if (!q) continue
    const gap = dot(q.point, q.n) - dot(p, q.n)
    const w = 1 / (1 + (gap / scale) ** 2)
    const [x, y, z] = q.n
    const j = [x, y, z, x * (p[2] - origin[2]) - z * (p[0] - origin[0])]
    for (let k = 0; k < 4; k++) {
      const t = j[k] * w
      for (let l = 0; l < 4; l++) a[k][l] += t * j[l]
      b[k] += t * gap
    }
    matches++
    weight += w
  }
  if (matches < 80 || weight < 0.05 * samples.length) return null
  const least = Math.max(
    ...a.map(
      (_, i) =>
        solve(
          a,
          a.map((_, j) => (i === j ? 1 : 0)),
        )?.[i] ?? Infinity,
    ),
  )
  const condition = 1 / (least * weight)
  for (let i = 0; i < 4; i++) a[i][i] += 0.003 * weight
  const delta = solve(a, b)
  if (!delta?.every(Number.isFinite) || Math.abs(delta[3]) > 0.08) return null
  const correction = turned((delta[3] * 180) / Math.PI, [0, 0, 0])
  const dest = rotate(correction, origin)
  for (let i = 0; i < 3; i++) correction[i + 12] = origin[i] + delta[i] - dest[i]
  return { pose: multiply(correction, pose), matches, condition }
}

export function roomFit(reference: Patch[], centre: XYZ) {
  const coarse = grid(reference, 0.15)
  const fine = grid(reference, 0.072)
  return (samples: Patch[]) => {
    let state = { pose: turned(0, [0, 0, 0]), matches: 0, condition: 0 }
    for (let i = 0; i < 10; i++) {
      const next = step(samples, i < 5 ? coarse : fine, centre, state.pose, i < 5 ? 0.047 : 0.019)
      if (!next) return null
      state = next
    }
    const { pose } = state
    const yawDegrees = (Math.atan2(pose[8], pose[0]) * 180) / Math.PI
    const at = transform(pose, ...centre)
    const metresAtCentre = Math.hypot(at[0] - centre[0], at[1] - centre[1], at[2] - centre[2])
    if (
      Math.abs(yawDegrees) > 3 ||
      metresAtCentre > 0.2 ||
      Math.abs(pose[13]) > 0.13 ||
      state.condition < 0.012
    )
      return null
    return { ...state, yawDegrees, metresAtCentre }
  }
}
