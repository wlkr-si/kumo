import {
  lookAt,
  overview,
  type PerspectiveCamera,
  type PlanCamera,
  project,
  readPerspective,
  resized,
} from './camera.ts'
import type { Scan, XYZ } from './capture.ts'
import type { Box, Surface } from './geometry.ts'
import type { geometryOf } from './proposal.ts'
import { type Geometry, load, locate, render } from './render.ts'
import { Refusal } from './select.ts'
import { type Pixel, toStored, type Turn, uprightTurn } from './upright.ts'
import { meshView, roomView } from './view.ts'

export type Layout = ReturnType<typeof geometryOf>
export type Item =
  | { type: 'equipment'; id: string; name: string; box: Layout['boxes'][number] }
  | { type: 'path'; id: string; name: string; path: Layout['paths'][number] }
  | { type: 'point'; id: string; name: string; point: Layout['points'][number] }
export type State = 'visible' | 'hidden' | 'unknown' | 'outside'
export type Seen = { state: State; by?: string }
export type Sight = (point: XYZ) => Seen
export type Run = { state: State; points: XYZ[] }
export type Face = { visible: XYZ[][]; inside: XYZ[][]; normal: XYZ; corners: XYZ[] }
export type Shares = Record<State, number>
export type Trace = { shares: Shares; hiddenBy: string[]; runs: Run[]; faces: Face[] }

