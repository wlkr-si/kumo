import type { PlanCamera } from './camera.ts'
import { metadata, observations, type Scan, type XYZ } from './capture.ts'
import { surface } from './geometry.ts'
import type { OpenedScan, OpenedVideo } from './recording.ts'
import { Refusal } from './select.ts'
import { roomCloud } from './view.ts'

type Flat = [number, number]
type Status = 'observed' | 'inferred'
type Patches = {
  from: 'mesh' | 'depth'
  count: number
  at: Float32Array
  normal: Float32Array
  area: Float32Array
  corners: Float32Array | null
  reach: number
  label: Uint8Array
  section: Int32Array
  triangle: Int32Array
  hits: Uint32Array
  views: Uint8Array
  stride: number
  step: number
}
type Rays = { count: number; eye: Float32Array; end: Float32Array }
type Profile = { low: number; raw: Float64Array; density: Float64Array }
type Edge = { at: number; sigma: number }
type Span = { low: Edge; high: Edge }

const label = { wall: 1, floor: 2, ceiling: 3, table: 4, seat: 5, window: 6, door: 7 }
const settings = {
  patch: 0.06,
  largestSide: 12,
  goodPatches: 600000,
  mostPatches: 1500000,
  mostChecks: 6e8,
  widest: 150,
  farthest: 1e5,
  mostClumps: 400,
  floorArea: 0.8,
  floorStep: 0.13,
  collinear: 0.12,
  hullGap: 4,
  namedArea: 0.3,
  recess: 1.5,
  beyond: 0.15,
  depthVoxel: 0.025,
  near: 0.12,
  far: 5,
  rays: 150000,
  step: 0.01,
  cell: 0.05,
  voxel: 0.06,
  aboveFloor: 0.07,
  wallBand: 0.07,
  wallSeenHeight: 0.25,
  wallHeight: 0.8,
  wallLabelWeight: 1.7,
  skirting: 0.4,
  lintel: 1.9,
  sheetHeight: 1.5,
  sheetTop: 1.8,
  leafDepth: 0.35,
  thin: 0.15,
  wallLength: 0.4,
  wallLabelled: 0.35,
  wallShapeHeight: 1.1,
  wallShapeTop: 1.5,
  hiddenGap: 2.5,
  openGap: 1.5,
  sameWall: 0.15,
  corner: 0.3,
  unseenBand: 0.3,
  footprintShare: 0.2,
  floorShare: 0.15,
  objectArea: 0.12,
  objectSide: 0.24,
  levelArea: 0.05,
  besideWall: 0.05,
  hiddenDepth: 1,
  plainFill: 0.75,
  scaleSigma: 0.01,
  edgeSigma: 0.01,
  depthEdgeSigma: 0.03,
  coverageFactor: 2,
}

const round = (v: number, places = 4) => Number(v.toFixed(places)) + 0
const flat = ([x, z]: Flat): Flat => [round(x), round(z)]

function quantiles(pairs: [number, number][], fractions: number[]) {
  const sorted = pairs.sort((a, b) => a[0] - b[0])
  const total = sorted.reduce((n, p) => n + p[1], 0)
  return fractions.map((fraction) => {
    let left = total * fraction
    for (const [value, weight] of sorted) {
      left -= weight
      if (left <= 0) return value
    }
    return sorted.at(-1)?.[0] ?? 0
  })
}

class Floats {
  data = new Float32Array(1 << 16)
  size = 0
  push(...values: number[]) {
    if (this.size + values.length > this.data.length) {
      const grown = new Float32Array(this.data.length * 2)
      grown.set(this.data)
      this.data = grown
    }
    this.data.set(values, this.size)
    this.size += values.length
  }
}

function sidesOf(p: ArrayLike<number>, at: number[]) {
  const side = (a: number, b: number) =>
    Math.hypot(p[at[b]] - p[at[a]], p[at[b] + 1] - p[at[a] + 1], p[at[b] + 2] - p[at[a] + 2])
  return [side(0, 1), side(1, 2), side(2, 0)].sort((a, b) => b - a)
}

async function sectionOf(scan: Scan, mesh: Scan['meshes'][number]) {
  try {
    return await surface({ ...scan, meshes: [mesh] })
  } catch (e) {
    if (/^(Non-finite vertex|Mesh index outside)/.test((e as Error).message)) return null
    throw e
  }
}

async function patchSize(scan: Scan) {
  let skipped = 0,
    damaged = 0,
    faces = 0
  const tries = [1, 2, 4, 8, 16, 32].map((scale) => scale * settings.patch)
  const work = tries.map(() => 0)
  for (const mesh of scan.meshes) {
    const section = await sectionOf(scan, mesh)
    if (!section) {
      damaged++
      continue
    }
    const { positions, indices, categories } = section
    for (let i = 0; i < categories.length; i++) {
      const [long, , short] = sidesOf(
        positions,
        [0, 1, 2].map((j) => 3 * indices[3 * i + j]),
      )
      if (long > settings.largestSide) {
        skipped++
        continue
      }
      faces++
      for (const [n, size] of tries.entries()) work[n] += 4 * Math.ceil(long / size) * Math.ceil(short / size)
    }
  }
  const fit = work.findIndex((n) => n <= 4 * settings.goodPatches)
  if (work[work.length - 1] > 4 * settings.mostPatches || faces > settings.mostPatches)
    throw new Refusal(
      'mesh_too_large',
      `This scan has ${faces} surface triangles, more than a plan can be drawn from. Scan one room at a time.`,
      'unsupported',
    )
  return { patch: tries[fit < 0 ? tries.length - 1 : fit], skipped, damaged }
}

async function meshPatches(
  scan: Scan,
): Promise<Patches & { skipped: number; damaged: number; coarse: boolean }> {
  const { patch, skipped, damaged } = await patchSize(scan)
  const cut = new Floats()
  const labels: number[] = [],
    sections: number[] = [],
    triangles: number[] = []
  let triangle = 0
  for (const [section, mesh] of scan.meshes.entries()) {
    const read = await sectionOf(scan, mesh)
    if (!read) {
      triangle += mesh.faces
      continue
    }
    const { positions: p, indices, categories } = read
    for (let i = 0; i < categories.length; i++, triangle++) {
      const place = [0, 1, 2].map((j) => 3 * indices[3 * i + j])
      if (sidesOf(p, place)[0] > settings.largestSide) continue
      const stack = place.map((at) => Array.from(p.subarray(at, at + 3)))
      while (stack.length) {
        const [a, b, c] = stack.splice(-3)
        const sides = [
          [a, b, c],
          [b, c, a],
          [c, a, b],
        ].map(([from, to, other]) => ({
          from,
          to,
          other,
          size: Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]),
        }))
        const longest = sides.reduce((m, side) => (side.size > m.size ? side : m))
        if (longest.size > patch) {
          const middle = longest.from.map((v, k) => (v + longest.to[k]) / 2)
          stack.push(longest.from, middle, longest.other, middle, longest.to, longest.other)
          continue
        }
        cut.push(...a, ...b, ...c)
        labels.push(categories[i])
        sections.push(section)
        triangles.push(triangle)
      }
    }
  }
  const count = labels.length
  const corners = cut.data.subarray(0, cut.size)
  const at = new Float32Array(3 * count),
    normal = new Float32Array(3 * count),
    area = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const c = corners.subarray(9 * i, 9 * i + 9)
    const u = [c[3] - c[0], c[4] - c[1], c[5] - c[2]],
      v = [c[6] - c[0], c[7] - c[1], c[8] - c[2]]
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    const size = Math.hypot(...n)
    area[i] = size / 2
    for (let k = 0; k < 3; k++) {
      at[3 * i + k] = (c[k] + c[k + 3] + c[k + 6]) / 3
      normal[3 * i + k] = size ? n[k] / size : 0
    }
  }
  return {
    from: 'mesh',
    count,
    at,
    normal,
    area,
    skipped,
    damaged,
    coarse: patch > settings.patch,
    corners,
    reach: 0,
    label: Uint8Array.from(labels),
    section: Int32Array.from(sections),
    triangle: Int32Array.from(triangles),
    hits: new Uint32Array(count),
    views: new Uint8Array(0),
    stride: 0,
    step: 1,
  }
}

function steadyNormals(at: Float32Array, normal: Float32Array) {
  const size = 2 * settings.depthVoxel
  const keyOf = (x: number, y: number, z: number) => ((x + 65536) * 131072 + y + 65536) * 131072 + z + 65536
  const sums = new Map<number, Float64Array>()
  const cell = (i: number) => [0, 1, 2].map((k) => Math.floor(at[i + k] / size))
  for (let i = 0; i < at.length; i += 3) {
    const [x, y, z] = cell(i)
    const key = keyOf(x, y, z)
    let sum = sums.get(key)
    if (!sum) {
      sum = new Float64Array(13)
      sums.set(key, sum)
    }
    const q = [at[i], at[i + 1], at[i + 2]]
    sum[0]++
    for (let k = 0; k < 3; k++) {
      sum[1 + k] += q[k]
      sum[10 + k] += normal[i + k]
      sum[4 + k] += q[k] * q[k]
      sum[7 + k] += q[k] * q[(k + 1) % 3]
    }
  }
  const total = new Float64Array(13)
  for (let i = 0; i < at.length; i += 3) {
    const [x, y, z] = cell(i)
    total.fill(0)
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const sum = sums.get(keyOf(x + dx, y + dy, z + dz))
          if (sum) for (let k = 0; k < 13; k++) total[k] += sum[k]
        }
    const n = total[0]
    if (n < 6) continue
    const m = [total[1] / n, total[2] / n, total[3] / n]
    const [xx, yy, zz] = [0, 1, 2].map((k) => total[4 + k] / n - m[k] * m[k])
    const [xy, yz, zx] = [0, 1, 2].map((k) => total[7 + k] / n - m[k] * m[(k + 1) % 3])
    const trace = xx + yy + zz
    let v = [total[10], total[11], total[12]]
    for (let step = 0; step < 12; step++) {
      const next = [
        (trace - xx) * v[0] - xy * v[1] - zx * v[2],
        (trace - yy) * v[1] - xy * v[0] - yz * v[2],
        (trace - zz) * v[2] - zx * v[0] - yz * v[1],
      ]
      const long = Math.hypot(...next)
      if (!long) break
      v = next.map((value) => value / long)
    }
    const sign = v[0] * total[10] + v[1] * total[11] + v[2] * total[12] < 0 ? -1 : 1
    if (Math.abs(Math.hypot(...v) - 1) < 1e-6) for (let k = 0; k < 3; k++) normal[i + k] = sign * v[k]
  }
}

async function depthPatches(scan: Scan): Promise<Patches> {
  const { positions, normals } = await roomCloud(scan)
  const size = settings.depthVoxel
  const cells = new Map<string, number[]>()
  for (let i = 0; i < positions.length; i += 3) {
    const key = [0, 1, 2].map((k) => Math.floor(positions[i + k] / size)).join()
    const cell = cells.get(key) ?? [0, 0, 0, 0, 0, 0, 0]
    for (let k = 0; k < 3; k++) {
      cell[k] += positions[i + k]
      cell[3 + k] += normals[i + k]
    }
    cell[6]++
    cells.set(key, cell)
  }
  const count = cells.size
  const at = new Float32Array(3 * count),
    normal = new Float32Array(3 * count)
  let i = 0
  for (const cell of cells.values()) {
    const long = Math.hypot(cell[3], cell[4], cell[5]) || 1
    for (let k = 0; k < 3; k++) {
      at[i + k] = cell[k] / cell[6]
      normal[i + k] = cell[3 + k] / long
    }
    i += 3
  }
  steadyNormals(at, normal)
  return {
    from: 'depth',
    count,
    at,
    normal,
    area: new Float32Array(count).fill(size * size),
    corners: null,
    reach: size / 2,
    label: new Uint8Array(count),
    section: new Int32Array(count).fill(-1),
    triangle: new Int32Array(count).fill(-1),
    hits: new Uint32Array(count),
    views: new Uint8Array(0),
    stride: 0,
    step: 1,
  }
}

async function look(scan: Scan, p: Patches, minConfidence: number): Promise<Rays> {
  p.step = Math.max(1, Math.ceil((p.count * scan.frames.length) / settings.mostChecks))
  const frames = scan.frames.flatMap((frame, index) => (index % p.step ? [] : [frame]))
  p.stride = Math.ceil(frames.length / 8)
  p.views = new Uint8Array(p.count * p.stride)
  p.hits.fill(0)
  const pixels = frames.reduce((n, f) => n + f.width * f.height, 0)
  const every = Math.max(1, Math.ceil(pixels / settings.rays))
  const most = Math.ceil(pixels / every) + frames.length
  const rays: Rays = { count: 0, eye: new Float32Array(3 * most), end: new Float32Array(3 * most) }
  for (const [index, f] of frames.entries()) {
    const { depth, confidence } = await observations(scan, f)
    const { width: w, height: h, pose: m } = f
    const [fx, fy, cx, cy] = f.intrinsics
    const sx = w / f.imageWidth,
      sy = h / f.imageHeight
    const usable = (j: number) => {
      const level = confidence[j],
        d = depth.getFloat32(4 * j, true)
      return level >= minConfidence && level <= 2 && d >= settings.near && d <= settings.far ? d : 0
    }
    for (let i = 0; i < p.count; i++) {
      const dx = p.at[3 * i] - m[12],
        dy = p.at[3 * i + 1] - m[13],
        dz = p.at[3 * i + 2] - m[14]
      const z = -(m[8] * dx + m[9] * dy + m[10] * dz)
      if (z < settings.near || z > settings.far) continue
      const u = Math.round((cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / z) * sx),
        v = Math.round((cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / z) * sy)
      if (u < 0 || v < 0 || u >= w || v >= h) continue
      const facing =
        -(p.normal[3 * i] * dx + p.normal[3 * i + 1] * dy + p.normal[3 * i + 2] * dz) / Math.hypot(dx, dy, dz)
      if (facing < 0.08) continue
      const d = usable(v * w + u)
      if (!d || Math.abs(d - z) > Math.min(0.15, 0.02 + 0.01 * z + (0.7 * z) / (fx * sx * facing))) continue
      p.hits[i]++
      p.views[i * p.stride + (index >> 3)] |= 1 << (index & 7)
    }
    for (let j = (index * 7) % every; j < w * h; j += every) {
      const d = usable(j)
      if (!d) continue
      const x = (((j % w) / sx - cx) * d) / fx,
        y = ((cy - Math.floor(j / w) / sy) * d) / fy
      for (let k = 0; k < 3; k++) {
        rays.eye[3 * rays.count + k] = m[12 + k]
        rays.end[3 * rays.count + k] = m[k] * x + m[4 + k] * y - m[8 + k] * d + m[12 + k]
      }
      rays.count++
    }
  }
  return rays
}

