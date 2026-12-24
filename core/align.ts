import { observations, type Frame, type Scan } from './capture.ts'
import { added, type mapSpace, reach, rigid } from './places.ts'
import { Refusal } from './recording.ts'

const mostFrames = 96
const depthColumns = 160
const nearest = 0.15
const farthest = 5
const fine = 0.025
const middle = 0.05
const coarse = 0.1
const mostSurfels = 800000
const blockSize = 0.4
const columnSize = 0.8

type Vec = [number, number, number]
type View = {
  index: number
  pose: Float64Array
  width: number
  height: number
  lens: [number, number, number, number]
  depth: Float32Array
}
type Surface = {
  size: number
  count: number
  at: Float32Array
  normal: Float32Array
  tone: Float32Array
  slope: Float32Array
  edge: Float32Array
  trust: Float32Array
  find: (x: number, y: number, z: number) => number
}
type Room = { low: Vec; size: number; shape: Vec; free: Uint8Array }
export type Reading = {
  recordingId: string
  frames: number
  views: View[]
  samples: number
  limited: boolean
  fine: Surface
  middle: Surface
  coarse: Surface
  room: Room
}

const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'unavailable', details)

const apply = (m: ArrayLike<number>, x: number, y: number, z: number): Vec => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
]
const rotate = (m: ArrayLike<number>, x: number, y: number, z: number): Vec => [
  m[0] * x + m[4] * y + m[8] * z,
  m[1] * x + m[5] * y + m[9] * z,
  m[2] * x + m[6] * y + m[10] * z,
]

function cells(capacity: number) {
  const mask = 2 ** Math.ceil(Math.log2(capacity * 2)) - 1
  const slots = new Int32Array(mask + 1).fill(-1)
  const keys = new Int32Array(capacity * 3)
  const seek = (x: number, y: number, z: number) => {
    let at = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask
    for (;;) {
      const s = slots[at]
      if (s < 0 || (keys[3 * s] === x && keys[3 * s + 1] === y && keys[3 * s + 2] === z)) return at
      at = (at + 1) & mask
    }
  }
  return {
    find: (x: number, y: number, z: number) => slots[seek(x, y, z)],
    add: (x: number, y: number, z: number, index: number) => {
      slots[seek(x, y, z)] = index
      keys[3 * index] = x
      keys[3 * index + 1] = y
      keys[3 * index + 2] = z
    },
  }
}

function gather(size: number, capacity: number) {
  const { find, add } = cells(capacity)
  const at = new Float32Array(capacity * 3)
  const normal = new Float32Array(capacity * 3)
  const tone = new Float32Array(capacity * 3)
  const weight = new Float32Array(capacity)
  const hits = new Uint16Array(capacity)
  const trust = new Float32Array(capacity)
  let count = 0
  let limited = false
  const put = (
    p: ArrayLike<number>,
    n: ArrayLike<number>,
    c: ArrayLike<number>,
    from: number,
    sure: number,
  ) => {
    const x = Math.floor(p[from] / size)
    const y = Math.floor(p[from + 1] / size)
    const z = Math.floor(p[from + 2] / size)
    let i = find(x, y, z)
    if (i < 0) {
      if (count === capacity) {
        limited = true
        return
      }
      i = count++
      add(x, y, z, i)
    }
    if (hits[i] < 65535) hits[i]++
    weight[i] += sure
    const share = sure / weight[i]
    trust[i] += (sure - trust[i]) * share
    for (let k = 0; k < 3; k++) {
      at[3 * i + k] += (p[from + k] - at[3 * i + k]) * share
      normal[3 * i + k] += (n[from + k] - normal[3 * i + k]) * share
      tone[3 * i + k] += (c[from + k] - tone[3 * i + k]) * share
    }
  }
  const finish = (steady: number, least: number): Surface => {
    const kept = cells(Math.max(1, count))
    let n = 0
    for (let i = 0; i < count; i++) {
      const length = Math.hypot(normal[3 * i], normal[3 * i + 1], normal[3 * i + 2])
      if (length < steady || hits[i] < least) continue
      for (let k = 0; k < 3; k++) {
        at[3 * n + k] = at[3 * i + k]
        normal[3 * n + k] = normal[3 * i + k] / length
        tone[3 * n + k] = tone[3 * i + k]
      }
      trust[n] = trust[i]
      kept.add(
        Math.floor(at[3 * n] / size),
        Math.floor(at[3 * n + 1] / size),
        Math.floor(at[3 * n + 2] / size),
        n,
      )
      n++
    }
    const surface = {
      size,
      count: n,
      at: at.slice(0, 3 * n),
      normal: normal.slice(0, 3 * n),
      tone: tone.slice(0, 3 * n),
      slope: new Float32Array(3 * n),
      edge: new Float32Array(n),
      trust: trust.slice(0, n),
      find: kept.find,
    }
    texture(surface)
    return surface
  }
  return { put, finish, limited: () => limited }
}

function solve(a: number[][], b: number[]) {
  const n = b.length
  const m = a.map((row, i) => [...row, b[i]])
  for (let i = 0; i < n; i++) {
    let pivot = i
    for (let r = i + 1; r < n; r++) if (Math.abs(m[r][i]) > Math.abs(m[pivot][i])) pivot = r
    if (Math.abs(m[pivot][i]) < 1e-12) return null
    const swap = m[i]
    m[i] = m[pivot]
    m[pivot] = swap
    for (let r = 0; r < n; r++) {
      if (r === i) continue
      const f = m[r][i] / m[i][i]
      for (let c = i; c <= n; c++) m[r][c] -= f * m[i][c]
    }
  }
  return m.map((row, i) => row[n] / row[i])
}

function texture(s: Surface) {
  const { size, at, normal, tone, slope, edge } = s
  for (let i = 0; i < s.count; i++) {
    const [px, py, pz] = [at[3 * i], at[3 * i + 1], at[3 * i + 2]]
    const [nx, ny, nz] = [normal[3 * i], normal[3 * i + 1], normal[3 * i + 2]]
    const [cx, cy, cz] = [Math.floor(px / size), Math.floor(py / size), Math.floor(pz / size)]
    let [xx, xy, xz, yy, yz, zz, bx, by, bz, bend, shade, met] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (let a = -1; a <= 1; a++)
      for (let b = -1; b <= 1; b++)
        for (let c = -1; c <= 1; c++) {
          const j = s.find(cx + a, cy + b, cz + c)
          if (j < 0 || j === i) continue
          const facing = nx * normal[3 * j] + ny * normal[3 * j + 1] + nz * normal[3 * j + 2]
          met++
          bend += 1 - Math.max(0, facing)
          if (facing < 0.8) continue
          const dx = at[3 * j] - px
          const dy = at[3 * j + 1] - py
          const dz = at[3 * j + 2] - pz
          const dl = tone[3 * j] - tone[3 * i]
          shade += Math.abs(tone[3 * j + 1] - tone[3 * i + 1]) + Math.abs(tone[3 * j + 2] - tone[3 * i + 2])
          xx += dx * dx
          xy += dx * dy
          xz += dx * dz
          yy += dy * dy
          yz += dy * dz
          zz += dz * dz
          bx += dx * dl
          by += dy * dl
          bz += dz * dl
        }
    if (met < 3) continue
    const stiff = xx + yy + zz
    const soft = size * size * 0.2
    const g =
      stiff > 0
        ? solve(
            [
              [xx + stiff * nx * nx + soft, xy + stiff * nx * ny, xz + stiff * nx * nz],
              [xy + stiff * nx * ny, yy + stiff * ny * ny + soft, yz + stiff * ny * nz],
              [xz + stiff * nx * nz, yz + stiff * ny * nz, zz + stiff * nz * nz + soft],
            ],
            [bx, by, bz],
          )
        : null
    if (g) slope.set(g, 3 * i)
    const step = g ? Math.hypot(...g) * size : 0
    edge[i] = Math.min(1, step / 0.25 + shade / met / 0.25 + bend / met / 0.35)
  }
}

function coarser(s: Surface, size: number) {
  const next = gather(size, Math.max(1, s.count))
  for (let i = 0; i < s.count; i++) next.put(s.at, s.normal, s.tone, 3 * i, s.trust[i])
  return next.finish(0.75, 1)
}

const isPose = (f: Frame) => {
  const axes = [0, 4, 8].map((k) => f.pose.slice(k, k + 3))
  return axes.every((a, i) =>
    axes.every((b, j) => Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] - (i === j ? 1 : 0)) < 0.01),
  )
}

