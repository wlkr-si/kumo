import {
  lookAt,
  overview,
  type PerspectiveCamera,
  placeAt,
  type PlanCamera,
  project,
  readPerspective,
  resized,
} from './camera.ts'
import { classes, type Scan, type XYZ } from './capture.ts'
import type { Point } from './drawing.ts'
import type { Box } from './geometry.ts'
import type { geometryOf } from './proposal.ts'
import { type DepthMap, depthMap, type Geometry, load, render } from './render.ts'
import { Refusal } from './select.ts'
import { type Pixel, toStored, type Turn, uprightTurn } from './upright.ts'
import { meshView, type RoomCloud, roomView } from './view.ts'

export type Layout = ReturnType<typeof geometryOf>
export type Item =
  | { type: 'equipment'; id: string; name: string; box: Layout['boxes'][number] }
  | { type: 'path'; id: string; name: string; path: Layout['paths'][number] }
  | { type: 'point'; id: string; name: string; point: Layout['points'][number] }
export type State = 'visible' | 'hidden' | 'unknown' | 'outside'
export type Shares = Record<State, number>
export type Run = { state: State; points: Point[] }
export type Face = { ring: Point[]; clear: Point[][]; normal: XYZ; pixels: number }
export type Trace = {
  shares: Shares
  because: string[]
  runs: Run[]
  faces: Face[]
  dots: { at: Point; state: State }[]
  within: number
}

const limits = {
  items: 200,
  points: 2000,
  samples: 3_000_000,
  lineSamples: 300_000,
  faceSamples: 400,
  linePixels: 1.5,
  speckPixels: 4,
  onSurfaceMetres: 0.03,
  grazeMetres: 0.3,
  gapMetres: 0.05,
  gapFraction: 0.03,
  readings: 5,
  behindMetres: 0.002,
  edgeFraction: 0.02,
  shortlist: 6,
  depthReads: 150,
  coarseFrames: 90,
  closeFrames: 40,
  closeLeaders: 3,
  goodEnough: 0.9,
  trialWidth: 1200,
  trialPixels: 43_200,
  trialSamples: 40_000,
  spreadItems: 40,
  unknownWorth: 0.3,
  wideFraction: 0.35,
}
const viewing = {
  fov: 40,
  trial: [200, 150],
  azimuths: 12,
  elevations: [28, 40, 52],
  least: 0.9,
  points: 120_000,
  finalists: 10,
}
const states: State[] = ['visible', 'hidden', 'unknown', 'outside']
const radians = Math.PI / 180

const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const length = (a: XYZ) => Math.hypot(a[0], a[1], a[2])
export const between = (a: XYZ, b: XYZ, t: number): XYZ =>
  t === 1 ? b : [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
const angle = (cosine: number) => Math.acos(Math.min(1, Math.max(-1, cosine)))
const eyeOf = ({ pose }: PerspectiveCamera): XYZ => [pose[12], pose[13], pose[14]]
const cross = (a: XYZ, b: XYZ): XYZ => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]

export function itemsOf({ boxes, points, paths }: Layout): Item[] {
  const items: Item[] = [
    ...boxes.map((box): Item => ({ type: 'equipment', id: box.id, name: box.name, box })),
    ...paths.map((path): Item => ({ type: 'path', id: path.id, name: path.name, path })),
    ...points.map((point): Item => ({ type: 'point', id: point.id, name: point.label, point })),
  ]
  if (!items.length)
    throw new Refusal(
      'empty_proposal',
      'This revision holds no equipment, points or paths, so there is nothing to show. Add some, or choose another revision.',
      'request',
    )
  if (items.length > limits.items || paths.reduce((n, path) => n + path.vertices.length, 0) > limits.points)
    throw new Refusal(
      'proposal_too_large',
      `A picture can show at most ${limits.items} items and ${limits.points} path points. Make an alternative that holds only what you want to see.`,
      'request',
    )
  return items
}

export function outlineOf(item: Item): XYZ[] {
  if (item.type === 'equipment') return item.box.corners
  return item.type === 'path' ? item.path.vertices.map((v) => v.at) : [item.point.at]
}

function keyPoints(item: Item): XYZ[] {
  if (item.type === 'equipment') return [item.box.centre, ...item.box.corners]
  if (item.type === 'point') return [item.point.at]
  const line = item.path.vertices.map((v) => v.at)
  const lengths = line.slice(1).map((b, i) => length(minus(b, line[i])))
  const total = lengths.reduce((n, v) => n + v, 0)
  if (!total) return [line[0]]
  return Array.from({ length: 13 }, (_, k) => {
    let left = (total * k) / 12,
      i = 0
    while (i < lengths.length - 1 && left > lengths[i]) left -= lengths[i++]
    return between(line[i], line[i + 1], lengths[i] ? Math.min(1, left / lengths[i]) : 0)
  })
}

export function uprightCamera(scan: Pick<Scan, 'frames'>, index: number) {
  const f = scan.frames[index]
  if (!f)
    throw new Refusal(
      'frame_out_of_range',
      scan.frames.length
        ? `There is no frame ${index}. This scan has frames 0 to ${scan.frames.length - 1}.`
        : 'This scan has no camera frames, only a mesh.',
      'request',
      { frames: scan.frames.length },
    )
  const { imageWidth: w, imageHeight: h, pose: m } = f
  const [fx, fy, cx, cy] = f.intrinsics
  const usual = (focal: number) => focal > w / 20 && focal < w * 20
  if (!usual(fx) || !usual(fy) || cx < 0 || cy < 0 || cx > w || cy > h)
    throw new Refusal(
      'missing_calibration',
      `Frame ${index} has no usable camera calibration, so nothing can be placed on its photograph. Choose another frame.`,
      'unavailable',
      { frame: index },
    )
  const turn = uprightTurn(scan, index)
  const [right, up] = [m.slice(0, 3), m.slice(4, 7)]
  const back = (v: number[]) => v.map((n) => -n + 0)
  const [across, above, intrinsics] = (
    {
      0: [right, up, [fx, fy, cx, cy]],
      90: [up, back(right), [fy, fx, h - 1 - cy, cx]],
      180: [back(right), back(up), [fx, fy, w - 1 - cx, h - 1 - cy]],
      270: [back(up), right, [fy, fx, cy, w - 1 - cx]],
    } as Record<Turn, [number[], number[], PerspectiveCamera['intrinsics']]>
  )[turn]
  try {
    const camera = readPerspective({
      kind: 'perspective',
      width: turn % 180 ? h : w,
      height: turn % 180 ? w : h,
      intrinsics,
      pose: [...across, 0, ...above, 0, ...m.slice(8, 11), 0, ...m.slice(12, 15), 1],
      near: 0.05,
      far: 1000,
    })
    return { camera, turn }
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    throw new Refusal(
      'missing_pose',
      `Frame ${index} has no usable camera position, so nothing can be placed on its photograph. Choose another frame.`,
      'unavailable',
      { frame: index },
    )
  }
}

