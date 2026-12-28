import type { Mesh } from './fusion.ts'
import { faceNormals } from './geometry.ts'
import { Refusal } from './recording.ts'
import { type Choice, choose, painter } from './texture.ts'
import { trim } from './trim.ts'
import { surfaceTolerance } from './volume.ts'
import type { DepthFrame } from './walkframes.ts'

export const primaryPhotos = 300
export const extraPhotos = 48

type View = DepthFrame & { priority: number; weak?: Float32Array; screen?: Float32Array }
type Cell = { x: number; y: number; z: number; ids: number[] }

export function regions(p: Float32Array, faces?: Uint32Array) {
  const used = faces ? new Uint8Array(p.length / 3) : undefined
  if (used && faces) for (let j = 0; j < faces.length; j++) used[faces[j]] = 1
  const size = 0.3
  const map = new Map<number, Cell>()
  for (let i = 0; i < p.length; i += 3) {
    if (used && !used[i / 3]) continue
    const x = Math.floor(p[i] / size),
      y = Math.floor(p[i + 1] / size),
      z = Math.floor(p[i + 2] / size)
    const key = (x * 65536 + y) * 65536 + z
    let cell = map.get(key)
    if (!cell) {
      cell = { x: (x + 0.5) * size, y: (y + 0.5) * size, z: (z + 0.5) * size, ids: [] }
      map.set(key, cell)
    }
    cell.ids.push(i)
  }
  return { cells: [...map.values()], radius: (Math.sqrt(3) / 2) * size }
}

const shift = 4
export function screen({ depth, width, height }: View, weak?: Float32Array) {
  const columns = ((width - 1) >> shift) + 1
  const farthest = new Float32Array(columns * (((height - 1) >> shift) + 1))
  for (let j = 0; j < height; j++) {
    const offset = (j >> shift) * columns
    for (let i = 0; i < width; i++) {
      const ix = j * width + i
      const z = weak ? Math.max(depth[ix], weak[ix]) : depth[ix],
        k = offset + (i >> shift)
      if (z > farthest[k]) farthest[k] = z
    }
  }
  return farthest
}

function occlusion(f: View, colour: boolean) {
  const { width, height } = f
  const columns = ((width - 1) >> shift) + 1
  const farthest = colour && f.weak ? screen(f, f.weak) : (f.screen ?? screen(f))
  return (l: number, t: number, r: number, b: number, threshold: number) => {
    const left = Math.max(0, l) >> shift,
      right = Math.min(width - 1, r) >> shift
    const bottom = Math.min(height - 1, b) >> shift
    for (let j = Math.max(0, t) >> shift; j <= bottom; j++)
      for (let i = j * columns + left; i <= j * columns + right; i++)
        if (farthest[i] >= threshold) return false
    return true
  }
}

const photoTolerance = (step: number, range: number) => 0.012 + step + 0.014 * range

type Visit = (i: number, range: number, u: number, v: number, depth: number, strong: boolean) => void

