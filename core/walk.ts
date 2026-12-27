import { describeCamera, lookAt, type PerspectiveCamera, placeAt, project, resized } from './camera.ts'
import { type Scan, transform as apply, type XYZ } from './capture.ts'
import { cleared, clearing, paint, type Shape, shapesOf } from './drawfit.ts'
import {
  cellAt,
  findSpot,
  type Home,
  type HomeOpening,
  type HomeRoute,
  type HomeThing,
  type HomeWall,
  isOpen,
  type Part,
  routeBetween,
  type Storey,
  worstDoubt,
} from './home.ts'
import { roomFor } from './layout.ts'
import { buildMassing, boxOf, cellIs, cleaned, drawMassing, hatched, insideBox, looked, type Massing, measureMassing, type Simple, type Solid, onWall, spareOf, type Surfaces, surfacesOf, within } from './massing.ts'
import { uprightCamera } from './overlay.ts'
import { type Flat, planCell } from './plan.ts'
import { type Document, empty, geometryOf } from './proposal.ts'
import type { OpenedScan } from './recording.ts'
import { depthMap, render } from './render.ts'
import { Refusal } from './select.ts'
import type { RoomCloud } from './view.ts'

const settings = {
  eye: 1.5,
  pitch: 0.12,
  size: [1200, 900],
  fov: { walk: 62, around: 72 },
  before: 0.9,
  ahead: 1.3,
  step: 1.7,
  most: 12,
  clear: 0.2,
  near: 1,
  turned: 35,
  block: 0.5,
  same: 0.03,
  better: 0.9,
  limit: 0.05,
  hidden: 0.06,
  leftOut: 0.1,
  free: 0.2,
  wider: 2.5,
  dense: 0.35,
  enough: 0.004,
  looks: 4,
  furnished: 0.005,
  pictured: 0.0006,
  recorded: 10,
  fragment: 0.15,
  stand: 0.3,
  strip: 12,
}

export const walkLooks = ['detailed', 'architectural'] as const
export type WalkLook = (typeof walkLooks)[number]
export const walkStates = ['now', 'proposed'] as const
export type WalkState = (typeof walkStates)[number]
export type Source = { part: Part; opened: OpenedScan; scan: Scan }
export type Layout = {
  part: Part
  document: Document
  proposal: { id: string; name: string }
  alternative: { id: string; name: string }
  revision: number
}
export type Station = {
  name: string
  room: number | null
  kind: 'around' | 'walk' | 'doorway' | 'opening' | 'given'
  shot: Shot
  camera: PerspectiveCamera
}
export type Shot = { eye: XYZ; target: XYZ; fov: number }
type Line = { id: string; name: string; at: XYZ[] }
export type Scene = {
  state: WalkState
  cloud: RoomCloud
  from: Uint8Array
  parts: Part[]
  flipped: RoomCloud
  wider: RoomCloud
  surfaces: Surfaces
  massing: Massing
  shapes: Shape[]
  lines: Line[]
  spots: { id: string; name: string; at: XYZ }[]
  taken: HomeThing[]
  along: HomeThing[]
  gone: { thing: HomeThing; by: Part }[]
}

const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const flatDot = (a: Flat, b: Flat) => a[0] * b[0] + a[1] * b[1]
const gap = (a: Flat, b: Flat) => Math.hypot(a[0] - b[0], a[1] - b[1])
const mix = (a: Flat, b: Flat, t: number): Flat => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
const isAtWall = ({ along, normal, offset, low, high }: HomeWall, [x, , z]: XYZ, by: number) => {
  const run = flatDot([x, z], along)
  return Math.abs(flatDot([x, z], normal) - offset) < by && run > low.at - by && run < high.at + by
}
const tidy = (v: number, places = 3) => Number(v.toFixed(places)) + 0
const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]
export const listed = (names: string[]) => names.join(', ').replace(/, ([^,]*)$/, ' and $1')
const request = (code: string, message: string, details: Record<string, unknown> = {}) => new Refusal(code, message, 'request', details)

function product(a: number[], b: number[]) {
  return Array.from({ length: 16 }, (_, n) => [0, 1, 2, 3].reduce((sum, k) => sum + a[4 * k + (n % 4)] * b[4 * (n >> 2) + k], 0))
}

function inHome(part: Part, cloud: RoomCloud): RoomCloud {
  const m = part.placement.transform
  const positions = new Float32Array(cloud.positions.length)
  const normals = new Int8Array(cloud.normals.length)
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [cloud.positions[i], cloud.positions[i + 1], cloud.positions[i + 2]]
    const [a, b, c] = [cloud.normals[i], cloud.normals[i + 1], cloud.normals[i + 2]]
    for (let k = 0; k < 3; k++) {
      positions[i + k] = m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k]
      normals[i + k] = Math.round(m[k] * a + m[4 + k] * b + m[8 + k] * c)
    }
  }
  return { ...cloud, positions, normals }
}

const recorded = (part: Part) => part.source.plan.recordedAt

type Piece = { part: Part; cloud: RoomCloud; of: Int32Array; surfaces: Surfaces }

function goneSince({ things, walls }: Storey, pieces: Piece[]) {
  return things.flatMap((thing) => {
    const last = thing.readings.map(({ part }) => recorded(part)).sort().at(-1) as string
    const by = thing.missingIn.find((part) => recorded(part) > last)
    if (!by) return []
    let [empty, there] = [0, 0]
    const covers = insideBox({ ...thing, bottom: thing.bottom + 0.05 })
    for (const { part, surfaces } of pieces) {
      if (!thing.readings.some((r) => r.part === part)) continue
      for (let n = 0; n < surfaces.count; n++) {
        const { at, normal } = surfaces.entry(n)
        if (!covers(at, 0.03) || walls.some((wall) => isAtWall(wall, at, 0.08))) continue
        const { past, met } = looked([by], at, normal)
        if (past > met) empty++
        else if (met) there++
      }
    }
    return empty + there > 10 && empty < 2 * there ? [] : [{ thing, by }]
  })
}

function merged(storey: Storey, pieces: Piece[], gone: Scene['gone']): { cloud: RoomCloud; from: Uint8Array } {
  const { leaves, openings, parts } = storey
  if (pieces.length === 1) {
    const { cloud } = pieces[0]
    return { cloud: { ...cloud, reached: [] }, from: new Uint8Array(cloud.radii.length) }
  }
  const blockOf = ([x, y, z]: XYZ) =>
    `${Math.floor(x / settings.block)},${Math.floor(y / settings.block)},${Math.floor(z / settings.block)}`
  const quality = pieces.map(({ surfaces }) => {
    const blocks = new Map<string, [number, number]>()
    for (let n = 0; n < surfaces.count; n++) {
      const { at, radius, count } = surfaces.entry(n)
      const key = blockOf(at)
      const block = blocks.get(key) ?? [0, 0]
      block[0] += radius * count
      block[1] += count
      blocks.set(key, block)
    }
    return blocks
  })
  const fineness = (n: number, key: string) => {
    const block = quality[n].get(key)
    return block ? block[0] / block[1] : Infinity
  }
  const spares = pieces.map(({ part }) => spareOf(part))
  let cells = 0
  const base = pieces.map(({ surfaces }) => {
    const start = cells
    cells += surfaces.count
    return start
  })
  const dropped = new Uint8Array(cells)
  const first = new Uint32Array(cells + 1)
  const covers: number[] = []
  const nearby: number[] = []
  for (const [i, { part, surfaces }] of pieces.entries()) {
    const others = parts.filter((other) => other !== part)
    const doors = [
      ...leaves.flatMap(({ part: own, by, ends }) => (own === part && by && by !== 'label' ? [ends] : [])),
      ...openings.filter((o) => isOpen(o) && [o, ...(o.other ? [o.other] : [])].some((x) => x.shut.some((s) => s.part === part))).map((o) => o.ends),
    ]
    const left = gone
      .filter(({ thing }) => thing.readings.some((r) => r.part === part))
      .map(({ thing, by }) => ({ thing, by, covers: insideBox(thing) }))
    for (let n = 0; n < surfaces.count; n++) {
      const id = base[i] + n
      first[id] = covers.length
      const { at, normal } = surfaces.entry(n)
      const flat: Flat = [at[0], at[2]]
      const byDoor = doors.some(([a, b]) => {
        const t = Math.min(1, Math.max(0, flatDot([flat[0] - a[0], flat[1] - a[1]], [b[0] - a[0], b[1] - a[1]]) / (gap(a, b) ** 2 || 1)))
        return gap(flat, mix(a, b, t)) < 0.12
      })
      if (byDoor && Math.abs(normal[1]) < 0.7) {
        const { past, met } = looked(others, at, normal)
        if (past && !met) {
          dropped[id] = 2
          continue
        }
      }
      if (left.some(({ thing, by, covers }) => at[1] > thing.bottom + 0.03 && covers(at, 0.04) && looked([by], at, null).past > 0)) {
        dropped[id] = 2
        continue
      }
      const key = blockOf(at)
      const mine = fineness(i, key)
      for (let j = 0; j < pieces.length; j++) {
        if (j === i) continue
        const theirs = fineness(j, key)
        const better = theirs < settings.better * mine || (theirs * settings.better <= mine && j < i)
        if (!better) continue
        nearby.length = 0
        pieces[j].surfaces.near(at, normal, settings.same + spares[i] + spares[j], undefined, nearby)
        for (const k of nearby) covers.push(base[j] + k)
      }
      if (covers.length > first[id]) dropped[id] = 1
    }
  }
  first[cells] = covers.length
  for (let id = 0; id < cells; id++) {
    if (dropped[id] !== 1) continue
    let other = first[id]
    while (other < first[id + 1] && dropped[covers[other]]) other++
    if (other === first[id + 1]) dropped[id] = 0
  }
  let total = 0
  for (const [i, { of }] of pieces.entries()) {
    for (let k = 0; k < of.length; k++) if (!dropped[base[i] + of[k]]) total++
  }
  const out: RoomCloud = {
    ...pieces[0].cloud,
    positions: new Float32Array(3 * total),
    normals: new Int8Array(3 * total),
    colors: new Uint8Array(3 * total),
    radii: new Float32Array(total),
    confidence: new Uint8Array(total),
    reached: [],
  }
  const from = new Uint8Array(total)
  let to = 0
  for (const [i, { cloud, of }] of pieces.entries())
    for (let k = 0; k < of.length; k++) {
      if (dropped[base[i] + of[k]]) continue
      from[to] = i
      for (let c = 0; c < 3; c++) {
        out.positions[3 * to + c] = cloud.positions[3 * k + c]
        out.normals[3 * to + c] = cloud.normals[3 * k + c]
        out.colors[3 * to + c] = cloud.colors[3 * k + c]
      }
      out.radii[to] = cloud.radii[k]
      out.confidence[to++] = cloud.confidence[k]
    }
  return { cloud: out, from }
}

