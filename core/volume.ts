import type { XYZ } from './capture.ts'
import { Refusal } from './recording.ts'
import type { ColourFrame } from './walkframes.ts'

const tile = 8
const distantVisit = 1 << 6
const positiveAxes = 1 | 4 | 16

function facing(f: ColourFrame, u: number, v: number) {
  const {
    pose: m,
    lens: [fx, fy, cx, cy],
    width: w,
    depth: d,
  } = f
  const p = u + v * w
  const left = d[p - 2],
    right = d[p + 2],
    up = d[p - 2 * w],
    down = d[p + 2 * w]
  if (!left || !right || !up || !down) return 0
  const depth = d[p]
  if (Math.max(left, right, up, down, depth) - Math.min(left, right, up, down, depth) > 0.08) return 0
  const x = (fx * (right - left)) / (4 * depth)
  const y = (fy * (up - down)) / (4 * depth)
  const z = 1 + ((u - cx) / fx) * x + ((cy - v) / fy) * y
  const a = m[0] * x + m[4] * y + m[8] * z
  const b = m[1] * x + m[5] * y + m[9] * z
  const c = m[2] * x + m[6] * y + m[10] * z
  const limit = 0.75 * (a * a + b * b + c * c)
  if (a * a > limit) return a > 0 ? 1 : 2
  if (b * b > limit) return b > 0 ? 4 : 8
  if (c * c > limit) return c > 0 ? 16 : 32
  return 0
}

function touched(
  f: ColourFrame,
  corner: XYZ,
  step: number,
  blocks: number,
  sides?: Uint8Array,
  distant = false,
) {
  const {
    pose: m,
    lens: [fx, fy, cx, cy],
    width: w,
    height: h,
    depth: d,
  } = f
  const marked = new Uint8Array(blocks ** 3),
    seen = new Uint8Array(marked.length)
  const tiles: number[] = []
  const size = step * tile
  const x0 = m[12] - corner[0],
    y0 = m[13] - corner[1],
    z0 = m[14] - corner[2]
  for (let v = 0; v < h; v += 2)
    for (let u = 0; u < w; u += 2) {
      const depth = d[v * w + u]
      if (!depth) continue
      const a = ((u - cx) * depth) / fx,
        b = ((cy - v) * depth) / fy
      const i = Math.floor((x0 + m[0] * a + m[4] * b - m[8] * depth) / size)
      const j = Math.floor((y0 + m[1] * a + m[5] * b - m[9] * depth) / size)
      const k = Math.floor((z0 + m[2] * a + m[6] * b - m[10] * depth) / size)
      if (i < 0 || i >= blocks || j < 0 || j >= blocks || k < 0 || k >= blocks) continue
      const here = i + blocks * (j + blocks * k)
      if (sides) {
        if (distant) sides[here] |= distantVisit
        else if (u % 4 === 2 && v % 4 === 2 && u < w - 2 && v < h - 2) sides[here] |= facing(f, u, v)
      }
      if (seen[here]) continue
      seen[here] = 1
      for (let z = Math.max(k - 1, 0); z <= Math.min(k + 1, blocks - 1); z++)
        for (let y = Math.max(j - 1, 0); y <= Math.min(j + 1, blocks - 1); y++)
          for (let x = Math.max(i - 1, 0); x <= Math.min(i + 1, blocks - 1); x++) {
            const t = x + blocks * (y + blocks * z)
            if (marked[t]) continue
            marked[t] = 1
            tiles.push(x * tile, y * tile, z * tile)
          }
    }
  return tiles
}

