import { observations, type Scan, type XYZ } from './capture.ts'
import type { SizeAnswer } from './answer.ts'
import type { Box, Surface } from './geometry.ts'
import type { describeRecording } from './recording.ts'
import { type Turn, uprightSize, uprightTurn } from './upright.ts'

export type RoomCloud = {
  positions: Float32Array
  normals: Int8Array
  colors: Uint8Array
  radii: Float32Array
  confidence: Uint8Array
  reached: number[]
  bounds: Box
  stats: { valid: number; high: number; minConfidence: number; voxel: number }
}
export type RoomView = {
  floor: number
  top: number
  ceiling: { shape: 'flat' | 'sloped'; from: 'classes' | 'points'; low: number; high: number } | null
  cut: number | null
  box: Box
  azimuth: number
}

const settings = {
  near: 0.12,
  far: 5,
  minFacing: 0.12,
  maxCells: 3e6,
  voxel: [0.004, 0.0125],
  weakFraction: 0.05,
  ceilingClearance: 0.08,
  headroom: 1.2,
}
const surfaceStride = 9
const colourStride = 13
const probe = (1 << 9) + 1

function scatter(x: number, y: number, z: number) {
  const h = Math.imul(x >> 3, 0x9e3779b1) ^ Math.imul(y >> 3, 0x85ebca6b) ^ Math.imul(z >> 3, 0xc2b2ae35)
  return ((h ^ (h >>> 15)) << 9) | ((x & 7) << 6) | ((y & 7) << 3) | (z & 7)
}

const cellTable = (entries: number) => new Int32Array(2 ** Math.ceil(Math.log2(entries)))

function initialCapacity(scan: Scan) {
  let pixels = 0,
    largest = 0
  for (const { width, height } of scan.frames) {
    const samples = Math.max(0, width - 2) * Math.max(0, height - 2)
    pixels += samples
    largest = Math.max(largest, samples)
  }
  const capacity = Math.max(1, Math.min(pixels, settings.maxCells + Math.min(largest, 1 << 18)))
  return { capacity, entries: Math.min(4 * capacity, 2 * Math.max(1, pixels)) }
}

class Cells {
  data: Float32Array
  private keys: Int32Array
  private table: Int32Array
  count = 0
  voxel: number
  readonly stride: number
  constructor(voxel: number, scan: Scan, stride: number) {
    this.stride = stride
    const { capacity, entries } = initialCapacity(scan)
    this.voxel = voxel
    this.data = new Float32Array(capacity * stride)
    this.keys = new Int32Array(capacity * 3)
    this.table = cellTable(entries)
  }
  private lookup(x: number, y: number, z: number, insert: boolean): number {
    const { table, keys, voxel } = this
    const ix = Math.floor(x / voxel) | 0,
      iy = Math.floor(y / voxel) | 0,
      iz = Math.floor(z / voxel) | 0
    const mask = table.length - 1
    let h = scatter(ix, iy, iz) & mask
    while (table[h]) {
      const k = 3 * (table[h] - 1)
      if (keys[k] === ix && keys[k + 1] === iy && keys[k + 2] === iz) return table[h] - 1
      h = (h + probe) & mask
    }
    if (!insert) return -1
    const k = 3 * this.count
    if (k === keys.length) {
      this.grow()
      return this.at(x, y, z)
    }
    keys[k] = ix
    keys[k + 1] = iy
    keys[k + 2] = iz
    table[h] = ++this.count
    return this.count - 1
  }
  find(x: number, y: number, z: number) {
    return this.lookup(x, y, z, false)
  }
  at(x: number, y: number, z: number) {
    return this.lookup(x, y, z, true)
  }
  private grow() {
    const stride = this.stride
    const size = 2 * this.count
    const data = new Float32Array(size * stride)
    data.set(this.data)
    const keys = new Int32Array(size * 3)
    keys.set(this.keys)
    this.data = data
    this.keys = keys
    this.table = cellTable(size * 4)
    const mask = this.table.length - 1
    for (let i = 0; i < this.count; i++) {
      const k = 3 * i
      let h = scatter(keys[k], keys[k + 1], keys[k + 2]) & mask
      while (this.table[h]) h = (h + probe) & mask
      this.table[h] = i + 1
    }
  }
  coarsen(reached: number[]) {
    const { data: old, stride } = this
    let frame = 0
    while (reached[frame] === 0) frame++
    const total = this.count
    this.voxel *= 1.3
    this.table.fill(0)
    this.count = 0
    for (let i = 0; i < total; i++) {
      const from = i * stride
      const known = this.count
      const to = this.at(old[from], old[from + 1], old[from + 2]) * stride
      while (reached[frame] === i + 1) reached[frame++] = this.count
      if (this.count > known) {
        if (to !== from) for (let k = 0; k < stride; k++) old[to + k] = old[from + k]
        continue
      }
      const w = old[to + 6] + old[from + 6]
      const t = old[from + 6] / w
      for (let k = 0; k < 3; k++) {
        old[to + k] += (old[from + k] - old[to + k]) * t
        old[to + k + 3] += old[from + k + 3]
        if (stride === colourStride) old[to + k + 9] += (old[from + k + 9] - old[to + k + 9]) * t
      }
      old[to + 6] = w
      old[to + 7] = Math.min(old[to + 7], old[from + 7])
      if (stride === colourStride) old[to + 12] = Math.max(old[to + 12], old[from + 12])
      old[to + 8] += old[from + 8]
    }
    old.fill(0, this.count * stride, total * stride)
  }
}