export function project(
  p: Float32Array,
  { cells, radius: r }: ReturnType<typeof regions>,
  f: View,
  visit: Visit,
  step: number,
  colour = false,
  allowance = 1,
) {
  const {
    pose: m,
    lens: [fx, fy, cx, cy],
    depth: d,
    width: w,
    height: h,
  } = f
  const hidden = occlusion(f, colour)
  const pad = colour ? 1 : 0
  for (const cell of cells) {
    const x0 = cell.x - m[12],
      y0 = cell.y - m[13],
      z0 = cell.z - m[14]
    const range = -(x0 * m[8] + y0 * m[9] + z0 * m[10])
    if (range + r < 0.14 || range - r > 5.2) continue
    const near = Math.max(0.14, range - r),
      far = range + r
    const s = fx * (m[0] * x0 + m[1] * y0 + m[2] * z0)
    const l = s - fx * r,
      right = s + fx * r
    const u0 = cx + 0.5 + l / (l < 0 ? near : far),
      u1 = cx + 0.5 + right / (right < 0 ? far : near)
    if (u1 < 0 || u0 >= w) continue
    const t = -fy * (m[4] * x0 + m[5] * y0 + m[6] * z0)
    const top = t - fy * r,
      bottom = t + fy * r
    const v0 = cy + 0.5 + top / (top < 0 ? near : far),
      v1 = cy + 0.5 + bottom / (bottom < 0 ? far : near)
    if (v1 < 0 || v0 >= h) continue
    const tol = colour ? 1.6 * photoTolerance(step, near) : allowance * surfaceTolerance(step, near)
    if (hidden(u0 - pad, v0 - pad, u1 + pad, v1 + pad, near - tol - 1e-6)) continue
    const ids = cell.ids
    for (let k = 0; k < ids.length; k++) {
      const i = ids[k],
        x = p[i] - m[12],
        y = p[i + 1] - m[13],
        z = p[i + 2] - m[14]
      const zc = -(x * m[8] + y * m[9] + z * m[10])
      if (zc < 0.14 || zc > 5.2) continue
      const u = cx + (fx * (x * m[0] + y * m[1] + z * m[2])) / zc
      if (u < -0.5 || u >= w - 0.5) continue
      const v = cy - (fy * (x * m[4] + y * m[5] + z * m[6])) / zc
      if (v < -0.5 || v >= h - 0.5) continue
      const pixel = Math.floor(u + 0.5) + Math.floor(v + 0.5) * w
      const depth = d[pixel]
      if (depth) visit(i / 3, zc, u, v, depth, true)
      else if (colour) visit(i / 3, zc, u, v, f.weak?.[pixel] ?? 0, false)
    }
  }
}

export function directions(mesh: Mesh, stride: number, n = faceNormals(mesh)) {
  const sums = new Float32Array(3 * Math.ceil(mesh.positions.length / (3 * stride)))
  for (let j = 0; j < mesh.indices.length; j++) {
    const v = mesh.indices[j]
    if (v % stride) continue
    const a = 3 * (v / stride),
      b = j - (j % 3)
    for (let k = 0; k < 3; k++) sums[a + k] += n[b + k]
  }
  for (let j = 0; j < sums.length; j += 3) {
    const length = Math.hypot(sums[j], sums[j + 1], sums[j + 2])
    if (length) for (let k = 0; k < 3; k++) sums[j + k] /= length
  }
  return sums
}

function edge(frame: DepthFrame, u: number, v: number) {
  const x = u / frame.width,
    y = v / frame.height
  return Math.min(1, 0.5 + 4 * Math.min(x, 1 - x, y, 1 - y))
}

export function example(data: Uint16Array, i: number, id: number, u: number, v: number, depth: number) {
  data[4 * i] = id + 1
  data[4 * i + 1] = Math.floor(u + 0.5)
  data[4 * i + 2] = Math.floor(v + 0.5)
  data[4 * i + 3] = Math.round(depth * 10000)
}

type Samples = ReturnType<typeof observations>

export function observations(n: number, shared: boolean) {
  const counts = (size: number) =>
    shared ? new Uint16Array(new SharedArrayBuffer(2 * size)) : new Uint16Array(size)
  return {
    support: counts(n),
    conflicts: counts(n),
    sample: counts(4 * n),
    through: counts(4 * n),
    margin: shared ? new Float32Array(new SharedArrayBuffer(4 * n)) : new Float32Array(n),
  }
}

export type VertexBatch = {
  positions: Float32Array
  step: number
  frames: View[]
  stride: number
  offset: number
  normals?: Float32Array
  samples: Samples
}

export type Readers = { count: number; observe: (part: VertexBatch) => Promise<Choice[]> }

