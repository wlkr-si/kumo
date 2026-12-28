import { jump } from './depthcheck.ts'
import type { Mesh } from './fusion.ts'
import { faceNormals } from './geometry.ts'
import { surfaceTolerance } from './volume.ts'
import { directions, project, regions, screen, type VertexBatch } from './witness.ts'

type Frame = VertexBatch['frames'][number] & { highConfidence: Uint8Array }
export type ShapeBatch = {
  positions: Float32Array
  normals: Float32Array
  frames: Frame[]
  step: number
}
export type ShapeWorkers = { count: number; offsets: (part: ShapeBatch) => Promise<Float32Array> }

const allowance = 1.4
const limitFor = (step: number) => step / 4

function slope(a: number, depth: number, b: number) {
  if (a && b && Math.abs(a + b - 2 * depth) < 0.025 + 0.2 * Math.abs(a - b)) return (b - a) * 0.5
  if (a && Math.abs(a - depth) < 0.03) return depth - a
  if (b && Math.abs(b - depth) < 0.03) return b - depth
  return 0
}

export function offsets({ positions: p, normals, frames, step }: ShapeBatch) {
  const n = p.length / 3
  const bins = regions(p)
  const sum = new Float64Array(n)
  const weight = new Float64Array(n)
  const count = new Uint16Array(n)
  const edgeSum = new Float64Array(n)
  const edgeWeight = new Float64Array(n)
  const edges = new Uint16Array(n)
  for (const f of frames) {
    const { pose: m, width: w, height: h, depth: d, highConfidence } = f
    project(
      p,
      bins,
      f,
      (i, range, u, v, depth) => {
        const gap = depth - range
        if (Math.abs(gap) > Math.min(0.1, allowance * surfaceTolerance(step, range))) return
        const j = 3 * i
        const x = m[12] - p[j],
          y = m[13] - p[j + 1],
          z = m[14] - p[j + 2]
        const dot = normals[j] * x + normals[j + 1] * y + normals[j + 2] * z
        if (dot < 0.08 * Math.sqrt(x * x + y * y + z * z)) return
        const col = Math.floor(u + 0.5),
          row = Math.floor(v + 0.5)
        const k = row * w + col
        const l = col ? d[k - 1] : 0,
          r = col + 1 < w ? d[k + 1] : 0
        const t = row ? d[k - w] : 0,
          b = row + 1 < h ? d[k + w] : 0
        const boundary = jump(l, depth) || jump(r, depth) || jump(t, depth) || jump(b, depth)
        const error = gap + (u - col) * slope(l, depth, r) + (v - row) * slope(t, depth, b)
        const gradient = Math.min(3, range / dot)
        const strong = highConfidence[k >> 3] & (1 << (k & 7))
        const value = ((strong ? 2 : 1) * gradient) / (range * range)
        if (boundary) {
          edgeSum[i] -= value * error
          edgeWeight[i] += value * gradient
          edges[i]++
        }
        sum[i] -= value * error
        weight[i] += value * gradient
        count[i]++
      },
      step,
      false,
      allowance,
    )
  }
  const shift = new Float32Array(n)
  const limit = limitFor(step)
  for (let i = 0; i < n; i++) {
    if (count[i] < 2) continue
    const extra = edges[i] >= 8 ? 15 : 0
    const correction = (sum[i] + extra * edgeSum[i]) / (weight[i] + extra * edgeWeight[i])
    shift[i] = Math.max(-limit, Math.min(limit, 0.6 * correction))
  }
  return shift
}

function displace(mesh: Mesh, faces: Float32Array, normals: Float32Array, shift: Float32Array) {
  const { positions: p, indices: t } = mesh
  const q = p.slice()
  for (let i = 0; i < shift.length; i++) {
    for (let j = 3 * i; j < 3 * i + 3; j++) q[j] += normals[j] * shift[i]
  }
  const undo = new Uint8Array(shift.length)
  for (let pass = 0; pass < 8; pass++) {
    let changed = false
    for (let i = 0; i < t.length; i += 3) {
      const a = 3 * t[i],
        b = 3 * t[i + 1],
        c = 3 * t[i + 2]
      const ux = q[b] - q[a],
        uy = q[b + 1] - q[a + 1],
        uz = q[b + 2] - q[a + 2]
      const vx = q[c] - q[a],
        vy = q[c + 1] - q[a + 1],
        vz = q[c + 2] - q[a + 2]
      const x = uy * vz - uz * vy,
        y = uz * vx - ux * vz,
        z = ux * vy - uy * vx
      const dot = x * faces[i] + y * faces[i + 1] + z * faces[i + 2]
      if (dot > 0 && dot * dot > 0.01 * (x * x + y * y + z * z)) continue
      if (!shift[t[i]] && !shift[t[i + 1]] && !shift[t[i + 2]]) continue
      undo[t[i]] = undo[t[i + 1]] = undo[t[i + 2]] = 1
      changed = true
    }
    if (!changed) return q
    for (let i = 0; i < shift.length; i++) {
      if (!undo[i] || !shift[i]) continue
      shift[i] = 0
      for (let j = 3 * i; j < 3 * i + 3; j++) q[j] = p[j]
    }
  }
  return p
}

export async function fitShape(mesh: Mesh, frames: Frame[], team?: ShapeWorkers) {
  const { positions, step } = mesh
  const faces = faceNormals(mesh)
  const normals = directions(mesh, 1, faces)
  const n = positions.length / 3
  const count = team && n >= 240000 ? team.count : 1
  for (const f of frames) f.screen = screen(f)
  const parts = []
  for (let k = 0; k < count; k++) {
    const a = Math.floor((k * n) / count) * 3,
      b = Math.floor(((k + 1) * n) / count) * 3
    const part = { positions: positions.subarray(a, b), normals: normals.subarray(a, b), frames, step }
    if (team && k + 1 < count) {
      part.positions = part.positions.slice()
      part.normals = part.normals.slice()
      parts.push(team.offsets(part))
    } else parts.push(offsets(part))
  }
  const data = await Promise.all(parts)
  const shift = count === 1 ? data[0] : new Float32Array(n)
  if (count > 1) for (let i = 0; i < count; i++) shift.set(data[i], Math.floor((i * n) / count))
  const moved = displace(mesh, faces, normals, shift)
  let countMoved = 0
  for (let i = 0; i < n; i++) {
    const a = 3 * i
    if (moved[a] !== positions[a] || moved[a + 1] !== positions[a + 1] || moved[a + 2] !== positions[a + 2])
      countMoved++
  }
  return {
    positions: moved,
    indices: mesh.indices,
    step,
    fit: { inputVertices: n, movedVertices: countMoved, limitMetres: limitFor(step) },
  }
}
