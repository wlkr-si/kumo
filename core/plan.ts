import type { PlanCamera } from './camera.ts'
import { metadata, requireValue, type Scan, type XYZ } from './capture.ts'
import { damagedNote, sectionOf, type Surface } from './geometry.ts'
import type { OpenedScan, OpenedVideo } from './recording.ts'
import { Refusal } from './select.ts'
import { planPoints, roomCloud } from './view.ts'
import { cameraPath, firstCrossing } from './crossing.ts'

type Flat = [number, number]
type Status = 'observed' | 'inferred'
type ViewMask = { first: number; bits: Uint32Array }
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
  views: ViewMask[][]
  row: Uint32Array
  step: number
  part?: Int32Array
  tops?: Top[]
}
type Top = { kind: number; level: number; area: number; ids: number[]; cells: Set<number>; filled: Flat[] }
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
  block: 0.4,
  viewGap: 0.15,
  readAhead: 4,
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
  sameLevel: 0.025,
  ledge: 0.02,
  neck: 0.6,
  highestTable: 1.2,
  closeTops: 0.06,
  topArea: 0.05,
  ownTop: 0.12,
  bridge: 0.6,
  blankBridge: 0.15,
  named: 0.2,
  shownSide: 0.4,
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
  const value = new Float64Array(pairs.length),
    weight = new Float64Array(pairs.length)
  for (let i = 0; i < pairs.length; i++) [value[i], weight[i]] = pairs[i]
  return weighted(value, weight, fractions)
}

function patchQuantiles(
  p: Patches,
  ids: ArrayLike<number>,
  fractions: number[],
  read = (i: number) => p.at[3 * i + 1],
  pull = (i: number) => p.area[i],
) {
  const value = new Float64Array(ids.length),
    weight = new Float64Array(ids.length)
  for (let n = 0; n < ids.length; n++) {
    value[n] = read(ids[n])
    weight[n] = pull(ids[n])
  }
  return weighted(value, weight, fractions)
}

function ordered(value: Float64Array, weight: Float64Array, fractions: number[]) {
  const order = new Int32Array(value.length)
  for (let i = 0; i < order.length; i++) order[i] = i
  order.sort((a, b) => value[a] - value[b])
  let total = 0
  for (const i of order) total += weight[i]
  return fractions.map((fraction) => {
    let left = total * fraction
    for (const i of order) {
      left -= weight[i]
      if (left <= 0) return value[i]
    }
    return order.length ? value[order[order.length - 1]] : 0
  })
}

function weighted(value: Float64Array, weight: Float64Array, fractions: number[]) {
  const n = value.length
  if (n < 96) return ordered(value, weight, fractions)
  let low = Infinity,
    high = -Infinity,
    total = 0
  for (let i = 0; i < n; i++) {
    low = Math.min(low, value[i])
    high = Math.max(high, value[i])
    total += weight[i]
  }
  if (low === high && low !== 0) return fractions.map(() => low)
  if (!(low < high) || !(total > 0)) return ordered(value, weight, fractions)
  const last = Math.min(n >> 3, 1023)
  const scale = last / (high - low)
  if (!Number.isFinite(scale)) return ordered(value, weight, fractions)
  const sums = new Float64Array(last + 1)
  const bins = new Uint16Array(n)
  for (let i = 0; i < n; i++) {
    const k = Math.floor((value[i] - low) * scale)
    bins[i] = k
    sums[k] += weight[i]
  }
  const roundingLimit = Number.EPSILON * n * total * 8
  const result: number[] = []
  for (const fraction of fractions) {
    let left = total * fraction
    let k = 0
    while (k < last && left > sums[k]) left -= sums[k++]
    if (left <= roundingLimit || sums[k] - left <= roundingLimit) return ordered(value, weight, fractions)
    const ids: number[] = []
    for (let i = 0; i < n; i++) if (bins[i] === k) ids.push(i)
    ids.sort((a, b) => value[a] - value[b])
    for (const i of ids) {
      left -= weight[i]
      if (Math.abs(left) <= roundingLimit) return ordered(value, weight, fractions)
      if (left < 0) {
        result.push(value[i])
        break
      }
    }
  }
  return result.length === fractions.length ? result : ordered(value, weight, fractions)
}

function cuts(size: number) {
  return {
    corners: new Float32Array(9 * size),
    label: new Uint8Array(size),
    section: new Int32Array(size),
    triangle: new Int32Array(size),
  }
}

function sidesOf(p: ArrayLike<number>, indices: Uint32Array, triangle: number) {
  const a = 3 * indices[3 * triangle],
    b = 3 * indices[3 * triangle + 1],
    c = 3 * indices[3 * triangle + 2]
  const side = (i: number, j: number) => Math.hypot(p[j] - p[i], p[j + 1] - p[i + 1], p[j + 2] - p[i + 2])
  const ab = side(a, b),
    bc = side(b, c),
    ca = side(c, a)
  return { long: Math.max(ab, bc, ca), short: Math.min(ab, bc, ca) }
}

const hair = 1e-9
const clearly = (a: number, b: number) => Math.abs(a - b) > hair * b

const sideOf = (c: Float64Array, at: number, side: number) => {
  const from = at + 3 * side,
    to = at + 3 * ((side + 1) % 3)
  return Math.hypot(c[to] - c[from], c[to + 1] - c[from + 1], c[to + 2] - c[from + 2])
}

function longestSide(c: Float64Array, at: number, size: Float64Array) {
  for (let side = 0; side < 3; side++) {
    const from = at + 3 * side,
      to = at + 3 * ((side + 1) % 3)
    const x = c[to] - c[from],
      y = c[to + 1] - c[from + 1],
      z = c[to + 2] - c[from + 2]
    size[side] = Math.sqrt(x * x + y * y + z * z)
  }
  let longest = 0
  for (let side = 1; side < 3; side++) if (size[side] > size[longest]) longest = side
  for (let side = 0; side < 3; side++)
    if (side !== longest && !clearly(size[side], size[longest])) {
      for (let k = 0; k < 3; k++) size[k] = sideOf(c, at, k)
      return size.indexOf(Math.max(...size))
    }
  return longest
}

export function fitsPlan({ positions, indices }: Surface, triangle: number) {
  const a = 3 * indices[3 * triangle],
    b = 3 * indices[3 * triangle + 1],
    c = 3 * indices[3 * triangle + 2]
  for (let k = 0; k < 3; k++) {
    const x = positions[a + k],
      y = positions[b + k],
      z = positions[c + k]
    if (Math.max(x, y, z) - Math.min(x, y, z) > settings.largestSide / 2)
      return sidesOf(positions, indices, triangle).long <= settings.largestSide
  }
  return true
}

async function patchSize(scan: Scan) {
  let skipped = 0,
    damaged = 0,
    faces = 0
  const sections: Awaited<ReturnType<typeof sectionOf>>[] = []
  const tries = [1, 2, 4, 8, 16, 32].map((scale) => scale * settings.patch)
  const work = tries.map(() => 0)
  for (const mesh of scan.meshes) {
    const section = await sectionOf(scan, mesh)
    sections.push(section)
    if (!section) {
      damaged++
      continue
    }
    const { positions, indices, categories } = section
    for (let i = 0; i < categories.length; i++) {
      const { long, short } = sidesOf(positions, indices, i)
      if (long > settings.largestSide) {
        skipped++
        continue
      }
      faces++
      for (let n = 0; n < tries.length; n++)
        work[n] += 4 * Math.ceil(long / tries[n]) * Math.ceil(short / tries[n])
    }
  }
  const fit = work.findIndex((n) => n <= 4 * settings.goodPatches)
  if (work[work.length - 1] > 4 * settings.mostPatches || faces > settings.mostPatches)
    throw new Refusal(
      'mesh_too_large',
      `This scan has ${faces} surface triangles, more than a plan can be drawn from. Scan one room at a time.`,
      'unsupported',
    )
  return { patch: tries[fit < 0 ? tries.length - 1 : fit], faces, skipped, damaged, sections }
}

async function meshPatches(
  scan: Scan,
): Promise<Patches & { skipped: number; damaged: number; coarse: boolean }> {
  const { patch, faces, skipped, damaged, sections: read } = await patchSize(scan)
  let buffers = cuts(faces)
  let count = 0
  const stack = new Float64Array(9 * 256),
    size = new Float64Array(3)
  let triangle = 0
  for (const [section, mesh] of scan.meshes.entries()) {
    const shape = read[section]
    if (!shape) {
      triangle += mesh.faces
      continue
    }
    const { positions: p, indices, categories } = shape
    for (let i = 0; i < categories.length; i++, triangle++) {
      if (skipped && !fitsPlan(shape, i)) continue
      for (let j = 0; j < 3; j++) {
        const index = 3 * indices[3 * i + j]
        for (let k = 0; k < 3; k++) stack[3 * j + k] = p[index + k]
      }
      for (let top = 9; top > 0; ) {
        top -= 9
        const longest = longestSide(stack, top, size)
        const long = size[longest]
        if (clearly(long, patch) ? long > patch : sideOf(stack, top, longest) > patch) {
          const from = top + 3 * longest,
            to = top + 3 * ((longest + 1) % 3),
            other = top + 3 * ((longest + 2) % 3)
          for (let k = 0; k < 3; k++) {
            const a = stack[from + k],
              b = stack[to + k],
              c = stack[other + k],
              middle = (a + b) / 2
            stack[top + k] = a
            stack[top + 3 + k] = stack[top + 9 + k] = middle
            stack[top + 6 + k] = stack[top + 15 + k] = c
            stack[top + 12 + k] = b
          }
          top += 18
          continue
        }
        if (count === buffers.label.length) {
          const grown = cuts(2 * count)
          for (const key of ['corners', 'label', 'section', 'triangle'] as const) grown[key].set(buffers[key])
          buffers = grown
        }
        for (let k = 0; k < 9; k++) buffers.corners[count * 9 + k] = stack[top + k]
        buffers.label[count] = categories[i]
        buffers.section[count] = section
        buffers.triangle[count] = triangle
        count++
      }
    }
  }
  const corners = buffers.corners.subarray(0, 9 * count)
  const at = new Float32Array(3 * count),
    normal = new Float32Array(3 * count),
    area = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const a = 9 * i
    const ux = corners[a + 3] - corners[a],
      uy = corners[a + 4] - corners[a + 1],
      uz = corners[a + 5] - corners[a + 2]
    const vx = corners[a + 6] - corners[a],
      vy = corners[a + 7] - corners[a + 1],
      vz = corners[a + 8] - corners[a + 2]
    const x = uy * vz - uz * vy,
      y = uz * vx - ux * vz,
      z = ux * vy - uy * vx
    const size = Math.hypot(x, y, z)
    area[i] = size / 2
    if (size) {
      normal[3 * i] = x / size
      normal[3 * i + 1] = y / size
      normal[3 * i + 2] = z / size
    }
    for (let k = 0; k < 3; k++) at[3 * i + k] = (corners[a + k] + corners[a + k + 3] + corners[a + k + 6]) / 3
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
    label: buffers.label.subarray(0, count),
    section: buffers.section.subarray(0, count),
    triangle: buffers.triangle.subarray(0, count),
    hits: new Uint32Array(count),
    views: [],
    row: new Uint32Array(0),
    step: 1,
  }
}

function voxelKey(x: number, y: number, z: number) {
  if (x < -65536 || x >= 65536 || y < -65536 || y >= 65536 || z < -65536 || z >= 65536)
    return [x, y, z].join()
  return ((x + 65536) * 131072 + y + 65536) * 131072 + z + 65536
}

function voxelGroups(at: Float32Array, size: number) {
  const cells = new Map<number | string, number>()
  const group = new Uint32Array(at.length / 3)
  for (let i = 0; i < at.length; i += 3) {
    const key = voxelKey(Math.floor(at[i] / size), Math.floor(at[i + 1] / size), Math.floor(at[i + 2] / size))
    let id = cells.get(key)
    if (id === undefined) {
      id = cells.size
      cells.set(key, id)
    }
    group[i / 3] = id
  }
  return { cells, group }
}