function integrate(
  f: ColourFrame,
  corner: XYZ,
  step: number,
  sums: Float32Array,
  weights: Float32Array,
  hits: Uint8ClampedArray,
  contribution: number,
  blocks: number,
  tiles: number[],
  bandScale: number,
  sides?: Uint8Array,
) {
  const {
    pose: m,
    lens: [fx, fy, cx, cy],
    width: w,
    height: h,
    depth: d,
  } = f
  const n = tile * blocks
  const plane = n * n
  const bx = corner[0] - m[12],
    by = corner[1] - m[13],
    bz = corner[2] - m[14]
  const room = !sides
  const band = room ? Math.max(0.022, Math.min(0.12, step * 5)) : Math.max(0.022, step * 2.5)
  const spread = Math.max(0.022, 3 * step) + 0.01
  const da = step * m[0],
    db = step * m[4],
    dd = step * m[8]
  for (let t = 0; t < tiles.length; t += 3) {
    const left = tiles[t],
      top = tiles[t + 1],
      front = tiles[t + 2]
    const signs = sides?.[(left + blocks * (top + blocks * front)) / tile] ?? 0
    const opposing = (signs & (signs >> 1) & positiveAxes) !== 0
    const narrow = opposing || (signs & distantVisit) !== 0
    const x = bx + left * step
    for (let k = front; k < front + tile; k++) {
      const z = bz + k * step
      for (let j = top; j < top + tile; j++) {
        const y = by + j * step
        let a = m[0] * x + m[1] * y + m[2] * z
        let b = m[4] * x + m[5] * y + m[6] * z
        let depth = -(m[8] * x + m[9] * y + m[10] * z)
        let id = k * plane + j * n + left
        for (let i = 0; i < tile; i++, id++, a += da, b += db, depth -= dd) {
          if (depth < 0.12) continue
          const u = Math.floor(cx + (fx * a) / depth + 0.5),
            v = Math.floor(cy - (fy * b) / depth + 0.5)
          if (u < 0 || u >= w || v < 0 || v >= h) continue
          const reading = d[u + w * v]
          const diff = reading - depth
          const gap = Math.abs(diff)
          const reach = (room || narrow ? band : Math.min(0.12, spread + 0.02 * depth)) * bandScale
          if (gap >= reach || !reading) continue
          const taper = narrow ? 1 : 1 - (diff * diff) / (reach * reach)
          const weight = (contribution * taper * taper * taper) / (0.25 + depth * depth)
          sums[id] += diff * weight
          weights[id] += weight
          hits[id]++
        }
      }
    }
  }
}

function surface(
  corner: XYZ,
  step: number,
  sdf: Float32Array,
  hits: Uint8ClampedArray,
  n: number,
  centreCollapsed: boolean,
) {
  const plane = n * n
  const strides = [1, n, plane]
  const offsets = [0, 1, n, n + 1, plane, plane + 1, plane + n, plane + n + 1]
  const grid = new Int32Array(sdf.length)
  const points: number[] = [],
    faces: number[] = []
  const vals = new Float32Array(8)
  const radius2 = ((n - 1) / 2) ** 2
  for (let z = 0; z < n - 1; z++)
    for (let y = 0; y < n - 1; y++) {
      const span = radius2 - (z - n / 2 + 1) ** 2 - (y - n / 2 + 1) ** 2
      if (span <= 0) continue
      const start = Math.max(0, Math.ceil(n / 2 - 1 - Math.sqrt(span)))
      for (let x = start; x < n - 1 - start; x++) {
        const here = x + y * n + z * plane
        let pos = 0,
          neg = 0
        for (let r = 0; r < 8; r++) {
          const at = here + offsets[r]
          if (hits[at] < 2) continue
          vals[r] = sdf[at]
          if (vals[r] < 0) neg |= 1 << r
          else pos |= 1 << r
        }
        if (!neg || !pos) continue
        let a = 0,
          b = 0,
          c = 0,
          count = 0
        for (let r = 0; r < 8; r++) {
          if (!(neg & (1 << r))) continue
          for (let k = 0; k < 3; k++) {
            const s = r ^ (1 << k)
            if (!(pos & (1 << s))) continue
            const q = vals[r] / (vals[r] - vals[s])
            a += (r & 1) + ((s & 1) - (r & 1)) * q
            b += ((r >> 1) & 1) + (((s >> 1) & 1) - ((r >> 1) & 1)) * q
            c += (r >> 2) + ((s >> 2) - (r >> 2)) * q
            count++
          }
        }
        if (!count) continue
        if (centreCollapsed) {
          if (a === 0 || a === count) a = count * 0.5
          if (b === 0 || b === count) b = count * 0.5
          if (c === 0 || c === count) c = count * 0.5
        }
        const id = points.length / 3
        grid[here] = id + 1
        points.push(
          corner[0] + step * (x + a / count),
          corner[1] + step * (y + b / count),
          corner[2] + step * (z + c / count),
        )
        if (faces.length > 3000000)
          throw new Refusal(
            'complex_surface',
            'Too many overlapping surfaces. Try a smaller radius.',
            'unavailable',
          )
        if (!x || !y || !z) continue
        const other = neg & 1 ? pos : pos & 1 ? neg : 0
        for (let k = 0; k < 3; k++) {
          if (!(other & (1 << (1 << k)))) continue
          const r = strides[(k + 1) % 3],
            s = strides[(k + 2) % 3]
          const p = grid[here - r] - 1,
            q = grid[here - r - s] - 1,
            t = grid[here - s] - 1
          if (p < 0 || q < 0 || t < 0) continue
          if (neg & 1) faces.push(id, p, q, id, q, t)
          else faces.push(id, t, q, id, q, p)
        }
      }
    }
  return { positions: Float32Array.from(points), indices: Uint32Array.from(faces), step }
}