function aligned(depth: DataView, count: number) {
  if (depth.byteOffset % 4 === 0) return new Float32Array(depth.buffer, depth.byteOffset, count)
  return new Float32Array(depth.buffer.slice(depth.byteOffset, depth.byteOffset + 4 * count))
}

async function cellSize(scan: Scan) {
  const sizes: number[] = []
  const every = Math.max(1, Math.floor(scan.frames.length / 12))
  for (let i = 0; i < scan.frames.length; i += every) {
    const f = scan.frames[i]
    const { depth } = await observations(scan, f, false)
    const values = aligned(depth, f.width * f.height)
    const pixel = f.imageWidth / f.width / f.intrinsics[0]
    for (let j = 0; j < values.length; j += 97)
      if (values[j] > 0 && values[j] < settings.far) sizes.push(values[j] * pixel)
  }
  sizes.sort((a, b) => a - b)
  const [low, high] = settings.voxel
  return Math.min(high, Math.max(low, 1.2 * (sizes[sizes.length >> 1] ?? high)))
}

const clouds = new WeakMap<Scan, Promise<RoomCloud>>()

type CloudOptions = { minConfidence?: number; progress?: (n: number, total: number) => void }

export function roomCloud(scan: Scan, options?: CloudOptions) {
  return options ? readCloud(scan, options) : sharedCloud(scan, () => readCloud(scan))
}

export function sharedCloud(scan: Scan, build: () => Promise<RoomCloud>) {
  let cloud = clouds.get(scan)
  if (!cloud) {
    cloud = build()
    clouds.set(scan, cloud)
    cloud.catch(() => clouds.delete(scan))
  }
  return cloud
}

type Fused = { cells: Cells; kept: Uint8Array; reached: number[]; stats: RoomCloud['stats'] }

export async function planPoints(scan: Scan): Promise<Pick<RoomCloud, 'positions' | 'normals'>> {
  const known = clouds.get(scan)
  if (known) return known
  const { cells, kept } = await fuse(scan, false)
  return surfacePoints(cells, kept)
}

async function readCloud(scan: Scan, options?: CloudOptions) {
  const { cells, kept, reached, stats } = await fuse(scan, true, options)
  return gather(cells, kept, reached, stats)
}

