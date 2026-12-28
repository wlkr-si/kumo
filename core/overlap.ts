import { transform as apply, type XYZ } from './capture.ts'
import { invert } from './places.ts'
import { type DepthFrame, storeySeparation, walkAxes, type WalkFrame, worldPoint } from './walkframes.ts'

export type Overlap = {
  plausible: boolean
  contradicted: boolean
  problems: string[]
  from: Direction
  to: Direction
  regions: number
  spreadMetres: number
  heightMetres: number
  medianMetres: number | null
  p90Metres: number | null
  worstMetres: number | null
  conflictShare: number
  structural: {
    wallRegions: number
    levelRegions: number
    horizontalConstraint: number
    uprightsAgree: boolean
    levelMedianMetres: number | null
    upwardOffsetMetres: number | null
    downwardOffsetMetres: number | null
    unconfirmedLevelOffsetMetres: number | null
    wallMedianMetres: number | null
    wallOffsetMetres: number | null
    disputedWalls: number
  }
  contradictions: {
    direction: 'from' | 'to'
    frame: number
    against: number
    atInTo: XYZ
    clearMetres: number
  }[]
}

type Direction = {
  frames: number[]
  viewpoints: number
  sampled: number
  supported: number
  contradicted: number
  hidden: number
  overlapShare: number
}

export const rotate = (m: number[], [x, y, z]: XYZ): XYZ => [
  m[0] * x + m[4] * y + m[8] * z,
  m[1] * x + m[5] * y + m[9] * z,
  m[2] * x + m[6] * y + m[10] * z,
]

export function normal({ width, height, depth, pose, lens }: DepthFrame, x: number, y: number): XYZ | null {
  const [fx, fy, cx, cy] = lens
  const i = x + y * width
  const d = depth[i]
  if (!d) return null
  const r = Math.max(1, Math.round((0.07 * fx) / d))
  if (x < r || x + r >= width || y < r || y + r >= height) return null
  const l = depth[i - r],
    h = depth[i + r],
    u = depth[i - width * r],
    b = depth[i + width * r]
  if (!l || !h || !u || !b || Math.max(Math.abs(l + h - 2 * d), Math.abs(u + b - 2 * d)) > 0.06) return null
  const a = (fx * (h - l)) / (2 * r * d)
  const k = (fy * (u - b)) / (2 * r * d)
  const c = 1 + (a * (x - cx)) / fx + (k * (cy - y)) / fy
  const length = Math.sqrt(a * a + k * k + c * c)
  return length > 3 ? null : rotate(pose, [a / length, k / length, c / length])
}

type Patch = { point: XYZ; n: XYZ }
const cached = new WeakMap<DepthFrame, { step: number; result: Patch[] }>()

export function patches(f: DepthFrame, count: number) {
  const budget = Math.min(1024, (60 * 256) / count)
  const step = Math.max(1, Math.round(Math.sqrt((f.width * f.height) / budget)))
  const existing = cached.get(f)
  if (existing?.step === step) return existing.result
  const result = samplePatches(f, step)
  cached.set(f, { step, result })
  return result
}

export function samplePatches(f: DepthFrame, step: number) {
  const result: Patch[] = []
  for (let y = step >> 1; y < f.height; y += step)
    for (let x = step >> 1; x < f.width; x += step) {
      const n = normal(f, x, y)
      if (n) result.push({ point: worldPoint(f, x, y), n })
    }
  return result
}

export function normalFace(x: number, y: number, z: number) {
  if (Math.abs(x) >= Math.max(Math.abs(y), Math.abs(z))) return x > 0 ? 1 : 0
  if (Math.abs(y) >= Math.abs(z)) return y > 0 ? 3 : 2
  return z > 0 ? 5 : 4
}

export const apart = (a: WalkFrame, b: WalkFrame) =>
  Math.hypot(a.pose[12] - b.pose[12], a.pose[13] - b.pose[13], a.pose[14] - b.pose[14]) >= 0.4

const multiple = (frames: WalkFrame[]) => frames.some((a) => frames.some((b) => apart(a, b)))
const wallTolerance = 0.08
export const levelTolerance = 0.08