function reachOf(p: Patches, i: number, [ux, uz]: Flat): Flat {
  if (!p.corners) {
    const t = p.at[3 * i] * ux + p.at[3 * i + 2] * uz
    return [t - p.reach, t + p.reach]
  }
  let low = Infinity,
    high = -Infinity
  for (let k = 9 * i; k < 9 * i + 9; k += 3) {
    const t = p.corners[k] * ux + p.corners[k + 2] * uz
    low = Math.min(low, t)
    high = Math.max(high, t)
  }
  return [low, high]
}

function profileOf(p: Patches, ids: number[], u: Flat, weight = (i: number) => p.area[i]): Profile {
  const { step } = settings
  const spans = ids.map((i) => reachOf(p, i, u))
  let low = Infinity,
    high = -Infinity
  for (const [a, b] of spans) {
    low = Math.min(low, a)
    high = Math.max(high, b)
  }
  low -= 2 * step
  const raw = new Float64Array(Math.max(0, Math.ceil((high - low) / step)) + 3)
  for (const [n, i] of ids.entries()) {
    const [a, b] = spans[n]
    const wide = Math.max(b - a, 1e-6)
    for (let k = Math.floor((a - low) / step); k <= Math.floor((b - low) / step); k++) {
      const share = (Math.min(b, low + (k + 1) * step) - Math.max(a, low + k * step)) / wide
      if (share > 0) raw[k] += (weight(i) * share) / step
    }
  }
  const density = raw.map((v, k) => ((raw[k - 1] ?? 0) + 2 * v + (raw[k + 1] ?? 0)) / 4)
  return { low, raw, density }
}

function crossing({ low, density }: Profile, from: number, direction: 1 | -1, threshold: number) {
  let k = from
  while (k >= 0 && k < density.length && density[k] < threshold) k += direction
  const before = density[k - direction] ?? 0,
    after = density[k] ?? 0
  const part = after > before ? (threshold - before) / (after - before) : 0
  return low + (k + 0.5 - direction * (1 - part)) * settings.step
}

function extentOf(p: Patches, ids: number[], u: Flat, share = 0.4): Span {
  const facing = (i: number) => p.normal[3 * i] * u[0] + p.normal[3 * i + 2] * u[1]
  const areaOf = (list: number[]) => list.reduce((n, i) => n + p.area[i], 0)
  const level = ids.filter((i) => Math.abs(facing(i)) < 0.6)
  const profile = profileOf(p, areaOf(level) > settings.levelArea ? level : ids, u)
  const { density } = profile
  const [q10, q90] = quantiles(
    Array.from(density, (v, k): Flat => [k, v]),
    [0.1, 0.9],
  )
  const inside = Array.from(density.slice(q10, q90 + 1)).sort((a, b) => a - b)
  const usual = inside[inside.length >> 1] ?? 0
  const least = p.from === 'depth' ? settings.depthEdgeSigma : settings.edgeSigma
  const faces = ids.filter((i) => Math.abs(facing(i)) > 0.8)
  const edge = (from: number, direction: 1 | -1): Edge => {
    const first = Math.round(
      (crossing(profile, from, direction, share * usual) - profile.low) / settings.step,
    )
    const next = Array.from({ length: 6 }, (_, n) => density[first + direction * (n + 3)] ?? 0).sort(
      (a, b) => a - b,
    )
    const local = Math.min(usual, Math.max(share * usual, (next[2] + next[3]) / 2))
    const start = Math.min(density.length - 1, Math.max(0, first - 4 * direction))
    const outer = crossing(profile, start, direction, 0.15 * local),
      inner = crossing(profile, start, direction, 0.85 * local),
      at = crossing(profile, start, direction, 0.5 * local)
    const near = faces
      .filter((i) => facing(i) * direction < 0)
      .map((i): Flat => [p.at[3 * i] * u[0] + p.at[3 * i + 2] * u[1], p.area[i]])
      .filter(([t]) => (t - at) * direction < 0.06)
    if (near.reduce((n, [, area]) => n + area, 0) > 0.02) {
      const [low, middle, high] = quantiles(near, [0.16, 0.5, 0.84])
      if ((middle - at) * direction < 0.03)
        return { at: middle, sigma: Math.min(0.08, Math.max(least, (high - low) / 2)) }
    }
    return { at, sigma: Math.min(0.08, Math.max(least, Math.abs(inner - outer) / 2)) }
  }
  return { low: edge(0, 1), high: edge(density.length - 1, -1) }
}

function runsOf({ low, raw }: Profile, threshold: number, close: number): Flat[] {
  const runs: Flat[] = []
  for (let k = 0; k < raw.length; k++) {
    if (raw[k] < threshold) continue
    const from = low + k * settings.step
    const last = runs.at(-1)
    if (last && from - last[1] <= close) last[1] = from + settings.step
    else runs.push([from, from + settings.step])
  }
  return runs
}

type Line = { normal: Flat; along: Flat; offset: number }
type Part = { status: Status | 'opening'; from: number; to: number }
type EndKind = 'corner' | 'edge' | 'open' | 'crossing'
type WallEnd = Edge & { is: EndKind; with?: Wall }
type Opening = {
  id: string
  kind: 'window' | 'door' | 'opening'
  ids: number[]
  span: Span
  walked?: boolean
}
type Wall = Line & {
  id: string
  openings: Opening[]
  leaves: number[]
  ids: number[]
  low: WallEnd
  high: WallEnd
  parts: Part[]
  bottom: number
  top: number
  spread: number
  labelled: boolean
}

const across = (line: Line, x: number, z: number) => x * line.normal[0] + z * line.normal[1] - line.offset
const pointOn = (line: Line, t: number): Flat => [
  line.normal[0] * line.offset + line.along[0] * t,
  line.normal[1] * line.offset + line.along[1] * t,
]

function fitLine(p: Patches, ids: number[], weight: (i: number) => number, facing: Flat): Line | null {
  let total = 0,
    mx = 0,
    mz = 0
  for (const i of ids) {
    const w = weight(i)
    total += w
    mx += w * p.at[3 * i]
    mz += w * p.at[3 * i + 2]
  }
  if (!(total > 0)) return null
  mx /= total
  mz /= total
  let xx = 0,
    xz = 0,
    zz = 0
  for (const i of ids) {
    const w = weight(i),
      dx = p.at[3 * i] - mx,
      dz = p.at[3 * i + 2] - mz
    xx += w * dx * dx
    xz += w * dx * dz
    zz += w * dz * dz
  }
  const angle = Math.atan2(2 * xz, xx - zz) / 2
  let normal: Flat = [-Math.sin(angle), Math.cos(angle)]
  if (normal[0] * facing[0] + normal[1] * facing[1] < 0) normal = [-normal[0], -normal[1]]
  return { normal, along: [normal[1], -normal[0]], offset: mx * normal[0] + mz * normal[1] }
}

function passes(rays: Rays, line: Line) {
  const list: Flat[] = []
  for (let i = 0; i < 3 * rays.count; i += 3) {
    const from = across(line, rays.eye[i], rays.eye[i + 2]),
      to = across(line, rays.end[i], rays.end[i + 2])
    if (from < 0.05 || to > -settings.sameWall) continue
    const s = from / (from - to)
    const at = [0, 1, 2].map((k) => rays.eye[i + k] + s * (rays.end[i + k] - rays.eye[i + k]))
    list.push([at[0] * line.along[0] + at[2] * line.along[1], at[1]])
  }
  return list
}

function meeting(line: Line, at: number, other: Wall) {
  const turn = line.normal[0] * other.normal[1] - line.normal[1] * other.normal[0]
  if (Math.abs(turn) < 0.35) return null
  const x = (line.offset * other.normal[1] - other.offset * line.normal[1]) / turn,
    z = (other.offset * line.normal[0] - line.offset * other.normal[0]) / turn
  const here = x * line.along[0] + z * line.along[1],
    there = x * other.along[0] + z * other.along[1]
  const near =
    Math.abs(here - at) <= settings.corner &&
    there >= other.low.at - settings.corner &&
    there <= other.high.at + settings.corner
  return near ? here : null
}

function beyondWall(walls: Wall[], x: number, z: number, reach: number, margin = 0) {
  const place = walls.flatMap((wall) => {
    const t = x * wall.along[0] + z * wall.along[1]
    const d = across(wall, x, z)
    return t > wall.low.at - margin && t < wall.high.at + margin ? [{ wall, d }] : []
  })
  return place.some(
    ({ wall, d }) =>
      d < 0.01 &&
      d > -reach &&
      !place.some(
        (other) =>
          other.d >= 0 &&
          other.d < -d &&
          other.wall.normal[0] * wall.normal[0] + other.wall.normal[1] * wall.normal[1] < -0.9,
      ),
  )
}

function standingRuns(p: Patches, ids: number[], line: Line, crossings: Flat[], bottom: number) {
  const weight = (i: number) => p.area[i] * (p.label[i] === label.wall ? settings.wallLabelWeight : 1)
  const raised = ids.filter((i) => p.at[3 * i + 1] > bottom + settings.skirting)
  if (!raised.length) return []
  const runs = runsOf(profileOf(p, raised, line.along, weight), settings.wallSeenHeight, 0.1)
  const lower = ids.filter((i) => p.at[3 * i + 1] < bottom + settings.lintel)
  const standing = lower.length
    ? runsOf(profileOf(p, lower, line.along), settings.wallSeenHeight / 2, 0.1)
    : []
  const along = (i: number) => p.at[3 * i] * line.along[0] + p.at[3 * i + 2] * line.along[1]
  return runs
    .flatMap(([from, to]) => {
      const pieces: Flat[] = []
      let start = from
      const inside = standing.filter(([a, b]) => b > from && a < to)
      for (const [a, b] of [...inside, [to, to]]) {
        const last = pieces.at(-1)
        const gap = last ? last[1] : start
        if (a - gap > 0.15 && throughGap(crossings, gap, a, bottom)) start = a
        else if (last) {
          last[1] = Math.min(b, to)
          continue
        }
        if (b > start) pieces.push([start, Math.min(b, to)])
      }
      return pieces
    })
    .filter(([a, b]) => {
      const area = ids.reduce((n, i) => n + (along(i) > a && along(i) < b ? p.area[i] : 0), 0)
      return b - a >= 0.1 && area > 0.04
    })
}

function throughGap(crossings: Flat[], from: number, to: number, bottom: number) {
  const slots = Math.max(1, Math.round((to - from) / 0.1))
  const seen = new Set<number>()
  let count = 0
  for (const [t, y] of crossings) {
    if (t <= from || t >= to || y < bottom + 0.1 || y > bottom + 2.1) continue
    count++
    seen.add(Math.floor(((t - from) / (to - from)) * slots))
  }
  return count >= 12 && seen.size >= slots * 0.25
}