function placed(shape: Shape, m: number[]): Shape {
  const move = <B extends { pose: number[]; centre: XYZ; corners: XYZ[] }>(box: B): B => ({
    ...box,
    pose: product(m, box.pose),
    centre: apply(m, ...box.centre),
    corners: box.corners.map((c) => apply(m, ...c)),
  })
  const box = move(shape.box)
  return { ...shape, box, pieces: shape.pieces.map(move), whole: { ...shape.whole, box } as Shape['whole'] }
}

const clearsRoom = (document: Document) => document.takeOut?.length || document.equipment.some((e) => e.moves)

function placedLayouts(layouts: Layout[]): Pick<Scene, 'shapes' | 'lines' | 'spots'> {
  const drawn = layouts.map(({ part, document }) => ({
    m: part.placement.transform,
    shapes: shapesOf(document),
    geometry: geometryOf(document),
  }))
  return {
    shapes: drawn.flatMap(({ m, shapes }) => shapes.map((shape) => placed(shape, m))),
    lines: drawn.flatMap(({ m, geometry }) =>
      geometry.paths.map(({ id, name, vertices }) => ({
        id,
        name,
        at: vertices.map((v) => apply(m, ...v.at)),
      })),
    ),
    spots: drawn.flatMap(({ m, geometry }) =>
      geometry.points.map(({ id, label, at }) => ({ id, name: label, at: apply(m, ...at) })),
    ),
  }
}

export function withAdditions(now: Scene, layouts: Layout[]): Scene | null {
  if (now.state !== 'now' || !layouts.length || layouts.some(({ document }) => clearsRoom(document)))
    return null
  return { ...now, state: 'proposed', ...placedLayouts(layouts) }
}

export async function buildScene(storey: Storey, sources: (Source & { cloud: RoomCloud })[], layouts: Layout[]): Promise<Scene> {
  const taken = new Set<HomeThing>()
  const clouds = new Map(sources.map(({ part, cloud }) => [part, cloud]))
  const onWallFace = (at: XYZ, facing: Flat) =>
    storey.walls.some((wall) => isAtWall(wall, at, 0.08) && flatDot(facing, wall.normal) > 0.8)
  const strip = (part: Part, goes: (p: XYZ, at: XYZ, facing: Flat) => boolean) => {
    const cloud = clouds.get(part) as RoomCloud
    const { positions: p, normals: n } = cloud
    const m = part.placement.transform
    const gone = new Set<string>()
    for (let i = 0; i < p.length; i += 3) {
      const own: XYZ = [p[i], p[i + 1], p[i + 2]]
      const facing: Flat = [(m[0] * n[i] + m[4] * n[i + 1] + m[8] * n[i + 2]) / 127, (m[2] * n[i] + m[6] * n[i + 1] + m[10] * n[i + 2]) / 127]
      if (goes(own, apply(m, ...own), facing)) gone.add(own.join(' '))
    }
    if (!gone.size) return
    const made = cleared({ look: 'colour', cloud }, { test: (own) => gone.has(own.join(' ')) })
    if (made.look === 'colour') clouds.set(part, made.cloud)
  }
  const along = new Set<HomeThing>()
  const clear = async (part: Part, document: Document) => {
    const { opened, scan } = sources.find((s) => s.part === part) as Source
    const cleaner = clearing(await roomFor(opened, scan), document)
    if (!cleaner.ids.length) return []
    const own = storey.things.filter((thing) => thing.readings.some((r) => r.part === part && cleaner.ids.includes(r.id)))
    const boxes = own.map(insideBox)
    const isWall = (at: XYZ, facing: Flat) => onWallFace(at, facing) && !boxes.some((contains) => contains(at, 0.03))
    for (const other of storey.parts) {
      const m = product(part.into, other.placement.transform)
      strip(other, (p, at, facing) => cleaner.test(other === part ? p : apply(m, ...p)) && !isWall(at, facing))
    }
    for (const thing of own) if (thing.readings.some((r) => r.part === part && cleaner.carried.includes(r.id))) along.add(thing)
    return cleaner.ids
  }
  const remains = (thing: HomeThing) => {
    if (thing.kind === 'table') return
    const contains = insideBox({ ...thing, bottom: thing.bottom - 0.05 })
    for (const part of storey.parts)
      strip(part, (_, at, facing) => contains(at, at[1] < thing.bottom + 0.02 ? 0.012 : 0.03) && !onWallFace(at, facing))
  }
  for (const { part, document } of layouts) {
    if (!clearsRoom(document)) continue
    const ids = await clear(part, document)
    const own = storey.things.filter((thing) => thing.readings.some((r) => r.part === part && ids.includes(r.id)))
    for (const thing of own) {
      taken.add(thing)
      remains(thing)
    }
    for (const other of storey.parts) {
      if (other === part) continue
      const also = own.flatMap((thing) => thing.readings.filter((r) => r.part === other).map(({ id }) => ({ object: id, at: [0, 0, 0] as XYZ, status: 'observed' as const })))
      if (also.length) await clear(other, { ...empty, takeOut: also } as Document)
    }
  }
  const pieces = sources.map(({ part }) => {
    const cloud = inHome(part, clouds.get(part) as RoomCloud)
    const of = new Int32Array(cloud.radii.length)
    return { part, cloud, of, surfaces: surfacesOf(cloud, of) }
  })
  const gone = goneSince(storey, pieces)
  const { cloud, from } = merged(storey, pieces, gone)
  const surfaces = pieces.length === 1 ? pieces[0].surfaces : surfacesOf(cloud)
  const without = new Set([...taken, ...gone.map(({ thing }) => thing)])
  return {
    state: layouts.length ? 'proposed' : 'now',
    cloud,
    from,
    parts: sources.map(({ part }) => part),
    flipped: { ...cloud, normals: cloud.normals.map((v) => -v) },
    wider: { ...cloud, radii: cloud.radii.map((v) => v * settings.wider) },
    surfaces,
    massing: buildMassing(storey, surfaces, cloud, (thing) => without.has(thing)),
    ...placedLayouts(layouts),
    taken: [...taken],
    along: [...along],
    gone,
  }
}

export type Shown = { width: number; height: number; rgba: Uint8Array; depth: Float32Array; is: Uint8Array; by?: Part[] }