function spread(frames: Frame[]) {
  const usable = frames.map((_, i) => i).filter((i) => isPose(frames[i]))
  if (usable.length <= mostFrames) return usable
  const key = (i: number) => {
    const p = frames[i].pose
    return [p[12], p[13], p[14], -1.5 * p[8], -1.5 * p[9], -1.5 * p[10]]
  }
  const keys = usable.map(key)
  const gap = new Float64Array(usable.length).fill(Infinity)
  const chosen: number[] = []
  let next = 0
  while (chosen.length < mostFrames) {
    chosen.push(usable[next])
    let widest = 0
    for (let i = 0; i < usable.length; i++) {
      gap[i] = Math.min(gap[i], Math.hypot(...keys[i].map((v, k) => v - keys[next][k])))
      if (gap[i] > gap[widest]) widest = i
    }
    next = widest
  }
  return chosen.sort((a, b) => a - b)
}

export async function readForAlignment(scan: Scan, recordingId: string): Promise<Reading> {
  const chosen = spread(scan.frames)
  if (!chosen.length)
    throw refuse(
      'no_recording_frame',
      'This recording has no depth frames with a usable camera pose, so it has no frame to align. Scan the place with a LiDAR iPhone.',
      { recordingId },
    )
  const cloud = gather(fine, Math.min(mostSurfels, chosen.length * depthColumns * depthColumns))
  const views: View[] = []
  let samples = 0
  for (const index of chosen) {
    const f = scan.frames[index]
    const stride = Math.max(1, Math.round(f.width / depthColumns))
    const [width, height] = [Math.floor(f.width / stride), Math.floor(f.height / stride)]
    const data = await observations(scan, f)
    const depth = new Float32Array(width * height)
    const points = new Float32Array(width * height * 3)
    const tones = new Float32Array(width * height * 3)
    const [fx, fy, px, py] = f.intrinsics
    const lens: View['lens'] = [
      (fx * f.width) / f.imageWidth / stride,
      (fy * f.height) / f.imageHeight / stride,
      (px * f.width) / f.imageWidth / stride,
      (py * f.height) / f.imageHeight / stride,
    ]
    const pose = Float64Array.from(f.pose)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const source = y * stride * f.width + x * stride
        const d = data.depth.getFloat32(source * 4, true)
        const level = data.confidence[source]
        if (!(d >= nearest && d <= farthest) || (level !== 1 && level !== 2)) continue
        const i = y * width + x
        depth[i] = d
        points.set(apply(pose, ((x - lens[2]) * d) / lens[0], ((lens[3] - y) * d) / lens[1], -d), 3 * i)
        const [r, g, b] = [0, 1, 2].map((k) => Math.log(12 + data.rgba[4 * source + k]))
        tones[3 * i] = (r + g + b) / 3
        tones[3 * i + 1] = r - g
        tones[3 * i + 2] = b - g
      }
    const facing = normals(points, depth, width, height, pose)
    for (let i = 0; i < depth.length; i++) {
      if (!facing[3 * i] && !facing[3 * i + 1] && !facing[3 * i + 2]) continue
      cloud.put(points, facing, tones, 3 * i, 1 / (1 + (depth[i] / 2.5) ** 4))
      samples++
    }
    views.push({ index, pose, width, height, lens, depth })
  }
  const surface = cloud.finish(0.8, chosen.length > 30 ? 2 : 1)
  if (surface.count < 200)
    throw refuse(
      'missing_depth',
      'This recording has too little depth to align. Scan the place again, holding the phone one to three metres from walls and furniture.',
      { recordingId },
    )
  const next = coarser(surface, middle)
  const wide = coarser(next, coarse)
  return {
    recordingId,
    frames: scan.frames.length,
    views,
    samples,
    limited: cloud.limited(),
    fine: surface,
    middle: next,
    coarse: wide,
    room: carve(views, wide),
  }
}

function normals(
  points: Float32Array,
  depth: Float32Array,
  width: number,
  height: number,
  pose: Float64Array,
) {
  const out = new Float32Array(points.length)
  const reach = 2
  for (let y = reach; y < height - reach; y++)
    for (let x = reach; x < width - reach; x++) {
      const i = y * width + x
      const d = depth[i]
      if (!d) continue
      const step = 0.04 + 0.05 * d
      let sound = true
      for (let b = -reach; b <= reach && sound; b++)
        for (let a = -reach; a <= reach; a++) {
          const o = depth[i + b * width + a]
          if (!o || Math.abs(o - d) > step * Math.max(1, Math.hypot(a, b))) {
            sound = false
            break
          }
        }
      if (!sound) continue
      const across = [0, 0, 0]
      const down = [0, 0, 0]
      const fold = [0, 0, 0, 0, 0, 0]
      for (let o = -reach; o <= reach; o++)
        for (let k = 0; k < 3; k++) {
          const [l, r] = [points[3 * (i + o * width - reach) + k], points[3 * (i + o * width + reach) + k]]
          const [t, u] = [points[3 * (i + o - reach * width) + k], points[3 * (i + o + reach * width) + k]]
          across[k] += r - l
          down[k] += u - t
          fold[k] += l + r - 2 * points[3 * (i + o * width) + k]
          fold[k + 3] += t + u - 2 * points[3 * (i + o) + k]
        }
      let n = [
        across[1] * down[2] - across[2] * down[1],
        across[2] * down[0] - across[0] * down[2],
        across[0] * down[1] - across[1] * down[0],
      ]
      const length = Math.hypot(...n)
      if (!length) continue
      n = n.map((v) => v / length)
      const bent = Math.max(
        Math.abs(n[0] * fold[0] + n[1] * fold[1] + n[2] * fold[2]) / Math.hypot(...across),
        Math.abs(n[0] * fold[3] + n[1] * fold[4] + n[2] * fold[5]) / Math.hypot(...down),
      )
      if (bent > 0.35) continue
      const look = [0, 1, 2].map((k) => pose[12 + k] - points[3 * i + k])
      const toward = (n[0] * look[0] + n[1] * look[1] + n[2] * look[2]) / Math.hypot(...look)
      if (Math.abs(toward) < 0.15) continue
      out.set(toward > 0 ? n : n.map((v) => -v), 3 * i)
    }
  return out
}

function carve(views: View[], surface: Surface): Room {
  const low: Vec = [Infinity, Infinity, Infinity]
  const high: Vec = [-Infinity, -Infinity, -Infinity]
  const include = (p: ArrayLike<number>, at: number) => {
    for (let k = 0; k < 3; k++) {
      low[k] = Math.min(low[k], p[at + k])
      high[k] = Math.max(high[k], p[at + k])
    }
  }
  for (let i = 0; i < surface.count; i++) include(surface.at, 3 * i)
  for (const v of views) include(v.pose, 12)
  let size = coarse
  const shapeAt = () => low.map((v, k) => Math.ceil((high[k] - v) / size) + 1) as Vec
  while (shapeAt().reduce((n, v) => n * v, 1) > 2 ** 26) size *= 2
  const shape = shapeAt()
  const free = new Uint8Array(shape[0] * shape[1] * shape[2])
  for (const { pose, width, height, lens, depth } of views)
    for (let y = 1; y < height; y += 3)
      for (let x = 1; x < width; x += 3) {
        const d = depth[y * width + x]
        if (!d) continue
        const ray = rotate(pose, (x - lens[2]) / lens[0], (lens[3] - y) / lens[1], -1)
        const pace = Math.hypot(...ray)
        const end = d - 0.18
        for (let t = 0.1; t < end; t += size / pace) {
          const a = Math.floor((pose[12] + ray[0] * t - low[0]) / size)
          const b = Math.floor((pose[13] + ray[1] * t - low[1]) / size)
          const c = Math.floor((pose[14] + ray[2] * t - low[2]) / size)
          if (a < 0 || b < 0 || c < 0 || a >= shape[0] || b >= shape[1] || c >= shape[2]) continue
          const k = (a * shape[1] + b) * shape[2] + c
          if (free[k] < 255) free[k]++
        }
      }
  return { low, size, shape, free }
}

type Move = number[]
type Fitted = { move: Move; stiffness: number[][]; pulls: Map<number, number[]>; used: number; gain: Vec }
type Side = {
  reading: Reading
  blocks: Int32Array
  sample: Int32Array
  quick: Int32Array
  weight: Float32Array
}
type Mode = { move: Move; score: number; states: [Int8Array, Int8Array]; gain: Vec; evidence: number }