function findWalls(
  p: Patches,
  seen: number[],
  rays: Rays,
  bottom: number,
  barred: Set<number>,
  covers: Cover[],
) {
  const upright = seen.filter(
    (i) =>
      Math.abs(p.normal[3 * i + 1]) < 0.35 &&
      ![label.floor, label.ceiling].includes(p.label[i]) &&
      !barred.has(i),
  )
  const walls: Wall[] = []
  const taken = new Set<number>()
  if (!upright.length) return { walls, taken }
  const votesFor = [0.3, 1, 0, 0, 0, 0, 1, 0.6]
  const fitsFor = [0.1, 1, 0, 0, 0, 0, 0.1, 0.1]
  const weight = (i: number) => p.area[i] * (votesFor[p.label[i]] ?? 0.3)
  const pull = (i: number) => p.area[i] * (fitsFor[p.label[i]] ?? 0.1)
  const labelledArea = upright.reduce((n, i) => n + (p.label[i] === label.wall ? p.area[i] : 0), 0)
  const middle: Flat = [0, 2].map(
    (k) => upright.reduce((n, i) => n + p.at[3 * i + k], 0) / upright.length,
  ) as Flat
  const reach = upright.reduce(
    (n, i) => Math.max(n, Math.hypot(p.at[3 * i] - middle[0], p.at[3 * i + 2] - middle[1])),
    0,
  )
  const bin = 0.04,
    turns = 180,
    offsets = Math.ceil((2 * reach) / bin) + 4
  const votes = new Float64Array(turns * offsets)
  const vote = (i: number, sign: number) => {
    const turn = Math.round((Math.atan2(p.normal[3 * i + 2], p.normal[3 * i]) / (2 * Math.PI)) * turns)
    for (let k = -2; k <= 2; k++) {
      const t = (turn + k + 2 * turns) % turns
      const angle = (t * 2 * Math.PI) / turns
      const r =
        (p.at[3 * i] - middle[0]) * Math.cos(angle) + (p.at[3 * i + 2] - middle[1]) * Math.sin(angle) + reach
      const at = t * offsets + Math.floor(r / bin) + 1
      const w = sign * weight(i) * (1 - Math.abs(k) * 0.25)
      votes[at - 1] += w / 2
      votes[at] += w
      votes[at + 1] += w / 2
    }
  }
  for (const i of upright) vote(i, 1)
  const open = new Set(upright)
  const sheets: (() => void)[] = []
  for (let round = 0; round < 60 && open.size; round++) {
    let peak = 0
    for (let k = 1; k < votes.length; k++) if (votes[k] > votes[peak]) peak = k
    if (votes[peak] < 0.12) break
    const angle = (Math.floor(peak / offsets) * 2 * Math.PI) / turns
    const normal: Flat = [Math.cos(angle), Math.sin(angle)]
    let line: Line = {
      normal,
      along: [normal[1], -normal[0]],
      offset: ((peak % offsets) - 0.5) * bin - reach + middle[0] * normal[0] + middle[1] * normal[1],
    }
    const near = (band: number, cosine: number) =>
      [...open].filter(
        (i) =>
          Math.abs(across(line, p.at[3 * i], p.at[3 * i + 2])) < band &&
          p.normal[3 * i] * line.normal[0] + p.normal[3 * i + 2] * line.normal[1] > cosine,
      )
    for (const band of [0.12, 0.09, settings.wallBand, settings.wallBand])
      line = fitLine(p, near(band, 0.85), pull, line.normal) ?? line
    const around = near(settings.wallBand, 0.85)
    const [low, high] = quantiles(
      around.map((i): Flat => [across(line, p.at[3 * i], p.at[3 * i + 2]), pull(i)]),
      [0.16, 0.84],
    )
    const tight = Math.max(0.02, high - low)
    line =
      fitLine(
        p,
        around.filter((i) => Math.abs(across(line, p.at[3 * i], p.at[3 * i + 2]) - (low + high) / 2) < tight),
        pull,
        line.normal,
      ) ?? line
    const ids = near(settings.wallBand, 0.7)
    for (const i of ids) {
      vote(i, -1)
      open.delete(i)
    }
    if (!ids.length) {
      votes[peak] = 0
      continue
    }
    const crossings = passes(rays, line)
    const pieces = standingRuns(p, ids, line, crossings, bottom)
    const groups: Part[][] = []
    for (const [from, to] of pieces) {
      const last = groups.at(-1)?.at(-1)
      const gap = last ? from - last.to : Infinity
      const open = last && gap <= settings.hiddenGap && throughGap(crossings, last.to, from, bottom)
      const part: Part = { status: 'observed', from, to }
      const covered =
        last &&
        covers.some((cover) => {
          const ends = [pointOn(cover, cover.low), pointOn(cover, cover.high)] as const
          const [a, b] = spanOn(line, ...ends)
          return (
            alike(cover, line) > 0.95 &&
            across(line, ...ends[0]) > settings.sameWall &&
            Math.min(b, from) - Math.max(a, last.to) > 0.7 * gap
          )
        })
      if (!last || gap > (open ? settings.openGap : covered ? Infinity : settings.hiddenGap))
        groups.push([part])
      else groups.at(-1)?.push({ status: open ? 'opening' : 'inferred', from: last.to, to: from }, part)
    }
    for (const parts of groups) {
      const from = parts[0].from,
        to = parts[parts.length - 1].to
      const own = ids.filter((i) => {
        const t = p.at[3 * i] * line.along[0] + p.at[3 * i + 2] * line.along[1]
        return t > from - 0.05 && t < to + 0.05
      })
      const area = own.reduce((n, i) => n + p.area[i], 0)
      const known = own.reduce(
        (n, i) => n + ([label.wall, label.window].includes(p.label[i]) ? p.area[i] : 0),
        0,
      )
      const [low, high] = quantiles(
        own.map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
        [0.02, 0.98],
      )
      const seenLength = parts.reduce(
        (n, part) => n + (part.status === 'observed' ? part.to - part.from : 0),
        0,
      )
      const labelled = known >= settings.wallLabelled * area
      if (seenLength < settings.wallLength || high - low < settings.wallHeight) continue
      const build = (labelled: boolean) => {
        const twin = walls.find(
          (wall) =>
            wall.normal[0] * line.normal[0] + wall.normal[1] * line.normal[1] > 0.98 &&
            Math.abs(across(wall, ...pointOn(line, (from + to) / 2))) < settings.sameWall &&
            Math.min(wall.high.at, to) - Math.max(wall.low.at, from) > (to - from) / 2,
        )
        for (const i of own) taken.add(i)
        if (twin) {
          twin.spread = Math.max(twin.spread, Math.abs(across(twin, ...pointOn(line, (from + to) / 2))) / 2)
          for (const i of own) if ([label.door, label.window].includes(p.label[i])) twin.leaves.push(i)
          return
        }
        const spread = Math.sqrt(
          own.reduce((n, i) => n + pull(i) * across(line, p.at[3 * i], p.at[3 * i + 2]) ** 2, 0) /
            own.reduce((n, i) => n + pull(i), 0),
        )
        const sigma = p.from === 'depth' ? settings.depthEdgeSigma : settings.edgeSigma
        const end = (at: number, direction: number): WallEnd => {
          const beyond = crossings.filter(([t, y]) => {
            const d = (t - at) * direction
            return d > 0.05 && d < 0.4 && y > bottom + 0.1 && y < high
          }).length
          return { at, sigma: Math.max(sigma, spread), is: beyond >= 20 ? 'edge' : 'open' }
        }
        walls.push({
          ...line,
          id: '',
          openings: [],
          leaves: [],
          ids: own,
          low: end(from, -1),
          high: end(to, 1),
          parts,
          bottom: low,
          top: high,
          spread,
          labelled,
        })
      }
      if (!labelled) {
        const past = crossings.filter(([t, y]) => t > from && t < to && y > low && y < high).length
        let on = 0
        for (let i = 0; i < 3 * rays.count; i += 3) {
          const t = rays.end[i] * line.along[0] + rays.end[i + 2] * line.along[1]
          if (t > from && t < to && Math.abs(across(line, rays.end[i], rays.end[i + 2])) < 0.1) on++
        }
        if (past > 0.1 * on) continue
        if (
          high - low < settings.wallShapeHeight ||
          high - bottom < settings.wallShapeTop ||
          seenLength < (labelledArea > 1 ? 2 : 1)
        ) {
          const doors = own.reduce((n, i) => n + (p.label[i] === label.door ? p.area[i] : 0), 0)
          if (high - low > settings.sheetHeight && high - bottom > settings.sheetTop)
            sheets.push(() => {
              const meets = [from, to].every((at) => walls.some((wall) => meeting(line, at, wall) !== null))
              const named = known + doors >= settings.wallLabelled * area
              if (meets && (named || !standsBefore(line, from, to, hullsOf(walls)))) build(named)
            })
          continue
        }
      }
      build(labelled)
    }
  }
  for (const sheet of sheets) sheet()
  for (const wall of walls)
    for (const i of upright) {
      const d = across(wall, p.at[3 * i], p.at[3 * i + 2]),
        t = p.at[3 * i] * wall.along[0] + p.at[3 * i + 2] * wall.along[1]
      const facing = p.normal[3 * i] * wall.normal[0] + p.normal[3 * i + 2] * wall.normal[1]
      if (taken.has(i) || p.label[i] !== label.door || facing < 0.7) continue
      if (d > settings.wallBand || d < -settings.leafDepth || t < wall.low.at || t > wall.high.at) continue
      wall.leaves.push(i)
      taken.add(i)
    }

  joinCorners(walls)
  return { walls, taken }
}

function joinCorners(walls: Wall[]) {
  const joins: (() => void)[] = []
  for (const wall of walls)
    for (const side of ['low', 'high'] as const) {
      let best: { at: number; gap: number; other: Wall; sigma: number } | null = null
      for (const other of walls) {
        const at = meeting(wall, wall[side].at, other)
        if (at === null) continue
        const gap = Math.abs(at - wall[side].at)
        if (gap >= (best?.gap ?? Infinity)) continue
        best = { at, gap, other, sigma: Math.max(settings.edgeSigma, other.spread / 2) }
      }
      if (!best) continue
      const { at, other, sigma } = best
      joins.push(() => {
        const old = wall[side].at
        const last = side === 'low' ? wall.parts[0] : wall.parts[wall.parts.length - 1]
        const outward = side === 'low' ? old - at : at - old
        if (outward > 0.08) {
          const part: Part = { status: 'inferred', from: Math.min(at, old), to: Math.max(at, old) }
          if (side === 'low') wall.parts.unshift(part)
          else wall.parts.push(part)
        } else if (side === 'low') last.from = Math.min(at, last.to)
        else last.to = Math.max(at, last.from)
        wall[side] = { at, sigma, is: 'corner', with: other }
      })
    }
  for (const join of joins) join()
}

type Hull = Line & {
  low: number
  high: number
  bottom: number
  top: number
  labelled: boolean
  walls: Wall[]
}
type Cover = Line & { low: number; high: number }

const spanOn = (line: Line, from: Flat, to: Flat): Flat => {
  const a = from[0] * line.along[0] + from[1] * line.along[1],
    b = to[0] * line.along[0] + to[1] * line.along[1]
  return [Math.min(a, b), Math.max(a, b)]
}
const alike = (a: Line, b: Line) => a.normal[0] * b.normal[0] + a.normal[1] * b.normal[1]

function hullsOf(walls: Wall[]) {
  const hulls: Hull[] = []
  for (const wall of [...walls].sort((a, b) => b.high.at - b.low.at - (a.high.at - a.low.at))) {
    const { normal, along, offset } = wall
    hulls.push({
      normal,
      along,
      offset,
      low: wall.low.at,
      high: wall.high.at,
      bottom: wall.bottom,
      top: wall.top,
      labelled: wall.labelled,
      walls: [wall],
    })
  }
  for (let changed = true; changed; ) {
    changed = false
    for (let b = hulls.length - 1; b > 0 && !changed; b--)
      for (let a = 0; a < b && !changed; a++) {
        const one = hulls[a],
          two = hulls[b]
        const ends = [pointOn(two, two.low), pointOn(two, two.high)] as const
        const [low, high] = spanOn(one, ...ends)
        if (alike(one, two) < 0.99 || ends.some((at) => Math.abs(across(one, ...at)) > settings.collinear))
          continue
        if (Math.max(low - one.high, one.low - high) > settings.hullGap) continue
        one.low = Math.min(one.low, low)
        one.high = Math.max(one.high, high)
        one.bottom = Math.min(one.bottom, two.bottom)
        one.top = Math.max(one.top, two.top)
        one.labelled ||= two.labelled
        one.walls.push(...two.walls)
        hulls.splice(b, 1)
        changed = true
      }
  }
  return hulls
}

function standsBefore(line: Line, from: number, to: number, hulls: Hull[]) {
  const ends = [pointOn(line, from), pointOn(line, to)] as const
  return hulls.some((hull) => {
    const d = across(hull, ...mix(ends[0], ends[1], 0.5))
    if (alike(hull, line) < 0.95 || d < settings.sameWall) return false
    const [low, high] = spanOn(hull, ...ends)
    const shared = Math.min(high, hull.high + 0.3) - Math.max(low, hull.low - 0.3)
    if (shared < (high - low) / 2) return false
    return hull.labelled || (d < 1.5 && hull.high - hull.low > to - from + 0.3)
  })
}

function passedBySides(wall: Wall, walls: Wall[]) {
  return walls.some((side) => {
    if (!side.labelled || Math.abs(alike(wall, side)) > 0.35) return false
    const ends = [side.low.at, side.high.at].map((t) => pointOn(side, t))
    const [a, b] = ends.map((at) => across(wall, ...at))
    if (Math.max(a, b) < 0.3 || Math.min(a, b) > -settings.sameWall) return false
    const [x, z] = mix(ends[0], ends[1], a / (a - b))
    const t = x * wall.along[0] + z * wall.along[1]
    return t > wall.low.at - 0.6 && t < wall.high.at + 0.6
  })
}

function namedBehind(p: Patches, seen: number[], wall: Wall) {
  let area = 0
  for (const i of seen) {
    if (p.label[i] !== label.wall) continue
    const x = p.at[3 * i],
      z = p.at[3 * i + 2]
    const t = x * wall.along[0] + z * wall.along[1],
      d = across(wall, x, z)
    const facing = p.normal[3 * i] * wall.normal[0] + p.normal[3 * i + 2] * wall.normal[1]
    if (facing > 0.95 && d < -settings.sameWall && t > wall.low.at - 1 && t < wall.high.at + 1)
      area += p.area[i]
  }
  return area > settings.namedArea
}

function recessesOf(p: Patches, seen: number[], hull: Hull) {
  const parts = hull.walls
    .flatMap((wall) =>
      wall.parts.filter((part) => part.status === 'observed').map((part) => ({ wall, part })),
    )
    .map(({ wall, part }) => spanOn(hull, pointOn(wall, part.from), pointOn(wall, part.to)))
    .sort((a, b) => a[0] - b[0])
  const gaps: Flat[] = []
  let reached = parts[0]?.[1] ?? 0
  for (const [from, to] of parts) {
    if (from - reached > 0.2) gaps.push([reached, from])
    reached = Math.max(reached, to)
  }
  return gaps.map(([from, to]) => {
    const depths = [
      [from, 1],
      [to, -1],
    ].map(([edge, sign]) => {
      const bins = new Map<number, number>()
      for (const i of seen) {
        const x = p.at[3 * i],
          z = p.at[3 * i + 2]
        const facing = (p.normal[3 * i] * hull.along[0] + p.normal[3 * i + 2] * hull.along[1]) * sign
        if (facing < 0.7 || Math.abs(x * hull.along[0] + z * hull.along[1] - edge) > 0.15) continue
        const k = Math.floor(-across(hull, x, z) / 0.1)
        bins.set(k, (bins.get(k) ?? 0) + p.area[i])
      }
      let deep = 0
      while ((bins.get(deep) ?? 0) > 0.03 || (bins.get(deep + 1) ?? 0) > 0.03) deep++
      return deep * 0.1
    })
    const depth = Math.min(...depths)
    return { from, to, depth: depth > settings.recess ? 0 : depth }
  })
}