function detailed(camera: PerspectiveCamera, { cloud, flipped, wider, from, parts }: Scene, drawn: Pick<Shown, 'width' | 'is'>): Shown {
  const picture = render(camera, { look: 'colour', cloud }, null, {
    wider,
    close: (seen, width, height) => {
      const near = cleaned(seen, width, height, Math.max(3, Math.round(width / 90)), settings.dense)
      const by = width / drawn.width
      const across = Int32Array.from({ length: width }, (_, x) => Math.floor(x / by))
      for (let y = 0, k = 0; y < height; y++) {
        const row = Math.floor(y / by) * drawn.width
        for (let x = 0; x < width; x++, k++) if (drawn.is[row + across[x]] === cellIs.seen) near[k] = 1
      }
      return near
    },
  })
  const { width, height, rgba, depth, source, leftOut } = picture
  const other = depthMap(camera, { look: 'colour', cloud: flipped }, null).depth
  const before = new Uint8Array(depth.length)
  for (let k = 0; k < depth.length; k++) before[k] = Number(other[k] < depth[k] * 0.99 - settings.hidden && Number.isFinite(depth[k]))
  const back = cleaned(before, width, height, Math.max(1, Math.round(width / 400)))
  const is = new Uint8Array(depth.length)
  const counts = parts.map(() => 0)
  for (const k of source) if (k >= 0) counts[from[k]]++
  const by = parts.filter((_, n) => counts[n] > 0.02 * depth.length)
  for (let y = 0, k = 0; y < height; y++)
    for (let x = 0; x < width; x++, k++) {
      is[k] = back[k] || (source[k] < 0 && leftOut[k]) ? cellIs.back : source[k] < 0 ? cellIs.unseen : cellIs.seen
      if (is[k] === cellIs.seen) continue
      if (back[k]) depth[k] = other[k]
      const rgb = hatched(x, y, is[k], width)
      for (let c = 0; c < 3; c++) rgba[4 * k + c] = rgb[c]
    }
  return { width, height, rgba, depth, is, by }
}

function maskBehind(
  { width, height, is, depth }: Pick<Simple, 'width' | 'height' | 'is' | 'depth'>,
  scan: Shown,
) {
  const behind = new Uint8Array(depth.length)
  const unsure = (k: number) => is[k] === cellIs.unseen || is[k] === cellIs.worked
  for (let k = 0; k < depth.length; k++)
    if (scan.is[k] === cellIs.seen && unsure(k) && scan.depth[k] > depth[k] * 1.03 + settings.leftOut)
      behind[k] = 1
  const covered = cleaned(behind, width, height, Math.max(1, Math.round(width / 200)), 0.6)
  for (let k = 0; k < depth.length; k++) {
    if (!covered[k]) continue
    if (!unsure(k)) covered[k] = 0
    else if (scan.is[k] === cellIs.seen) {
      scan.is[k] = cellIs.unseen
      scan.depth[k] = depth[k]
      const rgb = hatched(k % width, Math.floor(k / width), cellIs.unseen, width)
      for (let c = 0; c < 3; c++) scan.rgba[4 * k + c] = Math.round(rgb[c])
    }
  }
  return covered
}

function agreed(made: Simple, scan: Shown): Shown {
  const { width, height, rgba, depth, is, plain, mixed, block } = made
  const total = depth.length
  const reach = (share: number) => Math.max(1, Math.round(width / share))
  const painted = new Uint8Array(total)
  const before = new Uint8Array(total)
  const unsure = (k: number) => is[k] === cellIs.unseen || is[k] === cellIs.worked
  for (let k = 0; k < total; k++) {
    if (scan.is[k] !== cellIs.seen) continue
    painted[k] = 1
    const free =
      !block[k] &&
      (is[k] === cellIs.seen || is[k] === cellIs.door) &&
      scan.depth[k] > depth[k] * 1.03 + settings.free
    before[k] = Number(free || scan.depth[k] < depth[k] * 0.97 - settings.leftOut)
  }
  const seen = cleaned(painted, width, height, reach(120), 0.5)
  const more = cleaned(before, width, height, reach(200), 0.6)
  const covered = maskBehind(made, scan)
  for (let y = 0, k = 0; y < height; y++)
    for (let x = 0; x < width; x++, k++) {
      const paintAs = (to: Uint8Array, rgb: ArrayLike<number>) => {
        for (let c = 0; c < 3; c++) to[4 * k + c] = Math.round(rgb[c])
      }
      if (covered[k]) continue
      if (more[k] && scan.is[k] === cellIs.seen) {
        is[k] = cellIs.leftOut
        depth[k] = scan.depth[k]
        const luma = 0.3 * scan.rgba[4 * k] + 0.59 * scan.rgba[4 * k + 1] + 0.11 * scan.rgba[4 * k + 2]
        paintAs(
          rgba,
          [196, 188, 206].map((v) => v + 0.22 * (luma - 128)),
        )
        continue
      }
      if (!Number.isFinite(depth[k]) || is[k] === cellIs.back) continue
      if (unsure(k)) {
        if (!seen[k] || scan.is[k] !== cellIs.seen) continue
        is[k] = cellIs.seen
        paintAs(rgba, plain.subarray(3 * k, 3 * k + 3))
      } else if (!seen[k] && scan.is[k] !== cellIs.seen) {
        is[k] = scan.is[k]
        paintAs(rgba, hatched(x, y, is[k], width, plain.subarray(3 * k, 3 * k + 3)))
      } else if (mixed[k]) paintAs(rgba, plain.subarray(3 * k, 3 * k + 3))
    }
  return made
}

export function look(camera: PerspectiveCamera, scene: Scene): Record<WalkLook, Shown> {
  const made = drawMassing(camera, scene.massing)
  const scan = detailed(camera, scene, made)
  const drawn = agreed(made, scan)
  const add = (shown: Shown): Shown => {
    if (!scene.shapes.length) return shown
    const painted = paint(shown, camera, scene.shapes, null)
    const is = shown.is.slice()
    for (let k = 0; k < is.length; k++) if (painted.depth[k] !== shown.depth[k]) is[k] = cellIs.seen
    return { ...painted, is }
  }
  return { detailed: add(scan), architectural: add({ ...drawn, by: scan.by }) }
}

export function sharesOf({ is }: Shown) {
  const share = (...which: number[]) => {
    let count = 0
    for (const v of is) if (which.includes(v)) count++
    return tidy(count / is.length)
  }
  return {
    notSeen: share(cellIs.unseen, cellIs.worked),
    otherSideOnly: share(cellIs.back),
    leftOut: share(cellIs.leftOut),
  }
}

type Walked = { route: HomeRoute; from: string; to: string }

export function findRoutes(home: Home, stops: string[] | undefined) {
  if (stops) {
    if (stops.length < 2) throw request('invalid_argument', 'Give at least two places to walk between.')
    const spots = stops.map((text) => findSpot(home, text))
    const routes: Walked[] = spots.slice(1).map((to, n) => ({ route: routeBetween(home, spots[n], to), from: spots[n].text, to: to.text }))
    return { storey: spots[0].storey, routes, skipped: [] as string[], stops: spots, apart: [] as number[] }
  }
  const [storey] = [...home.groups[0].storeys].sort((a, b) => b.rooms.length - a.rooms.length)
  const rooms = [...storey.rooms].sort((a, b) => a.number - b.number)
  const spots = rooms.map((room) => findSpot(home, `Room ${room.number}`))
  const routes: Walked[] = []
  const skipped: string[] = []
  const apart: number[] = []
  const reached = spots.slice(0, 1)
  for (const spot of spots.slice(1))
    try {
      const last = reached[reached.length - 1]
      routes.push({ route: routeBetween(home, last, spot), from: last.text, to: spot.text })
      reached.push(spot)
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      const next = (e.details as { nextView?: string | null }).nextView
      const why = e.issue.code === 'door_in_the_way' ? `A door, or something like one, stood in the way to ${spot.text}` : `No way to ${spot.text} was seen`
      skipped.push(`${why}, so its stops are not on the path.${next ? ` ${next}` : ''}`)
      apart.push(spot.room)
    }
  return { storey, routes, skipped, stops: reached, apart }
}

const cross = (a: Flat, b: Flat) => a[0] * b[1] - a[1] * b[0]

function crossingAt(line: Flat[], [c, d]: [Flat, Flat]) {
  let gone = 0
  for (const [n, b] of line.slice(1).entries()) {
    const a = line[n]
    const [r, s] = [
      [b[0] - a[0], b[1] - a[1]],
      [d[0] - c[0], d[1] - c[1]],
    ] as Flat[]
    const under = cross(r, s)
    const away: Flat = [c[0] - a[0], c[1] - a[1]]
    const [t, u] = [cross(away, s) / under, cross(away, r) / under]
    if (under && t >= 0 && t <= 1 && u >= 0 && u <= 1) return gone + t * gap(a, b)
    gone += gap(a, b)
  }
  return null
}

