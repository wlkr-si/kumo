import { cells, surfaceGrid } from './surfacegrid.ts'
import type { Frame, Scan } from './capture.ts'
import { type ColourFrame, depthFrame, isPose, isWalk, splitWalk, walkFrames } from './walkframes.ts'
import { registerWalks, type WalkEvidence } from './registration.ts'
import { locatePass } from './pass.ts'
import { added, type mapSpace, reach, restsOn, rigid, type SpaceVersion } from './places.ts'
import { Refusal } from './recording.ts'
import {
  type Against,
  compareHeights,
  compareShells,
  findShell,
  fixedIn,
  furnitureIn,
  mostDrift,
  type Heights,
  type Shell,
  type Verdict,
} from './shell.ts'

const mostFrames = 96
const depthColumns = 160
const nearest = 0.15
const farthest = 5
const fine = 0.025
const middle = 0.05
const coarse = 0.1
const fairAngle = 0.25
const logChannel = Float64Array.from({ length: 256 }, (_, i) => Math.log(12 + i))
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
type Surface = ReturnType<typeof surfaceGrid> & {
  size: number
  count: number
  at: Float32Array
  normal: Float32Array
  tone: Float32Array
  slope: Float32Array
  edge: Float32Array
  trust: Float32Array
}
type Room = { low: Vec; size: number; shape: Vec; free: Uint8Array }
export type Reading = {
  recordingId: string
  frames: number
  views: View[]
  sightline: (x: number, y: number, z: number) => number
  samples: number
  limited: boolean
  fine: Surface
  middle: Surface
  coarse: Surface
  level: Surface
  room: Room
  shell: Shell
  fixed: Record<'fine' | 'middle' | 'coarse', Uint8Array>
  furniture: Uint8Array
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
      n++
    }
    const positions = at.slice(0, 3 * n)
    const surface = {
      size,
      count: n,
      at: positions,
      normal: normal.slice(0, 3 * n),
      tone: tone.slice(0, 3 * n),
      slope: new Float32Array(3 * n),
      edge: new Float32Array(n),
      trust: trust.slice(0, n),
      ...surfaceGrid(positions, size, size >= middle),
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
  const nearby = new Int32Array(27)
  const { size, at, normal, tone, slope, edge } = s
  for (let i = 0; i < s.count; i++) {
    const [px, py, pz] = [at[3 * i], at[3 * i + 1], at[3 * i + 2]]
    const [nx, ny, nz] = [normal[3 * i], normal[3 * i + 1], normal[3 * i + 2]]
    const [cx, cy, cz] = [Math.floor(px / size), Math.floor(py / size), Math.floor(pz / size)]
    let [xx, xy, xz, yy, yz, zz, bx, by, bz, bend, shade, met] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    const count = s.near(cx, cy, cz, nearby)
    for (let p = 0; p < count; p++) {
      const j = nearby[p]
      if (j === i) continue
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

function spread(frames: Pick<Frame, 'pose'>[]) {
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

export async function readForAlignment(scan: Scan, recordingId: string, includePass = true) {
  const long = isWalk(scan)
  const indices = long ? [] : spread(scan.frames)
  const pass =
    includePass && indices.length >= 24 && new Set(indices).size === indices.length ? indices : undefined
  const sampled =
    long || pass ? await walkFrames(scan, { choose: spread, columns: depthColumns, pass }) : null
  const views = sampled?.room ?? []
  if (!sampled)
    for (const index of indices) {
      const stride = Math.max(1, Math.round(scan.frames[index].width / depthColumns))
      views.push(await depthFrame(scan, index, { held: false, step: stride }))
    }
  if (!views.length)
    throw refuse(
      'no_recording_frame',
      'This recording has no depth frames with a usable camera pose, so it has no frame to align. Scan the place with a LiDAR iPhone.',
      { recordingId },
    )
  const frames = scan.frames.length
  let room: Reading | undefined
  const read = () => sampled && splitWalk(recordingId, frames, sampled.frames, sampled.extra, scan.frames)
  let checked: ReturnType<typeof read>
  return {
    recordingId,
    walk: long ? read() : null,
    pass: () => {
      if (!pass) return null
      checked ??= read()
      return checked
    },
    room: () => {
      if (!room) {
        room = readRoom(recordingId, frames, views)
        views.length = 0
      }
      return room
    },
  }
}

export type Prepared = Awaited<ReturnType<typeof readForAlignment>>

function readRoom(recordingId: string, frames: number, chosen: ColourFrame[]): Reading {
  const available = chosen.reduce((sum, f) => sum + f.depth.length, 0)
  const cloud = gather(
    fine,
    Math.min(mostSurfels, chosen.length * depthColumns * depthColumns, Math.max(1, available)),
  )
  const flat = gather(coarse, mostSurfels / 8)
  const views: View[] = []
  let samples = 0
  for (const f of chosen) {
    const { index, rgba, width, height, depth, lens } = f
    const points = new Float32Array(width * height * 3)
    const tones = new Float32Array(width * height * 3)
    const pose = Float64Array.from(f.pose)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const i = y * width + x
        const d = depth[i]
        if (!d) continue
        points.set(apply(pose, ((x - lens[2]) * d) / lens[0], ((lens[3] - y) * d) / lens[1], -d), 3 * i)
        const r = logChannel[rgba[4 * i]],
          g = logChannel[rgba[4 * i + 1]],
          b = logChannel[rgba[4 * i + 2]]
        tones[3 * i] = (r + g + b) / 3
        tones[3 * i + 1] = r - g
        tones[3 * i + 2] = b - g
      }
    const facing = normals(points, depth, width, height, pose)
    for (let i = 0; i < depth.length; i++) {
      if (!facing[3 * i] && !facing[3 * i + 1] && !facing[3 * i + 2]) continue
      const sure = 1 / (1 + (depth[i] / 2.5) ** 4)
      cloud.put(points, facing, tones, 3 * i, sure)
      if (Math.abs(facing[3 * i + 1]) > 0.8) {
        const y = points[3 * i + 1] - pose[13]
        if (Math.abs(y) > fairAngle * Math.hypot(points[3 * i] - pose[12], y, points[3 * i + 2] - pose[14]))
          flat.put(points, facing, tones, 3 * i, sure)
      }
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
  const sightline = byPosition(views)
  const shell = findShell(next, (at) => sightline(...at))
  const fixed = { fine: fixedIn(surface, shell), middle: fixedIn(next, shell), coarse: fixedIn(wide, shell) }
  return {
    recordingId,
    frames,
    views,
    sightline,
    samples,
    limited: cloud.limited(),
    fine: surface,
    middle: next,
    coarse: wide,
    level: flat.finish(0.8, 1),
    room: carve(views, wide),
    shell,
    furniture: furnitureIn(next, shell, fixed.middle),
    fixed,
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
  const steps: number[] = [],
    lengths: number[] = []
  for (let b = -reach; b <= reach; b++)
    for (let a = -reach; a <= reach; a++)
      if (a || b) {
        steps.push(b * width + a)
        lengths.push(Math.hypot(a, b))
      }
  for (let y = reach; y < height - reach; y++)
    for (let x = reach; x < width - reach; x++) {
      const i = y * width + x
      const d = depth[i]
      if (!d) continue
      const step = 0.04 + 0.05 * d
      let sound = true
      for (let k = 0; k < steps.length; k++) {
        const other = depth[i + steps[k]]
        if (!other || Math.abs(other - d) > step * lengths[k]) {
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
      const dx = pose[12] - points[3 * i],
        dy = pose[13] - points[3 * i + 1],
        dz = pose[14] - points[3 * i + 2]
      const toward = (n[0] * dx + n[1] * dy + n[2] * dz) / Math.hypot(dx, dy, dz)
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
  const target = n >> 1
  for (let i = 0; i < n; i++)
    if (!Number.isFinite(values[i]) || Object.is(values[i], -0)) return values.subarray(0, n).sort()[target]
  let lo = 0,
    hi = n - 1
  let budget = 4 * n
  while (hi - lo > 18 && budget > hi - lo) {
    budget -= hi - lo
    const mid = (lo + hi) >> 1
    const pivot = values[mid]
    let a = lo,
      b = hi
    while (a <= b) {
      while (values[a] < pivot) a++
      while (values[b] > pivot) b--
      if (a > b) break
      const temp = values[a]
      values[a++] = values[b]
      values[b--] = temp
    }
    if (target <= b) hi = b
    else if (target >= a) lo = a
    else return values[target]
  }
  values.subarray(lo, hi + 1).sort()
  return values[target]
}

type FitOptions = { rounds: number; freedom: 3 | 4 | 6; pivot: Vec; columns?: Int32Array; only?: Uint8Array }

function fit(
  source: Surface,
  list: Int32Array,
  target: Surface,
  from: Move,
  options: FitOptions,
): Fitted | null {
  const { rounds, freedom, pivot, columns, only } = options
  const reach = target.size * 1.5
  const n = list.length
  const nearby = new Int32Array(27)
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
      const best = closest(target, x, y, z, nx, ny, nz, reach, nearby, only)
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
  nearby: Int32Array,
  only?: Uint8Array,
) {
  const { size, at, normal } = s
  const [cx, cy, cz] = [Math.floor(x / size), Math.floor(y / size), Math.floor(z / size)]
  let best = -1
  let least = reach * reach
  const count = s.near(cx, cy, cz, nearby)
  for (let p = 0; p < count; p++) {
    const j = nearby[p]
    if (only && !only[j]) continue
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

function byPosition(views: View[]) {
  const spans = views.map(({ pose, width, height, lens }) => {
    const edge = (k: number) =>
      0.25 * (Math.abs(pose[k]) + Math.abs(pose[k + 1]) + Math.abs(pose[k + 2])) + 1e-7
    return {
      rx: edge(0),
      ry: edge(4),
      rz: edge(8),
      u: Math.max(Math.abs(lens[2]), Math.abs(width - lens[2])) / Math.abs(lens[0]),
      v: Math.max(Math.abs(lens[3]), Math.abs(height - lens[3])) / Math.abs(lens[1]),
    }
  })
  const seen = new Map<number, View[]>()
  return (x: number, y: number, z: number) => {
    const a = Math.floor(2 * x),
      b = Math.floor(2 * y),
      c = Math.floor(2 * z)
    if (Math.max(Math.abs(a), Math.abs(b), Math.abs(c)) >= 32768) return look(views, x, y, z)
    const key = (a * 65536 + b) * 65536 + c
    let possible = seen.get(key)
    if (!possible) {
      if (seen.size >= 16384) return look(views, x, y, z)
      possible = views.filter(({ pose: m }, i) => {
        const dx = a / 2 + 0.25 - m[12],
          dy = b / 2 + 0.25 - m[13],
          dz = c / 2 + 0.25 - m[14]
        const { rx, ry, rz, u, v } = spans[i]
        const depth = -(m[8] * dx + m[9] * dy + m[10] * dz)
        if (depth + rz < nearest || depth - rz > farthest) return false
        if (Math.abs(m[0] * dx + m[1] * dy + m[2] * dz) > rx + u * (depth + rz)) return false
        return Math.abs(m[4] * dx + m[5] * dy + m[6] * dz) <= ry + v * (depth + rz)
      })
      seen.set(key, possible)
    }
    return look(possible, x, y, z)
  }
}

function look(views: View[], x: number, y: number, z: number) {
  let through = 0
  let met = 0
  for (const view of views) {
    const found = meets(view, x, y, z)
    if (found < 0) through++
    else if (found > 0) met++
  }
  return through > met ? -1 : met ? 1 : 0
}

const sure = { behind: 0.1, growth: 0.02, facing: 0.3, near: 3.5, drift: 0.03, gaps: 0.25 }

function seenClear(views: View[], [x, y, z]: Vec, [nx, ny, nz]: Vec, rule = sure) {
  let [through, met] = [0, 0]
  for (const { pose, width, height, lens, depth } of views) {
    const [dx, dy, dz] = [x - pose[12], y - pose[13], z - pose[14]]
    const ahead = -(pose[8] * dx + pose[9] * dy + pose[10] * dz)
    if (ahead < nearest || ahead > farthest) continue
    const u = Math.round(lens[2] + (lens[0] * (pose[0] * dx + pose[1] * dy + pose[2] * dz)) / ahead)
    const v = Math.round(lens[3] - (lens[1] * (pose[4] * dx + pose[5] * dy + pose[6] * dz)) / ahead)
    if (u < 1 || v < 1 || u >= width - 1 || v >= height - 1) continue
    const lean = Math.abs(dx * nx + dy * ny + dz * nz) / ahead
    const facing = (lean * ahead) / Math.hypot(dx, dy, dz)
    const least = rule.behind + rule.growth * ahead
    const middle = depth[v * width + u]
    if (!middle) continue
    if (middle >= ahead - 0.08 - 0.03 * ahead && (middle - ahead) * lean <= least) {
      met++
      continue
    }
    if (middle < ahead || ahead > rule.near || facing < rule.facing) continue
    const reach = Math.min(5, 1 + Math.ceil((rule.drift * lens[0]) / ahead))
    let [seen, lost, first] = [0, 0, Infinity]
    for (let b = Math.max(0, v - reach); b <= Math.min(height - 1, v + reach); b++)
      for (let a = Math.max(0, u - reach); a <= Math.min(width - 1, u + reach); a++) {
        const d = depth[b * width + a]
        seen++
        if (d) first = Math.min(first, d)
        else lost++
      }
    if (lost <= rule.gaps * seen && (first - ahead) * lean > least) through++
  }
  return through > met
}

function probes(source: Surface, list: Int32Array) {
  return {
    source,
    list,
    turn: new Float64Array(6 * list.length),
    states: new Int8Array(list.length),
    nearby: new Int32Array(27),
  }
}

type Probes = ReturnType<typeof probes>

function rotated(probe: Probes, m: Move) {
  const { source, list, turn } = probe
  for (let k = 0; k < list.length; k++) {
    const i = 3 * list[k],
      p = 6 * k
    for (let j = 0; j < 3; j++) {
      turn[p + j] = m[j] * source.at[i] + m[j + 4] * source.at[i + 1] + m[j + 8] * source.at[i + 2]
      turn[p + 3 + j] =
        m[j] * source.normal[i] + m[j + 4] * source.normal[i + 1] + m[j + 8] * source.normal[i + 2]
    }
  }
  return probe
}

function judge(source: Surface, list: Int32Array, move: Move, target: Reading, gain: Vec) {
  return compareSamples(rotated(probes(source, list), move), move, target, false, gain)
}

function compareSamples(
  { source, list, turn, states, nearby }: Probes,
  move: Move,
  target: Reading,
  quick: boolean,
  gain: Vec,
) {
  const level = quick ? target.coarse : target.middle
  const { low, size, shape, free } = target.room
  const cell = level.size
  const slack = quick ? 0.08 : 0.04
  const [shadeSlack, hueSlack] = quick ? [0.6, 0.4] : [0.5, 0.35]
  states.fill(0)
  for (let k = 0; k < list.length; k++) {
    const i = list[k]
    const offset = 6 * k
    const x = turn[offset] + move[12],
      y = turn[offset + 1] + move[13],
      z = turn[offset + 2] + move[14]
    const nx = turn[offset + 3],
      ny = turn[offset + 4],
      nz = turn[offset + 5]
    const [cx, cy, cz] = [Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell)]
    let agree = false
    let touching = false
    const count = level.near(cx, cy, cz, nearby, quick)
    for (let p = 0; p < count; p++) {
      const j = nearby[p]
      const [ax, ay, az] = [level.normal[3 * j], level.normal[3 * j + 1], level.normal[3 * j + 2]]
      const off = (x - level.at[3 * j]) * ax + (y - level.at[3 * j + 1]) * ay + (z - level.at[3 * j + 2]) * az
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
    else if (touching) states[k] = quick ? -1 : -2
    else if (quick) {
      const a = Math.floor((x - low[0]) / size)
      const b = Math.floor((y - low[1]) / size)
      const c = Math.floor((z - low[2]) / size)
      if (a >= 0 && b >= 0 && c >= 0 && a < shape[0] && b < shape[1] && c < shape[2])
        states[k] = free[(a * shape[1] + b) * shape[2] + c] > 1 ? -1 : 0
    } else states[k] = Math.min(0, target.sightline(x, y, z))
  }
  return states
}

const spare = [0, 1, 2].map(() => new Float32Array(200))

function tint({ source, list, turn }: Probes, move: Move, level: Surface): Vec {
  const every = Math.max(1, Math.floor(list.length / 200))
  let n = 0
  for (let k = 0; k < list.length && n < 200; k += every) {
    const i = list[k]
    const offset = 6 * k
    const x = turn[offset] + move[12],
      y = turn[offset + 1] + move[13],
      z = turn[offset + 2] + move[14]
    const j = level.find(Math.floor(x / level.size), Math.floor(y / level.size), Math.floor(z / level.size))
    if (j < 0) continue
    const nx = turn[offset + 3],
      ny = turn[offset + 4],
      nz = turn[offset + 5]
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
  const sample = probes(b.middle, list)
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
    rotated(sample, turn)
    const scores = new Float32Array(across * along)
    for (let u = 0; u < across; u++)
      for (let v = 0; v < along; v++) {
        const move = place(u, v)
        const states = compareSamples(sample, move, a, true, tint(sample, move, a.coarse))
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

type Spot = {
  at: Vec
  metres: number
  found: boolean
  held: boolean
}
type Shifted = { at: number[]; metres: number; seenIn: 'from' | 'to' }
type Contested = { at: number[]; seenIn: 'from' | 'to' }
type Survey = {
  modes: {
    move: Move
    evidence: number
    conflict: number
    against: (Against & { seenIn: 'from' | 'to' })[]
  }[]
  move: Move
  pivot: Vec
  spread: Spread | null
  spots: Spot[]
  shift: { metres: number | null; degrees: number; hold: number } | null
  hold: number
  matched: number
  sides: number
  ends: Verdict['ends']
  marks: number
  patches: Record<'from' | 'to', Contradictions>
  nudged: number
  heights: Heights
  wallSpread: number
  conflict: number
  shared: { from: number; to: number }
  tilt: { degrees: number; spread: number; used: boolean } | null
  frames: { from: number[]; to: number[] }
  moved: Shifted[]
  contested: Contested[]
}

const firm = 0.008
const wallLimit = 0.035
const searchReach = 1.2

function holdOf(stiffness: number[][]) {
  const values = eigen(stiffness.slice(0, 3).map((row) => row.slice(0, 3)))
  return values[2] > 0 ? values[0] / values[2] : 0
}

function rich(s: Surface, list: Int32Array) {
  const m = [0, 1, 2].map(() => [0, 0, 0])
  for (const i of list)
    for (let a = 0; a < 3; a++)
      for (let b = 0; b < 3; b++)
        m[a][b] +=
          s.trust[i] *
          (s.normal[3 * i + a] * s.normal[3 * i + b] * 1e4 + s.slope[3 * i + a] * s.slope[3 * i + b] * 1e2)
  const least = eigen(m)[0]
  return least > 0 && 1 / Math.sqrt(least) < firm / 2
}

const shifted = (m: Move, x: number, z: number) => {
  const out = [...m]
  out[12] += x
  out[14] += z
  return out
}

function locate(
  source: Reading,
  list: { middle: Int32Array; fine: Int32Array },
  target: Reading,
  move: Move,
  freedom: 3 | 4,
  gain: Vec,
  reach = searchReach,
) {
  const s = source.middle
  const few = spaced([...list.middle], 250)
  const sample = rotated(probes(s, few), move)
  const pace = 0.08
  const wide = Math.round(reach / pace)
  const tried: { x: number; z: number; far: number; score: number }[] = []
  let most = 0
  for (let u = -wide; u <= wide; u++)
    for (let v = -wide; v <= wide; v++) {
      const [x, z] = [u * pace, v * pace]
      const far = Math.hypot(x, z)
      if (far > reach) continue
      const states = compareSamples(sample, shifted(move, x, z), target, true, gain)
      let score = 0
      for (let k = 0; k < states.length; k++)
        if (states[k]) score += (0.15 + s.edge[few[k]]) * (states[k] > 0 ? 1 : -0.6)
      tried.push({ x, z, far, score })
      most = Math.max(most, score)
    }
  const near = tried.filter((t) => most > 0 && t.score >= 0.9 * most).sort((p, q) => p.far - q.far)[0]
  if (!near) return null
  const middleAt = middlePoint(s, list.middle)
  const from = shifted(move, near.x, near.z)
  const pivot = apply(from, ...middleAt)
  const first = fit(s, list.middle, target.middle, from, { rounds: 10, freedom, pivot })
  const second = first && fit(source.fine, list.fine, target.fine, first.move, { rounds: 10, freedom, pivot })
  const last = second ?? first
  if (!last) return null
  const states = judge(s, list.middle, last.move, target, gain)
  let [agree, conflict] = [0, 0]
  for (const state of states) {
    if (state > 0) agree++
    else if (state < 0) conflict++
  }
  const [p, q] = [apply(move, ...middleAt), apply(last.move, ...middleAt)]
  return {
    move: last.move,
    hold: holdOf(last.stiffness),
    metres: Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]),
    rise: Math.abs(p[1] - q[1]),
    found: agree >= 15 && agree >= 0.6 * (agree + conflict),
  }
}

function objectsIn(reading: Reading) {
  const { middle: s, fixed } = reading
  const group = new Int32Array(s.count).fill(-1)
  const groups: number[][] = []
  for (let first = 0; first < s.count; first++) {
    if (group[first] >= 0 || fixed.middle[first]) continue
    const own = [first]
    group[first] = groups.length
    for (let k = 0; k < own.length; k++) {
      const i = own[k]
      const [x, y, z] = [0, 1, 2].map((c) => Math.floor(s.at[3 * i + c] / s.size))
      for (let a = -1; a <= 1; a++)
        for (let b = -1; b <= 1; b++)
          for (let c = -1; c <= 1; c++) {
            const j = s.find(x + a, y + b, z + c)
            if (j < 0 || group[j] >= 0 || fixed.middle[j]) continue
            group[j] = groups.length
            own.push(j)
          }
    }
    groups.push(own)
  }
  return { group, groups }
}

const mostRise = 0.1

function movedIn(source: Reading, target: Reading, move: Move, gain: Vec) {
  const { group, groups } = objectsIn(source)
  const moved = new Map<number, { at: Vec; metres: number }>()
  const largest = groups
    .map((own, id) => ({ own, id }))
    .filter(({ own }) => own.length >= 40)
    .sort((p, q) => q.own.length - p.own.length)
    .slice(0, 30)
  for (const { own, id } of largest) {
    const list = Int32Array.from(own)
    const found = locate(
      source,
      { middle: spaced(own, 600), fine: finer(source, list) },
      target,
      move,
      3,
      gain,
      0.48,
    )
    if (!found?.found || found.metres < 0.025 || found.rise > mostRise || !rich(source.middle, list)) continue
    const here = judge(source.middle, spaced(own, 600), move, target, gain)
    const [stay, gone] = [here.filter((v) => v > 0).length, here.filter((v) => v < 0).length]
    if (found.metres < 0.08 || stay < 0.7 * (stay + gone))
      moved.set(id, { at: apply(move, ...middlePoint(source.middle, own)), metres: found.metres })
  }
  return { group, groups, moved }
}

function finer(reading: Reading, list: Int32Array) {
  const wanted = new Set(list)
  const { fine: s, middle: m } = reading
  return spaced(
    indices(s.count, (i) =>
      wanted.has(
        m.find(
          Math.floor(s.at[3 * i] / m.size),
          Math.floor(s.at[3 * i + 1] / m.size),
          Math.floor(s.at[3 * i + 2] / m.size),
        ),
      ),
    ),
    1200,
  )
}

type Patch = {
  at: Vec
  area: number
  fixed: number
  through: number
  wide: number
}
type Contradictions = { patches: Patch[]; agreed: number; places: number }

function patchesIn(
  source: Reading,
  target: Reading,
  move: Move,
  gain: Vec,
  keep: (i: number) => boolean,
  place: (p: Vec) => Vec,
  rule = sure,
): Contradictions {
  const { middle: s, fixed } = source
  const list = Int32Array.from(indices(s.count, keep))
  const states = judge(s, list, move, target, gain)
  const wrong = new Map<number, number>()
  let agreed = 0
  const stands = new Map<string, number>()
  list.forEach((i, k) => {
    const at = apply(move, s.at[3 * i], s.at[3 * i + 1], s.at[3 * i + 2])
    if (states[k] > 0 && source.furniture[i]) {
      agreed++
      const key = [Math.floor(at[0] / columnSize), Math.floor(at[2] / columnSize)].join()
      stands.set(key, (stands.get(key) ?? 0) + s.size * s.size)
    }
    if (states[k] >= 0) return
    const facing = rotate(move, s.normal[3 * i], s.normal[3 * i + 1], s.normal[3 * i + 2])
    if (states[k] === -2 || seenClear(target.views, at, facing, rule)) wrong.set(i, states[k])
  })
  const met = new Set<number>()
  const patches: Patch[] = []
  for (const first of wrong.keys()) {
    if (met.has(first)) continue
    const own = [first]
    met.add(first)
    for (let k = 0; k < own.length; k++) {
      const [x, y, z] = [0, 1, 2].map((c) => Math.floor(s.at[3 * own[k] + c] / s.size))
      for (let a = -1; a <= 1; a++)
        for (let b = -1; b <= 1; b++)
          for (let c = -1; c <= 1; c++) {
            const j = s.find(x + a, y + b, z + c)
            if (j < 0 || met.has(j) || !wrong.has(j)) continue
            met.add(j)
            own.push(j)
          }
    }
    if (own.length < 12) continue
    const span = [0, 1, 2].map((c) => {
      const values = own.map((i) => s.at[3 * i + c]).sort((p, q) => p - q)
      return values[values.length - 1] - values[0]
    })
    const share = (test: (i: number) => boolean) => own.filter(test).length / own.length
    patches.push({
      at: place(middlePoint(s, own)),
      area: own.length * s.size * s.size,
      fixed: share((i) => !!fixed.middle[i]),
      through: share((i) => wrong.get(i) === -1),
      wide: Math.max(...span),
    })
  }
  return {
    patches: patches.sort((p, q) => q.area - p.area),
    agreed: agreed * s.size * s.size,
    places: [...stands.values()].filter((area) => area >= leastAgreeing).length,
  }
}

function contested(
  side: Side,
  states: Int8Array,
  skip: (i: number) => boolean,
  place: (p: Vec) => Vec,
  seenIn: Contested['seenIn'],
) {
  const { middle: s } = side.reading
  const found = new Map<number, { agree: number; against: number[] }>()
  states.forEach((state, k) => {
    const i = side.sample[k]
    if (!state || skip(i)) return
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

function beside({ middle: s, shell }: Reading, [x, y, z]: Vec, [ox, oz]: [number, number]) {
  const high = shell.floor !== null && y > shell.floor + 1.6
  for (let step = 0; step <= 8; step++)
    for (const side of step ? [-1, 1] : [1]) {
      if (side > 0 && step > 1 && !high) continue
      const far = side * step * s.size
      const j = s.find(
        Math.floor((x + ox * far) / s.size),
        Math.floor(y / s.size),
        Math.floor((z + oz * far) / s.size),
      )
      if (j < 0 || s.normal[3 * j] * ox + s.normal[3 * j + 2] * oz < 0.9) continue
      return (x - s.at[3 * j]) * ox + (z - s.at[3 * j + 2]) * oz
    }
  return null
}

function marksIn(source: Reading, target: Reading, move: Move, gain: Vec) {
  const { middle: s, fixed } = source
  const list = Int32Array.from(
    indices(s.count, (i) => {
      if (!fixed.middle[i] || Math.abs(s.normal[3 * i + 1]) > 0.3) return false
      if (Math.hypot(s.slope[3 * i], s.slope[3 * i + 1], s.slope[3 * i + 2]) * s.size < 0.08) return false
      const [x, y, z] = [0, 1, 2].map((c) => Math.floor(s.at[3 * i + c] / s.size))
      for (let a = -2; a <= 2; a++)
        for (let b = -2; b <= 2; b++)
          for (let c = -2; c <= 2; c++) {
            const j = s.find(x + a, y + b, z + c)
            if (j >= 0 && !fixed.middle[j]) return false
          }
      return true
    }),
  )
  const states = judge(s, list, move, target, gain)
  const spots: { at: Vec; agree: number; against: number }[] = []
  list.forEach((i, k) => {
    if (!states[k]) return
    const at: Vec = [s.at[3 * i], s.at[3 * i + 1], s.at[3 * i + 2]]
    let own = spots.find((o) => Math.hypot(...o.at.map((v, c) => v - at[c])) < 0.5)
    if (!own) {
      own = { at, agree: 0, against: 0 }
      spots.push(own)
    }
    if (states[k] > 0) own.agree++
    else own.against++
  })
  return spots.filter((o) => o.agree >= 12 && o.agree > 4 * o.against).length
}

function shellsAt(a: Reading, b: Reading, move: Move) {
  const reverse = back(move)
  const ways = [
    { seenIn: 'from' as const, mine: b, theirs: a, m: move, home: (p: Vec) => p },
    { seenIn: 'to' as const, mine: a, theirs: b, m: reverse, home: (p: Vec) => apply(move, ...p) },
  ]
  const [first, second] = ways.map(({ seenIn, mine, theirs, m, home }) => {
    const found = compareShells(
      mine.shell,
      theirs.shell,
      (x, y, z) => apply(m, x, y, z),
      (at) => theirs.sightline(...at),
      (at, out) => beside(theirs, at, out),
      wallLimit,
    )
    return { ...found, against: found.against.map((one) => ({ ...one, at: home(one.at), seenIn })) }
  })
  return {
    matched: Math.min(first.matched, second.matched),
    sides: Math.min(first.sides, second.sides),
    ends: first.ends,
    spread: Math.max(first.spread, second.spread),
    gaps: [...first.gaps, ...second.gaps],
    against: [...first.against, ...second.against].sort((p, q) => q.area - p.area),
  }
}

function survey(a: Reading, b: Reading): Survey | null {
  const s = b.middle
  const ids = new Map<string, number>()
  const columnsOf = (level: Surface) => numbered(level, columnSize, [0, 2], ids)
  const columns = columnsOf(s)
  const held = keptAside(b, columns)
  const fitting = (i: number) => !held.has(columns[i])
  const sides: [Side, Side] = [sideOf(b, fitting), sideOf(a, () => true)]
  const centre = middlePoint(s, sides[0].quick)
  const quick = sides.map((side) => probes(side.reading.middle, side.quick))
  const quickScore = (move: Move) => {
    const reverse = back(move)
    const cast = tint(rotated(quick[0], move), move, a.coarse)
    rotated(quick[1], reverse)
    let score = 0
    for (const [i, side] of sides.entries()) {
      const states =
        i === 0
          ? compareSamples(quick[0], move, a, true, cast)
          : compareSamples(quick[1], reverse, b, true, opposite(cast))
      for (let k = 0; k < states.length; k++) {
        const w = 0.15 + side.reading.middle.edge[side.quick[k]]
        score += states[k] > 0 ? w : states[k] < 0 ? -0.6 * w : 0
      }
    }
    return score
  }
  const blank = {
    states: [new Int8Array(0), new Int8Array(0)] as Mode['states'],
    gain: [0, 0, 0] as Vec,
    evidence: 0,
  }
  const rough = propose(a, b, fitting).map((p): Mode => {
    const move = start(p.yaw, p.x, p.y, p.z)
    return { ...blank, move, score: quickScore(move) }
  })
  const leader = rough.reduce<Mode | null>((top, m) => (!top || m.score > top.score ? m : top), null)
  if (leader)
    for (const move of comb(a, b, sides[0].quick, centre, leader.move[13]))
      rough.push({ ...blank, move, score: quickScore(move) })
  const wide = columnsOf(b.coarse)
  const wideList = spaced(
    indices(b.coarse.count, (i) => !held.has(wide[i])),
    1200,
  )
  const shortList = spaced(indices(s.count, fitting), 2000)
  const fixedWide = spaced(
    indices(b.coarse.count, (i) => !held.has(wide[i]) && !!b.fixed.coarse[i]),
    1200,
  )
  const fixedShort = spaced(
    indices(s.count, (i) => fitting(i) && !!b.fixed.middle[i]),
    2000,
  )
  const fineColumns = columnsOf(b.fine)
  const fixedNear = spaced(
    indices(b.fine.count, (i) => !held.has(fineColumns[i]) && !!b.fixed.fine[i]),
    4000,
  )
  const refined: Mode[] = []
  for (const m of distinct(rough, centre, 120, 0.12, 4)) {
    const pivot = apply(m.move, ...centre)
    const first = fit(b.coarse, wideList, a.coarse, m.move, { rounds: 8, freedom: 4, pivot })
    const second = first && fit(s, shortList, a.middle, first.move, { rounds: 8, freedom: 4, pivot })
    if (second) refined.push({ ...m, move: second.move, gain: second.gain, score: quickScore(second.move) })
  }
  const loose = distinct(refined, centre, 40)
  if (!loose.length) return null
  const settle = (from: Move) => {
    const pivot = apply(from, ...centre)
    const first = fit(b.coarse, fixedWide, a.coarse, from, {
      rounds: 8,
      freedom: 4,
      pivot,
      only: a.fixed.coarse,
    })
    return (
      first &&
      fit(s, fixedShort, a.middle, first.move, { rounds: 10, freedom: 4, pivot, only: a.fixed.middle })
    )
  }
  const full = sides.map((side) => probes(side.reading.middle, side.sample))
  const statesAt = (move: Move, gain: Vec): Mode['states'] => {
    const reverse = back(move)
    return [
      compareSamples(rotated(full[0], move), move, a, false, gain).slice(),
      compareSamples(rotated(full[1], reverse), reverse, b, false, opposite(gain)).slice(),
    ]
  }
  const modes: Mode[] = []
  for (const m of loose) {
    modes.push({ ...m, states: statesAt(m.move, m.gain) })
    const settled = settle(m.move)
    if (settled && modes.every((o) => apart(o.move, settled.move, centre).metres > 0.015))
      modes.push({ ...m, move: settled.move, states: statesAt(settled.move, m.gain) })
  }
  const order = weigh(modes, sides)
    .map(([p, q], i) => ({
      mode: modes[i],
      evidence: (p.total + q.total) / 2,
      conflict: (p.conflict + q.conflict) / Math.max(1e-9, p.agree + q.agree + p.conflict + q.conflict),
    }))
    .sort((p, q) => q.evidence - p.evidence)
  const kin = (p: Move, q: Move) => {
    const { metres, degrees } = apart(p, q, centre)
    return metres < 0.4 && degrees < 8
  }
  const least = Math.max(4, 0.05 * order[0].evidence)
  const families: {
    mode: Mode
    evidence: number
    conflict: number
    against: (Against & { seenIn: 'from' | 'to' })[]
  }[] = []
  for (const one of order) {
    if (families.length >= 12 || families.some((f) => kin(f.mode.move, one.mode.move))) continue
    const own = order.filter((o) => kin(o.mode.move, one.mode.move)).slice(0, 6)
    const judged = own.map((o) => ({ ...o, shell: shellsAt(a, b, o.mode.move) }))
    if (families.length < 6 && judged.every((o) => o.shell.against.length)) {
      const found = locate(
        b,
        { middle: fixedShort, fine: fixedNear },
        a,
        one.mode.move,
        4,
        one.mode.gain,
        0.48,
      )
      if (found)
        judged.push({ ...one, mode: { ...one.mode, move: found.move }, shell: shellsAt(a, b, found.move) })
    }
    const sound = judged.filter((o) => !o.shell.against.length)
    const pool = sound.length ? sound : judged
    const chosen = pool.reduce((p, q) =>
      q.shell.matched > p.shell.matched + 1 ||
      (q.shell.matched >= p.shell.matched - 1 && q.shell.spread < p.shell.spread - 0.01)
        ? q
        : p,
    )
    families.push({
      mode: chosen.mode,
      evidence: one.evidence,
      conflict: Math.min(...own.map((o) => o.conflict)),
      against: chosen.shell.against,
    })
    if (one.evidence < least) break
  }
  const best =
    families.find((f) => !f.against.length && f.evidence >= 0.5 * families[0].evidence) ?? families[0]
  const { gain } = best.mode
  const near: number[] = []
  best.mode.states[0].forEach((state, k) => {
    if (state > 0) near.push(sides[0].sample[k])
  })
  const pivot = apply(best.mode.move, ...middlePoint(s, near.length ? near : sides[0].quick))
  const keep = new Set(near.map((i) => columns[i]))
  const fixedMiddle = spaced(
    indices(s.count, (i) => fitting(i) && !!b.fixed.middle[i]),
    4000,
  )
  const fixedFine = spaced(
    indices(b.fine.count, (i) => !held.has(fineColumns[i]) && keep.has(fineColumns[i]) && !!b.fixed.fine[i]),
    14000,
  )
  const close = (from: Move, freedom: 4 | 6) => {
    const first = fit(s, fixedMiddle, a.middle, from, { rounds: 8, freedom, pivot, only: a.fixed.middle })
    return (
      first &&
      fit(b.fine, fixedFine, a.fine, first.move, {
        rounds: 10,
        freedom,
        pivot,
        columns: fineColumns,
        only: a.fixed.fine,
      })
    )
  }
  const level = close(best.mode.move, 4)
  if (!level) return null
  const mineMoved = movedIn(b, a, level.move, gain)
  const theirsMoved = movedIn(a, b, back(level.move), opposite(gain))
  const still = (i: number) => !mineMoved.moved.has(mineMoved.group[i])
  const byColumn = new Map<number, number[]>()
  for (let i = 0; i < s.count; i++) {
    if (!still(i)) continue
    const own = byColumn.get(columns[i])
    if (own) own.push(i)
    else byColumn.set(columns[i], [i])
  }
  const spotsAt = (move: Move) =>
    [...byColumn].flatMap(([column, own]): Spot[] => {
      const list = spaced(own, 500)
      if (own.length < 40 || !rich(s, list)) return []
      const states = judge(s, list, move, a, gain)
      const seen = states.reduce((n, state) => n + Number(state !== 0), 0)
      if (seen < 30 || seen < 0.4 * list.length) return []
      const found = locate(b, { middle: list, fine: finer(b, Int32Array.from(own)) }, a, move, 3, gain)
      return [
        {
          at: apply(move, ...middlePoint(s, list)),
          metres: found?.found ? found.metres : searchReach,
          found: !!found?.found && found.metres < 0.06,
          held: held.has(column),
        },
      ]
    })
  let chosen = level
  let spots = spotsAt(level.move)
  let tilt: Survey['tilt'] = null
  const tilted = close(best.mode.move, 6)
  const tiltedSpread = tilted && spreadOf(tilted)
  if (tilted && tiltedSpread) {
    const degrees = (Math.acos(Math.min(1, tilted.move[5])) * 180) / Math.PI
    const again = spotsAt(tilted.move)
    const rms = (list: Spot[]) => {
      const own = list.filter((p) => !p.held && p.found)
      return own.length < 3 ? null : Math.sqrt(own.reduce((n, p) => n + p.metres ** 2, 0) / own.length)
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
  const aside = heldShift(a, b, chosen.move, gain, (i) => held.has(columns[i]))
  const states = statesAt(chosen.move, gain)
  const stays = [still, (i: number) => !theirsMoved.moved.has(theirsMoved.group[i])]
  const patches = {
    from: patchesIn(b, a, chosen.move, gain, stays[0], (p) => apply(chosen.move, ...p)),
    to: patchesIn(a, b, back(chosen.move), opposite(gain), stays[1], (p) => p),
  }
  const nudged = [
    { reading: b, ...mineMoved },
    { reading: a, ...theirsMoved },
  ].map(({ reading, groups, moved }) =>
    [...moved.keys()].reduce((n, id) => n + groups[id].filter((i) => reading.furniture[i]).length, 0),
  )
  const shell = shellsAt(a, b, chosen.move)
  best.against = shell.against
  let [agree, conflict] = [0, 0]
  states.forEach((own, at) => {
    own.forEach((state, k) => {
      if (!state || !stays[at](sides[at].sample[k])) return
      if (state > 0) agree += sides[at].weight[k]
      else conflict += sides[at].weight[k]
    })
  })
  const portion = (own: Int8Array) =>
    own.reduce((n, state) => n + Number(state > 0), 0) / Math.max(1, own.length)
  const witnesses = (side: Side, own: Int8Array) => {
    const surface = side.reading.middle
    return side.reading.views
      .map((view) => {
        let n = 0
        for (let k = 0; k < own.length; k += 2)
          if (own[k] > 0) {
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
  return {
    modes: [best, ...families.filter((f) => f !== best)].map(({ mode, evidence, conflict, against }) => ({
      move: mode.move,
      evidence,
      conflict,
      against,
    })),
    move: chosen.move,
    pivot,
    spread: spreadOf(chosen),
    spots,
    shift: aside,
    hold: holdOf(chosen.stiffness),
    matched: shell.matched,
    sides: shell.sides,
    ends: shell.ends,
    marks: Math.min(marksIn(b, a, chosen.move, gain), marksIn(a, b, back(chosen.move), opposite(gain))),
    patches,
    nudged: Math.min(...nudged) * s.size * s.size,
    heights: compareHeights(b, a, (x, y, z) => apply(chosen.move, x, y, z)),
    wallSpread: shell.spread,
    conflict: conflict / Math.max(1e-9, agree + conflict),
    shared: { from: portion(states[0]), to: portion(states[1]) },
    tilt,
    frames: { from: witnesses(sides[0], states[0]), to: witnesses(sides[1], states[1]) },
    moved: [
      ...[...mineMoved.moved.values()].map((m) => ({ ...m, seenIn: 'from' as const })),
      ...[...theirsMoved.moved.values()].map((m) => ({
        at: apply(chosen.move, ...m.at),
        metres: m.metres,
        seenIn: 'to' as const,
      })),
    ],
    contested: [
      ...contested(
        sides[0],
        states[0],
        (i) => !stays[0](i),
        (p) => apply(chosen.move, ...p),
        'from',
      ),
      ...contested(
        sides[1],
        states[1],
        (i) => !stays[1](i),
        (p) => p,
        'to',
      ),
    ],
  }
}

const opposite = (gain: Vec) => gain.map((v) => -v) as Vec

function keptAside(reading: Reading, columns: Int32Array) {
  const { middle: s, fixed } = reading
  const mass = new Map<number, { edge: number; facing: number[] }>()
  for (let i = 0; i < s.count; i++) {
    const own = mass.get(columns[i]) ?? { edge: 0, facing: [0, 0, 0, 0, 0] }
    mass.set(columns[i], own)
    own.edge += s.edge[i]
    if (!fixed.middle[i] || Math.abs(s.normal[3 * i + 1]) > 0.3) continue
    const quarter = Math.round(Math.atan2(s.normal[3 * i], s.normal[3 * i + 2]) / (Math.PI / 2))
    own.facing[1 + ((quarter + 4) % 4)]++
  }
  const groups = new Map<number, [number, number][]>()
  for (const [id, { edge, facing }] of mass) {
    const kind = facing.reduce((most, n, i) => (n > Math.max(20, facing[most]) ? i : most), 0)
    const own = groups.get(kind) ?? []
    own.push([id, edge])
    groups.set(kind, own)
  }
  const held = new Set<number>()
  for (const own of groups.values())
    own
      .sort((p, q) => q[1] - p[1] || p[0] - q[0])
      .forEach(([id], i) => {
        if (i % 3 === 1) held.add(id)
      })
  return held
}

function heldShift(
  a: Reading,
  b: Reading,
  move: Move,
  gain: Vec,
  held: (i: number) => boolean,
): Survey['shift'] {
  const s = b.middle
  const own = indices(s.count, (i) => held(i) && !!b.fixed.middle[i])
  if (own.length < 60) return null
  const found = locate(
    b,
    { middle: spaced(own, 3000), fine: finer(b, Int32Array.from(own)) },
    a,
    move,
    4,
    gain,
  )
  if (!found) return null
  return {
    metres: found.found ? found.metres : null,
    degrees: apart(move, found.move, [0, 0, 0]).degrees,
    hold: found.hold,
  }
}

export const alignMethod = 'kumo-align/4'
const leastEvidence = 45
const leastPlaces = 2
const leastFound = 0.3
const enoughHeld = 5
const speck = 0.04
const mostPatch = { seenThrough: 0.2, changedWall: 0.15, changedWalls: 0.25 }
const allowed = { share: 0.35, first: 0.1, always: 0.25, sparse: 0.5, piece: 1, pieceShare: 0.2 }
const leastAgreeing = 0.15
const mostDoubt = 0.09
const mostHeldMetres = 0.04
const mostPlaceMetres = 0.06
const leastHold = 0.02
const leastWall = 1
const leastSides = 3
const nearEnd = 0.6
const enoughTurns = 2
const enoughMarks = 3
const enoughThings = { places: 3, squareMetres: 1, against: 0.2 }

type Sampled = {
  recordingId: string
  frames: number
  ofFrames: number
  samples: number
  limited: boolean
  heldOutFrames?: number
  extraDepthFrames?: number
}
export type Candidate = { transform: number[]; yawDegrees: number; evidence: number; conflictShare: number }
type Residual = {
  places: number
  found: number
  share: number
  medianMetres: number | null
  worstMetres: number | null
}
export type Alignment = {
  method: string
  from: string
  to: string
  transform: number[]
  yawDegrees: number
  uncertainty: { metresAtPivot: number; degrees: number; pivot: number[] }
  residual: { heldOut: Residual & { shiftMetres: number | null }; fit: Residual }
  places: number
  overlap: { ofFrom: number; ofTo: number }
  tilt: { degrees: number | null; corrected: boolean }
  walls: {
    sharedSquareMetres: number
    mismatchMetres: number
    sides: number
    ends: number
    openings: number
    marks: number
    floorMetres: number | null
    ceilingMetres: number | null
    notCompared: string[]
  } | null
  contents: Contents | null
  walk?: WalkEvidence
  moved: Shifted[]
  disagreeing: Contested[]
  runnerUp: (Candidate & { metresApart: number; problems?: string[] }) | null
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

function residual(spots: Spot[]): Residual {
  const metres = spots.map((s) => s.metres).sort((p, q) => p - q)
  const found = spots.filter((s) => s.found)
  return {
    places: spots.length,
    found: found.length,
    share: round(found.length / Math.max(1, spots.length), 3),
    medianMetres: metres.length ? round(metres[(metres.length - 1) >> 1]) : null,
    worstMetres: metres.length ? round(metres[metres.length - 1]) : null,
  }
}

function heightFault({ heights: { floor, ceiling, part, levels }, patches }: Survey) {
  const by = (gap: number) => `${round(Math.abs(gap) * 100, 0)} cm ${gap > 0 ? 'higher' : 'lower'}`
  const said = 'in the first recording than in the second'
  const over = (area: number) => `over most of the ${round(area, 1)} square metres that both saw well`
  if (floor && Math.abs(floor.metres) > mostDrift)
    return `the floor is ${by(floor.metres)} ${said}, ${over(floor.squareMetres)}`
  const taller = ceiling && ceiling.metres - (floor?.metres ?? 0)
  if (ceiling && taller && Math.abs(taller) > mostDrift)
    return `the ceiling is ${by(taller)} ${said}, ${over(ceiling.squareMetres)}`
  if (part?.surface === 'floor') {
    const [high, low] = part.metres > 0 ? ['first', 'second'] : ['second', 'first']
    return `the ${high} recording has a flat surface ${round(Math.abs(part.metres) * 100, 0)} cm above the floor, over ${round(part.squareMetres, 1)} connected square metres around ${part.at.map((v) => round(v, 1)).join(', ')} in the frame of the second, where the ${low} saw floor: large furniture, a step or another room`
  }
  if (part)
    return `part of the ${part.surface} is ${by(part.metres)} ${said}, over ${round(part.squareMetres, 1)} connected square metres around ${part.at.map((v) => round(v, 1)).join(', ')} in the frame of the second`
  const [hole] = largest(seenPatches(patches), opened)
  if (!hole || opened(hole) <= mostPatch.seenThrough) return null
  for (const { surface, mine, theirs, atLeast } of levels) {
    const own = hole.seenIn === 'from' ? mine : theirs
    if (own === null || Math.abs(hole.at[1] - own) > 0.1) continue
    const past = `one recording saw ${round(opened(hole), 1)} square metres of ${surface} and the other saw clearly past it`
    const gap = mine === null || theirs === null ? atLeast : mine - theirs
    if (gap === null || Math.abs(gap) <= mostDrift) return past
    return `the ${surface} is ${atLeast === null ? '' : 'at least '}${by(gap)} ${said}: ${past}`
  }
  return null
}

type Seen = Patch & { seenIn: 'from' | 'to' }

type Fault = { code: 'walls_disagree' | 'contents_disagree'; what: string; patches: Seen[] }
export type Contents = {
  agreeingSquareMetres: number
  disagreeingSquareMetres: number
  allowedSquareMetres: number
  largestPieceSquareMetres: number
}

const onWall = (p: Patch) => p.area * p.fixed * (1 - p.through)
const loose = (p: Patch) => p.area * (1 - p.fixed)
const opened = (p: Patch) => p.area * p.fixed * p.through
const seenPatches = (patches: Survey['patches']): Seen[] =>
  (['from', 'to'] as const).flatMap((seenIn) => patches[seenIn].patches.map((p) => ({ ...p, seenIn })))
const total = (patches: Patch[], size: (p: Patch) => number) =>
  patches.reduce((n, p) => n + (p.area >= speck ? size(p) : 0), 0)
const largest = (patches: Seen[], size: (p: Patch) => number) =>
  patches
    .filter((p) => size(p) >= speck)
    .sort((p, q) => size(q) - size(p))
    .slice(0, 8)

function weighContents({ patches, nudged, sides }: Survey): Contents {
  const all = seenPatches(patches)
  const pushed = sides > leastSides ? nudged : 0
  const agreeing = Math.sqrt((patches.from.agreed + pushed) * (patches.to.agreed + pushed))
  return {
    agreeingSquareMetres: round(agreeing, 2),
    disagreeingSquareMetres: round(total(all, loose) + total(all, onWall), 2),
    largestPieceSquareMetres: round(Math.max(0, ...all.map(loose)), 2),
    allowedSquareMetres: round(
      allowed.share * agreeing +
        Math.min(
          allowed.always,
          allowed.first * agreeing,
          2 * allowed.first * Math.max(0, agreeing - allowed.sparse),
        ),
      2,
    ),
  }
}

const undecided = (c: Contents) =>
  c.agreeingSquareMetres < leastAgreeing ||
  c.disagreeingSquareMetres > c.allowedSquareMetres ||
  c.largestPieceSquareMetres > Math.max(allowed.piece, allowed.pieceShare * c.agreeingSquareMetres)

function faultIn(found: Survey, contents: Contents): Fault | null {
  const all = seenPatches(found.patches)
  const hole = Math.max(0, ...all.map(opened))
  if (hole > mostPatch.seenThrough)
    return {
      code: 'walls_disagree',
      what: `one recording saw ${round(hole, 1)} square metres of wall, floor or ceiling in one piece, and the other saw clearly past it`,
      patches: largest(all, opened),
    }
  const changed = total(all, onWall)
  if (all.some((p) => onWall(p) > mostPatch.changedWall) || changed > mostPatch.changedWalls)
    return {
      code: 'contents_disagree',
      what: `${round(changed, 1)} square metres of wall carry something else`,
      patches: largest(all, onWall),
    }
  const { agreeingSquareMetres: agreeing, disagreeingSquareMetres: against } = contents
  if (undecided(contents) && against > agreeing)
    return {
      code: 'contents_disagree',
      what: `${round(against, 1)} square metres of furniture are in only one recording, and ${round(agreeing, 1)} agree`,
      patches: largest(all, loose),
    }
  return null
}

function doubt(found: Survey, spread: Spread, spots: Spot[]) {
  const { pivot, tilt } = found
  const n = Math.max(1, spots.length)
  const rms = spots.length
    ? Math.sqrt(spots.reduce((sum, s) => sum + s.metres ** 2, 0) / n)
    : mostHeldMetres / 2
  const arm = Math.sqrt(
    spots.reduce((sum, s) => sum + (s.at[0] - pivot[0]) ** 2 + (s.at[2] - pivot[2]) ** 2, 0) / n,
  )
  const each = Math.hypot(rms * Math.sqrt(1 / n + 0.1), (found.shift?.metres ?? 0) / 3, found.wallSpread / 3)
  const turn = ((each / Math.max(0.3, arm)) * 180) / Math.PI
  return {
    level: round(3.5 * Math.hypot(each, spread.metres) + 0.004),
    metresAtPivot: round(3.5 * Math.hypot(each, spread.metres, found.heights.typical / 3) + 0.004),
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
  const states = judge(s, list, joined(second, back(first)), a, [0, 0, 0])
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

const again =
  'Walk slowly past the part both recordings share, one to three metres away, so furniture, pictures and corners there are filmed from more than one side.'
const corner =
  'Film the shared room so that walls facing two ways are in view, with a corner, a door or a window among them.'

export function alignRecordings(source: Prepared, target: Prepared): Alignment {
  if (source.recordingId === target.recordingId) throw sameRecording()
  if (source.walk && target.walk) return registerWalks(source.walk, target.walk)
  if (source.walk || target.walk) {
    const pass = source.walk ? target.pass() : source.pass()
    if (pass)
      return locatePass(source.walk ?? pass, target.walk ?? pass, pass, () => alignRooms(source, target))
  }
  return alignRooms(source, target)
}

function alignRooms(source: Prepared, target: Prepared): Alignment {
  const from = source.room()
  const to = target.room()
  const sampled = { from: sampledOf(from), to: sampledOf(to) }
  const found = survey(to, from)
  const best = found?.modes[0]
  const apartFrom = (m: Survey['modes'][number]) =>
    apart(
      (best as Survey['modes'][number]).move,
      m.move,
      apply(back((best as Survey['modes'][number]).move), ...(found as Survey).pivot),
    )
  const rescan =
    'If this is one room, scan it again in one recording, slowly, ending where you began, and align that. If they are two rooms, film the way from one to the other.'
  const contents = found && weighContents(found)
  if (found && best?.against.length && best.evidence >= leastEvidence / 2 && best.conflict <= 0.2) {
    const [worst] = best.against
    throw refuse(
      'walls_disagree',
      `Much of the two recordings fits, but one wall does not: ${worst.metres === null ? `one recording saw ${round(worst.area, 1)} square metres of it and the other looked straight through` : `the two recordings put it ${round(Math.abs(worst.metres) * 100, 0)} cm apart`}. Either the phone drifted, something as tall as a wall such as a wardrobe was moved, or these are two rooms. ${rescan}`,
      {
        nextView: rescan,
        walls: best.against.slice(0, 8).map((w) => ({
          at: w.at.map((v) => round(v, 2)),
          squareMetres: round(w.area, 1),
          reason: w.reason,
          ...(w.metres === null ? {} : { metresApart: round(Math.abs(w.metres), 3) }),
          seenIn: w.seenIn,
        })),
        contents,
        sampled,
      },
    )
  }
  const listed = (patches: Seen[]) =>
    patches.map((p) => ({
      at: p.at.map((v) => round(v, 2)),
      squareMetres: round(p.area, 2),
      onWallOrFloor: p.fixed > 0.5,
      seenThrough: p.through > 0.5,
      seenIn: p.seenIn,
    }))
  const { floor = null, ceiling = null, part = null } = found?.heights ?? {}
  const heights = {
    floorMetres: floor && round(floor.metres),
    ceilingMetres: ceiling && round(ceiling.metres),
    notCompared: [...(floor ? [] : ['floor']), ...(ceiling ? [] : ['ceiling'])],
  }
  const apartInHeight = (what: string) =>
    refuse(
      'heights_disagree',
      `Much of the two recordings fits, but ${what}. Either the phone drifted in height, or these are two rooms. ${rescan}`,
      {
        nextView: rescan,
        heights: {
          ...heights,
          part: part && {
            surface: part.surface,
            at: part.at.map((v) => round(v, 2)),
            metresHigher: round(part.metres),
            squareMetres: round(part.squareMetres, 1),
          },
        },
        contents,
        sampled,
      },
    )
  const uneven = found && best && !best.against.length ? heightFault(found) : null
  if (uneven && best && best.evidence >= leastEvidence / 2 && best.conflict <= 0.2)
    throw apartInHeight(uneven)
  const fault = found && contents && best && !best.against.length ? faultIn(found, contents) : null
  if (fault && best && best.evidence >= leastEvidence)
    throw refuse(
      fault.code,
      `Much of the two recordings fits, but ${fault.what}. Either things were moved or taken away between the recordings, or these are two rooms built alike. ${rescan}`,
      { nextView: rescan, contents, patches: listed(fault.patches), sampled },
    )
  if (!found || !contents || !best || best.against.length || uneven || fault || best.evidence < 6)
    throw refuse(
      'no_overlap',
      `Kumo found no way to place one recording against the other that both agree with, so they stay apart. ${doorway}`,
      { nextView: doorway, sampled },
    )
  const { pivot, spots } = found
  const rivals = found.modes
    .slice(1)
    .filter((m) =>
      m.against.length
        ? m.evidence > best.evidence && m.conflict <= 0.2
        : (m.conflict <= 0.2 &&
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
  const good = spots.filter((s) => s.found)
  const shiftMetres = typeof found.shift?.metres === 'number' ? round(found.shift.metres) : null
  const residuals = {
    heldOut: { ...residual(spots.filter((s) => s.held)), shiftMetres },
    fit: residual(spots.filter((s) => !s.held)),
  }
  const { heldOut } = residuals
  const walls = {
    sharedSquareMetres: round(found.matched, 1),
    mismatchMetres: round(found.wallSpread, 3),
    sides: found.sides,
    ends: found.ends.same,
    openings: found.ends.openings,
    marks: found.marks,
    ...heights,
  }
  const weak = (reason: string, nextView: string) =>
    refuse(
      'weak_overlap',
      `The recordings may meet, but ${reason} That is too little to rely on. ${nextView}`,
      {
        nextView,
        candidates: [candidateOf(best)],
        residual: residuals,
        walls,
        contents,
        places: good.length,
        sampled,
      },
    )
  if (found.matched < leastWall || found.hold < leastHold || !found.shift || found.shift.hold < leastHold / 2)
    throw weak(
      'the walls and floor they share do not fix the position in every direction, and furniture can have moved.',
      corner,
    )
  if (
    shiftMetres === null ||
    shiftMetres > mostHeldMetres ||
    (heldOut.places >= enoughHeld &&
      (heldOut.share < leastFound || (heldOut.medianMetres ?? 0) > mostPlaceMetres))
  )
    throw weak(
      `the parts kept aside to check it do not fit: ${heldOut.found} of ${heldOut.places} places were found where they should be, and their walls and floor ${shiftMetres === null ? `have no match within ${searchReach} m` : `want to be ${round(shiftMetres, 2)} m away`}.`,
      again,
    )
  const { same, openings, apart: misplaced } = found.ends
  const turns = same + openings
  const furnished =
    Math.min(found.patches.from.places, found.patches.to.places) >= enoughThings.places &&
    contents.agreeingSquareMetres >= enoughThings.squareMetres &&
    contents.disagreeingSquareMetres <= enoughThings.against * contents.agreeingSquareMetres
  const pinned =
    found.sides > leastSides ||
    (found.sides === leastSides && (turns > 0 || found.marks >= enoughMarks || furnished)) ||
    (found.sides === leastSides - 1 &&
      (openings > 0 || same >= enoughTurns || found.marks >= enoughMarks || furnished) &&
      !misplaced.some((gap) => Math.abs(gap) < nearEnd))
  if (!pinned)
    throw weak(
      `they share walls on only ${found.sides} ${found.sides === 1 ? 'side' : 'sides'}, too few wall ends, corners or doorways beyond that are at the same place in both, and too little furniture agrees to settle it. A room of another size could look the same.`,
      'Film the shared room until another wall, a doorway or the far end of a shared wall is in view in both.',
    )
  const separate =
    good.length +
    found.moved.filter((m) => m.seenIn === 'from').length +
    found.ends.same +
    found.ends.openings
  if (!found.spread || best.evidence < leastEvidence || (separate < leastPlaces && found.sides <= leastSides))
    throw weak(
      `only ${separate} separate corners, doorways or things support it beside the ${found.sides} shared walls.`,
      again,
    )
  if (undecided(contents)) {
    const nextView =
      'If this is one room, film it again in one recording with the furniture as it is now. If they are two rooms, film the way from one to the other in one recording.'
    throw refuse(
      'ambiguous_alignment',
      `The walls fit, but the furniture does not settle whether this is one room: ${round(contents.agreeingSquareMetres, 1)} square metres of it agree and ${round(contents.disagreeingSquareMetres, 1)} do not. Two rooms built alike look the same from their walls. Kumo will not choose. ${nextView}`,
      {
        nextView,
        candidates: [candidateOf(best)],
        contents,
        patches: listed(largest(seenPatches(found.patches), loose)),
        walls,
        sampled,
      },
    )
  }
  const { level, ...uncertainty } = doubt(found, found.spread, good)
  if (level > mostDoubt)
    throw weak(
      `the position is known only to within ${round(level * 100, 0)} cm, and a room that much longer would fit as well.`,
      'Scan the shared part again slowly, ending where you began, so the phone drifts less.',
    )
  const runnerUp = found.modes[1]
  return {
    method: alignMethod,
    from: from.recordingId,
    to: to.recordingId,
    transform: rigid(found.move),
    yawDegrees: headingOf(found.move),
    uncertainty,
    residual: residuals,
    places: good.length,
    overlap: { ofFrom: round(found.shared.from, 3), ofTo: round(found.shared.to, 3) },
    tilt: { degrees: round(found.tilt?.degrees ?? 0, 3), corrected: !!found.tilt?.used },
    walls,
    contents,
    moved: found.moved
      .filter((m) => m.metres > Math.max(0.03, uncertainty.metresAtPivot))
      .map((m) => ({ at: m.at.map((v) => round(v, 2)), metres: round(m.metres, 3), seenIn: m.seenIn })),
    disagreeing: found.contested.map(({ at, seenIn }) => ({ at: at.map((v) => round(v, 2)), seenIn })),
    runnerUp: runnerUp
      ? { ...candidateOf(runnerUp), metresApart: round(apartFrom(runnerUp).metres, 2) }
      : null,
    evidence: round(best.evidence, 1),
    conflictShare: round(found.conflict, 3),
    frames: found.frames,
    sampled,
  }
}

export const sameRecording = () =>
  new Refusal(
    'same_recording',
    'Both names are the same recording. Give two recordings of the place.',
    'request',
  )

type Mapped = ReturnType<typeof mapSpace>
type Trail = {
  recordingId: string
  unlinkedAt: string | null
  space: (SpaceVersion & { current: boolean })[]
}

const short = (id: string) => id.slice(0, 14)
const live = (trail: Trail | undefined) => trail?.space.filter((v) => v.current) ?? []
export function requirePlaced(target: Mapped, from: string, to: string, recordings: Trail[]) {
  if (target.known) return
  const placed = recordings.filter((r) => !r.unlinkedAt && live(r).some((v) => v.transform))
  const other = placed.find((r) => r.recordingId === from) ?? placed.find((r) => r.recordingId !== to)
  const advice: Record<string, () => string> = {
    no_mapping: () =>
      !other
        ? 'No recording of this place sets its frame yet. If the one to align to should, run ./kumo places map-space PLACE RECORDING --yaw 0 --within-metres 0 --within-degrees 0 --by stated --evidence "This scan sets the place frame", then try again.'
        : other.recordingId === from
          ? `The place already has a frame, and the recording you gave first stands in it. Align the other way round: ./kumo places align PLACE ${short(to)} --to ${short(from)} --save.`
          : `The place already has a frame, and neither recording stands in it yet. First align the one to align to with a recording that does: ./kumo places align PLACE ${short(to)} --to ${short(other.recordingId)} --save.`,
    time_needed: () => {
      const [first] = live(recordings.find((r) => r.recordingId === to)).filter((v) => v.transform)
      return `Its space mapping ${first?.id ?? ''} covers only part of it${first ? `, from ${first.from ?? 0} s to ${first.to === null ? 'the end' : `${first.to} s`}` : ''}, and an alignment uses the whole recording. If the mapping holds throughout, correct it with --mapping and --whole. Otherwise align to another recording.`
    },
    withdrawn: () =>
      'Its space mapping was corrected to unknown, so it can no longer carry another recording. Align to another recording, or give this one a new mapping first.',
  }
  throw refuse(
    'unknown_alignment',
    `Nothing was saved. ${(advice[target.reason] ?? (() => target.message))()}`,
    { reason: target.reason, recordingId: to },
  )
}

export function requireUncircular(from: string, to: string, recordings: Trail[]) {
  if (restsOn(recordings, to).has(from))
    throw refuse(
      'circular_alignment',
      'The recording to align to was itself placed by aligning it to this one, so saving this would rest each on the other. Nothing was changed. Correct the other recording instead, or align this one to a recording that was placed without it.',
    )
}

export function replacing(from: string, recordings: Trail[]) {
  const all = recordings.find((r) => r.recordingId === from)
  const own = live(all)
  const given = own.find((v) => v.by !== 'inferred')
  if (given)
    throw refuse(
      'mapping_kept',
      `This recording already has a ${given.by} space mapping, ${given.id}. An alignment is inferred, so Kumo will not replace it unless you name it: add --mapping ${given.mapping}. Nothing was changed.`,
      { mapping: given.id, by: given.by },
    )
  return recordings
    .filter((r) => r.recordingId !== from && !r.unlinkedAt)
    .filter((r) =>
      live(r).some(({ against }) => !!against && !!all?.space.some((v) => v.id === against)),
    )
    .map((r) => r.recordingId)
}

export const mappingNeeded = (mapping: string, others: string[]) =>
  refuse(
    'mapping_needed',
    `Other recordings were placed from this one's space mapping ${mapping}: ${others.map(short).join(', ')}. Changing it would leave them where they were. To change it anyway, add --mapping ${mapping.split('@')[0]}, then align each of them again. Nothing was changed.`,
    { mapping, recordings: others },
  )

const told = (name: string, { places, medianMetres }: Residual) =>
  places ? ` ${name} residual ${medianMetres} m median at ${places} places.` : ''

export function inPlace(found: Alignment, target: Extract<Mapped, { known: true }>) {
  const { metresAtPivot, degrees, pivot } = target.uncertainty
  const { uncertainty, residual: checked, frames } = found
  const centre = apply(target.transform, ...(uncertainty.pivot as Vec))
  const own = { uncertaintyMetres: metresAtPivot, uncertaintyDegrees: degrees, pivot }
  const list = (frames: number[]) => frames.join(' ')
  const gap = found.walk?.localGap
  const caution = gap ? ` Local gap ${gap.metres} m in frames ${gap.from.frame} and ${gap.to.frame}.` : ''
  const pass = found.walk?.pass
  const images = pass ? ` Room pass checked with ${pass.heldOut.landmarks} details in held-out images.` : ''
  const proof = found.contents
    ? `Walls and floor kept out of the fit are ${checked.heldOut.shiftMetres} m off.${told('Held-out', checked.heldOut)}${told('Fit', checked.fit)} ${found.contents.agreeingSquareMetres} square metres of furniture agree and ${found.contents.disagreeingSquareMetres} do not. Clearest frames`
    : `${found.walk?.landmarks} landmark matches and ${found.walk?.steps} stair matches.${images} Held-out depth agrees in ${found.places} regions, median ${checked.heldOut.medianMetres} m. Conflicting share ${found.conflictShare}.${caution} Check frames`
  return {
    transform: rigid(joined(target.transform, found.transform)),
    pivot: centre.map((v) => round(v)),
    uncertaintyMetres: added(reach(own, centre), uncertainty.metresAtPivot),
    uncertaintyDegrees: added(degrees, uncertainty.degrees),
    evidence: `${found.method} against ${found.to}, mapping ${target.mapping}. ${proof} ${list(frames.from)} here and ${list(frames.to)} there. ${found.sampled.from.frames} and ${found.sampled.to.frames} frames used.`,
  }
}
