import type { XYZ } from './capture.ts'
import { Refusal } from './recording.ts'
import type { DepthFrame } from './walkframes.ts'

const width = 8
const plane = width * width
const volume = width * plane
const base = 65536
const key = (x: number, y: number, z: number) => (x * base + y) * base + z
const index = (x: number, y: number, z: number) => (x & 7) + width * (y & 7) + plane * (z & 7)
const large = () =>
  new Refusal(
    'complex_surface',
    'This space is too large to reconstruct together. Name fewer connected recordings.',
    'unavailable',
  )

class Block {
  sum = new Float32Array(volume)
  weight = new Float32Array(volume)
  hits = new Uint8ClampedArray(volume)
  left = 0
  top = 0
  front = 0
  right = 0
  bottom = 0
  back = 0
  last = -1
  constructor(
    readonly x: number,
    readonly y: number,
    readonly z: number,
  ) {}
}

function affected(
  frame: DepthFrame,
  id: number,
  step: number,
  band: number,
  blocks: Map<number, Block>,
  origin: XYZ,
) {
  const active: Block[] = []
  const {
    depth,
    width: w,
    height: h,
    lens: [fx, fy, cx, cy],
    pose: m,
  } = frame
  const bx = (m[12] - origin[0]) / step,
    by = (m[13] - origin[1]) / step,
    bz = (m[14] - origin[2]) / step
  function mark(u: number, v: number, span: number, near: number, far: number) {
    const depth = ((near + far) * 0.5) / step
    const radius = ((far - near) * 0.5 + band) / step
    const a = (u - cx) / fx,
      b = (cy - v) / fy
    const dx = m[0] * a + m[4] * b - m[8],
      dy = m[1] * a + m[5] * b - m[9],
      dz = m[2] * a + m[6] * b - m[10]
    const ex = (span * (depth + radius)) / fx,
      ey = (span * (depth + radius)) / fy
    const rx = Math.abs(dx) * radius + Math.abs(m[0]) * ex + Math.abs(m[4]) * ey
    const ry = Math.abs(dy) * radius + Math.abs(m[1]) * ex + Math.abs(m[5]) * ey
    const rz = Math.abs(dz) * radius + Math.abs(m[2]) * ex + Math.abs(m[6]) * ey
    const x = bx + dx * depth,
      y = by + dy * depth,
      z = bz + dz * depth
    const left = Math.ceil(x - rx),
      right = Math.floor(x + rx),
      top = Math.ceil(y - ry),
      bottom = Math.floor(y + ry),
      front = Math.ceil(z - rz),
      back = Math.floor(z + rz)
    if (!(Math.min(left, top, front) >= -200000 && Math.max(right, bottom, back) <= 200000)) throw large()
    for (let k = front & ~7; k <= back; k += width)
      for (let j = top & ~7; j <= bottom; j += width)
        for (let i = left & ~7; i <= right; i += width) {
          const slot = key(i >> 3, j >> 3, k >> 3)
          let block = blocks.get(slot)
          if (!block) {
            if (blocks.size >= 65536) throw large()
            block = new Block(i, j, k)
            blocks.set(slot, block)
          }
          if (block.last !== id) {
            active.push(block)
            block.last = id
            block.left = left
            block.right = right
            block.top = top
            block.bottom = bottom
            block.front = front
            block.back = back
          } else {
            if (left < block.left) block.left = left
            if (top < block.top) block.top = top
            if (front < block.front) block.front = front
            if (right > block.right) block.right = right
            if (bottom > block.bottom) block.bottom = bottom
            if (back > block.back) block.back = back
          }
        }
  }
  function patch(x: number, y: number, size: number) {
    let lo = Infinity,
      hi = 0
    for (let v = y; v < Math.min(h, y + size); v++)
      for (let i = v * w + x, end = v * w + Math.min(w, x + size); i < end; i++) {
        const d = depth[i]
        if (!d) continue
        if (d < lo) lo = d
        if (d > hi) hi = d
      }
    if (!hi) return
    if (hi - lo > 0.26 && size > 1) {
      const half = size / 2
      patch(x, y, half)
      patch(x + half, y, half)
      patch(x, y + half, half)
      patch(x + half, y + half, half)
    } else mark(x + (size - 1) * 0.5, y + (size - 1) * 0.5, size * 0.5, lo, hi)
  }
  for (let y = 0; y < h; y += 8) for (let x = 0; x < w; x += 8) patch(x, y, 8)
  return active
}

function accumulate(frame: DepthFrame, active: Block[], step: number, band: number, origin: XYZ) {
  const {
    pose: m,
    lens: [fx, fy, cx, cy],
    width: w,
    height: h,
    depth: d,
  } = frame
  const dx = m[0] * step,
    dy = m[4] * step,
    dz = m[8] * step
  const x0 = origin[0] - m[12],
    y0 = origin[1] - m[13],
    z0 = origin[2] - m[14]
  for (const block of active) {
    const left = Math.max(block.x, block.left),
      end = Math.min(block.x + 7, block.right)
    const top = Math.max(block.y, block.top),
      bottom = Math.min(block.y + 7, block.bottom)
    const back = Math.min(block.z + 7, block.back)
    const { sum, weight, hits } = block
    const x = x0 + left * step
    for (let k = Math.max(block.z, block.front); k <= back; k++) {
      const z = z0 + k * step
      for (let j = top; j <= bottom; j++) {
        const y = y0 + j * step
        let a = m[0] * x + m[1] * y + m[2] * z
        let b = m[4] * x + m[5] * y + m[6] * z
        let depth = -(m[8] * x + m[9] * y + m[10] * z)
        let at = index(left, j, k)
        for (let i = left; i <= end; i++, at++, a += dx, b += dy, depth -= dz) {
          if (depth < 0.12) continue
          const u = Math.floor(cx + (fx * a) / depth + 0.5)
          if (u < 0 || u >= w) continue
          const v = Math.floor(cy - (fy * b) / depth + 0.5)
          if (v < 0 || v >= h) continue
          const reading = d[v * w + u]
          const diff = reading - depth
          if (!reading || Math.abs(diff) >= band) continue
          const taper = 1 - (diff * diff) / (band * band)
          const value = (taper * taper * taper) / (0.25 + depth * depth)
          sum[at] += value * diff
          weight[at] += value
          hits[at]++
        }
      }
    }
  }
}