function alongLine(line: Flat[], at: number): Flat {
  let left = Math.max(0, at)
  for (const [n, b] of line.slice(1).entries()) {
    const long = gap(line[n], b)
    if (left <= long) return mix(line[n], b, long ? left / long : 0)
    left -= long
  }
  return line[line.length - 1]
}

const longOf = (line: Flat[]) => line.slice(1).reduce((sum, b, n) => sum + gap(line[n], b), 0)
const floorNear = ({ levels, levelOf, grid }: Storey, at: Flat, usual: number) => levels[levelOf[cellAt(grid, at)]]?.y ?? usual

const blocked = ({ surfaces }: Scene, eye: XYZ, by: number) => surfaces.close(eye, by)

function shotCamera({ eye, target, fov }: Shot) {
  const [width, height] = settings.size
  return lookAt(eye, target, { fov, width, height })
}

function shotAt(storey: Storey, scene: Scene, spot: Flat, toward: Flat, fov: number): Shot {
  const y = floorNear(storey, spot, scene.massing.floor) + settings.eye
  const eye: XYZ = [tidy(spot[0]), tidy(y), tidy(spot[1])]
  return { eye, target: [tidy(spot[0] + toward[0]), tidy(y - settings.pitch), tidy(spot[1] + toward[1])], fov }
}

export const thingWords = ({ kind }: Pick<HomeThing, 'kind'>) => (kind === 'object' ? 'thing' : kind)

type Goals = { things: { thing: HomeThing; spots: XYZ[] }[]; walls: { at: XYZ; normal: XYZ }[] }

function spotsOn({ corners, top, bottom }: Solid): XYZ[] {
  const [mx, mz] = mix(corners[0], corners[2], 0.5)
  const y = bottom + 0.7 * (top - bottom)
  return [[mx, top, mz], ...corners.map((c, n): XYZ => {
    const [x, z] = mix(c, corners[(n + 1) % 4], 0.5)
    return [x, y, z]
  })]
}

function goalsIn(storey: Storey, { massing, surfaces }: Scene, room: number): Goals {
  const walls: Goals['walls'] = []
  for (let n = 0; n < surfaces.count; n++) {
    const { at, normal } = surfaces.entry(n)
    if (Math.abs(normal[1]) > 0.4 || at[1] < massing.floor + 0.3 || at[1] > massing.floor + 2.2) continue
    if (storey.room[cellAt(storey.grid, [at[0] + normal[0] * 0.15, at[2] + normal[2] * 0.15])] !== room) continue
    if (!storey.walls.some((wall) => Math.abs(flatDot([at[0], at[2]], wall.normal) - wall.offset) < 0.08 && normal[0] * wall.normal[0] + normal[2] * wall.normal[1] > 0.8)) continue
    walls.push({ at, normal })
  }
  const every = Math.max(1, Math.floor(walls.length / 500))
  return {
    things: massing.blocks.filter(({ thing, listed: known }) => known && thing.room === room).map(({ thing, main }) => ({ thing, spots: spotsOn(main) })),
    walls: walls.filter((_, n) => n % every === 0),
  }
}

function showsIn(camera: PerspectiveCamera, scene: Scene, { things, walls }: Goals) {
  const small = cellSized(camera, 96)
  const { depth, on } = measureMassing(small, scene.massing)
  const { faces } = scene.massing
  const sizes = new Map<string, number>()
  for (const n of on) if (n >= 0 && faces[n].of === 'block') sizes.set(faces[n].id, (sizes.get(faces[n].id) ?? 0) + 1)
  const clear = (at: XYZ) => {
    const spot = project(small, at)
    return !!spot?.inside && depth[Math.min(small.height - 1, Math.round(spot.y)) * 96 + Math.min(95, Math.round(spot.x))] > spot.depth - 0.15 - 0.03 * spot.depth
  }
  const eye = camera.pose.slice(12, 15)
  return {
    furnished: things.some(({ thing }) => (sizes.get(thing.id) ?? 0) > settings.furnished * on.length),
    things: things.filter(({ spots }) => spots.filter(clear).length > 1).map(({ thing }) => thing),
    walls: walls.flatMap(({ at, normal }, n) => (dot(eye.map((v, k) => v - at[k]), normal) > 0 && clear(at) ? [n] : [])),
  }
}

function placesIn(storey: Storey, scene: Scene, room: number, line: Flat[]) {
  const { grid, room: rooms, floorBy, blocked: solid } = storey
  const { floor } = scene.massing
  const footprints = scene.massing.blocks.flatMap(({ main, more }) => [main, ...more]).filter(({ bottom, top }) => bottom < floor + 1.9 && top > floor + 0.15)
  const stands = (at: Flat) =>
    !footprints.some((solid) => within({ ...solid, bottom: floor - 1, top: floor + 3 }, [at[0], floor, at[1]], 0.2)) && !blocked(scene, [at[0], floorNear(storey, at, floor) + settings.eye, at[1]], settings.stand)
  const own = line.filter((at) => rooms[cellAt(grid, at)] === room)
  const every = Math.max(1, Math.floor(own.length / 4))
  const out = own.filter((at, n) => n % every === 0 && stands(at))
  const cells: Flat[] = []
  for (let j = 2; j < grid.rows - 2; j += 4)
    for (let i = 2; i < grid.columns - 2; i += 4) {
      const k = j * grid.columns + i
      if (rooms[k] !== room || !floorBy[k] || [-4, 4, -4 * grid.columns, 4 * grid.columns].some((d) => solid[k + d] || rooms[k + d] !== room)) continue
      cells.push([grid.x + (i + 0.5) * planCell, grid.z + (j + 0.5) * planCell])
    }
  const free = [storey.rooms[room].middle, ...cells].filter(stands)
  while (out.length < 7 && free.length) {
    const far = (at: Flat) => Math.min(...out.map((other) => gap(at, other)))
    const next = out.length ? free.reduce((a, b) => (far(b) > far(a) ? b : a)) : free[0]
    if (out.length && far(next) < 0.6) break
    out.push(next)
  }
  return out.length ? out : [storey.rooms[room].middle]
}

function looksIn(storey: Storey, scene: Scene, room: number, line: Flat[], already: PerspectiveCamera[]) {
  const goals = goalsIn(storey, scene, room)
  const known = already.map((camera) => showsIn(camera, scene, goals))
  const things = new Set(known.flatMap((shown) => shown.things))
  const walls = new Set(known.flatMap((shown) => shown.walls))
  const options = placesIn(storey, scene, room, line).flatMap((spot, place) =>
    Array.from({ length: 12 }, (_, turn) => {
      const angle = (turn * Math.PI) / 6
      const shot = shotAt(storey, scene, spot, [Math.sin(angle), Math.cos(angle)], settings.fov.around)
      const camera = shotCamera(shot)
      return { place, shot, camera, shown: showsIn(camera, scene, goals) }
    }),
  )
  const made: { shot: Shot; camera: PerspectiveCamera; things: HomeThing[] }[] = []
  const places = new Set<number>()
  const total = goals.walls.length || 1
  while (made.length < settings.looks) {
    const fresh = ({ shown }: (typeof options)[number]) => ({
      things: shown.things.filter((thing) => !things.has(thing)),
      walls: shown.walls.filter((n) => !walls.has(n)).length / total,
    })
    const open = options.filter((option) => {
      if (places.size > 1 && !places.has(option.place)) return false
      if (!made.length) return true
      const gain = fresh(option)
      if (gain.things.length) return true
      return gain.walls >= 0.12 && walls.size <= 0.8 * total && (option.shown.furnished || !goals.things.length)
    })
    let best: { option: (typeof options)[number]; score: number; gain: ReturnType<typeof fresh> } | null = null
    for (const option of open) {
      const gain = fresh(option)
      const score = 0.25 * gain.things.length + gain.walls + 0.05 * (option.shown.walls.length / total) + (places.has(option.place) ? 0.03 : 0)
      if (!best || score > best.score + 1e-9) best = { option, score, gain }
    }
    if (!best) break
    const { option, gain } = best
    places.add(option.place)
    for (const thing of option.shown.things) things.add(thing)
    for (const n of option.shown.walls) walls.add(n)
    made.push({ shot: option.shot, camera: option.camera, things: gain.things })
  }
  return made
}

const bodyOf = (thing: Solid): Solid => ({ ...thing, bottom: Math.min(thing.bottom, thing.top - 0.1) + 0.05 })
export const measuredWidth = 480
type Evidence = { things: Set<HomeThing>; agreement: ReturnType<typeof agreementAt> }
const evidence = new WeakMap<Scene, { landmarks: Landmark[]; at: Map<string, Evidence> }>()