export function observe({ positions: p, step, frames, normals, stride, offset, samples }: VertexBatch) {
  const bins = regions(p)
  const n = p.length / 3
  const { support, conflicts, sample, through, margin } = samples
  const against = new Float32Array(n)
  const best = new Float32Array(n),
    risk = new Float32Array(n)
  const size = Math.ceil(n / stride)
  const ids = new Uint32Array(size),
    values = new Uint8Array(size)
  const choices: Choice[] = []
  for (const [id, f] of frames.entries()) {
    const m = f.pose
    let count = 0
    project(
      p,
      bins,
      f,
      (i, range, u, v, reading) => {
        const gap = reading - range,
          tol = surfaceTolerance(step, range)
        const weight = 1 / (range * range)
        if (Math.abs(gap) < tol) {
          support[i]++
          margin[i] += weight
          const rate = (1 - Math.abs(gap) / tol) * weight
          if (rate > best[i]) {
            best[i] = rate
            example(sample, i, id, u, v, reading)
          }
          if (!normals || i % stride || u < 1 || u > f.width - 2 || v < 1 || v > f.height - 2) return
          const s = i / stride
          const x = m[12] - p[3 * i],
            y = m[13] - p[3 * i + 1],
            z = m[14] - p[3 * i + 2]
          const r2 = x * x + y * y + z * z
          const cos = (normals[3 * s] * x + normals[3 * s + 1] * y + normals[3 * s + 2] * z) / Math.sqrt(r2)
          if (cos < 0.08) return
          const quality = (f.priority * edge(f, u, v)) / (1 + (gap / tol) ** 2)
          ids[count] = s + offset
          values[count++] = Math.min(255, Math.round((quality * Math.sqrt(cos) * 165) / Math.sqrt(0.6 + r2)))
        } else if (gap > 1.35 * tol) {
          conflicts[i]++
          const x = Math.floor(u + 0.5),
            y = Math.floor(v + 0.5)
          const { width, height, depth } = f
          const k = y * width + x
          const adjacent = Math.min(
            x ? depth[k - 1] : reading,
            x + 1 < width ? depth[k + 1] : reading,
            y ? depth[k - width] : reading,
            y + 1 < height ? depth[k + width] : reading,
          )
          against[i] += adjacent < range + tol ? 0.5 * weight : weight
          const rate = weight * Math.min(1, gap / 0.25)
          if (rate > risk[i]) {
            risk[i] = rate
            example(through, i, id, u, v, reading)
          }
        }
      },
      step,
    )
    if (normals) choices.push({ faces: ids.slice(0, count), values: values.slice(0, count), total: 0 })
  }
  for (let i = 0; i < n; i++) {
    const a = margin[i],
      b = against[i]
    margin[i] = support[i] >= 2 ? (a - b) / (a + b) : -1
  }
  return choices
}

export async function readings(mesh: Mesh, frames: View[], readers?: Readers) {
  const { positions, step } = mesh
  const n = positions.length / 3
  const stride = n < 100000 ? 1 : 8
  const size = Math.ceil(n / stride)
  const normals = directions(mesh, stride)
  const count = readers && n >= 240000 ? readers.count : 1
  const samples = observations(n, count > 1)
  for (const frame of frames) frame.screen ??= screen(frame)
  const tasks = []
  for (let k = 0; k < count; k++) {
    const offset = Math.floor((k * size) / count)
    const end = Math.floor(((k + 1) * size) / count)
    const a = offset * stride,
      b = end * stride
    const part = {
      positions: positions.subarray(a * 3, b * 3),
      step,
      frames,
      stride,
      offset,
      normals: normals.subarray(offset * 3, end * 3),
      samples: {
        support: samples.support.subarray(a, b),
        conflicts: samples.conflicts.subarray(a, b),
        sample: samples.sample.subarray(4 * a, 4 * b),
        through: samples.through.subarray(4 * a, 4 * b),
        margin: samples.margin.subarray(a, b),
      },
    }
    if (readers && k + 1 < count) {
      part.positions = part.positions.slice()
      tasks.push(readers.observe(part))
    } else tasks.push(observe(part))
  }
  const pieces = await Promise.all(tasks)
  const choices =
    pieces.length === 1
      ? pieces[0]
      : frames.map((_, i) => {
          const n = pieces.reduce((sum, rows) => sum + rows[i].faces.length, 0)
          const faces = new Uint32Array(n),
            values = new Uint8Array(n)
          let at = 0
          for (const rows of pieces) {
            faces.set(rows[i].faces, at)
            values.set(rows[i].values, at)
            at += rows[i].faces.length
          }
          return { faces, values, total: 0 }
        })
  return { ...samples, choices, stride, size }
}

export function join(a: Uint16Array, b: Uint16Array) {
  const data = new Uint16Array(a.length + b.length)
  data.set(a)
  data.set(b, a.length)
  return data
}