export function compare<T extends DepthFrame>(views: T[], [x, y, z]: XYZ, [nx, ny, nz]: XYZ, free: Set<T>) {
  let met = 0,
    past = 0,
    error = 0,
    hidden = false,
    clear = 0,
    against = -1
  const through: T[] = []
  let best = 0
  let offset: { gap: number; view: T } | null = null
  for (const view of views) {
    const { pose: m, lens, width, height, depth, index } = view
    const a = x - m[12],
      b = y - m[13],
      c = z - m[14]
    const d = -(a * m[8] + b * m[9] + c * m[10])
    if (d < 0.15 || d > 5.5) continue
    const u = Math.round(lens[2] + (lens[0] * (a * m[0] + b * m[1] + c * m[2])) / d)
    if (u < 1 || u >= width - 1) continue
    const v = Math.round(lens[3] - (lens[1] * (a * m[4] + b * m[5] + c * m[6])) / d)
    if (v < 1 || v >= height - 1) continue
    const i = v * width + u
    const seen = depth[i]
    if (!seen) continue
    const incidence = -(a * nx + b * ny + c * nz) / d
    if (Math.abs(incidence) < 0.35) continue
    const gap = (seen - d) * Math.abs(incidence)
    if (gap < -0.1) {
      hidden = true
      continue
    }
    const other = incidence > 0 ? normal(view, u, v) : null
    const parallel = other && nx * other[0] + ny * other[1] + nz * other[2] > 0.9
    if (
      parallel &&
      gap <= 0.42 &&
      (incidence > best || (incidence === best && Math.abs(gap) < Math.abs(offset?.gap ?? Infinity)))
    ) {
      best = incidence
      offset = { gap, view }
    }
    if (gap > 0.15) {
      const near = Math.min(depth[i - 1], depth[i + 1], depth[i - width], depth[i + width], seen)
      if (near - d < 0.12) continue
      past++
      free.add(view)
      if (Math.abs(ny) < 0.25 && (near - d) * Math.abs(incidence) > 0.4) through.push(view)
      if (near - d > clear) {
        clear = near - d
        against = index
      }
    } else if (gap <= 0.1 && parallel) {
      met++
      error += Math.abs(gap)
    }
  }
  return { met, past, offset, through, hidden, error: error / Math.max(1, met), clear, against }
}

type Wall = Patch & {
  frame: WalkFrame
  view: WalkFrame
  matched: number
  widths: number[]
  heights: number[]
}

function sameWall(wall: Patch, point: XYZ, [nx, , nz]: XYZ) {
  const [x, , z] = wall.n
  return (
    x * nx + z * nz > 0.9 && Math.abs(x * (point[0] - wall.point[0]) + z * (point[2] - wall.point[2])) <= 0.1
  )
}

function corroborated(a: Wall, b: Wall) {
  const occupied = apart(a.frame, b.frame)
  const free = apart(a.view, b.view)
  if (!occupied && !free) return false
  if ((!occupied || !free) && (a.matched * 2 >= a.heights.length || b.matched * 2 >= b.heights.length))
    return false
  return sameWall(a, b.point, b.n) && sameWall(b, a.point, a.n)
}

function span(values: number[]) {
  values.sort((a, b) => a - b)
  const trim = Math.floor(values.length / 10)
  return values[values.length - trim - 1] - values[trim]
}

type WallConflict = Patch & { frame: WalkFrame; through: WalkFrame[] }

function seenFromApart(views: WalkFrame[]) {
  const seen = new Set<WalkFrame>()
  const repeated = new Set<WalkFrame>()
  for (const f of views) {
    if (seen.has(f)) repeated.add(f)
    seen.add(f)
  }
  return multiple([...repeated])
}

function crossesWall(patches: WallConflict[]) {
  if (patches.length < 20) return false
  const step = Math.ceil(patches.length / 128)
  for (let i = 0; i < patches.length; i += step) {
    const p = patches[i]
    const group = patches.filter(
      (q) =>
        Math.abs(q.point[1] - p.point[1]) < 1.6 &&
        (q.point[0] - p.point[0]) ** 2 + (q.point[2] - p.point[2]) ** 2 < 1.6 ** 2 &&
        sameWall(p, q.point, q.n) &&
        sameWall(q, p.point, p.n),
    )
    if (group.length < 20 || !seenFromApart(group.map((q) => q.frame))) continue
    const height = span(group.map((q) => q.point[1]))
    const width = span(group.map((q) => p.n[2] * q.point[0] - p.n[0] * q.point[2]))
    if (height < 0.8 || width < 0.4 || height * width < 0.4) continue
    if (seenFromApart(group.flatMap((q) => q.through))) return true
  }
  return false
}

type Separation = { gap: number; from: WalkFrame; to: WalkFrame }
type Offset = Separation & { angle: number }