export function evidenceAt(storey: Storey, scene: Scene, { camera, shot }: Station, shown?: Shown): Evidence {
  const known = evidence.get(scene) ?? { landmarks: findLandmarks(storey, scene), at: new Map<string, Evidence>() }
  evidence.set(scene, known)
  const key = JSON.stringify(shot)
  const found = known.at.get(key)
  if (found) return found
  const small = cellSized(camera, measuredWidth)
  let scan = shown
  if (!scan) {
    const surfaces = measureMassing(small, scene.massing)
    scan = detailed(small, scene, surfaces)
    maskBehind(surfaces, scan)
  }
  const { is, depth, width } = scan
  const boxes = scene.massing.blocks
    .filter(({ listed }) => listed)
    .map(({ thing }) => ({ thing, contains: insideBox(bodyOf(thing)), count: 0 }))
  const things = new Set<HomeThing>()
  const enough = settings.pictured * is.length
  const step = 0.5
  const near: typeof boxes = []
  let remaining = boxes.length
  let centre: XYZ | undefined
  for (let k = 0; k < is.length && remaining; k++) {
    if (is[k] !== cellIs.seen) continue
    const at = placeAt(small, k % width, Math.floor(k / width), depth[k])
    if (
      !centre ||
      Math.abs(at[0] - centre[0]) > step ||
      Math.abs(at[1] - centre[1]) > step ||
      Math.abs(at[2] - centre[2]) > step
    ) {
      centre = at
      near.length = 0
      for (const box of boxes) if (box.count <= enough && box.contains(at, 2 * step)) near.push(box)
    }
    let clear = false
    for (let n = near.length - 1; n >= 0; n--) {
      const box = near[n]
      if (!box.contains(at, 0.03)) continue
      if (!clear && storey.walls.some((wall) => isAtWall(wall, at, 0.03))) break
      clear = true
      if (++box.count > enough) {
        things.add(box.thing)
        near.splice(n, 1)
        remaining--
      }
    }
  }
  const made = { things, agreement: agreementAt(camera, known.landmarks, scan, joinDoubt(storey.parts)) }
  known.at.set(key, made)
  return made
}

const beside = (a: Solid, b: Solid, by: number) => {
  const spots = (solid: Solid) => solid.corners.flatMap((c, n) => [0, 0.25, 0.5, 0.75].map((t) => mix(c, solid.corners[(n + 1) % 4], t)))
  const touches = (one: Solid, other: Solid) => spots(one).some(([x, z]) => within({ ...other, bottom: -Infinity, top: Infinity }, [x, 0, z], by))
  return touches(a, b) || touches(b, a)
}

export function thingsMissed(storey: Storey, scene: Scene, stations: Station[]) {
  const shown = new Set(stations.flatMap((station) => [...evidenceAt(storey, scene, station).things]))
  const { surfaces, massing } = scene
  const missed = massing.blocks
    .filter(({ thing, listed: known }) => known && thing.room >= 0 && !shown.has(thing) && ![...shown].some((other) => beside(thing, other, settings.fragment)))
    .map(({ thing }) => thing)
  const recorded = missed.map(() => 0)
  const boxes = missed.map((thing) => insideBox(bodyOf(thing)))
  if (missed.length)
    for (let n = 0; n < surfaces.count; n++) {
      const { at } = surfaces.entry(n)
      for (let k = 0; k < boxes.length; k++) if (boxes[k](at, 0.03)) recorded[k]++
    }
  return missed.filter((_, k) => recorded[k] >= settings.recorded).sort((a, b) => a.room - b.room)
}

export function stationsAlong(storey: Storey, scene: Scene, { routes, stops, apart }: ReturnType<typeof findRoutes>): Station[] {
  const { grid, room, rooms, doorways } = storey
  const roomAt = (at: Flat) => {
    const k = cellAt(grid, at)
    return k < 0 ? -1 : room[k]
  }
  const numberOf = (n: number) => rooms[n]?.number ?? null
  const called = (n: number) => (rooms[n] ? `Room ${rooms[n].number}` : 'the next room')
  const stations: Station[] = []
  const looks: PerspectiveCamera[] = []
  const rounds: { n: number; line: Flat[]; before: number }[] = []
  const lookRound = (n: number, line: Flat[]) => {
    if (n >= 0 && !rounds.some((r) => r.n === n)) rounds.push({ n, line, before: stations.length })
  }
  const part = (line: Flat[], from: number, to: number) => {
    const count = Math.max(1, Math.round((to - from) / 0.1))
    return Array.from({ length: count + 1 }, (_, i) => alongLine(line, from + ((to - from) * i) / count))
  }
  const settle = () => {
    for (const n of apart) lookRound(n, [])
    for (const { n, line, before } of rounds) placeRound(n, line, before + stations.filter((s) => s.kind === 'around').length)
    return stations
  }
  const placeRound = (n: number, line: Flat[], index: number) => {
    const found = looksIn(storey, scene, n, line, looks)
    for (const [k, { shot, camera, things }] of found.entries()) {
      looks.push(camera)
      const kinds = [...new Set(things.map(thingWords).filter((kind) => kind !== 'thing'))]
      const name = !k ? `Looking around ${called(n)}` : kinds.length ? `${called(n)}, toward the ${kinds.slice(0, 2).join(' and ')}` : `${called(n)}, look ${k + 1}`
      stations.splice(index + k, 0, { name, room: numberOf(n), kind: 'around', shot, camera })
    }
  }
  if (!routes.length) {
    const [only] = stops
    if (only && only.room >= 0) lookRound(only.room, [rooms[only.room].middle, rooms[only.room].middle])
    return settle()
  }
  const every = Math.max(settings.step, routes.reduce((sum, { route }) => sum + longOf(route.line), 0) / settings.most)
  for (const { route } of routes) {
    const { line } = route
    const long = longOf(line)
    if (long < 0.05) continue
    const doors = doorways
      .flatMap((door) => {
        const at = door.openings.map((o) => crossingAt(line, o.ends)).filter((v) => v !== null)
        return at.length ? [{ at: at.reduce((a, b) => a + b, 0) / at.length, kind: door.walked.length ? ('doorway' as const) : ('opening' as const) }] : []
      })
      .sort((a, b) => a.at - b.at)
    const marks: { at: number; kind: 'walk' | 'doorway' | 'opening'; name: string }[] = []
    for (const { at, kind } of doors) {
      const [from, into] = [roomAt(alongLine(line, at - 0.35)), roomAt(alongLine(line, at + 0.35))]
      if (at > 0.3) marks.push({ at: Math.max(0, at - settings.before), kind: 'walk', name: `Before the ${kind} to ${called(into)}` })
      marks.push({ at, kind, name: from === into ? `In an opening of ${called(into)}` : `In the ${kind} to ${called(into)}` })
    }
    const fixed = [0, ...marks.map((m) => m.at), long].sort((a, b) => a - b)
    for (const [n, to] of fixed.slice(1).entries()) {
      const count = Math.floor((to - fixed[n]) / every)
      for (let i = 1; i <= count; i++) {
        const at = fixed[n] + ((to - fixed[n]) * i) / (count + 1)
        marks.push({ at, kind: 'walk', name: `Walking through ${called(roomAt(alongLine(line, at)))}` })
      }
    }
    marks.sort((a, b) => a.at - b.at)
    lookRound(roomAt(line[0]), part(line, 0, marks[0]?.at ?? long))
    for (const { at, kind, name } of marks) {
      const free = [0, -0.1, 0.1, -0.2, 0.2, -0.3, 0.3].map((d) => at + d).find((s) => {
        const spot = alongLine(line, s)
        return s >= 0 && s <= long && !blocked(scene, [spot[0], floorNear(storey, spot, scene.massing.floor) + settings.eye, spot[1]], settings.clear)
      })
      if (free === undefined) continue
      const spot = alongLine(line, free)
      const next = alongLine(line, Math.min(long, free + settings.ahead))
      const back = alongLine(line, Math.max(0, long - 0.6))
      const way: Flat = gap(spot, next) > 0.4 ? [next[0] - spot[0], next[1] - spot[1]] : [line[line.length - 1][0] - back[0], line[line.length - 1][1] - back[1]]
      const size = Math.hypot(...way) || 1
      const shot = shotAt(storey, scene, spot, [way[0] / size, way[1] / size], settings.fov.walk)
      const camera = shotCamera(shot)
      looks.push(camera)
      stations.push({ name, room: numberOf(roomAt(spot)), kind, shot, camera })
    }
    lookRound(roomAt(line[line.length - 1]), part(line, marks.at(-1)?.at ?? 0, long))
  }
  return settle()
}