export function witness(mesh: Mesh, frames: View[], raw: Awaited<ReturnType<typeof readings>>) {
  const { step } = mesh
  const { choices, stride, size } = raw
  const { positions: p, indices: t, removed, clipped } = trim(mesh, raw.margin)
  const positions = p.subarray(mesh.positions.length)
  const boundary = observations(positions.length / 3, false)
  if (positions.length) observe({ positions, step, frames, stride: 1, offset: 0, samples: boundary })
  const support = join(raw.support, boundary.support)
  const kept = new Uint8Array(p.length / 3)
  let end = 0
  for (let j = 0; j < t.length; j += 3) {
    const a = t[j],
      b = t[j + 1],
      c = t[j + 2]
    if (!support[a] || !support[b] || !support[c]) continue
    const x = p[3 * b] - p[3 * a],
      y = p[3 * b + 1] - p[3 * a + 1],
      z = p[3 * b + 2] - p[3 * a + 2]
    const u = p[3 * c] - p[3 * a],
      v = p[3 * c + 1] - p[3 * a + 1],
      w = p[3 * c + 2] - p[3 * a + 2]
    if ((y * w - z * v) ** 2 + (z * u - x * w) ** 2 + (x * v - y * u) ** 2 < 1e-20) continue
    kept[a] = kept[b] = kept[c] = 1
    t[end++] = a
    t[end++] = b
    t[end++] = c
  }
  if (end < 90)
    throw new Refusal(
      'thin_surface',
      'Too few surfaces were seen repeatedly. Choose a longer walk with more overlap.',
      'unavailable',
    )
  for (const row of choices) {
    const { faces, values } = row
    let used = 0
    for (let j = 0; j < faces.length; j++) {
      if (!kept[faces[j] * stride]) continue
      faces[used] = faces[j]
      values[used++] = values[j]
      row.total += values[j]
    }
    row.values = values.subarray(0, used)
    row.faces = faces.subarray(0, used)
  }
  const images = choose(choices, primaryPhotos, 225, size, 0.018)
  return {
    positions: p,
    indices: t.subarray(0, end),
    removed: removed + (t.length - end) / 3,
    clipped,
    step,
    support,
    conflicts: join(raw.conflicts, boundary.conflicts),
    sample: join(raw.sample, boundary.sample),
    through: join(raw.through, boundary.through),
    images,
  }
}

function nearbyColour(f: View, u: number, v: number, range: number, tolerance: number) {
  const x = Math.round(u),
    y = Math.round(v)
  let distance = 1.5 ** 2,
    weight = 0
  for (let j = y - 1; j <= y + 1; j++) {
    for (let i = x - 1; i <= x + 1; i++) {
      const d = (i - u) ** 2 + (j - v) ** 2
      if (d > distance) continue
      const k = j * f.width + i
      const depth = f.depth[k] || f.weak?.[k]
      if (!depth || Math.abs(depth - range) > tolerance) continue
      distance = d
      weight = 0.19 / (1 + ((depth - range) / tolerance) ** 2 + d)
    }
  }
  return weight
}

export function photoRater(mesh: Pick<Mesh, 'positions' | 'indices' | 'step'>) {
  const { positions: p, step } = mesh
  const bins = regions(p, mesh.indices)
  const indices = new Uint32Array(p.length / 3),
    values = new Float32Array(indices.length)
  const { rate, label } = painter(mesh)
  function candidate(f: View) {
    let count = 0
    project(
      p,
      bins,
      f,
      (i, range, u, v, depth, strong) => {
        if (u < 1 || u > f.width - 2 || v < 1 || v > f.height - 2) return
        const tolerance = photoTolerance(step, range)
        const delta = Math.abs(depth - range) / tolerance
        const score =
          depth && delta <= 1.6
            ? (strong ? 1 : 0.48) / (1 + delta * delta)
            : nearbyColour(f, u, v, range, tolerance)
        if (!score) return
        indices[count] = i
        values[count++] = score * edge(f, u, v)
      },
      step,
      true,
    )
    return rate(f, { indices: indices.subarray(0, count), values: values.subarray(0, count) }, f.priority)
  }
  return { candidate, label }
}