export function surfaceTolerance(step: number, range: number) {
  return 0.013 + 0.6 * step + 0.012 * range
}

function localViews(
  centre: XYZ,
  frames: ColourFrame[],
  step: number,
  distances: Float32Array,
  hits: Uint8ClampedArray,
  n: number,
) {
  const nearby = new Set<number>()
  const mid = (n - 1) / 2
  for (const { index, pose } of frames) {
    const x = pose[12] - centre[0],
      y = pose[13] - centre[1],
      z = pose[14] - centre[2]
    const length = Math.hypot(x, y, z)
    if (length > Math.min(2.4, step * mid)) continue
    let clear = true
    for (let along = 0.12; along < length - 0.12; along += step * 0.5) {
      const t = along / (length * step)
      const i = Math.round(mid + x * t) + n * (Math.round(mid + y * t) + n * Math.round(mid + z * t))
      if (hits[i] >= 2 && Math.abs(distances[i]) < step * 1.65) {
        clear = false
        break
      }
    }
    if (clear) nearby.add(index)
  }
  return nearby
}

function observed(
  mesh: ReturnType<typeof surface>,
  frames: ColourFrame[],
  nearby: Set<number> | null,
  startingFrame?: number,
  shifted?: Set<number>,
  companionStart?: number,
) {
  const { positions: p, indices: t, step } = mesh
  const local = nearby
    ? {
        frames: Array.from(nearby),
        vertices: new Uint8Array(p.length / 3),
        starting: new Uint8Array(p.length / 3),
      }
    : null
  const seen = new Uint16Array(p.length / 3),
    free = new Uint16Array(seen.length)
  const photoScores = new Map<number, { indices: Uint32Array; values: Float32Array }>()
  const keys = new Uint32Array(seen.length),
    values = new Float32Array(seen.length)
  const adjusted = shifted ? new Uint8Array(2 * seen.length) : null
  const companion = companionStart === undefined ? null : new Uint8Array(2 * seen.length)
  const examples = companion ? new Uint16Array(4 * seen.length) : null
  const strength = companion ? new Float32Array(4 * seen.length) : null
  let primaryView = 0,
    otherView = 0
  for (const frame of frames) {
    let count = 0
    const here = nearby?.has(frame.index) ? local : null
    const starting = frame.index === startingFrame
    const other = companionStart !== undefined && frame.index >= companionStart
    const view = other ? ++otherView : ++primaryView
    const moved = other ? companion : shifted?.has(frame.index) ? adjusted : null
    const {
      pose: m,
      lens: [fx, fy, cx, cy],
      width: w,
      height: h,
      depth: d,
    } = frame
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i] - m[12],
        y = p[i + 1] - m[13],
        z = p[i + 2] - m[14]
      const range = -(m[8] * x + m[9] * y + m[10] * z)
      if (range < 0.14) continue
      const px = cx + (fx * (m[0] * x + m[1] * y + m[2] * z)) / range
      const py = cy - (fy * (m[4] * x + m[5] * y + m[6] * z)) / range
      const u = Math.round(px),
        v = Math.round(py)
      if (u < 0 || u >= w || v < 0 || v >= h) continue
      const cell = u + v * w
      const sample = d[cell] || frame.weak?.[cell]
      if (sample && px >= 1 && px <= w - 2 && py >= 1 && py <= h - 2) {
        const delta = Math.abs(sample - range) / (0.012 + step + 0.014 * range)
        if (delta <= 1.6) {
          const edge = Math.min(px / w, py / h, 1 - px / w, 1 - py / h)
          keys[count] = i / 3
          values[count++] = ((d[cell] ? 1 : 0.53) * Math.min(1, 0.5 + 4 * edge)) / (1 + delta * delta)
        }
      }
      if (range < 0.15) continue
      const gap = d[cell] - range
      const tolerance = surfaceTolerance(step, range)
      if (Math.abs(gap) < tolerance) {
        seen[i / 3]++
        if (moved) moved[2 * (i / 3)]++
        if (examples && strength) {
          const id = 4 * (i / 3) + (other ? 2 : 0)
          const score = 1 - Math.abs(gap) / tolerance
          if (score > strength[id]) {
            strength[id] = score
            examples[id] = view
          }
        }
        if (here) {
          here.vertices[i / 3] = 1
          if (starting) here.starting[i / 3] = 1
        }
      } else if (gap > 1.35 * tolerance) {
        free[i / 3]++
        if (moved) moved[2 * (i / 3) + 1]++
        if (examples && strength) {
          const id = 4 * (i / 3) + (other ? 3 : 1)
          if (gap > strength[id]) {
            strength[id] = gap
            examples[id] = view
          }
        }
      }
    }
    photoScores.set(frame.index, { indices: keys.slice(0, count), values: values.slice(0, count) })
  }
  const omit = new Uint8Array(seen.length)
  for (let i = 0; i < seen.length; i++) {
    if (companion) {
      const primary = seen[i] - companion[2 * i]
      const through = free[i] - companion[2 * i + 1]
      if (primary >= 2 && primary > through) continue
      if (through && through >= primary) {
        omit[i] = 1
        continue
      }
    }
    const enough = seen[i] >= 2 && (local ? seen[i] > free[i] : seen[i] >= free[i])
    if (!enough) omit[i] = 1
  }
  const minAreaSquared = step ** 4 * 1e-10
  function collapsed(a: number, b: number, c: number) {
    const x = p[3 * b] - p[3 * a],
      y = p[3 * b + 1] - p[3 * a + 1],
      z = p[3 * b + 2] - p[3 * a + 2]
    const u = p[3 * c] - p[3 * a],
      v = p[3 * c + 1] - p[3 * a + 1],
      w = p[3 * c + 2] - p[3 * a + 2]
    return (y * w - z * v) ** 2 + (z * u - x * w) ** 2 + (x * v - y * u) ** 2 < minAreaSquared
  }
  const same = (a: number, b: number) =>
    p[3 * a] === p[3 * b] && p[3 * a + 1] === p[3 * b + 1] && p[3 * a + 2] === p[3 * b + 2]
  let count = 0
  for (let i = 0; i < t.length; i += 3) {
    const a = t[i],
      b = t[i + 1],
      c = t[i + 2]
    if (omit[a] + omit[b] + omit[c] >= 2) continue
    if (!seen[a] || !seen[b] || !seen[c]) continue
    if (local ? same(a, b) || same(b, c) || same(a, c) : collapsed(a, b, c)) continue
    t[count++] = a
    t[count++] = b
    t[count++] = c
  }
  return {
    ...mesh,
    indices: t.subarray(0, count),
    support: seen,
    adjusted,
    companion,
    examples,
    photoScores,
    local,
    conflicts: free,
    removed: (t.length - count) / 3,
  }
}