function shownOf(shape: Shape, camera: PerspectiveCamera, scene: Scene) {
  const small = cellSized(camera, 240)
  const bare = drawMassing(small, scene.massing)
  const others = scene.shapes.filter((other) => other !== shape).map((other) => ({ ...other, light: null }))
  const before = others.length ? paint(bare, small, others, null) : bare
  const painted = paint(before, small, [{ ...shape, light: null }], null)
  let count = 0
  for (let k = 0; k < bare.depth.length; k++) if (painted.depth[k] !== before.depth[k]) count++
  return count / bare.depth.length
}

export function stationsWithProposed(storey: Storey, scene: Scene, stations: Station[], { routes }: ReturnType<typeof findRoutes>): Station[] {
  const lines = routes.flatMap(({ route }) => (route.line.length > 1 ? [route.line] : []))
  const line = lines.flatMap((one, n) => (n ? one.slice(1) : one))
  if (!line.length) return stations
  const long = longOf(line)
  const count = Math.max(1, Math.round(long / 0.3))
  const spots = Array.from({ length: count + 1 }, (_, n) => ({ at: (n * long) / count, spot: alongLine(line, (n * long) / count) }))
  const placeOf = ({ shot }: Station) => {
    const here: Flat = [shot.eye[0], shot.eye[2]]
    return spots.reduce((best, s) => (gap(s.spot, here) < gap(best.spot, here) ? s : best)).at
  }
  const out = [...stations]
  for (const shape of [...scene.shapes].sort((a, b) => b.box.width * b.box.height * b.box.depth - a.box.width * a.box.height * a.box.depth)) {
    const already = Math.max(0, ...out.map(({ camera }) => shownOf(shape, camera, scene)))
    if (already > settings.enough) continue
    const { centre, name } = shape.box
    let best: { station: Station; score: number; at: number } | null = null
    for (const { at, spot } of spots) {
      const away: Flat = [centre[0] - spot[0], centre[2] - spot[1]]
      const far = Math.hypot(...away)
      if (far < 0.7) continue
      const level = shotAt(storey, scene, spot, [away[0] / far, away[1] / far], settings.fov.walk)
      if (blocked(scene, level.eye, settings.clear)) continue
      const tilt = Math.max(-0.45, Math.min(0.2, (centre[1] - level.eye[1]) / far))
      const shot: Shot = { ...level, target: [level.target[0], tidy(level.eye[1] + tilt), level.target[2]] }
      const camera = shotCamera(shot)
      const score = Math.min(0.2, shownOf(shape, camera, scene)) - 0.004 * far
      if (best && score <= best.score) continue
      const k = cellAt(storey.grid, spot)
      best = { station: { name: `Looking at ${name}`, room: storey.rooms[storey.room[k]]?.number ?? null, kind: 'around', shot, camera }, score, at }
    }
    const shown = best ? shownOf(shape, best.station.camera, scene) : 0
    if (!best || shown < settings.enough / 8 || already > 0.3 * shown) continue
    const { at } = best
    const next = out.findIndex((s) => placeOf(s) > at)
    out.splice(next < 0 ? out.length : next, 0, best.station)
  }
  return out
}

export type GivenCamera = { eye: number[]; target: number[]; fov?: number; name?: string; recording?: string }

export function stationsGiven(storey: Storey, scene: Scene, cameras: GivenCamera[]): Station[] {
  if (!Array.isArray(cameras) || !cameras.length || cameras.length > 24)
    throw request('invalid_argument', 'Give 1 to 24 cameras, each with an eye and a target as [x, y, z] in metres.')
  return cameras.map(({ eye, target, fov, name, recording }, n) => {
    const part = recording === undefined ? null : storey.parts.find((p) => p.name === recording || p.recordingId === recording)
    if (part === undefined)
      throw request('unknown_recording', `Camera ${n + 1} names "${recording}", which is not part of this walk. Use ${listed(storey.parts.map((p) => p.name))}.`)
    for (const at of [eye, target])
      if (!Array.isArray(at) || at.length !== 3 || !at.every(Number.isFinite))
        throw request('invalid_camera', `Camera ${n + 1} needs an eye and a target as [x, y, z] in metres.`)
    const [a, b] = [eye, target].map((at) => (part ? apply(part.placement.transform, at[0], at[1], at[2]) : at).map((v) => tidy(v)) as XYZ)
    if (blocked(scene, a, 0.08) || scene.massing.blocks.some(({ main, more, openUnder }) => [...(openUnder ? [] : [main]), ...more].some((solid) => within(solid, a, 0))))
      throw request('camera_inside', `Camera ${n + 1} stands in something that was scanned. Move its eye.`, { camera: n + 1, eye: a })
    const k = cellAt(storey.grid, [a[0], a[2]])
    const room = k < 0 ? null : (storey.rooms[storey.room[k]]?.number ?? null)
    const shot = { eye: a, target: b, fov: fov ?? settings.fov.walk }
    return { name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : `Camera ${n + 1}`, room, kind: 'given', shot, camera: shotCamera(shot) }
  })
}

export type Photograph = { source: Source; frame: number; time: number; metresAway: number; degreesOff: number }

export function nearestPhotograph(sources: Source[], { pose }: PerspectiveCamera): Photograph | null {
  let best: { found: Photograph; cost: number } | null = null
  for (const source of sources) {
    const m = source.part.placement.transform
    for (const [frame, f] of source.scan.frames.entries()) {
      const eye = apply(m, f.pose[12], f.pose[13], f.pose[14])
      const metres = Math.hypot(...eye.map((v, k) => v - pose[12 + k]))
      if (metres > settings.near) continue
      const back = [0, 1, 2].map((k) => m[k] * f.pose[8] + m[4 + k] * f.pose[9] + m[8 + k] * f.pose[10])
      const degrees = (Math.acos(Math.min(1, Math.max(-1, dot(back, pose.slice(8, 11))))) * 180) / Math.PI
      if (!(degrees <= settings.turned)) continue
      const cost = metres / settings.near + degrees / settings.turned
      if (best && cost >= best.cost) continue
      try {
        uprightCamera(source.scan, frame)
      } catch {
        continue
      }
      best = { found: { source, frame, time: f.time, metresAway: tidy(metres, 2), degreesOff: Math.round(degrees) }, cost }
    }
  }
  return best?.found ?? null
}

export function joinDoubt(parts: Part[]) {
  if (parts.length < 2) return 0
  const doubts = parts.map(worstDoubt)
  return doubts.includes(null) ? null : Math.max(...doubts.map((d) => d ?? 0))
}

export type Landmark = { id: string; kind: 'door jamb' | 'wall corner' | 'wall end' | 'table corner' | 'corner of a thing'; simple: XYZ; scan: XYZ; metres: number }

type Points = { count: number; at: (n: number) => XYZ; normal: (n: number) => XYZ }

function nearPoints({ positions: p, normals: q, radii }: RoomCloud, [x, , z]: XYZ, reach: number): Points {
  const found: number[] = []
  for (let i = 0; i < radii.length; i++) if (Math.abs(p[3 * i] - x) < reach && Math.abs(p[3 * i + 2] - z) < reach) found.push(3 * i)
  return {
    count: found.length,
    at: (n) => [p[found[n]], p[found[n] + 1], p[found[n] + 2]],
    normal: (n) => [q[found[n]] / 127, q[found[n] + 1] / 127, q[found[n] + 2] / 127],
  }
}

function edgeOf(points: [number, number][], band: number, least = 4) {
  const bands = new Map<number, number[]>()
  for (const [across, along] of points) {
    const n = Math.floor(across / band)
    const list = bands.get(n)
    if (list) list.push(along)
    else bands.set(n, [along])
  }
  const ends = [...bands.values()].filter((list) => list.length >= 6).map((list) => list.sort((a, b) => b - a)[2])
  return ends.length >= least ? median(ends) : null
}

function fitted(points: [number, number][]) {
  if (points.length < 30) return null
  const n = points.length
  const [mt, md] = [0, 1].map((k) => points.reduce((sum, p) => sum + p[k], 0) / n)
  const spread = points.reduce((sum, [t]) => sum + (t - mt) ** 2, 0)
  if (Math.sqrt(spread / n) < 0.08) return null
  const slope = points.reduce((sum, [t, d]) => sum + (t - mt) * (d - md), 0) / spread
  return { at: md - slope * mt, slope }
}