function signedMedian(group: Separation[]) {
  group.sort((a, b) => a.gap - b.gap)
  return (group[(group.length - 1) >> 1].gap + group[group.length >> 1].gap) / 2
}

function backed(group: Separation[], median: number, tolerance: number) {
  const support = group.filter((o) => Math.sign(median) * o.gap > tolerance)
  return (
    multiple([...new Set(support.map((o) => o.from))]) && multiple([...new Set(support.map((o) => o.to))])
  )
}

type LevelPatch = { point: XYZ; frame: WalkFrame }
const levelsByFrame = new WeakMap<DepthFrame, { upward: XYZ[]; downward: XYZ[] }>()

export function levelPoints(f: DepthFrame) {
  const cached = levelsByFrame.get(f)
  if (cached) return cached
  const upward: XYZ[] = []
  const downward: XYZ[] = []
  const step = Math.max(1, Math.round(Math.sqrt((f.width * f.height) / 3000)))
  for (let y = step >> 1; y < f.height; y += step) {
    for (let x = step >> 1; x < f.width; x += step) {
      const n = normal(f, x, y)
      if (!n || Math.abs(n[1]) <= 0.95) continue
      const side = n[1] > 0 ? upward : downward
      side.push(worldPoint(f, x, y))
    }
  }
  const found = { upward, downward }
  levelsByFrame.set(f, found)
  return found
}

function levelOffset(
  sources: WalkFrame[],
  targets: WalkFrame[],
  transform: number[],
  side: 'upward' | 'downward',
) {
  const rise = transform[13]
  const near = 0.25
  const stride = 65536
  const cells = new Map<number, LevelPatch[]>()
  const key = ([x, , z]: XYZ) => Math.floor(x / near) * stride + Math.floor(z / near)
  for (const frame of sources)
    for (const local of levelPoints(frame)[side]) {
      const point = apply(transform, ...local)
      const k = key(point)
      const bin = cells.get(k)
      if (bin) bin.push({ frame, point })
      else cells.set(k, [{ frame, point }])
    }
  const matches = new Map<LevelPatch, Separation & { cost: number }>()
  function match(frame: WalkFrame, point: XYZ) {
    const k = key(point)
    const [x, y, z] = point
    let best: LevelPatch | undefined
    let cost = Infinity
    for (const dx of [-stride, 0, stride])
      for (const dz of [-1, 0, 1]) {
        const bin = cells.get(k + dx + dz)
        if (!bin) continue
        for (const q of bin) {
          const gap = y - q.point[1]
          const distance = (x - q.point[0]) ** 2 + (z - q.point[2]) ** 2
          if (distance > near ** 2 || Math.abs(gap) >= storeySeparation) continue
          if (Math.abs(q.frame.pose[13] + rise - frame.pose[13]) >= storeySeparation) continue
          const score = distance + gap ** 2
          if (score >= cost) continue
          cost = score
          best = q
        }
      }
    if (best && cost < (matches.get(best)?.cost ?? Infinity))
      matches.set(best, { gap: y - best.point[1], from: best.frame, to: frame, cost })
  }
  for (const frame of targets) for (const point of levelPoints(frame)[side]) match(frame, point)
  const group = [...matches.values()]
  if (!group.length) return { offset: null, unconfirmed: null }
  const median = signedMedian(group)
  if (Math.abs(median) > levelTolerance && (group.length < 5 || !backed(group, median, levelTolerance)))
    return { offset: null, unconfirmed: Math.abs(median) }
  return { offset: group.length >= 5 ? Math.abs(median) : null, unconfirmed: null }
}

function wallOffset(offsets: Offset[]) {
  const cos = offsets.reduce((s, o) => s + Math.cos(4 * o.angle), 0)
  const sin = offsets.reduce((s, o) => s + Math.sin(4 * o.angle), 0)
  const axis = Math.atan2(sin, cos) / 4
  const groups: Offset[][] = [[], [], [], []]
  for (const o of offsets) groups[(Math.round((2 * (o.angle - axis)) / Math.PI) + 4) % 4].push(o)
  let worst: number | null = null
  let disputed = false
  for (const group of groups) {
    if (group.length < 5) continue
    const median = signedMedian(group)
    worst = Math.max(worst ?? 0, Math.abs(median))
    if (Math.abs(median) > wallTolerance && backed(group, median, wallTolerance)) disputed = true
  }
  return { wallOffsetMetres: worst, disputed }
}