function steadyNormals(at: Float32Array, normal: Float32Array) {
  const size = 2 * settings.depthVoxel
  const { cells, group } = voxelGroups(at, size)
  const sums = new Float64Array(13 * cells.size)
  for (let i = 0; i < at.length; i += 3) {
    const s = 13 * group[i / 3]
    sums[s]++
    for (let k = 0; k < 3; k++) {
      const q = at[i + k]
      sums[s + 1 + k] += q
      sums[s + 10 + k] += normal[i + k]
      sums[s + 4 + k] += q * q
      sums[s + 7 + k] += q * at[i + ((k + 1) % 3)]
    }
  }
  const total = new Float64Array(13)
  const first = new Int32Array(cells.size)
  for (let i = 0; i < at.length; i += 3) {
    const g = group[i / 3]
    if (first[g]) {
      if (first[g] > 0) normal.copyWithin(i, first[g] - 1, first[g] + 2)
      continue
    }
    first[g] = -1
    const x = Math.floor(at[i] / size),
      y = Math.floor(at[i + 1] / size),
      z = Math.floor(at[i + 2] / size)
    total.fill(0)
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const id = cells.get(voxelKey(x + dx, y + dy, z + dz))
          if (id !== undefined) for (let k = 0; k < 13; k++) total[k] += sums[13 * id + k]
        }
    const n = total[0]
    if (n < 6) continue
    const a = total[1] / n,
      b = total[2] / n,
      c = total[3] / n
    const xx = total[4] / n - a * a,
      yy = total[5] / n - b * b,
      zz = total[6] / n - c * c
    const xy = total[7] / n - a * b,
      yz = total[8] / n - b * c,
      zx = total[9] / n - c * a
    const trace = xx + yy + zz
    let vx = total[10],
      vy = total[11],
      vz = total[12]
    for (let step = 0; step < 12; step++) {
      const nx = (trace - xx) * vx - xy * vy - zx * vz
      const ny = (trace - yy) * vy - xy * vx - yz * vz
      const nz = (trace - zz) * vz - zx * vx - yz * vy
      const long = Math.hypot(nx, ny, nz)
      if (!long) break
      vx = nx / long
      vy = ny / long
      vz = nz / long
    }
    if (Math.abs(Math.hypot(vx, vy, vz) - 1) < 1e-6) {
      const sign = vx * total[10] + vy * total[11] + vz * total[12] < 0 ? -1 : 1
      normal[i] = sign * vx
      normal[i + 1] = sign * vy
      normal[i + 2] = sign * vz
      first[g] = i + 1
    }
  }
}

export type PlanUse = 'once' | 'shared'

async function depthPatches(scan: Scan, use: PlanUse): Promise<Patches> {
  const { positions, normals } = await (use === 'shared' ? roomCloud(scan) : planPoints(scan))
  const size = settings.depthVoxel
  const { cells, group } = voxelGroups(positions, size)
  const count = cells.size
  const sums = new Float64Array(7 * count)
  for (let i = 0; i < positions.length; i += 3) {
    const s = 7 * group[i / 3]
    for (let k = 0; k < 3; k++) {
      sums[s + k] += positions[i + k]
      sums[s + 3 + k] += normals[i + k]
    }
    sums[s + 6]++
  }
  const at = new Float32Array(3 * count),
    normal = new Float32Array(3 * count)
  for (let j = 0; j < count; j++) {
    const s = 7 * j
    const long = Math.hypot(sums[s + 3], sums[s + 4], sums[s + 5]) || 1
    for (let k = 0; k < 3; k++) {
      at[3 * j + k] = sums[s + k] / sums[s + 6]
      normal[3 * j + k] = sums[s + 3 + k] / long
    }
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
    views: [],
    row: new Uint32Array(0),
    step: 1,
  }
}

type Block = {
  at: number[]
  half: number[]
  ids: Int32Array
  spots: Float32Array
  masks: ViewMask[]
}

function blocksOf(p: Patches): Block[] {
  const members = new Map<number, number[]>()
  for (let i = 0; i < p.count; i++) {
    let key = 0
    for (let k = 0; k < 3; k++) key = key * 1024 + (Math.floor(p.at[3 * i + k] / settings.block) & 1023)
    const list = members.get(key)
    if (list) list.push(i)
    else members.set(key, [i])
  }
  return [...members.values()].map((ids) => {
    const spots = new Float32Array(6 * ids.length)
    const low = [Infinity, Infinity, Infinity],
      high = [-Infinity, -Infinity, -Infinity]
    for (let n = 0; n < ids.length; n++) {
      const i = ids[n]
      for (let k = 0; k < 3; k++) {
        spots[6 * n + k] = p.at[3 * i + k]
        spots[6 * n + 3 + k] = p.normal[3 * i + k]
        low[k] = Math.min(low[k], p.at[3 * i + k])
        high[k] = Math.max(high[k], p.at[3 * i + k])
      }
    }
    return {
      at: low.map((v, k) => (v + high[k]) / 2),
      half: low.map((v, k) => (high[k] - v) / 2 + 0.01),
      ids: Int32Array.from(ids),
      spots,
      masks: [],
    }
  })
}

function outOfView({ at, half }: Block, m: number[], planes: number[][]) {
  for (const [a, b, c, d] of planes)
    if (
      a * (at[0] - m[12]) +
        b * (at[1] - m[13]) +
        c * (at[2] - m[14]) +
        Math.abs(a) * half[0] +
        Math.abs(b) * half[1] +
        Math.abs(c) * half[2] +
        d <
      0
    )
      return true
  return false
}

function depthCoverage(
  frame: Scan['frames'][number],
  depth: Float32Array,
  confidence: Uint8Array,
  usable: (d: number, level: number) => boolean,
) {
  const { width, height, pose: m } = frame
  const [fx, fy, cx, cy] = frame.intrinsics
  const sx = width / frame.imageWidth
  const sy = height / frame.imageHeight
  const tile = 8
  const columns = Math.ceil(width / tile)
  const rows = Math.ceil(height / tile)
  const low = new Float32Array(columns * rows).fill(Infinity)
  const high = new Float32Array(low.length)
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y / tile) * columns
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const d = depth[i]
      if (!usable(d, confidence[i])) continue
      const k = row + Math.floor(x / tile)
      if (d < low[k]) low[k] = d
      if (d > high[k]) high[k] = d
    }
  }
  const pad = 1e-7
  const slack = settings.viewGap + pad
  return ({ at, half }: Block) => {
    const dx = at[0] - m[12],
      dy = at[1] - m[13],
      dz = at[2] - m[14]
    const centre = (k: number) => m[k] * dx + m[k + 1] * dy + m[k + 2] * dz
    const radius = (k: number) =>
      Math.abs(m[k]) * half[0] + Math.abs(m[k + 1]) * half[1] + Math.abs(m[k + 2]) * half[2] + pad
    const z = -centre(8),
      r = radius(8)
    const near = Math.max(settings.near, z - r)
    const far = Math.min(settings.far, z + r)
    if (near > far) return false
    const first = (a: number, c: number, scale: number) =>
      Math.floor(((c + a / (a < 0 ? near : far)) * scale + 0.5 - pad) / tile)
    const last = (a: number, c: number, scale: number) =>
      Math.floor(((c + a / (a > 0 ? near : far)) * scale + 0.5 + pad) / tile)
    const x = fx * centre(0),
      y = -fy * centre(4)
    const u = Math.abs(fx) * radius(0),
      v = Math.abs(fy) * radius(4)
    const left = Math.max(0, first(x - u, cx, sx))
    const right = Math.min(columns - 1, last(x + u, cx, sx))
    const top = Math.max(0, first(y - v, cy, sy))
    const bottom = Math.min(rows - 1, last(y + v, cy, sy))
    for (let j = top; j <= bottom; j++)
      for (let k = j * columns + left; k <= j * columns + right; k++)
        if (low[k] <= far + slack && high[k] >= near - slack) return true
    return false
  }
}