export function findLandmarks(storey: Storey, { cloud, massing }: Scene): Landmark[] {
  const { floor } = massing
  const spare = storey.parts.length > 1 ? Math.max(...storey.parts.map(spareOf)) : 0
  const out: Landmark[] = []
  const add = (id: string, kind: Landmark['kind'], simple: XYZ, scan: XYZ | null) => {
    if (!scan) return
    const metres = Math.hypot(...simple.map((v, k) => v - scan[k]))
    out.push({ id, kind, simple: simple.map((v) => tidy(v)) as XYZ, scan: scan.map((v) => tidy(v)) as XYZ, metres: tidy(metres) })
  }
  const wallPoints = (wall: HomeWall, near: Points, low: number, high: number) => {
    const found: [number, number, number][] = []
    for (let n = 0; n < near.count; n++) {
      const [x, y, z] = near.at(n)
      if (y < floor + low || y > floor + high) continue
      const off = flatDot([x, z], wall.normal) - wall.offset
      const normal = near.normal(n)
      if (Math.abs(off) > 0.05 + spare || normal[0] * wall.normal[0] + normal[2] * wall.normal[1] < 0.75) continue
      found.push([flatDot([x, z], wall.along), off, y])
    }
    return found
  }
  for (const wall of storey.walls)
    for (const opening of wall.openings.filter((o: HomeOpening) => isOpen(o)))
      for (const [n, end] of [opening.from, opening.to].entries()) {
        const [x, z] = onWall(wall, end)
        const y = floor + 1.1
        const sign = n ? -1 : 1
        const own = wallPoints(wall, nearPoints(cloud, [x, y, z], 0.45), 0.4, 1.8).filter(([t]) => (t - end) * sign > -0.4 && (t - end) * sign < 0.25)
        const edge = edgeOf(own.map(([t, , h]) => [h, (t - end) * sign]), 0.1)
        if (edge === null) continue
        const [a, b] = onWall({ ...wall, offset: wall.offset + median(own.map(([, d]) => d)) }, end + edge * sign)
        add(`${opening.id}, ${n ? 'high' : 'low'} side`, 'door jamb', [x, y, z], [a, y, b])
      }
  for (const wall of storey.walls)
    for (const [n, end] of [wall.low, wall.high].entries()) {
      if (end.is !== 'edge' || wall.openings.some((o) => isOpen(o) && Math.min(Math.abs(o.from - end.at), Math.abs(o.to - end.at)) < 0.3)) continue
      const [x, z] = onWall(wall, end.at)
      const y = floor + 1.1
      const sign = n ? -1 : 1
      const own = wallPoints(wall, nearPoints(cloud, [x, y, z], 0.45), 0.4, 1.8).filter(([t]) => (t - end.at) * sign > -0.25 && (t - end.at) * sign < 0.4)
      const edge = edgeOf(own.map(([t, , h]) => [h, (end.at - t) * sign]), 0.1)
      if (edge === null) continue
      const at = onWall(wall, end.at - edge * sign)
      const past = onWall(wall, end.at - (edge + 0.1) * sign)
      const { past: through, met } = looked(storey.parts, [past[0], y, past[1]], null, 0.05)
      if (through && !met) add(`${wall.id}, ${n ? 'high' : 'low'} end`, 'wall end', [x, y, z], [at[0], y, at[1]])
    }
  for (const [i, wall] of storey.walls.entries())
    for (const other of storey.walls.slice(i + 1)) {
      if (Math.abs(flatDot(wall.normal, other.normal)) > 0.3) continue
      const ends = [wall.low, wall.high].flatMap((a, n) => [other.low, other.high].map((b, m) => ({ a, b, n, m })))
      const met = ends.find(({ a, b }) => (a.is === 'corner' || b.is === 'corner') && gap(onWall(wall, a.at), onWall(other, b.at)) < 0.15)
      if (!met) continue
      const turnOf = cross(wall.normal, other.normal)
      const [x, z] = [(wall.offset * other.normal[1] - other.offset * wall.normal[1]) / turnOf, (other.offset * wall.normal[0] - wall.offset * other.normal[0]) / turnOf]
      const y = floor + 1.2
      const near = nearPoints(cloud, [x, y, z], 1)
      const lines = ([[wall, met.a.at, met.n], [other, met.b.at, met.m]] as const).map(([w, at, n]) =>
        fitted(wallPoints(w, near, 0.3, 2.2).map(([t, d]): [number, number] => [n ? at - t : t - at, d]).filter(([t]) => t > 0.08 && t < 0.9)),
      )
      const [p, q] = lines
      if (!p || !q) continue
      const under = cross(wall.normal, other.normal)
      const [c, d] = [wall.offset + p.at, other.offset + q.at]
      const scan: XYZ = [(c * other.normal[1] - d * wall.normal[1]) / under, y, (d * wall.normal[0] - c * other.normal[0]) / under]
      add(`${wall.id} and ${other.id}`, 'wall corner', [x, y, z], scan)
    }
  for (const { thing: { id, kind: called, outline }, main: thing, more, listed: known } of massing.blocks) {
    const level = more.filter((one) => Math.abs(one.top - thing.top) < 0.1)
    if (!known || (outline?.length && thing.corners === massing.blocks.find((b) => b.main === thing)?.thing.corners)) continue
    const { from, u, v, wide, deep } = boxOf(thing)
    if (Math.min(wide, deep) < 0.3) continue
    for (const [n, corner] of thing.corners.entries()) {
      const near = nearPoints(cloud, [corner[0], thing.top, corner[1]], 0.45)
      const signs = [n === 1 || n === 2 ? 1 : -1, n > 1 ? 1 : -1]
      const outside = (a: number, b: number): XYZ => [corner[0] + u[0] * a * signs[0] + v[0] * b * signs[1], thing.top, corner[1] + u[1] * a * signs[0] + v[1] * b * signs[1]]
      if (level.some((one) => [outside(0.05, -0.05), outside(-0.05, 0.05)].some((at) => within(one, at, 0.02)))) continue
      const own: [number, number, number][] = []
      for (let k = 0; k < near.count; k++) {
        const [x, y, z] = near.at(k)
        if (Math.abs(y - thing.top) > 0.04 || near.normal(k)[1] < 0.8) continue
        const away: Flat = [x - from[0], z - from[1]]
        const s = (flatDot(away, u) - (signs[0] > 0 ? wide : 0)) * signs[0]
        const t = (flatDot(away, v) - (signs[1] > 0 ? deep : 0)) * signs[1]
        if (s > -0.32 && t > -0.32 && s < 0.12 && t < 0.12) own.push([s, t, y])
      }
      const [s, t] = [edgeOf(own.map(([a, b]) => [b, a]), 0.05, 3), edgeOf(own.map(([a, b]) => [a, b]), 0.05, 3)]
      if (s === null || t === null) continue
      const at = corner.map((c, k) => c + u[k] * s * signs[0] + v[k] * t * signs[1])
      const inward = [-0.12, -0.12]
      const isEdge = [
        [0.1, inward[1]],
        [inward[0], 0.1],
      ].every(([a, b]) => {
        const [x, z] = at.map((c, k) => c + u[k] * a * signs[0] + v[k] * b * signs[1])
        const { past, met } = looked(storey.parts, [x, thing.top - 0.02, z], null, 0.05)
        return past > 0 && !met
      })
      if (!isEdge) continue
      add(`${id}, corner ${n + 1}`, called === 'table' ? 'table corner' : 'corner of a thing', [corner[0], thing.top, corner[1]], [at[0], median(own.map((p) => p[2])), at[1]])
    }
  }
  return out
}

export function agreementAt(camera: PerspectiveCamera, landmarks: Landmark[], scan: Shown, doubt: number | null = 0) {
  const seen = landmarks.flatMap(({ id, kind, simple, scan: at, metres }) => {
    const [a, b] = [project(camera, simple), project(camera, at)]
    if (!a?.inside || !b?.inside) return []
    const px = Math.round((b.x * scan.width) / camera.width)
    const py = Math.round((b.y * scan.height) / camera.height)
    let shown = false
    for (let y = py - 3; y <= py + 3; y++)
      for (let x = px - 3; x <= px + 3; x++) {
        const k = y * scan.width + x
        if (x >= 0 && y >= 0 && x < scan.width && y < scan.height && scan.is[k] === cellIs.seen && Math.abs(scan.depth[k] - b.depth) < 0.1) shown = true
      }
    if (!shown) return []
    return [
      {
        landmark: id,
        kind,
        detailed: [tidy(b.x, 1), tidy(b.y, 1)],
        architectural: [tidy(a.x, 1), tidy(a.y, 1)],
        metres: { detailed: at, architectural: simple },
        pixels: tidy(Math.hypot(a.x - b.x, a.y - b.y), 1),
        centimetres: tidy(metres * 100, 1),
      },
    ]
  })
  const worst = seen.reduce((most, { centimetres }) => Math.max(most, centimetres), 0)
  return { landmarks: seen, worstCentimetres: seen.length ? worst : null, limitCentimetres: settings.limit * 100, agrees: !seen.length ? null : worst > settings.limit * 100 ? false : seen.length > 1 || (doubt !== null && doubt < settings.limit) ? true : null }
}

