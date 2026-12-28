import {
  classes,
  observations,
  requireValue,
  type Scan,
  type XYZ,
  transform,
  unproject,
  view,
} from './capture.ts'

export type Box = [number, number, number, number, number, number]
export type Cloud = {
  positions: Float32Array
  colors: Uint8Array
  confidence: Uint8Array
  hits: Uint32Array
  reached: number[]
  bounds: Box
  stats: {
    invalid: number
    valid: number
    low: number
    medium: number
    high: number
    kept: number
    limited: boolean
    pixelStep: number
  }
}
export type Surface = {
  positions: Float32Array
  indices: Uint32Array
  categories: Uint8Array
  bounds: Box
}
export type Settings = {
  confidence?: number
  voxel?: number
  near?: number
  far?: number
  crop?: Box
  limit?: number
  frame?: number
  pixelStep?: number
  progress?: (n: number, total: number) => void
}
export function faceNormals({ positions: p, indices }: Pick<Surface, 'positions' | 'indices'>) {
  const normals = new Float32Array(indices.length)
  for (let i = 0; i < indices.length; i += 3) {
    const a = 3 * indices[i],
      b = 3 * indices[i + 1],
      c = 3 * indices[i + 2]
    const ux = p[b] - p[a],
      uy = p[b + 1] - p[a + 1],
      uz = p[b + 2] - p[a + 2],
      vx = p[c] - p[a],
      vy = p[c + 1] - p[a + 1],
      vz = p[c + 2] - p[a + 2]
    const x = uy * vz - uz * vy,
      y = uz * vx - ux * vz,
      z = ux * vy - uy * vx
    const size = Math.sqrt(x * x + y * y + z * z)
    if (!size) continue
    normals[i] = x / size
    normals[i + 1] = y / size
    normals[i + 2] = z / size
  }
  return normals
}

export function bounds(data: ArrayLike<number>, n = data.length): Box {
  const b: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (let i = 0; i < n; i += 3)
    for (let j = 0; j < 3; j++) {
      b[j] = Math.min(b[j], data[i + j])
      b[3 + j] = Math.max(b[3 + j], data[i + j])
    }
  return n ? b : [0, 0, 0, 0, 0, 0]
}
export function contains(b: Box, x: number, y: number, z: number) {
  return x >= b[0] && y >= b[1] && z >= b[2] && x <= b[3] && y <= b[4] && z <= b[5]
}
export function dimensions(b: Box) {
  return b.slice(3).map((v, i) => +(v - b[i]).toFixed(4))
}