async function fuse(
  scan: Scan,
  colour: boolean,
  { minConfidence = 1, progress }: CloudOptions = {},
): Promise<Fused> {
  const stride = colour ? colourStride : surfaceStride
  const cells = new Cells(await cellSize(scan), scan, stride)
  const reached: number[] = []
  let valid = 0,
    high = 0
  const read = (f: Scan['frames'][number]) => {
    const data = observations(scan, f, colour)
    data.catch(() => undefined)
    return data
  }
  const ahead = scan.frames.slice(0, 2).map(read)
  for (const [index, f] of scan.frames.entries()) {
    const { depth, confidence, rgba } = await (ahead.shift() as ReturnType<typeof read>)
    const next = scan.frames[index + 2]
    if (next) ahead.push(read(next))
    const w = f.width,
      h = f.height
    const d = aligned(depth, w * h)
    const [fx, fy, cx, cy] = f.intrinsics
    const m = f.pose
    const rayX = new Float32Array(w)
    const rayY = new Float32Array(h)
    for (let x = 0; x < w; x++) rayX[x] = ((x * f.imageWidth) / w - cx) / fx
    for (let y = 0; y < h; y++) rayY[y] = (cy - (y * f.imageHeight) / h) / fy
    const pixel = f.imageWidth / w / fx
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const j = y * w + x
        const z = d[j],
          level = confidence[j]
        if (!(z > 0) || level > 2) continue
        valid++
        if (level === 2) high++
        if (level < minConfidence || z < settings.near || z > settings.far) continue
        const l = d[j - 1],
          r = d[j + 1],
          u = d[j - w],
          b = d[j + w]
        if (!(l > 0 && r > 0 && u > 0 && b > 0)) continue
        const ax = rayX[x + 1] * r - rayX[x - 1] * l,
          ay = rayY[y] * (r - l),
          az = l - r
        const bx = rayX[x] * (u - b),
          by = rayY[y - 1] * u - rayY[y + 1] * b,
          bz = b - u
        const nx = ay * bz - az * by,
          ny = az * bx - ax * bz,
          nz = ax * by - ay * bx
        const X = rayX[x],
          Y = rayY[y]
        const norm = nx * nx + ny * ny + nz * nz
        const size = Math.sqrt(norm * (X * X + Y * Y + 1))
        const facing = (nz - nx * X - ny * Y) / size
        if (!(facing > settings.minFacing)) continue
        const px = X * z,
          py = Y * z
        const wx = m[0] * px + m[4] * py - m[8] * z + m[12],
          wy = m[1] * px + m[5] * py - m[9] * z + m[13],
          wz = m[2] * px + m[6] * py - m[10] * z + m[14]
        const at = cells.at(wx, wy, wz) * stride
        const p = cells.data
        const weight = ((level === 2 ? 1 : level === 1 ? 0.2 : 0.05) * facing) / (z * z)
        const footprint = (z * pixel) / Math.sqrt(facing)
        const known = p[at + 6]
        const t = weight / (known + weight)
        p[at] += (wx - p[at]) * t
        p[at + 1] += (wy - p[at + 1]) * t
        p[at + 2] += (wz - p[at + 2]) * t
        const q = weight / Math.sqrt(norm)
        p[at + 3] += (m[0] * nx + m[4] * ny + m[8] * nz) * q
        p[at + 4] += (m[1] * nx + m[5] * ny + m[9] * nz) * q
        p[at + 5] += (m[2] * nx + m[6] * ny + m[10] * nz) * q
        if (colour) {
          p[at + 9] += (rgba[4 * j] - p[at + 9]) * t
          p[at + 10] += (rgba[4 * j + 1] - p[at + 10]) * t
          p[at + 11] += (rgba[4 * j + 2] - p[at + 11]) * t
          if (level > p[at + 12]) p[at + 12] = level
        }
        p[at + 6] = known + weight
        if (!known || footprint < p[at + 7]) p[at + 7] = footprint
        p[at + 8]++
      }
    reached.push(cells.count)
    if (cells.count > settings.maxCells) cells.coarsen(reached)
    progress?.(index + 1, scan.frames.length)
  }
  if (!cells.count && valid && minConfidence > 0) return fuse(scan, colour, { minConfidence: 0, progress })
  const kept = surfaceOnly(cells, Math.min(4, 1 + Math.floor(scan.frames.length / 60)))
  return { cells, kept, reached, stats: { valid, high, minConfidence, voxel: cells.voxel } }
}

function medianWeight(data: Float32Array, count: number, stride: number) {
  if (!count) return 0
  const bits = new Uint32Array(data.buffer, data.byteOffset, data.length)
  const bins = new Uint32Array(65536)
  let rank = count >> 1
  const select = () => {
    let i = 0
    while (rank >= bins[i]) rank -= bins[i++]
    return i
  }
  for (let i = 0; i < count; i++) bins[bits[i * stride + 6] >>> 16]++
  const high = select()
  bins.fill(0)
  for (let i = 0; i < count; i++) {
    const word = bits[i * stride + 6]
    if (word >>> 16 === high) bins[word & 65535]++
  }
  const word = new Uint32Array([(high << 16) | select()])
  return new Float32Array(word.buffer)[0]
}