export type AnyCamera = PerspectiveCamera | PlanCamera
export type Bounds = [number, number, number, number]
type Plane = { normal: XYZ; offset: number }
type Look = (x: number, y: number, depth: number, height: number) => number
type Sight = {
  look: Look
  reasons: { state: State; by?: string }[]
  code: (state: State, by?: string) => number
}
type Prepared = { index: number; box: Layout['boxes'][number]; bounds: Bounds; near: number; code: number }

const visibleCode = 1

const wholePicture = ({ width, height }: AnyCamera): Bounds => [-0.5, -0.5, width - 0.5, height - 0.5]

function planesOf(camera: AnyCamera, [x0, y0, x1, y1]: Bounds): Plane[] {
  if (camera.kind === 'plan') {
    const { origin, pixelsPerMetre: scale } = camera
    return [
      { normal: [1, 0, 0], offset: origin[0] + x0 / scale },
      { normal: [-1, 0, 0], offset: -(origin[0] + x1 / scale) },
      { normal: [0, 0, 1], offset: origin[1] + y0 / scale },
      { normal: [0, 0, -1], offset: -(origin[1] + y1 / scale) },
    ]
  }
  const eye = eyeOf(camera)
  const corners = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ].map(([x, y]) => minus(placeAt(camera, x, y, 1), eye))
  const middle = minus(placeAt(camera, (x0 + x1) / 2, (y0 + y1) / 2, 1), eye)
  const sides = corners.map((corner, i): Plane => {
    const normal = cross(corner, corners[(i + 1) % 4])
    const inward = between([0, 0, 0], normal, (dot(normal, middle) < 0 ? -1 : 1) / length(normal))
    return { normal: inward, offset: dot(inward, eye) }
  })
  const forward: XYZ = [-camera.pose[8], -camera.pose[9], -camera.pose[10]]
  return [{ normal: forward, offset: dot(forward, eye) + camera.near }, ...sides]
}

function clipRing(ring: XYZ[], planes: Plane[]) {
  let kept = ring
  for (const { normal, offset } of planes) {
    const next: XYZ[] = []
    for (const [i, a] of kept.entries()) {
      const b = kept[(i + 1) % kept.length]
      const p = dot(normal, a) - offset,
        q = dot(normal, b) - offset
      if (p >= 0) next.push(a)
      if (p >= 0 !== q >= 0) next.push(between(a, b, p / (p - q)))
    }
    kept = next
    if (kept.length < 3) return []
  }
  return kept
}

function clipLine(a: XYZ, b: XYZ, planes: Plane[]): [number, number] | null {
  let from = 0,
    to = 1
  for (const { normal, offset } of planes) {
    const p = dot(normal, a) - offset,
      q = dot(normal, b) - offset
    if (p < 0 && q < 0) return null
    if (p < 0) from = Math.max(from, p / (p - q))
    if (q < 0) to = Math.min(to, p / (p - q))
  }
  return to >= from ? [from, to] : null
}

const pointsOn = (camera: AnyCamera, points: XYZ[]) =>
  points.flatMap((point): Point[] => {
    const at = project(camera, point)
    return at ? [[at.x, at.y]] : []
  })

function areaOf(ring: XYZ[]) {
  let sum: XYZ = [0, 0, 0]
  for (let i = 2; i < ring.length; i++) {
    const part = cross(minus(ring[i - 1], ring[0]), minus(ring[i], ring[0]))
    sum = [sum[0] + part[0], sum[1] + part[1], sum[2] + part[2]]
  }
  return length(sum) / 2
}

function flatArea(ring: Point[]) {
  let sum = 0
  for (const [i, [x, y]] of ring.entries()) {
    const [u, v] = ring[(i + 1) % ring.length]
    sum += x * v - u * y
  }
  return Math.abs(sum) / 2
}

const sides = [0, 1, 2].flatMap((axis) =>
  [0, 1].map((side) => {
    const [u, v] = [1 << ((axis + 1) % 3), 1 << ((axis + 2) % 3)]
    const base = side << axis
    return [base, base + u, base + u + v, base + v]
  }),
)

function facing(camera: AnyCamera, box: Layout['boxes'][number]) {
  return sides.flatMap((side) => {
    const corners = side.map((i) => box.corners[i])
    const middle = between(corners[0], corners[2], 0.5)
    const out = minus(middle, box.centre)
    const normal = between([0, 0, 0], out, 1 / length(out))
    const toward = camera.kind === 'plan' ? normal[1] : dot(normal, minus(eyeOf(camera), middle))
    return toward > 1e-6 ? [{ side, corners, normal }] : []
  })
}

export function around(camera: PerspectiveCamera, items: Item[]) {
  const eye = eyeOf(camera)
  return items.find((item) => {
    if (item.type !== 'equipment') return false
    const { pose: m, width, height, depth, centre } = item.box
    const d = minus(eye, centre)
    return [width, height, depth].every(
      (side, k) =>
        Math.abs(m[4 * k] * d[0] + m[4 * k + 1] * d[1] + m[4 * k + 2] * d[2]) <= side / 2 + camera.near,
    )
  })
}

function extentOf(camera: AnyCamera, items: Item[]): Bounds | null {
  const planes = planesOf(camera, wholePicture(camera))
  const [x0, y0, x1, y1] = boundsOf(
    items.flatMap((item) => {
      if (item.type === 'equipment')
        return facing(camera, item.box).flatMap(({ corners }) => pointsOn(camera, clipRing(corners, planes)))
      const line = outlineOf(item)
      const ends = line.length === 1 ? [line[0], line[0]] : line
      return ends.slice(1).flatMap((b, i) => {
        const inside = clipLine(ends[i], b, planes)
        return inside
          ? pointsOn(
              camera,
              inside.map((t) => between(ends[i], b, t)),
            )
          : []
      })
    }),
  )
  return x1 >= x0 && y1 >= y0 ? [x0, y0, x1, y1] : null
}

type Range = { width: number; low: Float32Array; high: Float32Array; at: (x: number, y: number) => number }

export async function depthRange(
  scan: Scan,
  index: number,
  turn: Turn,
  camera: PerspectiveCamera,
): Promise<Range> {
  const f = scan.frames[index]
  const { width: w, height: h } = f
  const count = w * h
  const bytes = (await scan.source.bytes(f.offset, 5 * count)).slice()
  const depth = new Float32Array(bytes.buffer, 0, count)
  const sure = bytes.subarray(4 * count)
  const low = new Float32Array(count),
    high = new Float32Array(count)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let least = Infinity,
        most = 0,
        readings = 0
      for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++)
        for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
          const k = v * w + u
          const d = depth[k]
          if (!(d > 0 && d < Infinity) || !sure[k] || sure[k] > 2) continue
          readings++
          if (d < least) least = d
          if (d > most) most = d
        }
      if (readings < limits.readings) continue
      low[y * w + x] = least
      high[y * w + x] = most
    }
  const [wide, tall] = turn % 180 ? [f.imageHeight, f.imageWidth] : [f.imageWidth, f.imageHeight]
  const place = (x: number, y: number): Pixel => {
    const full: Pixel = [((x + 0.5) * wide) / camera.width - 0.5, ((y + 0.5) * tall) / camera.height - 0.5]
    const [u, v] = toStored(f, turn, full)
    return [(u * w) / f.imageWidth, (v * h) / f.imageHeight]
  }
  const [o, a, b] = [place(0, 0), place(1, 0), place(0, 1)]
  const at = (x: number, y: number) => {
    const u = Math.round(o[0] + (a[0] - o[0]) * x + (b[0] - o[0]) * y),
      v = Math.round(o[1] + (a[1] - o[1]) * x + (b[1] - o[1]) * y)
    return u < 0 || v < 0 || u >= w || v >= h ? -1 : v * w + u
  }
  return { width: w, low, high, at }
}