export function reconstruct(
  centre: XYZ,
  radius: number,
  frames: ColourFrame[],
  {
    otherVisits,
    roomFrame,
    correction,
    companion,
    timeWeights,
  }: {
    otherVisits: Map<number, number>
    roomFrame?: number
    correction?: { frames: number[]; weight: number }
    companion?: { start: number; weight: number }
    timeWeights?: Map<number, number>
  },
) {
  const room = roomFrame !== undefined
  const blocks = room ? 32 : 22
  const n = tile * blocks
  const total = n ** 3
  const step = (2 * radius) / (n - 1)
  const corner = centre.map((x) => x - radius) as XYZ
  const sums = new Float32Array(total),
    weights = new Float32Array(total),
    hits = new Uint8ClampedArray(total)
  const shifted = correction ? new Set(correction.frames) : undefined
  const sides = room ? undefined : new Uint8Array(blocks ** 3)
  const active = sides
    ? frames.map((f) => touched(f, corner, step, blocks, sides, (otherVisits.get(f.index) ?? 1) < 0.25))
    : null
  for (const [i, frame] of frames.entries()) {
    const weight =
      companion && frame.index >= companion.start
        ? companion.weight
        : correction && shifted?.has(frame.index)
          ? correction.weight
          : (timeWeights?.get(frame.index) ?? 1)
    integrate(
      frame,
      corner,
      step,
      sums,
      weights,
      hits,
      weight * (otherVisits.get(frame.index) ?? 1),
      blocks,
      active?.[i] ?? touched(frame, corner, step, blocks),
      timeWeights ? 1.6 : 1,
      sides,
    )
  }
  for (let i = 0; i < total; i++) if (weights[i]) sums[i] /= weights[i]
  const nearby = room ? localViews(centre, frames, step, sums, hits, n) : null
  return observed(
    surface(corner, step, sums, hits, n, !!timeWeights),
    frames,
    nearby,
    roomFrame,
    shifted,
    companion?.start,
  )
}