const start = (yaw: number, x: number, y: number, z: number): Move => {
  const [c, s] = [Math.cos(yaw), Math.sin(yaw)]
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1]
}

function back(m: Move): Move {
  const out = [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1]
  const t = rotate(out, m[12], m[13], m[14])
  out[12] = -t[0]
  out[13] = -t[1]
  out[14] = -t[2]
  return out
}

function nudge(m: Move, step: number[], c: Vec): Move {
  const [x, y, z, ry = 0, rx = 0, rz = 0] = step
  const angle = Math.hypot(rx, ry, rz)
  const [a, b, d] = angle ? [rx / angle, ry / angle, rz / angle] : [0, 1, 0]
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)]
  const u = 1 - cos
  const r = [
    cos + a * a * u,
    b * a * u + d * sin,
    d * a * u - b * sin,
    0,
    a * b * u - d * sin,
    cos + b * b * u,
    d * b * u + a * sin,
    0,
    a * d * u + b * sin,
    b * d * u - a * sin,
    cos + d * d * u,
    0,
  ]
  const out = [0, 4, 8].flatMap((k) => [...rotate(r, m[k], m[k + 1], m[k + 2]), 0])
  const t = rotate(r, m[12] - c[0], m[13] - c[1], m[14] - c[2])
  return [...out, t[0] + c[0] + x, t[1] + c[1] + y, t[2] + c[2] + z, 1]
}

const middleOf = (values: Float32Array, n: number) => {
  if (!n) return 0
  const sorted = values.slice(0, n).sort()
  return sorted[n >> 1]
}

type FitOptions = { rounds: number; freedom: 3 | 4 | 6; pivot: Vec; columns?: Int32Array }

function fit(
  source: Surface,
  list: Int32Array,
  target: Surface,
  from: Move,
  options: FitOptions,
): Fitted | null {
  const { rounds, freedom, pivot, columns } = options
  const reach = target.size * 1.5
  const n = list.length
  const pair = new Int32Array(n)
  const buffer = new Float32Array(n)
  const flat = new Float32Array(n)
  const shade = new Float32Array(n)
  let move = from
  let gain: Vec = [0, 0, 0]
  for (let round = 0; ; round++) {
    let used = 0
    for (let k = 0; k < n; k++) {
      const i = list[k]
      const [x, y, z] = apply(move, source.at[3 * i], source.at[3 * i + 1], source.at[3 * i + 2])
      const [nx, ny, nz] = rotate(
        move,
        source.normal[3 * i],
        source.normal[3 * i + 1],
        source.normal[3 * i + 2],
      )
      const best = closest(target, x, y, z, nx, ny, nz, reach)
      pair[k] = best
      if (best < 0) continue
      const [dx, dy, dz] = [x - target.at[3 * best], y - target.at[3 * best + 1], z - target.at[3 * best + 2]]
      flat[k] =
        dx * target.normal[3 * best] + dy * target.normal[3 * best + 1] + dz * target.normal[3 * best + 2]
      shade[k] =
        source.tone[3 * i] -
        target.tone[3 * best] -
        (dx * target.slope[3 * best] + dy * target.slope[3 * best + 1] + dz * target.slope[3 * best + 2])
      buffer[used++] = shade[k]
    }
    if (used < 12) return null
    const level = middleOf(buffer, used)
    let m = 0
    for (let k = 0; k < n; k++) if (pair[k] >= 0) buffer[m++] = Math.abs(flat[k])
    const flatScale = Math.min(0.03, Math.max(0.004, 1.48 * middleOf(buffer, m)))
    m = 0
    for (let k = 0; k < n; k++) if (pair[k] >= 0) buffer[m++] = Math.abs(shade[k] - level)
    const shadeScale = Math.min(0.2, Math.max(0.05, 1.48 * middleOf(buffer, m)))
    const stiffness = Array.from({ length: freedom }, () => new Array<number>(freedom).fill(0))
    const pull = new Array<number>(freedom).fill(0)
    const pulls = new Map<number, number[]>()
    const j = new Array<number>(freedom).fill(0)
    const last = round >= rounds
    const add = (
      gx: number,
      gy: number,
      gz: number,
      x: number,
      y: number,
      z: number,
      r: number,
      scale: number,
      k: number,
      sure: number,
    ) => {
      const u = r / (4 * scale)
      if (Math.abs(u) >= 1) return
      const w = (sure * (1 - u * u) ** 2) / (scale * scale)
      j[0] = gx
      j[1] = gy
      j[2] = gz
      if (freedom > 3) j[3] = gx * z - gz * x
      if (freedom > 4) {
        j[4] = gz * y - gy * z
        j[5] = gy * x - gx * y
      }
      for (let a = 0; a < freedom; a++) {
        pull[a] -= w * j[a] * r
        for (let b = 0; b <= a; b++) stiffness[a][b] += w * j[a] * j[b]
      }
      if (!last || !columns) return
      const column = columns[list[k]]
      let own = pulls.get(column)
      if (!own) {
        own = new Array<number>(freedom).fill(0)
        pulls.set(column, own)
      }
      for (let a = 0; a < freedom; a++) own[a] -= w * j[a] * r
    }
    for (let k = 0; k < n; k++) {
      const t = pair[k]
      if (t < 0) continue
      const i = list[k]
      const [x, y, z] = apply(move, source.at[3 * i], source.at[3 * i + 1], source.at[3 * i + 2])
      const [ax, ay, az] = [x - pivot[0], y - pivot[1], z - pivot[2]]
      const sure = Math.min(source.trust[i], target.trust[t])
      add(
        target.normal[3 * t],
        target.normal[3 * t + 1],
        target.normal[3 * t + 2],
        ax,
        ay,
        az,
        flat[k],
        flatScale,
        k,
        sure,
      )
      add(
        -target.slope[3 * t],
        -target.slope[3 * t + 1],
        -target.slope[3 * t + 2],
        ax,
        ay,
        az,
        shade[k] - level,
        shadeScale,
        k,
        sure,
      )
    }
    for (let a = 0; a < freedom; a++) for (let b = 0; b < a; b++) stiffness[b][a] = stiffness[a][b]
    if (last) {
      const tones: Vec = [level, 0, 0]
      for (const c of [1, 2]) {
        m = 0
        for (let k = 0; k < n; k++)
          if (pair[k] >= 0) buffer[m++] = source.tone[3 * list[k] + c] - target.tone[3 * pair[k] + c]
        tones[c] = middleOf(buffer, m)
      }
      gain = tones
      return { move, stiffness, pulls, used, gain }
    }
    const damped = stiffness.map((row, a) => row.map((v, b) => (a === b ? v + 1e3 : v)))
    const step = solve(damped, pull)
    if (!step) return null
    const long = Math.hypot(step[0], step[1], step[2])
    const limit = target.size
    const scale = long > limit ? limit / long : 1
    move = nudge(
      move,
      step.map((v) => v * scale),
      pivot,
    )
    if (long < 2e-5 && Math.hypot(...step.slice(3)) < 1e-5) round = Math.max(round, rounds - 1)
  }
}

function closest(
  s: Surface,
  x: number,
  y: number,
  z: number,
  nx: number,
  ny: number,
  nz: number,
  reach: number,
) {
  const { size, at, normal } = s
  const [cx, cy, cz] = [Math.floor(x / size), Math.floor(y / size), Math.floor(z / size)]
  let best = -1
  let least = reach * reach
  for (let a = -1; a <= 1; a++)
    for (let b = -1; b <= 1; b++)
      for (let c = -1; c <= 1; c++) {
        const j = s.find(cx + a, cy + b, cz + c)
        if (j < 0) continue
        const dx = x - at[3 * j]
        const dy = y - at[3 * j + 1]
        const dz = z - at[3 * j + 2]
        const far = dx * dx + dy * dy + dz * dz
        if (far >= least) continue
        if (nx * normal[3 * j] + ny * normal[3 * j + 1] + nz * normal[3 * j + 2] < 0.7) continue
        least = far
        best = j
      }
  return best
}

function meets({ pose, width, height, lens, depth }: View, x: number, y: number, z: number) {
  const [dx, dy, dz] = [x - pose[12], y - pose[13], z - pose[14]]
  const ahead = -(pose[8] * dx + pose[9] * dy + pose[10] * dz)
  if (ahead < nearest || ahead > farthest) return 0
  const u = Math.round(lens[2] + (lens[0] * (pose[0] * dx + pose[1] * dy + pose[2] * dz)) / ahead)
  const v = Math.round(lens[3] - (lens[1] * (pose[4] * dx + pose[5] * dy + pose[6] * dz)) / ahead)
  if (u < 1 || v < 1 || u >= width - 1 || v >= height - 1) return 0
  const d = depth[v * width + u]
  const slack = 0.08 + 0.03 * ahead
  return !d || d < ahead - slack ? 0 : d > ahead + slack ? -1 : 1
}