const limits = {
  items: 200,
  points: 2000,
  stepMetres: 0.03,
  stepPixels: 12,
  samples: 400,
  cellPixels: 18,
  cells: [2, 9],
  bisections: 7,
  specklePixels: 3,
  speckleMetres: 0.01,
  gapMetres: 0.05,
  gapFraction: 0.03,
  readings: 5,
  behindMetres: 0.002,
  edgeFraction: 0.02,
  shortlist: 6,
  frames: 400,
  coneRadians: 1.2,
  unknownWorth: 0.3,
  wideFraction: 0.35,
}
const viewing = {
  fov: 40,
  trial: [200, 150],
  azimuths: 12,
  elevations: [28, 40, 52],
  least: 0.9,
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

type Reading = (camera: PerspectiveCamera, point: XYZ) => 'front' | 'clear' | null

export async function depthReading(scan: Scan, index: number, turn: Turn): Promise<Reading> {
  const f = scan.frames[index]
  const count = f.width * f.height
  const bytes = (await scan.source.bytes(f.offset, 5 * count)).slice()
  const depth = new DataView(bytes.buffer)
  return (camera, point) => {
    const at = project({ ...camera, near: 0, far: Infinity }, point)
    if (!at) return null
    const [w, h] = turn % 180 ? [f.imageHeight, f.imageWidth] : [f.imageWidth, f.imageHeight]
    const full: Pixel = [((at.x + 0.5) * w) / camera.width - 0.5, ((at.y + 0.5) * h) / camera.height - 0.5]
    const [sx, sy] = toStored(f, turn, full)
    const gx = Math.round((sx * f.width) / f.imageWidth),
      gy = Math.round((sy * f.height) / f.imageHeight)
    const gap = Math.max(limits.gapMetres, limits.gapFraction * at.depth)
    let readings = 0,
      nearer = 0
    for (let y = gy - 1; y <= gy + 1; y++)
      for (let x = gx - 1; x <= gx + 1; x++) {
        if (x < 0 || y < 0 || x >= f.width || y >= f.height) continue
        const k = y * f.width + x
        const d = depth.getFloat32(4 * k, true)
        if (!Number.isFinite(d) || d <= 0 || !bytes[4 * count + k] || bytes[4 * count + k] > 2) continue
        readings++
        if (d < at.depth - gap) nearer++
      }
    if (readings < limits.readings || (nearer && nearer < readings)) return null
    return nearer ? 'front' : 'clear'
  }
}

function coneAround(eye: XYZ, points: XYZ[]) {
  const rays = points.flatMap((p) => {
    const ray = minus(p, eye)
    const far = length(ray)
    return far > 1e-6 ? [between([0, 0, 0], ray, 1 / far)] : []
  })
  const sum = [0, 1, 2].map((k) => rays.reduce((n, ray) => n + ray[k], 0)) as XYZ
  if (length(sum) < 1e-6) return null
  const axis = between([0, 0, 0], sum, 1 / length(sum))
  const wide = Math.max(...rays.map((ray) => angle(dot(ray, axis))))
  return wide > limits.coneRadians ? null : { axis, wide }
}

export function narrowed(geometry: Geometry | null, camera: PerspectiveCamera, items: Item[]) {
  const eye = eyeOf(camera)
  const cone = coneAround(eye, items.flatMap(outlineOf))
  if (!geometry || !cone) return geometry
  const reaches = (x: number, y: number, z: number, size: number) => {
    const ray: XYZ = [x - eye[0], y - eye[1], z - eye[2]]
    const far = length(ray),
      reach = size + limits.gapMetres
    if (far <= reach) return true
    return angle(dot(ray, cone.axis) / far) <= cone.wide + Math.asin(reach / far)
  }
  if (geometry.look === 'surface') {
    const { positions: p, indices, categories } = geometry.mesh
    const kept: number[] = []
    for (let i = 0; i < categories.length; i++) {
      const [a, b, c] = [0, 1, 2].map((k) => 3 * indices[3 * i + k])
      const edge = (q: number) => Math.hypot(p[q] - p[a], p[q + 1] - p[a + 1], p[q + 2] - p[a + 2])
      if (reaches(p[a], p[a + 1], p[a + 2], Math.max(edge(b), edge(c)))) kept.push(i)
    }
    const triple = (values: Uint32Array | Float32Array) =>
      kept.flatMap((i) => [...values.subarray(3 * i, 3 * i + 3)])
    const mesh: Surface = {
      ...geometry.mesh,
      indices: new Uint32Array(triple(indices)),
      categories: Uint8Array.from(kept, (i) => categories[i]),
    }
    return { ...geometry, mesh, normals: new Float32Array(triple(geometry.normals)) } as Geometry
  }
  const { cloud } = geometry
  const kept: number[] = []
  for (let i = 0; i < cloud.radii.length; i++)
    if (
      reaches(cloud.positions[3 * i], cloud.positions[3 * i + 1], cloud.positions[3 * i + 2], cloud.radii[i])
    )
      kept.push(i)
  const triple = (values: Float32Array | Int8Array) =>
    kept.flatMap((i) => [...values.subarray(3 * i, 3 * i + 3)])
  return {
    look: 'colour',
    cloud: {
      ...cloud,
      positions: new Float32Array(triple(cloud.positions)),
      normals: new Int8Array(triple(cloud.normals)),
      radii: Float32Array.from(kept, (i) => cloud.radii[i]),
      confidence: Uint8Array.from(kept, (i) => cloud.confidence[i]),
    },
  } as Geometry
}

function insideBox({ pose: m, width, height, depth }: Layout['boxes'][number], eye: XYZ, point: XYZ) {
  const local = (p: XYZ): XYZ => {
    const d: XYZ = [p[0] - m[12], p[1] - m[13], p[2] - m[14]]
    return [0, 4, 8].map((k) => m[k] * d[0] + m[k + 1] * d[1] + m[k + 2] * d[2]) as XYZ
  }
  const from = local(eye),
    ray = minus(local(point), from)
  let enter = 0,
    leave = 1
  for (const [k, side] of [width, height, depth].entries()) {
    if (Math.abs(ray[k]) < 1e-9) {
      if (Math.abs(from[k]) >= side / 2) return false
      continue
    }
    const [a, b] = [(-side / 2 - from[k]) / ray[k], (side / 2 - from[k]) / ray[k]]
    enter = Math.max(enter, Math.min(a, b))
    leave = Math.min(leave, Math.max(a, b))
  }
  return leave > enter && (1 - enter) * length(ray) > limits.behindMetres
}

export function planSight(camera: PlanCamera): Sight {
  return (point) => ({ state: project(camera, point)?.inside ? 'visible' : 'outside' })
}

export function sightFrom(
  camera: PerspectiveCamera,
  near: Geometry | null,
  cutY: number | null,
  boxes: Layout['boxes'],
  { reading, backup }: { reading?: Reading; backup?: Geometry | null } = {},
): Sight {
  const eye = eyeOf(camera)
  return (point) => {
    const at = project({ ...camera, near: 0, far: Infinity }, point)
    if (!at?.inside) return { state: 'outside' }
    const cover = boxes.find((box) => insideBox(box, eye, point))
    if (cover) return { state: 'hidden', by: `${cover.name} (proposed)` }
    let found = near && locate(camera, near, cutY, point)
    if (backup && found?.state === 'open' && !found.drawn) found = locate(camera, backup, cutY, point)
    if (found?.state === 'cut_away') return { state: 'unknown', by: 'it is above the cut in this view' }
    const shown = reading?.(camera, point) ?? null
    const blocked =
      found?.state === 'hidden' || (!!reading && !!found && 'pastLeftOut' in found && found.pastLeftOut)
    if (blocked) {
      if (shown === 'clear') return { state: 'unknown', by: 'the scan and this photograph disagree' }
      const what = found && 'drawn' in found && found.state === 'hidden' ? found.drawn : null
      const named = what && 'class' in what && what.class !== 'unknown'
      return { state: 'hidden', by: named ? `a scanned ${what.class}` : 'a scanned surface' }
    }
    if (shown === 'front') return { state: 'hidden', by: 'something nearer in the photograph' }
    const met =
      found && 'drawn' in found && (found.drawn || found.state === 'visible' || found.state === 'left_out')
    return met || shown === 'clear'
      ? { state: 'visible' }
      : { state: 'unknown', by: 'nothing was scanned along this line' }
  }
}

function turning(sight: Sight, a: XYZ, b: XYZ, holds: (seen: Seen) => boolean) {
  let low = 0,
    high = 1
  for (let i = 0; i < limits.bisections; i++) {
    const t = (low + high) / 2
    if (holds(sight(between(a, b, t)))) low = t
    else high = t
  }
  return between(a, b, (low + high) / 2)
}

type AnyCamera = PerspectiveCamera | PlanCamera

const pixels = (camera: AnyCamera, a: XYZ, b: XYZ) => {
  const [p, q] = [a, b].map((v) => project(camera, v))
  return p && q ? Math.hypot(p.x - q.x, p.y - q.y) : camera.width
}

function tracePath(camera: AnyCamera, line: XYZ[], sight: Sight, note: (seen: Seen) => void) {
  const total = line.slice(1).reduce((n, b, i) => n + length(minus(b, line[i])), 0)
  const step = Math.max(limits.stepMetres, total / limits.samples)
  const lengths: Shares = { visible: 0, hidden: 0, unknown: 0, outside: 0 }
  const runs: Run[] = []
  const extend = (state: State, a: XYZ, b: XYZ) => {
    lengths[state] += length(minus(b, a))
    const last = runs.at(-1)
    if (last?.state === state) last.points.push(b)
    else runs.push({ state, points: [a, b] })
  }
  let seen = sight(line[0])
  note(seen)
  for (const [i, b] of line.slice(1).entries()) {
    const a = line[i]
    const long = length(minus(b, a))
    const wide = Math.min(pixels(camera, a, b), 2 * camera.width) / limits.stepPixels
    const count = Math.max(1, Math.min(limits.samples, Math.ceil(Math.max(long / step, wide))))
    let from = a
    for (let k = 1; k <= count; k++) {
      const to = between(a, b, k / count)
      const next = sight(to)
      note(next)
      if (next.state !== seen.state) {
        const state = seen.state
        const edge = turning(sight, from, to, (s) => s.state === state)
        extend(state, from, edge)
        extend(next.state, edge, to)
      } else extend(next.state, from, to)
      seen = next
      from = to
    }
  }
  return { runs: withoutSpecks(camera, runs), shares: shared(lengths) }
}

function withoutSpecks(camera: AnyCamera, runs: Run[]) {
  const kept: Run[] = []
  for (const [i, run] of runs.entries()) {
    const ends: [XYZ, XYZ] = [run.points[0], run.points[run.points.length - 1]]
    const speck =
      runs.length > 1 &&
      pixels(camera, ...ends) < limits.specklePixels &&
      length(minus(...ends)) < limits.speckleMetres
    const last = kept.at(-1)
    const next = runs[i + 1]
    if (speck && last) last.points.push(...run.points.slice(1))
    else if (speck && next) next.points.unshift(...run.points.slice(0, -1))
    else if (last?.state === run.state) last.points.push(...run.points.slice(1))
    else kept.push(run)
  }
  return kept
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

function contour(
  grid: Seen[],
  at: (i: number, j: number) => XYZ,
  [across, down]: [number, number],
  sight: Sight,
  holds: (seen: Seen) => boolean,
) {
  const edges = new Map<string, XYZ>()
  const seenAt = (i: number, j: number) => grid[j * (across + 1) + i]
  const crossing = (i: number, j: number, k: number, l: number) => {
    const forward = holds(seenAt(i, j))
    const [a, b] = forward
      ? [
          [i, j],
          [k, l],
        ]
      : [
          [k, l],
          [i, j],
        ]
    const key = [...a, ...b].join()
    const known = edges.get(key) ?? turning(sight, at(a[0], a[1]), at(b[0], b[1]), holds)
    edges.set(key, known)
    return known
  }
  const rings: XYZ[][] = []
  for (let j = 0; j < down; j++) {
    let open: { from: number; to: number } | null = null
    const close = () => {
      if (open) rings.push([at(open.from, j), at(open.to, j), at(open.to, j + 1), at(open.from, j + 1)])
      open = null
    }
    for (let i = 0; i < across; i++) {
      const corners = [
        [i, j],
        [i + 1, j],
        [i + 1, j + 1],
        [i, j + 1],
      ]
      const held = corners.map(([x, y]) => holds(seenAt(x, y)))
      if (held.every(Boolean)) {
        open = { from: open ? (open as { from: number }).from : i, to: i + 1 }
        continue
      }
      close()
      const ring: XYZ[] = []
      for (const [n, [x, y]] of corners.entries()) {
        const [k, l] = corners[(n + 1) % 4]
        if (held[n]) ring.push(at(x, y))
        if (held[n] !== held[(n + 1) % 4]) ring.push(crossing(x, y, k, l))
      }
      if (ring.length > 2) rings.push(ring)
    }
    close()
  }
  return rings
}

const sides = [0, 1, 2].flatMap((axis) =>
  [0, 1].map((side) => {
    const [u, v] = [1 << ((axis + 1) % 3), 1 << ((axis + 2) % 3)]
    const base = side << axis
    return [base, base + u, base + u + v, base + v]
  }),
)

function traceBox(camera: AnyCamera, box: Layout['boxes'][number], sight: Sight, note: (seen: Seen) => void) {
  const faces: Face[] = []
  const edges = new Map<string, [XYZ, XYZ]>()
  const areas: Shares = { visible: 0, hidden: 0, unknown: 0, outside: 0 }
  const step = 1 / 4
  for (const side of sides) {
    const corners = side.map((i) => box.corners[i])
    const middle = between(corners[0], corners[2], 0.5)
    const out = minus(middle, box.centre)
    const normal = between([0, 0, 0], out, 1 / length(out))
    const toward = camera.kind === 'plan' ? normal[1] : dot(normal, minus(eyeOf(camera), middle))
    if (toward <= 1e-6) continue
    const cells = [1, 3].map((n) =>
      Math.min(
        limits.cells[1],
        Math.max(limits.cells[0], Math.ceil(pixels(camera, corners[0], corners[n]) / limits.cellPixels)),
      ),
    ) as [number, number]
    const at = (i: number, j: number) =>
      between(
        between(corners[0], corners[1], i / cells[0]),
        between(corners[3], corners[2], i / cells[0]),
        j / cells[1],
      )
    const grid: Seen[] = []
    for (let j = 0; j <= cells[1]; j++) for (let i = 0; i <= cells[0]; i++) grid.push(sight(at(i, j)))
    grid.forEach(note)
    const area =
      (length(minus(corners[1], corners[0])) * length(minus(corners[3], corners[0]))) / (cells[0] * cells[1])
    for (let j = 0; j < cells[1]; j++)
      for (let i = 0; i < cells[0]; i++)
        for (const [x, y] of [
          [i, j],
          [i + 1, j],
          [i + 1, j + 1],
          [i, j + 1],
        ])
          areas[grid[y * (cells[0] + 1) + x].state] += area * step
    faces.push({
      normal,
      corners,
      visible: contour(grid, at, cells, sight, (seen) => seen.state === 'visible'),
      inside: contour(grid, at, cells, sight, (seen) => seen.state !== 'outside'),
    })
    for (const [n, i] of side.entries()) {
      const j = side[(n + 1) % 4]
      edges.set([Math.min(i, j), Math.max(i, j)].join(), [box.corners[i], box.corners[j]])
    }
  }
  const runs = [...edges.values()].flatMap((edge) => tracePath(camera, edge, sight, () => {}).runs)
  return { runs, faces, shares: shared(areas) }
}

export function traceItem(camera: AnyCamera, item: Item, sight: Sight): Trace {
  const covers = new Set<string>()
  const note = ({ state, by }: Seen) => {
    if (by && (state === 'hidden' || state === 'unknown')) covers.add(by)
  }
  if (item.type === 'equipment') {
    const { runs, faces, shares } = traceBox(camera, item.box, sight, note)
    return { shares, hiddenBy: [...covers], runs, faces }
  }
  if (item.type === 'path') {
    const line = item.path.vertices.map((v) => v.at)
    return { ...tracePath(camera, line, sight, note), hiddenBy: [...covers], faces: [] }
  }
  const seen = sight(item.point.at)
  note(seen)
  const shares: Shares = { visible: 0, hidden: 0, unknown: 0, outside: 0, [seen.state]: 1 }
  return { shares, hiddenBy: [...covers], runs: [{ state: seen.state, points: [item.point.at] }], faces: [] }
}

function worth(items: Item[], stateOf: (point: XYZ) => State) {
  const seen = { visible: 0, unknown: 0, hidden: 0, outside: 0 }
  for (const item of items) {
    const points = keyPoints(item)
    for (const point of points) seen[stateOf(point)] += 1 / points.length / items.length
  }
  return seen
}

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

export async function chooseFrame(
  scan: Scan,
  items: Item[],
  geometry: Geometry | null,
  asked?: number,
): Promise<ChosenFrame> {
  const describe = (frame: number, camera: PerspectiveCamera) => {
    const { tilt, speed } = judge(scan, frame, camera, items)
    return {
      frame,
      tiltDegrees: Math.round(tilt * 10) / 10 + 0,
      turnDegreesPerSecond: speed === null ? null : Math.round(speed),
    }
  }
  const showing: { frame: number; camera: PerspectiveCamera; turn: Turn; score: number }[] = []
  let unusable = 0
  const refusals: Refusal[] = []
  if (asked !== undefined) uprightCamera(scan, asked)
  for (let frame = 0; frame < scan.frames.length; frame++) {
    try {
      const { camera, turn } = uprightCamera(scan, frame)
      const margin = { ...camera, near: 0.05, far: 1000 }
      const inside = worth(items, (point) => {
        const at = project(margin, point)
        if (!at?.inside) return 'outside'
        const edge = limits.edgeFraction * camera.width
        const clear = at.x > edge && at.y > edge && at.x < camera.width - edge && at.y < camera.height - edge
        return clear ? 'visible' : 'unknown'
      })
      const score =
        (inside.visible + limits.unknownWorth * inside.unknown) * judge(scan, frame, camera, items).quality
      if (inside.outside < 1 - 1e-9) showing.push({ frame, camera, turn, score })
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      refusals.push(e)
      unusable++
    }
  }
  const counts = {
    framesChecked: scan.frames.length,
    framesShowingPart: showing.length,
    framesUnusable: unusable,
  }
  if (asked !== undefined) {
    if (!showing.some(({ frame }) => frame === asked))
      throw new Refusal(
        'proposal_outside_frame',
        `Nothing in this proposal is inside photograph ${asked}. ${
          showing.length
            ? `Try frame ${[...showing].sort((a, b) => b.score - a.score)[0].frame}, or leave the frame out and Kumo will choose one.`
            : 'No other frame shows it either.'
        }`,
        'unavailable',
        { frame: asked, ...counts },
      )
    return {
      ...describe(asked, uprightCamera(scan, asked).camera),
      how: 'asked',
      why: 'You asked for this frame.',
      ...counts,
    }
  }
  if (scan.frames.length && unusable === scan.frames.length)
    throw new Refusal(
      refusals[0].issue.code,
      `No frame in this scan can carry an overlay. ${refusals[0].issue.message}`,
      'unavailable',
      counts,
    )
  if (!showing.length)
    throw new Refusal(
      'proposal_outside_frames',
      `No photograph in this scan looks at the proposal, so there is none to mark. ${scan.frames.length} frames were checked. The plan or the 3D view may still show it.`,
      'unavailable',
      counts,
    )
  showing.sort((a, b) => b.score - a.score)
  const readable = showing.slice(0, limits.frames)
  for (const candidate of readable) {
    const reading = await depthReading(scan, candidate.frame, candidate.turn)
    const seen = worth(items, (point) => {
      if (!project(candidate.camera, point)?.inside) return 'outside'
      const shown = reading(candidate.camera, point)
      return shown === 'front' ? 'hidden' : shown ? 'visible' : 'unknown'
    })
    candidate.score *= seen.visible + 0.6 * seen.unknown
  }
  readable.sort((a, b) => b.score - a.score)
  let best: { frame: number; camera: PerspectiveCamera; score: number; visible: number } | null = null
  for (const { frame, camera, turn } of readable.slice(0, limits.shortlist)) {
    const sight = sightFrom(camera, narrowed(geometry, camera, items), null, [], {
      reading: await depthReading(scan, frame, turn),
    })
    const seen = worth(items, (point) => sight(point).state)
    const score =
      (seen.visible + limits.unknownWorth * seen.unknown) * judge(scan, frame, camera, items).quality
    if (!best || score > best.score) best = { frame, camera, score, visible: seen.visible }
  }
  if (!best?.score)
    throw new Refusal(
      'proposal_hidden',
      `Something stands in front of the proposal in every photograph that looks its way, so none would show it. ${showing.length} of ${scan.frames.length} frames were tried. Name a frame to see it drawn as hidden.`,
      'unavailable',
      counts,
    )
  return {
    ...describe(best.frame, best.camera),
    how: 'chosen',
    why: `Of ${scan.frames.length} frames, ${showing.length} look at part of the proposal. This one shows the most of it with the least in front, weighed with how large, level and steady the picture is.`,
    ...counts,
  }
}

export async function chooseView(scan: Scan, items: Item[], solid: Geometry | null) {
  const { points, mesh, geometry } = await load(scan, undefined, true)
  const room = points ? roomView(points, mesh) : meshView(mesh as Surface)
  const outline = items.flatMap(outlineOf)
  const low = [0, 1, 2].map((k) => Math.min(...outline.map((p) => p[k]))) as XYZ,
    high = [0, 1, 2].map((k) => Math.max(...outline.map((p) => p[k]))) as XYZ
  const target = between(low, high, 0.5)
  const half = [0, 1, 2].map((k) => Math.max(viewing.least, (high[k] - low[k]) / 2))
  const around = [...target.map((v, k) => v - half[k]), ...target.map((v, k) => v + half[k])] as Box
  const cut = room.cut !== null && high[1] < room.cut ? room.cut : null
  const [width, height] = viewing.trial
  const lens = { fov: viewing.fov, width, height }
  const recorded = scan.frames.flatMap(({ pose }) => {
    const level = Math.hypot(pose[12] - target[0], pose[14] - target[2])
    return level > 0.2 ? [[(pose[12] - target[0]) / level, (pose[14] - target[2]) / level]] : []
  })
  const familiar = (azimuth: number) => {
    const [x, z] = [Math.sin(azimuth * radians), Math.cos(azimuth * radians)]
    return Math.max(0, ...recorded.map((side) => side[0] * x + side[1] * z))
  }
  let best: {
    score: number
    eye: XYZ
    target: XYZ
    cutY: number | null
    azimuth: number
    elevation: number
  } | null = null
  for (const elevation of viewing.elevations)
    for (let k = 0; k < viewing.azimuths; k++) {
      const azimuth = (room.azimuth + (k * 360) / viewing.azimuths) % 360
      const { eye, target } = overview(around, [], lens, azimuth, elevation)
      const cutY = cut !== null && eye[1] > cut ? cut : null
      const camera = lookAt(eye, target, lens)
      const drawn = render(camera, geometry, cutY)
      const known = solid && solid !== geometry ? render(camera, solid, cutY) : drawn
      const seen = worth(items, (point) => {
        const at = project(camera, point)
        if (!at?.inside) return 'outside'
        const pixel = Math.round(at.y) * width + Math.round(at.x)
        const d = Math.min(drawn.depth[pixel], known.depth[pixel])
        if (!Number.isFinite(d)) return 'unknown'
        return d < at.depth - Math.max(limits.gapMetres, limits.gapFraction * at.depth) ? 'hidden' : 'visible'
      })
      const score =
        (seen.visible + limits.unknownWorth * seen.unknown + 0.01) ** 1.5 *
        Math.sqrt(Math.max(0.05, spreadOf(camera, items))) *
        (1 - 0.6 * drawn.emptyFraction - 0.4 * drawn.leftOutFraction) *
        (recorded.length ? 0.2 + 0.8 * familiar(azimuth) : 1)
      if (!best || score > best.score) best = { score, eye, target, cutY, azimuth, elevation }
    }
  const chosen = best as NonNullable<typeof best>
  const { eye, cutY, azimuth, elevation } = chosen
  return {
    geometry,
    eye,
    target: chosen.target,
    cutY,
    azimuth: Math.round(azimuth),
    elevation,
    fov: viewing.fov,
  }
}

export const sizedTo = (camera: PerspectiveCamera, width: number) =>
  resized(camera, width, Math.max(1, Math.round((width * camera.height) / camera.width)))
