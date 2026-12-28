import type { fuse } from './fusion.ts'
import { faceNormals } from './geometry.ts'
import { Refusal } from './recording.ts'
import { type Choice, choose, painter } from './texture.ts'
import { trim } from './trim.ts'
import { surfaceTolerance } from './volume.ts'
import type { DepthFrame } from './walkframes.ts'

export const primaryPhotos = 300
export const extraPhotos = 48

type Mesh = ReturnType<typeof fuse>
type View = DepthFrame & { priority: number; weak?: Float32Array }
type Cell = { x: number; y: number; z: number; ids: number[] }

function regions(p: Float32Array) {
  const size = 0.3
  const map = new Map<number, Cell>()
  for (let i = 0; i < p.length; i += 3) {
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
function occlusion({ depth, width, height }: View) {
  const columns = ((width - 1) >> shift) + 1
  const farthest = new Float32Array(columns * (((height - 1) >> shift) + 1))
  for (let j = 0; j < height; j++) {
    const offset = (j >> shift) * columns
    for (let i = 0; i < width; i++) {
      const z = depth[j * width + i],
        k = offset + (i >> shift)
      if (z > farthest[k]) farthest[k] = z
    }
  }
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

type Visit = (i: number, range: number, u: number, v: number, depth: number, strong: boolean) => void

function project(
  p: Float32Array,
  { cells, radius: r }: ReturnType<typeof regions>,
  f: View,
  visit: Visit,
  step: number,
  colour = false,
) {
  const {
    pose: m,
    lens: [fx, fy, cx, cy],
    depth: d,
    width: w,
    height: h,
  } = f
  const hidden = colour ? undefined : occlusion(f)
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
    if (hidden?.(u0, v0, u1, v1, near - surfaceTolerance(step, near) - 1e-6)) continue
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

function directions(mesh: Mesh, stride: number) {
  const n = faceNormals(mesh)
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

function example(data: Uint16Array, i: number, id: number, u: number, v: number, depth: number) {
  data[4 * i] = id + 1
  data[4 * i + 1] = Math.floor(u + 0.5)
  data[4 * i + 2] = Math.floor(v + 0.5)
  data[4 * i + 3] = Math.round(depth * 10000)
}

function observe(p: Float32Array, step: number, frames: View[], mesh?: Mesh) {
  const bins = regions(p)
  const n = p.length / 3
  const support = new Uint16Array(n),
    conflicts = new Uint16Array(n)
  const sample = new Uint16Array(4 * n),
    through = new Uint16Array(4 * n)
  const forWeight = new Float32Array(n),
    against = new Float32Array(n)
  const best = new Float32Array(n),
    risk = new Float32Array(n)
  const stride = n < 100000 ? 1 : 8
  const normals = mesh && directions(mesh, stride)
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
        const weight = 1 / (0.4 + range * range)
        if (Math.abs(gap) < tol) {
          support[i]++
          forWeight[i] += weight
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
          ids[count] = s
          values[count++] = Math.min(255, Math.round((quality * Math.sqrt(cos) * 165) / Math.sqrt(0.6 + r2)))
        } else if (gap > 1.35 * tol) {
          conflicts[i]++
          against[i] += weight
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
  const margin = forWeight
  for (let i = 0; i < n; i++) {
    const a = forWeight[i],
      b = against[i]
    margin[i] = support[i] >= 2 ? (a - b) / (a + b) : -1
  }
  return { support, conflicts, sample, through, margin, choices, stride, size }
}

function join(a: Uint16Array, b: Uint16Array) {
  const data = new Uint16Array(a.length + b.length)
  data.set(a)
  data.set(b, a.length)
  return data
}

export function witness(mesh: Mesh, frames: View[]) {
  const { step } = mesh
  const raw = observe(mesh.positions, step, frames, mesh)
  const { choices, stride, size } = raw
  const { positions: p, indices: t, removed, clipped } = trim(mesh, raw.margin)
  const boundary = observe(p.subarray(mesh.positions.length), step, frames)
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
  const bins = regions(p)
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
        const tolerance = 0.012 + step + 0.014 * range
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