function reading(range: Range, x: number, y: number, depth: number) {
  const k = range.at(x, y)
  if (k < 0 || !range.high[k]) return null
  const nearer = depth - Math.max(limits.gapMetres, limits.gapFraction * depth)
  return range.high[k] < nearer ? 'front' : range.low[k] >= nearer ? 'clear' : null
}

export type Layer = { geometry: Geometry; map: DepthMap }

function layerLook(camera: PerspectiveCamera, { geometry, map }: Layer) {
  const { width, height, pose: m } = camera
  const [fx, fy, cx, cy] = camera.intrinsics
  const surface = geometry.look === 'surface'
  const normals = surface ? geometry.normals : geometry.cloud.normals
  const scale = surface ? 1 : 1 / 127
  return (x: number, y: number, depth: number) => {
    const u = Math.min(width - 1, Math.max(0, Math.round(x))),
      v = Math.min(height - 1, Math.max(0, Math.round(y)))
    const at = v * width + u
    const d = map.depth[at]
    if (!(d < Infinity)) return -2
    const gap = depth - d
    if (gap <= limits.onSurfaceMetres) return -1
    const n = 3 * map.source[at]
    if (gap <= limits.grazeMetres) {
      const rx = (u - cx) / fx,
        ry = (cy - v) / fy
      const slope =
        normals[n] * (m[0] * rx + m[4] * ry - m[8]) +
        normals[n + 1] * (m[1] * rx + m[5] * ry - m[9]) +
        normals[n + 2] * (m[2] * rx + m[6] * ry - m[10])
      if (gap * Math.abs(slope) * scale <= limits.onSurfaceMetres) return -1
    }
    return surface ? geometry.mesh.categories[n / 3] : 0
  }
}

function newSight(make: (code: Sight['code']) => Look): Sight {
  const reasons: Sight['reasons'] = [{ state: 'outside' }, { state: 'visible' }]
  const known = new Map<string, number>()
  const code = (state: State, by?: string) => {
    const key = `${state} ${by}`
    const at = known.get(key) ?? reasons.push({ state, by }) - 1
    known.set(key, at)
    return at
  }
  return { look: make(code), reasons, code }
}

const planSight = () => newSight(() => () => visibleCode)

export function sightFrom(
  camera: PerspectiveCamera,
  layers: Layer[],
  { cutY = null, range }: { cutY?: number | null; range?: Range } = {},
): Sight {
  return newSight((code) => {
    const looks = layers.map((layer) => layerLook(camera, layer))
    const behind = classes.map((name) =>
      code('hidden', name === 'unknown' ? 'a scanned surface' : `a scanned ${name}`),
    )
    const nearer = code('hidden', 'something nearer in the photograph')
    const disagree = code('unknown', 'the scan and this photograph disagree')
    const nothing = code('unknown', 'nothing was scanned along this line')
    const above = code('unknown', 'it is above the cut in this view')
    return (x, y, depth, height) => {
      if (cutY !== null && height > cutY) return above
      let found = -2
      for (const look of looks) {
        found = look(x, y, depth)
        if (found !== -2) break
      }
      const shown = range ? reading(range, x, y, depth) : null
      if (found >= 0) return shown === 'clear' ? disagree : (behind[found] ?? behind[0])
      if (shown === 'front') return nearer
      return found === -1 || shown === 'clear' ? visibleCode : nothing
    }
  })
}

function boundsOf(points: Point[]): Bounds {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const [x, y] of points) {
    x0 = Math.min(x0, x)
    y0 = Math.min(y0, y)
    x1 = Math.max(x1, x)
    y1 = Math.max(y1, y)
  }
  return [x0, y0, x1, y1]
}

function coveredBy(camera: PerspectiveCamera, look: Look, covers: Prepared[]): Look {
  if (!covers.length) return look
  const { pose: m } = camera
  const eye = eyeOf(camera)
  const [fx, fy, cx, cy] = camera.intrinsics
  const boxes = covers.map(({ box, bounds, near, code }) => {
    const { pose: p, width, height, depth, centre } = box
    const d = minus(eye, centre)
    const axes = [0, 4, 8].map((k): XYZ => [p[k], p[k + 1], p[k + 2]])
    const turned = axes.map((axis) =>
      [0, 4, 8].map((k) => axis[0] * m[k] + axis[1] * m[k + 1] + axis[2] * m[k + 2]),
    )
    return {
      bounds,
      near,
      code,
      half: [width / 2, height / 2, depth / 2],
      from: axes.map((axis) => dot(axis, d)),
      turned,
    }
  })
  return (x, y, depth, height) => {
    const rx = (x - cx) / fx,
      ry = (cy - y) / fy
    const most = depth - limits.behindMetres / Math.sqrt(rx * rx + ry * ry + 1)
    for (const { bounds, near, code, half, from, turned } of boxes) {
      if (near >= most || x < bounds[0] || y < bounds[1] || x > bounds[2] || y > bounds[3]) continue
      let enter = 0,
        leave = depth
      for (let k = 0; k < 3; k++) {
        const ray = turned[k][0] * rx + turned[k][1] * ry - turned[k][2]
        if (Math.abs(ray) < 1e-9) {
          if (Math.abs(from[k]) >= half[k]) leave = -1
          continue
        }
        const a = (-half[k] - from[k]) / ray,
          b = (half[k] - from[k]) / ray
        enter = Math.max(enter, Math.min(a, b))
        leave = Math.min(leave, Math.max(a, b))
      }
      if (leave > enter && enter < most) return code
    }
    return look(x, y, depth, height)
  }
}

function steadied(cells: Uint16Array, wide: number) {
  const next = cells.slice()
  const around = [-wide - 1, -wide, -wide + 1, -1, 0, 1, wide - 1, wide, wide + 1]
  let borders = 0
  for (let at = wide + 1; at < cells.length - wide - 1; at++) {
    const own = cells[at]
    if (!own) continue
    const right = cells[at + 1],
      below = cells[at + wide]
    const left = cells[at - 1],
      over = cells[at - wide]
    if (
      (right === own || !right) &&
      (below === own || !below) &&
      (left === own || !left) &&
      (over === own || !over)
    )
      continue
    borders++
    let best = own,
      most = 0
    for (const a of around) {
      const code = cells[at + a]
      if (!code || code === best) continue
      let votes = 0,
        mine = 0
      for (const b of around) {
        if (cells[at + b] === code) votes++
        if (cells[at + b] === own) mine++
      }
      if (votes > Math.max(most, mine)) {
        best = code
        most = votes
      }
    }
    next[at] = best
  }
  return { cells: next, borders }
}