export function shareApart(scan: Shown, drawn: Shown) {
  let [both, apart, solidOverUnseen, hatchedOverSeen] = [0, 0, 0, 0]
  const solid = (is: number) => is === cellIs.seen || is === cellIs.air || is === cellIs.window || is === cellIs.door
  for (let k = 0; k < scan.is.length; k++) {
    const [a, b] = [scan.is[k] === cellIs.seen, solid(drawn.is[k])]
    if (a && b) {
      both++
      if (Math.abs(scan.depth[k] - drawn.depth[k]) > 0.1 + 0.03 * scan.depth[k]) apart++
    }
    if (!a && b) solidOverUnseen++
    if (a && (drawn.is[k] === cellIs.unseen || drawn.is[k] === cellIs.worked)) hatchedOverSeen++
  }
  const all = scan.is.length
  return { apart: tidy(both ? apart / both : 0), solidOverUnseen: tidy(solidOverUnseen / all), hatchedOverSeen: tidy(hatchedOverSeen / all) }
}

export function stripStops(stations: Station[]) {
  if (stations.length <= settings.strip) return stations.map((_, n) => n)
  const first = new Set<number | null>()
  const worth = stations.map(({ kind, name, room }) => {
    if (kind === 'around' && name.startsWith('Looking at')) return 0
    if (kind === 'around' && !first.has(room)) {
      first.add(room)
      return 0
    }
    return { given: 1, doorway: 1, opening: 1, around: 2, walk: 3 }[kind]
  })
  return stations
    .map((_, n) => n)
    .sort((a, b) => worth[a] - worth[b] || a - b)
    .slice(0, settings.strip)
    .sort((a, b) => a - b)
}

type WalkRecording = { recordingId: string; name: string; mark: string; transform: number[]; sha256?: string }
type WalkFrame = { recordings: WalkRecording[]; anchors?: WalkRecording[] }

export function walkFrame(
  home: Home,
  storey: Storey,
  members: { recordingId: string; mark?: string | null; sha256?: string }[],
): WalkFrame {
  const describe = ({ recordingId, name, placement }: Part): WalkRecording => {
    const member = members.find((m) => m.recordingId === recordingId)
    if (!member?.sha256) throw request('recording_needed', `Kumo needs the recording of ${name} to save this walk.`, { recordingId })
    return { recordingId, name, mark: member.mark ?? '', transform: placement.transform, sha256: member.sha256 }
  }
  const group = home.groups.find(({ storeys }) => storeys.includes(storey))
  const anchors = (group?.storeys ?? [])
    .flatMap((floor) => floor === storey ? [] : floor.parts)
    .sort((a, b) => a.index - b.index)
    .map(describe)
  return { recordings: storey.parts.map(describe), ...(anchors.length ? { anchors } : {}) }
}

export type WalkReference = WalkFrame & {
  kind: 'walk'
  version: 1
  title: string
  place: { id: string; name: string } | null
  metres: number | null
  line: Flat[][]
  notes: string[]
  stations: ({ name: string; room: number | null; kind: Station['kind'] } & Shot)[]
  proposed: { recordingId: string; proposal: string; alternative: string; revision: number }[]
}

export const stationsOf = (ref: WalkReference): Station[] =>
  ref.stations.map(({ name, room, kind, eye, target, fov }) => ({ name, room, kind, shot: { eye, target, fov }, camera: shotCamera({ eye, target, fov }) }))

export function readWalkReference(value: unknown): WalkReference {
  const outer = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const ref = (outer.reference ?? outer) as WalkReference
  const wrong = () => request('invalid_reference', 'This is not a walk reference this version of Kumo can draw. Pass the reference a walk returned.')
  if (ref.kind !== 'walk' || ref.version !== 1 || ![ref.recordings, ref.stations, ref.proposed].every(Array.isArray) || !ref.recordings.length || !ref.stations.length || ref.stations.length > 40) throw wrong()
  const text = (v: unknown): v is string => typeof v === 'string' && v.length < 300
  if (!text(ref.title) || !(ref.place === null || (text(ref.place?.id) && text(ref.place.name)))) throw wrong()
  const ids = new Set<string>()
  const recording = (entry: WalkRecording) => {
    if (!text(entry?.recordingId) || !entry.recordingId || ids.has(entry.recordingId) || !text(entry.name) || !text(entry.mark)) throw wrong()
    const { recordingId, name, mark, transform, sha256 } = entry
    if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256))) throw wrong()
    if (!Array.isArray(transform) || transform.length !== 16 || !transform.every(Number.isFinite)) throw wrong()
    ids.add(recordingId)
    return { recordingId, name, mark, transform, sha256 }
  }
  if (ref.anchors !== undefined && !Array.isArray(ref.anchors)) throw wrong()
  const recordings = ref.recordings.map(recording)
  const anchors = ref.anchors?.map(recording)
  if (![ref.line, ref.notes].every(Array.isArray) || !ref.notes.every((note) => typeof note === 'string') || !ref.line.every((leg) => Array.isArray(leg) && leg.every((at) => Array.isArray(at) && at.length === 2 && at.every(Number.isFinite)))) throw wrong()
  if (!ref.proposed.every((p) => text(p?.recordingId) && text(p.proposal) && text(p.alternative) && Number.isInteger(p.revision))) throw wrong()
  return {
    kind: 'walk',
    version: 1,
    title: ref.title,
    place: ref.place && { id: ref.place.id, name: ref.place.name },
    recordings,
    ...(anchors?.length ? { anchors } : {}),
    metres: Number.isFinite(ref.metres) ? ref.metres : null,
    line: ref.line,
    notes: ref.notes,
    stations: ref.stations.map((s, n) => {
      if (!text(s?.name) || !['around', 'walk', 'doorway', 'opening', 'given'].includes(s.kind)) throw wrong()
      const { eye, target, fov } = s
      if (![eye, target].every((at) => Array.isArray(at) && at.length === 3) || typeof fov !== 'number') throw wrong()
      return { name: s.name.trim() || `Stop ${n + 1}`, room: Number.isInteger(s.room) ? s.room : null, kind: s.kind, eye, target, fov }
    }),
    proposed: ref.proposed.map(({ recordingId, proposal, alternative, revision }) => ({ recordingId, proposal, alternative, revision })),
  }
}

export function checkWalkCopy(saved: WalkRecording, mark: string, sha256?: string) {
  if (saved.mark !== mark || (saved.sha256 !== undefined && saved.sha256 !== sha256))
    throw request('changed_recording', `${saved.name} is not the same copy of the recording this walk was drawn from. Use the same copy, or ask for a new walk.`, { recordingId: saved.recordingId })
}

export function sameJoin(ref: WalkReference, current: WalkFrame) {
  const added = current.recordings.filter((p) => !ref.recordings.some((r) => r.recordingId === p.recordingId))
  if (added.length)
    throw request('other_recordings', `This walk was drawn from ${listed(ref.recordings.map((r) => r.name))}, and ${listed(added.map((p) => p.name))} ${added.length === 1 ? 'is' : 'are'} joined to the floor now too, so it would not be the same walk. Ask for a new walk.`, { added: added.map((p) => p.recordingId) })
  const check = (entry: WalkRecording, members: WalkRecording[]) => {
    const { recordingId, transform } = entry
    const part = members.find((p) => p.recordingId === recordingId)
    if (!part) throw request('rooms_not_joined', 'The recordings of this walk are no longer joined, so it cannot be drawn again. Ask for a new walk.', { recordingId })
    checkWalkCopy(entry, part.mark, part.sha256)
    if (part.transform.some((v, k) => Math.abs(v - transform[k]) > 1e-6))
      throw request('stale_join', `${part.name} is joined to the home in another place now than when this walk was made, so its cameras would look at the wrong things. Ask for a new walk.`, { recordingId })
  }
  for (const entry of ref.recordings) check(entry, current.recordings)
  for (const entry of ref.anchors ?? []) check(entry, current.anchors ?? [])
}

export const eyeOf = (camera: PerspectiveCamera) => describeCamera(camera).eye
export const cellSized = (camera: PerspectiveCamera, width: number) => resized(camera, width, Math.round((width * camera.height) / camera.width))