export async function cloud(scan: Scan, opts: Settings = {}): Promise<Cloud> {
  const { confidence = 1, voxel = 0.02, near = 0.12, far = 5, crop, frame, pixelStep = 1 } = opts
  const sequence = frame == null ? scan.frames : [scan.frames[frame]]
  requireValue(sequence.length > 0 && sequence[0], 'No such frame.')
  requireValue(
    [0, 1, 2].includes(confidence) &&
      Number.isFinite(voxel) &&
      voxel >= 0 &&
      near >= 0 &&
      far > near &&
      Number.isFinite(far) &&
      Number.isInteger(pixelStep) &&
      pixelStep >= 1 &&
      pixelStep <= 128,
    'Check the depth filters.',
  )
  const max = Math.min(
    opts.limit ?? 2500000,
    sequence.reduce((n, f) => n + f.width * f.height, 0),
  )
  const p = new Float32Array(max * 3),
    c = new Uint8Array(max * 3),
    q = new Uint8Array(max),
    hits = new Uint32Array(max),
    votes = new Uint32Array(max)
  const grid = new Map<number | string, number>()
  const reached: number[] = []
  let count = 0
  const stats = { invalid: 0, valid: 0, low: 0, medium: 0, high: 0, kept: 0, limited: false, pixelStep }
  for (const [i, f] of sequence.entries()) {
    const { depth, confidence: quality, rgba } = await observations(scan, f)
    const w = f.width,
      h = f.height
    for (let y = 0; y < h; y += pixelStep)
      for (let x = 0; x < w; x += pixelStep) {
        const j = y * w + x
        const d = depth.getFloat32(j * 4, true),
          level = quality[j]
        if (!Number.isFinite(d) || d <= 0 || level > 2) {
          stats.invalid++
          continue
        }
        stats.valid++
        if (level === 2) stats.high++
        else if (level === 1) stats.medium++
        else stats.low++
        if (level < confidence || d < near || d > far) continue
        const [wx, wy, wz] = unproject(f, x, y, d)
        if (crop && !contains(crop, wx, wy, wz)) continue
        stats.kept++
        let a = count
        if (voxel > 0) {
          const ix = Math.floor(wx / voxel),
            iy = Math.floor(wy / voxel),
            iz = Math.floor(wz / voxel)
          const key =
            Math.max(Math.abs(ix), Math.abs(iy), Math.abs(iz)) < 65536
              ? (ix * 131072 + iy) * 131072 + iz
              : [ix, iy, iz].join(',')
          const existing = grid.get(key)
          if (existing !== undefined) a = existing
          else if (count < max) grid.set(key, count)
        }
        if (a >= max) {
          stats.limited = true
          continue
        }
        if (a === count) count++
        hits[a]++
        if (level < q[a]) continue
        const k = 3 * a
        if (level > q[a] || hits[a] === 1) {
          votes[a] = 1
          q[a] = level
          p[k] = wx
          p[k + 1] = wy
          p[k + 2] = wz
          c[k] = rgba[4 * j]
          c[k + 1] = rgba[4 * j + 1]
          c[k + 2] = rgba[4 * j + 2]
        } else {
          const weight = 1 / ++votes[a]
          p[k] += (wx - p[k]) * weight
          p[k + 1] += (wy - p[k + 1]) * weight
          p[k + 2] += (wz - p[k + 2]) * weight
          for (let channel = 0; channel < 3; channel++) {
            c[k + channel] = Math.round(c[k + channel] + (rgba[j * 4 + channel] - c[k + channel]) * weight)
          }
        }
      }
    reached.push(count)
    opts.progress?.(i + 1, sequence.length)
  }
  return {
    positions: p.subarray(0, count * 3),
    colors: c.subarray(0, count * 3),
    confidence: q.subarray(0, count),
    hits: hits.subarray(0, count),
    reached,
    bounds: bounds(p, count * 3),
    stats,
  }
}

export const damagedNote = (n: number) =>
  `${n} mesh section${n === 1 ? '' : 's'} could not be read and ${n === 1 ? 'is' : 'are'} left out.`
const isDamage = (e: unknown) => /^(Non-finite vertex|Mesh index outside)/.test((e as Error).message)

const damaged = new WeakMap<Scan['meshes'], number>()

export async function damagedSections(scan: Scan) {
  if (!damaged.has(scan.meshes)) await roomSurface(scan)
  return damaged.get(scan.meshes) ?? 0
}

export async function sectionOf(scan: Scan, mesh: Scan['meshes'][number]) {
  try {
    return await surface({ ...scan, meshes: [mesh] })
  } catch (e) {
    if (isDamage(e)) return null
    throw e
  }
}

export async function roomSurface(scan: Scan): Promise<Surface> {
  try {
    const whole = await surface(scan)
    damaged.set(scan.meshes, 0)
    return whole
  } catch (e) {
    if (!isDamage(e)) throw e
  }
  const sound: Scan['meshes'] = []
  for (const mesh of scan.meshes) if (await sectionOf(scan, mesh)) sound.push(mesh)
  damaged.set(scan.meshes, scan.meshes.length - sound.length)
  return surface({ ...scan, meshes: sound })
}