function simplified(ring: Point[], tolerance: number) {
  if (ring.length < 5) return ring
  const far = ring.reduce(
    (best, [x, y], i) =>
      Math.hypot(x - ring[0][0], y - ring[0][1]) >
      Math.hypot(ring[best][0] - ring[0][0], ring[best][1] - ring[0][1])
        ? i
        : best,
    0,
  )
  const closed = [...ring, ring[0]]
  const keep = new Uint8Array(closed.length)
  keep[0] = keep[far] = 1
  const spans = [
    [0, far],
    [far, ring.length],
  ]
  for (let span = spans.pop(); span; span = spans.pop()) {
    const [from, to] = span
    const [ax, ay] = closed[from],
      [bx, by] = closed[to]
    const long = Math.hypot(bx - ax, by - ay)
    let worst = tolerance,
      at = -1
    for (let i = from + 1; i < to; i++) {
      const [x, y] = closed[i]
      const off = long
        ? Math.abs((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / long
        : Math.hypot(x - ax, y - ay)
      if (off > worst) {
        worst = off
        at = i
      }
    }
    if (at < 0) continue
    keep[at] = 1
    spans.push([from, at], [at, to])
  }
  return ring.filter((_, i) => keep[i])
}

function ringsOf(cells: Uint16Array, wide: number, code: number) {
  const next = new Map<number, number[]>()
  const link = (from: number, to: number) => {
    const known = next.get(from)
    if (known) known.push(to)
    else next.set(from, [to])
  }
  for (let at = 0; at < cells.length; at++) {
    if (cells[at] !== code) continue
    if (cells[at - wide] !== code) link(at, at + 1)
    if (cells[at + 1] !== code) link(at + 1, at + wide + 1)
    if (cells[at + wide] !== code) link(at + wide + 1, at + wide)
    if (cells[at - 1] !== code) link(at + wide, at)
  }
  const rings: Point[][] = []
  for (const start of next.keys()) {
    while (next.get(start)?.length) {
      const ring: Point[] = []
      let at = start,
        step = 0
      do {
        const ways = next.get(at) as number[]
        const turn = ways.length > 1 ? ways.findIndex((to) => to - at !== step) : 0
        const [to] = ways.splice(Math.max(0, turn), 1)
        if (to - at !== step) ring.push([at % wide, Math.floor(at / wide)])
        step = to - at
        at = to
      } while (at !== start)
      if (flatArea(ring) >= 4) rings.push(simplified(ring, 0.8))
    }
  }
  return rings
}

function fillFace(camera: AnyCamera, look: Look, world: XYZ[], ring: Point[], normal: XYZ, step: number) {
  const [x0, y0, x1, y1] = boundsOf(ring)
  const [ox, oy] = step >= 1 ? [Math.round(x0), Math.round(y0)] : [x0 + step / 2, y0 + step / 2]
  const columns = Math.floor((x1 - ox) / step) + 1,
    rows = Math.floor((y1 - oy) / step) + 1
  const wide = columns + 2
  const cells = new Uint16Array(wide * (Math.max(0, rows) + 2))
  let depthAt = (_x: number, _y: number) => 1
  let heightAt = (_x: number, _y: number, _depth: number) => 0
  if (camera.kind === 'perspective') {
    const { pose: m } = camera
    const [fx, fy, cx, cy] = camera.intrinsics
    const plane = dot(normal, minus(world[0], eyeOf(camera)))
    const across = (normal[0] * m[0] + normal[1] * m[1] + normal[2] * m[2]) / fx,
      down = -(normal[0] * m[4] + normal[1] * m[5] + normal[2] * m[6]) / fy
    const rest = -(normal[0] * m[8] + normal[1] * m[9] + normal[2] * m[10]) - across * cx - down * cy
    depthAt = (x, y) => plane / (rest + across * x + down * y)
    heightAt = (x, y, depth) => m[13] + depth * ((m[1] * (x - cx)) / fx + (m[5] * (cy - y)) / fy - m[9])
  }
  let samples = 0
  for (let j = 0; j < rows; j++) {
    const y = oy + j * step
    let from = Infinity,
      to = -Infinity
    for (const [i, [ax, ay]] of ring.entries()) {
      const [bx, by] = ring[(i + 1) % ring.length]
      if (ay > y === by > y) continue
      const x = ax + ((bx - ax) * (y - ay)) / (by - ay)
      from = Math.min(from, x)
      to = Math.max(to, x)
    }
    if (!(to >= from)) continue
    for (let i = Math.max(0, Math.ceil((from - ox) / step)); i < columns && ox + i * step <= to; i++) {
      const x = ox + i * step
      const depth = depthAt(x, y)
      if (!(depth > 0)) continue
      cells[(j + 1) * wide + i + 1] = look(x, y, depth, heightAt(x, y, depth))
      samples++
    }
  }
  const amounts = new Map<number, number>()
  if (!samples) {
    const middle = [0, 1].map((k) => ring.reduce((n, p) => n + p[k], 0) / ring.length)
    const depth = Math.max(1e-3, depthAt(middle[0], middle[1]))
    const code = look(middle[0], middle[1], depth, heightAt(middle[0], middle[1], depth))
    return {
      amounts: amounts.set(code, 1),
      clear: code === visibleCode ? [ring] : [],
      borders: 0,
      samples: 1,
    }
  }
  const { cells: steady, borders } = steadied(cells, wide)
  let clearCells = 0
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < columns; i++) {
      const code = steady[(j + 1) * wide + i + 1]
      if (!code) continue
      if (code === visibleCode) clearCells++
      amounts.set(code, (amounts.get(code) ?? 0) + depthAt(ox + i * step, oy + j * step) ** 3)
    }
  const clear =
    clearCells === samples
      ? [ring]
      : clearCells
        ? ringsOf(steady, wide, visibleCode).map((part) =>
            part.map(([i, j]): Point => [ox + (i - 1.5) * step, oy + (j - 1.5) * step]),
          )
        : []
  return { amounts, clear, borders, samples }
}

type Piece = { code: number; points: Point[]; metres: number; pixels: number }

function walkLine(camera: AnyCamera, look: Look, line: XYZ[], planes: Plane[], step: number) {
  const pieces: Piece[] = []
  const add = (code: number, points: Point[], metres: number, pixels: number) => {
    const last = pieces.at(-1)
    if (last?.code === code && !code) last.metres += metres
    else if (last?.code !== code) pieces.push({ code, points: [...points], metres, pixels })
    else {
      last.points[last.points.length - 1] = points[points.length - 1]
      last.metres += metres
      last.pixels += pixels
    }
  }
  for (const [i, b] of line.slice(1).entries()) {
    const a = line[i]
    const long = length(minus(b, a))
    if (!long) continue
    const inside = clipLine(a, b, planes)
    if (!inside) {
      add(0, [], long, 0)
      continue
    }
    const [from, to] = inside
    if (from > 0) add(0, [], long * from, 0)
    const [p, q] = [between(a, b, from), between(a, b, to)]
    const [u, v] = [project(camera, p), project(camera, q)]
    if (!u || !v) continue
    const flat = camera.kind === 'plan'
    const [za, zb] = flat ? [1, 1] : [u.depth, v.depth]
    const pixels = Math.hypot(v.x - u.x, v.y - u.y)
    const count = Math.max(1, Math.ceil(pixels / step))
    const along = (t: number) => (t * za) / ((1 - t) * zb + t * za)
    const on = (t: number): Point => [u.x + (v.x - u.x) * t, u.y + (v.y - u.y) * t]
    if (pieces.at(-1)?.code) (pieces.at(-1) as Piece).points.push(on(0))
    for (let k = 0; k < count; k++) {
      const [t0, t1, t] = [k / count, (k + 1) / count, (k + 0.5) / count]
      const [x, y] = on(t)
      const code = look(x, y, 1 / ((1 - t) / za + t / zb), p[1] + (q[1] - p[1]) * along(t))
      add(code, [on(t0), on(t1)], long * (to - from) * (along(t1) - along(t0)), pixels / count)
    }
    if (to < 1) add(0, [], long * (1 - to), 0)
  }
  return pieces
}

function steadyLine(pieces: Piece[], reasons: Sight['reasons']) {
  const kept: Piece[] = []
  for (const [i, piece] of pieces.entries()) {
    const last = kept.at(-1)
    const after = pieces[i + 1]
    const speck = !!piece.code && piece.pixels < limits.speckPixels && pieces.length > 1
    const joins = last?.code ? last.code : after?.code
    const code = speck && joins ? joins : piece.code
    if (last && last.code === code) {
      last.points.push(...piece.points.slice(last.points.length ? 1 : 0))
      last.metres += piece.metres
      last.pixels += piece.pixels
    } else kept.push({ ...piece, code, points: [...piece.points] })
  }
  const runs: Run[] = []
  for (const { code, points } of kept) {
    const { state } = reasons[code]
    if (!code) runs.push({ state, points: [] })
    else if (runs.at(-1)?.state === state) (runs.at(-1) as Run).points.push(...points.slice(1))
    else runs.push({ state, points })
  }
  return { kept, runs: runs.filter((run) => run.points.length > 1) }
}

function tallied(amounts: Map<number, number>, reasons: Sight['reasons']) {
  const totals: Shares = { visible: 0, hidden: 0, unknown: 0, outside: 0 }
  const all = [...amounts.values()].reduce((n, v) => n + v, 0) || 1
  const because: string[] = []
  for (const [code, amount] of [...amounts].sort((a, b) => b[1] - a[1])) {
    const { state, by } = reasons[code]
    totals[state] += amount
    if (by && amount / all >= 0.005) because.push(by)
  }
  return { shares: shared(totals), because: [...new Set(because)] }
}

function shared(amounts: Shares): Shares {
  const total = states.reduce((n, state) => n + amounts[state], 0) || 1
  const result = Object.fromEntries(
    states.map((state) => [state, Math.round((100 * amounts[state]) / total) / 100]),
  ) as Shares
  const largest = states.reduce((a, b) => (amounts[b] > amounts[a] ? b : a))
  const rest = states.reduce((n, state) => n + (state === largest ? 0 : result[state]), 0)
  result[largest] = Math.round(100 * (1 - rest)) / 100
  return result
}

function spread(costs: number[], budget: number) {
  const order = costs.map((_, i) => i).sort((a, b) => costs[a] - costs[b])
  const allowed = costs.slice()
  let left = budget
  for (const [n, i] of order.entries()) {
    allowed[i] = Math.min(costs[i], left / (order.length - n))
    left -= allowed[i]
  }
  return allowed
}

export function traceAll(
  camera: AnyCamera,
  items: Item[],
  sight: Sight,
  { bounds = wholePicture(camera), samples = limits.samples }: { bounds?: Bounds; samples?: number } = {},
): Trace[] {
  const planes = planesOf(camera, bounds)
  const prepared: Prepared[] = []
  const shapes = items.map((item, index) => {
    if (item.type !== 'equipment') return { faces: [], bounds: boundsOf([]) }
    const faces = facing(camera, item.box).map((face) => {
      const world = clipRing(face.corners, planes)
      const ring = pointsOn(camera, world)
      const pixels = flatArea(ring)
      const [x0, y0, x1, y1] = boundsOf(ring)
      const frame = Math.max(0, (x1 - x0) * (y1 - y0)) || 0
      const step = Math.min(
        1,
        Math.max(Math.sqrt(pixels / limits.faceSamples), Math.sqrt(frame) / 1000, 0.01),
      )
      return { ...face, world, ring, step, cost: Math.max(pixels, frame / 4) / step ** 2, pixels }
    })
    const drawn = faces.filter((face) => face.ring.length > 2)
    const own = boundsOf(drawn.flatMap((face) => face.ring))
    if (camera.kind === 'perspective' && drawn.length)
      prepared.push({
        index,
        box: item.box,
        bounds: own,
        near: Math.min(...drawn.flatMap((face) => face.world.map((p) => project(camera, p)?.depth ?? 0))),
        code: sight.code('hidden', `${item.name} (proposed)`),
      })
    return { faces, bounds: own }
  })
  const looks = items.map((item, index) => {
    if (camera.kind === 'plan') return { look: sight.look, covers: 0 }
    const own =
      item.type === 'equipment'
        ? shapes[index].bounds
        : boundsOf(outlineOf(item).flatMap((p) => pointsOn({ ...camera, near: 0 }, [p])))
    const wide = item.type === 'path' ? wholePicture(camera) : own
    const covers = prepared.filter(
      ({ index: other, bounds: [x0, y0, x1, y1] }) =>
        other !== index && x0 <= wide[2] + 1 && x1 >= wide[0] - 1 && y0 <= wide[3] + 1 && y1 >= wide[1] - 1,
    )
    return { look: coveredBy(camera, sight.look, covers), covers: covers.length }
  })
  const costs = shapes.map(
    ({ faces }, i) =>
      faces.reduce((n, face) => n + (face.ring.length > 2 ? face.cost : 0), 0) * (1 + looks[i].covers / 4),
  )
  const allowed = spread(costs, samples)
  const lines = items.map((item, i) => {
    if (item.type === 'path') return [outlineOf(item)]
    if (item.type === 'point') return []
    const edges = new Map<string, XYZ[]>()
    for (const { side } of shapes[i].faces)
      for (const [n, a] of side.entries()) {
        const b = side[(n + 1) % 4]
        edges.set([Math.min(a, b), Math.max(a, b)].join(), [item.box.corners[a], item.box.corners[b]])
      }
    return [...edges.values()]
  })
  const segments = lines.reduce((n, all) => n + all.reduce((m, line) => m + line.length - 1, 0), 0)
  const linePixels = Math.max(
    limits.linePixels,
    (segments * Math.hypot(camera.width, camera.height)) / 4 / Math.min(limits.lineSamples, samples),
  )
  return items.map((item, i): Trace => {
    const { look } = looks[i]
    const { reasons } = sight
    if (item.type === 'point' || (item.type === 'path' && !item.path.lengthMetres)) {
      const place = outlineOf(item)[0]
      const on = project(camera, place)
      const inside = on && clipLine(place, place, planes)
      const code = inside ? look(on.x, on.y, on.depth, place[1]) : 0
      return {
        ...tallied(new Map([[code, 1]]), reasons),
        runs: [],
        faces: [],
        dots: inside ? [{ at: [on.x, on.y], state: reasons[code].state }] : [],
        within: 0,
      }
    }
    if (item.type === 'path') {
      const [line] = lines[i]
      const { kept, runs } = steadyLine(walkLine(camera, look, line, planes, linePixels), reasons)
      const amounts = new Map<number, number>()
      for (const { code, metres } of kept) amounts.set(code, (amounts.get(code) ?? 0) + metres)
      const long = kept.reduce((n, piece) => n + piece.pixels, 0)
      const dots = line.flatMap((place): Trace['dots'] => {
        const on = project(camera, place)
        if (!on || !clipLine(place, place, planes)) return []
        const near = runs.find((run) => run.points.some(([x, y]) => Math.hypot(x - on.x, y - on.y) < 0.01))
        return near ? [{ at: [on.x, on.y], state: near.state }] : []
      })
      return {
        ...tallied(amounts, reasons),
        runs,
        faces: [],
        dots,
        within: Math.min(1, ((kept.length - 1) * linePixels) / 2 / (long || 1)),
      }
    }
    const amounts = new Map<number, number>()
    const coarse = costs[i] > allowed[i] ? Math.ceil(Math.sqrt(costs[i] / Math.max(1, allowed[i]))) : 1
    let borders = 0,
      taken = 0
    const faces = shapes[i].faces.flatMap(({ corners, normal, world, ring, pixels, step }): Face[] => {
      const whole = areaOf(corners)
      const inside = ring.length > 2 ? Math.min(1, areaOf(world) / whole) : 0
      if (inside < 1 - 1e-9) amounts.set(0, (amounts.get(0) ?? 0) + whole * (1 - inside))
      if (!inside) return []
      const filled = fillFace(camera, look, world, ring, normal, step * coarse)
      const all = [...filled.amounts.values()].reduce((n, v) => n + v, 0)
      for (const [code, amount] of filled.amounts)
        amounts.set(code, (amounts.get(code) ?? 0) + (whole * inside * amount) / all)
      borders += filled.borders
      taken += filled.samples
      return [{ ring, clear: filled.clear, normal, pixels }]
    })
    const runs = lines[i].flatMap(
      (edge) => steadyLine(walkLine(camera, look, edge, planes, linePixels), reasons).runs,
    )
    return {
      ...tallied(amounts, reasons),
      runs,
      faces,
      dots: [],
      within: Math.min(1, borders / 2 / (taken || 1)),
    }
  })
}

function worth(traces: Trace[]) {
  const seen: Shares = { visible: 0, unknown: 0, hidden: 0, outside: 0 }
  for (const { shares } of traces) for (const state of states) seen[state] += shares[state] / traces.length
  return seen
}

export const planTraces = (camera: PlanCamera, items: Item[], bounds: Bounds) =>
  traceAll(camera, items, planSight(), { bounds })

export const showsNothing = (traces: Trace[]) =>
  traces.every(({ faces, runs, dots }) => !faces.length && !runs.length && !dots.length)

function spreadOf(camera: PerspectiveCamera, items: Item[]) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const point of items.flatMap(keyPoints)) {
    const at = project(camera, point)
    if (!at?.inside) continue
    x0 = Math.min(x0, at.x)
    x1 = Math.max(x1, at.x)
    y0 = Math.min(y0, at.y)
    y1 = Math.max(y1, at.y)
  }
  if (x1 < x0) return 0
  return Math.hypot(x1 - x0, y1 - y0) / Math.hypot(camera.width, camera.height)
}