function surfaceOnly(cells: Cells, fewest: number) {
  const { data: p, count, voxel, stride } = cells
  const kept = new Uint8Array(count)
  const weakest = medianWeight(p, count, stride) * settings.weakFraction
  for (let i = 0; i < count; i++) {
    const at = i * stride
    const weight = p[at + 6]
    if (p[at + 8] < fewest || weight < weakest) continue
    const x = p[at],
      y = p[at + 1],
      z = p[at + 2]
    const length = Math.sqrt(p[at + 3] ** 2 + p[at + 4] ** 2 + p[at + 5] ** 2)
    if (length < weight / 2) continue
    const nx = (p[at + 3] / length) * voxel,
      ny = (p[at + 4] / length) * voxel,
      nz = (p[at + 5] / length) * voxel
    kept[i] = 1
    for (let j = 0; j < 16; j++) {
      const step = ((j >> 1) + 1) * (j & 1 ? -1 : 1)
      const other = cells.find(x + nx * step, y + ny * step, z + nz * step)
      if (other < 0 || other === i) continue
      const to = other * stride
      const rival = p[to + 6]
      if (rival < weight || (rival === weight && other > i)) continue
      if (step >= -3 && step <= 3) {
        if (p[to + 3] * nx + p[to + 4] * ny + p[to + 5] * nz <= 0) continue
      } else if (rival < 5 * weight) continue
      kept[i] = 0
      break
    }
  }
  const alone: number[] = []
  for (let i = 0; i < count; i++) {
    if (!kept[i]) continue
    const at = i * stride
    const reach = Math.max(voxel, p[at + 7])
    let near = 0
    for (let dx = -1; dx <= 1 && near < 3; dx++)
      for (let dy = -1; dy <= 1 && near < 3; dy++)
        for (let dz = -1; dz <= 1 && near < 3; dz++) {
          const other = cells.find(p[at] + dx * reach, p[at + 1] + dy * reach, p[at + 2] + dz * reach)
          if (other >= 0 && other !== i && kept[other]) near++
        }
    if (near < 3) alone.push(i)
  }
  for (const i of alone) kept[i] = 0
  return kept
}

function surfacePoints({ data, count, stride }: Cells, kept: Uint8Array) {
  const total = kept.reduce((n, k) => n + k, 0)
  const positions = new Float32Array(total * 3)
  const normals = new Int8Array(total * 3)
  for (let i = 0, n = 0; i < count; i++) {
    if (!kept[i]) continue
    const at = i * stride
    const length = Math.hypot(data[at + 3], data[at + 4], data[at + 5])
    for (let k = 0; k < 3; k++) {
      positions[n] = data[at + k]
      normals[n++] = Math.round((127 * data[at + 3 + k]) / length)
    }
  }
  return { positions, normals }
}

function gather(cells: Cells, kept: Uint8Array, reached: number[], stats: RoomCloud['stats']): RoomCloud {
  const { data: p, count, voxel, stride } = cells
  const { positions, normals } = surfacePoints(cells, kept)
  const total = positions.length / 3
  const colors = new Uint8Array(total * 3),
    radii = new Float32Array(total),
    confidence = new Uint8Array(total)
  const bounds: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  let frame = 0,
    n = 0
  for (let i = 0; i < count; i++) {
    while (reached[frame] === i) reached[frame++] = n
    if (!kept[i]) continue
    const at = i * stride
    for (let k = 0; k < 3; k++) {
      const v = p[at + k]
      bounds[k] = Math.min(bounds[k], v)
      bounds[k + 3] = Math.max(bounds[k + 3], v)
      colors[3 * n + k] = Math.round(p[at + 9 + k])
    }
    radii[n] = Math.min(6 * voxel, Math.max(1.5 * voxel, p[at + 7]))
    confidence[n] = p[at + 12]
    n++
  }
  while (frame < reached.length) reached[frame++] = n
  if (!n) bounds.fill(0)
  return {
    positions,
    normals,
    colors,
    radii,
    confidence,
    reached,
    bounds,
    stats,
  }
}

type Shape = Pick<RoomCloud, 'positions' | 'normals' | 'bounds'> & { stats: { voxel: number } }
type Heights = { y: number; area: number }[]
const areaOf = (heights: Heights) => heights.reduce((sum, h) => sum + h.area, 0)