function reachOut(hull: Hull, walls: Wall[], side: 'low' | 'high') {
  const sign = side === 'low' ? -1 : 1
  if (!hull.labelled) return hull[side]
  const loose = hull.walls.some((wall) =>
    (['low', 'high'] as const).some((end) => {
      const [x, z] = pointOn(wall, wall[end].at)
      const t = x * hull.along[0] + z * hull.along[1]
      return Math.abs(t - hull[side]) < 0.02 && wall[end].is !== 'corner'
    }),
  )
  if (!loose) return hull[side]
  let best = Infinity
  for (const wall of walls) {
    if (Math.abs(alike(hull, wall)) > 0.9) continue
    const ends = [wall.low.at, wall.high.at].map((t) => pointOn(wall, t))
    const [a, b] = ends.map((at) => across(hull, ...at))
    if (Math.max(a, b) < 0.3 || Math.min(a, b) > -1) continue
    const [x, z] = mix(ends[0], ends[1], a / (a - b))
    const gap = (x * hull.along[0] + z * hull.along[1] - hull[side]) * sign
    if (gap > 0.2 && gap < best) best = gap
  }
  return best < settings.hullGap ? hull[side] + sign * (best + 0.05) : hull[side]
}

const wentPast = (hull: Hull, eyes: XYZ[]) =>
  eyes.some(([x, , z]) => {
    const t = x * hull.along[0] + z * hull.along[1]
    return across(hull, x, z) < -0.1 && t > hull.low && t < hull.high
  })

function beyondHulls(p: Patches, seen: number[], walls: Wall[], eyes: XYZ[]) {
  const outside = new Map<number, Hull>()
  if (!eyes.length) return outside
  for (const own of hullsOf(walls)) {
    const hull = { ...own, low: reachOut(own, walls, 'low'), high: reachOut(own, walls, 'high') }
    if (wentPast(hull, eyes)) continue
    const tall = hull.top - hull.bottom > 1.6
    const behind = seen.filter((i) => {
      const leaf = p.label[i] === label.door || p.label[i] === label.window
      const level = p.normal[3 * i + 1] > 0.7
      return (
        across(hull, p.at[3 * i], p.at[3 * i + 2]) <
        -(level ? 0.03 : leaf ? settings.leafDepth : settings.beyond)
      )
    })
    if (!behind.length) continue
    const recesses = recessesOf(p, seen, hull)
    for (const i of behind) {
      if (outside.has(i)) continue
      const [x, y, z] = [p.at[3 * i], p.at[3 * i + 1], p.at[3 * i + 2]]
      const d = across(hull, x, z),
        t = x * hull.along[0] + z * hull.along[1]
      const slack = p.normal[3 * i + 1] > 0.7 ? 0 : 0.2
      if (recesses.some((r) => r.depth && t > r.from - 0.15 && t < r.to + 0.15 && -d < r.depth + slack))
        continue
      let all = 0,
        past = 0
      for (let n = 0; n < eyes.length; n++) {
        if (!((p.views[i * p.stride + (n >> 3)] >> (n & 7)) & 1)) continue
        all++
        const [ex, ey, ez] = eyes[n]
        const from = across(hull, ex, ez)
        if (from <= 0) continue
        const s = from / (from - d)
        const at = (ex + s * (x - ex)) * hull.along[0] + (ez + s * (z - ez)) * hull.along[1]
        if (at > hull.low && at < hull.high && (tall || ey + s * (y - ey) < hull.top + 0.05)) past++
      }
      if (all && past >= 0.9 * all) outside.set(i, hull)
    }
  }
  return outside
}

function settleWalls(p: Patches, seen: number[], rays: Rays, bottom: number, eyes: XYZ[]) {
  const barred = new Set<number>()
  const covers: Cover[] = []
  const outside = new Map<number, Hull>()
  let inside = seen
  for (let pass = 0; ; pass++) {
    const found = findWalls(p, inside, rays, bottom, barred, covers)
    const fronts = found.walls.filter(
      (wall) =>
        !wall.labelled &&
        (namedBehind(p, inside, wall) ||
          passedBySides(wall, found.walls) ||
          standsBefore(
            wall,
            wall.low.at,
            wall.high.at,
            hullsOf(found.walls.filter((other) => other !== wall)),
          )),
    )
    for (const { normal, along, offset, low, high, ids, leaves } of fronts) {
      covers.push({ normal, along, offset, low: low.at, high: high.at })
      for (const i of [...ids, ...leaves]) barred.add(i)
    }
    if (fronts.length && pass < 12) continue
    const more =
      fronts.length || pass >= 12 ? new Map<number, Hull>() : beyondHulls(p, inside, found.walls, eyes)
    if (more.size) {
      for (const [i, hull] of more) outside.set(i, hull)
      inside = inside.filter((i) => !more.has(i))
      continue
    }
    markCrossings(p, found.walls, outside)
    return { ...found, inside, outside }
  }
}

function markCrossings(p: Patches, walls: Wall[], outside: Map<number, Hull>) {
  for (const wall of walls)
    for (const side of ['low', 'high'] as const) {
      const sign = side === 'low' ? -1 : 1
      let area = 0
      for (const i of outside.keys()) {
        const x = p.at[3 * i],
          z = p.at[3 * i + 2]
        const past = (x * wall.along[0] + z * wall.along[1] - wall[side].at) * sign
        const facing = p.normal[3 * i] * wall.normal[0] + p.normal[3 * i + 2] * wall.normal[1]
        if (past > 0 && past < 2 && facing > 0.7 && Math.abs(across(wall, x, z)) < 0.1) area += p.area[i]
      }
      if (area < 0.1) continue
      const [x, z] = pointOn(wall, wall[side].at)
      const met = walls
        .filter(
          (other) => Math.abs(alike(wall, other)) < 0.93 && Math.abs(across(other, x, z)) < settings.corner,
        )
        .sort((a, b) => Math.abs(across(a, x, z)) - Math.abs(across(b, x, z)))[0]
      const { at, sigma } = wall[side]
      wall[side] = { at, sigma, is: 'crossing', ...(met ? { with: met } : {}) }
    }
}

type Side = Status
type Rect = {
  u: Flat
  v: Flat
  along: Span
  across: Span
  sides: [Side, Side, Side, Side]
  walled: number[]
  taken?: { side: number; seen: number }
  fill: number
}
type Thing = {
  id: string
  kind: 'table' | 'seat' | 'door' | 'object'
  ids: number[]
  level: number
  bottom: number
  top: number
  topSeen: boolean
  rect: Rect
  on?: Thing
  wall?: Wall
}

function rectCorners({ u, v, along, across }: Rect): Flat[] {
  const at = (a: number, b: number): Flat => [u[0] * a + v[0] * b, u[1] * a + v[1] * b]
  return [
    at(along.low.at, across.low.at),
    at(along.high.at, across.low.at),
    at(along.high.at, across.high.at),
    at(along.low.at, across.high.at),
  ]
}

function fitRect(p: Patches, ids: number[], yaws: number[]): Rect {
  const every = Math.max(1, Math.floor(ids.length / 3000))
  const sample = ids.filter((_, n) => n % every === 0)
  const size = (angle: number) => {
    const c = Math.cos(angle),
      s = Math.sin(angle)
    return [
      [c, s],
      [-s, c],
    ].reduce((area, [x, z]) => {
      const [low, high] = quantiles(
        sample.map((i): Flat => [p.at[3 * i] * x + p.at[3 * i + 2] * z, p.area[i]]),
        [0.01, 0.99],
      )
      return area * (high - low + 0.02)
    }, 1)
  }
  const { cell } = settings
  const filled = (angle: number) => {
    const cells = new Set<string>()
    for (const i of ids) {
      const x = p.at[3 * i],
        z = p.at[3 * i + 2]
      const a = x * Math.cos(angle) + z * Math.sin(angle),
        b = z * Math.cos(angle) - x * Math.sin(angle)
      cells.add(`${Math.floor(a / cell)},${Math.floor(b / cell)}`)
    }
    return Math.min(1, (cells.size * cell * cell) / Math.max(size(angle), cell * cell))
  }
  const yaw = yaws.reduce((a, b) => (size(b) < 0.97 * size(a) ? b : a))
  let best = yaw,
    least = size(yaw) / 1.08
  const degree = Math.PI / 180
  for (const step of [3, 0.5]) {
    const centre = best
    const wide = step === 3 ? 45 : 3
    for (let d = -wide; d < wide; d += step) {
      const area = size(centre + d * degree)
      if (area < least) {
        best = centre + d * degree
        least = area
      }
    }
  }
  if (filled(best) < settings.plainFill && size(yaw) < 1.5 * least) best = yaw
  let u: Flat = [Math.cos(best), Math.sin(best)],
    v: Flat = [-u[1], u[0]]
  let along = extentOf(p, ids, u, settings.footprintShare),
    across = extentOf(p, ids, v, settings.footprintShare)
  if (across.high.at - across.low.at > along.high.at - along.low.at) {
    ;[u, v] = [v, [-u[0], -u[1]]]
    along = across
    across = extentOf(p, ids, v, settings.footprintShare)
  }
  return {
    u,
    v,
    along,
    across,
    sides: ['observed', 'observed', 'observed', 'observed'],
    walled: [],
    fill: filled(best),
  }
}

type Clump = {
  kind: number
  ids: number[]
  area: number
  box: [number, number, number, number]
  bottom: number
  top: number
}

function levelOf(p: Patches, ids: number[]) {
  const bins = new Map<number, number>()
  for (const i of ids) {
    if (p.normal[3 * i + 1] < 0.8) continue
    const k = Math.floor(p.at[3 * i + 1] / 0.02)
    bins.set(k, (bins.get(k) ?? 0) + p.area[i])
  }
  let best = 0,
    area = 0
  for (const k of bins.keys()) {
    const here = (bins.get(k - 1) ?? 0) + (bins.get(k) ?? 0) * 2 + (bins.get(k + 1) ?? 0)
    if (here > area) {
      area = here
      best = k
    }
  }
  const heights = ids
    .filter((i) => p.normal[3 * i + 1] > 0.8 && Math.abs(p.at[3 * i + 1] - (best + 0.5) * 0.02) < 0.04)
    .map((i): Flat => [p.at[3 * i + 1], p.area[i]])
  return heights.length ? quantiles(heights, [0.5])[0] : null
}

function clearTables(p: Patches, clumps: Clump[], yaw: number): Clump[] {
  let rest = clumps
  for (const table of clumps.filter((c) => c.kind === 1 && c.area > 0.3)) {
    const level = levelOf(p, table.ids)
    if (level === null) continue
    const near = rest.filter((c) => c === table || (c.kind === 0 && overlap(c.box, table.box) >= 0.5))
    const all = near.flatMap((c) => c.ids)
    const lower = all.filter((i) => p.at[3 * i + 1] <= level + 0.04),
      upper = all.filter((i) => p.at[3 * i + 1] > level + 0.04)
    rest = rest.filter((c) => !near.includes(c))
    rest.push(clumpOf(p, 1, lower, yaw), ...clumpsOf(p, upper, yaw, true))
  }
  return rest.sort((a, b) => b.area - a.area)
}

function clumpOf(p: Patches, kind: number, ids: number[], yaw: number): Clump {
  const along = (x: number, z: number) =>
    quantiles(
      ids.map((i): Flat => [p.at[3 * i] * x + p.at[3 * i + 2] * z, p.area[i]]),
      [0.01, 0.99],
    )
  const [left, right] = along(Math.cos(yaw), Math.sin(yaw)),
    [near, far] = along(-Math.sin(yaw), Math.cos(yaw))
  const [bottom, top] = quantiles(
    ids.map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
    [0.01, 0.99],
  )
  return {
    kind,
    ids,
    area: ids.reduce((n, i) => n + p.area[i], 0),
    box: [left - 0.02, near - 0.02, right + 0.02, far + 0.02],
    bottom,
    top,
  }
}

function clumpsOf(p: Patches, ids: number[], yaw: number, unlabelled = false): Clump[] {
  const { voxel } = settings
  type Cell = {
    key: [number, number, number]
    ids: number[]
    areas: Float64Array
    kind: number
    parent: number
  }
  const kinds = [0, 0, 0, 0, 1, 2, 0, 3]
  const cells: Cell[] = []
  const index = new Map<number, number>()
  const keyOf = (x: number, y: number, z: number) => ((x + 4096) * 8192 + y + 4096) * 8192 + z + 4096
  for (const i of ids) {
    const key = [0, 1, 2].map((k) => Math.floor(p.at[3 * i + k] / voxel)) as Cell['key']
    const at = index.get(keyOf(...key)) ?? cells.length
    if (at === cells.length) {
      index.set(keyOf(...key), at)
      cells.push({ key, ids: [], areas: new Float64Array(4), kind: 0, parent: at })
    }
    cells[at].ids.push(i)
    cells[at].areas[unlabelled ? 0 : (kinds[p.label[i]] ?? 0)] += p.area[i]
  }
  const around = (cell: Cell) => {
    const list: number[] = []
    for (let x = -1; x <= 1; x++)
      for (let y = -1; y <= 1; y++)
        for (let z = -1; z <= 1; z++) {
          const at = index.get(keyOf(cell.key[0] + x, cell.key[1] + y, cell.key[2] + z))
          if (at !== undefined) list.push(at)
        }
    return list
  }
  const most = (areas: Float64Array) => areas.indexOf(Math.max(...areas))
  const neighbours = cells.map(around)
  for (const [n, cell] of cells.entries()) {
    const areas = new Float64Array(4)
    for (const other of neighbours[n]) for (let k = 0; k < 4; k++) areas[k] += cells[other].areas[k]
    const own = most(cell.areas)
    cell.kind = areas[own] < 0.3 * areas.reduce((a, b) => a + b, 0) ? most(areas) : own
  }
  const root = (n: number): number => {
    while (cells[n].parent !== n) {
      cells[n].parent = cells[cells[n].parent].parent
      n = cells[n].parent
    }
    return n
  }
  for (const [n, cell] of cells.entries())
    for (const other of neighbours[n])
      if (cells[other].kind === cell.kind) cells[root(other)].parent = root(n)
  const groups = new Map<number, number[]>()
  for (const [n, cell] of cells.entries()) {
    const list = groups.get(root(n)) ?? []
    for (const i of cell.ids) list.push(i)
    groups.set(root(n), list)
  }
  const found = [...groups]
    .map(([n, own]) => clumpOf(p, cells[n].kind, own, yaw))
    .sort((a, b) => b.area - a.area)
  if (unlabelled) return found
  const rest = found.splice(settings.mostClumps)
  const joined = joinClumps(p, clearTables(p, found, yaw).slice(0, settings.mostClumps), yaw)
  return [...joined, ...rest]
}