function steadiness(scan: Scan, index: number, away: number) {
  const f = scan.frames[index]
  const speeds = [index - 1, index + 1].flatMap((other) => {
    const g = scan.frames[other]
    if (!g) return []
    const seconds = Math.abs(g.time - f.time)
    if (!(seconds > 0) || seconds > 1) return []
    const forward = (h: typeof f): XYZ => [h.pose[8], h.pose[9], h.pose[10]]
    const moved = Math.hypot(...[12, 13, 14].map((k) => g.pose[k] - f.pose[k]))
    return [(angle(dot(forward(f), forward(g))) + moved / Math.max(0.3, away)) / seconds]
  })
  return speeds.length ? speeds.reduce((n, v) => n + v, 0) / speeds.length / radians : null
}

export type ChosenFrame = {
  frame: number
  how: 'asked' | 'chosen'
  why: string
  framesChecked: number
  framesShowingPart: number
  framesUnusable: number
  framesInside: number
  framesComparedClosely: number
  tiltDegrees: number
  turnDegreesPerSecond: number | null
}

function judge(scan: Scan, index: number, camera: PerspectiveCamera, items: Item[]) {
  const points = items.flatMap(keyPoints)
  const away = points.reduce((n, p) => n + length(minus(p, eyeOf(camera))), 0) / points.length
  const tilt = Math.atan2(camera.pose[1], Math.hypot(camera.pose[5], camera.pose[9])) / radians
  const speed = steadiness(scan, index, away)
  const level = Math.max(0.5, Math.cos(2 * tilt * radians))
  const large = Math.sqrt(Math.min(1, Math.max(0.02, spreadOf(camera, items) / limits.wideFraction)))
  return { tilt, speed, quality: (large * level) / (1 + (speed ?? 0) / 90) }
}