async function look(scan: Scan, p: Patches, minConfidence: number): Promise<Rays> {
  p.step = Math.max(1, Math.ceil((p.count * scan.frames.length) / settings.mostChecks))
  const frames = scan.frames.flatMap((frame, index) => (index % p.step ? [] : [frame]))
  p.views = new Array(p.count)
  p.row = new Uint32Array(p.count)
  p.hits.fill(0)
  const pixels = frames.reduce((n, f) => n + f.width * f.height, 0)
  const every = Math.max(1, Math.ceil(pixels / settings.rays))
  const most = Math.ceil(pixels / every) + frames.length
  const rays: Rays = { count: 0, eye: new Float32Array(3 * most), end: new Float32Array(3 * most) }
  const blocks = blocksOf(p)
  const read = (f: Scan['frames'][number]) => {
    const bytes = scan.source.bytes(f.offset, 5 * f.width * f.height)
    bytes.catch(() => undefined)
    return bytes
  }
  const ahead = frames.slice(0, settings.readAhead).map(read)
  for (const [index, f] of frames.entries()) {
    const data = await (ahead.shift() as Promise<Uint8Array>)
    if (index + settings.readAhead < frames.length) ahead.push(read(frames[index + settings.readAhead]))
    const { width: w, height: h, pose: m } = f
    requireValue(data.length === 5 * w * h, 'Incomplete depth data.')
    const floats = data.byteOffset % 4 ? new Uint8Array(data.subarray(0, 4 * w * h)) : data
    const depth = new Float32Array(floats.buffer, floats.byteOffset, w * h)
    const confidence = data.subarray(4 * w * h)
    const [fx, fy, cx, cy] = f.intrinsics
    const sx = w / f.imageWidth,
      sy = h / f.imageHeight
    const usable = (d: number, level: number) =>
      level >= minConfidence && level <= 2 && d >= settings.near && d <= settings.far
    const forward = [-m[8], -m[9], -m[10]]
    const plane = (axis: number, scale: number, offset: number, d = 0) => [
      ...forward.map((v, k) => scale * m[axis + k] + offset * v),
      d,
    ]
    const planes = [
      plane(0, 0, 1, -settings.near),
      plane(0, 0, -1, settings.far),
      plane(0, fx * sx, cx * sx + 0.5),
      plane(0, -fx * sx, w - 0.5 - cx * sx),
      plane(4, -fy * sy, cy * sy + 0.5),
      plane(4, fy * sy, h - 0.5 - cy * sy),
    ]
    const covers = p.count > 4 * w * h ? depthCoverage(f, depth, confidence, usable) : null
    const first = index & ~31,
      bit = 1 << (index & 31)
    for (const block of blocks) {
      if (outOfView(block, m, planes) || (covers && !covers(block))) continue
      const { ids, spots, masks } = block
      const last = masks[masks.length - 1]
      let bits = last?.first === first ? last.bits : null
      for (let n = 0; n < ids.length; n++) {
        const dx = spots[6 * n] - m[12],
          dy = spots[6 * n + 1] - m[13],
          dz = spots[6 * n + 2] - m[14]
        const z = -(m[8] * dx + m[9] * dy + m[10] * dz)
        if (z < settings.near || z > settings.far) continue
        const u = Math.round((cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / z) * sx),
          v = Math.round((cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / z) * sy)
        if (u < 0 || v < 0 || u >= w || v >= h) continue
        const pixel = v * w + u,
          d = depth[pixel]
        const gap = Math.abs(d - z)
        if (gap > settings.viewGap || !usable(d, confidence[pixel])) continue
        const toward = -(spots[6 * n + 3] * dx + spots[6 * n + 4] * dy + spots[6 * n + 5] * dz)
        let facing = toward / Math.sqrt(dx * dx + dy * dy + dz * dz)
        const allowed = () => Math.min(settings.viewGap, 0.02 + 0.01 * z + (0.7 * z) / (fx * sx * facing))
        if (Math.abs(facing - 0.08) < hair || Math.abs(gap - allowed()) < hair)
          facing = toward / Math.hypot(dx, dy, dz)
        if (facing < 0.08 || gap > allowed()) continue
        const i = ids[n]
        p.hits[i]++
        if (!bits) {
          bits = new Uint32Array(ids.length)
          masks.push({ first, bits })
        }
        bits[n] |= bit
      }
    }
    for (let j = (index * 7) % every; j < w * h; j += every) {
      const d = depth[j]
      if (!usable(d, confidence[j])) continue
      const x = (((j % w) / sx - cx) * d) / fx,
        y = ((cy - Math.floor(j / w) / sy) * d) / fy
      for (let k = 0; k < 3; k++) {
        rays.eye[3 * rays.count + k] = m[12 + k]
        rays.end[3 * rays.count + k] = m[k] * x + m[4 + k] * y - m[8 + k] * d + m[12 + k]
      }
      rays.count++
    }
  }
  for (const { ids, masks } of blocks) {
    for (let n = 0; n < ids.length; n++) {
      p.views[ids[n]] = masks
      p.row[ids[n]] = n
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
  const spans = new Float64Array(2 * ids.length)
  let low = Infinity,
    high = -Infinity
  for (let n = 0; n < ids.length; n++) {
    const [a, b] = reachOf(p, ids[n], u)
    spans[2 * n] = a
    spans[2 * n + 1] = b
    low = Math.min(low, a)
    high = Math.max(high, b)
  }
  low -= 2 * step
  const raw = new Float64Array(Math.max(0, Math.ceil((high - low) / step)) + 3)
  for (let n = 0; n < ids.length; n++) {
    const i = ids[n],
      a = spans[2 * n],
      b = spans[2 * n + 1]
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
  const part = after > before ? Math.min(1, Math.max(0, (threshold - before) / (after - before))) : 0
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
  const inside = density.slice(q10, q90 + 1).sort()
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
  const span = { low: edge(0, 1), high: edge(density.length - 1, -1) }
  let first = Infinity,
    most = -Infinity
  for (const i of ids) {
    const [a, b] = reachOf(p, i, u)
    first = Math.min(first, a)
    most = Math.max(most, b)
  }
  span.low.at = Math.max(span.low.at, first)
  span.high.at = Math.min(span.high.at, most)
  return span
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
  crossedAtFrame?: number
  cut?: boolean
  clear?: number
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

function fitLine(p: Patches, ids: Uint32Array, weight: (i: number) => number, facing: Flat): Line | null {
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

function passes(rays: Rays, line: Line, buffer: Float64Array) {
  let used = 0
  for (let i = 0; i < 3 * rays.count; i += 3) {
    const from = across(line, rays.eye[i], rays.eye[i + 2]),
      to = across(line, rays.end[i], rays.end[i + 2])
    if (from < 0.05 || to > -settings.sameWall) continue
    const s = from / (from - to)
    const x = rays.eye[i] + s * (rays.end[i] - rays.eye[i]),
      y = rays.eye[i + 1] + s * (rays.end[i + 1] - rays.eye[i + 1]),
      z = rays.eye[i + 2] + s * (rays.end[i + 2] - rays.eye[i + 2])
    buffer[used++] = x * line.along[0] + z * line.along[1]
    buffer[used++] = y
  }
  return buffer.subarray(0, used)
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
  const over = (wall: Wall) => {
    const t = x * wall.along[0] + z * wall.along[1]
    return t > wall.low.at - margin && t < wall.high.at + margin
  }
  return walls.some((wall) => {
    if (!over(wall)) return false
    const d = across(wall, x, z)
    if (d >= 0.01 || d <= -reach) return false
    return !walls.some((other) => {
      if (!over(other)) return false
      const front = across(other, x, z)
      return (
        front >= 0 && front < -d && other.normal[0] * wall.normal[0] + other.normal[1] * wall.normal[1] < -0.9
      )
    })
  })
}

function clearDepth(rays: Rays, line: Line, crossings: Float64Array, bottom: number) {
  const slot = (t: number) => Math.floor(t / settings.cell)
  const bins = new Map<number, { through: number; low: number; high: number; on: number }>()
  for (let i = 0; i < crossings.length; i += 2) {
    const y = crossings[i + 1] - bottom
    if (y < 0.25 || y > 1.85) continue
    const key = slot(crossings[i])
    const cell = bins.get(key) ?? { through: 0, low: y, high: y, on: 0 }
    cell.through++
    cell.low = Math.min(cell.low, y)
    cell.high = Math.max(cell.high, y)
    bins.set(key, cell)
  }
  for (const [key, cell] of bins) if (cell.through < 8 || cell.high - cell.low < 0.65) bins.delete(key)
  if (!bins.size) return null
  for (let i = 0; i < 3 * rays.count; i += 3) {
    const y = rays.end[i + 1] - bottom
    if (y < 0.25 || y > 1.85 || Math.abs(across(line, rays.end[i], rays.end[i + 2])) > 0.1) continue
    const cell = bins.get(slot(rays.end[i] * line.along[0] + rays.end[i + 2] * line.along[1]))
    if (cell) cell.on++
  }
  return (t: number) => {
    const cell = bins.get(slot(t))
    return cell && cell.through > 2 * cell.on
  }
}

function standingRuns(
  p: Patches,
  ids: number[],
  line: Line,
  crossings: Float64Array,
  bottom: number,
  rays: Rays,
) {
  const weight = (i: number) => p.area[i] * (p.label[i] === label.wall ? settings.wallLabelWeight : 1)
  const raised = ids.filter((i) => p.at[3 * i + 1] > bottom + settings.skirting)
  if (!raised.length) return []
  const runs = runsOf(profileOf(p, raised, line.along, weight), settings.wallSeenHeight, 0.1)
  const along = (i: number) => p.at[3 * i] * line.along[0] + p.at[3 * i + 2] * line.along[1]
  const clear = p.from === 'depth' ? clearDepth(rays, line, crossings, bottom) : null
  const lower = ids.filter((i) => p.at[3 * i + 1] < bottom + settings.lintel && !clear?.(along(i)))
  const standing = lower.length
    ? runsOf(profileOf(p, lower, line.along), settings.wallSeenHeight / 2, 0.1)
    : []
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

function throughGap(crossings: Float64Array, from: number, to: number, bottom: number) {
  const slots = Math.max(1, Math.round((to - from) / 0.1))
  const seen = new Set<number>()
  let count = 0
  for (let i = 0; i < crossings.length; i += 2) {
    const t = crossings[i],
      y = crossings[i + 1]
    if (t <= from || t >= to || y < bottom + 0.1 || y > bottom + 2.1) continue
    count++
    seen.add(Math.floor(((t - from) / (to - from)) * slots))
  }
  return count >= 12 && seen.size >= slots * 0.25
}

type PatchRange = { start: number; end: number; x: number; z: number; dx: number; dz: number }

function rangesOf(p: Patches, ids: number[]) {
  const ranges: PatchRange[] = []
  for (let start = 0; start < ids.length; start += 64) {
    const end = Math.min(start + 64, ids.length)
    let x0 = Infinity,
      x1 = -Infinity,
      z0 = Infinity,
      z1 = -Infinity
    for (let n = start; n < end; n++) {
      const i = 3 * ids[n]
      x0 = Math.min(x0, p.at[i])
      x1 = Math.max(x1, p.at[i])
      z0 = Math.min(z0, p.at[i + 2])
      z1 = Math.max(z1, p.at[i + 2])
    }
    ranges.push({
      start,
      end,
      x: (x0 + x1) / 2,
      z: (z0 + z1) / 2,
      dx: (x1 - x0) / 2 + hair,
      dz: (z1 - z0) / 2 + hair,
    })
  }
  return ranges
}

function radiusOn(range: PatchRange, axis: Flat) {
  return range.dx * Math.abs(axis[0]) + range.dz * Math.abs(axis[1])
}

function findWalls(
  p: Patches,
  seen: number[],
  rays: Rays,
  bottom: number,
  barred: Uint8Array,
  covers: Cover[],
) {
  const candidates = new Uint32Array(seen.length)
  let count = 0
  for (const i of seen)
    if (
      Math.abs(p.normal[3 * i + 1]) < 0.35 &&
      p.label[i] !== label.floor &&
      p.label[i] !== label.ceiling &&
      !barred[i]
    )
      candidates[count++] = i
  const walls: Wall[] = []
  const taken = new Uint8Array(p.count)
  if (!count) return { walls, taken }
  const votesFor = [0.3, 1, 0, 0, 0, 0, 1, 0.6]
  const fitsFor = [0.1, 1, 0, 0, 0, 0, 0.1, 0.1]
  const weight = (i: number) => p.area[i] * (votesFor[p.label[i]] ?? 0.3)
  const pull = (i: number) => p.area[i] * (fitsFor[p.label[i]] ?? 0.1)
  let labelledArea = 0
  const middle: Flat = [0, 0]
  const doors: number[] = []
  for (let n = 0; n < count; n++) {
    const i = candidates[n]
    if (p.label[i] === label.wall) labelledArea += p.area[i]
    if (p.label[i] === label.door) doors.push(i)
    middle[0] += p.at[3 * i]
    middle[1] += p.at[3 * i + 2]
  }
  middle[0] /= count
  middle[1] /= count
  let reach = 0
  for (let n = 0; n < count; n++) {
    const i = candidates[n]
    reach = Math.max(reach, Math.hypot(p.at[3 * i] - middle[0], p.at[3 * i + 2] - middle[1]))
  }
  const bin = 0.04,
    turns = 180,
    offsets = Math.ceil((2 * reach) / bin) + 4
  const votes = new Float64Array(turns * offsets)
  const spokes = Array.from({ length: turns }, (_, t) => {
    const angle = (t * 2 * Math.PI) / turns
    return [Math.cos(angle), Math.sin(angle)]
  })
  const vote = (i: number, sign: number) => {
    const turn = Math.round((Math.atan2(p.normal[3 * i + 2], p.normal[3 * i]) / (2 * Math.PI)) * turns)
    const x = p.at[3 * i] - middle[0],
      z = p.at[3 * i + 2] - middle[1],
      strength = sign * weight(i)
    let t = turn < 2 ? turn - 2 + turns : turn - 2
    for (let k = -2; k <= 2; k++, t++) {
      if (t === turns) t = 0
      const r = x * spokes[t][0] + z * spokes[t][1] + reach
      const at = t * offsets + Math.floor(r / bin) + 1
      const w = strength * (1 - Math.abs(k) * 0.25)
      votes[at - 1] += w / 2
      votes[at] += w
      votes[at + 1] += w / 2
    }
  }
  for (let i = 0; i < count; i++) vote(candidates[i], 1)
  const nearby = new Uint32Array(count)
  const inBand = new Uint32Array(count)
  const sheets: (() => void)[] = []
  const buffer = new Float64Array(2 * rays.count)
  for (let round = 0; round < 60 && count; round++) {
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
    const seed = line
    const search = 0.35
    let close = 0
    for (let j = 0; j < count; j++) {
      const i = candidates[j]
      if (Math.abs(across(seed, p.at[3 * i], p.at[3 * i + 2])) < search) nearby[close++] = i
    }
    const near = (band: number, cosine: number) => {
      const [nx, nz] = line.normal
      const drift =
        Math.abs(across(line, ...middle) - across(seed, ...middle)) +
        reach * Math.hypot(nx - seed.normal[0], nz - seed.normal[1])
      const narrow = band + drift + hair < search
      const list = narrow ? nearby : candidates
      const length = narrow ? close : count
      let n = 0
      for (let j = 0; j < length; j++) {
        const i = list[j]
        if (
          Math.abs(across(line, p.at[3 * i], p.at[3 * i + 2])) < band &&
          p.normal[3 * i] * nx + p.normal[3 * i + 2] * nz > cosine
        )
          inBand[n++] = i
      }
      return inBand.subarray(0, n)
    }
    for (const band of [0.12, 0.09, settings.wallBand, settings.wallBand])
      line = fitLine(p, near(band, 0.85), pull, line.normal) ?? line
    const around = near(settings.wallBand, 0.85)
    const [low, high] = patchQuantiles(
      p,
      around,
      [0.16, 0.84],
      (i) => across(line, p.at[3 * i], p.at[3 * i + 2]),
      pull,
    )
    const tight = Math.max(0.02, high - low)
    line =
      fitLine(
        p,
        around.filter((i) => Math.abs(across(line, p.at[3 * i], p.at[3 * i + 2]) - (low + high) / 2) < tight),
        pull,
        line.normal,
      ) ?? line
    const ids = Array.from(near(settings.wallBand, 0.7))
    if (!ids.length) {
      votes[peak] = 0
      continue
    }
    let removed = 0
    for (let k = 0; k < count; k++) {
      const i = candidates[k]
      if (removed < ids.length && i === ids[removed]) {
        vote(i, -1)
        removed++
      } else candidates[k - removed] = i
    }
    count -= removed
    const crossings = passes(rays, line, buffer)
    const pieces = standingRuns(p, ids, line, crossings, bottom, rays)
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
      const [low, high] = patchQuantiles(p, own, [0.02, 0.98])
      const seenLength = parts.reduce(
        (n, part) => n + (part.status === 'observed' ? part.to - part.from : 0),
        0,
      )
      const labelled = known >= settings.wallLabelled * area
      if (seenLength < settings.wallLength || high - low < settings.wallHeight) continue
      const build = (labelled: boolean, crossings: Float64Array) => {
        const twin = walls.find(
          (wall) =>
            wall.normal[0] * line.normal[0] + wall.normal[1] * line.normal[1] > 0.98 &&
            Math.abs(across(wall, ...pointOn(line, (from + to) / 2))) < settings.sameWall &&
            Math.min(wall.high.at, to) - Math.max(wall.low.at, from) > (to - from) / 2,
        )
        for (const i of own) taken[i] = 1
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
          let beyond = 0
          for (let i = 0; i < crossings.length && beyond < 20; i += 2) {
            const d = (crossings[i] - at) * direction,
              y = crossings[i + 1]
            if (d > 0.05 && d < 0.4 && y > bottom + 0.1 && y < high) beyond++
          }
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
        const gaps = p.from === 'depth' ? parts.filter((part) => part.status === 'opening') : []
        const inWall = (t: number) => t > from && t < to && !gaps.some((part) => t >= part.from && t <= part.to)
        let past = 0
        for (let i = 0; i < crossings.length; i += 2)
          if (crossings[i + 1] > low && crossings[i + 1] < high && inWall(crossings[i])) past++
        let on = 0
        for (let i = 0; i < 3 * rays.count; i += 3) {
          const t = rays.end[i] * line.along[0] + rays.end[i + 2] * line.along[1]
          if (Math.abs(across(line, rays.end[i], rays.end[i + 2])) < 0.1 && inWall(t)) on++
        }
        if (past > 0.1 * on) continue
        if (
          high - low < settings.wallShapeHeight ||
          high - bottom < settings.wallShapeTop ||
          seenLength < (labelledArea > 1 ? 2 : 1)
        ) {
          const doors = own.reduce((n, i) => n + (p.label[i] === label.door ? p.area[i] : 0), 0)
          if (high - low > settings.sheetHeight && high - bottom > settings.sheetTop) {
            const saved = crossings.slice()
            sheets.push(() => {
              const meets = [from, to].every((at) => walls.some((wall) => meeting(line, at, wall) !== null))
              const named = known + doors >= settings.wallLabelled * area
              if (meets && (named || !standsBefore(line, from, to, hullsOf(walls)))) build(named, saved)
            })
          }
          continue
        }
      }
      build(labelled, crossings)
    }
  }
  for (const sheet of sheets) sheet()
  for (const wall of walls)
    for (const i of doors) {
      const d = across(wall, p.at[3 * i], p.at[3 * i + 2]),
        t = p.at[3 * i] * wall.along[0] + p.at[3 * i + 2] * wall.along[1]
      const facing = p.normal[3 * i] * wall.normal[0] + p.normal[3 * i + 2] * wall.normal[1]
      if (facing < 0.7 || taken[i]) continue
      if (d > settings.wallBand || d < -settings.leafDepth || t < wall.low.at || t > wall.high.at) continue
      wall.leaves.push(i)
      taken[i] = 1
    }

  joinCorners(walls)
  if (labelledArea > 1) for (const wall of walls) keepLabelled(p, wall)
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
    if (facing > 0.95 && d < -settings.sameWall && t > wall.low.at - 1 && t < wall.high.at + 1) {
      area += p.area[i]
      if (area > settings.namedArea) return true
    }
  }
  return false
}

function recessesOf(p: Patches, seen: number[], hull: Hull, ranges: PatchRange[]) {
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
      for (const range of ranges) {
        if (
          Math.abs(range.x * hull.along[0] + range.z * hull.along[1] - edge) >
          0.15 + radiusOn(range, hull.along)
        )
          continue
        for (let n = range.start; n < range.end; n++) {
          const i = seen[n]
          const x = p.at[3 * i],
            z = p.at[3 * i + 2]
          const facing = (p.normal[3 * i] * hull.along[0] + p.normal[3 * i + 2] * hull.along[1]) * sign
          if (facing < 0.7 || Math.abs(x * hull.along[0] + z * hull.along[1] - edge) > 0.15) continue
          const k = Math.floor(-across(hull, x, z) / 0.1)
          bins.set(k, (bins.get(k) ?? 0) + p.area[i])
        }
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

type Outside = Map<Hull, number[]>

function beyondHulls(
  p: Patches,
  seen: number[],
  walls: Wall[],
  eyes: XYZ[],
  hidden: Uint8Array,
  outside: Outside,
) {
  if (!eyes.length) return
  const ranges = rangesOf(p, seen)
  for (const own of hullsOf(walls)) {
    const hull = { ...own, low: reachOut(own, walls, 'low'), high: reachOut(own, walls, 'high') }
    if (wentPast(hull, eyes)) continue
    const ids: number[] = []
    const tall = hull.top - hull.bottom > 1.6
    const distances = eyes.map(([x, , z]) => across(hull, x, z))
    const through = (i: number, x: number, y: number, z: number, d: number) => {
      let needed = Math.ceil(0.9 * p.hits[i]),
        spare = p.hits[i] - needed
      const row = p.row[i]
      for (const mask of p.views[i]) {
        for (let bits = mask.bits[row]; bits; bits &= bits - 1) {
          const n = mask.first + 31 - Math.clz32(bits & -bits)
          const from = distances[n]
          if (from > 0) {
            const [ex, ey, ez] = eyes[n]
            const s = from / (from - d)
            const at = (ex + s * (x - ex)) * hull.along[0] + (ez + s * (z - ez)) * hull.along[1]
            if (at > hull.low && at < hull.high && (tall || ey + s * (y - ey) < hull.top + 0.05)) {
              if (--needed === 0) return true
              continue
            }
          }
          if (--spare < 0) return false
        }
      }
      return false
    }
    let recesses: ReturnType<typeof recessesOf> | undefined
    for (const range of ranges) {
      if (across(hull, range.x, range.z) - radiusOn(range, hull.normal) >= -0.03) continue
      for (let n = range.start; n < range.end; n++) {
        const i = seen[n]
        if (hidden[i]) continue
        const x = p.at[3 * i],
          z = p.at[3 * i + 2]
        const d = across(hull, x, z)
        const leaf = p.label[i] === label.door || p.label[i] === label.window
        const level = p.normal[3 * i + 1] > 0.7
        if (d >= -(level ? 0.03 : leaf ? settings.leafDepth : settings.beyond)) continue
        if (!through(i, x, p.at[3 * i + 1], z, d)) continue
        recesses ??= recessesOf(p, seen, hull, ranges)
        const t = x * hull.along[0] + z * hull.along[1]
        const slack = level ? 0 : 0.2
        if (recesses.some((r) => r.depth && t > r.from - 0.15 && t < r.to + 0.15 && -d < r.depth + slack))
          continue
        hidden[i] = 1
        ids.push(i)
      }
    }
    if (ids.length) outside.set(hull, ids)
  }
}

function settleWalls(p: Patches, seen: number[], rays: Rays, bottom: number, eyes: XYZ[]) {
  const barred = new Uint8Array(p.count)
  const covers: Cover[] = []
  const outside: Outside = new Map()
  const hidden = new Uint8Array(p.count)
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
      for (const i of ids) barred[i] = 1
      for (const i of leaves) barred[i] = 1
    }
    if (fronts.length && pass < 12) continue
    const before = outside.size
    if (!fronts.length && pass < 12) beyondHulls(p, inside, found.walls, eyes, hidden, outside)
    if (outside.size > before) {
      inside = inside.filter((i) => !hidden[i])
      continue
    }
    markCrossings(p, found.walls, outside)
    return { ...found, inside, outside }
  }
}

const maybeFront = (wall: Wall) => !wall.labelled && [wall.low, wall.high].some((e) => e.is !== 'corner')

function keepLabelled(p: Patches, wall: Wall) {
  if (!wall.labelled) return
  const ids = wall.ids.filter((i) => [label.wall, label.window, label.door].includes(p.label[i]))
  const runs = ids.length ? runsOf(profileOf(p, ids, wall.along), settings.wallSeenHeight, 0.1) : []
  if (!runs.length) return
  const ends = { low: runs[0][0], high: runs[runs.length - 1][1] }
  for (const side of ['low', 'high'] as const) {
    const past = side === 'low' ? ends.low - wall[side].at : wall[side].at - ends.high
    if (wall[side].is === 'corner' || past < 0.05) continue
    const before = wall.parts
    trimWall(wall, side, ends[side])
    while (wall.parts.length && wall.parts.at(side === 'low' ? 0 : -1)?.status !== 'observed')
      wall.parts.splice(side === 'low' ? 0 : -1, 1)
    const last = wall.parts.at(side === 'low' ? 0 : -1)
    if (!last) {
      wall.parts = before
      return
    }
    wall[side] = { ...wall[side], at: side === 'low' ? last.from : last.to, is: 'open' }
  }
}

function trimWall(wall: Wall, side: 'low' | 'high', at: number) {
  wall.parts = wall.parts.flatMap((part) => {
    const from = side === 'low' ? Math.max(part.from, at) : part.from,
      to = side === 'high' ? Math.min(part.to, at) : part.to
    return to - from > 0.01 ? [{ ...part, from, to }] : []
  })
}

function stopAtHull(wall: Wall, side: 'low' | 'high', hulls: Set<Hull>) {
  const [x, z] = pointOn(wall, wall[side].at)
  const far = pointOn(wall, wall[side === 'low' ? 'high' : 'low'].at)
  for (const hull of hulls) {
    const d = across(hull, x, z)
    if (Math.abs(alike(hull, wall)) > 0.9 || d > -0.02 || d < -0.6 || across(hull, ...far) < 0.3) continue
    const slope = wall.along[0] * hull.normal[0] + wall.along[1] * hull.normal[1]
    const at = wall[side].at - d / slope
    const [hx, hz] = pointOn(wall, at)
    const t = hx * hull.along[0] + hz * hull.along[1]
    if (t < hull.low - settings.corner || t > hull.high + settings.corner) continue
    trimWall(wall, side, at)
    wall[side] = { at, sigma: Math.max(wall[side].sigma, 0.03), is: 'crossing', with: hull.walls[0] }
    return true
  }
  return false
}

function markCrossings(p: Patches, walls: Wall[], outside: Outside) {
  const hulls = new Set(outside.keys())
  for (const wall of walls)
    for (const side of ['low', 'high'] as const) {
      const sign = side === 'low' ? -1 : 1
      if (stopAtHull(wall, side, hulls)) continue
      let area = 0
      for (const ids of outside.values())
        for (const i of ids) {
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
  touching?: number[]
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
  const weight = Float64Array.from(sample, (i) => p.area[i]),
    value = new Float64Array(sample.length)
  const sizes = new Map<number, number>()
  const size = (angle: number) => {
    const known = sizes.get(angle)
    if (known !== undefined) return known
    const c = Math.cos(angle),
      s = Math.sin(angle)
    const area = [
      [c, s],
      [-s, c],
    ].reduce((area, [x, z]) => {
      for (let n = 0; n < sample.length; n++) {
        const i = sample[n]
        value[n] = p.at[3 * i] * x + p.at[3 * i + 2] * z
      }
      const [low, high] = weighted(value, weight, [0.01, 0.99])
      return area * (high - low + 0.02)
    }, 1)
    sizes.set(angle, area)
    return area
  }
  const { cell } = settings
  const filled = (angle: number) => {
    const cells = new Set<number>()
    const c = Math.cos(angle),
      s = Math.sin(angle)
    for (const i of ids) {
      const x = p.at[3 * i],
        z = p.at[3 * i + 2]
      const a = x * c + z * s,
        b = z * c - x * s
      cells.add(Math.floor(a / cell) * 2 ** 26 + Math.floor(b / cell))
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

class Plot {
  x = Infinity
  z = Infinity
  columns = 0
  rows = 0
  constructor(p: Patches, ids: number[]) {
    let x1 = -Infinity,
      z1 = -Infinity
    for (const i of ids) {
      this.x = Math.min(this.x, p.at[3 * i])
      this.z = Math.min(this.z, p.at[3 * i + 2])
      x1 = Math.max(x1, p.at[3 * i])
      z1 = Math.max(z1, p.at[3 * i + 2])
    }
    this.x -= 0.2
    this.z -= 0.2
    this.columns = Math.ceil((x1 - this.x + 0.2) / settings.cell)
    this.rows = Math.ceil((z1 - this.z + 0.2) / settings.cell)
  }
  cell(x: number, z: number) {
    const i = Math.floor((x - this.x) / settings.cell),
      j = Math.floor((z - this.z) / settings.cell)
    return i < 0 || j < 0 || i >= this.columns || j >= this.rows ? -1 : j * this.columns + i
  }
  centre(k: number): Flat {
    return [
      this.x + ((k % this.columns) + 0.5) * settings.cell,
      this.z + (Math.floor(k / this.columns) + 0.5) * settings.cell,
    ]
  }
}

function crossingLevel(rays: Rays, level: number, use: (x: number, z: number) => void) {
  for (let i = 0; i < 3 * rays.count; i += 3) {
    const from = rays.eye[i + 1] - level,
      to = rays.end[i + 1] - level
    if (from < 0.05 || to > -0.04) continue
    const s = from / (from - to)
    use(
      rays.eye[i] + s * (rays.end[i] - rays.eye[i]),
      rays.eye[i + 2] + s * (rays.end[i + 2] - rays.eye[i + 2]),
    )
  }
}

function touched(p: Patches, i: number, plot: Plot) {
  const x = p.at[3 * i],
    z = p.at[3 * i + 2]
  const cells = [plot.cell(x, z)]
  if (p.corners)
    for (let c = 9 * i; c < 9 * i + 9; c += 3)
      cells.push(plot.cell((2 * p.corners[c] + x) / 3, (2 * p.corners[c + 2] + z) / 3))
  return cells.filter((k) => k >= 0)
}

function smoothHeights(p: Patches, ids: number[], plot: Plot) {
  const columns = new Map<number, number[]>()
  for (const i of ids) {
    const k = plot.cell(p.at[3 * i], p.at[3 * i + 2])
    const list = columns.get(k)
    if (list) list.push(i)
    else columns.set(k, [i])
  }
  const heights = new Map<number, number>()
  for (const i of ids) {
    const k = plot.cell(p.at[3 * i], p.at[3 * i + 2])
    let sum = 0,
      area = 0
    for (const dz of [-plot.columns, 0, plot.columns])
      for (const dx of [-1, 0, 1])
        for (const other of columns.get(k + dz + dx) ?? []) {
          if (Math.abs(p.at[3 * other + 1] - p.at[3 * i + 1]) > settings.ledge) continue
          sum += p.at[3 * other + 1] * p.area[other]
          area += p.area[other]
        }
    heights.set(i, sum / area)
  }
  return heights
}

function closeHoles(cells: Set<number>, columns: number, through: Uint8Array) {
  const solid = new Set(cells)
  const steps = [-columns - 1, -columns, 1 - columns, -1, 1, columns - 1, columns, columns + 1]
  for (let pass = 0; pass < 3; pass++) {
    const counts = new Map<number, number>()
    for (const k of solid)
      for (const step of steps)
        if (!solid.has(k + step)) counts.set(k + step, (counts.get(k + step) ?? 0) + 1)
    for (const [k, count] of counts) if (count >= 5 && through[k] < 2) solid.add(k)
  }
  return solid
}

function depthInside(cells: Set<number>, columns: number) {
  const depth = new Map<number, number>()
  const steps = [
    [-1, 1],
    [1, 1],
    [-columns, 1],
    [columns, 1],
    [-columns - 1, Math.SQRT2],
    [1 - columns, Math.SQRT2],
    [columns - 1, Math.SQRT2],
    [columns + 1, Math.SQRT2],
  ]
  let edge: number[] = []
  for (const k of cells)
    if (steps.slice(0, 4).some(([step]) => !cells.has(k + step))) {
      depth.set(k, 1)
      edge.push(k)
    }
  while (edge.length) {
    const next: number[] = []
    for (const k of edge)
      for (const [step, far] of steps) {
        const reach = (depth.get(k) as number) + far
        if (!cells.has(k + step) || (depth.get(k + step) ?? Infinity) <= reach + 1e-9) continue
        depth.set(k + step, reach)
        next.push(k + step)
      }
    edge = next
  }
  return depth
}

function splitAtNecks(cells: Set<number>, columns: number, through: Uint8Array): Set<number>[] {
  const depth = depthInside(closeHoles(cells, columns, through), columns)
  const steps = [-columns - 1, -columns, 1 - columns, -1, 1, columns - 1, columns, columns + 1]
  const parent = new Map<number, number>()
  const root = (k: number): number => {
    let at = k
    while (parent.get(at) !== at) at = parent.get(at) as number
    parent.set(k, at)
    return at
  }
  const peak = (k: number) => depth.get(k) as number
  for (const [k, here] of [...depth].sort((a, b) => b[1] - a[1] || a[0] - b[0])) {
    const around = steps.map((step) => k + step).filter((other) => parent.has(other))
    around.sort((a, b) => peak(b) - peak(a) || a - b)
    parent.set(k, around.length ? root(around[0]) : k)
    for (const other of around.slice(1)) {
      const [high, low] = [root(k), root(other)].sort((a, b) => peak(b) - peak(a) || a - b)
      if (high !== low && here >= settings.neck * peak(low)) parent.set(low, high)
    }
  }
  const parts = new Map<number, number[]>()
  for (const k of depth.keys()) {
    const list = parts.get(root(k))
    if (list) list.push(k)
    else parts.set(root(k), [k])
  }
  return [...parts].map(([top, list]) => {
    const width = Math.min(5, Math.round(settings.neck * peak(top)))
    const near = (k: number, reach: number, found: (other: number) => boolean) => {
      const far = Math.floor(reach)
      for (let z = -far; z <= far; z++)
        for (let x = -far; x <= far; x++)
          if (Math.hypot(x, z) <= reach && found(k + z * columns + x)) return true
      return false
    }
    const wide = new Set(
      list.filter((k) => near(k, width - 0.7, (other) => (depth.get(other) ?? 0) >= width)),
    )
    const rest = new Set(list.filter((k) => !wide.has(k)))
    const corner = 0.42 * (width - 1) + 0.7
    for (const first of rest) {
      const piece = [first]
      rest.delete(first)
      for (const k of piece) for (const step of steps) if (rest.delete(k + step)) piece.push(k + step)
      if (piece.every((k) => near(k, corner, (other) => wide.has(other)))) for (const k of piece) wide.add(k)
    }
    return new Set([...wide].filter((k) => cells.has(k)))
  })
}

function coverAbove(p: Patches, all: number[], plot: Plot) {
  const columns = new Map<number, number[]>()
  for (const i of all) {
    const y = p.at[3 * i + 1]
    for (const k of touched(p, i, plot)) {
      const heights = columns.get(k)
      if (!heights) columns.set(k, [y])
      else if (heights[heights.length - 1] !== y) heights.push(y)
    }
  }
  return (index: number, level: number) => columns.get(index)?.some((y) => y - level > 0.02 && y - level < 1)
}

function joinLevel(
  p: Patches,
  chosen: number[],
  covered: ReturnType<typeof coverAbove>,
  level: number,
  rays: Rays,
  plot: Plot,
) {
  const { columns } = plot
  const size = columns * plot.rows
  const through = new Uint8Array(size)
  crossingLevel(rays, level, (x, z) => {
    const k = plot.cell(x, z)
    if (k >= 0 && through[k] < 255) through[k]++
  })
  const sums = new Map<number, Flat>()
  for (const i of chosen)
    for (const k of touched(p, i, plot)) {
      const sum = sums.get(k) ?? [0, 0]
      sum[0] += p.at[3 * i + 1] * p.area[i]
      sum[1] += p.area[i]
      sums.set(k, sum)
    }
  const height = new Map([...sums].map(([k, [sum, area]]) => [k, sum / area]))
  const steps = [-columns - 1, -columns, 1 - columns, -1, 1, columns - 1, columns, columns + 1]
  const around = (k: number) => steps.map((d) => k + d)
  const parent = new Map<number, number>()
  for (const [k, y] of height) {
    let low = y,
      high = y
    for (const other of around(k)) {
      const there = height.get(other) ?? y
      low = Math.min(low, there)
      high = Math.max(high, there)
    }
    if (high - low <= settings.ledge) parent.set(k, k)
  }
  const root = (k: number): number => {
    let at = k
    while (parent.get(at) !== at) at = parent.get(at) as number
    parent.set(k, at)
    return at
  }
  for (const k of parent.keys())
    for (const other of around(k)) if (parent.has(other)) parent.set(root(other), root(k))
  const members = new Map<number, Flat[]>()
  for (const k of parent.keys()) {
    const list = members.get(root(k)) ?? []
    list.push([height.get(k) as number, 1])
    members.set(root(k), list)
  }
  const middles = new Map([...members].map(([k, list]) => [k, quantiles(list, [0.5])[0]]))
  const levels = new Map([...parent.keys()].map((k) => [k, middles.get(root(k)) as number]))
  const fills: Flat[] = []
  const longest = Math.round(settings.bridge / settings.cell),
    blanks = Math.round(settings.blankBridge / settings.cell)
  for (const k of parent.keys()) {
    const own = levels.get(k) as number
    for (const step of [1, columns, columns + 1, columns - 1]) {
      const between: number[] = []
      let blank = 0
      for (let at = k + step; at < size && between.length <= longest; at += step) {
        if (Math.abs((at % columns) - ((at - step) % columns)) > 1) break
        const y = levels.get(at) ?? height.get(at)
        if (y !== undefined && parent.has(at) && Math.abs(y - own) <= settings.sameLevel) {
          parent.set(root(at), root(k))
          for (const gap of between) fills.push([gap, k])
          break
        }
        if (y === undefined ? through[at] > 1 : y < own - settings.ledge) break
        if (y === undefined && !covered(at, level) && ++blank > blanks) break
        between.push(at)
      }
    }
  }
  const joined = new Map<number, Set<number>>()
  for (const [k, own] of [...[...parent.keys()].map((k): Flat => [k, k]), ...fills]) {
    const cells = joined.get(root(own)) ?? new Set<number>()
    cells.add(k)
    joined.set(root(own), cells)
  }
  const named = [label.table, label.seat].map((name) => {
    const areas = new Map<number, number>()
    for (const i of chosen) {
      if (p.label[i] !== name) continue
      const k = plot.cell(p.at[3 * i], p.at[3 * i + 2])
      areas.set(k, (areas.get(k) ?? 0) + p.area[i])
    }
    return areas
  })
  type Group = { ids: number[]; cells: Set<number>; filled: number[]; table: boolean }
  const groups: Group[] = []
  const owner = new Map<number, Group>()
  for (const cells of joined.values()) {
    const [table, seat] = named.map((areas) => [...cells].reduce((n, k) => n + (areas.get(k) ?? 0), 0))
    const isSeat = (k: number) => table > seat && (named[1].get(k) ?? 0) > (named[0].get(k) ?? 0)
    const sorts = [[...cells].filter((k) => !isSeat(k)), [...cells].filter(isSeat)]
    for (const [n, sort] of sorts.entries())
      for (const part of sort.length ? splitAtNecks(new Set(sort), columns, through) : []) {
        if (!part.size) continue
        const group: Group = { ids: [], cells: part, filled: [], table: !n && table > seat }
        groups.push(group)
        for (const k of part) if (!owner.has(k)) owner.set(k, group)
      }
  }
  const added: [number, Group][] = []
  for (const i of chosen) {
    const k = plot.cell(p.at[3 * i], p.at[3 * i + 2])
    let nearest = parent.has(k) ? k : -1
    const y = p.at[3 * i + 1]
    if (nearest < 0) {
      let least = settings.sameLevel
      const check = (cell: number) => {
        for (const step of steps) {
          const other = cell + step
          const gap = Math.abs((levels.get(other) ?? Infinity) - y)
          if (gap >= least) continue
          least = gap
          nearest = other
        }
      }
      check(k)
      if (nearest < 0) for (const step of steps) check(k + step)
    }
    if (nearest < 0) continue
    const group = owner.get(nearest)
    if (!group || (group.table && p.label[i] === label.seat)) continue
    group.ids.push(i)
    added.push([k, group])
  }
  const filled = new Set<number>()
  for (const [k] of fills) if (!parent.has(k)) filled.add(k)
  const own = new Set(added.map(([k]) => k))
  for (const k of filled) if (!own.has(k)) owner.get(k)?.filled.push(k)
  for (const [k, group] of added) if (!owner.has(k)) group.cells.add(k)
  return groups.filter((group) => group.ids.length)
}

function findTops(p: Patches, all: number[], rays: Rays, floor: number) {
  const tops: Top[] = []
  const part = new Int32Array(p.count).fill(-1)
  const level = all.filter((i) => p.normal[3 * i + 1] > 0.8)
  if (!level.length) return { tops, part, plot: null }
  const plot = new Plot(p, all)
  const heights = smoothHeights(p, level, plot)
  const covered = coverAbove(p, all, plot)
  const left = new Set(level)
  const areaOf = (ids: number[]) => ids.reduce((n, i) => n + p.area[i], 0)
  const near = (y: number) =>
    [...left].filter((i) => Math.abs((heights.get(i) as number) - y) <= 2 * settings.sameLevel)
  const middle = (ids: number[]) => patchQuantiles(p, ids, [0.5], (i) => heights.get(i) as number)[0]
  for (let round = 0; round < 40 && left.size; round++) {
    const bins = new Map<number, number>()
    for (const i of left) {
      const k = Math.floor((heights.get(i) as number) / 0.01)
      for (const at of [k - 1, k, k + 1]) bins.set(at, (bins.get(at) ?? 0) + p.area[i])
    }
    const [peak, most] = [...bins].reduce((a, b) => (b[1] > a[1] ? b : a))
    if (most < settings.topArea) break
    const y = (peak + 0.5) * 0.01
    const groups = joinLevel(p, near(y), covered, y, rays, plot)
    for (const first of groups.sort((a, b) => areaOf(b.ids) - areaOf(a.ids))) {
      let group = first
      const own = first.ids.filter((i) => left.has(i))
      if (areaOf(own) >= settings.topArea) {
        const mid = middle(own)
        if (Math.abs(mid - y) > 0.004) {
          const mine = new Set(own)
          const shared = (ids: number[]) => ids.reduce((n, i) => n + (mine.has(i) ? p.area[i] : 0), 0)
          group = joinLevel(p, near(mid), covered, mid, rays, plot).reduce((a, b) =>
            shared(b.ids) > shared(a.ids) ? b : a,
          )
        }
        const ids = group.ids.filter((i) => left.has(i))
        const share = (name: number) => areaOf(ids.filter((i) => p.label[i] === name))
        const area = areaOf(ids),
          table = share(label.table),
          seat = share(label.seat)
        const named = Math.max(table, seat) >= Math.max(0.03, settings.named * area)
        for (const i of ids) {
          part[i] = tops.length
          left.delete(i)
        }
        tops.push({
          kind: named ? (table >= seat ? 1 : 2) : 0,
          level: middle(ids),
          area,
          ids,
          cells: group.cells,
          filled: group.filled.map((k) => plot.centre(k)),
        })
      }
      for (const i of own) left.delete(i)
    }
  }
  for (const top of tops) {
    if (!top.kind) continue
    const own = top.kind === 1 ? label.table : label.seat
    const share = areaOf(top.ids.filter((i) => p.label[i] === own)) / top.area
    if (share > 0.5) continue
    const above = new Set(
      tops.filter((other) => other.level > top.level + 0.1).flatMap((other) => [...other.cells]),
    )
    const covered = [...top.cells].filter((k) => above.has(k)).length / top.cells.size
    if (covered > 0.5 || top.level > floor + settings.highestTable) top.kind = 0
  }
  return { tops, part, plot }
}

function mainTop(p: Patches, ids: number[], kind: number): Top | null {
  const areas = new Map<number, number>()
  for (const i of ids) {
    const n = p.part?.[i] ?? -1
    if (n >= 0 && p.tops?.[n].kind === kind) areas.set(n, (areas.get(n) ?? 0) + p.area[i])
  }
  if (!areas.size) return null
  const [best] = [...areas].reduce((a, b) => (b[1] > a[1] ? b : a))
  return p.tops?.[best] ?? null
}

function withFilled(p: Patches, ids: number[], tops: Top[]): [Patches, number[]] {
  const spots = tops.flatMap((top) => top.filled.map(([x, z]) => [x, top.level, z]))
  if (!spots.length) return [p, ids]
  const real = ids.length,
    count = real + 2 * spots.length
  const at = new Float32Array(3 * count),
    normal = new Float32Array(3 * count),
    area = new Float32Array(count)
  const corners = p.corners ? new Float32Array(9 * count) : null
  for (const [n, i] of ids.entries()) {
    at.set(p.at.subarray(3 * i, 3 * i + 3), 3 * n)
    normal.set(p.normal.subarray(3 * i, 3 * i + 3), 3 * n)
    area[n] = p.area[i]
    if (corners && p.corners) corners.set(p.corners.subarray(9 * i, 9 * i + 9), 9 * n)
  }
  const half = settings.cell / 2
  for (const [n, [x, y, z]] of spots.entries())
    for (const side of [0, 1]) {
      const k = real + 2 * n + side
      at.set([x, y, z], 3 * k)
      normal.set([0, 1, 0], 3 * k)
      area[k] = settings.cell ** 2 / 2
      const far = side ? half : -half
      corners?.set([x - half, y, z - half, x + half, y, z + half, x + far, y, z - far], 9 * k)
    }
  return [{ ...p, count, at, normal, area, corners }, Array.from({ length: count }, (_, n) => n)]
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
    const level = mainTop(p, table.ids, 1)?.level ?? levelOf(p, table.ids)
    if (level === null) continue
    const near = rest.filter((c) => c === table || (c.kind === 0 && overlap(c.box, table.box) >= 0.5))
    const all = near.flatMap((c) => c.ids)
    const own = new Set(mainTop(p, table.ids, 1)?.ids)
    const lower = all.filter((i) => own.has(i) || p.at[3 * i + 1] <= level + 0.04),
      upper = all.filter((i) => !own.has(i) && p.at[3 * i + 1] > level + 0.04)
    rest = rest.filter((c) => !near.includes(c))
    rest.push(clumpOf(p, 1, lower, yaw), ...clumpsOf(p, upper, yaw, null, true))
  }
  return rest.sort((a, b) => b.area - a.area)
}

function clumpOf(p: Patches, kind: number, ids: number[], yaw: number): Clump {
  const along = (x: number, z: number) =>
    patchQuantiles(p, ids, [0.01, 0.99], (i) => p.at[3 * i] * x + p.at[3 * i + 2] * z)
  const [left, right] = along(Math.cos(yaw), Math.sin(yaw)),
    [near, far] = along(-Math.sin(yaw), Math.cos(yaw))
  const [bottom, top] = patchQuantiles(p, ids, [0.01, 0.99])
  return {
    kind,
    ids,
    area: ids.reduce((n, i) => n + p.area[i], 0),
    box: [left - 0.02, near - 0.02, right + 0.02, far + 0.02],
    bottom,
    top,
  }
}

function byTop(p: Patches, ids: number[], plot: Plot | null): number[][] {
  const numbers = new Set<number>()
  for (const i of ids) numbers.add(p.part?.[i] ?? -1)
  const tops = [...numbers].flatMap((n) => {
    const top = p.tops?.[n]
    return top && top.kind === 1 && top.area >= settings.ownTop ? [top] : []
  })
  if (!plot || tops.length < 2) return [ids]
  const lists = tops.map((): number[] => [])
  const spots = tops.map((top) => [...top.cells].map((k) => plot.centre(k)))
  for (const i of ids) {
    const own = tops.indexOf(p.tops?.[p.part?.[i] ?? -1] as Top)
    if (own >= 0) {
      lists[own].push(i)
      continue
    }
    const x = p.at[3 * i],
      y = p.at[3 * i + 1],
      z = p.at[3 * i + 2]
    let best = 0,
      least = Infinity
    for (const [n, top] of tops.entries()) {
      const inside = top.cells.has(plot.cell(x, z))
      const above = y > top.level + 0.04
      let away = inside ? 0 : Infinity
      if (!inside)
        for (const spot of spots[n]) {
          const dx = spot[0] - x,
            dz = spot[1] - z
          if (Math.abs(dx) < away && Math.abs(dz) < away) away = Math.min(away, Math.hypot(dx, dz))
        }
      const cost = away + (above ? 1 + y - top.level : 0.01 * (top.level - y))
      if (cost < least) {
        best = n
        least = cost
      }
    }
    lists[best].push(i)
  }
  return lists
}

function clumpsOf(p: Patches, ids: number[], yaw: number, plot: Plot | null, unlabelled = false): Clump[] {
  const { voxel } = settings
  type Cell = { top: number; ids: number[]; areas: number[]; kind: number; parent: number }
  type Place = { loose: number; cells: number[]; areas: number[] }
  const kinds = [0, 0, 0, 0, 1, 2, 0, 3]
  const cells: Cell[] = []
  const topCells = new Map<number, number>()
  const places = new Map<number | string, Place>()
  const coordinate = (i: number, k: number) => Math.floor(p.at[3 * i + k] / voxel)
  for (const i of ids) {
    const key = voxelKey(coordinate(i, 0), coordinate(i, 1), coordinate(i, 2))
    const top = unlabelled ? -1 : (p.part?.[i] ?? -1)
    const named = top < 0 ? (kinds[p.label[i]] ?? 0) : (p.tops?.[top].kind ?? 0)
    const kind = unlabelled ? 0 : named
    let place = places.get(key)
    if (!place) {
      place = { loose: -1, areas: [0, 0, 0, 0], cells: [] }
      places.set(key, place)
    }
    let at = top < 0 ? place.loose : (topCells.get(top) ?? -1)
    if (at < 0) {
      at = cells.length
      if (top < 0) place.loose = at
      else topCells.set(top, at)
      cells.push({ top, ids: [], areas: [0, 0, 0, 0], kind, parent: at })
    }
    if (!place.cells.includes(at)) place.cells.push(at)
    cells[at].ids.push(i)
    cells[at].areas[kind] += p.area[i]
    place.areas[kind] += p.area[i]
  }
  const around = (i: number) => {
    const kx = coordinate(i, 0),
      ky = coordinate(i, 1),
      kz = coordinate(i, 2)
    const list: Place[] = []
    for (let x = -1; x <= 1; x++)
      for (let y = -1; y <= 1; y++)
        for (let z = -1; z <= 1; z++) {
          const place = places.get(voxelKey(kx + x, ky + y, kz + z))
          if (place) list.push(place)
        }
    return list
  }
  const most = (areas: number[]) => areas.indexOf(Math.max(...areas))
  const neighbours = cells.map((cell) => (cell.top < 0 ? around(cell.ids[0]) : []))
  for (const [n, cell] of cells.entries()) {
    if (cell.top >= 0) continue
    const areas = [0, 0, 0, 0]
    for (const place of neighbours[n]) for (let k = 0; k < 4; k++) areas[k] += place.areas[k]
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
    for (const place of neighbours[n])
      for (const other of place.cells)
        if (cells[other].kind === cell.kind) cells[root(other)].parent = root(n)
  const topList = [...topCells.values()]
  for (const n of topList)
    for (const i of cells[n].ids) {
      for (const place of around(i))
        for (const other of place.cells) {
          if (cells[other].kind !== cells[n].kind || root(other) === root(n)) continue
          if (cells[other].top >= 0 && cells[n].kind === 1) continue
          cells[root(other)].parent = root(n)
        }
    }
  const groups = new Map<number, number[]>()
  for (const [n, cell] of cells.entries()) {
    const list = groups.get(root(n)) ?? []
    for (const i of cell.ids) list.push(i)
    groups.set(root(n), list)
  }
  const found = [...groups]
    .flatMap(([n, own]) =>
      (cells[n].kind === 1 ? byTop(p, own, plot) : [own]).map((list) => clumpOf(p, cells[n].kind, list, yaw)),
    )
    .sort((a, b) => b.area - a.area)
  if (unlabelled) return found
  const rest = found.splice(settings.mostClumps)
  const joined = joinBacks(
    p,
    joinClumps(p, clearTables(p, found, yaw).slice(0, settings.mostClumps), yaw),
    yaw,
  )
  return [...joined, ...rest]
}

function joinBacks(p: Patches, clumps: Clump[], yaw: number) {
  for (const [n, seat] of clumps.entries()) {
    if (seat.kind !== 2) continue
    const level = mainTop(p, seat.ids, 2)?.level
    if (level === undefined) continue
    const [x0, z0, x1, z1] = seat.box
    const back = clumps.findIndex((c) => {
      if (c.kind !== 0 || c.bottom < level - 0.15 || c.bottom > level + 0.2) return false
      if (c.top < level + 0.2 || c.top > level + 0.8) return false
      const [a0, b0, a1, b1] = c.box
      const wide = a1 - a0,
        deep = b1 - b0
      const slack = 0.08
      if (a0 < x0 - slack || a1 > x1 + slack || b0 < z0 - slack || b1 > z1 + slack) return false
      const thin = Math.min(wide, deep) < 0.2
      const along = wide > deep ? wide > 0.7 * (x1 - x0) : deep > 0.7 * (z1 - z0)
      const rim =
        wide > deep
          ? Math.min(Math.abs(b0 - z0), Math.abs(b1 - z1)) < slack
          : Math.min(Math.abs(a0 - x0), Math.abs(a1 - x1)) < slack
      return thin && along && rim
    })
    if (back < 0) continue
    clumps[n] = clumpOf(p, 2, seat.ids.concat(clumps[back].ids), yaw)
    clumps.splice(back, 1)
    return joinBacks(p, clumps, yaw)
  }
  return clumps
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
        const lid =
          inside >= 0.7 && overlap(a.box, b.box) >= 0.7 && b.bottom > a.top - 0.1 && b.top < a.top + 0.08
        const joins =
          lid ||
          (a.kind === b.kind && a.kind !== 0
            ? Math.max(inside, overlap(a.box, b.box)) >= 0.5
            : inside >= 0.7 && within && (a.kind === 0 || b.kind === 0 || b.area < 0.25 * a.area))
        if (!joins) continue
        if (a.kind === 1 && b.kind === 1) {
          const one = mainTop(p, a.ids, 1),
            two = mainTop(p, b.ids, 1)
          const large = one && two && Math.min(one.area, two.area) >= settings.ownTop
          if (large && Math.abs(one.level - two.level) > settings.sameLevel) continue
        }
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
  const table = kind === 1 ? (mainTop(p, ids, 1)?.level ?? levelOf(p, ids)) : null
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
    const [highest] = patchQuantiles(p, ids, [Math.max(0.99, 1 - 0.01 / total)])
    return { top: highest, topSeen: false }
  }
  for (const k of highest) if (peak - k <= 3 && area(k) > area(peak)) peak = k
  const near = up.filter((i) => Math.abs(p.at[3 * i + 1] - (peak + 0.5) * 0.02) < 0.04)
  const level = patchQuantiles(p, near, [0.5])[0]
  return { top: level, topSeen: true }
}

function footprintOf(p: Patches, { ids, kind }: Clump, top: number): [Patches, number[]] {
  const main = kind === 1 ? mainTop(p, ids, 1) : null
  if (main) {
    const edges = ids.filter((i) => {
      const y = p.at[3 * i + 1] - main.level
      return y > -0.08 && y < 0 && Math.abs(p.normal[3 * i + 1]) < 0.35
    })
    return withFilled(p, main.ids.concat(edges), [main])
  }
  if (kind === 1) return [p, ids.filter((i) => p.at[3 * i + 1] > top - 0.08)]
  const own = new Set(ids.map((i) => p.part?.[i] ?? -1))
  return withFilled(p, ids, p.tops?.filter((_, n) => own.has(n)) ?? [])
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
    const near = rest.filter((i) => Math.abs(p.at[3 * i + 1] - (peak + 0.5) * 0.04) < 0.07)
    const y = patchQuantiles(p, near, [0.5])[0]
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
      side.sigma = Math.hypot(side.sigma, gap / 2)
      side.at = at
      rect.walled.push([rect.across.low, rect.along.high, rect.across.high, rect.along.low].indexOf(side))
    }
}

function findThings(p: Patches, ids: number[], walls: Wall[], ground: Ground, yaw: number, rays: Rays) {
  const { tops, part, plot } = findTops(p, ids, rays, ground.base)
  p.tops = tops
  p.part = part
  const clumps = clumpsOf(p, ids, yaw, plot)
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
    const rect = fitRect(...footprintOf(p, clump, top.top), yaws)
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
  markNeighbours(furniture)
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

function gridOver(p: Patches, onFloor: number[], points: Flat[]): Grid {
  const { cell } = settings
  let x0 = Infinity,
    z0 = Infinity,
    x1 = -Infinity,
    z1 = -Infinity
  const include = (x: number, z: number) => {
    x0 = Math.min(x0, x)
    x1 = Math.max(x1, x)
    z0 = Math.min(z0, z)
    z1 = Math.max(z1, z)
  }
  for (const i of onFloor) include(p.at[3 * i], p.at[3 * i + 2])
  for (const [x, z] of points) include(x, z)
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

function sidesSeen(p: Patches, thing: Thing, rays: Rays, g: Grid): Rect['sides'] {
  const { u, v, along, across: depth } = thing.rect
  const { cell } = settings
  const flatTop = thing.kind === 'table' && thing.topSeen
  return (
    [
      [v, depth.low.at, -1, u, along, depth],
      [u, along.high.at, 1, v, depth, along],
      [v, depth.high.at, 1, u, along, depth],
      [u, along.low.at, -1, v, depth, along],
    ] as const
  ).map(([out, edge, sign, side, span, thick], index): Side => {
    if (thing.rect.walled.includes(index)) return 'inferred'
    const slots = Math.max(1, Math.round((span.high.at - span.low.at) / cell))
    const good = new Set<number>()
    const slotOf = (x: number, z: number) => {
      const slot = Math.floor((x * side[0] + z * side[1] - span.low.at) / cell)
      return slot >= 0 && slot < slots ? slot : -1
    }
    const past = (x: number, z: number) => (x * out[0] + z * out[1] - edge) * sign
    let rim: [number, number][] = []
    for (const i of thing.ids) {
      const x = p.at[3 * i],
        y = p.at[3 * i + 1],
        z = p.at[3 * i + 2]
      const d = past(x, z)
      if (d > -0.15 && p.normal[3 * i + 1] > 0.8) rim.push([y, p.area[i]])
      const faces = (p.normal[3 * i] * out[0] + p.normal[3 * i + 2] * out[1]) * sign
      if (faces < 0.7 || Math.abs(d) > 0.05 || (flatTop && y > thing.top + 0.02)) continue
      const slot = slotOf(x, z)
      if (slot >= 0) good.add(slot)
    }
    if (thick.high.at - thick.low.at >= settings.thin) {
      const free = new Uint16Array(slots)
      const pass = (x: number, z: number) => {
        const d = past(x, z)
        const slot = d > 0.02 && d < 0.12 ? slotOf(x, z) : -1
        if (slot >= 0) free[slot]++
      }
      if (rim.reduce((sum, [, area]) => sum + area, 0) < 0.02) rim = []
      const level = flatTop ? thing.top : rim.length && thing.topSeen ? quantiles(rim, [0.5])[0] : null
      if (level !== null) crossingLevel(rays, level, pass)
      else
        for (let i = 0; i < 3 * rays.count; i += 3) {
          const from = past(rays.eye[i], rays.eye[i + 2]) - 0.07,
            to = past(rays.end[i], rays.end[i + 2]) - 0.07
          if (from * to >= 0) continue
          const s = from / (from - to)
          const y = rays.eye[i + 1] + s * (rays.end[i + 1] - rays.eye[i + 1])
          if (y > (thing.bottom + thing.top) / 2 && y < thing.top)
            pass(
              rays.eye[i] + s * (rays.end[i] - rays.eye[i]),
              rays.eye[i + 2] + s * (rays.end[i + 2] - rays.eye[i + 2]),
            )
        }
      for (const [slot, count] of free.entries()) if (count > 1) good.add(slot)
      if (!rays.count)
        for (let slot = 0; slot < slots; slot++) {
          const s = span.low.at + (slot + 0.5) * cell,
            d = edge + sign * 0.075
          const k = cellAt(g, out[0] * d + side[0] * s, out[1] * d + side[1] * s)
          if (k >= 0 && g.state[k] === cellState.floor) good.add(slot)
        }
    }
    return good.size >= settings.shownSide * slots ? 'observed' : 'inferred'
  }) as Rect['sides']
}

function markNeighbours(things: Thing[]) {
  const tables = things.filter((thing) => thing.kind === 'table')
  for (const thing of tables)
    for (const other of tables) {
      if (thing === other || Math.abs(thing.top - other.top) > settings.closeTops) continue
      const { u, v, along, across: depth } = thing.rect
      const inside = ([x, z]: Flat) => {
        const { rect } = other
        const a = x * rect.u[0] + z * rect.u[1],
          b = x * rect.v[0] + z * rect.v[1]
        return (
          a > rect.along.low.at - 0.05 &&
          a < rect.along.high.at + 0.05 &&
          b > rect.across.low.at - 0.05 &&
          b < rect.across.high.at + 0.05
        )
      }
      const sides = [
        { out: v, edge: depth.low, sign: -1, side: u, span: along },
        { out: u, edge: along.high, sign: 1, side: v, span: depth },
        { out: v, edge: depth.high, sign: 1, side: u, span: along },
        { out: u, edge: along.low, sign: -1, side: v, span: depth },
      ]
      for (const [index, { out, edge, sign, side, span }] of sides.entries()) {
        const near = [0.2, 0.5, 0.8].filter((part) => {
          const s = span.low.at + part * (span.high.at - span.low.at),
            d = edge.at + sign * 0.08
          return inside([out[0] * d + side[0] * s, out[1] * d + side[1] * s])
        })
        if (near.length < 2) continue
        edge.sigma = Math.max(edge.sigma, 0.08)
        thing.touching = [...(thing.touching ?? []), index]
      }
    }
}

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
  const field = new Uint8Array(columns * rows)
  const threshold = 8
  const horizontal = [new Uint8Array(columns), new Uint8Array(columns), new Uint8Array(columns)]
  for (let j = 0; j < rows; j++) {
    const row = horizontal[j % 3]
    const at = j * columns
    let left = Number(grid.state[at] === state),
      middle = Number(grid.state[at + 1] === state)
    for (let i = 1; i < columns - 1; i++) {
      const right = Number(grid.state[at + i + 1] === state)
      row[i] = left + 2 * middle + right
      left = middle
      middle = right
    }
    if (j < 2) continue
    const prior = horizontal[(j - 1) % 3],
      above = horizontal[(j - 2) % 3]
    for (let i = 1; i < columns - 1; i++)
      field[at - columns + i] = above[i] + 2 * prior[i] + row[i]
  }
  const next = new Map<number, number[]>()
  const place = new Map<number, Flat>()
  const node = (a: number, b: number) => {
    const key = Math.min(a, b) * 2 + (Math.abs(a - b) === 1 ? 0 : 1)
    if (!place.has(key))
      place.set(key, mix(centreOf(grid, a), centreOf(grid, b), (threshold - field[a]) / (field[b] - field[a])))
    return key
  }
  for (let j = 0; j < rows - 1; j++)
    for (let i = 0; i < columns - 1; i++) {
      const at = j * columns + i
      const inside = field[at] >= threshold
      if (
        (field[at + 1] >= threshold) === inside &&
        (field[at + columns] >= threshold) === inside &&
        (field[at + columns + 1] >= threshold) === inside
      )
        continue
      const ring = [at, at + 1, at + columns + 1, at + columns]
      const on = ring.map((k) => field[k] >= threshold)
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
    const row = p.row[i]
    for (const mask of p.views[i] ?? []) {
      for (let bits = mask.bits[row]; bits; bits &= bits - 1) {
        const n = mask.first + 31 - Math.clz32(bits & -bits)
        frames[n * p.step]++
      }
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
    'Kumo worked this out from what was seen on both sides or up to a corner. No camera saw it, or an edge that may go further. A wall without a label that could be the front of a cupboard is also inferred.',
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
  spare: Flat = [0, 0],
): PlanMeasurement {
  const metres = Math.abs(b.at - a.at)
  const plusMinus = settings.coverageFactor * Math.hypot(settings.scaleSigma * metres, a.sigma, b.sigma)
  return {
    id: `${id}.${what}`,
    of: id,
    what,
    metres: round(metres),
    low: round(Math.max(0, (seen ?? metres) - plusMinus - spare[0])),
    high: atLeast ? null : round(metres + plusMinus + spare[1]),
    atLeast,
    ...(seen === null ? {} : { atMost: true }),
    how,
    from: from.map((v) => round(v)) as XYZ,
    to: to.map((v) => round(v)) as XYZ,
    source,
  }
}

function floorUnderWalk(p: Patches, up: number[], level: number, eyes: XYZ[]) {
  if (p.from !== 'depth' || eyes.length < 12) return false
  const square = (x: number, z: number) =>
    voxelKey(Math.floor(x / settings.block), 0, Math.floor(z / settings.block))
  const patches = new Map<number | string, number>()
  for (const i of up) {
    if (Math.abs(p.at[3 * i + 1] - level) > settings.aboveFloor) continue
    const key = square(p.at[3 * i], p.at[3 * i + 2])
    patches.set(key, (patches.get(key) ?? 0) + p.area[i])
  }
  const walked = new Set<number | string>()
  let over = 0
  for (const [x, y, z] of eyes) {
    const key = square(x, z)
    if (y - level < 1 || y - level > 2.1 || (patches.get(key) ?? 0) < 0.03) continue
    walked.add(key)
    over++
  }
  return over > eyes.length / 2 && walked.size >= 12
}

function floorLevel(p: Patches, seen: number[], eyes: XYZ[]) {
  const up = seen.filter((i) => p.normal[3 * i + 1] > 0.8)
  const total = (ids: number[]) => ids.reduce((n, i) => n + p.area[i], 0)
  const settle = (ids: number[], around: number) => {
    const near = ids.filter((i) => Math.abs(p.at[3 * i + 1] - around) < 0.08)
    return patchQuantiles(p, near, [0.5])[0]
  }
  const classed = up.filter((i) => p.label[i] === label.floor)
  if (total(classed) > 0.3) return settle(classed, patchQuantiles(p, classed, [0.5])[0])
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
  return below > 0.03 * total(seen) && !floorUnderWalk(p, up, level, eyes) ? null : level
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

function openingsOf(p: Patches, wall: Wall, seen: number[]) {
  const along = (i: number) => p.at[3 * i] * wall.along[0] + p.at[3 * i + 2] * wall.along[1]
  return (['window', 'door'] as const).flatMap((kind) => {
    const ids = wall.ids.concat(wall.leaves).filter((i) => p.label[i] === label[kind])
    if (ids.reduce((n, i) => n + p.area[i], 0) < 0.1) return []
    const beside = seen.filter(
      (i) =>
        p.label[i] === label.wall &&
        Math.abs(across(wall, p.at[3 * i], p.at[3 * i + 2])) < settings.sameWall &&
        p.normal[3 * i] * wall.normal[0] + p.normal[3 * i + 2] * wall.normal[1] > 0.7,
    )
    return runsOf(profileOf(p, ids, wall.along), 0.2, 0.15)
      .filter(([a, b]) => b - a >= 0.25)
      .map(([from, to]) => {
        const own = ids.filter((i) => along(i) > from - 0.05 && along(i) < to + 0.05)
        const span = extentOf(p, own, wall.along)
        const [bottom, top] = patchQuantiles(p, own, [0.15, 0.85])
        const shown = (at: number, sign: 1 | -1) => {
          const end = sign > 0 ? wall.high : wall.low
          if (end.is === 'corner' && Math.abs(end.at - at) < 0.08) return true
          const area = beside.reduce((n, i) => {
            const past = (along(i) - at) * sign,
              y = p.at[3 * i + 1]
            return past > 0 && past < 0.12 && y > bottom && y < top ? n + p.area[i] : n
          }, 0)
          return area > 0.3 * 0.12 * (top - bottom)
        }
        return { kind, ids: own, span, cut: !shown(span.low.at, -1) || !shown(span.high.at, 1) }
      })
  })
}

function gapsOf(wall: Wall, rays: Rays, buffer: Float64Array, bottom: number) {
  const openings = wall.parts.filter((part) => part.status === 'opening')
  if (!openings.length) return []
  const crossings = passes(rays, wall, buffer)
  return openings.map(({ from, to }) => {
    const inside: Flat[] = []
    for (let i = 0; i < crossings.length; i += 2) {
      const t = crossings[i],
        y = crossings[i + 1]
      if (t > from && t < to && y > bottom + 0.1 && y < bottom + 2.1) inside.push([t, 1])
    }
    const [first, last] = quantiles(inside, [0.01, 0.99])
    const hidden = first - from > 0.12 || to - last > 0.12
    const { sigma } = wall.low
    return { from, to, sigma, clear: hidden ? last - first : undefined }
  })
}

async function readRoom(scan: Scan, use: PlanUse) {
  const issues: { code: string; message: string }[] = []
  if (!scan.meshes.length && !scan.frames.length)
    throw new Refusal(
      'missing_metric_reference',
      'This scan has no depth and no surfaces, so nothing in it can be drawn to scale. Scan the room again with Kumo on iPhone.',
      'unavailable',
    )
  const cut = scan.meshes.length ? await meshPatches(scan) : null
  const mesh = cut !== null && cut.count > 0
  const p: Patches = mesh || !scan.frames.length ? (cut as Patches) : await depthPatches(scan, use)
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
  const everything: number[] = []
  const collect = () => {
    for (let i = 0; i < p.count; i++) if (p.hits[i]) everything.push(i)
  }
  if (scan.frames.length) {
    rays = await look(scan, p, 1)
    collect()
    if (!everything.length) {
      rays = await look(scan, p, 0)
      collect()
      if (everything.length)
        issues.push({
          code: 'low_confidence',
          message: 'Every depth reading that supports this plan has low confidence. Check sizes with a tape.',
        })
    }
  } else {
    for (let i = 0; i < p.count; i++) everything.push(i)
    issues.push({
      code: 'no_camera_frames',
      message:
        'This scan kept surfaces but no camera frames, so Kumo cannot check which surfaces a camera saw. Unseen areas may be missing from the plan.',
    })
  }
  if (!everything.length)
    throw new Refusal(
      'missing_depth',
      `No depth reading in this scan supports a surface, so there is no plan to draw. ${cut?.damaged ? `${damagedNote(cut.damaged)} ` : ''}Look at its pictures with ./kumo sheet, or scan the room again.`,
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
  const settled = settleWalls(p, everything, rays, floorLevel(p, everything, eyes) ?? lowestOf(everything), eyes)
  const { walls, taken, inside: seen, outside } = settled
  const floor = floorLevel(p, seen, eyes)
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
      ? patchQuantiles(p, overhead, [0.5])[0]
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
      !taken[i] &&
      p.at[3 * i + 1] >
        (Math.abs(p.normal[3 * i + 1]) < 0.35 ? ground.step(p.at[3 * i], p.at[3 * i + 2]) : groundAt(i)) +
          settings.aboveFloor &&
      p.at[3 * i + 1] < cap &&
      ![label.floor, label.ceiling].includes(p.label[i]) &&
      !beside(i),
  )
  const { furniture, items, small, fragments } = findThings(p, loose, walls, ground, yaw, rays)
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
  const buffer = new Float64Array(2 * rays.count)
  const steps = cameraPath(scan)
  const path = steps.map(({ at: [x, , z] }): Flat => [x, z])
  for (const wall of walls) {
    wall.id = name('wall')
    const gaps = gapsOf(wall, rays, buffer, base)
    wall.openings = [
      ...openingsOf(p, wall, seen),
      ...gaps.map(({ from, to, sigma, clear }) => ({
        kind: 'opening' as const,
        crossedAtFrame: firstCrossing(wall, from, to, path, steps, (_, n) => {
          const y = steps[n].at[1]
          return y >= wall.bottom - 0.25 && y <= wall.top + 0.25
        }),
        ids: wall.ids,
        clear,
        span: { low: { at: from, sigma }, high: { at: to, sigma } },
      })),
    ].map((opening) => ({ id: name(opening.kind), ...opening }))
  }
  for (const thing of [...furniture, ...items]) thing.id = name(thing.kind)
  const further = new Map<Hull, number>()
  for (const [hull, ids] of outside)
    for (const i of ids)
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
  return {
    p,
    rays,
    floor,
    floors,
    ground,
    base,
    ceiling,
    walls,
    yaw,
    onFloor,
    furniture,
    items,
    outside,
    issues,
  }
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

const rooms = new WeakMap<Scan, ReturnType<typeof readRoom>>()

function roomOf(scan: Scan, use: PlanUse = 'shared') {
  let room = rooms.get(scan)
  if (!room) {
    room = readRoom(scan, use)
    rooms.set(scan, room)
    room.catch(() => rooms.delete(scan))
  }
  return room
}

export async function roomThings(scan: Scan): Promise<RoomThing[]> {
  const { p, floors, furniture, items } = await roomOf(scan)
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

export async function observePlan(opened: OpenedScan, scan: Scan, use: PlanUse = 'shared') {
  const room = await roomOf(scan, use)
  const { p, rays, floor, floors, ground, base, ceiling, walls, yaw, onFloor, outside } = room
  const own = (things: Thing[]) => things.map((thing) => ({ ...thing, rect: structuredClone(thing.rect) }))
  const furniture = own(room.furniture),
    items = own(room.items),
    issues = structuredClone(room.issues)
  const grid = gridOver(p, onFloor, [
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
    thing.rect.sides = sidesSeen(p, thing, rays, grid)
    reachWall(thing, n, walls, grid)
  }
  for (const ids of outside.values())
    for (const i of ids) {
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
    crossedAtFrame?: number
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
        `Straight line fitted to ${method}, between ${stop(wall.low)} and ${stop(wall.high)}.${maybeFront(wall) ? ' It carries no wall label and could be the front of a cupboard.' : ''}`,
        [lift(from), lift(to)],
        source,
      ),
    )
    for (const { id: name, kind, ids, span, crossedAtFrame, cut, clear } of wall.openings) {
      const gap = kind === 'opening'
      const [bottom, top] = gap
        ? [base, null]
        : patchQuantiles(p, ids, [0.01, 0.99])
      const ends: [Flat, Flat] = [pointOn(wall, span.low.at), pointOn(wall, span.high.at)]
      openings.push({
        id: name,
        kind,
        wall: id,
        from: flat(ends[0]),
        to: flat(ends[1]),
        bottom: floor === null || gap ? null : round(bottom - floor),
        top: floor === null || top === null ? null : round(top - floor),
        ...(gap ? { walked: crossedAtFrame !== undefined, crossedAtFrame } : {}),
      })
      measurements.push(
        measured(
          name,
          'width',
          [span.low, span.high],
          cut === true,
          gap
            ? crossedAtFrame !== undefined
              ? `Gap in ${id} crossed at frame ${crossedAtFrame}. The gap size does not guarantee clearance.`
              : `Gap in ${id} that the camera saw through. It may be a doorway, glass or a mirror.`
            : `Extent of the part of ${id} the phone labelled as a ${kind}.${cut ? ' The wall beside it was not seen, so it may be wider.' : ''}`,
          [lift(ends[0], bottom), lift(ends[1], bottom)],
          sourceOf(p, scan, ids),
          clear ?? null,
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
        status: part.status === 'observed' && maybeFront(wall) ? ('inferred' as const) : part.status,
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
  const floorNear = (corners: Flat[], level: number): [number, number, number] | null => {
    const hull = [0, 1].map((k) => [
      Math.min(...corners.map((c) => c[k])) - 0.4,
      Math.max(...corners.map((c) => c[k])) + 0.4,
    ])
    const heights: Flat[] = []
    let area = 0
    for (const i of onFloor) {
      const x = p.at[3 * i],
        z = p.at[3 * i + 2],
        y = p.at[3 * i + 1]
      if (x < hull[0][0] || x > hull[0][1] || z < hull[1][0] || z > hull[1][1]) continue
      if (Math.abs(y - level) > settings.floorStep) continue
      heights.push([y, p.area[i]])
      area += p.area[i]
    }
    if (area < 0.1) return null
    const [low, middle, high] = quantiles(heights, [0.08, 0.5, 0.92])
    return high - low > 0.04 || Math.abs(middle - level) > 0.03 ? [low, middle, high] : null
  }
  const describeThing = (thing: Thing, measure: boolean) => {
    const level = floors[thing.level]?.y ?? floor
    const bumpy = level === null ? null : floorNear(rectCorners(thing.rect), level)
    const own = bumpy ? bumpy[1] : level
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
          thing.touching?.some((n) => n === a || n === b)
            ? 'Another table of nearly the same height touches it, so where one ends is uncertain.'
            : '',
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
      const partSeen =
        thing.kind === 'seat' && rect.sides.some((side, n) => side === 'inferred' && !rect.walled.includes(n))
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
            !thing.topSeen || partSeen,
            (thing.topSeen
              ? 'From the floor to its highest level surface.'
              : 'From the floor to the highest part seen. Its top was not seen from above.') +
              (partSeen ? ' Part of it was not seen and may be higher.' : '') +
              (bumpy
                ? ` The floor beside it varies by ${(bumpy[2] - bumpy[0]).toFixed(2)} m, which the range includes.`
                : ''),
            [lift(middle, own), lift(middle, thing.top)],
            source,
            null,
            bumpy ? [bumpy[2] - own, own - bumpy[0]] : [0, 0],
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
    const centre: Flat = [0, 0]
    for (const [axis, { low, high }] of spans)
      for (const k of [0, 1]) centre[k] += (axis[k] * (low.at + high.at)) / 2
    const lineOf = (wall: Wall, axis: Flat) =>
      centre[0] * axis[0] +
      centre[1] * axis[1] -
      across(wall, ...centre) * (wall.normal[0] * axis[0] + wall.normal[1] * axis[1])
    const stop = (axis: Flat, at: number, direction: number) =>
      walls.findIndex(
        (wall) =>
          (wall.normal[0] * axis[0] + wall.normal[1] * axis[1]) * direction < -0.95 &&
          Math.abs(lineOf(wall, axis) - at) < 0.2,
      )
    const long = spans[0][1].high.at - spans[0][1].low.at >= spans[1][1].high.at - spans[1][1].low.at ? 0 : 1
    for (const [n, [axis, span]] of spans.entries()) {
      const other = spans[1 - n]
      const middle = (other[1].low.at + other[1].high.at) / 2
      const at = (t: number): XYZ =>
        lift([axis[0] * t + other[0][0] * middle, axis[1] * t + other[0][1] * middle], floor)
      const stops = [stop(axis, span.low.at, -1), stop(axis, span.high.at, 1)]
      for (const [side, edge] of [span.low, span.high].entries()) {
        if (stops[side] < 0) continue
        const line = lineOf(walls[stops[side]], axis)
        const short = side ? line - edge.at : edge.at - line
        if (short < 0) edge.at = line
        else if (short > 0.06) stops[side] = -1
      }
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
  if (walls.some((w) => !w.labelled))
    issues.push({
      code: 'walls_by_shape',
      message:
        'Some walls carry no wall label and were recognised by shape. A tall cabinet can look the same.',
    })
  let top = base
  for (const ids of [onFloor, ...[...walls, ...furniture, ...items].map((item) => item.ids)])
    for (const i of ids) top = Math.max(top, p.at[3 * i + 1])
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
      top: round(top),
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

export type PreparedPlan = { plan: ObservedPlan; things: RoomThing[] }

export async function preparePlan(
  opened: OpenedScan,
  scan: Scan,
  use: PlanUse = 'once',
): Promise<PreparedPlan> {
  const plan = await observePlan(opened, scan, use)
  return { plan, things: await roomThings(scan) }
}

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