function seenThrough(views: View[], x: number, y: number, z: number) {
  let through = 0
  let met = 0
  for (const view of views) {
    const found = meets(view, x, y, z)
    if (found < 0) through++
    else if (found > 0) met++
  }
  return through > met
}

function judge(source: Surface, list: Int32Array, move: Move, target: Reading, quick: boolean, gain: Vec) {
  const level = quick ? target.coarse : target.middle
  const { low, size, shape, free } = target.room
  const cell = level.size
  const slack = quick ? 0.08 : 0.04
  const [shadeSlack, hueSlack] = quick ? [0.6, 0.4] : [0.5, 0.35]
  const states = new Int8Array(list.length)
  for (let k = 0; k < list.length; k++) {
    const i = list[k]
    const [x, y, z] = apply(move, source.at[3 * i], source.at[3 * i + 1], source.at[3 * i + 2])
    const [nx, ny, nz] = rotate(
      move,
      source.normal[3 * i],
      source.normal[3 * i + 1],
      source.normal[3 * i + 2],
    )
    const [cx, cy, cz] = [Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell)]
    let agree = false
    let touching = false
    for (let a = -1; a <= 1 && !agree; a++)
      for (let b = -1; b <= 1 && !agree; b++)
        for (let c = -1; c <= 1; c++) {
          if (quick && Math.abs(a) + Math.abs(b) + Math.abs(c) > 1) continue
          const j = level.find(cx + a, cy + b, cz + c)
          if (j < 0) continue
          const [ax, ay, az] = [level.normal[3 * j], level.normal[3 * j + 1], level.normal[3 * j + 2]]
          const off =
            (x - level.at[3 * j]) * ax + (y - level.at[3 * j + 1]) * ay + (z - level.at[3 * j + 2]) * az
          if (nx * ax + ny * ay + nz * az < 0.7 || Math.abs(off) > slack) continue
          touching = true
          const shade = Math.abs(source.tone[3 * i] - level.tone[3 * j] - gain[0])
          const hue =
            Math.abs(source.tone[3 * i + 1] - level.tone[3 * j + 1] - gain[1]) +
            Math.abs(source.tone[3 * i + 2] - level.tone[3 * j + 2] - gain[2])
          if (shade < shadeSlack && hue < hueSlack) {
            agree = true
            break
          }
        }
    if (agree) states[k] = 1
    else if (touching) states[k] = -1
    else if (quick) {
      const a = Math.floor((x - low[0]) / size)
      const b = Math.floor((y - low[1]) / size)
      const c = Math.floor((z - low[2]) / size)
      if (a >= 0 && b >= 0 && c >= 0 && a < shape[0] && b < shape[1] && c < shape[2])
        states[k] = free[(a * shape[1] + b) * shape[2] + c] > 1 ? -1 : 0
    } else states[k] = seenThrough(target.views, x, y, z) ? -1 : 0
  }
  return states
}

const spare = [0, 1, 2].map(() => new Float32Array(200))

function tint(source: Surface, list: Int32Array, move: Move, level: Surface): Vec {
  const every = Math.max(1, Math.floor(list.length / 200))
  let n = 0
  for (let k = 0; k < list.length && n < 200; k += every) {
    const i = list[k]
    const [x, y, z] = apply(move, source.at[3 * i], source.at[3 * i + 1], source.at[3 * i + 2])
    const j = level.find(Math.floor(x / level.size), Math.floor(y / level.size), Math.floor(z / level.size))
    if (j < 0) continue
    const [nx, ny, nz] = rotate(
      move,
      source.normal[3 * i],
      source.normal[3 * i + 1],
      source.normal[3 * i + 2],
    )
    if (nx * level.normal[3 * j] + ny * level.normal[3 * j + 1] + nz * level.normal[3 * j + 2] < 0.7) continue
    for (let c = 0; c < 3; c++) spare[c][n] = source.tone[3 * i + c] - level.tone[3 * j + c]
    n++
  }
  if (n < 12) return [0, 0, 0]
  return spare.map((s, c) => Math.max(c ? -0.3 : -0.8, Math.min(c ? 0.3 : 0.8, middleOf(s, n)))) as Vec
}

const wrap = (degrees: number) => ((degrees % 360) + 360) % 360

function headings(a: Surface, b: Surface) {
  const histogram = (s: Surface) => {
    const raw = new Float64Array(360)
    for (let i = 0; i < s.count; i++) {
      if (Math.abs(s.normal[3 * i + 1]) > 0.3) continue
      const at = (Math.atan2(s.normal[3 * i], s.normal[3 * i + 2]) * 180) / Math.PI
      raw[Math.floor(wrap(at)) % 360]++
    }
    const smooth = new Float64Array(360)
    for (let i = 0; i < 360; i++)
      for (let o = -6; o <= 6; o++) smooth[i] += raw[(i + o + 360) % 360] * Math.exp((-o * o) / 8)
    return smooth.map(Math.sqrt)
  }
  const [ha, hb] = [histogram(a), histogram(b)]
  const match = new Float64Array(360)
  for (let turn = 0; turn < 360; turn++)
    for (let i = 0; i < 360; i++) match[turn] += hb[i] * ha[(i + turn) % 360]
  const top = Math.max(...match)
  const peaks = [...match.keys()].filter((i) => {
    for (let o = -10; o <= 10; o++) {
      const other = match[(i + o + 360) % 360]
      if (o && (other > match[i] || (other === match[i] && o < 0))) return false
    }
    return match[i] > 0.3 * top
  })
  const mean = match.reduce((n, v) => n + v, 0) / 360
  if (!top || top < 1.3 * mean) return Array.from({ length: 36 }, (_, i) => i * 10)
  return peaks.sort((p, q) => match[q] - match[p]).slice(0, 8)
}

function rises(a: Surface, b: Surface) {
  const bin = 0.02
  const heights = (s: Surface) => {
    const found = new Map<number, number>()
    for (let i = 0; i < s.count; i++) {
      if (Math.abs(s.normal[3 * i + 1]) < 0.9) continue
      const key = Math.round(s.at[3 * i + 1] / bin) * 2 + (s.normal[3 * i + 1] > 0 ? 0 : 1)
      found.set(key, (found.get(key) ?? 0) + 1)
    }
    return found
  }
  const [ha, hb] = [heights(a), heights(b)]
  const match = new Map<number, number>()
  for (const [ka, na] of ha)
    for (const [kb, nb] of hb) {
      if ((ka & 1) !== (kb & 1)) continue
      const shift = (ka - kb) / 2
      for (let o = -1; o <= 1; o++)
        match.set(shift + o, (match.get(shift + o) ?? 0) + Math.sqrt(na * nb) * (o ? 0.5 : 1))
    }
  const ranked = [...match].sort((p, q) => q[1] - p[1])
  const chosen: number[] = []
  for (const [shift, n] of ranked) {
    if (chosen.length >= 5 || n < 0.15 * ranked[0][1]) break
    if (chosen.every((c) => Math.abs(c - shift) > 4)) chosen.push(shift)
  }
  return chosen.map((s) => s * bin)
}

function spaced(list: number[], most: number) {
  if (list.length <= most) return Int32Array.from(list)
  return Int32Array.from({ length: most }, (_, i) => list[Math.floor((i * list.length) / most)])
}

const indices = (n: number, keep: (i: number) => boolean) => {
  const out: number[] = []
  for (let i = 0; i < n; i++) if (keep(i)) out.push(i)
  return out
}