const stride = [1, width, plane]
const nextBlock = [key(1, 0, 0), key(0, 1, 0), key(0, 0, 1)]
function crossings(blocks: Map<number, Block>) {
  const edges: number[] = []
  let ordinal = 0
  for (const [slot, b] of blocks) {
    const adj = nextBlock.map((n) => blocks.get(slot + n))
    const { hits, sum } = b
    for (let i = 0; i < volume; i++) {
      if (hits[i] < 2 || !b.weight[i]) continue
      for (let axis = 0; axis < 3; axis++) {
        const s = stride[axis]
        const end = ((i >> (axis * 3)) & 7) === 7
        const target = end ? adj[axis] : b
        const j = end ? i - s * 7 : i + s
        if (!target || target.hits[j] < 2 || !target.weight[j] || sum[i] < 0 === target.sum[j] < 0) continue
        if (edges.length >= 2800000) throw large()
        edges.push(ordinal * 2048 + axis * volume + i)
      }
    }
    ordinal++
  }
  return edges
}

function extract(blocks: Map<number, Block>, step: number, origin: XYZ) {
  const edges = crossings(blocks),
    list = [...blocks.values()]
  const capacities = Math.min(4 * edges.length, 4000000)
  const points = new Float32Array(3 * capacities),
    counts = new Uint8Array(capacities)
  const indices = new Uint32Array(6 * edges.length)
  const cells = new Map<number, Uint32Array>()
  let vertices = 0
  function corner(x: number, y: number, z: number, u: number, v: number, w: number) {
    const slot = key(x >> 3, y >> 3, z >> 3)
    let ids = cells.get(slot)
    if (!ids) {
      ids = new Uint32Array(volume)
      cells.set(slot, ids)
    }
    const at = index(x, y, z)
    if (!ids[at]) {
      if (vertices >= capacities) throw large()
      ids[at] = ++vertices
    }
    const i = ids[at] - 1
    counts[i]++
    points[i * 3] += u
    points[i * 3 + 1] += v
    points[i * 3 + 2] += w
    return i
  }
  for (let e = 0; e < edges.length; e++) {
    const edge = edges[e],
      block = list[edge >>> 11],
      axis = (edge >> 9) & 3,
      i = edge & 511
    const x = block.x + (i & 7),
      y = block.y + ((i >> 3) & 7),
      z = block.z + (i >> 6)
    const a = x + Number(axis === 0),
      b = y + Number(axis === 1),
      c = z + Number(axis === 2)
    const target = blocks.get(key(a >> 3, b >> 3, c >> 3)) as Block
    const j = index(a, b, c)
    const lo = block.sum[i] / block.weight[i],
      hi = target.sum[j] / target.weight[j]
    const q = lo / (lo - hi)
    if (!(q >= 0 && q <= 1)) throw new Error('Invalid surface crossing')
    const u = x + (a - x) * q,
      v = y + (b - y) * q,
      w = z + (c - z) * q
    const first = (axis + (lo < 0 ? 1 : 2)) % 3,
      second = 3 - axis - first
    const p = corner(x, y, z, u, v, w)
    const r = corner(x - Number(first === 0), y - Number(first === 1), z - Number(first === 2), u, v, w)
    const s = corner(a - 1, b - 1, c - 1, u, v, w)
    const t = corner(x - Number(second === 0), y - Number(second === 1), z - Number(second === 2), u, v, w)
    const at = e * 6
    indices[at] = p
    indices[at + 1] = r
    indices[at + 2] = s
    indices[at + 3] = p
    indices[at + 4] = s
    indices[at + 5] = t
  }
  for (let i = 0; i < vertices; i++)
    for (let k = 0; k < 3; k++) points[i * 3 + k] = origin[k] + (step * points[i * 3 + k]) / counts[i]
  return { positions: points.subarray(0, vertices * 3), indices, step }
}

export function fuse(frames: DepthFrame[], step = 0.032) {
  if (!(step >= 0.01 && step <= 0.1)) throw large()
  if (!frames.length)
    throw new Refusal('no_depth', 'Choose a walk with measured depth and camera positions.', 'unavailable')
  const origin = frames[0].pose.slice(12, 15).map((v) => Math.round(v / (step * width)) * step * width) as XYZ
  const blocks = new Map<number, Block>()
  const band = Math.max(0.022, Math.min(0.12, step * 5))
  for (const [i, f] of frames.entries()) {
    const [fx, fy, cx, cy] = f.lens
    if (
      !(
        fx >= f.width * 0.15 &&
        fy >= f.height * 0.15 &&
        Math.abs(cx) <= 2 * f.width &&
        Math.abs(cy) <= 2 * f.height
      )
    )
      throw new Refusal(
        'invalid_lens',
        'This lens does not support a perspective surface. Choose another recording.',
        'unavailable',
      )
    accumulate(f, affected(f, i, step, band, blocks, origin), step, band, origin)
  }
  return extract(blocks, step, origin)
}