function joinClumps(p: Patches, clumps: Clump[], yaw: number) {
  for (let changed = true; changed; ) {
    changed = false
    for (let small = clumps.length - 1; small > 0 && !changed; small--)
      for (let large = 0; large < small && !changed; large++) {
        const a = clumps[large],
          b = clumps[small]
        const inside = overlap(b.box, a.box)
        const within = b.top <= a.top + 0.03 && b.bottom >= a.bottom - 0.4
        const joins =
          a.kind === b.kind && a.kind !== 0
            ? Math.max(inside, overlap(a.box, b.box)) >= 0.5
            : inside >= 0.7 && within && (a.kind === 0 || b.kind === 0 || b.area < 0.25 * a.area)
        if (!joins) continue
        const kind = a.kind || (b.area > 0.3 * a.area ? b.kind : 0)
        clumps.splice(small, 1)
        clumps[large] = clumpOf(p, kind, a.ids.concat(b.ids), yaw)
        changed = true
      }
  }
  return clumps
}

function overlap(a: Clump['box'], b: Clump['box']) {
  const wide = Math.min(a[2], b[2]) - Math.max(a[0], b[0]),
    deep = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
  return wide > 0 && deep > 0 ? (wide * deep) / ((a[2] - a[0]) * (a[3] - a[1])) : 0
}

function topOf(p: Patches, { ids, top, box, kind }: Clump) {
  const table = kind === 1 ? levelOf(p, ids) : null
  if (table !== null) return { top: table, topSeen: true }
  const up = ids.filter((i) => p.normal[3 * i + 1] > 0.8)
  const bins = new Map<number, number>()
  for (const i of up) {
    const k = Math.floor(p.at[3 * i + 1] / 0.02)
    bins.set(k, (bins.get(k) ?? 0) + p.area[i])
  }
  const enough = Math.max(0.01, 0.12 * (box[2] - box[0]) * (box[3] - box[1]))
  const area = (k: number) => (bins.get(k - 1) ?? 0) + (bins.get(k) ?? 0) + (bins.get(k + 1) ?? 0)
  const highest = [...bins.keys()].filter((k) => area(k) >= enough).sort((a, b) => b - a)
  let peak = highest[0]
  if (peak === undefined || top - (peak + 0.5) * 0.02 > 0.1) {
    const total = ids.reduce((n, i) => n + p.area[i], 0)
    const [highest] = quantiles(
      ids.map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
      [Math.max(0.99, 1 - 0.01 / total)],
    )
    return { top: highest, topSeen: false }
  }
  for (const k of highest) if (peak - k <= 3 && area(k) > area(peak)) peak = k
  const level = quantiles(
    up
      .filter((i) => Math.abs(p.at[3 * i + 1] - (peak + 0.5) * 0.02) < 0.04)
      .map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
    [0.5],
  )[0]
  return { top: level, topSeen: true }
}

function boardOf(p: Patches, ids: number[], top: number) {
  const level = ids.filter((i) => p.at[3 * i + 1] > top - 0.08)
  const named = level.filter((i) => p.label[i] === label.table)
  const area = (list: number[]) => list.reduce((n, i) => n + p.area[i], 0)
  return area(named) > area(level) / 2 ? named : level
}

type Ground = {
  levels: number[]
  base: number
  under: (x: number, z: number) => number
  step: (x: number, z: number) => number
  left: number
}

function levelUnder(p: Patches, ids: number[], ground: Ground) {
  if (ground.levels.length < 2) return 0
  const areas = ground.levels.map(() => 0)
  for (const i of ids) areas[ground.under(p.at[3 * i], p.at[3 * i + 2])] += p.area[i]
  return areas.indexOf(Math.max(...areas))
}

function groundOf(p: Patches, seen: number[], floor: number | null, base: number): Ground {
  if (floor === null) return { levels: [], base, under: () => 0, step: () => base, left: 0 }
  const levels = [floor]
  const area = (ids: number[]) => ids.reduce((n, i) => n + p.area[i], 0)
  const classed = seen.filter((i) => p.label[i] === label.floor && p.normal[3 * i + 1] > 0.8)
  let rest = classed.filter((i) => Math.abs(p.at[3 * i + 1] - floor) > settings.floorStep)
  while (levels.length < 8 && area(rest) > settings.floorArea) {
    const bins = new Map<number, number>()
    for (const i of rest) {
      const k = Math.floor(p.at[3 * i + 1] / 0.04)
      for (const at of [k - 1, k, k + 1]) bins.set(at, (bins.get(at) ?? 0) + p.area[i])
    }
    const [peak, most] = [...bins].reduce((a, b) => (b[1] > a[1] ? b : a))
    if (most < settings.floorArea) break
    const y = quantiles(
      rest
        .filter((i) => Math.abs(p.at[3 * i + 1] - (peak + 0.5) * 0.04) < 0.07)
        .map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
      [0.5],
    )[0]
    levels.push(y)
    rest = rest.filter((i) => Math.abs(p.at[3 * i + 1] - y) > settings.floorStep)
  }
  const left = area(rest)
  if (levels.length === 1) return { levels, base, under: () => 0, step: () => floor, left }
  const cell = 0.1
  let x0 = Infinity,
    z0 = Infinity,
    x1 = -Infinity,
    z1 = -Infinity
  for (const i of seen) {
    x0 = Math.min(x0, p.at[3 * i])
    x1 = Math.max(x1, p.at[3 * i])
    z0 = Math.min(z0, p.at[3 * i + 2])
    z1 = Math.max(z1, p.at[3 * i + 2])
  }
  const columns = Math.floor((x1 - x0) / cell) + 1,
    rows = Math.floor((z1 - z0) / cell) + 1
  const votes = levels.map(() => new Float32Array(columns * rows))
  const cellOf = (x: number, z: number) =>
    Math.min(rows - 1, Math.max(0, Math.floor((z - z0) / cell))) * columns +
    Math.min(columns - 1, Math.max(0, Math.floor((x - x0) / cell)))
  for (const i of classed) {
    const n = levels.findIndex((y) => Math.abs(p.at[3 * i + 1] - y) <= settings.floorStep)
    if (n >= 0) votes[n][cellOf(p.at[3 * i], p.at[3 * i + 2])] += p.area[i]
  }
  const map = new Int8Array(columns * rows).fill(-1)
  let edge: number[] = []
  for (let k = 0; k < map.length; k++) {
    const own = votes.map((v) => v[k])
    const most = Math.max(...own)
    if (most <= 0) continue
    map[k] = own.indexOf(most)
    edge.push(k)
  }
  while (edge.length) {
    const next: number[] = []
    for (const k of edge)
      for (const other of [k - 1, k + 1, k - columns, k + columns]) {
        if (other < 0 || other >= map.length || map[other] >= 0) continue
        if (Math.abs((other % columns) - (k % columns)) > 1) continue
        map[other] = map[k]
        next.push(other)
      }
    edge = next
  }
  const under = (x: number, z: number) => Math.max(0, map[cellOf(x, z)])
  const step = (x: number, z: number) => {
    let top = -Infinity
    for (const dx of [-cell, 0, cell])
      for (const dz of [-cell, 0, cell]) top = Math.max(top, levels[under(x + dx, z + dz)])
    return top
  }
  return { levels, base, under, step, left }
}

function meetWalls(rect: Rect, walls: Wall[]) {
  const middle: Flat = mix(rectCorners(rect)[0], rectCorners(rect)[2], 0.5)
  for (const [axis, span] of [
    [rect.u, rect.along],
    [rect.v, rect.across],
  ] as const)
    for (const wall of walls) {
      const turn = wall.normal[0] * axis[0] + wall.normal[1] * axis[1]
      const t = middle[0] * wall.along[0] + middle[1] * wall.along[1]
      if (Math.abs(turn) < 0.98 || t < wall.low.at || t > wall.high.at) continue
      const side = turn > 0 ? span.low : span.high
      const at = middle[0] * axis[0] + middle[1] * axis[1] - across(wall, ...middle) * Math.sign(turn)
      const gap = Math.abs(side.at - at)
      if (gap > settings.besideWall + 0.01) continue
      side.sigma = Math.max(side.sigma, gap / 2)
      side.at = at
      rect.walled.push([rect.across.low, rect.along.high, rect.across.high, rect.along.low].indexOf(side))
    }
}

function findThings(p: Patches, ids: number[], walls: Wall[], ground: Ground, yaw: number) {
  const clumps = clumpsOf(p, ids, yaw)
  const names = ['object', 'table', 'seat', 'door'] as const
  const yaws = [yaw, ...walls.map((wall) => Math.atan2(wall.normal[1], wall.normal[0]))]
  const pairs: [Thing, Clump][] = []
  let small = 0,
    fragments = 0
  for (const clump of clumps) {
    if (clump.area < settings.objectArea / 2) {
      small++
      continue
    }
    const top = topOf(p, clump)
    const board = clump.kind === 1 ? boardOf(p, clump.ids, top.top) : []
    const rect = fitRect(p, board.length ? board : clump.ids, yaws)
    meetWalls(rect, walls)
    const long = rect.along.high.at - rect.along.low.at
    if (clump.area < settings.objectArea / 2 || long < settings.objectSide) {
      small++
      continue
    }
    const wallish = clump.ids.reduce((n, i) => n + (p.label[i] === label.wall ? p.area[i] : 0), 0)
    const centre = mix(rectCorners(rect)[0], rectCorners(rect)[2], 0.5)
    if (
      clump.kind === 0 &&
      wallish > clump.area / 2 &&
      (rect.across.high.at - rect.across.low.at < settings.thin || beyondWall(walls, ...centre, Infinity))
    ) {
      fragments++
      continue
    }
    const thing: Thing = {
      id: '',
      kind: names[clump.kind],
      ids: clump.ids,
      level: levelUnder(p, clump.ids, ground),
      bottom: clump.bottom,
      ...top,
      rect,
    }
    pairs.push([thing, clump])
  }
  const furniture: Thing[] = [],
    items: Thing[] = []
  for (const [thing, clump] of pairs) {
    const base = ground.levels[thing.level] ?? ground.base
    const host = pairs.find(
      ([other, under]) =>
        other !== thing && clump.bottom > other.top - 0.12 && overlap(clump.box, under.box) >= 0.5,
    )
    if (host) thing.on = host[0]
    const back = walls.find((wall) =>
      rectCorners(thing.rect).some((corner) => {
        const t = corner[0] * wall.along[0] + corner[1] * wall.along[1]
        return Math.abs(across(wall, ...corner)) < 0.12 && t > wall.low.at - 0.1 && t < wall.high.at + 0.1
      }),
    )
    if (back) thing.wall = back
    const stands =
      clump.area >= settings.objectArea &&
      (thing.kind === 'table' ||
        thing.kind === 'seat' ||
        thing.kind === 'door' ||
        (clump.bottom < base + (back ? 0.4 : 1.3) && thing.top > base + 0.15))
    if (stands && !thing.on) furniture.push(thing)
    else items.push(thing)
  }
  return { furniture, items, small, fragments }
}

type Grid = {
  x: number
  z: number
  columns: number
  rows: number
  state: Uint8Array
  owner: Int32Array
  low: Float32Array
}
const cellState = { unknown: 0, floor: 1, covered: 2, unseen: 3, beyond: 4, outside: 5 }

function gridOver(points: Flat[]): Grid {
  const { cell } = settings
  let x0 = Infinity,
    z0 = Infinity,
    x1 = -Infinity,
    z1 = -Infinity
  for (const [x, z] of points) {
    x0 = Math.min(x0, x)
    x1 = Math.max(x1, x)
    z0 = Math.min(z0, z)
    z1 = Math.max(z1, z)
  }
  const pad = 0.6
  const columns = Math.ceil((x1 - x0 + 2 * pad) / cell),
    rows = Math.ceil((z1 - z0 + 2 * pad) / cell)
  return {
    x: x0 - pad,
    z: z0 - pad,
    columns,
    rows,
    state: new Uint8Array(columns * rows),
    owner: new Int32Array(columns * rows).fill(-1),
    low: new Float32Array(columns * rows).fill(Infinity),
  }
}
const cellAt = (g: Grid, x: number, z: number) => {
  const i = Math.floor((x - g.x) / settings.cell),
    j = Math.floor((z - g.z) / settings.cell)
  return i < 0 || j < 0 || i >= g.columns || j >= g.rows ? -1 : j * g.columns + i
}
const centreOf = (g: Grid, k: number): Flat => [
  g.x + ((k % g.columns) + 0.5) * settings.cell,
  g.z + (Math.floor(k / g.columns) + 0.5) * settings.cell,
]