const some = <T>(all: T[], most: number) => {
  const every = Math.max(1, Math.ceil(all.length / most))
  return all.filter((_, i) => i % every === 0)
}

const insideRefusal = (item: Item, what: string, details: Record<string, unknown> = {}) =>
  new Refusal(
    'camera_inside_proposal',
    `${what} is inside "${item.name}" as proposed, so there is nothing to see it from. Choose another, or leave the choice to Kumo.`,
    'unavailable',
    { item: item.id, ...details },
  )

export function requireOutside(camera: PerspectiveCamera, items: Item[], what: string) {
  const item = around(camera, items)
  if (item) throw insideRefusal(item, what)
}

type Candidate = {
  frame: number
  camera: PerspectiveCamera
  turn: Turn
  score: number
  quality: number
}

async function closeLook(
  scan: Scan,
  items: Item[],
  geometry: Geometry | null,
  candidate: Candidate,
  asItWas: boolean,
) {
  const { frame, turn, quality } = candidate
  const full = sizedTo(candidate.camera, limits.trialWidth)
  const extent = extentOf(full, items)
  if (!extent) return 0
  const area = (extent[2] - extent[0] + 2) * (extent[3] - extent[1] + 2)
  const scale = Math.min(1, Math.sqrt(limits.trialPixels / area))
  const camera = sizedTo(candidate.camera, Math.max(1, Math.round(limits.trialWidth * scale)))
  const [x0, y0, x1, y1] = (extentOf(camera, items) ?? wholePicture(camera)).map(Math.round)
  const [left, top] = [Math.max(0, x0 - 1), Math.max(0, y0 - 1)]
  const [fx, fy, cx, cy] = camera.intrinsics
  const part: PerspectiveCamera = {
    ...camera,
    width: Math.min(camera.width, x1 + 2) - left,
    height: Math.min(camera.height, y1 + 2) - top,
    intrinsics: [fx, fy, cx - left, cy - top],
  }
  const layers = geometry ? [{ geometry, map: depthMap(part, geometry, null, true) }] : []
  const whole = asItWas ? await depthRange(scan, frame, turn, camera) : null
  const range = whole ? { ...whole, at: (x: number, y: number) => whole.at(x + left, y + top) } : undefined
  const traces = traceAll(part, items, sightFrom(part, layers, { range }), { samples: limits.trialSamples })
  const seen = worth(traces)
  return showsNothing(traces) ? 0 : (seen.visible + limits.unknownWorth * seen.unknown) * quality
}