function propose(a: Reading, b: Reading, allowed: (i: number) => boolean) {
  const [sa, sb] = [a.middle, b.middle]
  const sharp = (s: Surface, keep: (i: number) => boolean) =>
    spaced(
      indices(s.count, (i) => s.edge[i] > 0.35 && keep(i)),
      4000,
    )
  const [la, lb] = [sharp(sa, () => true), sharp(sb, allowed)]
  const band = 0.04
  const shelves = new Map<number, number[]>()
  for (const i of la) {
    const key = Math.floor(sa.at[3 * i + 1] / band)
    const shelf = shelves.get(key)
    if (shelf) shelf.push(i)
    else shelves.set(key, [i])
  }
  const bin = 0.05
  const found: { yaw: number; x: number; y: number; z: number; votes: number }[] = []
  let [lowX, highX, lowZ, highZ, radius] = [Infinity, -Infinity, Infinity, -Infinity, 0]
  for (const i of la) {
    lowX = Math.min(lowX, sa.at[3 * i])
    highX = Math.max(highX, sa.at[3 * i])
    lowZ = Math.min(lowZ, sa.at[3 * i + 2])
    highZ = Math.max(highZ, sa.at[3 * i + 2])
  }
  for (const i of lb) radius = Math.max(radius, Math.hypot(sb.at[3 * i], sb.at[3 * i + 2]))
  const wide = Math.ceil((highX - lowX + 2 * radius) / bin) + 3
  const deep = Math.ceil((highZ - lowZ + 2 * radius) / bin) + 3
  if (!la.length || !lb.length || wide * deep > 2 ** 24) return found
  const votes = new Float32Array(wide * deep)
  const smooth = new Float32Array(wide * deep)
  const stamps = new Int32Array(wide * deep)
  const meets = new Int32Array(la.length)
  for (const degrees of headings(a.coarse, b.coarse))
    for (const rise of rises(a.middle, b.middle)) {
      const yaw = (degrees * Math.PI) / 180
      const [c, s] = [Math.cos(yaw), Math.sin(yaw)]
      votes.fill(0)
      stamps.fill(0)
      for (const i of lb) {
        const [px, py, pz] = [sb.at[3 * i], sb.at[3 * i + 1] + rise, sb.at[3 * i + 2]]
        const [qx, qz] = [c * px + s * pz, -s * px + c * pz]
        const [mx, my, mz] = [sb.normal[3 * i], sb.normal[3 * i + 1], sb.normal[3 * i + 2]]
        const [nx, nz] = [c * mx + s * mz, -s * mx + c * mz]
        const shelf = Math.floor(py / band)
        let met = 0
        for (let o = -1; o <= 1; o++)
          for (const j of shelves.get(shelf + o) ?? []) {
            if (nx * sa.normal[3 * j] + my * sa.normal[3 * j + 1] + nz * sa.normal[3 * j + 2] < 0.75) continue
            const hue =
              Math.abs(sb.tone[3 * i + 1] - sa.tone[3 * j + 1]) +
              Math.abs(sb.tone[3 * i + 2] - sa.tone[3 * j + 2])
            if (hue > 0.45 || Math.abs(sb.tone[3 * i] - sa.tone[3 * j]) > 0.9) continue
            meets[met++] = j
          }
        const share = 1 / Math.sqrt(met + 4)
        for (let k = 0; k < met; k++) {
          const j = meets[k]
          const u = Math.floor((sa.at[3 * j] - qx - lowX + radius) / bin) + 1
          const v = Math.floor((sa.at[3 * j + 2] - qz - lowZ + radius) / bin) + 1
          const at = u * deep + v
          if (stamps[at] === i + 1) continue
          stamps[at] = i + 1
          votes[at] += share
        }
      }
      for (let u = 1; u < wide - 1; u++)
        for (let v = 1; v < deep - 1; v++) {
          let sum = 0
          for (let p = -1; p <= 1; p++)
            for (let q = -1; q <= 1; q++)
              sum += votes[(u + p) * deep + v + q] * (p && q ? 0.5 : p || q ? 0.75 : 1)
          smooth[u * deep + v] = sum
        }
      const peaks: [number, number][] = []
      for (let u = 2; u < wide - 2; u++)
        for (let v = 2; v < deep - 2; v++) {
          const at = u * deep + v
          const here = smooth[at]
          if (here < 1) continue
          let top = true
          for (let p = -2; p <= 2 && top; p++)
            for (let q = -2; q <= 2; q++)
              if (smooth[at + p * deep + q] > here) {
                top = false
                break
              }
          if (top) peaks.push([here, at])
        }
      peaks.sort((p, q) => q[0] - p[0])
      for (const [n, at] of peaks.slice(0, 60)) {
        const x = (Math.floor(at / deep) - 0.5) * bin + lowX - radius
        const z = ((at % deep) - 0.5) * bin + lowZ - radius
        found.push({ yaw, x, y: rise, z, votes: n })
      }
    }
  return found
}

function comb(a: Reading, b: Reading, quick: Int32Array, centre: Vec, rise: number) {
  const list = spaced([...quick], 400)
  const { low, size, shape } = a.room
  const turns = headings(a.coarse, b.coarse)
  const [wide, deep] = [shape[0] * size, shape[2] * size]
  const pace = Math.max(0.1, Math.sqrt((wide * deep * turns.length) / 60000))
  const [across, along] = [Math.ceil(wide / pace), Math.ceil(deep / pace)]
  const out: Move[] = []
  for (const degrees of turns) {
    const turn = start((degrees * Math.PI) / 180, 0, 0, 0)
    const [cx, , cz] = rotate(turn, ...centre)
    const place = (u: number, v: number) => {
      const move = [...turn]
      move[12] = low[0] + (u + 0.5) * pace - cx
      move[13] = rise
      move[14] = low[2] + (v + 0.5) * pace - cz
      return move
    }
    const scores = new Float32Array(across * along)
    for (let u = 0; u < across; u++)
      for (let v = 0; v < along; v++) {
        const move = place(u, v)
        const states = judge(b.middle, list, move, a, true, tint(b.middle, list, move, a.coarse))
        let sum = 0
        for (let k = 0; k < states.length; k++)
          if (states[k]) sum += (0.15 + b.middle.edge[list[k]]) * (states[k] > 0 ? 1 : -0.6)
        scores[u * along + v] = sum
      }
    const peaks: [number, number][] = []
    for (let u = 1; u < across - 1; u++)
      for (let v = 1; v < along - 1; v++) {
        const here = scores[u * along + v]
        let top = here > 0
        for (let p = -1; p <= 1 && top; p++)
          for (let q = -1; q <= 1; q++) if (scores[(u + p) * along + v + q] > here) top = false
        if (top) peaks.push([here, u * along + v])
      }
    peaks.sort((p, q) => q[0] - p[0])
    for (const [, at] of peaks.slice(0, 25)) out.push(place(Math.floor(at / along), at % along))
  }
  return out
}

const apart = (a: Move, b: Move, centre: Vec) => {
  const [p, q] = [apply(a, ...centre), apply(b, ...centre)]
  const turn = Math.acos(
    Math.min(
      1,
      Math.max(
        -1,
        (a[0] * b[0] +
          a[1] * b[1] +
          a[2] * b[2] +
          a[4] * b[4] +
          a[5] * b[5] +
          a[6] * b[6] +
          a[8] * b[8] +
          a[9] * b[9] +
          a[10] * b[10] -
          1) /
          2,
      ),
    ),
  )
  return { metres: Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]), degrees: (turn * 180) / Math.PI }
}

const middlePoint = (s: Surface, list: ArrayLike<number>): Vec => {
  const sum: Vec = [0, 0, 0]
  for (let k = 0; k < list.length; k++) for (let c = 0; c < 3; c++) sum[c] += s.at[3 * list[k] + c]
  return sum.map((v) => v / Math.max(1, list.length)) as Vec
}

function distinct(modes: Mode[], centre: Vec, most: number, near = 0.25, turned = 8) {
  const out: Mode[] = []
  for (const m of modes.sort((p, q) => q.score - p.score)) {
    if (out.length >= most) break
    if (
      out.every((o) => {
        const { metres, degrees } = apart(o.move, m.move, centre)
        return metres > near || degrees > turned
      })
    )
      out.push(m)
  }
  return out
}

const numbered = (s: Surface, size: number, axes: number[], ids = new Map<string, number>()) =>
  Int32Array.from({ length: s.count }, (_, i) => {
    const key = axes.map((k) => Math.floor(s.at[3 * i + k] / size)).join()
    const id = ids.get(key) ?? ids.size
    ids.set(key, id)
    return id
  })

function sideOf(reading: Reading, keep: (i: number) => boolean): Side {
  const s = reading.middle
  const sample = spaced(
    indices(s.count, () => true),
    6000,
  )
  return {
    reading,
    blocks: numbered(s, blockSize, [0, 1, 2]),
    sample,
    quick: spaced(
      indices(s.count, (i) => keep(i) && s.edge[i] > 0.2).concat(
        indices(s.count, (i) => keep(i) && s.edge[i] <= 0.2 && i % 4 === 0),
      ),
      1500,
    ),
    weight: Float32Array.from(sample, (i) => 0.15 + s.edge[i]),
  }
}