function reachWall(thing: Thing, n: number, walls: Wall[], g: Grid) {
  const { rect } = thing
  const { u, v, along, across: depth } = rect
  if (depth.high.at - depth.low.at > settings.thin) return
  const middle = mix(rectCorners(rect)[0], rectCorners(rect)[2], 0.5)
  const sides = [
    { out: v, edge: depth.low, sign: -1, side: u, span: along },
    { out: u, edge: along.high, sign: 1, side: v, span: depth },
    { out: v, edge: depth.high, sign: 1, side: u, span: along },
    { out: u, edge: along.low, sign: -1, side: v, span: depth },
  ]
  for (const [index, { out, edge, sign, side, span }] of sides.entries()) {
    if (rect.taken || rect.sides[index] !== 'inferred' || rect.sides[(index + 2) % 4] !== 'observed') continue
    if (rect.walled.includes(index)) continue
    for (const wall of walls) {
      const turn = (wall.normal[0] * out[0] + wall.normal[1] * out[1]) * sign
      const t = middle[0] * wall.along[0] + middle[1] * wall.along[1]
      if (turn > -0.98 || t < wall.low.at || t > wall.high.at) continue
      const from = middle[0] * out[0] + middle[1] * out[1]
      const at = from + sign * across(wall, ...middle)
      const gap = (at - edge.at) * sign
      if (gap <= 0 || gap > settings.hiddenDepth) continue
      let cells = 0,
        known = 0
      for (let s = span.low.at + 0.05; s < span.high.at; s += settings.cell)
        for (let d = 0.05; d < gap - 0.05; d += settings.cell) {
          const k = cellAt(
            g,
            out[0] * (edge.at + sign * d) + side[0] * s,
            out[1] * (edge.at + sign * d) + side[1] * s,
          )
          cells++
          if (k >= 0 && (g.state[k] === cellState.floor || (g.owner[k] >= 0 && g.owner[k] !== n))) known++
        }
      if (known > 0.15 * cells) continue
      rect.taken = { side: index, seen: edge.at }
      edge.at = at
      break
    }
  }
}

function hullOf(points: Flat[]) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const half = (list: Flat[]) => {
    const out: Flat[] = []
    for (const q of list) {
      while (out.length > 1) {
        const [a, b] = out.slice(-2)
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 0) break
        out.pop()
      }
      out.push(q)
    }
    return out.slice(0, -1)
  }
  return [...half(sorted), ...half(sorted.reverse())]
}

const insideHull = (hull: Flat[], [x, z]: Flat) =>
  hull.every(([ax, az], n) => {
    const [bx, bz] = hull[(n + 1) % hull.length]
    return (bx - ax) * (z - az) - (bz - az) * (x - ax) >= -1e-9
  })

export const mix = (a: Flat, b: Flat, t: number): Flat => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]

export function outlines(grid: Grid, state: number): Flat[][] {
  const { columns, rows } = grid
  const field = new Float32Array(columns * rows)
  for (let j = 1; j < rows - 1; j++)
    for (let i = 1; i < columns - 1; i++) {
      let sum = 0
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++)
          sum += Number(grid.state[(j + dy) * columns + i + dx] === state) * (dx ? 1 : 2) * (dy ? 1 : 2)
      field[j * columns + i] = sum / 16
    }
  const next = new Map<number, number[]>()
  const place = new Map<number, Flat>()
  const node = (a: number, b: number) => {
    const key = Math.min(a, b) * 2 + (Math.abs(a - b) === 1 ? 0 : 1)
    if (!place.has(key))
      place.set(key, mix(centreOf(grid, a), centreOf(grid, b), (0.5 - field[a]) / (field[b] - field[a])))
    return key
  }
  for (let j = 0; j < rows - 1; j++)
    for (let i = 0; i < columns - 1; i++) {
      const at = j * columns + i
      const ring = [at, at + 1, at + columns + 1, at + columns]
      const on = ring.map((k) => field[k] >= 0.5)
      const starts: number[] = [],
        stops: number[] = []
      for (let n = 0; n < 4; n++) {
        const m = (n + 1) % 4
        if (on[n] === on[m]) continue
        ;(on[n] ? stops : starts).push(node(ring[n], ring[m]))
      }
      for (const [n, from] of stops.entries()) next.set(from, [...(next.get(from) ?? []), starts[n]])
    }
  const rings: Flat[][] = []
  for (const from of next.keys()) {
    const ring: Flat[] = []
    let at = from
    while (next.get(at)?.length) {
      ring.push(place.get(at) as Flat)
      at = next.get(at)?.pop() as number
    }
    if (ring.length > 3) rings.push(simple(ring))
  }
  return rings
}

const ringArea = (ring: Flat[]) =>
  Math.abs(
    ring.reduce((n, [x, z], at) => {
      const [a, b] = ring[(at + 1) % ring.length]
      return n + x * b - a * z
    }, 0),
  ) / 2

function simple(ring: Flat[]): Flat[] {
  const keep = new Uint8Array(ring.length)
  let far = 0
  for (const [n, q] of ring.entries())
    if (
      Math.hypot(q[0] - ring[0][0], q[1] - ring[0][1]) >
      Math.hypot(ring[far][0] - ring[0][0], ring[far][1] - ring[0][1])
    )
      far = n
  const spans: Flat[] = [
    [0, far],
    [far, ring.length],
  ]
  keep[0] = keep[far] = 1
  for (let span = spans.pop(); span; span = spans.pop()) {
    const [a, b] = [ring[span[0]], ring[span[1] % ring.length]]
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    let worst = 0,
      at = -1
    for (let n = span[0] + 1; n < span[1]; n++) {
      const off = Math.abs((b[0] - a[0]) * (ring[n][1] - a[1]) - (b[1] - a[1]) * (ring[n][0] - a[0])) / long
      if (off > worst) {
        worst = off
        at = n
      }
    }
    if (worst > 0.03) {
      keep[at] = 1
      spans.push([span[0], at], [at, span[1]])
    }
  }
  return ring.filter((_, n) => keep[n])
}

function markUnseen(g: Grid, walls: Wall[]) {
  const { state, columns } = g
  const known: Flat[] = []
  const inside = (k: number) => state[k] && state[k] !== cellState.outside
  for (let k = 0; k < state.length; k++) if (inside(k)) known.push(centreOf(g, k))
  for (const wall of walls) known.push(pointOn(wall, wall.low.at), pointOn(wall, wall.high.at))
  const hull = hullOf(known)
  const far = Math.round(settings.unseenBand / settings.cell)
  const steps = new Int32Array(state.length).fill(-1)
  let edge: number[] = []
  for (let k = 0; k < state.length; k++)
    if (state[k] === cellState.outside) steps[k] = 0
    else if (state[k]) {
      steps[k] = 0
      edge.push(k)
    }
  while (edge.length) {
    const next: number[] = []
    for (const k of edge)
      for (const other of [k - 1, k + 1, k - columns, k + columns]) {
        if (other < 0 || other >= state.length || Math.abs((other % columns) - (k % columns)) > 1) continue
        const centre = centreOf(g, other)
        if (beyondWall(walls, ...centre, 0.8, 0.5)) continue
        const inside = insideHull(hull, centre)
        const step = inside ? steps[k] : steps[k] + 1
        if (step > far || (steps[other] >= 0 && steps[other] <= step)) continue
        steps[other] = step
        state[other] = inside ? cellState.unseen : cellState.beyond
        next.push(other)
      }
    edge = next
  }
}

function sourceOf(p: Patches, scan: Scan, ids: number[]) {
  const names = ['unknown', 'wall', 'floor', 'ceiling', 'table', 'seat', 'window', 'door']
  const areas = new Map<string, number>()
  const sections = new Set<number>(),
    triangles = new Set<number>()
  const frames = new Uint32Array(scan.frames.length)
  let total = 0,
    observed = 0
  for (const i of ids) {
    const name = names[p.label[i]] ?? 'unknown'
    areas.set(name, (areas.get(name) ?? 0) + p.area[i])
    total += p.area[i]
    observed += p.hits[i]
    if (p.from === 'mesh') {
      sections.add(p.section[i])
      triangles.add(p.triangle[i])
    }
    for (let b = 0; b < p.stride; b++) {
      const bits = p.views[i * p.stride + b]
      for (let k = 0; bits >> k; k++) if ((bits >> k) & 1) frames[(8 * b + k) * p.step]++
    }
  }
  const saw = [...frames.keys()].filter((n) => frames[n] > 0)
  const best = [...saw].sort((a, b) => frames[b] - frames[a] || a - b).slice(0, 3)
  const [name, area] = [...areas].sort((a, b) => b[1] - a[1])[0] ?? ['unknown', 0]
  return {
    from: p.from,
    ...(p.from === 'mesh'
      ? {
          class: name,
          classShare: round(area / Math.max(total, 1e-9), 2),
          sections: [...sections].sort((a, b) => a - b).slice(0, 8),
          sectionCount: sections.size,
          triangles: triangles.size,
        }
      : { points: ids.length }),
    readings: observed,
    frames: {
      count: saw.length,
      first: saw[0] ?? null,
      last: saw.at(-1) ?? null,
      best: best.map((index) => ({ index, time: round(scan.frames[index].time) })),
    },
  }
}

export type PlanSource = ReturnType<typeof sourceOf>
export type PlanMeasurement = {
  id: string
  of: string
  what: 'length' | 'width' | 'depth' | 'height'
  metres: number
  low: number
  high: number | null
  atLeast: boolean
  atMost?: boolean
  how: string
  from: XYZ
  to: XYZ
  image?: { from: Flat; to: Flat }
  source: PlanSource
}
export type PlanReference = { kind: 'plan'; recordingId: string; camera: PlanCamera }

const meanings = {
  observed: 'A camera saw this surface and the depth agrees with it.',
  inferred:
    'Kumo worked this out from what was seen on both sides or up to a corner. No camera saw it, or an edge that may go further.',
  unseen: 'No camera saw the floor or anything on it here. Its shape is unknown.',
}

function measured(
  id: string,
  what: PlanMeasurement['what'],
  [a, b]: [Edge, Edge],
  atLeast: boolean,
  how: string,
  [from, to]: [XYZ, XYZ],
  source: PlanSource,
  seen: number | null = null,
): PlanMeasurement {
  const metres = Math.abs(b.at - a.at)
  const plusMinus = settings.coverageFactor * Math.hypot(settings.scaleSigma * metres, a.sigma, b.sigma)
  return {
    id: `${id}.${what}`,
    of: id,
    what,
    metres: round(metres),
    low: round(Math.max(0, (seen ?? metres) - plusMinus)),
    high: atLeast ? null : round(metres + plusMinus),
    atLeast,
    ...(seen === null ? {} : { atMost: true }),
    how,
    from: from.map((v) => round(v)) as XYZ,
    to: to.map((v) => round(v)) as XYZ,
    source,
  }
}

function floorLevel(p: Patches, seen: number[]) {
  const up = seen.filter((i) => p.normal[3 * i + 1] > 0.8)
  const total = (ids: number[]) => ids.reduce((n, i) => n + p.area[i], 0)
  const settle = (ids: number[], around: number) =>
    quantiles(
      ids
        .filter((i) => Math.abs(p.at[3 * i + 1] - around) < 0.08)
        .map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
      [0.5],
    )[0]
  const classed = up.filter((i) => p.label[i] === label.floor)
  if (total(classed) > 0.3)
    return settle(
      classed,
      quantiles(
        classed.map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
        [0.5],
      )[0],
    )
  const bins = new Map<number, number>()
  for (const i of up) {
    const k = Math.floor(p.at[3 * i + 1] / 0.05)
    bins.set(k, (bins.get(k) ?? 0) + p.area[i])
  }
  const largest = Math.max(0, ...bins.values())
  const lowest = Math.min(...[...bins].filter(([, area]) => area > largest / 4).map(([k]) => k))
  if (largest < 0.3) return null
  const level = settle(up, (lowest + 0.5) * 0.05)
  const below = total(seen.filter((i) => p.at[3 * i + 1] < level - 0.15))
  return below > 0.03 * total(seen) ? null : level
}

function yawOf(p: Patches, walls: Wall[], seen: number[]) {
  const long = (wall: Wall) => wall.high.at - wall.low.at
  const square = (a: Wall, b: Wall) => {
    const turn = Math.abs(a.normal[0] * b.normal[0] + a.normal[1] * b.normal[1])
    return turn > 0.99 || turn < 0.14
  }
  const alike = walls
    .map((wall) => walls.filter((other) => square(wall, other)))
    .reduce<Wall[]>((most, group) => {
      const total = (list: Wall[]) => list.reduce((n, w) => n + long(w), 0)
      return total(group) > total(most) ? group : most
    }, [])
  let c = 0,
    s = 0
  const add = (x: number, z: number, weight: number) => {
    const angle = 4 * Math.atan2(z, x)
    c += weight * Math.cos(angle)
    s += weight * Math.sin(angle)
  }
  for (const wall of alike) add(...wall.normal, long(wall))
  if (!walls.length)
    for (const i of seen)
      if (Math.abs(p.normal[3 * i + 1]) < 0.3) add(p.normal[3 * i], p.normal[3 * i + 2], p.area[i])
  return Math.atan2(s, c) / 4
}

function openingsOf(p: Patches, wall: Wall) {
  return (['window', 'door'] as const).flatMap((kind) => {
    const ids = wall.ids.concat(wall.leaves).filter((i) => p.label[i] === label[kind])
    if (ids.reduce((n, i) => n + p.area[i], 0) < 0.1) return []
    return runsOf(profileOf(p, ids, wall.along), 0.2, 0.15)
      .filter(([a, b]) => b - a >= 0.25)
      .map(([from, to]) => {
        const own = ids.filter((i) => {
          const t = p.at[3 * i] * wall.along[0] + p.at[3 * i + 2] * wall.along[1]
          return t > from - 0.05 && t < to + 0.05
        })
        return { kind, ids: own, span: extentOf(p, own, wall.along) }
      })
  })
}