function heightAt(heights: Heights) {
  heights.sort((a, b) => a.y - b.y)
  const area = areaOf(heights)
  return (fraction: number) => {
    let left = area * fraction
    for (const h of heights) {
      left -= h.area
      if (left <= 0) return h.y
    }
    return heights.at(-1)?.y ?? 0
  }
}

function classHeights(mesh: Surface | null, category: number): Heights {
  if (!mesh) return []
  const heights: Heights = []
  const { positions: p, indices, categories } = mesh
  for (let i = 0; i < categories.length; i++) {
    if (categories[i] !== category) continue
    const [a, b, c] = [indices[3 * i] * 3, indices[3 * i + 1] * 3, indices[3 * i + 2] * 3]
    const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]],
      v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]]
    const area =
      Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2
    heights.push({ y: (p[a + 1] + p[b + 1] + p[c + 1]) / 3, area })
  }
  return heights
}

function floorOf(cloud: Shape, mesh: Surface | null) {
  const classed = classHeights(mesh, 2)
  if (areaOf(classed) > 0.5) return heightAt(classed)(0.5)
  const area = cloud.stats.voxel ** 2
  const bins = new Map<number, { area: number; sum: number }>()
  for (let i = 1; i < cloud.positions.length; i += 3) {
    if (cloud.normals[i] / 127 <= 0.8) continue
    const y = cloud.positions[i]
    const bin = bins.get(Math.floor(y * 20)) ?? { area: 0, sum: 0 }
    bin.area += area
    bin.sum += y * area
    bins.set(Math.floor(y * 20), bin)
  }
  const largest = Math.max(0, ...[...bins.values()].map((bin) => bin.area))
  const lowest = [...bins].filter(([, bin]) => bin.area > largest * 0.25).sort((a, b) => a[0] - b[0])[0]
  return lowest?.[1].area ? lowest[1].sum / lowest[1].area : cloud.bounds[1]
}

function ceilingOf(cloud: Shape, mesh: Surface | null, floor: number): RoomView['ceiling'] {
  const classed = classHeights(mesh, 3)
  const from = areaOf(classed) > 0.5 ? 'classes' : 'points'
  const heights: Heights = from === 'classes' ? classed : []
  if (from === 'points') {
    const area = cloud.stats.voxel ** 2
    let ground = 0
    for (let i = 1; i < cloud.positions.length; i += 3) {
      const n = cloud.normals[i] / 127
      if (n > 0.8) ground += area
      const y = cloud.positions[i]
      if (n < -0.5 && y > floor + settings.headroom) heights.push({ y, area })
    }
    if (areaOf(heights) < Math.max(0.5, ground * 0.12)) return null
  }
  const height = heightAt(heights)
  const low = height(0.1),
    high = height(0.9)
  return { shape: high - low > 0.3 ? 'sloped' : 'flat', from, low, high }
}

export function meshView(mesh: Surface) {
  const { positions, bounds } = mesh
  return roomView({ positions, bounds, normals: new Int8Array(positions.length), stats: { voxel: 0 } }, mesh)
}

export function roomView(cloud: Shape, mesh: Surface | null): RoomView {
  const { positions: p, normals, bounds } = cloud
  const floor = floorOf(cloud, mesh)
  const ceiling = ceilingOf(cloud, mesh, floor)
  const cut = ceiling
    ? Math.max(
        floor + settings.headroom / 2,
        (ceiling.shape === 'flat' ? ceiling.low : ceiling.high) - settings.ceilingClearance,
      )
    : null
  const xs: number[] = [],
    zs: number[] = [],
    ys: number[] = []
  const facing = new Float64Array(24)
  const dx = facing.map((_, i) => Math.sin((i * 2 * Math.PI) / facing.length))
  const dz = facing.map((_, i) => Math.cos((i * 2 * Math.PI) / facing.length))
  const every = Math.max(1, Math.floor(p.length / 3 / 60000))
  for (let i = 0; i < p.length; i += 3 * every) {
    if (cut !== null && p[i + 1] > cut) continue
    xs.push(p[i])
    ys.push(p[i + 1])
    zs.push(p[i + 2])
    for (let k = 0; k < facing.length; k++) {
      const toward = (normals[i] * dx[k] + normals[i + 2] * dz[k]) / 127
      if (toward > 0.1) facing[k] += toward
    }
  }
  const sorted = [xs, ys, zs].map((values) => Float32Array.from(values).sort())
  const pick = (values: Float32Array, fraction: number) =>
    values[Math.round((values.length - 1) * fraction)] ?? 0
  const box: Box = [
    pick(sorted[0], 0.001) - 0.05,
    Math.min(floor, pick(sorted[1], 0.05)),
    pick(sorted[2], 0.001) - 0.05,
    pick(sorted[0], 0.999) + 0.05,
    cut ?? bounds[4],
    pick(sorted[2], 0.999) + 0.05,
  ]
  const most = Math.max(...facing)
  const best = most ? facing.indexOf(most) : 2
  return {
    floor,
    top: Math.max(bounds[4], floor + 0.1),
    ceiling,
    cut: cut !== null && cut < bounds[4] ? cut : null,
    box,
    azimuth: Math.round((best * 360) / facing.length),
  }
}