export async function chooseFrame(
  scan: Scan,
  items: Item[],
  geometry: Geometry | null,
  asked?: number,
  asItWas = true,
): Promise<ChosenFrame> {
  const few = some(items, limits.spreadItems)
  const points = few.map(keyPoints)
  const describe = (frame: number, camera: PerspectiveCamera) => {
    const { tilt, speed } = judge(scan, frame, camera, few)
    return {
      frame,
      tiltDegrees: Math.round(tilt * 10) / 10 + 0,
      turnDegreesPerSecond: speed === null ? null : Math.round(speed),
    }
  }
  const mean = (stateOf: (point: XYZ) => number) =>
    points.reduce((n, all) => n + all.reduce((m, p) => m + stateOf(p), 0) / all.length, 0) / points.length
  const showing: Candidate[] = []
  const refusals: Refusal[] = []
  let framesInside = 0
  const wanted = asked === undefined ? null : uprightCamera(scan, asked)
  for (let frame = 0; frame < scan.frames.length; frame++) {
    try {
      const { camera, turn } = uprightCamera(scan, frame)
      const inner = around(camera, items)
      if (inner) {
        if (frame === asked) throw insideRefusal(inner, `The camera of photograph ${frame}`, { frame })
        framesInside++
        continue
      }
      const edge = limits.edgeFraction * camera.width
      const inside = mean((point) => {
        const at = project(camera, point)
        if (!at?.inside) return 0
        const clear = at.x > edge && at.y > edge && at.x < camera.width - edge && at.y < camera.height - edge
        return clear ? 1 : limits.unknownWorth
      })
      if (!inside && !extentOf(camera, items)) continue
      const { quality } = judge(scan, frame, camera, few)
      showing.push({ frame, camera, turn, quality, score: Math.max(0.02, inside) * quality })
    } catch (e) {
      if (!(e instanceof Refusal) || e.issue.code === 'camera_inside_proposal') throw e
      refusals.push(e)
    }
  }
  const counts = {
    framesChecked: scan.frames.length,
    framesShowingPart: showing.length,
    framesUnusable: refusals.length,
    framesInside,
    framesComparedClosely: 0,
  }
  showing.sort((a, b) => b.score - a.score || a.frame - b.frame)
  if (wanted) {
    if (!showing.some(({ frame }) => frame === asked))
      throw new Refusal(
        'proposal_outside_frame',
        `Nothing in this proposal is inside photograph ${asked}. ${
          showing.length
            ? `Try frame ${showing[0].frame}, or leave the frame out and Kumo will choose one.`
            : 'No other frame shows it either.'
        }`,
        'unavailable',
        { frame: asked, ...counts },
      )
    return {
      ...describe(asked as number, wanted.camera),
      how: 'asked',
      why: 'You asked for this frame.',
      ...counts,
    }
  }
  if (scan.frames.length && refusals.length === scan.frames.length)
    throw new Refusal(
      refusals[0].issue.code,
      `No frame in this scan can carry an overlay. ${refusals[0].issue.message}`,
      'unavailable',
      counts,
    )
  if (!showing.length)
    throw new Refusal(
      'proposal_outside_frames',
      `No photograph in this scan looks at the proposal, so there is none to mark. ${scan.frames.length} frames were checked${
        framesInside ? `, and in ${framesInside} the camera was inside something proposed` : ''
      }. The plan or the 3D view may still show it.`,
      'unavailable',
      counts,
    )
  const read = new Map<number, Candidate & { seen: number }>()
  const best = () => [...read.values()].sort((a, b) => b.seen - a.seen || a.frame - b.frame)
  const examine = async (candidates: Candidate[]) => {
    for (const candidate of candidates) {
      if (read.has(candidate.frame)) continue
      if (read.size >= limits.depthReads) return
      const enough = best()[limits.shortlist - 1]
      if (enough && candidate.score <= enough.seen) return
      const { frame, camera, turn } = candidate
      const range = await depthRange(scan, frame, turn, camera)
      let all = 0
      const seen = mean((point) => {
        const at = project(camera, point)
        if (!at?.inside) return 0
        all++
        const shown = asItWas ? reading(range, at.x, at.y, at.depth) : 'clear'
        return shown === 'front' ? 0 : shown ? 1 : 0.6
      })
      const inside = mean((point) => (project(camera, point)?.inside ? 1 : 0))
      read.set(frame, { ...candidate, seen: candidate.score * (all ? seen / inside : 0.6) })
    }
  }
  const every = Math.max(1, Math.ceil(showing.length / limits.coarseFrames))
  const inOrder = [...showing].sort((a, b) => a.frame - b.frame)
  const byScore = (a: Candidate, b: Candidate) => b.score - a.score || a.frame - b.frame
  await examine(inOrder.filter((_, i) => i % every === 0).sort(byScore))
  const leaders = best().slice(0, 4)
  await examine(
    inOrder
      .filter((_, i) =>
        leaders.some(({ frame }) => Math.abs(inOrder.findIndex((c) => c.frame === frame) - i) < every),
      )
      .sort(byScore),
  )
  const close = new Map<number, number>()
  const compare = async (candidates: Candidate[]) => {
    for (const one of candidates)
      if (!close.has(one.frame)) close.set(one.frame, await closeLook(scan, items, geometry, one, asItWas))
  }
  const ranked = () =>
    inOrder
      .filter(({ frame }) => close.has(frame))
      .sort((a, b) => (close.get(b.frame) ?? 0) - (close.get(a.frame) ?? 0) || a.frame - b.frame)
  await compare(best().slice(0, limits.shortlist))
  const reach = (close.get(ranked()[0].frame) ?? 0) / limits.goodEnough
  const could = inOrder.filter((one) => one.score > reach)
  if (could.length) {
    const gap = Math.max(1, Math.ceil(could.length / limits.closeFrames))
    await compare(could.filter((_, i) => i % gap === 0))
    for (let step = gap >> 1; step; step >>= 1) {
      const near = ranked()
        .slice(0, limits.closeLeaders)
        .map((one) => could.indexOf(one))
      await compare(could.filter((_, i) => near.some((at) => at >= 0 && Math.abs(at - i) === step)))
    }
  }
  const [first] = ranked()
  const compared = { ...counts, framesComparedClosely: close.size }
  if (!close.get(first.frame))
    throw new Refusal(
      'proposal_hidden',
      `Something stands in front of the proposal in every photograph Kumo compared closely. ${showing.length} of ${scan.frames.length} frames look its way and ${close.size} of those were compared. Name a frame to see it drawn as hidden.`,
      'unavailable',
      compared,
    )
  return {
    ...describe(first.frame, first.camera),
    how: 'chosen',
    why: `Of ${scan.frames.length} frames, ${showing.length} look at part of the proposal. Kumo compared ${close.size} of them closely, and this is the best of those: it shows the most of the proposal with the least in front, weighed with how large, level and steady the picture is.`,
    ...compared,
  }
}