async function readRoom(scan: Scan) {
  const issues: { code: string; message: string }[] = []
  if (!scan.meshes.length && !scan.frames.length)
    throw new Refusal(
      'missing_metric_reference',
      'This scan has no depth and no surfaces, so nothing in it can be drawn to scale. Scan the room again with Kumo on iPhone.',
      'unavailable',
    )
  const cut = scan.meshes.length ? await meshPatches(scan) : null
  const mesh = cut !== null && cut.count > 0
  const p: Patches = mesh || !scan.frames.length ? (cut as Patches) : await depthPatches(scan)
  if (cut?.damaged)
    issues.push({
      code: 'damaged_sections_left_out',
      message: `${cut.damaged} mesh section${cut.damaged === 1 ? '' : 's'} could not be read and ${cut.damaged === 1 ? 'is' : 'are'} left out.`,
    })
  if (cut?.skipped)
    issues.push({
      code: 'damaged_surfaces_left_out',
      message: `${cut.skipped} surface triangle${cut.skipped === 1 ? '' : 's'} over ${settings.largestSide} m across cannot be real and ${cut.skipped === 1 ? 'is' : 'are'} left out.`,
    })
  if (cut?.coarse)
    issues.push({
      code: 'coarse_surfaces',
      message: 'This mesh is very large, so it was read in bigger pieces and edges are less exact.',
    })
  let rays: Rays = { count: 0, eye: new Float32Array(0), end: new Float32Array(0) }
  let everything: number[] = []
  const all = Array.from({ length: p.count }, (_, i) => i)
  if (scan.frames.length) {
    rays = await look(scan, p, 1)
    everything = all.filter((i) => p.hits[i])
    if (!everything.length) {
      rays = await look(scan, p, 0)
      everything = all.filter((i) => p.hits[i])
      if (everything.length)
        issues.push({
          code: 'low_confidence',
          message: 'Every depth reading that supports this plan has low confidence. Check sizes with a tape.',
        })
    }
  } else {
    everything = all
    issues.push({
      code: 'no_camera_frames',
      message:
        'This scan kept surfaces but no camera frames, so Kumo cannot check which surfaces a camera saw. Unseen areas may be missing from the plan.',
    })
  }
  if (!everything.length)
    throw new Refusal(
      'missing_depth',
      'No depth reading in this scan supports a surface, so there is no plan to draw. Look at its pictures with ./kumo sheet, or scan the room again.',
      'unavailable',
    )
  if (!mesh)
    issues.push({
      code: 'missing_mesh',
      message:
        'This scan has depth but no usable surface mesh. Walls and furniture come from shape alone: kinds such as table or seat, windows and doors are lost, things that touch are drawn as one, and furniture may be larger than shown.',
    })
  if (!scan.end)
    issues.push({
      code: 'partial_recording',
      message: 'The recording stopped before it was finished. Only the part that was saved is drawn.',
    })
  if (p.step > 1)
    issues.push({
      code: 'frames_skipped',
      message: `This scan is long, so one camera frame in ${p.step} was checked against its surfaces.`,
    })
  const eyes = scan.frames.flatMap((f, n): XYZ[] =>
    n % p.step ? [] : [[f.pose[12], f.pose[13], f.pose[14]]],
  )
  const reach = [0, 1, 2].map((k) => {
    let low = Infinity,
      high = -Infinity
    for (const i of everything) {
      low = Math.min(low, p.at[3 * i + k])
      high = Math.max(high, p.at[3 * i + k])
    }
    return high - low
  })
  if (eyes.some((eye) => eye.some((v) => Math.abs(v) > settings.farthest)))
    throw new Refusal(
      'positions_out_of_range',
      'The camera positions in this scan are too far from its origin to keep centimetres. The recording is damaged or was moved. Scan the room again.',
      'invalid',
    )
  if (Math.max(...reach) > settings.widest)
    throw new Refusal(
      'scan_too_wide',
      `What this scan saw spreads over ${Math.round(Math.max(...reach))} m, more than the ${settings.widest} m a plan can hold. The camera position may have jumped. Scan one room at a time.`,
      'unsupported',
    )
  const lowestOf = (ids: number[]) => ids.reduce((n, i) => Math.min(n, p.at[3 * i + 1]), Infinity)
  const settled = settleWalls(p, everything, rays, floorLevel(p, everything) ?? lowestOf(everything), eyes)
  const { walls, taken, inside: seen, outside } = settled
  const floor = floorLevel(p, seen)
  const base = floor ?? lowestOf(seen)
  if (floor === null)
    issues.push({
      code: 'no_floor',
      message:
        'No floor was seen, so heights above the floor are unknown. Scan again with the floor in view.',
    })
  const ground = groundOf(p, seen, floor, base)
  if (ground.left > 0.5)
    issues.push({
      code: 'floor_heights_left_out',
      message: `About ${round(ground.left, 1)} square metres of floor at other heights, such as stairs, is drawn as seen floor but not measured as a level.`,
    })
  const overhead = seen.filter(
    (i) =>
      p.label[i] === label.ceiling || (!mesh && p.normal[3 * i + 1] < -0.8 && p.at[3 * i + 1] > base + 1.9),
  )
  const ceiling =
    overhead.reduce((n, i) => n + p.area[i], 0) > 1
      ? quantiles(
          overhead.map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
          [0.5],
        )[0]
      : null
  const cap = ceiling === null ? Infinity : ceiling - 0.08
  walls.sort((a, b) => b.high.at - b.low.at - (a.high.at - a.low.at))
  const yaw = yawOf(p, walls, seen)
  const groundAt = (i: number) => ground.levels[ground.under(p.at[3 * i], p.at[3 * i + 2])] ?? base
  const onFloor = seen.filter(
    (i) =>
      floor !== null &&
      !beyondWall(walls, p.at[3 * i], p.at[3 * i + 2], 0.2, 0.1) &&
      p.normal[3 * i + 1] > 0.7 &&
      (p.label[i] === label.floor || Math.abs(p.at[3 * i + 1] - groundAt(i)) < settings.aboveFloor),
  )
  const beside = (i: number) =>
    walls.some((wall) => {
      const t = p.at[3 * i] * wall.along[0] + p.at[3 * i + 2] * wall.along[1]
      const d = across(wall, p.at[3 * i], p.at[3 * i + 2])
      const facing = p.normal[3 * i] * wall.normal[0] + p.normal[3 * i + 2] * wall.normal[1]
      if (p.label[i] === label.wall && Math.abs(d) < settings.wallBand && facing > 0.7)
        return t > wall.low.at - 1.5 && t < wall.high.at + 1.5
      return (
        t > wall.low.at - 0.05 && t < wall.high.at + 0.05 && d < settings.besideWall && d > -settings.sameWall
      )
    })
  const loose = seen.filter(
    (i) =>
      !taken.has(i) &&
      p.at[3 * i + 1] >
        (Math.abs(p.normal[3 * i + 1]) < 0.35 ? ground.step(p.at[3 * i], p.at[3 * i + 2]) : groundAt(i)) +
          settings.aboveFloor &&
      p.at[3 * i + 1] < cap &&
      ![label.floor, label.ceiling].includes(p.label[i]) &&
      !beside(i),
  )
  const { furniture, items, small, fragments } = findThings(p, loose, walls, ground, yaw)
  if (fragments)
    issues.push({
      code: 'wall_fragments_left_out',
      message: `${fragments} loose piece${fragments === 1 ? '' : 's'} of wall, thin or beyond a wall that was seen, ${fragments === 1 ? 'is' : 'are'} not drawn.`,
    })
  if (small)
    issues.push({
      code: 'small_surfaces_left_out',
      message: `${small} surface${small === 1 ? '' : 's'} too small or too little seen to size ${small === 1 ? 'is' : 'are'} not drawn.`,
    })
  const counts = new Map<string, number>()
  const name = (kind: string) => {
    const n = (counts.get(kind) ?? 0) + 1
    counts.set(kind, n)
    return `${kind}-${n}`
  }
  for (const wall of walls) {
    wall.id = name('wall')
    const gaps = wall.parts.filter((part) => part.status === 'opening')
    const walked = hullsOf(walls).some((hull) => hull.walls.includes(wall) && wentPast(hull, eyes))
    wall.openings = [
      ...openingsOf(p, wall),
      ...gaps.map(({ from, to }) => ({
        kind: 'opening' as const,
        walked,
        ids: wall.ids,
        span: { low: { at: from, sigma: wall.low.sigma }, high: { at: to, sigma: wall.low.sigma } },
      })),
    ].map((opening) => ({ id: name(opening.kind), ...opening }))
  }
  for (const thing of [...furniture, ...items]) thing.id = name(thing.kind)
  const further = new Map<Hull, number>()
  for (const [i, hull] of outside)
    if (across(hull, p.at[3 * i], p.at[3 * i + 2]) < -0.3)
      further.set(hull, (further.get(hull) ?? 0) + p.area[i])
  const wide = [...further].filter(([, area]) => area > 0.2).map(([hull]) => hull)
  if (wide.length) {
    const past = walls.filter((wall) =>
      wide.some(
        (hull) =>
          alike(hull, wall) > 0.98 &&
          Math.abs(across(hull, ...pointOn(wall, wall.low.at))) < settings.sameWall &&
          Math.abs(across(hull, ...pointOn(wall, wall.high.at))) < settings.sameWall,
      ),
    )
    issues.push({
      code: 'seen_past_wall',
      message: `What the camera saw only through or past ${past.map((wall) => wall.id).join(', ') || 'a wall'} is left out. It may be a further room, something outside a window, or a reflection in a mirror. Scan from the other side to include a real room.`,
    })
  }
  const floors = ground.levels.map((y, n) => ({ id: `floor-${n + 1}`, y }))
  return { p, floor, floors, ground, base, ceiling, walls, yaw, onFloor, furniture, items, outside, issues }
}

export type RoomThing = {
  id: string
  kind: Thing['kind']
  standing: boolean
  on: string | null
  floor: number | null
  corners: Flat[]
  bottom: number
  top: number
  triangles: number[]
}

export async function roomThings(scan: Scan): Promise<RoomThing[]> {
  const { p, floors, furniture, items } = await readRoom(scan)
  const things = [...furniture, ...items]
  const owners = new Map<number, { thing: Thing; area: number }>()
  for (const thing of things) {
    const areas = new Map<number, number>()
    for (const i of thing.ids)
      if (p.from === 'mesh') areas.set(p.triangle[i], (areas.get(p.triangle[i]) ?? 0) + p.area[i])
    for (const [triangle, area] of areas)
      if (area > (owners.get(triangle)?.area ?? 0)) owners.set(triangle, { thing, area })
  }
  const triangles = new Map(things.map((thing) => [thing, [] as number[]]))
  for (const [triangle, { thing }] of owners) triangles.get(thing)?.push(triangle)
  return things.map((thing) => ({
    id: thing.id,
    kind: thing.kind,
    standing: furniture.includes(thing),
    on: thing.on?.id ?? null,
    floor: floors[thing.level] ? round(floors[thing.level].y) : null,
    corners: rectCorners(thing.rect).map(flat),
    bottom: round(thing.bottom),
    top: round(thing.top),
    triangles: (triangles.get(thing) ?? []).sort((a, b) => a - b),
  }))
}