const regionKey = ([x, y, z]: XYZ) => `${Math.floor(x / 0.8)},${Math.floor(y / 0.8)},${Math.floor(z / 0.8)}`
type Cell = { point: XYZ; from: number; to: number; walls: number; levels: number; cos: number; sin: number }

export function checkOverlap(from: WalkFrame[], to: WalkFrame[], transform: number[]): Overlap {
  const cells = new Map<string, Cell>()
  const axes = walkAxes(to.find((f) => f.held)?.pose)
  const region = (point: XYZ) => regionKey(axes(...point))
  const errors: number[] = []
  const levels: number[] = []
  const uprights: number[] = []
  const offsets: Offset[] = []
  const disputedFrom = new Set<WalkFrame>()
  const disputedTo = new Set<WalkFrame>()
  let disputedWalls = 0
  const contradictions: Overlap['contradictions'] = []
  function measure(source: WalkFrame[], target: WalkFrame[], m: number[], direction: 'from' | 'to') {
    const frames: number[] = []
    const cameras: WalkFrame[] = []
    const crossed: Wall[] = []
    const conflictsOnWalls: WallConflict[] = []
    const occupied = direction === 'from' ? disputedFrom : disputedTo
    const free = direction === 'from' ? disputedTo : disputedFrom
    const conflicts = new Set<string>()
    let sampled = 0,
      supported = 0,
      contradicted = 0,
      hidden = 0
    for (const f of source) {
      const before = supported
      const surfaces: Wall[] = []
      for (const { point, n } of patches(f, source.length)) {
        sampled++
        const moved = apply(m, ...point)
        const facing = rotate(m, n)
        const seen = compare(target, moved, facing, free)
        const { met, past, against, offset } = seen
        const atInTo = direction === 'from' ? moved : point
        const [x, y, z] = direction === 'from' ? facing : n
        if (offset && Math.abs(y) > 0.95) levels.push(Math.abs(offset.gap))
        if (offset && Math.abs(y) < 0.25) {
          const { gap, view } = offset
          const angle = Math.atan2(z, x)
          uprights.push(Math.abs(gap))
          offsets.push(
            direction === 'from'
              ? { angle, gap, from: f, to: view }
              : { angle, gap: -gap, from: view, to: f },
          )
        }
        if (past) {
          occupied.add(f)
          if (!met && seen.through.length)
            conflictsOnWalls.push({ point, n, frame: f, through: seen.through })
          for (const view of seen.through) {
            let wall = surfaces.find((w) => w.view === view && sameWall(w, point, n))
            if (!wall) {
              wall = { point, n, frame: f, view, matched: 0, widths: [], heights: [] }
              surfaces.push(wall)
            }
            if (met) wall.matched++
            wall.widths.push(wall.n[2] * point[0] - wall.n[0] * point[2])
            wall.heights.push(point[1])
          }
          contradicted++
          if (conflicts.size < 6 && !conflicts.has(region(atInTo))) {
            conflicts.add(region(atInTo))
            contradictions.push({ direction, frame: f.index, against, atInTo, clearMetres: seen.clear })
          }
        }
        if (met && met >= past) {
          supported++
          errors.push(seen.error)
          const key = region(atInTo)
          const cell = cells.get(key) ?? {
            point: atInTo,
            from: 0,
            to: 0,
            walls: 0,
            levels: 0,
            cos: 0,
            sin: 0,
          }
          cells.set(key, cell)
          cell[direction]++
          if (Math.abs(y) > 0.95) cell.levels++
          if (Math.abs(y) < 0.25) {
            cell.walls++
            const length2 = x * x + z * z
            cell.cos += (x * x - z * z) / length2
            cell.sin += (2 * x * z) / length2
          }
        } else if (!past && seen.hidden) hidden++
      }
      for (const wall of surfaces) {
        if (wall.heights.length < 5 || span(wall.heights) < 1 || span(wall.widths) < 0.4) continue
        if (crossed.some((w) => corroborated(w, wall))) disputedWalls++
        crossed.push(wall)
      }
      if (supported - before >= 5) {
        frames.push(f.index)
        if (cameras.every((camera) => apart(camera, f))) cameras.push(f)
      }
    }
    if (!disputedWalls && crossesWall(conflictsOnWalls)) disputedWalls++
    return {
      frames,
      viewpoints: cameras.length,
      sampled,
      supported,
      contradicted,
      hidden,
      overlapShare: supported / Math.max(1, sampled),
    }
  }

  const first = from.filter((f) => f.held)
  const second = to.filter((f) => f.held)
  const a = measure(first, second, transform, 'from')
  const b = measure(second, first, invert(transform), 'to')
  const shared = [...cells.values()].filter((cell) => cell.from >= 2 && cell.to >= 2)
  const range = (axis: number) => {
    const values = shared.map((cell) => cell.point[axis])
    return values.length ? Math.max(...values) - Math.min(...values) : 0
  }
  let span2 = 0
  for (let i = 1; i < shared.length; i++) {
    const [x, , z] = shared[i].point
    for (let j = 0; j < i; j++) {
      const [u, , v] = shared[j].point
      span2 = Math.max(span2, (x - u) ** 2 + (z - v) ** 2)
    }
  }
  const spreadMetres = Math.sqrt(span2)
  const heightMetres = range(1)
  const walls = shared.filter((cell) => cell.walls >= 4)
  const levelRegions = shared.filter((cell) => cell.levels >= 4).length
  const cos = walls.reduce((s, c) => s + c.cos / c.walls, 0)
  const sin = walls.reduce((s, c) => s + c.sin / c.walls, 0)
  const horizontalConstraint = walls.length ? (1 - Math.hypot(cos, sin) / walls.length) / 2 : 0
  const middle = (values: number[]) => values[values.length >> 1] ?? null
  for (const values of [levels, uprights, errors]) values.sort((x, y) => x - y)
  const levelMedianMetres = middle(levels)
  const { offset: upwardOffsetMetres, unconfirmed: up } = levelOffset(first, second, transform, 'upward')
  const { offset: downwardOffsetMetres, unconfirmed: down } = levelOffset(
    first,
    second,
    transform,
    'downward',
  )
  const unconfirmedLevelOffsetMetres = Math.max(up ?? 0, down ?? 0) || null
  const wallMedianMetres = middle(uprights)
  const { wallOffsetMetres, disputed } = wallOffset(offsets)
  const medianMetres = middle(errors)
  const p90Metres = errors[Math.floor(errors.length * 0.9)] ?? null
  const conflictShare =
    (a.contradicted + b.contradicted) / Math.max(1, errors.length + a.contradicted + b.contradicted)
  const problems: string[] = []
  if ([a, b].some((side) => side.frames.length < 4 || side.viewpoints < 3 || side.supported < 40))
    problems.push('Too few held-out views agree in both directions.')
  if (shared.length < 6 || spreadMetres < 1.5 || heightMetres < 0.6)
    problems.push('The shared patches are too close together.')
  if (walls.length < 3 || horizontalConstraint < 0.08)
    problems.push('The upright surfaces do not constrain both horizontal directions.')
  const displaced = (wallMedianMetres ?? 0) > wallTolerance || disputed
  const uprightsAgree = !problems.length && !displaced && !disputedWalls
  if (levelRegions < 2) problems.push('Too little shared level surface to verify the elevation.')
  if (unconfirmedLevelOffsetMetres !== null)
    problems.push(
      'A possible height conflict needs another view of the same horizontal surface from a different position.',
    )
  const insufficient = problems.length
  if (Math.max(levelMedianMetres ?? 0, upwardOffsetMetres ?? 0, downwardOffsetMetres ?? 0) > levelTolerance)
    problems.push('The held-out level surfaces disagree in height.')
  if (displaced) problems.push('The held-out upright surfaces disagree in position.')
  if (disputedWalls) problems.push('One recording sees through an upright surface in the other.')
  if (conflictShare > 0.25 && multiple([...disputedFrom]) && multiple([...disputedTo]))
    problems.push('Too many surfaces fall in measured free space.')
  if (medianMetres !== null && medianMetres > 0.05) problems.push('The held-out depth residual is too large.')
  return {
    plausible: !problems.length,
    contradicted: problems.length > insufficient,
    problems,
    from: a,
    to: b,
    regions: shared.length,
    spreadMetres,
    heightMetres,
    medianMetres,
    p90Metres,
    worstMetres: errors.at(-1) ?? null,
    conflictShare,
    structural: {
      wallRegions: walls.length,
      levelRegions,
      horizontalConstraint,
      uprightsAgree,
      levelMedianMetres,
      upwardOffsetMetres,
      downwardOffsetMetres,
      unconfirmedLevelOffsetMetres,
      wallMedianMetres,
      wallOffsetMetres,
      disputedWalls,
    },
    contradictions,
  }
}
