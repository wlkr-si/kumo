import { type PerspectiveCamera, placeAt } from './camera.ts'
import { depthIndex, surfaceDepth } from './checkmesh.ts'
import { example, join, observations, observe, type VertexBatch, type witness } from './witness.ts'

type Surface = ReturnType<typeof witness>
type Frames = VertexBatch['frames']

const maxViews = 640
const step = 2
const maxCorners = 800_000
const gap = 0.13

export type GapBatch = {
  mesh: ReturnType<typeof depthIndex>
  views: { id: number; frame: Frames[number] }[]
}

export function gaps({ mesh, views }: GapBatch) {
  const points: number[] = []
  const source: number[] = []
  const faces: number[] = []
  for (const { id, frame } of views) {
    const width = Math.ceil(frame.width / step)
    const height = Math.ceil(frame.height / step)
    const [fx, fy, cx, cy] = frame.lens
    const camera: PerspectiveCamera = {
      kind: 'perspective',
      width,
      height,
      pose: frame.pose,
      intrinsics: [fx / step, fy / step, cx / step, cy / step],
      near: 0.02,
      far: 100,
    }
    const model = surfaceDepth(mesh, camera)
    const depth = new Float32Array(width * height)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) depth[y * width + x] = frame.depth[step * (y * frame.width + x)]
    const index = new Uint32Array(width * height)
    function corner(k: number) {
      if (!index[k]) {
        const x = k % width
        const y = Math.floor(k / width)
        const p = placeAt(camera, x, y, depth[k])
        points.push(p[0], p[1], p[2])
        source.push(id, step * (y * frame.width + x))
        index[k] = points.length / 3
      }
      return index[k] - 1
    }
    function add(a: number, b: number, c: number) {
      const x = depth[a],
        y = depth[b],
        z = depth[c]
      if (model[a] - x <= gap && model[b] - y <= gap && model[c] - z <= gap) return
      const low = Math.min(x, y, z)
      if (!low || Math.max(x, y, z) - low >= 0.036 + low * 0.008) return
      faces.push(corner(a), corner(b), corner(c))
    }
    for (let y = 0; y + 1 < height; y++) {
      for (let x = 0; x + 1 < width; x++) {
        const a = y * width + x,
          b = a + width,
          c = b + 1,
          d = a + 1
        if (Math.abs(depth[b] - depth[d]) < Math.abs(depth[a] - depth[c])) {
          add(b, c, d)
          add(b, d, a)
        } else {
          add(a, b, c)
          add(a, c, d)
        }
      }
    }
    if (points.length > 3 * maxCorners) return null
  }
  return {
    positions: Float32Array.from(points),
    indices: Uint32Array.from(faces),
    source: Uint32Array.from(source),
  }
}

export type GapSearch = { count: number; gaps: (batch: GapBatch) => Promise<ReturnType<typeof gaps>> }

async function missing({ positions, indices }: Surface, frames: Frames, team?: GapSearch) {
  const count = Math.min(maxViews, frames.length)
  const views = Array.from({ length: count }, (_, i) => {
    const id = Math.floor(((i + 0.5) * frames.length) / count)
    return { id, frame: frames[id] }
  })
  const parts = team?.count ?? 1
  const mesh = depthIndex({ positions, indices }, parts > 1)
  const batches = []
  for (let i = 0; i < parts; i++) {
    const part = {
      mesh,
      views: views.slice(Math.floor((i * count) / parts), Math.floor(((i + 1) * count) / parts)),
    }
    batches.push(team && i + 1 < parts ? team.gaps(part) : gaps(part))
  }
  const chunks = await Promise.all(batches)
  let n = 0,
    m = 0
  for (const chunk of chunks) {
    if (!chunk) return null
    n += chunk.positions.length / 3
    m += chunk.indices.length
  }
  if (n > maxCorners) return null
  const p = new Float32Array(n * 3)
  const t = new Uint32Array(m)
  const source = new Uint32Array(n * 2)
  let at = 0,
    k = 0
  for (const chunk of chunks) {
    if (!chunk) return null
    p.set(chunk.positions, 3 * at)
    source.set(chunk.source, 2 * at)
    for (const v of chunk.indices) t[k++] = v + at
    at += chunk.positions.length / 3
  }
  return { positions: p, indices: t, source }
}

export async function foreground(mesh: Surface, frames: Frames, team?: GapSearch) {
  const first = mesh.positions.length / 3
  const patch = await missing(mesh, frames, team)
  const original = {
    ...mesh,
    foregroundVertex: first,
    foregroundTriangles: 0,
    foregroundViews: patch ? Math.min(maxViews, frames.length) : 0,
  }
  if (!patch?.indices.length) return original
  const { positions, indices, source } = patch
  const n = positions.length / 3
  const samples = observations(n, false)
  observe({ positions, step: mesh.step, frames, stride: 1, offset: 0, samples })
  const { support, conflicts, sample, through, margin } = samples
  const supported = (i: number) => margin[i] > 0.3 && support[i] >= 3 * conflicts[i]
  const kept = new Uint32Array(n)
  let size = 0,
    end = 0
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2]
    if (!supported(a) || !supported(b) || !supported(c)) continue
    kept[a] = kept[b] = kept[c] = 1
    indices[end++] = a
    indices[end++] = b
    indices[end++] = c
  }
  if (!end) return original
  if (mesh.indices.length + end > 3 * 5_600_000) return { ...original, foregroundViews: 0 }
  for (let i = 0; i < n; i++) {
    if (!kept[i]) continue
    const id = source[2 * i],
      k = source[2 * i + 1]
    const f = frames[id]
    example(sample, size, id, k % f.width, Math.floor(k / f.width), f.depth[k])
    support[size] = support[i]
    conflicts[size] = conflicts[i]
    for (let j = 0; j < 4; j++) through[4 * size + j] = through[4 * i + j]
    for (let j = 0; j < 3; j++) positions[3 * size + j] = positions[3 * i + j]
    kept[i] = first + size++
  }
  const p = new Float32Array((first + size) * 3)
  p.set(mesh.positions)
  p.set(positions.subarray(0, 3 * size), first * 3)
  const t = new Uint32Array(mesh.indices.length + end)
  t.set(mesh.indices)
  for (let i = 0; i < end; i++) t[mesh.indices.length + i] = kept[indices[i]]
  return {
    ...original,
    positions: p,
    indices: t,
    foregroundTriangles: end / 3,
    support: join(mesh.support, support.subarray(0, size)),
    conflicts: join(mesh.conflicts, conflicts.subarray(0, size)),
    sample: join(mesh.sample, sample.subarray(0, size * 4)),
    through: join(mesh.through, through.subarray(0, size * 4)),
  }
}