export async function observePlan(opened: OpenedScan, scan: Scan) {
  const { p, floor, floors, ground, base, ceiling, walls, yaw, onFloor, furniture, items, outside, issues } =
    await readRoom(scan)
  const grid = gridOver([
    ...onFloor.map((i): Flat => [p.at[3 * i], p.at[3 * i + 2]]),
    ...[...furniture, ...items].flatMap((t) => rectCorners(t.rect)),
    ...walls.flatMap((w) => [pointOn(w, w.low.at), pointOn(w, w.high.at)]),
  ])
  const levelMap = new Int8Array(grid.state.length).fill(-1)
  const nearest = (y: number) =>
    ground.levels.reduce(
      (best, level, n) => (Math.abs(level - y) < Math.abs(ground.levels[best] - y) ? n : best),
      0,
    )
  for (const i of onFloor) {
    const k = cellAt(grid, p.at[3 * i], p.at[3 * i + 2])
    if (k >= 0) {
      grid.state[k] = cellState.floor
      levelMap[k] = nearest(p.at[3 * i + 1])
    }
    if (p.corners)
      for (let c = 9 * i; c < 9 * i + 9; c += 3) {
        const x = (2 * p.corners[c] + p.at[3 * i]) / 3,
          z = (2 * p.corners[c + 2] + p.at[3 * i + 2]) / 3
        const near = cellAt(grid, x, z)
        if (near >= 0) grid.state[near] = cellState.floor
      }
  }
  const pinholes: number[] = []
  for (let k = grid.columns + 1; k < grid.state.length - grid.columns - 1; k++) {
    if (grid.state[k]) continue
    let n = 0
    for (const dy of [-grid.columns, 0, grid.columns])
      for (const dx of [-1, 0, 1]) n += Number(grid.state[k + dx + dy] === cellState.floor)
    if (n >= 6) pinholes.push(k)
  }
  for (const k of pinholes) grid.state[k] = cellState.floor
  for (const [n, thing] of [...furniture, ...items].entries()) {
    for (const i of thing.ids) {
      const k = cellAt(grid, p.at[3 * i], p.at[3 * i + 2])
      if (k < 0) continue
      if (p.at[3 * i + 1] < grid.low[k]) {
        grid.low[k] = p.at[3 * i + 1]
        grid.owner[k] = n
      }
      if (!grid.state[k]) grid.state[k] = cellState.covered
    }
  }
  for (const [n, thing] of furniture.entries()) {
    const { u, v, along, across: depth } = thing.rect
    const mid = (s: Span) => (s.low.at + s.high.at) / 2
    thing.rect.sides = (
      [
        [v, depth.low.at, -1, u, along],
        [u, along.high.at, 1, v, depth],
        [v, depth.high.at, 1, u, along],
        [u, along.low.at, -1, v, depth],
      ] as const
    ).map(([out, edge, sign, side, span], index): Side => {
      if (thing.rect.walled.includes(index)) return 'inferred'
      const slots = Math.max(1, Math.round((span.high.at - span.low.at) / settings.cell))
      const good = new Set<number>()
      for (const i of thing.ids) {
        const d = p.at[3 * i] * out[0] + p.at[3 * i + 2] * out[1]
        const faces = (p.normal[3 * i] * out[0] + p.normal[3 * i + 2] * out[1]) * sign
        if (faces < 0.7 || Math.abs(d - edge) > 0.05) continue
        const t = p.at[3 * i] * side[0] + p.at[3 * i + 2] * side[1]
        good.add(Math.floor((t - span.low.at) / settings.cell))
      }
      const thick = index % 2 ? along : depth
      const thin = thick.high.at - thick.low.at < settings.thin
      for (let slot = 0; slot < slots && !thin; slot++) {
        const t = mid(span) + ((slot + 0.5) / slots - 0.5) * (span.high.at - span.low.at)
        for (const beyond of [0.05, 0.1]) {
          const d = edge + sign * beyond
          const x = out[0] * d + side[0] * t,
            z = out[1] * d + side[1] * t
          const k = cellAt(grid, x, z)
          const other = k >= 0 && grid.owner[k] >= 0 && grid.owner[k] !== n && grid.low[k] < thing.top + 0.03
          if (
            (k >= 0 && grid.state[k] === cellState.floor) ||
            other ||
            walls.some((w) => Math.abs(across(w, x, z)) < 0.04)
          )
            good.add(slot)
        }
      }
      return good.size >= 0.4 * slots ? 'observed' : 'inferred'
    }) as Rect['sides']
    reachWall(thing, n, walls, grid)
  }
  for (const i of outside.keys()) {
    const k = cellAt(grid, p.at[3 * i], p.at[3 * i + 2])
    if (k >= 0 && !grid.state[k]) grid.state[k] = cellState.outside
  }
  markUnseen(grid, walls)

  const measurements: PlanMeasurement[] = []
  const lift = ([x, z]: Flat, y = base): XYZ => [x, y, z]
  const method = p.from === 'mesh' ? 'surfaces a camera saw' : 'depth points'
  const openings: {
    id: string
    kind: 'window' | 'door' | 'opening'
    wall: string
    from: Flat
    to: Flat
    bottom: number | null
    top: number | null
    walked?: boolean
  }[] = []
  const wallList = walls.map((wall) => {
    const { id } = wall
    const source = sourceOf(p, scan, wall.ids)
    const [from, to] = [pointOn(wall, wall.low.at), pointOn(wall, wall.high.at)]
    const atLeast = [wall.low, wall.high].some((e) => e.is === 'open' || e.is === 'crossing')
    const stop = (e: WallEnd) =>
      ({
        corner: 'a corner',
        edge: 'its end',
        open: 'where the scan stops',
        crossing: `the line of ${e.with?.id ?? 'another wall'}, past which more was seen`,
      })[e.is]
    measurements.push(
      measured(
        id,
        'length',
        [wall.low, wall.high],
        atLeast,
        `Straight line fitted to ${method}, between ${stop(wall.low)} and ${stop(wall.high)}.`,
        [lift(from), lift(to)],
        source,
      ),
    )
    for (const { id: name, kind, ids, span, walked } of wall.openings) {
      const gap = kind === 'opening'
      const [bottom, top] = gap
        ? [base, null]
        : quantiles(
            ids.map((i): Flat => [p.at[3 * i + 1], p.area[i]]),
            [0.01, 0.99],
          )
      const ends: [Flat, Flat] = [pointOn(wall, span.low.at), pointOn(wall, span.high.at)]
      openings.push({
        id: name,
        kind,
        wall: id,
        from: flat(ends[0]),
        to: flat(ends[1]),
        bottom: floor === null || gap ? null : round(bottom - floor),
        top: floor === null || top === null ? null : round(top - floor),
        ...(gap ? { walked: walked === true } : {}),
      })
      measurements.push(
        measured(
          name,
          'width',
          [span.low, span.high],
          false,
          gap
            ? walked
              ? `Gap in ${id} that the camera went past.`
              : `Gap in ${id} that the camera saw through. It may be a doorway, glass or a mirror.`
            : `Extent of the part of ${id} the phone labelled as a ${kind}.`,
          [lift(ends[0], bottom), lift(ends[1], bottom)],
          sourceOf(p, scan, ids),
        ),
      )
    }
    const end = (e: WallEnd, at: Flat) => ({
      at: flat(at),
      is: e.is,
      ...(e.with === undefined ? {} : { with: e.with.id }),
    })
    return {
      id,
      from: end(wall.low, from),
      to: end(wall.high, to),
      facing: flat(wall.normal),
      parts: wall.parts.map((part) => ({
        status: part.status,
        from: flat(pointOn(wall, part.from)),
        to: flat(pointOn(wall, part.to)),
        metres: round(part.to - part.from),
      })),
      seenHeights: floor === null ? null : [round(wall.bottom - floor), round(wall.top - floor)],
      wobbleMetres: round(wall.spread),
      knownBy: wall.labelled ? 'label' : 'shape',
      source,
    }
  })
  const shapeOf = (thing: Thing) => {
    const own: Grid = { ...grid, state: new Uint8Array(grid.state.length) }
    for (const i of thing.ids) {
      const k = cellAt(own, p.at[3 * i], p.at[3 * i + 2])
      if (k >= 0) own.state[k] = cellState.covered
    }
    const { u, v, along, across: depth } = thing.rect
    const hold = (value: number, { low, high }: Span) => Math.min(high.at, Math.max(low.at, value))
    return outlines(own, cellState.covered)
      .map((ring) =>
        ring.map(([x, z]): Flat => {
          const a = hold(x * u[0] + z * u[1], along),
            b = hold(x * v[0] + z * v[1], depth)
          return [u[0] * a + v[0] * b, u[1] * a + v[1] * b]
        }),
      )
      .filter((ring) => ringArea(ring) > 0.02)
      .map((ring) => ring.map(flat))
  }
  const describeThing = (thing: Thing, measure: boolean) => {
    const own = floors[thing.level]?.y ?? floor
    const { id } = thing
    const source = sourceOf(p, scan, thing.ids)
    const { rect } = thing
    const corners = rectCorners(rect)
    const uneven = thing.topSeen && rect.fill < settings.plainFill
    if (measure) {
      const how = `Rectangle fitted from above to ${method}. ${uneven ? `What was seen fills ${Math.round(rect.fill * 100)}% of it, so see its outline. ` : ''}`
      const walled = (a: number, b: number) => rect.walled.includes(a) || rect.walled.includes(b)
      const hidden = (a: number, b: number) => rect.taken?.side === a || rect.taken?.side === b
      const reach = (a: number, b: number, span: Span) =>
        rect.taken && hidden(a, b)
          ? Math.abs((rect.taken.side === a ? span.high.at : span.low.at) - rect.taken.seen)
          : null
      const open = (a: number, b: number) =>
        !hidden(a, b) &&
        (p.from === 'depth' || [a, b].some((n) => rect.sides[n] === 'inferred' && !rect.walled.includes(n)))
      const tail = (a: number, b: number) =>
        [
          hidden(a, b)
            ? 'Nothing between it and the wall behind was seen, so this is the most it can be. The range starts at the part that was seen.'
            : '',
          p.from === 'depth' && !hidden(a, b)
            ? 'Depth alone loses thin and distant edges, so it may be larger.'
            : open(a, b)
              ? 'One side was not seen, so it may go further.'
              : '',
          walled(a, b) ? 'One side was taken to meet the wall.' : '',
        ]
          .filter(Boolean)
          .join(' ') || 'Both sides were seen.'
      measurements.push(
        measured(
          id,
          'width',
          [rect.along.low, rect.along.high],
          open(1, 3),
          how + tail(1, 3),
          [lift(corners[3], thing.top), lift(corners[2], thing.top)],
          source,
          reach(3, 1, rect.along),
        ),
        measured(
          id,
          'depth',
          [rect.across.low, rect.across.high],
          open(0, 2),
          how + tail(0, 2),
          [lift(corners[1], thing.top), lift(corners[2], thing.top)],
          source,
          reach(0, 2, rect.across),
        ),
      )
      const middle: Flat = [(corners[0][0] + corners[2][0]) / 2, (corners[0][1] + corners[2][1]) / 2]
      if (own !== null)
        measurements.push(
          measured(
            id,
            'height',
            [
              { at: own, sigma: settings.edgeSigma },
              { at: thing.top, sigma: thing.topSeen ? settings.edgeSigma : 0.02 },
            ],
            !thing.topSeen,
            thing.topSeen
              ? 'From the floor to its highest level surface.'
              : 'From the floor to the highest part seen. Its top was not seen from above.',
            [lift(middle, own), lift(middle, thing.top)],
            source,
          ),
        )
    }
    return {
      id,
      kind: thing.kind,
      corners: corners.map(flat),
      sides: rect.sides,
      ...(rect.walled.length ? { wallSides: rect.walled } : {}),
      ...(floors[thing.level] ? { floor: floors[thing.level].id } : {}),
      top: own === null ? null : round(thing.top - own),
      bottom: own === null ? null : round(thing.bottom - own),
      fill: round(rect.fill, 2),
      ...(uneven ? { outline: shapeOf(thing) } : {}),
      ...(thing.on ? { on: thing.on.id } : {}),
      ...(thing.wall ? { against: thing.wall.id } : {}),
      source,
    }
  }
  const furnitureList = furniture.map((thing) => describeThing(thing, true))
  const itemList = items.map((thing) => describeThing(thing, false))

  const count = (state: number) => grid.state.reduce((n, s) => n + Number(s === state), 0)
  const area = (state: number) => round(count(state) * settings.cell ** 2, 2)
  const seenArea = area(cellState.floor)
  const levelAt = (k: number) => (levelMap[k] >= 0 ? levelMap[k] : ground.under(...centreOf(grid, k)))
  const levelArea = (level: number) => {
    let cells = 0
    for (let k = 0; k < grid.state.length; k++)
      if (grid.state[k] === cellState.floor && levelAt(k) === level) cells++
    return cells * settings.cell ** 2
  }
  const levels = grid.state.map((state, k) => (state === cellState.floor ? levelAt(k) : 0))
  let floorEnds: { side: string; is: 'wall' | 'open'; with?: string }[] = []
  if (floor !== null && seenArea > 0.3) {
    const source = sourceOf(p, scan, onFloor)
    const u: Flat = [Math.cos(yaw), Math.sin(yaw)],
      v: Flat = [-u[1], u[0]]
    const spans: [Flat, Span][] = [
      [u, extentOf(p, onFloor, u, settings.floorShare)],
      [v, extentOf(p, onFloor, v, settings.floorShare)],
    ]
    const stop = (axis: Flat, at: number, direction: number) =>
      walls.findIndex(
        (wall) =>
          (wall.normal[0] * axis[0] + wall.normal[1] * axis[1]) * direction < -0.95 &&
          Math.abs(wall.offset * (wall.normal[0] * axis[0] + wall.normal[1] * axis[1]) - at) < 0.2,
      )
    const long = spans[0][1].high.at - spans[0][1].low.at >= spans[1][1].high.at - spans[1][1].low.at ? 0 : 1
    for (const [n, [axis, span]] of spans.entries()) {
      const other = spans[1 - n]
      const middle = (other[1].low.at + other[1].high.at) / 2
      const at = (t: number): XYZ =>
        lift([axis[0] * t + other[0][0] * middle, axis[1] * t + other[0][1] * middle], floor)
      const stops = [stop(axis, span.low.at, -1), stop(axis, span.high.at, 1)]
      const what = n === long ? 'length' : 'width'
      floorEnds = floorEnds.concat(
        stops.map((wall, side) => ({
          side: `${what} ${side ? 'to' : 'from'}`,
          is: wall >= 0 ? 'wall' : 'open',
          ...(wall >= 0 ? { with: walls[wall].id } : {}),
        })),
      )
      measurements.push(
        measured(
          'floor',
          what,
          [span.low, span.high],
          stops.some((wall) => wall < 0),
          'Extent of the floor a camera saw, along the main direction of the room. It is not the size of the room.',
          [at(span.low.at), at(span.high.at)],
          source,
        ),
      )
    }
  }
  if (!walls.length)
    issues.push({
      code: 'no_walls',
      message: 'No wall was seen, so the plan shows only floor and furniture.',
    })
  const openEnds = walls.reduce((n, w) => n + Number(w.low.is === 'open') + Number(w.high.is === 'open'), 0)
  if (openEnds)
    issues.push({
      code: 'open_walls',
      message: `The scan stops at ${openEnds} wall end${openEnds === 1 ? '' : 's'}. Those lengths are at least what is shown, and nothing is drawn past them.`,
    })
  if (p.from === 'mesh' && walls.some((w) => !w.labelled))
    issues.push({
      code: 'walls_by_shape',
      message:
        'Some walls carry no wall label and were recognised by shape. A tall cabinet can look the same.',
    })
  const kept = [...walls, ...furniture, ...items].flatMap((x) => x.ids).concat(onFloor)
  const meta = metadata(scan)
  return {
    kind: 'plan' as const,
    recordingId: opened.recordingId,
    source: meta.source,
    status: opened.status,
    recordedAt: scan.info.created,
    picture: 'drawn' as const,
    units: 'metres' as const,
    axes: { right: '+X', down: '+Z', up: '+Y', north: 'unknown' },
    surfaces: meanings,
    heights: {
      floor: floor === null ? null : round(floor),
      ceiling: ceiling === null ? null : round(ceiling),
      top: round(kept.reduce((n, i) => Math.max(n, p.at[3 * i + 1]), base)),
    },
    walls: wallList,
    openings,
    floors: floors.map(({ id, y }, n) => ({
      id,
      height: round(y),
      aboveFirst: round(y - floors[0].y),
      seenSquareMetres: round(levelArea(n), 2),
    })),
    furniture: furnitureList,
    items: itemList,
    floor:
      floor === null
        ? null
        : {
            seenSquareMetres: seenArea,
            underThingsSquareMetres: area(cellState.covered),
            unseenSquareMetres: area(cellState.unseen),
            basis: `Counted in ${settings.cell} m squares. Unseen is only the part between things that were seen.`,
            ends: floorEnds,
          },
    measurements,
    issues,
    grid: { ...grid, level: levels },
  }
}

export type ObservedPlan = Awaited<ReturnType<typeof observePlan>>

export function unscaled(opened: OpenedVideo) {
  return new Refusal(
    'missing_metric_reference',
    'This is an ordinary video. It has no depth, no scale and no camera positions, so a plan drawn from it would have made-up sizes. Scan the same place with Kumo on iPhone and draw that scan. ./kumo frame saves pictures from this video.',
    'unavailable',
    {
      recordingId: opened.recordingId,
      format: opened.format,
      missing: ['depth', 'scale', 'pose'],
    },
  )
}

export { cellState, centreOf }
export type { Flat, Grid }
export const planCell = settings.cell