const likely = 0.85

function weigh(modes: Mode[], sides: [Side, Side]) {
  const rates = sides.map((side, at) => {
    const rate = new Float32Array(side.sample.length)
    for (let k = 0; k < rate.length; k++) {
      let [met, seen] = [0.5, 1.5]
      for (const m of modes) {
        const s = m.states[at][k]
        if (!s) continue
        seen++
        if (s > 0) met++
      }
      rate[k] = Math.min(0.8, Math.max(0.03, met / seen))
    }
    return rate
  })
  return modes.map((m) => sides.map((side, at) => tally(m.states[at], side, rates[at])))
}

function tally(states: Int8Array, side: Side, rate: Float32Array) {
  const found = new Map<number, { sum: number; weight: number; agree: number; conflict: number }>()
  for (let k = 0; k < states.length; k++) {
    if (!states[k]) continue
    const block = side.blocks[side.sample[k]]
    let b = found.get(block)
    if (!b) {
      b = { sum: 0, weight: 0, agree: 0, conflict: 0 }
      found.set(block, b)
    }
    const w = side.weight[k]
    b.weight += w
    b.sum += w * (states[k] > 0 ? Math.log(likely / rate[k]) : Math.log((1 - likely) / (1 - rate[k])))
    if (states[k] > 0) b.agree += w
    else b.conflict += w
  }
  let total = 0
  let [agree, conflict] = [0, 0]
  for (const b of found.values()) {
    total += (b.sum / b.weight) * Math.min(1, b.weight / 2)
    agree += b.agree
    conflict += b.conflict
  }
  return { total, agree, conflict }
}

function eigen(input: number[][]) {
  const m = input.map((row) => [...row])
  for (let sweep = 0; sweep < 24; sweep++)
    for (const [p, q, r] of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 2, 0],
    ]) {
      if (Math.abs(m[p][q]) < 1e-15) continue
      const angle = 0.5 * Math.atan2(2 * m[p][q], m[q][q] - m[p][p])
      const [c, s] = [Math.cos(angle), Math.sin(angle)]
      const [pp, qq, pq, pr, qr] = [m[p][p], m[q][q], m[p][q], m[p][r], m[q][r]]
      m[p][p] = c * c * pp - 2 * c * s * pq + s * s * qq
      m[q][q] = s * s * pp + 2 * c * s * pq + c * c * qq
      m[p][q] = m[q][p] = 0
      m[p][r] = m[r][p] = c * pr - s * qr
      m[q][r] = m[r][q] = s * pr + c * qr
    }
  return [m[0][0], m[1][1], m[2][2]].sort((p, q) => p - q)
}

function inverse(m: number[][]) {
  const columns = m.map((_, i) =>
    solve(
      m,
      m.map((__, j) => (i === j ? 1 : 0)),
    ),
  )
  return columns.some((c) => !c) ? null : m.map((_, r) => (columns as number[][]).map((c) => c[r]))
}

type Spread = { metres: number; degrees: number; tilt: number }

function spreadOf(found: Fitted): Spread | null {
  const cover = inverse(found.stiffness)
  const n = found.pulls.size
  const freedom = found.stiffness.length
  if (!cover || n < 3) return null
  const variance = new Array<number>(freedom).fill(0)
  for (const pull of found.pulls.values())
    for (let a = 0; a < freedom; a++) {
      let step = 0
      for (let b = 0; b < freedom; b++) step += cover[a][b] * pull[b]
      variance[a] += step * step
    }
  const small = n / (n - 1)
  const own = (a: number) => variance[a] * small + cover[a][a]
  return {
    metres: Math.sqrt(own(0) + own(1) + own(2)),
    degrees: (Math.sqrt(own(3)) * 180) / Math.PI,
    tilt: freedom > 4 ? (Math.sqrt(own(4) + own(5)) * 180) / Math.PI : 0,
  }
}

type Spot = { at: Vec; offset: number; weakest: number; agree: number; conflict: number; held: boolean }

const firm = 0.008

type Contested = { at: number[]; seenIn: 'from' | 'to' }
type Survey = {
  modes: { move: Move; evidence: number; conflict: number }[]
  move: Move
  pivot: Vec
  spread: Spread | null
  spots: Spot[]
  shared: { from: number; to: number }
  tilt: { degrees: number; spread: number; used: boolean } | null
  against: { heldOut: number; fit: number }
  frames: { from: number[]; to: number[] }
  contested: Contested[]
}

function contested(side: Side, states: Int8Array, place: (p: Vec) => Vec, seenIn: Contested['seenIn']) {
  const { middle: s } = side.reading
  const found = new Map<number, { agree: number; against: number[] }>()
  states.forEach((state, k) => {
    if (!state) return
    const i = side.sample[k]
    const own = found.get(side.blocks[i]) ?? { agree: 0, against: [] }
    found.set(side.blocks[i], own)
    if (state > 0) own.agree++
    else own.against.push(i)
  })
  return [...found.values()]
    .filter((b) => b.against.length >= 6 && b.against.length > b.agree)
    .sort((p, q) => q.against.length - p.against.length)
    .reduce((list: Contested[], b) => {
      const at = place(middlePoint(s, b.against))
      if (list.length < 8 && list.every((o) => Math.hypot(...o.at.map((v, k) => v - at[k])) > blockSize))
        list.push({ at, seenIn })
      return list
    }, [])
}