function thinned(cloud: RoomCloud): Geometry {
  const every = Math.max(1, Math.ceil(cloud.radii.length / viewing.points))
  if (every === 1) return { look: 'colour', cloud }
  const total = Math.floor(cloud.radii.length / every)
  const positions = new Float32Array(3 * total),
    normals = new Int8Array(3 * total),
    colors = new Uint8Array(3 * total)
  for (let i = 0; i < total; i++)
    for (let k = 0; k < 3; k++) {
      positions[3 * i + k] = cloud.positions[3 * i * every + k]
      normals[3 * i + k] = cloud.normals[3 * i * every + k]
      colors[3 * i + k] = cloud.colors[3 * i * every + k]
    }
  const radii = Float32Array.from({ length: total }, (_, i) => cloud.radii[i * every] * Math.sqrt(every))
  return { look: 'colour', cloud: { ...cloud, positions, normals, colors, radii } }
}

type Angle = { eye: XYZ; target: XYZ; cutY: number | null; azimuth: number; elevation: number }

export async function chooseView(scan: Scan, items: Item[], solid: Geometry | null) {
  const colour = scan.frames.length ? await geometryOfLook(scan, 'colour') : null
  const geometry = colour ?? solid ?? (await load(scan, undefined, true)).geometry
  const mesh = solid?.look === 'surface' ? solid.mesh : null
  const trial = geometry.look === 'colour' ? thinned(geometry.cloud) : geometry
  const room = geometry.look === 'colour' ? roomView(geometry.cloud, mesh) : meshView(geometry.mesh)
  const outline = items.flatMap(outlineOf)
  const low = [0, 1, 2].map((k) => Math.min(...outline.map((p) => p[k]))) as XYZ,
    high = [0, 1, 2].map((k) => Math.max(...outline.map((p) => p[k]))) as XYZ
  const middle = between(low, high, 0.5)
  const half = [0, 1, 2].map((k) => Math.max(viewing.least, (high[k] - low[k]) / 2))
  const box = [...middle.map((v, k) => v - half[k]), ...middle.map((v, k) => v + half[k])] as Box
  const cut = room.cut !== null && high[1] < room.cut ? room.cut : null
  const [width, height] = viewing.trial
  const lens = { fov: viewing.fov, width, height }
  const recorded = scan.frames.flatMap(({ pose }) => {
    const level = Math.hypot(pose[12] - middle[0], pose[14] - middle[2])
    return level > 0.2 ? [[(pose[12] - middle[0]) / level, (pose[14] - middle[2]) / level]] : []
  })
  const familiar = (azimuth: number) => {
    const [x, z] = [Math.sin(azimuth * radians), Math.cos(azimuth * radians)]
    return Math.max(0, ...recorded.map((side) => side[0] * x + side[1] * z))
  }
  const seenFrom = (camera: PerspectiveCamera, layers: Layer[], cutY: number | null) => {
    const sight = sightFrom(camera, layers, { cutY })
    const traces = traceAll(camera, items, sight, { samples: limits.trialSamples })
    const seen = worth(traces)
    return {
      clear: (seen.visible + limits.unknownWorth * seen.unknown + 0.01) ** 1.5,
      broad: traces.reduce((n, { faces }) => n + faces.reduce((m, face) => m + face.pixels, 0), 0),
    }
  }
  const angles = viewing.elevations.flatMap((elevation) =>
    Array.from({ length: viewing.azimuths }, (_, k) => {
      const azimuth = (room.azimuth + (k * 360) / viewing.azimuths) % 360
      const { eye, target } = overview(box, [], lens, azimuth, elevation)
      const cutY = cut !== null && eye[1] > cut ? cut : null
      const camera = lookAt(eye, target, lens)
      const drawn = render(camera, trial, cutY)
      const layer: Layer = { geometry: trial, map: drawn }
      const fixed =
        Math.sqrt(Math.max(0.05, spreadOf(camera, items))) *
        (1 - 0.6 * drawn.emptyFraction - 0.4 * drawn.leftOutFraction) *
        (recorded.length ? 0.1 + 0.9 * familiar(azimuth) ** 2 : 1)
      const angle: Angle = { eye, target, cutY, azimuth: Math.round(azimuth), elevation }
      return { angle, camera, layer, fixed, ...seenFrom(camera, [layer], cutY) }
    }),
  )
  const broadest = Math.max(1e-6, ...angles.map((one) => one.broad))
  const solids = items.some((item) => item.type === 'equipment')
  const score = ({ fixed, clear, broad }: (typeof angles)[number]) =>
    fixed * clear * (solids ? 0.2 + 0.8 * Math.sqrt(broad / broadest) : 1)
  angles.sort((a, b) => score(b) - score(a))
  const finalists = angles.slice(0, viewing.finalists).map((one) => {
    if (!solid || solid === geometry) return one
    const map = depthMap(one.camera, solid, one.angle.cutY)
    const layers = [one.layer, { geometry: solid, map }]
    return { ...one, ...seenFrom(one.camera, layers, one.angle.cutY) }
  })
  const { angle } = finalists.reduce((a, b) => (score(b) > score(a) ? b : a))
  return { geometry, ...angle, fov: viewing.fov, tried: angles.length }
}

const loaded = new WeakMap<Scan, Partial<Record<Geometry['look'], Promise<Geometry | null>>>>()

export function geometryOfLook(scan: Scan, look: Geometry['look']) {
  const known = loaded.get(scan) ?? {}
  loaded.set(scan, known)
  known[look] ??= load(scan, look, false).then(
    ({ geometry }) => geometry,
    (e) => {
      if (!(e instanceof Refusal)) throw e
      return null
    },
  )
  return known[look]
}

export const sizedTo = (camera: PerspectiveCamera, width: number) =>
  resized(camera, width, Math.max(1, Math.round((width * camera.height) / camera.width)))