export async function surface(scan: Scan, filter?: string, crop?: Box): Promise<Surface> {
  const category = filter ? classes.indexOf(filter) : null
  requireValue(category !== -1, `Unknown class. Choose ${classes.join(', ')}.`)
  const maxV = scan.meshes.reduce((n, m) => n + m.vertices, 0),
    maxF = scan.meshes.reduce((n, m) => n + m.faces, 0)
  requireValue(maxV <= 10000000 && maxF <= 16000000, 'The mesh exceeds the working memory limit.')
  const p = new Float32Array(maxV * 3),
    indices = new Uint32Array(maxF * 3),
    labels = new Uint8Array(maxF)
  let points = 0,
    triangles = 0
  for (const m of scan.meshes) {
    const data = view(await scan.source.bytes(m.offset, 12 * m.vertices + 13 * m.faces))
    const map = new Int32Array(m.vertices).fill(-1)
    const load = (index: number): XYZ => {
      const off = index * 12
      return transform(
        m.pose,
        data.getFloat32(off, true),
        data.getFloat32(off + 4, true),
        data.getFloat32(off + 8, true),
      )
    }
    for (let i = 0; i < m.faces; i++) {
      const label = data.getUint8(12 * (m.vertices + m.faces) + i)
      if (category !== null && label !== category) continue
      const base = (m.vertices + i) * 12
      const a = data.getUint32(base, true),
        b = data.getUint32(base + 4, true),
        c = data.getUint32(base + 8, true)
      requireValue(a < m.vertices && b < m.vertices && c < m.vertices, 'Mesh index outside vertex array.')
      if (crop && !(contains(crop, ...load(a)) && contains(crop, ...load(b)) && contains(crop, ...load(c))))
        continue
      for (let j = 0; j < 3; j++) {
        const id = j === 0 ? a : j === 1 ? b : c
        if (map[id] < 0) {
          const [x, y, z] = load(id)
          requireValue(Math.abs(x) < 1e6 && Math.abs(y) < 1e6 && Math.abs(z) < 1e6, 'Non-finite vertex.')
          p[3 * points] = x
          p[3 * points + 1] = y
          p[3 * points + 2] = z
          map[id] = points++
        }
        indices[triangles * 3 + j] = map[id]
      }
      labels[triangles++] = label
    }
  }
  return {
    positions: p.subarray(0, points * 3),
    indices: indices.subarray(0, triangles * 3),
    categories: labels.subarray(0, triangles),
    bounds: bounds(p, points * 3),
  }
}

export function ply(cloud: Cloud, limit = cloud.hits.length) {
  const head = new TextEncoder().encode(
    [
      'ply',
      'format binary_little_endian 1.0',
      `element vertex ${limit}`,
      'property float x',
      'property float y',
      'property float z',
      'property uchar red',
      'property uchar green',
      'property uchar blue',
      'property uchar confidence',
      'property uint observations',
      'end_header',
      '',
    ].join('\n'),
  )
  const data = new Uint8Array(head.length + 20 * limit)
  data.set(head)
  const writer = view(data)
  for (let i = 0; i < limit; i++) {
    const dst = head.length + i * 20
    for (let j = 0; j < 3; j++) {
      writer.setFloat32(dst + 4 * j, cloud.positions[3 * i + j], true)
      data[dst + 12 + j] = cloud.colors[3 * i + j]
    }
    data[dst + 15] = cloud.confidence[i]
    writer.setUint32(dst + 16, cloud.hits[i], true)
  }
  return data
}

export function grouped(mesh: Surface) {
  const groups = new Map<string, number[]>()
  for (let i = 0; i < mesh.categories.length; i++) {
    const name = classes[mesh.categories[i]] ?? 'unknown'
    let group = groups.get(name)
    if (!group) {
      group = []
      groups.set(name, group)
    }
    group.push(mesh.indices[i * 3], mesh.indices[i * 3 + 1], mesh.indices[i * 3 + 2])
  }
  return groups
}
export function obj(mesh: Surface) {
  const parts: string[] = []
  for (let i = 0; i < mesh.positions.length; i += 3) {
    parts.push(`v ${mesh.positions[i]} ${mesh.positions[i + 1]} ${mesh.positions[i + 2]}\n`)
  }
  for (const [name, idx] of grouped(mesh)) {
    parts.push(`g ${name}\n`)
    for (let i = 0; i < idx.length; i += 3)
      parts.push(`f ${idx[i] + 1} ${idx[i + 1] + 1} ${idx[i + 2] + 1}\n`)
  }
  return parts.join('')
}