function survey(a: Reading, b: Reading): Survey | null {
  const s = b.middle
  const ids = new Map<string, number>()
  const columnsOf = (level: Surface) => numbered(level, columnSize, [0, 2], ids)
  const columns = columnsOf(s)
  const mass = new Map<number, number>()
  for (let i = 0; i < s.count; i++) mass.set(columns[i], (mass.get(columns[i]) ?? 0) + s.edge[i])
  const ranked = [...mass].sort((p, q) => q[1] - p[1] || p[0] - q[0])
  const held = new Set(ranked.filter((_, i) => i % 3 === 1).map(([id]) => id))
  const fitting = (i: number) => !held.has(columns[i])
  const sides: [Side, Side] = [sideOf(b, fitting), sideOf(a, () => true)]
  const centre = middlePoint(s, sides[0].quick)
  const quickScore = (move: Move) => {
    let score = 0
    const ways: [Side, Reading, Move][] = [
      [sides[0], a, move],
      [sides[1], b, back(move)],
    ]
    const cast = tint(s, sides[0].quick, move, a.coarse)
    for (const [side, target, m] of ways) {
      const states = judge(
        side.reading.middle,
        side.quick,
        m,
        target,
        true,
        target === a ? cast : (cast.map((v) => -v) as Vec),
      )
      for (let k = 0; k < states.length; k++) {
        const w = 0.15 + side.reading.middle.edge[side.quick[k]]
        score += states[k] > 0 ? w : states[k] < 0 ? -0.6 * w : 0
      }
    }
    return score
  }
  const proposals = propose(a, b, fitting)
  const rough = proposals.map((p): Mode => {
    const move = start(p.yaw, p.x, p.y, p.z)
    return {
      move,
      score: quickScore(move),
      states: [new Int8Array(0), new Int8Array(0)],
      gain: [0, 0, 0],
      evidence: 0,
    }
  })
  const leader = rough.reduce<Mode | null>((top, m) => (!top || m.score > top.score ? m : top), null)
  if (leader)
    for (const move of comb(a, b, sides[0].quick, centre, leader.move[13]))
      rough.push({
        move,
        score: quickScore(move),
        states: [new Int8Array(0), new Int8Array(0)],
        gain: [0, 0, 0],
        evidence: 0,
      })
  const wide = columnsOf(b.coarse)
  const wideList = spaced(
    indices(b.coarse.count, (i) => !held.has(wide[i])),
    1200,
  )
  const midList = spaced(indices(s.count, fitting), 4000)
  const shortList = spaced([...midList], 2000)
  const refined: Mode[] = []
  for (const m of distinct(rough, centre, 120, 0.12, 4)) {
    const pivot = apply(m.move, ...centre)
    const first = fit(b.coarse, wideList, a.coarse, m.move, { rounds: 8, freedom: 4, pivot })
    const second = first && fit(s, shortList, a.middle, first.move, { rounds: 8, freedom: 4, pivot })
    if (second) refined.push({ ...m, move: second.move, gain: second.gain, score: quickScore(second.move) })
  }
  const modes = distinct(refined, centre, 40)
  if (!modes.length) return null
  for (const m of modes) {
    const opposite = m.gain.map((v) => -v) as Vec
    m.states = [
      judge(s, sides[0].sample, m.move, a, false, m.gain),
      judge(a.middle, sides[1].sample, back(m.move), b, false, opposite),
    ]
  }
  const tallies = weigh(modes, sides)
  const order = modes
    .map((mode, i) => ({
      mode,
      tallies: tallies[i],
      evidence: (tallies[i][0].total + tallies[i][1].total) / 2,
    }))
    .sort((p, q) => q.evidence - p.evidence)
  const best = order[0]
  const near = best.mode.states[0].reduce((list, state, k) => {
    if (state > 0) list.push(sides[0].sample[k])
    return list
  }, [] as number[])
  const pivot = apply(best.mode.move, ...middlePoint(s, near.length ? near : sides[0].quick))
  const fineColumns = columnsOf(b.fine)
  const keep = new Set(near.map((i) => columns[i]))
  const fineList = spaced(
    indices(b.fine.count, (i) => !held.has(fineColumns[i]) && keep.has(fineColumns[i])),
    14000,
  )
  const close = (from: Move, freedom: 4 | 6) => {
    const first = fit(s, midList, a.middle, from, { rounds: 6, freedom, pivot })
    return (
      first && fit(b.fine, fineList, a.fine, first.move, { rounds: 10, freedom, pivot, columns: fineColumns })
    )
  }
  const byColumn = new Map<number, number[]>()
  for (let i = 0; i < b.fine.count; i++) {
    if (!keep.has(fineColumns[i])) continue
    const own = byColumn.get(fineColumns[i])
    if (own) own.push(i)
    else byColumn.set(fineColumns[i], [i])
  }
  const standing = new Map<number, [number, number]>()
  best.mode.states[0].forEach((state, k) => {
    if (!state) return
    const column = columns[sides[0].sample[k]]
    const own = standing.get(column) ?? [0, 0]
    own[state > 0 ? 0 : 1] += sides[0].weight[k]
    standing.set(column, own)
  })
  const spotsAt = (move: Move) =>
    [...byColumn].flatMap(([column, list]): Spot[] => {
      const some = spaced(list, 1500)
      const middle = middlePoint(b.fine, some)
      const at = apply(move, ...middle)
      const local = fit(b.fine, some, a.fine, move, { rounds: 8, freedom: 3, pivot: at })
      const [agree, conflict] = standing.get(column) ?? [0, 0]
      if (!local) return []
      const moved = apply(local.move, ...middle)
      const least = eigen(local.stiffness)[0]
      return [
        {
          at,
          offset: Math.hypot(...moved.map((v, k) => v - at[k])),
          weakest: least > 0 ? 1 / Math.sqrt(least) : Infinity,
          agree,
          conflict,
          held: held.has(column),
        },
      ]
    })
  const level = close(best.mode.move, 4)
  if (!level) return null
  let chosen = level
  let spots = spotsAt(level.move)
  let tilt: Survey['tilt'] = null
  const tilted = close(best.mode.move, 6)
  const tiltedSpread = tilted && spreadOf(tilted)
  if (tilted && tiltedSpread) {
    const degrees = (Math.acos(Math.min(1, tilted.move[5])) * 180) / Math.PI
    const again = spotsAt(tilted.move)
    const rms = (list: Spot[]) => {
      const own = list.filter((p) => !p.held && p.weakest < firm && p.conflict < p.agree)
      return own.length < 3 ? null : Math.sqrt(own.reduce((n, p) => n + p.offset ** 2, 0) / own.length)
    }
    const [before, after] = [rms(spots), rms(again)]
    const used =
      before !== null &&
      after !== null &&
      degrees > 0.1 &&
      degrees < 3 &&
      degrees > 5 * tiltedSpread.tilt &&
      after < 0.95 * before
    tilt = { degrees, spread: tiltedSpread.tilt, used }
    if (used) {
      chosen = tilted
      spots = again
    }
  }
  const contrary = [...standing]
    .filter(([, [agree, conflict]]) => conflict > agree && conflict > 2)
    .map(([id]) => id)
  const portion = (states: Int8Array) =>
    states.reduce((n, state) => n + Number(state > 0), 0) / Math.max(1, states.length)
  const witnesses = (side: Side, states: Int8Array) => {
    const surface = side.reading.middle
    return side.reading.views
      .map((view) => {
        let n = 0
        for (let k = 0; k < states.length; k += 2)
          if (states[k] > 0) {
            const i = side.sample[k]
            n += meets(view, surface.at[3 * i], surface.at[3 * i + 1], surface.at[3 * i + 2]) * side.weight[k]
          }
        return { index: view.index, n }
      })
      .sort((p, q) => q.n - p.n)
      .slice(0, 3)
      .filter((v) => v.n > 0)
      .map((v) => v.index)
  }
  const [mine, theirs] = best.mode.states
  return {
    modes: order.map(({ mode, tallies: [p, q], evidence }) => ({
      move: mode.move,
      evidence,
      conflict: (p.conflict + q.conflict) / Math.max(1e-9, p.agree + q.agree + p.conflict + q.conflict),
    })),
    move: chosen.move,
    pivot,
    spread: spreadOf(chosen),
    spots,
    shared: { from: portion(mine), to: portion(theirs) },
    tilt,
    against: {
      heldOut: contrary.filter((column) => held.has(column)).length,
      fit: contrary.filter((column) => !held.has(column)).length,
    },
    frames: { from: witnesses(sides[0], mine), to: witnesses(sides[1], theirs) },
    contested: [
      ...contested(sides[0], mine, (p) => apply(chosen.move, ...p), 'from'),
      ...contested(sides[1], theirs, (p) => p, 'to'),
    ],
  }
}

export const alignMethod = 'kumo-align/1'
const leastEvidence = 45
const mostConflict = 0.12
const leastPlaces = 4
const leastHeld = 2
const mostHeldMetres = 0.07

type Sampled = { recordingId: string; frames: number; ofFrames: number; samples: number; limited: boolean }
export type Candidate = { transform: number[]; yawDegrees: number; evidence: number; conflictShare: number }
export type Alignment = {
  method: string
  from: string
  to: string
  transform: number[]
  yawDegrees: number
  uncertainty: { metresAtPivot: number; degrees: number; pivot: number[] }
  residual: Record<
    'heldOut' | 'fit',
    { places: number; disagreeing: number; medianMetres: number; worstMetres: number }
  >
  places: number
  overlap: { ofFrom: number; ofTo: number }
  tilt: { degrees: number; corrected: boolean }
  disagreeing: Contested[]
  runnerUp: (Candidate & { metresApart: number }) | null
  evidence: number
  conflictShare: number
  frames: { from: number[]; to: number[] }
  sampled: { from: Sampled; to: Sampled }
}

const round = (n: number, digits = 4) => Number(n.toFixed(digits)) || 0
const sampledOf = (r: Reading): Sampled => ({
  recordingId: r.recordingId,
  frames: r.views.length,
  ofFrames: r.frames,
  samples: r.samples,
  limited: r.limited,
})
const headingOf = (m: Move) => round((Math.atan2(m[8] - m[2], m[0] + m[10]) * 180) / Math.PI, 3)
const candidateOf = (mode: Survey['modes'][number]): Candidate => ({
  transform: rigid(mode.move),
  yawDegrees: headingOf(mode.move),
  evidence: round(mode.evidence, 1),
  conflictShare: round(mode.conflict, 3),
})

function residual(spots: Spot[], disagreeing: number) {
  const offsets = spots.map((s) => s.offset).sort((p, q) => p - q)
  return {
    places: offsets.length,
    disagreeing,
    medianMetres: round(offsets[offsets.length >> 1] ?? 0),
    worstMetres: round(offsets.at(-1) ?? 0),
  }
}

function doubt(found: Survey, spread: Spread, spots: Spot[]) {
  const { pivot, tilt } = found
  const n = spots.length
  const rms = Math.sqrt(spots.reduce((sum, s) => sum + s.offset ** 2, 0) / n)
  const arm = Math.sqrt(
    spots.reduce((sum, s) => sum + (s.at[0] - pivot[0]) ** 2 + (s.at[2] - pivot[2]) ** 2, 0) / n,
  )
  const each = rms * Math.sqrt(1 / n + 0.1)
  const turn = ((each / Math.max(0.3, arm)) * 180) / Math.PI
  return {
    metresAtPivot: round(3.5 * Math.hypot(each, spread.metres) + 0.004),
    degrees: round(
      2 * Math.hypot(turn, spread.degrees, turn, tilt?.spread ?? 1) +
        0.1 +
        (tilt && !tilt.used ? Math.min(1, tilt.degrees) : 0),
      3,
    ),
    pivot: pivot.map((v) => round(v)),
  }
}