export type RoomPoints = Pick<RoomCloud, 'positions' | 'normals' | 'colors' | 'radii' | 'bounds'>

export function packPoints(cloud: RoomPoints) {
  const { positions, normals, colors, radii, bounds } = cloud
  const n = radii.length
  const packed = new Uint8Array(n * 13)
  const largest = radii.reduce((most, r) => Math.max(most, r), 0) || 1
  for (let k = 0; k < 3; k++) {
    const low = bounds[k],
      size = bounds[k + 3] - low || 1
    let previous = 0
    for (let i = 0; i < n; i++) {
      const value = Math.round((65535 * (positions[3 * i + k] - low)) / size)
      const step = (value - previous) & 65535
      previous = value
      packed[2 * k * n + i] = step >> 8
      packed[(2 * k + 1) * n + i] = step & 255
      packed[(6 + k) * n + i] = normals[3 * i + k] & 255
      packed[(9 + k) * n + i] = colors[3 * i + k]
    }
  }
  for (let i = 0; i < n; i++) packed[12 * n + i] = Math.round((255 * radii[i]) / largest)
  return { bytes: packed, count: n, bounds, radius: largest }
}

export function unpackPoints(bytes: Uint8Array, count: number, bounds: Box, radius: number): RoomPoints {
  const n = count
  if (bytes.length !== n * 13) throw new Error('Its points are damaged. Run ./kumo open again.')
  const positions = new Float32Array(n * 3),
    normals = new Int8Array(n * 3),
    colors = new Uint8Array(n * 3),
    radii = new Float32Array(n)
  for (let k = 0; k < 3; k++) {
    const low = bounds[k],
      size = bounds[k + 3] - low || 1
    let value = 0
    for (let i = 0; i < n; i++) {
      value = (value + (bytes[2 * k * n + i] << 8) + bytes[(2 * k + 1) * n + i]) & 65535
      positions[3 * i + k] = low + (value * size) / 65535
      normals[3 * i + k] = (bytes[(6 + k) * n + i] << 24) >> 24
      colors[3 * i + k] = bytes[(9 + k) * n + i]
    }
  }
  for (let i = 0; i < n; i++) radii[i] = (bytes[12 * n + i] * radius) / 255
  return { positions, normals, colors, radii, bounds }
}

export type RoomPicture = {
  frame: number
  time: number
  turn: Turn
  width: number
  height: number
  from: XYZ
}
export type RoomPage = {
  kind: 'kumo-room'
  version: 1
  name: string
  source: 'synthetic' | 'arkit'
  bytes: number
  status: string
  description: ReturnType<typeof describeRecording>
  view: RoomView
  points: { count: number; bounds: Box; radius: number }
  answers: SizeAnswer[]
  pictures: RoomPicture[]
  notes?: string[]
}

export function roomPicture(scan: Pick<Scan, 'frames'>, frame: number): RoomPicture {
  const f = scan.frames[frame]
  const turn = uprightTurn(scan, frame)
  const [width, height] = uprightSize(f, turn)
  return { frame, time: f.time, turn, width, height, from: [f.pose[12], f.pose[13], f.pose[14]] }
}

export function answerFrames(answer: SizeAnswer) {
  return [...new Set(answer.picks.flatMap(({ a, b }) => [a.frame, b.frame]))]
}

export function drawnPick(answer: SizeAnswer) {
  let best = 0
  for (const [i, pick] of answer.picks.entries())
    if (
      Math.abs(pick[answer.along] - answer.metres) <
      Math.abs(answer.picks[best][answer.along] - answer.metres)
    )
      best = i
  return best
}