function telling(a: Reading, first: Move, second: Move, near: Vec) {
  const s = a.middle
  const list = spaced(
    indices(s.count, (i) => s.edge[i] > 0.35),
    3000,
  )
  const states = judge(s, list, joined(second, back(first)), a, false, [0, 0, 0])
  const columns = numbered(s, blockSize, [0, 2])
  const found = new Map<number, number[]>()
  list.forEach((i, k) => {
    if (states[k] >= 0) return
    const own = found.get(columns[i])
    if (own) own.push(i)
    else found.set(columns[i], [i])
  })
  const spots = [...found.values()]
    .filter((own) => own.length >= 6)
    .map((own) => {
      const at = middlePoint(s, own)
      return { at, metres: Math.hypot(at[0] - near[0], at[2] - near[2]) }
    })
    .sort((p, q) => p.metres - q.metres)
  for (const { at, metres } of spots) {
    const view = a.views.find((v) => meets(v, ...at) > 0)
    if (view) return { frame: view.index, at: at.map((v) => round(v, 2)), metresAway: round(metres, 1) }
  }
  return null
}

const joined = (p: Move, q: Move): Move =>
  [0, 4, 8]
    .flatMap((k) => [...rotate(p, q[k], q[k + 1], q[k + 2]), 0])
    .concat([...apply(p, q[12], q[13], q[14]), 1])

const doorway =
  'Film from the doorway so both rooms are in one shot, or start the next recording in the room already scanned and walk through.'

export function alignRecordings(from: Reading, to: Reading): Alignment {
  if (from.recordingId === to.recordingId)
    throw new Refusal(
      'same_recording',
      'Both names are the same recording. Give two recordings of the place.',
      'request',
    )
  const sampled = { from: sampledOf(from), to: sampledOf(to) }
  const found = survey(to, from)
  const best = found?.modes[0]
  if (!found || !best || best.conflict > mostConflict || best.evidence < 6)
    throw refuse(
      'no_overlap',
      `Kumo found no way to place one recording against the other that both agree with, so they stay apart. ${doorway}`,
      { nextView: doorway, sampled },
    )
  const { pivot, spots } = found
  const apartFrom = (m: Survey['modes'][number]) => apart(best.move, m.move, apply(back(best.move), ...pivot))
  const rivals = found.modes
    .slice(1)
    .filter(
      (m) =>
        (m.conflict <= 0.2 &&
          (m.evidence >= 0.6 * best.evidence ||
            (best.evidence - m.evidence < 20 && m.evidence > 0.5 * best.evidence))) ||
        (m.conflict <= 0.08 && m.evidence >= 0.35 * best.evidence),
    )
  if (rivals.length) {
    const { metres, degrees } = apartFrom(rivals[0])
    const look = telling(to, best.move, rivals[0].move, pivot)
    const nextView = look
      ? `Film this part again and keep moving until the same recording also shows what is ${look.metresAway} m away, seen in frame ${look.frame} of the other recording. Only one of the places has it.`
      : 'Film this part again from further back, so the same recording also shows a doorway, a corner or furniture that is at only one of the places.'
    throw refuse(
      'ambiguous_alignment',
      `This recording fits ${rivals.length + 1} places in the other about equally well. The two likeliest are ${round(metres, 2)} m and ${round(degrees, 0)} degrees apart. Kumo will not choose. ${nextView}`,
      {
        nextView,
        look,
        candidates: [
          candidateOf(best),
          ...rivals.slice(0, 4).map((m) => {
            const gap = apartFrom(m)
            return {
              ...candidateOf(m),
              metresApart: round(gap.metres, 2),
              degreesApart: round(gap.degrees, 1),
            }
          }),
        ],
        sampled,
      },
    )
  }
  const sharp = spots.filter((s) => s.weakest < firm)
  const agreeing = sharp.filter((s) => s.conflict <= s.agree)
  const heldOut = agreeing.filter((s) => s.held)
  const residuals = {
    heldOut: residual(heldOut, found.against.heldOut),
    fit: residual(
      agreeing.filter((s) => !s.held),
      found.against.fit,
    ),
  }
  if (
    !found.spread ||
    best.evidence < leastEvidence ||
    agreeing.length < leastPlaces ||
    heldOut.length < leastHeld ||
    found.against.heldOut > heldOut.length ||
    residuals.heldOut.medianMetres > mostHeldMetres
  ) {
    const nextView =
      'Walk slowly past the part both recordings share, one to three metres away, so furniture, pictures and corners there are filmed from more than one side.'
    throw refuse(
      'weak_overlap',
      `The recordings may meet, but only ${agreeing.length} separate places support it and ${heldOut.length} of those were kept aside to check it. That is too little to rely on. ${nextView}`,
      { nextView, candidates: [candidateOf(best)], residual: residuals, places: agreeing.length, sampled },
    )
  }
  const runnerUp = found.modes[1]
  return {
    method: alignMethod,
    from: from.recordingId,
    to: to.recordingId,
    transform: rigid(found.move),
    yawDegrees: headingOf(found.move),
    uncertainty: doubt(found, found.spread, agreeing),
    residual: residuals,
    places: agreeing.length,
    overlap: { ofFrom: round(found.shared.from, 3), ofTo: round(found.shared.to, 3) },
    tilt: { degrees: round(found.tilt?.degrees ?? 0, 3), corrected: !!found.tilt?.used },
    disagreeing: found.contested.map(({ at, seenIn }) => ({ at: at.map((v) => round(v, 2)), seenIn })),
    runnerUp: runnerUp
      ? { ...candidateOf(runnerUp), metresApart: round(apartFrom(runnerUp).metres, 2) }
      : null,
    evidence: round(best.evidence, 1),
    conflictShare: round(best.conflict, 3),
    frames: found.frames,
    sampled,
  }
}

type Mapped = ReturnType<typeof mapSpace>

export function requirePlaced(target: Mapped): asserts target is Extract<Mapped, { known: true }> {
  if (!target.known)
    throw refuse(
      'unknown_alignment',
      `The recording to align to has no place in the place frame yet. ${target.message} If it should set the frame, run ./kumo places map-space PLACE RECORDING --yaw 0 --within-metres 0 --within-degrees 0 --by stated --evidence "This scan sets the place frame", then try again.`,
    )
}

type Trail = { recordingId: string; space: { current: boolean; evidence: string }[] }

export function requireUncircular(from: string, to: string, recordings: Trail[]) {
  const met = new Set<string>()
  const waiting = [to]
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (id === from)
      throw refuse(
        'circular_alignment',
        'The recording to align to was itself placed by aligning it to this one, so saving this would rest each on the other. Nothing was changed. Correct the other recording instead, or align this one to a recording that was placed without it.',
      )
    if (met.has(id)) continue
    met.add(id)
    for (const { current, evidence } of recordings.find((r) => r.recordingId === id)?.space ?? []) {
      const parent = /^kumo-align\/\d+ against ([\w-]+),/.exec(evidence)?.[1]
      if (current && parent) waiting.push(parent)
    }
  }
}

export function inPlace(found: Alignment, target: Mapped) {
  requirePlaced(target)
  const { metresAtPivot, degrees, pivot } = target.uncertainty
  const { uncertainty, residual: checked, frames } = found
  const centre = apply(target.transform, ...(uncertainty.pivot as Vec))
  const own = { uncertaintyMetres: metresAtPivot, uncertaintyDegrees: degrees, pivot }
  const list = (frames: number[]) => frames.join(' ')
  return {
    transform: rigid(joined(target.transform, found.transform)),
    pivot: centre.map((v) => round(v)),
    uncertaintyMetres: added(reach(own, centre), uncertainty.metresAtPivot),
    uncertaintyDegrees: added(degrees, uncertainty.degrees),
    evidence: `${found.method} against ${found.to}, mapping ${target.mapping}. Held-out residual ${checked.heldOut.medianMetres} m median, ${checked.heldOut.worstMetres} m worst at ${checked.heldOut.places} places. Fit residual ${checked.fit.medianMetres} m at ${checked.fit.places} places. Clearest frames ${list(frames.from)} here and ${list(frames.to)} there. ${found.sampled.from.frames} and ${found.sampled.to.frames} frames used.`,
  }
}
