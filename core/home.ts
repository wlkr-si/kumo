import { type Alignment, type Candidate, inPlace } from './align.ts'
import { camerasAt } from './camera.ts'
import { Segment } from './segment.ts'
import {
  body,
  cameraPath,
  continuous,
  crossingOf,
  type Eye,
  firstCrossing,
  levelStep,
  stride,
  wentThrough,
} from './crossing.ts'
import type { Approach } from './approach.ts'
import type { Overlap } from './overlap.ts'
import { reversedLocal } from './local.ts'
import { reversedGap, reversedViews } from './registration.ts'
import type { PassAlternative, PassConflict, PassEvidence } from './pass.ts'
import { cameraPose, isPose, isWalk, storeySeparation } from './walkframes.ts'
import { returnAlert } from './revisit.ts'
import { observations, type Scan, transform as apply, type XYZ } from './capture.ts'
import { type Pixel, toUpright, type Turn, uprightTurn } from './upright.ts'
import { spoken } from './brief.ts'
import { roomSurface } from './geometry.ts'
import { invert, type mapSpace, move, type Stale } from './places.ts'
import { doubtAt, errorBetween, joinErrors } from './relative.ts'
import {
  cellState,
  centreOf,
  type Flat,
  type Grid,
  type ObservedPlan,
  type PreparedPlan,
  type PlanUse,
  preparePlan,
  planCell,
  type PlanMeasurement,
} from './plan.ts'
import { type OpenedScan, Refusal, sha256 } from './recording.ts'

const settings = {
  views: 120,
  viewColumns: 80,
  nearestView: 0.3,
  depthMargin: 0.1,
  sameWall: 0.12,
  meetingWall: 0.06,
  strayWall: 0.2,
  coveredWall: 0.25,
  stride,
  doorHalf: 0.45,
  widestDoor: 1.2,
  shut: 0.25,
  cornerApart: 0.1,
  cornerFar: 0.6,
  wallApart: 0.45,
  touching: 0.3,
  sameLevel: 0.1,
  sameThing: 0.6,
  topApart: 0.12,
  passage: [0.5, 1.6],
  wallThickness: 0.5,
  room: 1,
  bridge: 6,
  low: 0.3,
  body,
  leaf: [0.35, 1.2],
  unseenWall: 1.5,
  doubted: 0.15,
  wrongJoin: 1.2,
  noted: 0.2,
  hinge: 0.25,
  seenPast: 0.12,
  overhead: 1.8,
  within: 0.08,
  doorLabel: 7,
  graze: 0.3,
  clearance: 0.3,
  closest: 0.2,
  person: 0.4,
  sliver: 0.25,
}

type ViewPhoto = { imageWidth: number; imageHeight: number; across: number; down: number; turn: Turn }

export type View = {
  frame: number
  photo?: ViewPhoto
  pose: number[]
  lens: [number, number, number, number]
  width: number
  height: number
  depth: Float32Array
}
export type HomeSource = {
  recordingId: string
  plan: ObservedPlan
  eyes: Eye[]
  views: View[]
  doorFaces: string[]
  revisit?: Awaited<ReturnType<typeof returnAlert>>
}
export type HomePlan = PreparedPlan & Pick<HomeSource, 'doorFaces' | 'revisit'>
export type Placement = Extract<ReturnType<typeof mapSpace>, { known: true }>
export type Member = {
  recordingId: string
  name: string
  space: ReturnType<typeof mapSpace>
  evidence?: string
  stale?: Stale
}
export type Refused = {
  code: string
  message: string
  nextView: string | null
  look?: { frame: number; at: number[] }
  comparison?: {
    from: string
    to: string
    candidates?: Candidate[]
    check?: Overlap
    pass?: PassEvidence
    alternativePass?: PassAlternative
    conflict?: PassConflict
    heightDifferenceMetres?: number
  }
}
export type Compared = { found: Alignment } | { refused: Refused }
export type Join = {
  recordingId: string
  name: string
  how: 'frame' | 'saved' | 'computed'
  to: string | null
  found: Alignment | null
  evidence: string | null
  stale: Stale | null
  apart: (Refused & { from: string }) | null
}
export type Placed = { index: number; name: string; recordingId: string; placement: Placement }
export type Group = { frame: 'place' | 'recording'; members: Placed[] }

const round = (v: number, places = 3) => Number(v.toFixed(places)) + 0
const flat = ([x, z]: number[]): Flat => [round(x), round(z)]
const dot = (a: Flat, b: Flat) => a[0] * b[0] + a[1] * b[1]
const less = (a: Flat, b: Flat): Flat => [a[0] - b[0], a[1] - b[1]]
const gap = (a: Flat, b: Flat) => Math.hypot(a[0] - b[0], a[1] - b[1])
const between = (a: Flat, b: Flat, t = 0.5): Flat => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'unavailable', details)

export { doubtAt }

export async function planForHome(
  opened: OpenedScan,
  scan: Scan,
  prepared?: PreparedPlan,
  use: PlanUse = 'once',
): Promise<HomePlan> {
  const ready = prepared ?? (await preparePlan(opened, scan, use))
  const revisit = isWalk(scan) ? await returnAlert(scan) : undefined
  return { ...ready, doorFaces: await findDoorFaces(scan, ready.plan), ...(revisit ? { revisit } : {}) }
}

const fromDepth = (plan: ObservedPlan) => plan.issues?.some((issue) => issue.code === 'missing_mesh')

export async function readForHome(opened: OpenedScan, scan: Scan, kept?: HomePlan): Promise<HomeSource> {
  const { plan, doorFaces, revisit } = kept ?? (await planForHome(opened, scan))
  const length = scan.frames.length
  const step = Math.max(1, Math.ceil(length / settings.views))
  const depthOnly = fromDepth(plan)
  const count = depthOnly ? Math.min(length, 2 * settings.views) : Math.ceil(length / step)
  const views: View[] = []
  for (let i = 0; i < count; i++) {
    const n = depthOnly ? Math.round((i * (length - 1)) / Math.max(1, count - 1)) : i * step
    const f = scan.frames[n]
    if (!isPose(f)) continue
    const stride = Math.max(1, Math.round(f.width / settings.viewColumns))
    const [width, height] = [Math.floor(f.width / stride), Math.floor(f.height / stride)]
    const data = await observations(scan, f, false)
    const depth = new Float32Array(width * height)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const at = y * stride * f.width + x * stride
        if (data.confidence[at]) depth[y * width + x] = data.depth.getFloat32(at * 4, true)
      }
    const [across, down] = [f.width / f.imageWidth / stride, f.height / f.imageHeight / stride]
    const [fx, fy, cx, cy] = f.intrinsics
    views.push({
      frame: n,
      photo: f.jpegBytes
        ? { imageWidth: f.imageWidth, imageHeight: f.imageHeight, across, down, turn: uprightTurn(scan, n) }
        : undefined,
      pose: cameraPose(f.pose),
      width,
      height,
      depth,
      lens: [fx * across, fy * down, cx * across, cy * down],
    })
  }
  const eyes = cameraPath(scan)
  return { recordingId: opened.recordingId, plan, eyes, views, doorFaces, ...(revisit ? { revisit } : {}) }
}

async function findDoorFaces(scan: Scan, { walls, openings, furniture }: ObservedPlan) {
  const faces = openings.flatMap(({ id, kind, wall: on, from, to }) => {
    const wall = walls.find((w) => w.id === on)
    return kind === 'door' && wall
      ? [{ id, from, direction: less(to, from), length: gap(from, to), facing: wall.facing, door: 0, all: 0 }]
      : []
  })
  const things = furniture
    .filter(({ kind }) => kind === 'door')
    .map(({ id, corners }) => ({ id, corners: grown(corners, 0.03), own: [] as { at: Flat; way: Flat; area: number; door: boolean }[] }))
  if (!(faces.length + things.length) || !scan.meshes.length) return []
  const { positions, indices, categories } = await roomSurface(scan)
  for (let n = 0; n < indices.length; n += 3) {
    const a = 3 * indices[n],
      b = 3 * indices[n + 1],
      c = 3 * indices[n + 2]
    const ux = positions[b] - positions[a],
      uy = positions[b + 1] - positions[a + 1],
      uz = positions[b + 2] - positions[a + 2]
    const vx = positions[c] - positions[a],
      vy = positions[c + 1] - positions[a + 1],
      vz = positions[c + 2] - positions[a + 2]
    const x = uy * vz - uz * vy,
      y = uz * vx - ux * vz,
      z = ux * vy - uy * vx
    const area = Math.hypot(x, y, z) / 2
    if (Math.hypot(x, z) < 1.4 * area) continue
    const at: Flat = [
      (positions[a] + positions[b] + positions[c]) / 3,
      (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3,
    ]
    const door = categories[n / 3] === settings.doorLabel
    for (const face of faces) {
      if (x * face.facing[0] + z * face.facing[1] < 1.4 * area) continue
      const away = less(at, face.from)
      if (Math.abs(dot(away, face.facing)) > 0.03) continue
      const along = dot(away, face.direction) / face.length
      if (along < 0 || along > face.length) continue
      face.all += area
      if (door) face.door += area
    }
    for (const { corners, own } of things) if (inside(corners, at)) own.push({ at, way: [x / 2, z / 2], area, door })
  }
  return [
    ...faces.filter(({ door, all }) => door > 0.6 * all).map(({ id }) => id),
    ...things.filter(({ own }) => isOnlyDoor(own)).map(({ id }) => id),
  ]
}

function isOnlyDoor(own: { at: Flat; way: Flat; area: number; door: boolean }[]) {
  const doors = own.filter(({ door }) => door)
  let [c, s] = [0, 0]
  for (const { way } of doors) {
    const angle = 2 * Math.atan2(way[1], way[0])
    c += Math.hypot(...way) * Math.cos(angle)
    s += Math.hypot(...way) * Math.sin(angle)
  }
  const across: Flat = [Math.cos(Math.atan2(s, c) / 2), Math.sin(Math.atan2(s, c) / 2)]
  const reachOn = (axis: Flat) => {
    const offsets = doors.map(({ at }) => dot(at, axis)).sort((a, b) => a - b)
    return { from: offsets[Math.floor(0.05 * offsets.length)], to: offsets[Math.floor(0.95 * offsets.length)] }
  }
  const [deep, long] = [reachOn(across), reachOn([-across[1], across[0]])]
  if (!doors.length || deep.to - deep.from > 0.12) return false
  const beside = own.filter(({ at }) => {
    const [d, t] = [dot(at, across), at[1] * across[0] - at[0] * across[1]]
    return (d < deep.from - 0.03 || d > deep.to + 0.03) && t > long.from + 0.1 && t < long.to - 0.1
  })
  return beside.reduce((sum, { area }) => sum + area, 0) < 0.05
}

const still: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
const unmoved = (mapping: string): Placement => ({
  known: true,
  transform: still,
  uncertainty: { metresAtPivot: 0, degrees: 0, pivot: [0, 0, 0] },
  mapping,
  by: 'stated',
  replaced: false,
})

function disagree(p: Placement, q: Placement) {
  const [x, y, z] = p.uncertainty.pivot
  const between = [
    [x, y, z],
    [x + 2, y, z],
    [x, y, z + 2],
  ].map((at) => {
    const there = move(q.transform, move(invert(p.transform), at))
    const metres = Math.hypot(...there.map((v, k) => v - at[k]))
    return { metres, spare: 0.05 + (doubtAt(p, at) ?? 0) + (doubtAt(q, at) ?? 0) - metres }
  })
  const worst = between.reduce((a, b) => (b.spare < a.spare ? b : a))
  return worst.spare < 0 ? worst.metres : null
}

type Settled = { placement: Placement; to: Placed; found: Alignment }

export async function joinRecordings(
  members: Member[],
  compare: (from: Member, to: Member) => Promise<Compared>,
) {
  const groups: Group[] = []
  const joins = new Map<number, Join>()
  const note = (index: number, join: Partial<Join> & Pick<Join, 'how'>) => {
    const { recordingId, name, stale } = members[index]
    const blank = { to: null, found: null, evidence: null, apart: null }
    joins.set(index, { recordingId, name, stale: stale ?? null, ...blank, ...join })
  }
  const place = (index: number, placement: Placement): Placed => {
    const { recordingId, name } = members[index]
    return { index, name, recordingId, placement }
  }
  const waiting: number[] = []
  const saved: Placed[] = []
  for (const [index, { space, stale, evidence }] of members.entries()) {
    if (!space.known || stale) {
      waiting.push(index)
      continue
    }
    saved.push(place(index, space))
    note(index, { how: 'saved', evidence: evidence ?? null })
  }
  if (saved.length) groups.push({ frame: 'place', members: saved })

  const refusedBy = new Map<number, Refused & { from: string }>()
  const settle = async (index: number, group: Group): Promise<Settled | null> => {
    const fits: Settled[] = []
    const failures: (Refused & { from: string })[] = []
    for (const to of group.members) {
      const [first, second] = index > to.index ? [index, to.index] : [to.index, index]
      const compared = await compare(members[first], members[second])
      if ('refused' in compared) {
        const { look, ...refused } = compared.refused
        failures.push({ ...refused, ...(look && first === index ? { look } : {}), from: to.name })
      }
      else {
        const found = first === index ? compared.found : turnedRound(compared.found)
        const { transform, pivot, uncertaintyMetres, uncertaintyDegrees } = inPlace(found, to.placement)
        const uncertainty = { metresAtPivot: uncertaintyMetres, degrees: uncertaintyDegrees, pivot }
        const placement = { ...unmoved('computed'), transform, uncertainty, by: 'inferred' as const }
        fits.push({ placement, to, found })
      }
    }
    const order = [
      'ambiguous_alignment',
      'heights_disagree',
      'walls_disagree',
      'contents_disagree',
      'weak_overlap',
      'no_overlap',
    ]
    const rank = ({ code }: Refused) => (order.indexOf(code) + order.length) % order.length
    failures.sort((a, b) => rank(a) - rank(b))
    if (!fits.length || failures[0]?.code === 'ambiguous_alignment' || failures[0]?.code === 'heights_disagree') {
      if (failures[0] && (!refusedBy.has(index) || rank(failures[0]) < rank(refusedBy.get(index) as Refused)))
        refusedBy.set(index, failures[0])
      return null
    }
    const doubt = (s: Settled) => s.placement.uncertainty.metresAtPivot ?? Infinity
    fits.sort((a, b) => doubt(a) - doubt(b) || a.to.index - b.to.index)
    for (const other of fits.slice(1)) {
      const metres = disagree(fits[0].placement, other.placement)
      if (metres === null) continue
      refusedBy.set(index, {
        code: 'conflicting_alignment',
        message: `Fitting it to ${fits[0].to.name} and to ${other.to.name} puts it in places ${metres.toFixed(2)} m apart, so one of them is wrong and Kumo will not choose.`,
        nextView: `Walk once from what ${fits[0].to.name} shows to what ${other.to.name} shows in one recording.`,
        from: fits[0].to.name,
      })
      return null
    }
    return fits[0]
  }
  while (waiting.length) {
    let joined = false
    for (const index of waiting) {
      for (const group of groups) {
        const fit = await settle(index, group)
        if (!fit) continue
        group.members.push(place(index, fit.placement))
        note(index, { how: 'computed', to: fit.to.name, found: fit.found })
        waiting.splice(waiting.indexOf(index), 1)
        joined = true
        break
      }
      if (joined) break
    }
    if (joined) continue
    const index = waiting.shift() as number
    groups.push({ frame: 'recording', members: [place(index, unmoved('frame'))] })
    note(index, { how: 'frame', apart: refusedBy.get(index) ?? null })
  }
  for (const group of groups) group.members.sort((a, b) => a.index - b.index)
  return { groups, joins: members.map((_, index) => joins.get(index) as Join) }
}

export function turnedRound(found: Alignment): Alignment {
  const { transform, uncertainty, from, to, overlap, frames, sampled, runnerUp } = found
  const into = invert(transform)
  return {
    ...found,
    from: to,
    to: from,
    transform: into,
    yawDegrees: -found.yawDegrees,
    uncertainty: { ...uncertainty, pivot: move(into, uncertainty.pivot) },
    overlap: { ofFrom: overlap.ofTo, ofTo: overlap.ofFrom },
    frames: { from: frames.to, to: frames.from },
    ...(found.walk
      ? {
          walk: {
            ...found.walk,
            ...reversedViews(found.walk, into),
            localGap: reversedGap(found.walk.localGap),
            local: reversedLocal(found.walk.local),
          },
        }
      : {}),
    sampled: { from: sampled.to, to: sampled.from },
    disagreeing: found.disagreeing.map(({ at, seenIn }) => ({
      at: move(into, at),
      seenIn: seenIn === 'from' ? ('to' as const) : ('from' as const),
    })),
    moved: found.moved.map(({ at, metres, seenIn }) => ({
      at: move(into, at),
      metres,
      seenIn: seenIn === 'from' ? ('to' as const) : ('from' as const),
    })),
    runnerUp: runnerUp
      ? { ...runnerUp, transform: invert(runnerUp.transform), yawDegrees: -runnerUp.yawDegrees }
      : null,
  }
}

export type Part = Placed & { source: HomeSource; into: number[]; ground: number }
type EndIs = 'corner' | 'edge' | 'open' | 'crossing'
type End = { at: number; is: EndIs; part: Part; with?: string }
type Span = { from: number; to: number }
type WallReading = {
  part: Part
  id: string
  normal: Flat
  along: Flat
  offset: number
  low: End
  high: End
  pieces: (Span & { status: 'observed' | 'inferred' | 'opening' })[]
  openings: OpeningReading[]
  labelled: boolean
  top: number | null
  length?: PlanMeasurement
}
type OpeningReading = Span & {
  part: Part
  id: string
  kind: 'window' | 'door' | 'opening'
  fromWalk?: true
  width?: PlanMeasurement
  how: string
}
export type HomeWall = Omit<WallReading, 'part' | 'openings' | 'pieces' | 'length' | 'top'> & {
  readings: WallReading[]
  missing: { part: Part; by: Part; metres: number; at: Flat; beyond: boolean; asDoor?: boolean }[]
  shifted: { part: Part; metres: number; at: Flat; beyond: boolean }[]
  seen: Span[]
  openings: HomeOpening[]
  maybeDoor: boolean
}
export type HomeOpening = Span & {
  id: string
  kind: OpeningReading['kind']
  wall: HomeWall
  ends: [Flat, Flat]
  best: OpeningReading
  frame?: FrameSupport
  readings: OpeningReading[]
  crossings: Map<Part, number>
  other: HomeOpening | null
  cut?: true
  clear: Part[]
  shut: { part: Part; metres: number; whole: boolean }[]
  solid: Span[]
  closed: boolean
}
export type Leaf = {
  part: Part
  of: 'wall' | 'thing'
  id: string
  ends: [Flat, Flat]
  cut?: Span
  loose?: boolean
  by: Part | 'label' | null
}
type ThingReading = {
  part: Part
  id: string
  kind: string
  standing: boolean
  on: string | null
  corners: Flat[]
  outline?: Flat[][]
  sides: string[]
  wallSides: number[]
  top: number
  bottom: number
  frames: number[]
  inPart?: boolean
  size: Partial<Record<'width' | 'depth' | 'height', PlanMeasurement>>
}
export type HomeThing = ThingReading & { readings: ThingReading[]; missingIn: Part[]; room: number }
export type Level = { key: string; id: string; y: number; parts: Part[]; cells: number }
export type HomeRoom = {
  key: string
  id: string
  number: number
  floor: number
  unseen: number
  middle: Flat
  level: number
  parts: Part[]
}
export type Doorway = {
  id: string
  sameCrossing?: { main: HomeOpening; others: { id: string; lookCloser: { room: string; frame: number } }[] }
  openings: HomeOpening[]
  rooms: [number, number]
  walked: Part[]
}
export type Disagreement = { about: string[]; at: Flat; message: string }
type Space = {
  parts: Part[]
  grid: Grid
  floorBy: Uint32Array
  blocked: Uint8Array
  right: Int16Array
  down: Int16Array
  walls: HomeWall[]
  openings: HomeOpening[]
  jambs: [Flat, Flat][]
  leaves: Leaf[]
  maybeDoors: Leaf[]
  room: Int16Array
  sizes: number[]
  visits: Map<number, WalkedFloor>
}
export type Storey = Space & {
  things: HomeThing[]
  rooms: HomeRoom[]
  doorways: Doorway[]
  levels: Level[]
  levelOf: Int8Array
  disagreements: Disagreement[]
  seenThrough: SeenThrough[]
  doubted: Part[]
}

type Line = Pick<HomeWall, 'along' | 'normal' | 'offset'>

const wallMark = -1
const nameOf = (part: Part, id: string) => `${part.name}/${id}`
const onto = (part: Part, [x, z]: Flat, y = part.ground): Flat => {
  const [a, , b] = apply(part.placement.transform, x, y, z)
  return [a, b]
}
const point = (line: { along: Flat; normal: Flat; offset: number }, at: number): Flat => [
  line.along[0] * at + line.normal[0] * line.offset,
  line.along[1] * at + line.normal[1] * line.offset,
]
const shared = (a: Span, b: Span) => Math.min(a.to, b.to) - Math.max(a.from, b.from)
const spanOf = (low: number, high: number): Span => ({ from: Math.min(low, high), to: Math.max(low, high) })

function united(spans: Span[]) {
  const out: Span[] = []
  for (const { from, to } of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1)
    if (last && from <= last.to + 0.02) last.to = Math.max(last.to, to)
    else out.push({ from, to })
  }
  return out
}

function without(spans: Span[], holes: Span[]) {
  let left = spans.filter(({ from, to }) => to - from > 0.02)
  for (const hole of holes) {
    const next: Span[] = []
    for (const { from, to } of left) {
      const end = Math.min(to, hole.from),
        start = Math.max(from, hole.to)
      if (end - from > 0.02) next.push({ from, to: end })
      if (to - start > 0.02) next.push({ from: start, to })
    }
    left = next
  }
  return left
}

export const isOpen = ({ kind, crossings, clear, closed }: HomeOpening) =>
  !closed && (kind === 'opening' || (kind === 'door' && crossings.size + clear.length > 0))

export function wallPieces({ low, high, seen, openings }: HomeWall) {
  const whole = [{ from: low.at, to: high.at }]
  const holes = openings.filter(isOpen)
  const observed = without(seen, holes)
  return [
    ...observed.map((span) => ({ ...span, status: 'observed' as const })),
    ...without(whole, [...holes, ...observed]).map((span) => ({ ...span, status: 'inferred' as const })),
  ]
}

function readWalls(part: Part): WallReading[] {
  const { walls, openings, measurements } = part.source.plan
  const find = (id: string) => measurements.find((m) => m.id === id)
  const zero = onto(part, [0, 0])
  return walls.map((wall) => {
    const [a, b] = [onto(part, wall.from.at), onto(part, wall.to.at)]
    const long = gap(a, b) || 1
    const along: Flat = [(b[0] - a[0]) / long, (b[1] - a[1]) / long]
    const facing = less(onto(part, wall.facing), zero)
    const side = Math.sign(-along[1] * facing[0] + along[0] * facing[1]) || 1
    const normal: Flat = [-along[1] * side, along[0] * side]
    const at = (p: Flat) => dot(onto(part, p), along)
    return {
      part,
      id: wall.id,
      normal,
      along,
      offset: dot(a, normal),
      low: { at: dot(a, along), is: wall.from.is, part, with: wall.from.with },
      high: { at: dot(b, along), is: wall.to.is, part, with: wall.to.with },
      pieces: wall.parts.map(({ status, from, to }) => ({
        status: status === 'observed' && (wall.seenHeights?.[0] ?? 0) > settings.overhead ? ('inferred' as const) : status,
        ...spanOf(at(from), at(to)),
      })),
      openings: openings
        .filter((o) => o.wall === wall.id)
        .map(({ id, kind, from, to }) => {
          const width = find(`${id}.width`)
          return { part, id, kind, ...spanOf(at(from), at(to)), width, how: width?.how ?? '' }
        }),
      labelled: wall.knownBy === 'label',
      top: wall.seenHeights?.[1] ?? null,
      length: find(`${wall.id}.length`),
    }
  })
}

const openEnds = ({ low, high }: Pick<WallReading, 'low' | 'high'>) =>
  [low, high].filter((end) => end.is !== 'corner').length

function along(wall: Line, other: WallReading): Span {
  const ends = [other.low.at, other.high.at].map((at) => dot(point(other, at), wall.along))
  return spanOf(ends[0], ends[1])
}

const reachOf = ({ low, high }: Pick<WallReading, 'low' | 'high'>): Span => ({ from: low.at, to: high.at })

function sharedCrossings(a: WallReading, b: WallReading) {
  if (a.part.recordingId === b.part.recordingId) return false
  const crossed = (wall: WallReading) => {
    const { part } = wall
    const openings = wall.openings.filter(
      (o) =>
        o.kind === 'opening' && !o.fromWalk && o.to - o.from >= 0.35 && o.to - o.from <= settings.widestDoor,
    )
    if (openings.length < 2) return []
    const path = pathOf(part)
    return path.flatMap((p, i) => {
      if (
        !i ||
        part.source.eyes[i].frame !== part.source.eyes[i - 1].frame + 1 ||
        gap(path[i - 1], p) >= settings.stride
      )
        return []
      const t = crossingOf(wall, path[i - 1], p)
      if (t === null) return []
      const opening = openings.find((o) => t > o.from && t < o.to)
      if (!opening || !bodyThrough(wall, path, i, part, [part])) return []
      return [{ ...onLine(a, wall, opening), at: dot(point(wall, t), a.along) }]
    })
  }
  const first = crossed(a),
    second = crossed(b)
  const matches = first.filter((x) =>
    second.some((y) => {
      const common = shared(x, y)
      return (
        common >= 0.3 &&
        common >= 0.65 * Math.max(x.to - x.from, y.to - y.from) &&
        x.at > y.from &&
        x.at < y.to &&
        y.at > x.from &&
        y.at < x.to &&
        Math.abs(x.at - y.at) <= settings.strayWall
      )
    }),
  )
  return matches.some((x) => matches.some((y) => y.from - x.to >= settings.widestDoor))
}

function sameWall(wall: WallReading[], other: WallReading) {
  if (wall.some((mine) => mine.part === other.part && shared(reachOf(mine), along(mine, other)) > 0.1))
    return -Infinity
  let most = -Infinity
  for (const mine of wall) {
    if (mine.part === other.part || dot(mine.normal, other.normal) < 0.994) continue
    const over = along(mine, other)
    const both = shared(reachOf(mine), over)
    const apart = (at: number) => Math.abs(dot(point(mine, at), other.normal) - other.offset)
    const near = (Math.max(mine.low.at, over.from) + Math.min(mine.high.at, over.to)) / 2
    const doubt = joinDoubt(mine.part, other.part)
    if (apart(near) > (both < 1 ? settings.meetingWall : settings.sameWall) + doubt) continue
    const strays = Math.max(...[over.from, over.to, mine.low.at, mine.high.at].map(apart))
    if (strays > settings.strayWall + doubt) {
      const left = Math.max(mine.low.at, over.from)
      const right = Math.min(mine.high.at, over.to)
      if (
        both < 2 ||
        Math.max(apart(left), apart(right)) > settings.strayWall ||
        !sharedCrossings(mine, other)
      )
        continue
    }
    const long = Math.min(mine.high.at - mine.low.at, over.to - over.from)
    if (both < Math.min(0.3, long / 2) && !(both > -settings.touching && openEnds(mine) && openEnds(other)))
      continue
    most = Math.max(most, both)
  }
  return most
}

const isMaybeDoor = (found: Leaf[], readings: WallReading[]) =>
  readings.every((r) =>
    found.some(({ by, of, part, id }) => !by && of === 'wall' && part === r.part && id === r.id.replace(/-rest$/, '')),
  )

function joinWalls(parts: Part[], found: Leaf[]) {
  const groups: WallReading[][] = []
  for (const part of parts) {
    const swung = found.filter((leaf) => leaf.by && leaf.part === part)
    const readings = readWalls(part).flatMap((reading) => {
      for (const end of [reading.low, reading.high])
        if (end.is === 'corner' && swung.some((leaf) => leaf.of === 'wall' && !leaf.cut && leaf.id === end.with))
          end.is = 'open'
      const own = swung.filter(({ of, id }) => of === 'wall' && id === reading.id)
      if (own.some(({ cut }) => !cut)) return []
      return [own.reduce((left, { cut }) => (cut ? trimmed(left, cut) : left), reading)]
    })
    const alone = readings.map((reading) => ({ ...settleWall([reading]), maybeDoor: isMaybeDoor(found, [reading]) }))
    endPassages(alone, [part], true)
    for (const [n, reading] of readings.entries()) {
      for (const opening of alone[n].openings)
        for (const own of opening.readings)
          if (!reading.openings.some((o) => o.id === own.id)) reading.openings.push(own)
      let best: WallReading[] | null = null
      let most = -Infinity
      for (const group of groups) {
        const fit = sameWall(group, reading)
        if (fit > most) {
          best = group
          most = fit
        }
      }
      if (best) best.push(reading)
      else groups.push([reading])
    }
  }
  return groups.flatMap(settleWalls)
}

const longest = (readings: WallReading[]) =>
  readings.reduce((a, b) => (b.high.at - b.low.at > a.high.at - a.low.at + 0.05 ? b : a))

function settleWalls(readings: WallReading[]): HomeWall[] {
  const main = longest(readings)
  const strays = readings.filter((reading) => {
    const { from, to } = along(main, reading)
    return [from, to].some(
      (at) => Math.abs(dot(point(main, at), reading.normal) - reading.offset) > settings.coveredWall,
    )
  })
  const kept = readings.filter((reading) => !strays.includes(reading))
  return [settleWall(kept), ...(strays.length ? settleWalls(strays) : [])]
}

function onLine(wall: Pick<HomeWall, 'along'>, reading: WallReading, span: Span) {
  const ends = [span.from, span.to].map((at) => dot(point(reading, at), wall.along))
  return spanOf(ends[0], ends[1])
}

function settleWall(readings: WallReading[]): HomeWall {
  const main = longest(readings)
  let { low, high } = main
  for (const reading of readings) {
    if (reading === main) continue
    const { from, to } = along(main, reading)
    const turned = dot(main.along, reading.along) < 0
    const [first, last] = turned ? [reading.high, reading.low] : [reading.low, reading.high]
    const reaches = (mine: End, theirs: End, at: number, sign: number) => {
      const past = (at - mine.at) * sign
      if (mine.is === 'corner') return past > settings.cornerApart + joinDoubt(mine.part, theirs.part)
      return past > 0.05 || (theirs.is === 'corner' && Math.abs(past) < 0.15)
    }
    if (reaches(low, first, from, -1)) low = { ...first, at: from }
    if (reaches(high, last, to, 1)) high = { ...last, at: to }
  }
  const { normal, offset } = main
  const wall: HomeWall = {
    id: nameOf(readings[0].part, readings[0].id),
    normal,
    offset,
    along: main.along,
    low,
    high,
    labelled: readings.some((r) => r.labelled),
    readings: [main, ...readings.filter((r) => r !== main)],
    missing: [],
    shifted: [],
    seen: [],
    openings: [],
    maybeDoor: false,
  }
  const clip = ({ from, to }: Span) => ({ from: Math.max(from, low.at), to: Math.min(to, high.at) })
  wall.seen = united(
    readings
      .flatMap((r) => r.pieces.filter((p) => p.status === 'observed').map((p) => clip(onLine(wall, r, p))))
      .filter((s) => s.to > s.from),
  )
  const groups: OpeningReading[][] = []
  const isSolidElsewhere = ({ part, kind, width, from, to }: OpeningReading) =>
    kind === 'opening' &&
    to - from < settings.passage[0] &&
    !width?.atLeast &&
    readings.some(
      (r) =>
        r.part !== part &&
        r.pieces.reduce((sum, p) => sum + (p.status === 'observed' ? Math.max(0, shared(onLine(wall, r, p), { from, to })) : 0), 0) >
          0.8 * (to - from),
    )
  for (const reading of readings)
    for (const opening of reading.openings) {
      const placed = { ...opening, ...onLine(wall, reading, opening) }
      if (isSolidElsewhere(placed)) continue
      const same = groups.find((group) =>
        group.some(
          (o) =>
            (o.kind === 'window') === (placed.kind === 'window') &&
            shared(o, placed) > 0.5 * Math.min(o.to - o.from, placed.to - placed.from),
        ),
      )
      if (same) same.push(placed)
      else groups.push([placed])
    }
  wall.openings = groups.map((group) => openingOf(wall, group))
  return wall
}

function keepLeftWalls(walls: HomeWall[]) {
  const readings = [...new Set(walls.flatMap((wall) => wall.readings))]
  for (const reading of readings)
    for (const piece of reading.pieces) {
      if (piece.status !== 'observed') continue
      const lost: Span[] = []
      const count = Math.max(1, Math.round((piece.to - piece.from) / 0.05))
      for (let n = 0; n < count; n++) {
        const at = piece.from + ((n + 0.5) / count) * (piece.to - piece.from)
        const spot = point(reading, at)
        const kept = walls.some(
          (wall) =>
            dot(wall.normal, reading.normal) > 0.9 &&
            Math.abs(dot(spot, wall.normal) - wall.offset) <= settings.coveredWall &&
            dot(spot, wall.along) > wall.low.at - 0.1 &&
            dot(spot, wall.along) < wall.high.at + 0.1,
        )
        if (!kept) lost.push({ from: at - 0.025, to: at + 0.025 })
      }
      for (const { from, to } of united(lost)) {
        if (to - from < 0.1) continue
        const { part } = reading
        walls.push(
          settleWall([
            {
              ...reading,
              id: `${reading.id}-rest`,
              low: { at: from, is: 'open', part },
              high: { at: to, is: 'open', part },
              pieces: [{ status: 'observed', from, to }],
              openings: [],
              length: undefined,
            },
          ]),
        )
      }
    }
}

export const floorOf = ({ placement, ground }: Part) => apply(placement.transform, 0, ground, 0)[1]

function stands(part: Part, [x, z]: Flat) {
  const ground = floorOf(part)
  return [0.4, 0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8].some((y) => throughAt(part, [x, ground + y, z], 0.1) === 'met')
}

function trimmed(reading: WallReading, cut: Span): WallReading {
  const pieces = reading.pieces.flatMap((piece) =>
    without([piece], [cut]).map((span) => ({ ...span, status: piece.status })),
  )
  while (pieces.at(-1) && pieces.at(-1)?.status !== 'observed') pieces.pop()
  while (pieces[0] && pieces[0].status !== 'observed') pieces.shift()
  const [first, last] = [pieces[0], pieces.at(-1)]
  if (!first || !last) return reading
  const end = (was: End, at: number): End => (Math.abs(was.at - at) < 0.02 ? was : { ...was, at, is: 'edge' })
  return {
    ...reading,
    pieces,
    low: end(reading.low, first.from),
    high: end(reading.high, last.to),
    openings: reading.openings.filter((o) => o.from > first.from - 0.05 && o.to < last.to + 0.05),
    length: undefined,
  }
}

function sight(part: Part, [x, z]: Flat, heights: number[], facing?: Flat) {
  const ground = floorOf(part)
  return countSight(
    heights.map((y) => depthVotes(part, [x, ground + y, z], settings.depthMargin, 'camera', facing)),
  )
}

function countSight(readings: { met: number; past: number }[]) {
  let met = 0,
    through = 0
  for (const reading of readings) {
    if (reading.met > reading.past) met++
    else if (reading.past) through++
  }
  return { met, through }
}

function isClear(part: Part, [x, z]: Flat, normal: Flat, how: 'square' | 'any' | 'here' | 'back' = 'square') {
  const facing = how === 'square' || how === 'back' ? normal : undefined
  const all = [0.15, 0.3, 0.5, 0.8, 1.1, 1.4, 1.7]
  if (!sight(part, [x, z], all.slice(0, 3), facing).through) return false
  return (how === 'here' || how === 'back' ? [0] : [0, 0.12, -0.12]).every((d) => {
    const { met, through } = sight(part, [x + normal[0] * d, z + normal[1] * d], all, facing)
    return !met && through > (d ? 0 : 2)
  })
}

function sightAlong(a: Flat, b: Flat) {
  const count = Math.max(3, Math.round(gap(a, b) / 0.1))
  return Array.from({ length: count }, (_, n) => between(a, b, (n + 0.5) / count))
}

type FrameHits = {
  votes: Map<number, number>
  offsets: number[]
  step?: number
  past?: Map<number, number>
  pixels?: Map<number, Pixel[]>
}

const byCamera = new WeakMap<View[], (x: number, y: number, z: number) => View[]>()

function nearbyViews(views: View[], x: number, y: number, z: number) {
  if (views.length < 12) return views
  let lookup = byCamera.get(views)
  if (!lookup) {
    lookup = camerasAt(views, settings.nearestView)
    byCamera.set(views, lookup)
  }
  return lookup(x, y, z)
}

function depthVotes(
  part: Part,
  [x, y, z]: XYZ,
  spare: number,
  axis: 'camera' | 'surface',
  normal?: Flat,
  support?: FrameHits,
) {
  const m = part.into
  const [a, b, c] = apply(m, x, y, z)
  const nx = normal ? m[0] * normal[0] + m[8] * normal[1] : 0
  const nz = normal ? m[2] * normal[0] + m[10] * normal[1] : 0
  let past = 0,
    met = 0
  for (const { frame, pose, lens, width, height, depth } of nearbyViews(part.source.views, a, b, c)) {
    const dx = a - pose[12],
      dy = b - pose[13],
      dz = c - pose[14]
    const k = -(dx * pose[8] + dy * pose[9] + dz * pose[10])
    if (k < settings.nearestView) continue
    const i = dx * pose[0] + dy * pose[1] + dz * pose[2]
    const u = Math.round(lens[2] + (lens[0] * i) / k)
    if (u < 0 || u >= width) continue
    const j = dx * pose[4] + dy * pose[5] + dz * pose[6]
    const v = Math.round(lens[3] - (lens[1] * j) / k)
    if (v < 0 || v >= height) continue
    const seen = depth[v * width + u]
    if (!seen) continue
    let across = 0
    if (normal || axis === 'surface') {
      across = normal ? Math.abs(dx * nx + dz * nz) : Math.hypot(dx, dz)
      if (across < settings.graze * Math.hypot(dx, dy, dz)) continue
    }
    if (axis === 'surface') {
      const beyond = (seen / k - 1) * across
      if (beyond > spare) {
        past++
        if (support?.past) support.past.set(frame, (support.past.get(frame) ?? 0) + 1)
      } else if (beyond > -spare) {
        met++
        if (support) {
          support.votes.set(frame, (support.votes.get(frame) ?? 0) + 1)
          support.offsets.push(support.step ? beyond + Math.sign(dx * nx + dz * nz) * support.step : beyond)
        }
      }
    } else if (seen > k - spare) {
      if (support?.pixels) {
        const pixels = support.pixels.get(frame) ?? []
        pixels.push([u, v])
        support.pixels.set(frame, pixels)
      }
      if (seen > k + spare) {
        past++
        if (support?.past) support.past.set(frame, (support.past.get(frame) ?? 0) + 1)
      } else {
        met++
        if (support) support.votes.set(frame, (support.votes.get(frame) ?? 0) + 1)
      }
    }
  }
  return { past, met }
}

export function wallEvidenceAt(face: HomeWall, spot: Flat) {
  return face.readings.flatMap((reading) => {
    const { part, normal, id, along, low, high } = reading
    const centre = dot(spot, along)
    if (centre < low.at - 0.15 || centre > high.at + 0.15) return []
    const piece = reading.pieces.find(({ from, to }) => centre >= from && centre <= to)
    const past = new Map<number, number>()
    const hits: FrameHits = { votes: new Map(), offsets: [], past }
    for (const offset of [-0.1, 0, 0.1]) {
      const [x, z] = point(reading, centre + offset)
      for (const height of [0.6, 1, 1.4, 1.8])
        depthVotes(part, [x, floorOf(part) + height, z], 0.11, 'surface', normal, hits)
    }
    const at = (frame: number) => hits.votes.get(frame) ?? 0
    const beyond = (frame: number) => past.get(frame) ?? 0
    const votes = (frame: number) => at(frame) + beyond(frame)
    const best = part.source.views
      .filter((view) => view.photo && votes(view.frame) >= 3)
      .sort((a, b) => votes(b.frame) - votes(a.frame) || at(b.frame) - at(a.frame))[0]
    return [
      {
        recordingId: part.recordingId,
        wall: id,
        plan: piece?.status ?? 'outside',
        ...(best
          ? {
              lookCloser: { room: part.recordingId, frame: best.frame },
              depth: { near: at(best.frame), beyond: beyond(best.frame), sampled: 12 },
            }
          : {}),
      },
    ]
  })
}

function lookAcross(part: Part, [x, z]: Flat, spare: number, heights: number[], normal?: Flat) {
  const ground = floorOf(part)
  return heights.map((y) => depthVotes(part, [x, ground + y, z], spare, 'surface', normal))
}

function isGlassy({ part, normal }: Pick<WallReading, 'part' | 'normal'>, spot: Flat) {
  const looks = lookAcross(part, spot, settings.seenPast, [0.2, 0.35, 0.5, 0.65, 0.8, 1.1, 1.4, 1.7], normal)
  while (looks.length && !looks[looks.length - 1].met) looks.pop()
  looks.pop()
  const [past, met] = (['past', 'met'] as const).map((what) => looks.reduce((sum, look) => sum + look[what], 0))
  return past > 1 && past > 0.25 * met
}

function sawPast(part: Part, spot: Flat, spare: number, normal?: Flat) {
  const looks = lookAcross(part, spot, spare, [0.2, 0.35, 0.5, 0.65, 0.8], normal)
  if (looks.filter(({ past, met }) => met >= past && met).length > 1) return 'met'
  return looks.filter(({ past, met }) => past > met).length > 1 ? 'past' : 'unknown'
}

const share = (spots: Flat[], test: (spot: Flat) => boolean) => spots.filter(test).length / spots.length

function findLeaves(parts: Part[]): Leaf[] {
  const [least, most] = settings.leaf
  const read = parts.map((part) => ({ part, walls: readWalls(part), things: readThings(part) }))
  const jambs = read.flatMap(({ walls }) =>
    walls.flatMap((wall) =>
      wall.openings
        .filter((o) => o.kind !== 'window')
        .map((o) => ({ wall, ends: [point(wall, o.from), point(wall, o.to)], wide: o.to - o.from })),
    ),
  )
  const hinged = (ends: Flat[], own?: WallReading) =>
    jambs.some(
      ({ wall, ends: sides, wide }) =>
        wall !== own &&
        gap(ends[0], ends[1]) < wide + 0.3 &&
        sides.some((side) => ends.some((end) => gap(end, side) < settings.hinge)),
    )
  const lineOn = ([a, b]: [Flat, Flat]): Line => {
    const long = gap(a, b) || 1
    const along: Flat = [(b[0] - a[0]) / long, (b[1] - a[1]) / long]
    return { along, normal: [-along[1], along[0]], offset: a[1] * along[0] - a[0] * along[1] }
  }
  const looksOf = (other: Part, part: Part, spots: Flat[], normal?: Flat) =>
    spots.map((spot) => sawPast(other, spot, spareAt(part, other, [spot[0], 0, spot[1]]), normal))
  const wentThrough = (other: Part, ends: [Flat, Flat]) => {
    const path = pathOf(other)
    return path.some(
      (at, n) =>
        n &&
        gap(at, path[n - 1]) < settings.stride &&
        crosses(at, path[n - 1], ...ends) &&
        bodyThrough(lineOn(ends), path, n, other, [other]),
    )
  }
  const isDoorway = (wall: WallReading, { from, to }: Span, least: number) =>
    jambs.some(
      (jamb) =>
        jamb.wall !== wall &&
        Math.abs(dot(jamb.wall.normal, wall.normal)) > least &&
        Math.abs(dot(point(wall, (from + to) / 2), jamb.wall.normal) - jamb.wall.offset) < 0.3,
    )
  const goneFrom = (part: Part, wall: WallReading, whole: Span): { span: Span; by: Part }[] =>
    parts.flatMap((other) => {
      if (other === part || whole.to - whole.from < least) return []
      const step = (whole.to - whole.from) / Math.max(3, Math.round((whole.to - whole.from) / 0.1))
      const looks = looksOf(other, part, sightAlong(point(wall, whole.from), point(wall, whole.to)), wall.normal)
      const runs: number[][] = [[]]
      for (const [n, look] of looks.entries()) look === 'met' ? runs.push([]) : runs[runs.length - 1].push(n)
      return runs.flatMap((run) => {
        const past = run.filter((n) => looks[n] === 'past')
        const own = run.length * step <= most + 0.1 ? run : run.filter((n) => n >= past[0] && n <= past[past.length - 1])
        const span = { from: whole.from + own[0] * step, to: whole.from + (own[own.length - 1] + 1) * step }
        if (!past.length || span.to - span.from > most + 0.1) return []
        const ends: [Flat, Flat] = [point(wall, span.from), point(wall, span.to)]
        if (wentThrough(other, ends)) return [{ span, by: other }]
        const isPast = past.length >= Math.max(3, 0.55 * own.length)
        return isPast && share(sightAlong(...ends), (spot) => isGlassy(wall, spot)) < 0.3 ? [{ span, by: other }] : []
      })
    })
  const flat = read.flatMap(({ part, walls }) =>
    walls.flatMap((wall): Leaf[] => {
      const seen = wall.pieces.filter((p) => p.status === 'observed')
      const whole = { from: Math.min(...seen.map((p) => p.from)), to: Math.max(...seen.map((p) => p.to)) }
      const endsOf = ({ from, to }: Span): [Flat, Flat] => [point(wall, from), point(wall, to)]
      const isLeaf = (span: Span) => span.to - span.from >= least && hinged(endsOf(span), wall)
      const labelled = wall.openings.filter(
        (o) => part.source.doorFaces.includes(o.id) && !isDoorway(wall, o, 0.94) && isLeaf(o),
      )
      const past = united(seen).flatMap((span) => goneFrom(part, wall, span))
      const wide = united(past.map(({ span: { from, to } }) => ({ from: from - 0.15, to: to + 0.15 }))).filter(
        ({ from, to }) => to - from > most + 0.4,
      )
      const gone = [
        ...labelled.map(({ from, to }) => ({ span: { from, to }, by: 'label' as const })),
        ...past
          .filter(({ span }) => !wide.some((all) => shared(all, span) > 0))
          .filter(({ span }) => {
            const inWall = span.from > wall.low.at + 0.2 || span.to < wall.high.at - 0.2
            return isLeaf(span) || (inWall && span.to - span.from >= settings.passage[0])
          }),
      ]
      const leaf = { part, of: 'wall' as const, id: wall.id }
      if (!gone.length)
        return whole.to - whole.from <= most && isLeaf(whole) && !isDoorway(wall, whole, 0.985)
          ? [{ ...leaf, ends: endsOf(whole), by: null }]
          : []
      return gone.map(({ span: { from, to }, by }) => {
        const span = { from: from < whole.from + 0.2 ? whole.from : from, to: to > whole.to - 0.2 ? whole.to : to }
        const all = span.from === whole.from && span.to === whole.to
        const loose = by !== 'label' && !isLeaf({ from, to })
        return { ...leaf, ends: endsOf(span), by, loose, ...(all ? {} : { cut: span }) }
      })
    }),
  )
  const stood = read.flatMap(({ part, things }) =>
    things.flatMap((thing): Leaf[] => {
      const [a, b, c, d] = thing.corners
      const [wide, deep] = [gap(a, b), gap(b, c)]
      const ends: [Flat, Flat] = wide > deep ? [between(a, d), between(b, c)] : [between(a, b), between(d, c)]
      const leaf = { part, of: 'thing' as const, id: thing.id, ends }
      if (Math.max(wide, deep) > most + 0.1 || !thing.standing) return []
      if (part.source.doorFaces.includes(thing.id)) return [{ ...leaf, by: 'label' }]
      const thin = Math.min(wide, deep) < 0.12
      if (Math.max(wide, deep) < least || thing.top - floorOf(part) < (thin ? 0.9 : 1.7)) return []
      if (!hinged(ends) && !thing.corners.some((corner) => hinged([corner, corner]))) return []
      const by = parts.find((other) => {
        if (other === part) return false
        const looks = thin
          ? looksOf(other, part, sightAlong(...ends), lineOn(ends).normal)
          : looksOf(other, part, spreadOver(thing.corners, 6))
        const [past, met] = ['past', 'met'].map((what) => looks.filter((look) => look === what).length)
        return met <= 0.1 * (met + past) && (past >= Math.max(3, 0.55 * looks.length) || wentThrough(other, ends))
      })
      return [{ ...leaf, by: by ?? null }]
    }),
  )
  return [...flat, ...stood]
}

function nearWalls(walls: HomeWall[], { wall, ends }: Pick<HomeOpening, 'wall' | 'ends'>) {
  const middle = between(...ends)
  return walls.filter(
    (other) =>
      Math.abs(dot(other.normal, wall.normal)) > 0.95 &&
      Math.abs(dot(middle, other.normal) - other.offset) < settings.wallThickness,
  )
}

function barred(wall: Line, at: number, part: Part, parts: Part[]) {
  const low = [0.3, 0.45, 0.6, 0.75, 0.9]
  const spots = [at - 0.1, at, at + 0.1].map((t) => point(wall, t))
  const own = spots.map((spot) => sight(part, spot, low))
  if (own.filter(({ met, through }) => met > through && met > 1).length > 1) return true
  if (own.some(({ through }) => through > 1)) return false
  return parts.some(
    (other) =>
      other !== part &&
      spots.filter(
        (spot) => sight(other, spot, low).met > 1 && sight(other, spot, [1.4, 1.6, 1.8]).through > 1,
      ).length > 1,
  )
}

function floorBeside(parts: Part[], wall: Line, at: number, level = false) {
  const [x, z] = point(wall, at)
  return [1, -1].every((side) => {
    for (const d of [0.1, 0.2, 0.3, 0.45, 0.6, 0.75])
      for (const part of parts) {
        const { grid, floors } = part.source.plan
        const k = cellIn(part, grid, [x + wall.normal[0] * d * side, z + wall.normal[1] * d * side])
        if (k < 0 || grid.state[k] !== cellState.floor) continue
        return !level || !floors?.length || Math.abs(heightOf(part, k) - part.ground) <= settings.sameLevel
      }
    return false
  })
}

function bodyThrough(wall: Line, path: Flat[], n: number, part: Part, parts: Part[]) {
  const at = crossingOf(wall, path[n - 1], path[n])
  if (at === null || !wentThrough(wall, path, n, part.source.eyes)) return false
  return floorBeside(parts, wall, at) && !barred(wall, at, part, parts)
}

type Gate = { wall: Line; ends: [Flat, Flat] }

function sharedStep(a: Gate, b: Gate, part: Part, path: Flat[], parts: Part[]) {
  const { eyes } = part.source
  const along = a.wall.along
  const span = (o: Gate) => spanOf(dot(o.ends[0], along), dot(o.ends[1], along))
  const left = span(a)
  const right = span(b)
  const low = Math.max(left.from, right.from)
  const high = Math.min(left.to, right.to)
  const visits = ({ wall }: Gate) =>
    path.flatMap((p, i) => {
      if (!i) return []
      const t = crossingOf(wall, path[i - 1], p)
      if (t === null || !levelStep(eyes, i)) return []
      const at = point(wall, t)
      const u = dot(at, along)
      if (u <= low || u >= high || !floorBeside([part], wall, t, true)) return []
      if (!wentThrough(wall, path, i, eyes) || barred(wall, t, part, parts)) return []
      return [{ i, at, forward: dot(p, wall.normal) > wall.offset }]
    })
  const first = visits(a)
  if (!first.length) return
  for (const y of visits(b))
    for (const x of first) {
      if (x.forward !== y.forward) continue
      const [start, end] = x.i < y.i ? [x, y] : [y, x]
      let p = start.at,
        travel = 0
      for (let j = start.i; j <= end.i && travel <= settings.body; j++) {
        const q = j === end.i ? end.at : path[j]
        travel += levelStep(eyes, j) ? gap(p, q) : Infinity
        p = q
      }
      if (travel <= settings.body) return eyes[y.i].frame
    }
}

function openWalked(walls: HomeWall[], parts: Part[]) {
  for (const part of parts) {
    const path = pathOf(part)
    let count = 0
    for (let n = 1; n < path.length; n++) {
      if (!levelStep(part.source.eyes, n)) continue
      for (const wall of walls) {
        const at = crossingOf(wall, path[n - 1], path[n])
        if (at === null || !wallPieces(wall).some((p) => at > p.from && at < p.to)) continue
        if (!bodyThrough(wall, path, n, part, parts)) continue
        const known = walls
          .flatMap((w) => w.openings)
          .find(
            (o) =>
              isOpen(o) &&
              Math.abs(dot(o.wall.normal, wall.normal)) > 0.95 &&
              Math.abs(dot(between(...o.ends), wall.normal) - wall.offset) < settings.wallThickness &&
              Math.abs(dot(between(...o.ends), wall.along) - at) < (o.to - o.from) / 2 + 0.1,
          )
        const span = known
          ? spanOf(dot(known.ends[0], wall.along), dot(known.ends[1], wall.along))
          : walkedSpan(wall, walls, part, parts, at)
        const how = `The camera of ${part.name} went through here.`
        const id = `walked-${++count}`
        const opening = openingOf(wall, [{ part, id, kind: 'opening', fromWalk: true, ...span, how }])
        opening.crossings.set(part, part.source.eyes[n].frame)
        wall.openings.push(opening)
      }
    }
  }
}

function walkedSpan(wall: HomeWall, walls: HomeWall[], part: Part, parts: Part[], at: number): Span {
  const crossing = walls.flatMap((other) => {
    if (Math.abs(dot(other.normal, wall.normal)) > 0.3) return []
    const [a, b] = [point(other, other.low.at), point(other, other.high.at)]
    const [from, to] = [a, b].map((p) => dot(p, wall.normal) - wall.offset)
    if (Math.min(from, to) > 0.15 || Math.max(from, to) < -0.15) return []
    return [dot(between(a, b, from === to ? 0.5 : Math.min(1, Math.max(0, from / (from - to)))), wall.along)]
  })
  const reach = (sign: 1 | -1) => {
    let far = 0
    while (far < settings.doorHalf) {
      const next = at + sign * (far + 0.05)
      const spot = point(wall, next)
      if (crossing.some((t) => (t - at) * sign > 0 && (t - next) * sign < 0)) break
      const seen = sight(part, spot, [0.4, 0.8, 1.2, 1.6])
      if (seen.met > seen.through) break
      if (far >= 0.25 && !seen.through && parts.some((p) => stands(p, spot))) break
      const own = wall.readings.some(
        (r) =>
          r.part === part &&
          r.pieces.some((p) => {
            const { from, to } = onLine(wall, r, p)
            return p.status === 'observed' && next > from && next < to
          }),
      )
      if (own && far >= 0.25) break
      far += 0.05
    }
    return Math.max(far, 0.25)
  }
  return { from: at - reach(-1), to: at + reach(1) }
}

function clearOpenings(walls: HomeWall[], openings: HomeOpening[], parts: Part[]) {
  const across = (wall: HomeWall, span: Span) => sightAlong(point(wall, span.from), point(wall, span.to))
  for (const opening of openings) {
    if (opening.kind !== 'opening') continue
    const { wall, best } = opening
    const near = nearWalls(walls, opening).flatMap((w) => w.readings)
    const back = (at: number): Flat => {
      const [x, z] = point(wall, at)
      return [x - wall.normal[0] * 0.1, z - wall.normal[1] * 0.1]
    }
    const solid = (at: number) => {
      const spot = point(wall, at)
      const stood = near.some((reading) => {
        if (reading.part === best.part && Math.abs(dot(reading.normal, wall.normal)) > 0.999) return false
        const t = dot(spot, reading.along)
        return (
          Math.abs(dot(spot, reading.normal) - reading.offset) < settings.coveredWall &&
          reading.pieces.some((p) => p.status === 'observed' && t > p.from && t < p.to) &&
          stands(reading.part, point(reading, t))
        )
      })
      const loose = opening.to - opening.from > 1 || !best.width
      const met = stood || (loose && parts.some((part) => stands(part, spot) || stands(part, back(at))))
      return met && !parts.some((part) => isClear(part, spot, wall.normal))
    }
    let { from, to } = opening
    while (to - from > 0.55 && solid(from + 0.025)) from += 0.05
    while (to - from > 0.55 && solid(to - 0.025)) to -= 0.05
    if (from - opening.from < 0.12) from = opening.from
    if (opening.to - to < 0.12) to = opening.to
    if (to - from < 0.6 || (from === opening.from && to === opening.to)) continue
    const reading = { ...best, from, to, width: undefined }
    Object.assign(opening, { from, to, best: reading, readings: [reading], ends: [point(wall, from), point(wall, to)] })
  }
  for (const opening of openings) {
    if (opening.kind === 'window') continue
    const { wall, other } = opening
    const onThis = (o: HomeOpening) =>
      o.readings.map((r) => spanOf(dot(point(o.wall, r.from), wall.along), dot(point(o.wall, r.to), wall.along)))
    let { from, to } = opening
    for (const span of [...onThis(opening), ...(other ? onThis(other) : [])]) {
      const open = (extra: Span) =>
        extra.to - extra.from < 0.6 * Math.max(0.5, span.to - span.from) + 0.5 &&
        parts.some((part) => share(across(wall, extra), (spot) => isClear(part, spot, wall.normal)) >= 0.5)
      if (shared(span, { from, to }) <= 0) continue
      if (span.from < from - 0.04 && open({ from: span.from, to: from })) from = span.from
      if (span.to > to + 0.04 && open({ from: to, to: span.to })) to = span.to
    }
    Object.assign(opening, { from, to, ends: [point(wall, from), point(wall, to)] })
  }
  for (const opening of openings) {
    if (opening.kind === 'window' || !floorBeside(parts, opening.wall, (opening.from + opening.to) / 2)) continue
    const spots = across(opening.wall, opening)
    opening.clear = parts.filter((part) => share(spots, (spot) => isClear(part, spot, opening.wall.normal)) >= 0.5)
  }
  for (const wall of walls)
    for (const piece of wallPieces(wall)) {
      if (piece.status !== 'inferred' || piece.to - piece.from < 0.5) continue
      let run: Span | null = null
      const free: Span[] = []
      for (let at = piece.from + 0.025; at < piece.to; at += 0.05) {
        const spot = point(wall, at)
        const isFree = (part: Part) =>
          isClear(part, spot, wall.normal) || (sawPast(part, spot, settings.seenPast, wall.normal) === 'past' && !stands(part, spot))
        if (!parts.some(isFree)) run = null
        else if (run) run.to = at + 0.025
        else {
          run = { from: at - 0.025, to: at + 0.025 }
          free.push(run)
        }
      }
      for (const span of free.filter(({ from, to }) => to - from >= 0.5)) {
        const part = wall.readings[0].part
        const added = openingOf(wall, [{ part, id: `${wall.readings[0].id}-gap`, kind: 'opening', ...span, how: '' }])
        added.clear = parts.filter((p) =>
          share(across(wall, span), (spot) => isClear(p, spot, wall.normal)) >= 0.5,
        )
        added.cut = true
        wall.openings.push(added)
        openings.push(added)
      }
    }
  for (const opening of [...openings]) {
    const { clear, crossings, ends, best, other } = opening
    if (other) other.clear = clear.length ? [...new Set([...clear, ...other.clear])] : other.clear
    if (!clear.length && !crossings.size) continue
    for (const wall of nearWalls(walls, opening)) {
      if (wall === opening.wall) continue
      const span = spanOf(dot(ends[0], wall.along), dot(ends[1], wall.along))
      const solid = wallPieces(wall).filter((piece) => shared(piece, span) > 0.05)
      if (!solid.length) continue
      const seen = [...clear, ...crossings.keys()]
      const how = dot(wall.normal, opening.wall.normal) < -0.95 ? 'back' : 'square'
      const clearIn = (part: Span) =>
        seen.some((p) => share(across(wall, part), (spot) => isClear(p, spot, wall.normal, how)) >= 0.5)
      const own = wall.openings.find((o) => o.kind !== 'window' && shared(o, span) > 0.5 * (o.to - o.from))
      if (own) {
        const from = span.from < own.from - 0.04 && clearIn({ from: span.from, to: own.from }) ? span.from : own.from
        const to = span.to > own.to + 0.04 && clearIn({ from: own.to, to: span.to }) ? span.to : own.to
        Object.assign(own, { from, to, ends: [point(wall, from), point(wall, to)] })
        if (own.kind === 'door' && own !== opening.other) own.cut = true
        own.clear = [...new Set([...own.clear, ...clear])]
        continue
      }
      if (!clearIn(span)) continue
      const shutAt = (at: number) => {
        const spot = point(wall, at)
        return !seen.some((p) => isClear(p, spot, wall.normal, how)) && parts.some((p) => stands(p, spot))
      }
      while (span.to - span.from > 0.55 && shutAt(span.from + 0.025)) span.from += 0.05
      while (span.to - span.from > 0.55 && shutAt(span.to - 0.025)) span.to -= 0.05
      const added = openingOf(wall, [{ ...best, id: `${best.id}-back`, kind: 'opening', ...span }])
      Object.assign(added, { clear: [...clear], cut: true })
      if (!opening.other && dot(wall.normal, opening.wall.normal) < -0.95) {
        opening.other = added
        added.other = opening
      }
      wall.openings.push(added)
      openings.push(added)
    }
  }
  for (const opening of openings) {
    if (opening.kind !== 'opening') continue
    const { from, to, best, other } = opening
    const apart = (r: OpeningReading) => Math.abs(r.to - r.from - (to - from))
    if (apart(best) < 0.06) continue
    const [near] = [...opening.readings, ...(other?.readings ?? [])]
      .filter((r) => r.kind === 'opening' && r.width && !r.width.atMost && !r.width.atLeast)
      .sort((a, b) => apart(a) - apart(b))
    opening.best = near && apart(near) < 0.06 ? { ...near, from, to } : { ...best, from, to, width: undefined }
  }
  findWalked(openings, parts)
  for (const opening of openings.filter(isOpen)) {
    if (opening.kind !== 'opening') continue
    if (!opening.clear.length && !opening.crossings.size) continue
    const { wall } = opening
    for (const inner of wall.openings.filter((o) => o !== opening && o.kind === 'door')) {
      if (inner.crossings.size || shared(inner, opening) < 0.7 * (inner.to - inner.from)) continue
      wall.openings.splice(wall.openings.indexOf(inner), 1)
      openings.splice(openings.indexOf(inner), 1)
      opening.readings.push(...inner.readings)
      if (inner.other) inner.other.other = null
    }
  }
}

function shutOpenings(openings: HomeOpening[], parts: Part[]) {
  for (const opening of openings) {
    if (opening.kind === 'window') continue
    const { ends, other, wall } = opening
    const deep = other ? Math.max(0, depthTo(wall, other)) : 0.05
    const spots = sightAlong(...ends)
    opening.shut = parts.flatMap((part) => {
      const part0 = share(spots, ([x, z]) =>
        [0, 0.5, 1].some((t) => {
          const spot: Flat = [x - wall.normal[0] * deep * t, z - wall.normal[1] * deep * t]
          const { met, through } = sight(part, spot, [0.5, 0.8, 1.1, 1.4, 1.7])
          return met > 1 && met > through
        }),
      )
      const metres = part0 * gap(...ends)
      return metres >= settings.shut ? [{ part, metres, whole: part0 > 0.75 }] : []
    })
  }
  for (const opening of openings) {
    const both = opening.other ? [opening, opening.other] : [opening]
    if (opening.kind === 'window' || both.some((o) => o.crossings.size + o.clear.length > 0)) continue
    const { from, to, wall } = opening
    const step = (to - from) / Math.max(3, Math.round((to - from) / 0.05))
    const met = Array.from({ length: Math.round((to - from) / step) }, (_, n) => from + (n + 0.5) * step).filter((at) => {
      const spot = point(wall, at)
      return parts.some((part) => stands(part, spot)) && !parts.some((part) => isClear(part, spot, wall.normal))
    })
    opening.solid = united(met.map((at) => ({ from: at - step / 2, to: at + step / 2 })))
    opening.closed = both.some((o) => o.shut.some((s) => s.whole))
  }
}

const looseness = ({ width, kind }: OpeningReading) =>
  (kind === 'door' ? 100 : 0) +
  (width?.atLeast ? 10 : 0) +
  (width?.atMost ? 5 - width.low : (width?.high ?? 9) - (width?.low ?? 0))

export function bestReading({ openings, sameCrossing }: Doorway) {
  if (sameCrossing) return sameCrossing.main
  const rough = ({ best }: HomeOpening) => Number(!!best.width?.atMost || !!best.width?.atLeast || !best.width)
  return openings.reduce((a, b) => (rough(b) < rough(a) ? b : a))
}

export const openingMetres = ({ width, from, to }: OpeningReading) => width?.metres ?? to - from

function openingOf(wall: HomeWall, readings: OpeningReading[]): HomeOpening {
  const [best] = [...readings].sort((a, b) => looseness(a) - looseness(b))
  return {
    id: nameOf(readings[0].part, readings[0].id),
    kind: best.kind,
    wall,
    from: best.from,
    to: best.to,
    ends: [point(wall, best.from), point(wall, best.to)],
    best,
    readings,
    crossings: new Map(),
    other: null,
    clear: [],
    shut: [],
    solid: [],
    closed: false,
  }
}

function pairOpenings(openings: HomeOpening[]) {
  const gapsFirst = [...openings].sort((a, b) => Number(b.kind === 'opening') - Number(a.kind === 'opening'))
  for (const opening of gapsFirst) {
    if (opening.kind === 'window' || opening.other) continue
    const { wall } = opening
    const fits = openings.flatMap((o) => {
      if (o.kind === 'window' || o.other || dot(o.wall.normal, wall.normal) > -0.95) return []
      const behind = wall.offset - dot(o.ends[0], wall.normal)
      const over = spanOf(dot(o.ends[0], wall.along), dot(o.ends[1], wall.along))
      const least = Math.min(opening.to - opening.from, over.to - over.from)
      const both = shared(opening, over)
      if (behind < -0.03 || behind > settings.wallThickness || both < 0.5 * least) return []
      return [{ o, worth: both + Number(o.kind === 'opening') }]
    })
    const other = fits.sort((a, b) => b.worth - a.worth)[0]?.o
    if (other) {
      opening.other = other
      other.other = opening
    }
  }
}

function settleOpenings(openings: HomeOpening[], parts: Part[]) {
  for (const opening of openings) {
    if (opening.kind === 'window') continue
    const { wall, readings } = opening
    const worth = (reading: OpeningReading) => {
      let clear = 0
      for (let at = reading.from + 0.1; at < reading.to - 0.05; at += 0.05)
{
        const spot = point(wall, at)
        clear += parts.some((part) => stands(part, spot)) && !parts.some((part) => isClear(part, spot, wall.normal)) ? -2 : 1
      }
      return Math.round(clear / 2)
    }
    const votes = ({ from, to }: OpeningReading) =>
      readings.filter((o) => Math.abs(o.from - from) < 0.06 && Math.abs(o.to - to) < 0.06).length
    const values = new Map(readings.map((reading) => [reading, worth(reading) + 2 * votes(reading)]))
    const value = (reading: OpeningReading) => values.get(reading) ?? 0
    const rank = (reading: OpeningReading) => (reading.kind === 'door' ? 1 : 0)
    const [best] = [...readings].sort(
      (a, b) => rank(a) - rank(b) || value(b) - value(a) || looseness(a) - looseness(b),
    )
    const { from, to } = best
    Object.assign(opening, { best, from, to, ends: [point(wall, from), point(wall, to)] })
  }
}

const turn = (a: Flat, b: Flat, c: Flat) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
const crosses = (a: Flat, b: Flat, c: Flat, d: Flat) =>
  turn(a, b, c) * turn(a, b, d) <= 0 &&
  turn(c, d, a) * turn(c, d, b) <= 0 &&
  Math.min(a[0], b[0]) <= Math.max(c[0], d[0]) &&
  Math.max(a[0], b[0]) >= Math.min(c[0], d[0]) &&
  Math.min(a[1], b[1]) <= Math.max(c[1], d[1]) &&
  Math.max(a[1], b[1]) >= Math.min(c[1], d[1])

function pathOf(part: Part) {
  return part.source.eyes.map(({ at: [x, y, z] }) => onto(part, [x, z], y))
}

function findWalked(openings: HomeOpening[], parts: Part[]) {
  for (const opening of openings) opening.crossings.clear()
  for (const part of parts) {
    const path = pathOf(part)
    for (const { from, to, kind, wall, crossings } of openings) {
      if (kind === 'window') continue
      const frame = firstCrossing(
        wall,
        from,
        to,
        path,
        part.source.eyes,
        (at) => floorBeside(parts, wall, at) && !barred(wall, at, part, parts),
      )
      if (frame !== undefined) crossings.set(part, frame)
    }
  }
}

function covering(wall: HomeWall, spot: Flat) {
  const at = dot(spot, wall.along)
  if (Math.abs(dot(spot, wall.normal) - wall.offset) > settings.wallThickness) return false
  return wall.seen.some(({ from, to }) => at > from && at < to)
}

function endPassages(walls: HomeWall[], parts: Part[], walkedOnly = false) {
  const [least, most] = settings.passage
  const paths = parts.map((part) => ({ part, path: pathOf(part) }))
  for (const wall of walls)
    for (const [end, sign] of [
      [wall.low, -1],
      [wall.high, 1],
    ] as const) {
      if (end.is === 'corner' || wall.maybeDoor) continue
      const from = point(wall, end.at)
      let nearest: { at: number; other: HomeWall } | null = null
      for (const other of walls) {
        if (other === wall) continue
        const facing = turn([0, 0], wall.along, other.along)
        const ends: [Flat, Flat] = [point(other, other.low.at), point(other, other.high.at)]
        let at: number | null = null
        if (Math.abs(facing) > 0.3) {
          const reachable = point(wall, end.at + sign * most)
          if (crosses(from, reachable, ...ends)) {
            const step = [wall.along[0] * sign, wall.along[1] * sign]
            at = (other.offset - dot(from, other.normal)) / (step[0] * other.normal[0] + step[1] * other.normal[1])
          }
        } else
          for (const p of ends) {
            const away = less(p, from)
            const ahead = dot(away, wall.along) * sign
            if (ahead > 0 && Math.abs(dot(away, wall.normal)) < 0.25) at = Math.min(at ?? Infinity, ahead)
          }
        if (at !== null && at < (nearest?.at ?? Infinity)) nearest = { at, other }
      }
      if (!nearest || nearest.at < least || nearest.at > most) continue
      const far = end.at + sign * nearest.at
      const ends: [Flat, Flat] = [from, point(wall, far)]
      const walked = paths.filter(({ part, path }) =>
        path.some(
          (at, n) =>
            n &&
            gap(at, path[n - 1]) < 4 &&
            crosses(at, path[n - 1], ...ends) &&
            bodyThrough(wall, path, n, part, parts),
        ),
      )
      const { part } = end
      const framed = () =>
        !walkedOnly &&
        end.is === 'edge' &&
        !walls.some((w) => covering(w, between(...ends))) &&
        gap(...ends) <= settings.widestDoor &&
        hasLintel(parts, between(...ends)) &&
        ![0.25, 0.5, 0.75].some((t) => parts.some((p) => stands(p, between(...ends, t))))
      if (!walked.length && !framed()) continue
      const known = walls.some(
        (w) =>
          Math.abs(dot(w.normal, wall.normal)) > 0.95 &&
          w.openings.some((o) => gap(between(...o.ends), between(...ends)) < 0.4),
      )
      if (known) continue
      const id = `gap-${wall.readings.find((r) => r.part === part)?.id ?? 'wall'}${sign < 0 ? 'a' : 'b'}`
      const how = `Gap between the end of ${wall.id} and ${nearest.other.id}.${end.is === 'edge' ? '' : ' The end of the wall was not seen, so it may be narrower.'}`
      const reading = { part, id, kind: 'opening' as const, ...spanOf(end.at, far), how }
      wall.openings.push(openingOf(wall, [reading]))
    }
}

const hasLintel = (parts: Part[], [x, z]: Flat) =>
  parts.some((part) =>
    [2.1, 2.2, 2.3, 2.4].some((y) => throughAt(part, [x, floorOf(part) + y, z], 0.1) === 'met'),
  )

type FrameSupport = {
  corner: Flat
  sides: string[]
  observations: { room: string; frame: number; crossedAtFrame?: number; alongHallMetres?: number }[]
}

function frameAt(part: Part, ends: [Flat, Flat], normal: Flat, walls: [HomeWall, HomeWall], step = 0) {
  const across = gap(...ends)
  const hits: FrameHits = { votes: new Map(), offsets: [], step }
  const sample = (t: number, heights: number[], support?: FrameHits) => {
    const [x, z] = between(...ends, t)
    return heights.map((y) => depthVotes(part, [x, floorOf(part) + y, z], 0.11, 'surface', normal, support))
  }
  const solid = ({ met, past }: { met: number; past: number }) => met > 0 && met >= past
  const clear = ({ met, past }: { met: number; past: number }) => past > met
  const middle = [0.35, 0.5, 0.65]
  const lower = [0.5, 0.85, 1.2, 1.55, 1.82]
  const top = [0.23, 0.365, 0.5, 0.635, 0.77].map((t) => sample(t, [2.1, 2.2, 2.3], hits))
  if (top.filter((col) => col.filter(solid).length >= 2).length < 4) return null
  if (![0.31, 0.69].every((t) => sample(t, [2.1, 2.2, 2.3]).some(solid))) return null
  const below = middle.map((t) => sample(t, lower))
  if (below.some((col) => col.filter(clear).length < 3 || col.filter(solid).length > 1)) return null
  if (below.filter((col) => clear(col[4])).length < 2) return null
  const edge = (back: boolean) => {
    const own = walls[back ? 1 : 0].readings.find((r) => r.part === part)
    let wall = false
    for (const d of [0.13, 0.16, 0.2, 0.24]) {
      const t = back ? 1 - d / across : d / across
      if (sample(t, lower).filter(solid).length < 3) continue
      if (own) {
        const p = between(...ends, t)
        const at = dot(p, own.along)
        if (at >= own.low.at && at <= own.high.at && dot(p, own.normal) - own.offset < 0.08) {
          wall = true
          continue
        }
      }
      return 'jamb'
    }
    return wall ? 'wall' : null
  }
  const sides = [edge(false), edge(true)]
  const { votes, offsets } = hits
  const best = [...votes].sort((a, b) => b[1] - a[1])[0]
  if (!sides.some(Boolean) || !best || best[1] < 4) return null
  const behind = offsets.sort((a, b) => a - b)[offsets.length >> 1]
  return {
    frame: best[0],
    behind,
    both: sides.every((s) => s === 'jamb'),
    score: top.flat().filter(solid).length,
  }
}

function frameInPass(
  part: Part,
  ends: [Flat, Flat],
  walls: [HomeWall, HomeWall],
  along: Flat,
): [Flat, Flat] | null {
  const adjusted: Flat[] = []
  for (const [i, wall] of walls.entries()) {
    const edge = ends[i]
    const reading = wall.readings.find((r) => r.part === part)
    if (!reading) return null
    const scale = dot(along, reading.normal)
    if (Math.abs(scale) < 0.97) return null
    const shift = (reading.offset - dot(edge, reading.normal)) / scale
    if (Math.abs(shift) > 0.15) return null
    const p: Flat = [edge[0] + shift * along[0], edge[1] + shift * along[1]]
    const at = dot(p, reading.along)
    if (
      at < reading.low.at ||
      at > reading.high.at ||
      reading.openings.some((o) => o.from - 0.1 <= at && o.to + 0.1 >= at)
    )
      return null
    adjusted.push(p)
  }
  if (Math.abs(gap(adjusted[0], adjusted[1]) - gap(...ends)) > 0.08) return null
  return [adjusted[0], adjusted[1]]
}

function frameBeside(part: Part, ends: [Flat, Flat], line: Line, sides: [HomeWall, HomeWall]) {
  const { normal } = line
  for (let n = 1; n <= 4; n++)
    for (const step of [(n * planCell) / 2, (-n * planCell) / 2]) {
      const shift = ([x, z]: Flat): Flat => [x + step * normal[0], z + step * normal[1]]
      const points: [Flat, Flat] = [shift(ends[0]), shift(ends[1])]
      if (
        points.some((p, i) => {
          const wall = sides[i]
          const at = dot(p, wall.along)
          return (
            at < wall.low.at ||
            at > wall.high.at ||
            wall.openings.some((o) => o.from - 0.1 <= at && o.to + 0.1 >= at)
          )
        })
      )
        continue
      const overhead = frameAt(part, points, normal, sides, step)
      if (overhead) return { points, overhead, step }
    }
}

function seenFromBothSides(part: Part, wall: Line, middle: Flat) {
  const at = dot(middle, wall.along)
  if (!floorBeside([part], wall, at, true) || barred(wall, at, part, [part])) return false
  let left = false
  let right = false
  let near = false
  for (const { pose } of part.source.views) {
    const p = onto(part, [pose[12], pose[14]], pose[13])
    const distance = gap(p, middle)
    if (distance > 1.7 || Math.abs(dot(p, wall.along) - at) > 0.6) continue
    const d = dot(p, wall.normal) - wall.offset
    if (d < -settings.body) left = true
    if (d > settings.body) right = true
    if (distance < 0.55) near = true
    if (left && right && near) return true
  }
  return false
}

function observedFrame(
  line: Line,
  ends: [Flat, Flat],
  parts: Part[],
  paths: Flat[][],
  sides: [HomeWall, HomeWall],
) {
  const { normal } = line
  const direct = parts.map((part) => frameAt(part, ends, normal, sides))
  if (!direct.some((hit) => hit?.both)) return null
  const evidence = parts.flatMap((part, n) => {
    const points = direct[n] ? ends : frameInPass(part, ends, sides, line.along)
    const overhead = direct[n] ?? (points && frameAt(part, points, normal, sides))
    const path = paths[n]
    if (!points || !overhead) {
      const close = frameBeside(part, ends, line, sides)
      if (!close) return []
      const wall = { ...line, offset: line.offset + close.step }
      const crossedAtFrame = sharedStep({ wall: line, ends }, { wall, ends: close.points }, part, path, parts)
      if (crossedAtFrame === undefined) return []
      return [
        {
          part,
          points: close.points,
          adjusted: true,
          offset: Math.abs(close.step),
          crossedAtFrame,
          ...close.overhead,
        },
      ]
    }
    const { from, to } = spanOf(dot(ends[0], line.along), dot(ends[1], line.along))
    const crossedAtFrame = firstCrossing(
      line,
      from,
      to,
      path,
      part.source.eyes,
      (at, i) =>
        (points === ends || crosses(path[i], path[i - 1], ...points)) &&
        floorBeside(parts, line, at) &&
        !barred(line, at, part, parts),
    )
    if (crossedAtFrame === undefined && (points !== ends || !seenFromBothSides(part, line, between(...ends))))
      return []
    return [{ part, points, adjusted: points !== ends, offset: 0, crossedAtFrame, ...overhead }]
  })
  if (
    !evidence.some((e) => !e.adjusted && e.both) ||
    new Set(evidence.map((e) => e.part.recordingId)).size < 2
  )
    return null
  if (evidence.reduce((sum, e) => sum + e.behind, 0) > 0.06 * evidence.length) return null
  for (const part of parts) {
    const match = evidence.find((e) => e.part === part)
    const spare = match ? 0.135 : 0.3
    const points = match?.points ?? ends
    const samples = [0.35, 0.5, 0.65].map((t) => between(...points, t))
    if (points !== ends) samples.push(between(...ends))
    if (!match) for (const e of evidence) if (e.offset) samples.push(between(...e.points))
    for (const sample of samples) {
      const seen = lookAcross(part, sample, spare, [0.5, 1, 1.5, 1.7, 1.82], normal)
      if (seen.filter(({ met, past }) => met && met >= past).length >= 2) return null
    }
  }
  return evidence
}

function frameOpening(
  side: HomeWall,
  other: HomeWall,
  end: End,
  line: Line,
  span: Span,
  evidence: NonNullable<ReturnType<typeof observedFrame>>,
) {
  const { part } = end
  const { from, to } = span
  const source = side.readings.find((r) => r.part === part) ?? side.readings[0]
  const id = `threshold-${source.id}${end === side.low ? 'a' : 'b'}`
  const wall = settleWall([
    {
      part,
      id,
      ...line,
      low: { part, is: 'corner', at: from },
      high: { part, is: 'corner', at: to },
      pieces: [],
      openings: [],
      labelled: false,
      top: null,
    },
  ])
  const how = evidence.every((e) => e.crossedAtFrame !== undefined)
    ? 'The walks went under a frame between the side walls. The clear width is unknown.'
    : 'Depth readings show a frame between the side walls. The clear width is unknown.'
  const opening = openingOf(
    wall,
    evidence.map((e) => ({ part: e.part, id, kind: 'opening', from, to, how })),
  )
  opening.id = nameOf(part, id)
  for (const e of evidence) if (e.crossedAtFrame !== undefined) opening.crossings.set(e.part, e.crossedAtFrame)
  opening.frame = {
    corner: point(side, end.at),
    sides: [side.id, other.id],
    observations: evidence.map(({ part, frame, crossedAtFrame, offset }) => ({
      ...(offset ? { alongHallMetres: round(offset) } : {}),
      room: part.recordingId,
      frame,
      crossedAtFrame,
    })),
  }
  return {
    opening,
    adjusted: evidence.some((e) => e.adjusted),
    distance: Math.max(...evidence.map((e) => e.offset)),
    score: evidence.reduce((total, e) => total + e.score, 0),
  }
}

function hallFrames(walls: HomeWall[], parts: Part[]) {
  const found: HomeOpening[] = []
  if (new Set(parts.map((part) => part.recordingId)).size < 2) return found
  const paths = parts.map(pathOf)
  const nearOpening = (wall: HomeWall, at: number) =>
    wall.openings.some((o) => o.from - 0.1 <= at && o.to + 0.1 >= at)
  for (const side of walls)
    for (const [end, sign] of [
      [side.low, 1],
      [side.high, -1],
    ] as const) {
      if (end.is !== 'corner' || side.maybeDoor || side.high.at - side.low.at < 1.1) continue
      const corner = point(side, end.at)
      const normal: Flat = [side.along[0] * sign, side.along[1] * sign]
      const candidates: ReturnType<typeof frameOpening>[] = []
      for (const other of walls) {
        const facing = -dot(side.normal, other.normal)
        if (facing < 0.98 || other.maybeDoor) continue
        const width = (dot(corner, other.normal) - other.offset) / facing
        const edge = dot(corner, other.along)
        if (width < 0.7 || width > 1.55 || edge < other.low.at + 0.24 || edge > other.high.at - 0.24) continue
        const reach = Math.min(1.5, side.high.at - side.low.at - 0.2)
        for (let n = 0; (n * planCell) / 2 <= reach; n++) {
          const at = end.at + (sign * n * planCell) / 2
          const a = point(side, at)
          const across = (dot(a, other.normal) - other.offset) / facing
          if (across < 0.7 || across > 1.55) continue
          const line = { normal, offset: dot(normal, a), along: side.normal }
          const from = dot(a, line.along)
          const to = from + across
          const ends: [Flat, Flat] = [a, point(line, to)]
          const far = dot(ends[1], other.along)
          if (far < other.low.at || far > other.high.at || nearOpening(side, at) || nearOpening(other, far))
            continue
          const middle = between(...ends)
          if (
            walls.some(
              (w) =>
                Math.abs(dot(normal, w.normal)) > 0.9 &&
                Math.abs(dot(middle, w.normal) - w.offset) < 0.35 &&
                dot(middle, w.along) > w.low.at - 0.13 &&
                dot(middle, w.along) < w.high.at + 0.13,
            )
          )
            continue
          const evidence = observedFrame(line, ends, parts, paths, [side, other])
          if (evidence) candidates.push(frameOpening(side, other, end, line, { from, to }, evidence))
        }
      }
      const best = candidates.sort(
        (a, b) =>
          b.opening.crossings.size - a.opening.crossings.size ||
          a.distance - b.distance ||
          Number(a.adjusted) - Number(b.adjusted) ||
          b.score - a.score,
      )[0]?.opening
      if (!best) continue
      const centre = between(...best.ends)
      if (candidates.some((c) => gap(centre, between(...c.opening.ends)) > 0.4)) continue
      if (!found.some((o) => gap(centre, between(...o.ends)) < 0.4)) found.push(best)
    }
  return found
}

function insideTurn(walls: HomeWall[], opening: HomeOpening, frames: HomeOpening[]) {
  const { wall, ends, other } = opening
  const walked = [...opening.crossings.keys()]
  if (!frames.length || walked.length < 2) return false
  const guarded = (o: HomeOpening) =>
    o.closed ||
    o.kind !== 'opening' ||
    o.shut.some((r) => r.metres > 0.4 * (o.to - o.from)) ||
    o.readings.some((r) => r.kind === 'door')
  if (guarded(opening) || (other && guarded(other))) return false
  const turns = frames.some(({ wall: across, frame, ends: gate, crossings: through }) => {
    if (!frame || walked.filter((part) => through.has(part)).length < 2) return false
    const near = ends.map((p) => gap(p, frame.corner))
    if (Math.min(...near) > 0.27) return false
    if (
      Math.abs(dot(across.normal, wall.normal)) > 0.98 &&
      !wall.maybeDoor &&
      !other &&
      !opening.shut.length &&
      wall.high.is === 'open' &&
      wall.low.is === 'open' &&
      wall.high.at - wall.low.at < 0.3 &&
      (Math.abs(opening.from - wall.high.at) < 0.01 || Math.abs(opening.to - wall.low.at) < 0.01)
    ) {
      const far = ends[near[0] < near[1] ? 1 : 0]
      return gap(less(far, frame.corner), less(gate[1], gate[0])) < 0.27
    }
    if (Math.abs(dot(across.normal, wall.along)) < 0.95) return false
    const side = dot(between(...gate), wall.normal) - wall.offset
    return ends.every((end, i) => {
      const fits = (w: Pick<HomeWall, 'normal' | 'along' | 'offset' | 'high' | 'low'>) => {
        if (
          dot(w.normal, wall.along) * (i ? -1 : 1) < 0.95 ||
          Math.abs(dot(end, w.normal) - w.offset) > 0.25 ||
          w.high.at - w.low.at < 0.6
        )
          return false
        const direction = dot(wall.normal, w.along) * (near[i] < near[1 - i] ? -side : side)
        const corner = direction > 0 ? w.low : w.high
        return corner.is === 'corner' && Math.abs(dot(end, w.along) - corner.at) < 0.3
      }
      return walls.some(
        (w) => !w.maybeDoor && (fits(w) || w.readings?.some((r) => r.part === opening.best?.part && fits(r))),
      )
    })
  })
  if (!turns) return false
  const through = (p: Part, ends: [Flat, Flat], normal: Flat) =>
    [0.35, 0.5, 0.65].every((t) => {
      const spot = between(...ends, t)
      const head = sight(p, spot, [2.05, 2.15, 2.25, 2.35], normal)
      const below = sight(p, spot, [0.5, 0.8, 1.1, 1.4, 1.7], normal)
      return head.through >= 3 && !below.met && below.through >= 3
    })
  if (walked.every((p) => through(p, ends, wall.normal))) return true
  return [opening, other].some(
    (face) =>
      face &&
      walked.every((p) => {
        const own = face.wall.readings?.find((r) => r.part === p)
        if (!own) return false
        const g = own.openings.find(
          (r) => r.kind === 'opening' && face.readings.some((x) => x.part === p && x.id === r.id),
        )
        if (!g) return false
        const gate: [Flat, Flat] = [point(own, g.from), point(own, g.to)]
        if (gate.some((s) => gap(s, nearestOn(ends, s)) > 0.3)) return false
        const path = pathOf(p)
        return (
          path.some(
            (q, i) =>
              i > 0 &&
              continuous(p.source.eyes, i) &&
              crosses(q, path[i - 1], ...gate) &&
              bodyThrough(own, path, i, p, [p]),
          ) && through(p, gate, own.normal)
        )
      }),
  )
}

function framedBehind({ other, crossings }: HomeOpening) {
  if (!other?.cut || other.closed || other.shut.length) return false
  const both = [...crossings.keys()].filter((part) => other.crossings.has(part))
  if (new Set(both.map((part) => part.recordingId)).size < 2) return false
  const columns = [0.35, 0.425, 0.5, 0.575, 0.65].map((t) => between(...other.ends, t))
  let framed = false
  for (const part of both) {
    let supports = 0,
      clear = 0
    for (const position of columns) {
      const lower = sight(part, position, [0.5, 0.8, 1.1, 1.4, 1.7], other.wall.normal)
      if (lower.met) return false
      const top = sight(part, position, [2.05, 2.15, 2.25, 2.35], other.wall.normal)
      if (top.met >= 3 && lower.through >= 3) supports++
      if (!top.met && top.through >= 3) clear++
    }
    if (clear >= 3) return false
    if (supports === columns.length) framed = true
  }
  return framed
}

function isPassage(walls: HomeWall[], parts: Part[], opening: HomeOpening) {
  const { kind, wall, ends, from, to } = opening
  const walked = [...opening.crossings.keys()]
  if (kind !== 'opening' || opening.closed || opening.shut.length) return false
  if (opening.readings.some((r) => r.kind === 'door')) return false
  const solid = wall.seen.reduce((sum, span) => sum + span.to - span.from, 0)
  const framed = hasLintel(parts, between(...ends))
  if (framedBehind(opening)) return false
  if (!framed && (to - from > settings.widestDoor || solid < to - from)) return true
  const isLow = (at: number) => {
    if (!wall.seen.some((span) => at > span.from && at < span.to)) return false
    const seen = parts.map((part) => sight(part, point(wall, at), [2, 2.2, 2.35], wall.normal))
    const below = parts.some((part) => sight(part, point(wall, at), [0.3, 0.45, 0.6], wall.normal).met > 1)
    return below && seen.some(({ through }) => through > 1) && !seen.some(({ met }) => met)
  }
  if (!framed && (isLow(from - 0.12) || isLow(to + 0.12))) return true
  const acrossTop = (part: Part, t: number) =>
    sight(part, between(...ends, t), [2.05, 2.15, 2.25, 2.35], wall.normal)
  const samples = [0.3, 0.5, 0.7]
  const hasClearHeight = () =>
    walked.length > 1 &&
    !opening.other &&
    samples.every((t) =>
      walked.every((part) => {
        const seen = acrossTop(part, t)
        return !seen.met && seen.through >= 3
      }),
    )
  const runsBetween = (spare: number) =>
    ends.every((end, n) => {
      const way = n ? -1 : 1
      return walls.some((other) => {
        if (dot(other.normal, wall.along) * way < 0.9) return false
        const away = dot(end, other.normal) - other.offset
        if (Math.abs(away) > spare) return false
        const at = dot(end, other.along)
        if (other.low.at >= at - 0.4 || other.high.at <= at + 0.4) return false
        if (away <= 0.15) return true
        const edge = n ? to : from
        const span = spanOf(edge, edge - way * away)
        return !wall.seen.some((piece) => shared(piece, span) > 0.15)
      })
    })
  const extension = to <= wall.low.at + 0.1 || from >= wall.high.at - 0.1
  if (extension && walked.length >= 2 && !opening.other && fromDepth(opening.best.part.source.plan)) {
    const turns = walls.some(
      (side) =>
        Math.abs(dot(side.normal, wall.along)) > 0.95 &&
        side.openings.some(
          (gate) =>
            isOpen(gate) &&
            walked.filter((part) => gate.crossings.has(part)).length >= 2 &&
            ends.some((end) => gap(end, nearestOn(gate.ends, end)) < 0.16),
        ),
    )
    if (
      turns &&
      samples.every((t) => {
        const top = walked.map((part) => acrossTop(part, t))
        return top.some((s) => s.through >= 3) && !top.some((s) => s.met)
      })
    )
      return true
  }
  if (runsBetween(0.15))
    return !framed || !parts.some((part) => samples.every((t) => acrossTop(part, t).met >= 2))
  return runsBetween(0.35) && hasClearHeight()
}

export function layOut(parts: Part[]): Space {
  const found = findLeaves(parts)
  const [leaves, maybeDoors] = [found.filter(({ by }) => by), found.filter(({ by }) => !by)]
  const walls = joinWalls(parts, found)
  keepLeftWalls(walls)
  for (const wall of walls) wall.maybeDoor = isMaybeDoor(found, wall.readings)
  endPassages(walls, parts)
  findWalked(
    walls.flatMap((wall) => wall.openings),
    parts,
  )
  openWalked(walls, parts)
  const all = walls.flatMap((wall) => wall.openings)
  settleOpenings(all, parts)
  pairOpenings(all)
  findWalked(all, parts)
  clearOpenings(walls, all, parts)
  shutOpenings(all, parts)
  const frames = hallFrames(walls, parts)
  const openings = all.filter((opening) => !insideTurn(walls, opening, frames) && !isPassage(walls, parts, opening))
  openings.push(...frames)
  const { x0, z0, x1, z1 } = extentOf(parts, walls)
  const columns = Math.ceil((x1 - x0 + 1) / planCell)
  const rows = Math.ceil((z1 - z0 + 1) / planCell)
  const size = columns * rows
  const grid: Grid = {
    x: x0 - 0.5,
    z: z0 - 0.5,
    columns,
    rows,
    state: new Uint8Array(size),
    owner: new Int32Array(size).fill(-1),
    low: new Float32Array(size).fill(Infinity),
  }
  const floorBy = new Uint32Array(size)
  const blocked = new Uint8Array(size)
  const blockedBy = new Uint32Array(size)
  const strength = [0, 5, 4, 3, 2, 1]
  for (const [bit, part] of parts.entries()) {
    const { grid: own, furniture, items } = part.source.plan
    const swung = leaves.filter((leaf) => leaf.part === part && leaf.of === 'thing').map(({ id }) => id)
    const loose = new Set([...furniture, ...items].flatMap(({ id }, n) => (swung.includes(id) ? [n] : [])))
    for (let k = 0; k < size; k++) {
      const j = cellIn(part, own, centreOf(grid, k))
      if (j < 0) continue
      const overhead = own.owner[j] >= 0 && own.low[j] > heightOf(part, j) + 1.7
      const covering = own.owner[j] >= 0 && (own.state[j] === cellState.covered || own.low[j] < heightOf(part, j) + settings.low)
      const passable =
        overhead ||
        loose.has(own.owner[j]) ||
        (covering && leaves.some(({ ends }) => gap(centreOf(grid, k), nearestOn(ends, centreOf(grid, k))) < 0.12)) ||
        (covering && inDoorway(openings, centreOf(grid, k), part))
      const state = own.state[j] === cellState.covered && passable ? cellState.unseen : own.state[j]
      if (strength[state] > strength[grid.state[k]]) grid.state[k] = state
      if (state === cellState.floor) floorBy[k] |= 1 << bit
      if (own.owner[j] >= 0 && !passable && own.low[j] < heightOf(part, j) + settings.low) blockedBy[k] |= 1 << bit
    }
  }
  const walkedOn = parts.map((part) => bodyCells(grid, [part]))
  for (let k = 0; k < size; k++)
    if (blockedBy[k]) {
      const crossed = parts.some((_, bit) => !(blockedBy[k] & (1 << bit)) && floorBy[k] & (1 << bit) && walkedOn[bit].has(k))
      if (!crossed) blocked[k] = 1
    }
  const right = new Int16Array(size)
  const down = new Int16Array(size)
  const { closed, longer } = closeEnds(walls, openings, parts)
  const lines: [Flat, Flat][] = []
  const divide = (a: Flat, b: Flat, mark: number) => {
    lines.push([a, b])
    fence(grid, right, down, a, b, mark)
  }
  for (const [n, opening] of openings.entries()) {
    const span = longer.get(opening)
    if (span) divide(point(opening.wall, span.from), point(opening.wall, span.to), n + 1)
  }
  for (const wall of walls) {
    const ends = [wall.low, wall.high]
    for (const { from, to } of wallPieces(wall)) {
      const stretch = [from, to].map((at, n) => {
        const spare = ends[n].is === 'corner' && Math.abs(ends[n].at - at) < 0.01 ? 0.03 : 0
        return at + (n ? spare : -spare)
      })
      divide(point(wall, stretch[0]), point(wall, stretch[1]), wallMark)
    }
  }
  const solid = openings.flatMap(({ wall, solid: spans }) =>
    spans.map(({ from, to }): [Flat, Flat] => [point(wall, from), point(wall, to)]),
  )
  const jambs = [...jambsOf(openings), ...closed, ...solid]
  for (const jamb of jambs) divide(...jamb, wallMark)
  fillWalls(grid, walls, blocked)
  const { room, sizes, visits } = splitRooms({ grid, right, down }, parts.map(pathOf), lines, {
    parts,
    openings,
    floorBy,
  })
  clearOutside({ grid, right, down }, room, floorBy)
  return { parts, grid, floorBy, blocked, right, down, walls, openings, jambs, leaves, maybeDoors, room, sizes, visits }
}

const depthTo = (wall: HomeWall, other: HomeOpening) => wall.offset - dot(between(...other.ends), wall.normal)

function inDoorway(openings: HomeOpening[], spot: Flat, part: Part) {
  return openings.some(({ wall, other, from, to, crossings, clear, closed, frame }) => {
    if (frame || closed || !(crossings.size + clear.length) || crossings.has(part) || clear.includes(part)) return false
    const at = dot(spot, wall.along)
    const behind = wall.offset - dot(spot, wall.normal)
    const deep = other ? depthTo(wall, other) : 0.15
    return at > from + 0.03 && at < to - 0.03 && behind > -0.12 && behind < deep + 0.12
  })
}

function cellIn(part: Part, grid: Grid, [x, z]: Flat) {
  const [a, , b] = apply(part.into, x, part.placement.transform[13] + part.ground, z)
  const i = Math.floor((a - grid.x) / planCell)
  const j = Math.floor((b - grid.z) / planCell)
  return i < 0 || j < 0 || i >= grid.columns || j >= grid.rows ? -1 : j * grid.columns + i
}

const heightOf = ({ source, ground }: Part, k: number) =>
  source.plan.floors[source.plan.grid.level[k]]?.height ?? ground

export const cellAt = (grid: Grid, [x, z]: Flat) => {
  const i = Math.floor((x - grid.x) / planCell)
  const j = Math.floor((z - grid.z) / planCell)
  return i < 0 || j < 0 || i >= grid.columns || j >= grid.rows ? -1 : j * grid.columns + i
}

function extentOf(parts: Part[], walls: HomeWall[]) {
  let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity]
  const add = ([x, z]: Flat) => {
    x0 = Math.min(x0, x)
    x1 = Math.max(x1, x)
    z0 = Math.min(z0, z)
    z1 = Math.max(z1, z)
  }
  for (const wall of walls) for (const end of [wall.low, wall.high]) add(point(wall, end.at))
  for (const part of parts) {
    const { grid, furniture, items } = part.source.plan
    for (let k = 0; k < grid.state.length; k++)
      if (grid.state[k] && grid.state[k] !== cellState.outside) add(onto(part, centreOf(grid, k)))
    for (const thing of [...furniture, ...items]) for (const c of thing.corners) add(onto(part, c))
  }
  if (!Number.isFinite(x0)) [x0, z0, x1, z1] = [0, 0, 1, 1]
  return { x0, z0, x1, z1 }
}

function fence(grid: Grid, right: Int16Array, down: Int16Array, a: Flat, b: Flat, mark: number) {
  const { columns, rows } = grid
  const range = (k: 0 | 1, start: number, most: number) =>
    [Math.min(a[k], b[k]) - 2 * planCell, Math.max(a[k], b[k]) + 2 * planCell].map((v) =>
      Math.min(most - 1, Math.max(0, Math.floor((v - start) / planCell))),
    )
  const [i0, i1] = range(0, grid.x, columns)
  const [j0, j1] = range(1, grid.z, rows)
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      const k = j * columns + i
      const here = centreOf(grid, k)
      if (crosses(here, [here[0] + planCell, here[1]], a, b)) right[k] = mark
      if (crosses(here, [here[0], here[1] + planCell], a, b)) down[k] = mark
    }
}

function fillWalls(grid: Grid, walls: HomeWall[], blocked: Uint8Array) {
  const { columns, rows } = grid
  for (const wall of walls)
    for (const { from, to, status } of wallPieces(wall)) {
      if (status !== 'observed') continue
      const steps = Math.ceil((to - from) / (planCell / 2))
      for (let n = 0; n <= steps; n++)
        for (const behind of [0.01, 0.035, 0.06]) {
          const [x, z] = point(wall, from + ((to - from) * n) / Math.max(1, steps))
          const k = cellAt(grid, [x - wall.normal[0] * behind, z - wall.normal[1] * behind])
          if (k < 0 || k >= columns * rows) continue
          const [cx, cz] = centreOf(grid, k)
          if (cx * wall.normal[0] + cz * wall.normal[1] < wall.offset) blocked[k] = 1
        }
    }
}

function wallAhead(walls: HomeWall[], wall: HomeWall, at: number, sign: 1 | -1, most: number, least = 0) {
  const [from, to] = [point(wall, at - sign * 0.02), point(wall, at + sign * most)]
  const ahead = walls.flatMap((other) => {
    if (Math.abs(dot(other.normal, wall.along)) < 0.3) return []
    if (!crosses(from, to, point(other, other.low.at - 0.1), point(other, other.high.at + 0.1))) return []
    const far = Math.max(0, ((other.offset - dot(from, other.normal)) / dot(wall.along, other.normal)) * sign - 0.02)
    return far < least ? [] : [far]
  })
  return ahead.length ? Math.min(...ahead) : null
}

function continuesTo(wall: HomeWall, end: End, to: number, parts: Part[]) {
  if (Math.abs(end.at - to) > settings.widestDoor || !fromDepth(end.part.source.plan)) return false
  const a = point(wall, end.at),
    b = point(wall, to)
  const span = spanOf(end.at, to)
  if (wall.openings.some((o) => shared(o, span) > 0.05)) return false
  for (const part of parts) {
    const path = pathOf(part)
    if (path.some((p, i) => i && continuous(part.source.eyes, i) && crosses(path[i - 1], p, a, b)))
      return false
  }
  const solid = (part: Part, at: Flat, heights: number[]) =>
    countSight(lookAcross(part, at, settings.depthMargin, heights, wall.normal))
  return (
    share(sightAlong(a, b), (at) =>
      parts.some((part) => {
        const top = solid(part, at, [2.05, 2.15, 2.25, 2.35])
        if (top.met < 2) return false
        const low = solid(part, at, [0.15, 0.3, 0.45, 0.6, 0.75, 0.9])
        return low.met > 0 && !low.through
      }),
    ) >= 0.65
  )
}

function closeEnds(walls: HomeWall[], openings: HomeOpening[], parts: Part[]) {
  const closed: [Flat, Flat][] = []
  const longer = new Map<HomeOpening, Span>()
  const covered = (wall: HomeWall, at: number) =>
    walls.some(
      (other) =>
        Math.abs(dot(other.normal, wall.normal)) > 0.95 &&
        Math.abs(dot(point(wall, at), other.normal) - other.offset) < 0.12 &&
        wallPieces(other).some((p) => {
          const t = dot(point(wall, at), other.along)
          return t > p.from - 0.03 && t < p.to + 0.03
        }),
    )
  for (const wall of walls)
    for (const [end, sign] of [
      [wall.low, -1],
      [wall.high, 1],
    ] as const) {
      if (wall.maybeDoor || (end.is !== 'open' && end.is !== 'edge')) continue
      const crossing = wallAhead(walls, wall, end.at, sign, settings.unseenWall)
      if (end.is === 'edge' && (!crossing || !continuesTo(wall, end, end.at + sign * crossing, parts))) continue
      const inLine = walls.flatMap((other) => {
        if (other === wall || Math.abs(dot(other.normal, wall.normal)) < 0.97) return []
        return [other.low, other.high].flatMap(({ at }) => {
          const away = less(point(other, at), point(wall, end.at))
          const ahead = dot(away, wall.along) * sign
          return ahead > 0 && ahead < settings.unseenWall && Math.abs(dot(away, wall.normal)) < 0.3 ? [ahead] : []
        })
      })
      const ahead = Math.min(crossing ?? Infinity, ...inLine)
      if (!Number.isFinite(ahead) || ahead < 0.05) continue
      const isFree = (spot: Flat) =>
        parts.some((part) => isClear(part, spot, wall.normal, 'any')) ||
        openings.some((o) => isOpen(o) && gap(spot, nearestOn(o.ends, spot)) < 0.12)
      let far = 0
      while (far < ahead && !isFree(point(wall, end.at + sign * (far + 0.05)))) far += 0.05
      if (far >= Math.min(0.3, ahead)) closed.push([point(wall, end.at), point(wall, end.at + sign * Math.min(far, ahead + 0.03))])
    }
  for (const opening of openings.filter(isOpen)) {
    if (opening.frame) {
      longer.set(opening, { from: opening.from - 0.03, to: opening.to + 0.03 })
      continue
    }
    const span = { from: opening.from - 0.08, to: opening.to + 0.08 }
    for (const [key, at, sign] of [
      ['from', opening.from, -1],
      ['to', opening.to, 1],
    ] as const) {
      if (!covered(opening.wall, at + sign * 0.06)) {
        const most = wallAhead(walls, opening.wall, at, sign, 1, 0.12) ?? 1
        let far = 0
        while (far < most) {
          const spot = point(opening.wall, at + sign * (far + 0.05))
          if (!parts.some((part) => stands(part, spot))) break
          if (parts.some((part) => isClear(part, spot, opening.wall.normal))) break
          far += 0.05
        }
        if (far >= 0.15) {
          closed.push([point(opening.wall, at), point(opening.wall, at + sign * (far + 0.03))])
          continue
        }
      }
      const ahead = wallAhead(walls, opening.wall, at, sign, 0.5)
      if (!ahead || ahead < 0.08 || covered(opening.wall, at + sign * Math.min(0.1, ahead / 2))) continue
      span[key] = at + sign * (ahead + 0.03)
    }
    longer.set(opening, span)
  }
  return { closed, longer }
}

function jambsOf(openings: HomeOpening[]) {
  return openings
    .filter((o) => !o.frame && isOpen(o))
    .flatMap(({ ends, other, wall }) =>
      ends.map((end): [Flat, Flat] => {
        const deep = other ? depthTo(wall, other) : 0.15
        const back: Flat = [end[0] - wall.normal[0] * deep, end[1] - wall.normal[1] * deep]
        const near = other?.ends.find((p) => gap(p, back) < 0.12)
        return [end, near ?? back]
      }),
    )
}

type Fences = { grid: Grid; right: Int16Array; down: Int16Array }

function clearOutside(fences: Fences, room: Int16Array, floorBy: Uint32Array) {
  const { state } = fences.grid
  const near = Uint8Array.from(room, (n) => Number(n >= 0))
  const queue = [...near.keys()].filter((k) => near[k])
  if (!queue.length) return
  for (let k = queue.pop(); k !== undefined; k = queue.pop())
    for (const { to, mark } of steps(fences, k))
      if (mark !== wallMark && !near[to] && state[to] && state[to] !== cellState.outside) {
        near[to] = 1
        queue.push(to)
      }
  for (let k = 0; k < state.length; k++) {
    if (near[k] || !state[k]) continue
    const piece = [k]
    near[k] = 1
    for (let n = 0; n < piece.length; n++)
      for (const { to, mark } of steps(fences, piece[n]))
        if (!mark && !near[to] && state[to]) {
          near[to] = 1
          piece.push(to)
        }
    const seen = piece.filter((c) => floorBy[c] || state[c] === cellState.covered).length
    if (seen * planCell ** 2 > settings.sliver) continue
    for (const c of piece) {
      state[c] = cellState.unknown
      floorBy[c] = 0
    }
  }
}

function steps({ grid: { columns, rows }, right, down }: Fences, k: number) {
  const i = k % columns
  const out: { to: number; mark: number }[] = []
  if (i + 1 < columns) out.push({ to: k + 1, mark: right[k] })
  if (i) out.push({ to: k - 1, mark: right[k - 1] })
  if (k + columns < columns * rows) out.push({ to: k + columns, mark: down[k] })
  if (k >= columns) out.push({ to: k - columns, mark: down[k - columns] })
  return out
}

function walkedOver(grid: Grid, owner: Int32Array, paths: Flat[][], lines: [Flat, Flat][], parts: Part[]) {
  const joined: [number, number][] = []
  for (const [bit, path] of paths.entries()) {
    let last = -1
    for (const [n, at] of path.entries()) {
      const before = path[n - 1]
      if (
        before &&
        (!continuous(parts[bit].source.eyes, n) || lines.some((ends) => crosses(at, before, ...ends)))
      )
        last = -1
      const k = cellAt(grid, at)
      const here = k < 0 ? -1 : owner[k]
      if (here < 0 || (grid.state[k] !== cellState.floor && grid.state[k] !== cellState.covered)) continue
      const cell = centreOf(grid, k)
      if (lines.some((ends) => crosses(at, cell, ...ends))) continue
      if (last >= 0 && here !== last) joined.push([last, here])
      last = here
    }
  }
  return joined
}

function nearEvidence(fences: Fences, known: Int32Array) {
  const near = new Uint8Array(known.length)
  let edge: number[] = []
  for (let k = 0; k < known.length; k++) {
    if (known[k] < 0) continue
    near[k] = 1
    edge.push(k)
  }
  for (let n = 0; n < settings.bridge && edge.length; n++) {
    const next: number[] = []
    for (const k of edge)
      for (const { to, mark } of steps(fences, k)) {
        if (mark || near[to] || fences.grid.state[to] !== cellState.unseen) continue
        near[to] = 1
        next.push(to)
      }
    edge = next
  }
  return { near, fringe: edge }
}

type WalkedFloor = {
  part: Part
  opening: HomeOpening
  entered: number
  left: number
  inside: number
}

type Area = { floor: number; total: number }

function walkedFloors(
  grid: Grid,
  label: Int32Array,
  areas: Area[],
  paths: Flat[][],
  { parts, openings, floorBy }: Pick<Space, 'parts' | 'openings' | 'floorBy'>,
) {
  const found = new Map<number, WalkedFloor>()
  const least = settings.room / planCell ** 2
  const small = areas.map(({ floor, total }) => floor < least && floor >= least / 2 && total >= least)
  if (!small.some(Boolean)) return found
  for (const opening of openings) {
    const { wall, ends, crossings, from, to } = opening
    if (!isOpen(opening) || to - from > settings.widestDoor || to - from < settings.passage[0]) continue
    const side = (at: Flat) => dot(at, wall.normal) - wall.offset
    for (const part of crossings.keys()) {
      const above = (t: number) => sight(part, between(...ends, t), [2.1, 2.2, 2.3, 2.4], wall.normal)
      if (![0.3, 0.5, 0.7].every((t) => above(t).met >= 3)) continue
      const bit = parts.indexOf(part)
      const path = paths[bit]
      const { eyes } = part.source
      const onFloor = (i: number, step: 1 | -1) => {
        let count = 0,
          own = -1
        const sign = Math.sign(side(path[i]))
        for (let j = i, travelled = 0; path[j] && travelled < 2; j += step) {
          const away = side(path[j]) * sign
          if (away < 0) break
          const k = cellAt(grid, path[j])
          if (away >= settings.body && floorBy[k] & (1 << bit) && label[k] >= 0) {
            const ownGrid = part.source.plan.grid
            const level = heightOf(part, cellIn(part, ownGrid, centreOf(grid, k)))
            if (Math.abs(level - part.ground) > settings.sameLevel) break
            if (own >= 0 && own !== label[k]) break
            own = label[k]
            if (++count >= 3) return { own, at: j }
          }
          if (!path[j + step] || !continuous(eyes, Math.max(j, j + step))) break
          travelled += gap(path[j], path[j + step])
        }
      }
      let visit: { before: number; own: number; entry: number; at: number } | undefined
      for (let i = 1; i < path.length; i++) {
        if (!continuous(eyes, i)) {
          visit = undefined
          continue
        }
        const at = crossingOf(wall, path[i - 1], path[i])
        if (at === null || at <= from || at >= to) continue
        const previous = visit
        visit = undefined
        if (
          [i - 1, i].some((k) => eyes[k].at[1] <= part.ground || eyes[k].at[1] >= part.ground + 2.1) ||
          opening.solid.some((span) => at >= span.from && at <= span.to) ||
          !bodyThrough(wall, path, i, part, parts)
        )
          continue
        const a = onFloor(i - 1, -1),
          b = onFloor(i, 1)
        if (!a || !b || a.own === b.own) continue
        if (small[b.own] && areas[a.own].floor >= least)
          visit = { before: a.own, own: b.own, entry: i, at: b.at }
        if (previous?.own !== a.own || previous.before !== b.own || previous.at > a.at || found.has(a.own))
          continue
        const photo = eyes[previous.at]
        found.set(a.own, {
          part,
          opening,
          entered: eyes[previous.entry].frame,
          left: eyes[i].frame,
          inside: photo.frame,
        })
      }
    }
  }
  return found
}

function splitRooms(
  { grid, right, down }: Fences,
  paths: Flat[][],
  lines: [Flat, Flat][],
  source: Pick<Space, 'parts' | 'openings' | 'floorBy'>,
) {
  const { state } = grid
  const label = new Int32Array(state.length).fill(-1)
  const areas: Area[] = []
  const known = (k: number) => state[k] === cellState.floor || state[k] === cellState.covered
  const fences = { grid, right, down }
  for (let k = 0; k < state.length; k++) {
    if (label[k] >= 0 || !known(k)) continue
    const own = areas.length
    let floor = 0,
      total = 0
    const queue = [k]
    label[k] = own
    for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
      total++
      floor += Number(state[at] === cellState.floor)
      for (const { to, mark } of steps(fences, at))
        if (!mark && label[to] < 0 && known(to)) {
          label[to] = own
          queue.push(to)
        }
    }
    areas.push({ floor, total })
  }
  const { near, fringe } = nearEvidence(fences, label)
  const square = planCell ** 2
  const largest = Math.max(0, ...areas.map((a) => a.floor))
  const least = Math.min(settings.room / square, Math.max(0.3 / square, largest))
  const small = walkedFloors(grid, label, areas, paths, source)
  const parent = areas.map((_, n) => n)
  const root = (n: number): number => (parent[n] === n ? n : root(parent[n]))
  const owner = new Int32Array(state.length).fill(-1)
  const far = new Int32Array(state.length)
  const meets = new Map<string, number>()
  let edge: number[] = []
  for (let k = 0; k < state.length; k++)
    if (label[k] >= 0 && (areas[label[k]].floor >= least || small.has(label[k]))) {
      owner[k] = label[k]
      edge.push(k)
    }
  while (edge.length) {
    const next: number[] = []
    for (const k of edge)
      for (const { to, mark } of steps(fences, k)) {
        if (mark || !near[to]) continue
        if (owner[to] < 0) {
          owner[to] = owner[k]
          far[to] = far[k] + 1
          next.push(to)
        } else if (owner[to] !== owner[k] && far[to] + far[k] <= settings.bridge) {
          const pair = [owner[to], owner[k]].sort((a, b) => a - b).join()
          meets.set(pair, (meets.get(pair) ?? 0) + 1)
        }
      }
    edge = next
  }
  for (const [pair, count] of meets) {
    const [a, b] = pair.split(',').map(Number)
    if (count >= 8 && !small.has(a) && !small.has(b) && root(a) !== root(b)) parent[root(b)] = root(a)
  }
  for (const [a, b] of walkedOver(grid, owner, paths, lines, source.parts))
    if (root(a) !== root(b)) parent[root(b)] = root(a)
  for (const k of fringe)
    for (const { to, mark } of steps(fences, k)) {
      if (mark || near[to] || state[to] !== cellState.unseen) continue
      near[to] = 1
      owner[to] = owner[k]
      fringe.push(to)
    }
  const totals = new Map<number, number>()
  for (let k = 0; k < state.length; k++)
    if (owner[k] >= 0 && state[k] === cellState.floor)
      totals.set(root(owner[k]), (totals.get(root(owner[k])) ?? 0) + 1)
  const order = [...totals].sort((a, b) => b[1] - a[1] || a[0] - b[0])
  const place = new Map(order.map(([n], at) => [n, at]))
  const room = new Int16Array(state.length).fill(-1)
  for (let k = 0; k < state.length; k++) if (owner[k] >= 0) room[k] = place.get(root(owner[k])) ?? -1
  const visits = new Map<number, WalkedFloor>()
  for (const [area, visit] of small) {
    const n = place.get(root(area))
    if (n !== undefined && order[n][1] < least) visits.set(n, visit)
  }
  return { room, sizes: order.map(([, cells]) => cells), visits }
}

export type Size = Pick<PlanMeasurement, 'metres' | 'high' | 'atLeast' | 'atMost'> & { low: number | null }

const unknownError = 'with an unknown error because a join has none stated'

export function say(size: Size & { doubt?: string }) {
  if (size.doubt)
    return `about ${size.metres.toFixed(2)} m, not to be relied on: ${size.doubt}, which is more than their join allows`
  if (size.low === null)
    return `about ${size.metres.toFixed(2)} m${size.atLeast ? ' or more' : ''}, ${unknownError}`
  const { words, size: metres, range } = spoken(size as Parameters<typeof spoken>[0])
  return `${words} ${metres} m${range ? `, likely ${range} m` : ''}`.trim()
}

export function wallLength(wall: HomeWall, storey: Storey): Size & { joins: boolean; doubt?: string } {
  const { low, high, readings } = wall
  const metres = high.at - low.at
  const one = readings.find(
    (r) => r.part === low.part && r.part === high.part && Math.abs(r.high.at - r.low.at - metres) < 0.03,
  )
  if (one?.length) return { ...one.length, joins: false }
  const atLeast = openEndsOf(wall) > 0
  const wrong = doubtBetween(storey, [...new Set([low.part, high.part])])
  if (wrong) return { metres, low: null, high: null, atLeast, joins: true, doubt: wrong.why }
  const doubts = [low, high].map((end) => {
    const [x, z] = point(wall, end.at)
    return doubtAt(end.part.placement, [x, 0, z])
  })
  if (doubts.includes(null)) return { metres, low: null, high: null, atLeast, joins: true }
  const doubt = doubts.reduce<number>((sum, d) => sum + (d ?? 0), 0.02 * metres + 0.04)
  return { metres, low: metres - doubt, high: atLeast ? null : metres + doubt, atLeast, joins: true }
}

const openEndsOf = ({ low, high }: HomeWall) =>
  [low, high].filter((end) => end.is === 'open' || end.is === 'crossing').length

const inside = (corners: Flat[], p: Flat) => {
  let positive = false,
    negative = false
  for (let i = 0; i < corners.length; i++) {
    const side = turn(corners[i], corners[(i + 1) % corners.length], p)
    if (side < -1e-9) negative = true
    if (side > 1e-9) positive = true
    if (positive && negative) return false
  }
  return true
}
const spreadOver = ([a, b, c, d]: Flat[], count: number, edge = 0) =>
  Array.from({ length: count * count }, (_, n) => {
    const [s, t] = [n % count, Math.floor(n / count)].map(
      (v) => edge + ((v + 0.5) / count) * (1 - 2 * edge),
    )
    return between(between(a, b, s), between(d, c, s), t)
  })
const grown = (corners: Flat[], by: number): Flat[] => {
  const [u, v] = [less(corners[1], corners[0]), less(corners[3], corners[0])].map((side): Flat => {
    const long = Math.hypot(...side) || 1
    return [(side[0] / long) * by, (side[1] / long) * by]
  })
  return corners.map(([x, z], n): Flat => {
    const [s, t] = [n === 1 || n === 2 ? 1 : -1, n > 1 ? 1 : -1]
    return [x + s * u[0] + t * v[0], z + s * u[1] + t * v[1]]
  })
}
const covers = (a: Flat[], b: Flat[], by = 0) => {
  const whole = by ? grown(a, by) : a
  return spreadOver(b, 10).filter((p) => inside(whole, p)).length / 100
}

function readThings(part: Part): ThingReading[] {
  const { furniture, items, measurements } = part.source.plan
  const find = (id: string) => measurements.find((m) => m.id === id)
  const floors = part.source.plan.floors
  return [
    ...furniture.map((thing) => ({ thing, standing: true })),
    ...items.map((thing) => ({ thing, standing: false })),
  ].map(({ thing, standing: onFloor }) => {
    const standing = onFloor && (thing.bottom ?? 0) < 1.8
    const ground = floors.find((f) => 'floor' in thing && f.id === thing.floor)?.height ?? part.ground
    const level = (own: number | null) => apply(part.placement.transform, 0, ground + (own ?? 0), 0)[1]
    return {
      part,
      id: thing.id,
      kind: thing.kind,
      standing,
      on: 'on' in thing && thing.on ? nameOf(part, thing.on) : null,
      corners: thing.corners.map((c) => onto(part, c)),
      ...('outline' in thing && thing.outline
        ? { outline: thing.outline.map((ring) => ring.map((c) => onto(part, c))) }
        : {}),
      sides: thing.sides,
      wallSides: ('wallSides' in thing && thing.wallSides) || [],
      top: level(thing.top),
      bottom: level(thing.bottom),
      frames: thing.source.frames.best.map((f) => f.index),
      size: {
        width: find(`${thing.id}.width`),
        depth: find(`${thing.id}.depth`),
        height: find(`${thing.id}.height`),
      },
    }
  })
}

const isBounded = (size?: PlanMeasurement) => !!size && !size.atLeast && size.high !== null
const isWhole = ({ size, standing, sides, inPart }: ThingReading) =>
  !inPart &&
  (standing ? isBounded(size.width) && isBounded(size.depth) : sides.every((s) => s === 'observed'))
const wholeness = (thing: ThingReading) =>
  (thing.standing ? 100 : 0) +
  (isWhole(thing) ? 10 : 0) +
  thing.sides.filter((s, n) => s === 'observed' || thing.wallSides.includes(n)).length
export const areaOf = (corners: Flat[]) => gap(corners[0], corners[1]) * gap(corners[1], corners[2])

const upTo = ({ size }: ThingReading) => size.height?.atLeast === true

function heightsFit(a: ThingReading, b: ThingReading) {
  if (Math.abs(a.top - b.top) <= settings.topApart) return true
  if (a.standing !== b.standing) return false
  const [shorter, taller] = a.top < b.top ? [a, b] : [b, a]
  if (shorter.top - shorter.bottom > 1.2 && contains(taller, shorter)) return true
  const [low, high] = a.top < b.top ? [a, b] : [b, a]
  return upTo(low) || (upTo(high) && low.top > high.top - settings.topApart)
}

function sameThing(a: ThingReading, b: ThingReading) {
  if (a.part === b.part || !heightsFit(a, b)) return 0
  if (a.kind !== b.kind && a.kind !== 'object' && b.kind !== 'object') return 0
  const by = 0.05 + joinDoubt(a.part, b.part)
  const [ofA, ofB] = [covers(b.corners, a.corners, by), covers(a.corners, b.corners, by)]
  const partial = !isWhole(a) || !isWhole(b)
  const inPart = !partial && (seenInPart(a, b) || seenInPart(b, a))
  const fit = partial || inPart ? Math.max(ofA, ofB) : Math.min(ofA, ofB)
  return fit >= settings.sameThing ? fit : 0
}

const contains = (big: ThingReading, small: ThingReading) =>
  areaOf(small.corners) < 0.92 * areaOf(big.corners) &&
  covers(big.corners, small.corners, 0.06 + joinDoubt(big.part, small.part)) >= 0.85

function hidRest(small: ThingReading, big: ThingReading) {
  const { part } = small
  const own = grown(small.corners, 0.06 + joinDoubt(big.part, part))
  const rest = spreadOver(big.corners, 11, 0.04).filter((spot) => !inside(own, spot))
  if (!rest.length) return false
  const y = Math.min(big.top, small.top)
  const clear = rest.filter(([x, z]) => {
    const seen = [0.04, 0.12].map((d) => throughAt(part, [x, y - d, z], 0.1))
    return seen.includes('through') && !seen.includes('met')
  })
  return clear.length < 0.5 * rest.length
}

function markHalves(readings: ThingReading[]) {
  for (const [n, a] of readings.entries())
    for (const b of readings.slice(n + 1)) {
      if (!a.standing || !b.standing || a.kind !== b.kind || Math.abs(a.top - b.top) > 0.06) continue
      const [u, v] = [sideOn(a, 'width'), sideOn(a, 'depth')].map((side): Flat => {
        const long = Math.hypot(...side) || 1
        return [side[0] / long, side[1] / long]
      })
      const all = [...a.corners, ...b.corners]
      const [s0, s1, t0, t1] = [u, v].flatMap((axis) => {
        const at = all.map((p) => dot(p, axis))
        return [Math.min(...at), Math.max(...at)]
      })
      const place = (s: number, t: number): Flat => [u[0] * s + v[0] * t, u[1] * s + v[1] * t]
      const whole = [place(s0, t0), place(s1, t0), place(s1, t1), place(s0, t1)]
      if (Math.max(s1 - s0, t1 - t0) > 2.6 || areaOf(a.corners) + areaOf(b.corners) < 0.5 * areaOf(whole)) continue
      const rest = spreadOver(whole, 13).filter((p) => !inside(grown(a.corners, 0.03), p) && !inside(grown(b.corners, 0.03), p))
      const clear = rest.filter(([x, z]) => throughAt(a.part, [x, a.top - 0.05, z], 0.1) === 'through')
      if (clear.length < 0.5 * rest.length || !rest.length) a.inPart = b.inPart = true
    }
}

const seenInPart = (small: ThingReading, big: ThingReading) =>
  small.part !== big.part && small.standing && big.standing && contains(big, small) && hidRest(small, big)

function joinThings(parts: Part[], leaves: Leaf[]): HomeThing[] {
  const groups: ThingReading[][] = []
  const swung = new Set(leaves.filter(({ of }) => of === 'thing').map(({ part, id }) => nameOf(part, id)))
  for (const part of parts) {
    const own = readThings(part)
    markHalves(own)
    for (const reading of own) {
      if (swung.has(nameOf(part, reading.id))) continue
      let best: ThingReading[] | null = null
      let most = 0
      for (const group of groups) {
        if (group.some((r) => r.part === part)) continue
        const fit = Math.max(...group.map((r) => sameThing(r, reading)))
        if (fit > most) {
          best = group
          most = fit
        }
      }
      if (best) best.push(reading)
      else groups.push([reading])
    }
  }
  const whole = groups.filter((group) => {
    const home = groups.find(
      (other) =>
        other !== group &&
        group.every((small) =>
          other.some(
            (big) =>
              (small.kind === big.kind || small.kind === 'object' || big.kind === 'object') &&
              heightsFit(small, big) &&
              seenInPart(small, big),
          ),
        ),
    )
    home?.push(...group)
    return !home
  })
  return whole.map((readings) => {
    for (const r of readings) r.inPart ||= readings.some((other) => seenInPart(r, other))
    const best = readings.reduce((a, b) => {
      if (wholeness(a) !== wholeness(b)) return wholeness(b) > wholeness(a) ? b : a
      if (upTo(a) !== upTo(b)) return upTo(a) ? b : a
      if (upTo(a) && Math.abs(a.top - b.top) > 0.1) return b.top > a.top ? b : a
      return areaOf(b.corners) > (isWhole(a) ? 0.9 : 1.05) * areaOf(a.corners) ? b : a
    })
    const missingIn = parts.filter(
      (part) =>
        (isWhole(best) || !best.standing) &&
        best.bottom < floorOf(best.part) + 1.8 &&
        readings.every((r) => r.part !== part) &&
        seenThrough(best, part),
    )
    return {
      ...best,
      id: nameOf(best.part, best.id),
      kind: readings.find((r) => r.kind !== 'object')?.kind ?? 'object',
      readings,
      missingIn,
      room: -1,
    }
  })
}

function throughAt(part: Part, at: XYZ, spare: number, facing?: Flat) {
  const { past, met } = depthVotes(part, at, spare, 'camera', facing)
  return met > past ? 'met' : past ? 'through' : 'unknown'
}

const spareAt = (a: Part, b: Part, at: number[]) =>
  0.12 + Math.min(0.15, (doubtAt(a.placement, at) ?? 0.1) + (doubtAt(b.placement, at) ?? 0.1))

function seenThrough(thing: ThingReading, part: Part) {
  const [x, z] = between(thing.corners[0], thing.corners[2])
  const spare = spareAt(part, thing.part, [x, thing.top, z])
  const spots = spreadOver(thing.corners, 3, 0.12).map(([a, b]) =>
    throughAt(part, [a, thing.top - 0.03, b], spare),
  )
  return (
    spots.filter((s) => s === 'met').length <= 1 &&
    spots.filter((s) => s === 'through').length >= spots.length * 0.6
  )
}

export function worstDoubt(part: Part) {
  const y = apply(part.placement.transform, 0, part.ground, 0)[1]
  const doubts = pathOf(part).map(([x, z]) => doubtAt(part.placement, [x, y, z]))
  return doubts.includes(null) ? null : Math.max(0, ...doubts.map((d) => d ?? 0))
}

const joinDoubt = (...parts: Part[]) =>
  parts.reduce((sum, { placement }) => sum + Math.min(0.05, placement.uncertainty.metresAtPivot ?? 0.05), 0)

const bothDoubt = (a: Part, b: Part, [x, z]: Flat) =>
  [a, b].reduce((sum, part) => sum + (doubtAt(part.placement, [x, floorOf(part), z]) ?? 0.2), 0)

function twoFaces(walls: HomeWall[], line: WallReading, one: number, two: number) {
  const across = walls.flatMap((wall) => {
    const facing = dot(wall.normal, line.along)
    if (Math.abs(facing) < 0.5) return []
    const spot = point(line, one)
    const beside = dot(spot, wall.along)
    if (beside < wall.low.at - 0.4 || beside > wall.high.at + 0.4) return []
    return [{ wall, facing, at: one + (wall.offset - dot(spot, wall.normal)) / facing }]
  })
  const at = (t: number) => across.filter((a) => Math.abs(a.at - t) < 0.08)
  const parts = ({ wall }: (typeof across)[number]) => wall.readings.map((r) => r.part)
  return at(one).some((a) =>
    at(two).some(
      (b) =>
        (Math.abs(a.facing) > 0.9 && Math.abs(b.facing) > 0.9 && a.facing * b.facing < 0) ||
        (a.wall !== b.wall && parts(a).some((part) => parts(b).includes(part))),
    ),
  )
}

function findShiftedCorners(walls: HomeWall[]) {
  for (const wall of walls) {
    const [main, ...others] = wall.readings
    for (const other of others) {
      if (other.part === main.part) continue
      const { from, to } = along(main, other)
      const turned = dot(main.along, other.along) < 0
      const [first, last] = turned ? [other.high, other.low] : [other.low, other.high]
      const ends = [
        { mine: main.low, theirs: first, at: from },
        { mine: main.high, theirs: last, at: to },
      ]
      for (const { mine, theirs, at } of ends) {
        if (mine.is !== 'corner' || theirs.is !== 'corner') continue
        const spot = point(main, mine.at)
        const metres = Math.abs(at - mine.at)
        const doorway = wall.openings.some(
          (o) => isOpen(o) && shared({ from: o.from - 0.15, to: o.to + 0.15 }, spanOf(at, mine.at)) > 0,
        )
        if (
          !doorway &&
          !wall.maybeDoor &&
          metres > settings.cornerApart + joinDoubt(main.part, other.part) &&
          metres < settings.cornerFar &&
          !twoFaces(walls, main, mine.at, at)
        )
          wall.shifted.push({
            part: other.part,
            metres,
            at: spot,
            beyond: metres > settings.doubted + bothDoubt(main.part, other.part, spot),
          })
      }
    }
  }
}

function findMissingWalls(walls: HomeWall[], parts: Part[], leaves: Leaf[]) {
  for (const { part, id, by, ends, loose } of leaves) {
    const wall = walls.find((w) => w.readings.some((r) => r.part === part && r.id === id))
    if (loose && wall && by && by !== 'label')
      wall.missing.push({ part: by, by: part, metres: gap(...ends), at: between(...ends), beyond: true, asDoor: true })
  }
  for (const wall of walls)
    for (const part of parts) {
      const others = wall.readings.filter((r) => r.part !== part)
      if (!others.length) continue
      const tall = Math.min(1.9, ...others.map((r) => r.top ?? 1.9))
      const mine = wall.readings
        .filter((r) => r.part === part)
        .flatMap((r) => r.pieces.filter((p) => p.status === 'observed').map((p) => onLine(wall, r, p)))
      const gone = without(wall.labelled ? wall.seen : wallPieces(wall), [...wall.openings, ...mine]).flatMap(
        ({ from, to }) => {
          const count = Math.floor((to - from) / 0.1)
          return Array.from({ length: count }, (_, n) => from + (n + 0.5) * 0.1).filter((at) => {
            const [x, z] = point(wall, at)
            const ground = apply(others[0].part.placement.transform, 0, others[0].part.ground, 0)[1]
            const spare = spareAt(part, others[0].part, [x, ground, z])
            const seen = [0.3, 0.55, 0.8].map((t) => throughAt(part, [x, ground + t * tall, z], spare, wall.normal))
            return (
              seen.filter((s) => s === 'through').length >= 2 &&
              !seen.includes('met') &&
              others.some((r) => stands(r.part, [x, z]))
            )
          })
        },
      )
      const metres = gone.length * 0.1
      if (metres < 0.6) continue
      const at = point(wall, gone[gone.length >> 1])
      const away = settings.doubted + bothDoubt(part, others[0].part, at)
      const nearby = walls.some(
        (other) =>
          dot(other.normal, wall.normal) > 0.95 &&
          other.readings.some((r) => r.part === part) &&
          Math.abs(dot(at, other.normal) - other.offset) < away &&
          dot(at, other.along) > other.low.at - away &&
          dot(at, other.along) < other.high.at + away,
      )
      wall.missing.push({ part, by: others[0].part, metres, at, beyond: !nearby && !wall.maybeDoor })
    }
}

function levelsOf(parts: Part[], grid: Grid, floorBy: Uint32Array) {
  const levels: Level[] = []
  const own = parts.map((part) =>
    part.source.plan.floors.map(({ id, height }) => {
      const y = apply(part.placement.transform, 0, height, 0)[1]
      const near = settings.sameLevel + Math.min(0.05, doubtAt(part.placement, part.placement.uncertainty.pivot) ?? 0)
      let level = levels.find((l) => !l.parts.includes(part) && Math.abs(l.y - y) < near)
      if (level) level.parts.push(part)
      else {
        level = { key: `${part.recordingId}:${id}`, id: '', y: round(y), parts: [part], cells: 0 }
        levels.push(level)
      }
      return levels.indexOf(level)
    }),
  )
  const levelOf = new Int8Array(grid.state.length).fill(-1)
  for (const [bit, part] of parts.entries())
    for (let k = 0; k < levelOf.length; k++) {
      if (levelOf[k] >= 0 || !(floorBy[k] & (1 << bit))) continue
      const at = own[bit][part.source.plan.grid.level[cellIn(part, part.source.plan.grid, centreOf(grid, k))]]
      if (at === undefined) continue
      levelOf[k] = at
      levels[at].cells++
    }
  return { levels, levelOf }
}

function clearanceOf(space: Fences, open: (k: number) => boolean) {
  const { columns } = space.grid
  const far = new Float32Array(space.grid.state.length).fill(1 / planCell)
  const from = new Int32Array(far.length).fill(-1)
  const apart = (a: number, b: number) =>
    Math.hypot((a % columns) - (b % columns), Math.floor(a / columns) - Math.floor(b / columns)) + 1
  let edge: number[] = []
  for (let k = 0; k < far.length; k++)
    if (!open(k)) far[k] = 0
    else if (steps(space, k).some(({ to, mark }) => mark === wallMark || !open(to))) {
      far[k] = 1
      from[k] = k
      edge.push(k)
    }
  while (edge.length) {
    const next: number[] = []
    for (const k of edge)
      for (const { to } of steps(space, k)) {
        const metres = apart(to, from[k])
        if (!open(to) || metres > far[to] - 0.01) continue
        far[to] = metres
        from[to] = from[k]
        next.push(to)
      }
    edge = next
  }
  return far
}

function nameRooms(space: Space): { rooms: HomeRoom[]; levels: Level[]; levelOf: Int8Array } {
  const { parts, grid, floorBy, blocked, room, sizes } = space
  const { levels, levelOf } = levelsOf(parts, grid, floorBy)
  const far = clearanceOf(space, (k) => floorBy[k] !== 0 && !blocked[k])
  const own = parts.map((part) =>
    layOut([{ ...part, placement: unmoved('own'), into: still }]),
  )
  const square = planCell ** 2
  const found = sizes.map((_, n) => {
    const cells: number[] = []
    let unseen = 0
    const by = parts.map(() => 0)
    const level = new Map<number, number>()
    const claims = parts.map(() => new Map<number, number>())
    let [x, z] = [0, 0]
    for (let k = 0; k < room.length; k++) {
      if (room[k] !== n) continue
      if (grid.state[k] === cellState.unseen) unseen++
      if (!floorBy[k]) continue
      const at = centreOf(grid, k)
      cells.push(k)
      x += at[0]
      z += at[1]
      level.set(levelOf[k], (level.get(levelOf[k]) ?? 0) + 1)
      for (const [bit, part] of parts.entries()) {
        if (!(floorBy[k] & (1 << bit))) continue
        by[bit]++
        const [a, , b] = apply(part.into, at[0], part.placement.transform[13] + part.ground, at[1])
        const j = cellAt(own[bit].grid, [a, b])
        const mine = j < 0 ? -1 : own[bit].room[j]
        if (mine >= 0) claims[bit].set(mine, (claims[bit].get(mine) ?? 0) + 1)
      }
    }
    const centre: Flat = [x / cells.length, z / cells.length]
    const roomy = Math.min(8, cells.reduce((most, k) => Math.max(most, far[k]), 0))
    const middle = cells
      .filter((k) => far[k] >= roomy)
      .reduce((a, b) => (gap(centreOf(grid, a), centre) <= gap(centreOf(grid, b), centre) ? a : b), cells[0])
    const enough = Math.min(0.5 / square, Math.max(...by))
    const claim = claims
      .flatMap((counts, bit) => [...counts].map(([mine, count]) => ({ bit, mine, count })))
      .filter(({ count }) => count >= enough * 0.8)
      .sort((a, b) => a.bit - b.bit || b.count - a.count)
    const [main] = [...level].sort((a, b) => b[1] - a[1])
    return {
      claim,
      room: {
        key: '',
        id: '',
        number: 0,
        floor: cells.length * square,
        unseen: unseen * square,
        middle: centreOf(grid, middle),
        level: main?.[0] ?? -1,
        parts: parts.filter((_, bit) => by[bit] >= enough * 0.6),
      } as HomeRoom,
    }
  })
  const order = found
    .map((one, n) => ({ ...one, n, first: one.claim[0] ?? { bit: 99, mine: n, count: 0 } }))
    .sort((a, b) => a.first.bit - b.first.bit || b.first.count - a.first.count)
  const used = new Set<string>()
  for (const { claim, room, n } of order) {
    const keys = claim.map(({ bit, mine }) => `${parts[bit].recordingId}:room:${mine}`)
    room.key = keys.find((key) => !used.has(key)) ?? `${keys[0] ?? parts[0].recordingId}:${n}`
    used.add(room.key)
  }
  return { rooms: found.map((one) => one.room), levels, levelOf }
}

const facing = ({ wall }: HomeOpening, sign: number): Flat => [wall.normal[0] * sign, wall.normal[1] * sign]

function roomBeside(space: Space, { ends }: HomeOpening, way: Flat, from: number) {
  const votes = new Map<number, number>()
  for (const t of [0.2, 0.35, 0.5, 0.65, 0.8])
    for (let d = from; d < 0.8; d += planCell) {
      const [x, z] = between(...ends, t)
      const k = cellAt(space.grid, [x + way[0] * d, z + way[1] * d])
      const room = k < 0 ? -1 : space.room[k]
      if (room < 0) continue
      votes.set(room, (votes.get(room) ?? 0) + 1)
      break
    }
  return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1
}

function oneCrossing(wide: HomeOpening, piece: HomeOpening, parts: Part[]) {
  if (wide.wall !== piece.wall || wide.kind !== 'opening') return null
  const span = wide.to - wide.from
  const width = piece.to - piece.from
  const over = shared(wide, piece)
  if (span < 0.45 || span > settings.widestDoor || over < 2 * planCell) return null
  const clipped =
    width <= 0.75 * span &&
    width < 0.45 &&
    (piece.kind === 'door'
      ? piece.best.width?.atLeast && over >= 0.6 * width && width - over < 0.15
      : over >= 0.9 * width)
  const copy =
    piece.readings.every((r) => r.fromWalk) &&
    over >= 0.68 * Math.max(span, width) &&
    Math.max(width, span) - over <= 0.2
  if (!clipped && !copy) return null
  for (const part of wide.crossings.keys()) {
    if (!piece.crossings.has(part)) continue
    const path = pathOf(part)
    for (let i = 1; i < path.length; i++) {
      const at = crossingOf(wide.wall, path[i - 1], path[i])
      if (at === null || at <= Math.max(wide.from, piece.from) || at >= Math.min(wide.to, piece.to)) continue
      if (gap(path[i - 1], path[i]) >= settings.stride || !bodyThrough(wide.wall, path, i, part, parts))
        continue
      return { room: part.recordingId, frame: part.source.eyes[i].frame }
    }
  }
  return null
}

function crossedTogether(a: HomeOpening, b: HomeOpening, parts: Part[]) {
  if (a.kind !== 'opening' || b.kind !== 'opening' || dot(a.wall.normal, b.wall.normal) < 0.994) return
  if (b.ends.some((p) => Math.abs(dot(p, a.wall.normal) - a.wall.offset) > settings.coveredWall)) return
  const over = spanOf(dot(b.ends[0], a.wall.along), dot(b.ends[1], a.wall.along))
  const longer = Math.max(a.to - a.from, b.to - b.from)
  if (longer > settings.widestDoor || shared(a, over) < Math.max(0.3, 0.6 * longer)) return
  const witnesses = new Set<string>()
  for (const part of a.crossings.keys()) {
    const room = part.recordingId
    if (witnesses.has(room) || !b.crossings.has(part)) continue
    const frame = sharedStep(a, b, part, pathOf(part), parts)
    if (frame === undefined) continue
    witnesses.add(room)
    if (witnesses.size === 2) return { room, frame }
  }
}

type CrossingMatch = { small: Doorway; lookCloser: { room: string; frame: number } }

function mergeCrossings(door: Doorway, group: CrossingMatch[], parts: Part[]) {
  const main = bestReading(door)
  const openings = [...door.openings, ...group.flatMap(({ small }) => small.openings)]
  const { along, normal, offset } = main.wall
  if (
    openings.some(
      (o) =>
        Math.abs(dot(normal, o.wall.normal)) < 0.95 ||
        o.ends.some((p) => Math.abs(dot(p, normal) - offset) > settings.wallThickness),
    )
  )
    return false
  const spans = openings.map(({ ends: [a, b] }) => spanOf(dot(a, along), dot(b, along)))
  const common = Math.min(...spans.map((s) => s.to)) - Math.max(...spans.map((s) => s.from))
  const least = Math.min(...spans.map((s) => s.to - s.from))
  if (common < Math.max(2 * planCell, 0.5 * least)) return false
  const others = [...(door.sameCrossing?.others ?? [])]
  for (const { small, lookCloser } of group)
    others.push({ id: small.id, lookCloser }, ...(small.sameCrossing?.others ?? []))
  door.openings = openings
  door.walked = parts.filter((p) => openings.some((o) => o.crossings.has(p)))
  door.sameCrossing = { main, others }
  return true
}

function matchingFaces(door: Doorway, other: Doorway, parts: Part[]) {
  const recordings = (d: Doorway) =>
    d.openings.flatMap((o) => o.readings.filter((r) => !r.fromWalk).map((r) => r.part.recordingId))
  const seen = recordings(door)
  const separate = !recordings(other).some((id) => seen.includes(id))
  const copied = (o: HomeOpening) => o.readings.every((r) => r.fromWalk)
  for (const a of door.openings)
    for (const b of other.openings) {
      if (a.wall === b.wall ? copied(a) === copied(b) : !separate) continue
      const step = crossedTogether(a, b, parts)
      if (step) return step
    }
}

function groupCrossings(doors: Doorway[], parts: Part[]) {
  if (parts.length < 2) return doors
  const eligible = doors.filter(
    ({ openings, rooms: [a, b], walked }) =>
      a >= 0 &&
      b >= 0 &&
      a !== b &&
      walked.length &&
      openings.every((o) => isOpen(o) && !o.frame && !o.shut.some((s) => s.whole)),
  )
  const hasGap = ({ openings }: Doorway) =>
    openings.some((o) =>
      o.readings.some(
        (r) =>
          r.kind === 'opening' &&
          !r.fromWalk &&
          r.to - r.from >= (o.crossings.size >= 2 ? settings.leaf[0] : 0.45),
      ),
    )
  const wide = eligible.filter((d) => hasGap(d) && new Set(d.walked.map((p) => p.recordingId)).size >= 2)
  if (!wide.length) return doors
  const groups = new Map<Doorway, CrossingMatch[]>()
  for (const small of eligible) {
    if (hasGap(small)) continue
    const matches = wide.flatMap((door) => {
      if (!door.rooms.every((r) => small.rooms.includes(r))) return []
      for (const a of door.openings)
        for (const b of small.openings) {
          const lookCloser =
            oneCrossing(a, b, parts) ??
            (a.wall === b.wall && b.readings.every((r) => r.fromWalk)
              ? crossedTogether(a, b, parts)
              : undefined)
          if (lookCloser) return [{ door, lookCloser }]
        }
      return []
    })
    if (matches.length !== 1) continue
    const [{ door, lookCloser }] = matches
    const group = groups.get(door) ?? []
    group.push({ small, lookCloser })
    groups.set(door, group)
  }
  const included = new Set<Doorway>()
  for (const [door, group] of groups) {
    if (mergeCrossings(door, group, parts)) for (const { small } of group) included.add(small)
  }
  const pairs: (CrossingMatch & { door: Doorway })[] = []
  for (const [i, door] of wide.entries())
    for (const small of wide.slice(i + 1)) {
      if (!door.rooms.every((r) => small.rooms.includes(r))) continue
      const lookCloser = matchingFaces(door, small, parts)
      if (lookCloser) pairs.push({ door, small, lookCloser })
    }
  for (const pair of pairs) {
    const { door, small } = pair
    if (pairs.some((p) => p !== pair && [p.door, p.small].some((d) => d === door || d === small))) continue
    if (mergeCrossings(door, [pair], parts)) included.add(small)
  }
  return doors.filter((door) => !included.has(door))
}

function findDoorways(space: Space): Doorway[] {
  const taken = new Set<HomeOpening>()
  const out: Doorway[] = []
  for (const opening of space.openings) {
    if (opening.kind === 'window' || opening.cut || taken.has(opening)) continue
    taken.add(opening)
    const { other } = opening
    if (other) taken.add(other)
    const front = roomBeside(space, opening, facing(opening, 1), 0.05)
    const back = other
      ? roomBeside(space, other, facing(other, 1), 0.05)
      : roomBeside(space, opening, facing(opening, -1), 0.05)
    const openings = other ? [opening, other] : [opening]
    out.push({
      id: opening.id,
      openings,
      rooms: [front, back],
      walked: space.parts.filter((part) => openings.some((o) => o.crossings.has(part))),
    })
  }
  return groupCrossings(out, space.parts)
}

function crossingEvidence({ walked, openings }: Doorway) {
  if (!walked.length) return { walked: false }
  const crossings = walked.flatMap((part) => {
    const frames = openings.flatMap((o) => o.crossings.get(part) ?? [])
    return frames.length ? [{ room: part.recordingId, frame: Math.min(...frames) }] : []
  })
  return { walked: true, crossings }
}

export function walkedCrossings(storey: Storey, part: Part) {
  const { parts, rooms, room, grid } = storey
  const steps: {
    door: Doorway
    from: string
    to: string
    crossedAtFrame: number
    arrivedAtFrame: number
    position: number
    before: { frame: number; across: number; distance: number }[]
  }[] = []
  if (storey.doubted.includes(part)) return steps
  const path = pathOf(part)
  for (const door of storey.doorways) {
    const [left, right] = door.rooms
    if (left < 0 || right < 0 || left === right) continue
    const opening = bestReading(door)
    if (!isOpen(opening) || !opening.crossings.has(part)) continue
    const { wall, ends } = opening
    const middle = between(...ends)
    const side = (index: number) => dot(wall.normal, path[index]) - wall.offset
    for (let i = 1; i < path.length; i++) {
      const at = crossingOf(wall, path[i - 1], path[i])
      if (at === null || at <= opening.from || at >= opening.to || !bodyThrough(wall, path, i, part, parts))
        continue
      const sign = Math.sign(side(i - 1))
      const [from, to] =
        sign * dot(wall.normal, door.openings[0].wall.normal) > 0 ? [left, right] : [right, left]
      let arrivedAtFrame = -1
      for (let j = i, travel = 0; j < path.length; j++) {
        travel += gap(path[j - 1], path[j])
        const beyond = -side(j) * sign
        if (!levelStep(part.source.eyes, j) || travel > 2 || beyond < 0) break
        if (beyond <= settings.closest) continue
        const here = room[cellAt(grid, path[j])]
        if (!(here >= 0)) continue
        if (here === to) arrivedAtFrame = part.source.eyes[j].frame
        break
      }
      if (arrivedAtFrame < 0) continue
      const before = []
      let walked = 0
      for (let j = i - 1; j >= 0; j--) {
        walked += gap(path[j], path[j + 1])
        const across = side(j) * sign
        if (!levelStep(part.source.eyes, j + 1) || walked > 5 || across <= 0) break
        const here = room[cellAt(grid, path[j])]
        if (across > settings.closest && here >= 0 && here !== from) break
        if (here === from)
          before.push({ frame: part.source.eyes[j].frame, across, distance: gap(path[j], middle) })
      }
      if (before.length)
        steps.push({
          door,
          from: rooms[from].id,
          to: rooms[to].id,
          crossedAtFrame: part.source.eyes[i].frame,
          arrivedAtFrame,
          position: (at - opening.from) / (opening.to - opening.from),
          before,
        })
    }
  }
  return steps
}

function nearestRoom({ grid, room }: Space, spots: Flat[]) {
  const votes = new Map<number, number>()
  for (const [x, z] of spots)
    for (let d = 0; d <= 1; d += planCell) {
      const near = [
        [d, 0],
        [-d, 0],
        [0, d],
        [0, -d],
      ].flatMap(([a, b]) => {
        const k = cellAt(grid, [x + a, z + b])
        return k >= 0 && room[k] >= 0 ? [room[k]] : []
      })
      if (!near.length) continue
      votes.set(near[0], (votes.get(near[0]) ?? 0) + 1)
      break
    }
  return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1
}

function roomsFaced({ grid, room }: Space, wall: HomeWall) {
  const metres = new Map<number, number>()
  for (let at = wall.low.at + 0.05; at < wall.high.at; at += 0.1) {
    const [x, z] = point(wall, at)
    for (const d of [0.1, 0.2, 0.3, 0.45, 0.6]) {
      const k = cellAt(grid, [x + wall.normal[0] * d, z + wall.normal[1] * d])
      if (k < 0 || room[k] < 0) continue
      metres.set(room[k], (metres.get(room[k]) ?? 0) + 0.1)
      break
    }
  }
  return metres
}

export function wallRoom(space: Space, wall: HomeWall) {
  const spots = [0.2, 0.4, 0.6, 0.8].map((t): Flat => {
    const [x, z] = point(wall, wall.low.at + (wall.high.at - wall.low.at) * t)
    return [x + wall.normal[0] * 0.15, z + wall.normal[1] * 0.15]
  })
  return nearestRoom(space, spots)
}

const apartBy = (a: PlanMeasurement, b: PlanMeasurement, spare = 0) =>
  (b.high !== null && a.low > b.high + spare) || (a.high !== null && b.low > a.high + spare)

function movedCorners(walls: HomeWall[]): Disagreement[] {
  const pairs = new Map<string, { wall: HomeWall; metres: number; at: Flat; by: string; of: string }[]>()
  for (const wall of walls)
    for (const { part, metres, at } of wall.shifted) {
      const [by, of] = [part.name, wall.readings[0].part.name]
      const key = [by, of].sort().join(' and ')
      pairs.set(key, [...(pairs.get(key) ?? []), { wall, metres, at, by, of }])
    }
  return [...pairs].map(([pair, list]) => {
    const [worst] = list.sort((a, b) => b.metres - a.metres)
    const spots = list.filter(({ at }, n) => list.findIndex((o) => gap(o.at, at) < 0.3) === n)
    return {
      about: [...new Set(list.map(({ wall }) => wall.id))],
      at: worst.at,
      message: `${pair} put ${spots.length === 1 ? 'a corner' : `${spots.length} corners`} up to ${worst.metres.toFixed(2)} m apart. Corners do not move, so the join between them may be off by that much.`,
    }
  })
}

function middleOf(wall: HomeWall, other: HomeWall): Flat {
  const { from, to } = spanOf(
    dot(point(other, other.low.at), wall.along),
    dot(point(other, other.high.at), wall.along),
  )
  const at = (Math.max(from, wall.low.at) + Math.min(to, wall.high.at)) / 2
  const [x, z] = point(wall, at)
  const ahead = dot([x, z], other.along)
  return point(other, Math.min(other.high.at, Math.max(other.low.at, ahead)))
}

const sideOn = (thing: ThingReading, what: 'width' | 'depth') =>
  what === 'width'
    ? less(thing.corners[1], thing.corners[0])
    : less(thing.corners[3], thing.corners[0])

function sizeAlong(thing: ThingReading, axis: Flat) {
  if (thing.inPart) return null
  const long = Math.hypot(...axis) || 1
  for (const what of ['width', 'depth'] as const) {
    const side = sideOn(thing, what)
    if (Math.abs(dot(side, axis)) < 0.9 * long * Math.hypot(...side)) continue
    const size = thing.size[what]
    const ends = what === 'width' ? [1, 3] : [0, 2]
    const seen = ends.every((n) => thing.sides[n] === 'observed' || thing.wallSides.includes(n))
    return size && seen && !size.atLeast && !size.atMost ? size : null
  }
  return null
}

const alikeIn = (a: ThingReading, b: ThingReading) => {
  if (!isWhole(a) || !isWhole(b) || upTo(a) || upTo(b)) return false
  const sizes = (t: ThingReading) =>
    [gap(t.corners[0], t.corners[1]), gap(t.corners[1], t.corners[2])].sort((p, q) => p - q)
  const [p, q] = [sizes(a), sizes(b)]
  return p.every((v, n) => Math.abs(v - q[n]) < 0.1 + 0.05 * v) && Math.abs(a.top - a.bottom - b.top + b.bottom) < 0.1
}

function findDoubles(things: HomeThing[]): Disagreement[] {
  const out: Disagreement[] = []
  for (const [n, a] of things.entries())
    for (const b of things.slice(n + 1)) {
      if (!a.standing || !b.standing || a.readings.some((r) => b.readings.some((o) => o.part === r.part))) continue
      const over = Math.max(covers(a.corners, b.corners), covers(b.corners, a.corners))
      const same = alikeIn(a, b)
      if (over < (same ? 0.02 : 0.4) || Math.min(a.top, b.top) < Math.max(a.bottom, b.bottom)) continue
      const metres = gap(between(a.corners[0], a.corners[2]), between(b.corners[0], b.corners[2]))
      const both = `${a.id} and ${b.id}`
      out.push({
        about: [a.id, b.id],
        at: between(between(a.corners[0], a.corners[2]), between(b.corners[0], b.corners[2])),
        message: same
          ? `${both} are about the same size and overlap, ${metres.toFixed(2)} m apart. They may be one thing that was moved between the recordings. Both are drawn.`
          : `${both} overlap, so they may be one thing seen differently. Both are drawn.`,
      })
    }
  return out
}

const listed = (names: string[]) => names.join(', ').replace(/, ([^,]*)$/, ' and $1')

const stood = ({ part, ends }: Leaf) => share(sightAlong(...ends), (spot) => stands(part, spot)) > 0.5

const isBeside = (leaf: Leaf, { ends, from, to }: HomeOpening) =>
  [leaf.ends, [...leaf.ends].reverse()].some(([hinge, far]) =>
    [ends, [...ends].reverse()].some(
      ([side, other]) =>
        gap(hinge, side) < settings.hinge + 0.1 &&
        dot(less(far, hinge), less(other, side)) > 0.5 * gap(far, hinge) * (to - from),
    ),
  )

function doorsBeside({ leaves }: Space, { openings }: Doorway) {
  const isShut = (part: Part) => openings.some(({ shut }) => shut.some((s) => s.part === part && s.whole))
  return leaves.filter(
    (leaf) => !isShut(leaf.part) && openings.some((o) => isBeside(leaf, o)) && (leaf.by === 'label' || stood(leaf)),
  )
}

export function doorSeen(space: Space, door: Doorway) {
  const { maybeDoors, parts } = space
  const { openings } = door
  const namesOf = (list: Part[]) => listed(parts.filter((part) => list.includes(part)).map((part) => part.name))
  const gone = doorsBeside(space, door)
  const labelled = gone.filter(({ by }) => by === 'label').map(({ part }) => part)
  const passed = gone.filter(({ by }) => by !== 'label')
  const kept = maybeDoors.filter((leaf) => openings.some((o) => isBeside(leaf, o))).map(({ part }) => part)
  const partly = openings.flatMap(({ shut, crossings }) =>
    shut.filter(({ part, whole }) => (!whole || crossings.has(part)) && !gone.some((l) => l.part === part) && !kept.includes(part)).map(({ part }) => part),
  )
  const said = [
    ...(gone.length || partly.length ? [`A door stood partly open in ${namesOf([...gone.map(({ part }) => part), ...partly])}.`] : []),
    ...(passed.length
      ? [`It is left out, because ${namesOf(passed.map(({ by }) => by as Part))} looked or walked through the place where it stood.`]
      : labelled.length
        ? ['It is left out, because the phone labelled it a door.']
        : []),
    ...(kept.length ? [`Something that may be a door stood beside it in ${namesOf(kept)}. It is drawn where it was seen.`] : []),
  ]
  return said.length ? said.join(' ') : null
}

type SeenThrough = { wall: HomeWall; part: Part; ends: [Flat, Flat] }

function findSeenThrough(walls: HomeWall[]): SeenThrough[] {
  const isInWall = (wall: HomeWall, spot: Flat) => {
    const at = dot(spot, wall.along)
    return !wall.openings.some((o) => isOpen(o) && at > o.from - 0.1 && at < o.to + 0.1)
  }
  const found = walls.flatMap((wall) => {
    const runs = wall.readings.flatMap((reading) =>
      reading.pieces.flatMap(({ status, from, to }): SeenThrough[] => {
        if (status !== 'observed' || to - from < settings.passage[0]) return []
        const spots = sightAlong(point(reading, from), point(reading, to))
        const step = (to - from) / spots.length
        const past = spots.flatMap((spot, n) => (isInWall(wall, spot) && isGlassy(reading, spot) ? [{ from: from + n * step, to: from + (n + 1) * step }] : []))
        return united(past)
          .filter((run) => run.to - run.from > 0.9 * settings.passage[0])
          .map((run) => ({ wall, part: reading.part, ends: [point(reading, run.from), point(reading, run.to)] }))
      }),
    )
    return runs.length ? [runs.reduce((a, b) => (gap(...b.ends) > gap(...a.ends) ? b : a))] : []
  })
  return found.filter(
    ({ ends }, n) =>
      !found.slice(0, n).some((other) => gap(between(...ends), nearestOn(other.ends, between(...ends))) < settings.wallThickness / 2),
  )
}

const throughSaid = ({ wall, part }: SeenThrough) =>
  `${part.name} saw ${wall.id} and also saw something through it, so it may be glass, or open lower down`

function goingRound({ seenThrough }: Storey, a: Flat, b: Flat) {
  const met = seenThrough.find(({ wall }) => crosses(a, b, point(wall, wall.low.at), point(wall, wall.high.at)))
  return met ? `${throughSaid(met)}. The route does not go through it` : null
}

function findTaken(space: Space, doorways: Doorway[], said: Disagreement[]): Disagreement[] {
  const { leaves, openings } = space
  const named = doorways.flatMap((door) => doorsBeside(space, door))
  const shut = said.flatMap(({ about }) => openings.filter(({ id }) => about.includes(id)))
  const labelled = leaves.filter(
    (leaf) =>
      leaf.by === 'label' &&
      !named.includes(leaf) &&
      !shut.some((o) => o.shut.some((s) => s.part === leaf.part) && isBeside(leaf, o)),
  )
  const places: Leaf[][] = []
  for (const leaf of labelled) {
    const place = places.find(([other]) => gap(between(...other.ends), between(...leaf.ends)) < 0.5)
    if (place) place.push(leaf)
    else places.push([leaf])
  }
  const told: Leaf[] = []
  for (const leaf of leaves) {
    const middle = between(...leaf.ends)
    const beside = openings.some(({ ends }) =>
      ends.some((side) => leaf.ends.some((end) => gap(end, side) < settings.hinge + 0.1)),
    )
    if (leaf.by === 'label' || beside) continue
    if (told.some((other) => other.part === leaf.part && gap(between(...other.ends), middle) < 0.5)) continue
    told.push(leaf)
  }
  const byLabel = places.map((place) => ({
    about: place.map(({ part, id }) => nameOf(part, id)),
    at: between(...place[0].ends),
    message: `${listed([...new Set(place.map(({ part }) => part.name))])} saw a surface here that the phone labelled a door. It is left out, so a route may go through it.`,
  }))
  const looked = told.map((leaf) => ({
    about: [nameOf(leaf.part, leaf.id)],
    at: between(...leaf.ends),
    message: stood(leaf)
      ? `${leaf.part.name} saw a surface as wide as a door here, and ${(leaf.by as Part).name} looked or walked through the place where it stood. It is taken for an open door and left out.`
      : `${leaf.part.name} has a wall here, and ${(leaf.by as Part).name} looked or walked through the same place below it. It is left open.`,
  }))
  return [...byLabel, ...looked]
}

function findDisagreements({ walls, openings, parts }: Space, things: HomeThing[]): Disagreement[] {
  const out: Disagreement[] = walls.flatMap((wall) =>
    wall.missing.filter(({ asDoor }) => !asDoor).map(({ part, by, metres, at }) => ({
      about: [wall.id],
      at,
      message: `${by.name} saw a wall here and ${part.name} looked straight through ${metres.toFixed(1)} m of it. Unless that is a door or glass, the join between them may be wrong.`,
    })),
  )
  out.push(...movedCorners(walls))
  for (const [n, wall] of walls.entries()) {
    for (const other of walls.slice(n + 1)) {
      if (dot(wall.normal, other.normal) < 0.97) continue
      if (wall.readings.some((r) => other.readings.some((o) => o.part === r.part))) continue
      const over = shared({ from: wall.low.at, to: wall.high.at }, along(wall, other.readings[0]))
      const middle = middleOf(wall, other)
      const metres = Math.abs(dot(middle, wall.normal) - wall.offset)
      if (over < -settings.touching || metres > settings.wallApart || metres < 0.06) continue
      if (over < 0.5) {
        out.push({
          about: [wall.id, other.id],
          at: middleOf(wall, other),
          message: `The wall seen by ${wall.readings[0].part.name} and the one seen by ${other.readings[0].part.name} are ${metres.toFixed(2)} m out of line where they meet. The wall may step there. Both are drawn.`,
        })
        continue
      }
      out.push({
        about: [wall.id, other.id],
        at: middle,
        message: `${wall.readings[0].part.name} and ${other.readings[0].part.name} put a wall facing the same way ${metres.toFixed(2)} m apart here. It may be one wall, or two surfaces. Both are drawn.`,
      })
    }
  }
  for (const opening of openings) {
    const { readings, best, kind } = opening
    for (const other of readings) {
      if (other === best || !other.width || !best.width || !apartBy(other.width, best.width, 0.05)) continue
      const [small, big] = other.to - other.from < best.to - best.from ? [other, best] : [best, other]
      if (other.kind !== best.kind || (small.from > big.from - 0.1 && small.to < big.to + 0.1)) continue
      out.push({
        about: [opening.id],
        at: between(...opening.ends),
        message: `${best.part.name} makes this ${kind} ${best.width.metres.toFixed(2)} m wide and ${other.part.name} makes it ${other.width.metres.toFixed(2)} m. The first is drawn.`,
      })
    }
    const { shut, closed, crossings, clear } = opening
    const taken = opening.other && opening.id > opening.other.id && opening.other.shut.some((s) => s.whole)
    const by = crossings.keys().next().value ?? clear[0] ?? best.part
    for (const { part, whole } of taken ? [] : shut) {
      if (!whole || crossings.has(part) || part === by || (opening.kind === 'door' && closed)) continue
      out.push({
        about: [opening.id],
        at: between(...opening.ends),
        message: `${by.name} ${crossings.size ? 'went through' : 'saw through'} this opening and ${part.name} saw a surface there, such as a closed door. ${closed ? 'Nobody saw clear floor through it or walked through it, so it is drawn closed and no route uses it.' : 'It is drawn open, and a route may use it.'}`,
      })
    }
  }
  const all = things.flatMap((thing) => thing.readings)
  const twoSeen = (a: ThingReading, b: ThingReading) => {
    const [small, big] = areaOf(a.corners) < areaOf(b.corners) ? [a, b] : [b, a]
    const rest = spreadOver(big.corners, 9).filter((spot) => !inside(grown(small.corners, 0.05), spot))
    const beside = all.filter((r) => r.part === small.part && r !== small && r.standing)
    return rest.length > 0 && share(rest, (spot) => beside.some((r) => inside(grown(r.corners, 0.05), spot))) > 0.4
  }
  for (const thing of things) {
    const middle = between(thing.corners[0], thing.corners[2])
    for (const other of thing.readings) {
      if (other.part === thing.part || twoSeen(thing, other)) continue
      const heights = [thing.size.height, other.size.height].map((h) => (h?.atLeast ? null : h))
      const pairs = [
        ['width', sizeAlong(thing, sideOn(thing, 'width')), sizeAlong(other, sideOn(thing, 'width'))],
        ['depth', sizeAlong(thing, sideOn(thing, 'depth')), sizeAlong(other, sideOn(thing, 'depth'))],
        ['height', ...heights],
      ] as const
      for (const [what, a, b] of pairs)
        if (a && b && apartBy(a, b, what === 'height' ? 0 : 0.08))
          out.push({
            about: [thing.id],
            at: middle,
            message: `${thing.part.name} makes the ${what} of this ${thing.kind} ${a.metres.toFixed(2)} m and ${other.part.name} makes it ${b.metres.toFixed(2)} m. The first is drawn.`,
          })
    }
    for (const other of thing.readings) {
      if (other.part === thing.part || !isWhole(thing) || !isWhole(other) || twoSeen(thing, other)) continue
      const metres = gap(middle, between(other.corners[0], other.corners[2]))
      const loose = [thing, other].reduce(
        (sum, { size }) =>
          sum +
          Math.hypot(...[size.width, size.depth].map((m) => (m && m.high !== null ? (m.high - m.low) / 4 : 0))),
        0,
      )
      if (metres < settings.cornerApart + joinDoubt(thing.part, other.part) + loose) continue
      out.push({
        about: [thing.id],
        at: middle,
        message: `${other.part.name} puts this ${thing.kind} ${metres.toFixed(2)} m from where ${thing.part.name} does. It may have been moved between the recordings. The second is drawn.`,
      })
    }
    for (const part of thing.missingIn) {
      if (out.some((d) => d.about.length > 1 && d.about[1] === thing.id)) continue
      const alike = things.find(
        (o) =>
          o !== thing &&
          o.readings.every((r) => r.part === part) &&
          o.missingIn.includes(thing.part) &&
          alikeIn(o, thing),
      )
      out.push({
        about: [thing.id, ...(alike ? [alike.id] : [])],
        at: middle,
        message: `${thing.part.name} saw this ${thing.kind} and ${part.name} looked straight through the same place.${alike ? ` ${part.name} has one of about the same size ${gap(middle, between(alike.corners[0], alike.corners[2])).toFixed(2)} m away, ${alike.id}, where ${thing.part.name} saw nothing, so it may have been moved.` : ' It was moved or taken away between the recordings, or one of them is wrong.'}`,
      })
    }
  }
  out.push(...findDoubles(things))
  return parts.length > 1 ? out : []
}

function cautionFor({ walls }: Storey, used: Part[]) {
  const mild = conflictsIn(walls).find(({ pair, severe }) => !severe && pair.every((p) => used.includes(p)))
  return mild ? `Check one distance with a tape first: ${mild.why}` : null
}

export function buildStorey(parts: Part[]): Storey {
  const space = layOut(parts)
  findMissingWalls(space.walls, parts, space.leaves)
  findShiftedCorners(space.walls)
  const things = joinThings(parts, space.leaves)
  for (const thing of things)
    thing.room = nearestRoom(space, [...spreadOver(thing.corners, 3), ...thing.corners])
  const { rooms, levels, levelOf } = nameRooms(space)
  const doorways = findDoorways(space)
  const said = findDisagreements(space, things)
  const seenThrough = findSeenThrough(space.walls)
  return {
    ...space,
    things,
    rooms,
    levels,
    levelOf,
    doorways,
    seenThrough,
    disagreements: [
      ...said,
      ...findTaken(space, doorways, said),
      ...seenThrough.map((one) => ({
        about: [one.wall.id],
        at: between(...one.ends),
        message: `${throughSaid(one)}. It is drawn, and no route goes through it.`,
      })),
    ],
    doubted: findDoubted(space.walls, parts),
  }
}

type Conflict = { pair: Part[]; severe: boolean; metres: number; why: string }

function conflictsIn(walls: HomeWall[]): Conflict[] {
  type Pair = Record<'gone' | 'shifts' | 'near', { metres: number; at: Flat }[]> & { pair: Part[]; why: { metres: number; say: string }[] }
  const pairs = new Map<string, Pair>()
  const add = (one: Part, other: Part, key: 'gone' | 'shifts' | 'near', metres: number, at: Flat, say: string) => {
    const pair = [one, other].sort((a, b) => a.index - b.index)
    const name = pair.map((p) => p.index).join()
    const known = pairs.get(name) ?? { pair, gone: [], shifts: [], near: [], why: [] }
    const same = known[key].find((place) => gap(place.at, at) < settings.wallThickness)
    if (same) same.metres = Math.max(same.metres, metres)
    else known[key].push({ metres, at })
    known.why.push({ metres, say })
    pairs.set(name, known)
  }
  for (const { missing, shifted, readings } of walls) {
    for (const { part, by, metres, at, beyond, asDoor } of missing)
      if (!asDoor) add(part, by, beyond ? 'gone' : 'near', metres, at, `${part.name} looked straight through ${metres.toFixed(1)} m of a wall ${by.name} saw`)
    const [{ part: by }] = readings
    for (const { part, metres, at, beyond } of shifted)
      if (beyond || metres > settings.noted)
        add(part, by, beyond ? 'shifts' : 'near', metres, at, `${part.name} and ${by.name} put the same corner ${metres.toFixed(2)} m apart`)
  }
  for (const { part, by, metres, at } of walls.flatMap(({ missing }) => missing.filter(({ asDoor }) => asDoor))) {
    const known = [...pairs.values()].find(({ pair }) => pair.includes(part) && pair.includes(by))
    if (known?.gone.length)
      add(part, by, 'gone', metres, at, `${part.name} looked straight through ${metres.toFixed(1)} m of a wall ${by.name} saw`)
  }
  return [...pairs.values()].map(({ pair, gone, shifts, why }) => {
    const [worst] = why.sort((a, b) => b.metres - a.metres)
    const total = gone.reduce((sum, { metres }) => sum + metres, 0)
    const severe = total >= settings.wrongJoin || gone.length > 1 || shifts.length > 1
    return { pair, severe, metres: worst.metres, why: worst.say }
  })
}

function findDoubted(walls: HomeWall[], parts: Part[]) {
  const conflicts = conflictsIn(walls).filter((c) => c.severe)
  const against = (part: Part, left: Part[]) =>
    left.filter((other) => conflicts.some(({ pair }) => pair.includes(part) && pair.includes(other) && part !== other))
  const support = (part: Part, left: Part[]) =>
    left.filter(
      (other) =>
        other !== part &&
        !against(part, left).includes(other) &&
        walls.some((wall) => [part, other].every((p) => wall.readings.some((r) => r.part === p))),
    ).length
  let left = [...parts]
  for (;;) {
    const torn = left.filter((part) => against(part, left).length)
    if (!torn.length) return parts.filter((part) => !left.includes(part))
    const worth = (part: Part) => support(part, left) - 2 * against(part, left).length
    const least = Math.min(...torn.map(worth))
    const out = torn.filter((part) => worth(part) === least)
    left = left.filter((part) => !out.includes(part))
  }
}

export function doubtBetween({ walls, doubted }: Storey, used: Part[]) {
  if (used.length < 2 || !used.some((part) => doubted.includes(part))) return null
  const all = conflictsIn(walls)
    .filter((c) => c.severe)
    .sort((a, b) => b.metres - a.metres)
  const own = all.find(({ pair }) => pair.every((p) => used.includes(p))) ?? all.find(({ pair }) => pair.some((p) => used.includes(p)))
  return own ?? null
}

export type Home = {
  groups: { frame: Group['frame']; storeys: Storey[] }[]
  joins: Join[]
}

export function storeyBasis({ plan, eyes }: HomeSource) {
  if (plan.floors.length || plan.heights.floor != null) return 'floor'
  return eyes.length ? 'camera' : 'unknown'
}

function estimatedGround({ eyes }: HomeSource) {
  if (!eyes.length) return 0
  const heights = eyes.map((e) => e.at[1]).sort((a, b) => a - b)
  return heights[(heights.length - 1) >> 1] - 1.4
}

export async function buildHome(groups: Group[], joins: Join[], sources: Map<string, HomeSource>): Promise<Home> {
  const built = groups.map(({ frame, members }) => {
    const parts = members.map((member): Part => {
      const source = sources.get(member.recordingId) as HomeSource
      const { heights, floors, grid } = source.plan
      const areas = floors.map((_, n) => grid.level.reduce((sum, l, k) => sum + Number(l === n && grid.state[k] === cellState.floor), 0))
      const ground = floors[areas.indexOf(Math.max(...areas))]?.height ?? heights.floor ?? estimatedGround(source)
      return { ...member, source, ground, into: invert(member.placement.transform) }
    })
    const storeys: Part[][] = []
    const known = parts.filter((p) => storeyBasis(p.source) !== 'unknown')
    for (const part of known.sort((a, b) => floorOf(a) - floorOf(b))) {
      const last = storeys.at(-1)
      if (last && floorOf(part) - floorOf(last[0]) < storeySeparation) last.push(part)
      else storeys.push([part])
    }
    for (const part of parts) if (storeyBasis(part.source) === 'unknown') storeys.push([part])
    return {
      frame,
      storeys: storeys.map((list) => buildStorey(list.sort((a, b) => a.index - b.index))),
    }
  })
  const all = built.flatMap(({ storeys }) => storeys.flatMap((storey) => storey.rooms.map((room) => ({ room, storey }))))
  const first = ({ room, storey }: (typeof all)[number]) => {
    const [recordingId, , own] = room.key.split(':')
    return [storey.parts.find((p) => p.recordingId === recordingId)?.index ?? 99, Number(own)]
  }
  all.sort((a, b) => first(a)[0] - first(b)[0] || first(a)[1] - first(b)[1])
  for (const [n, { room }] of all.entries()) {
    room.number = n + 1
    room.id = `room-${(await sha256(room.key)).slice(0, 6)}`
  }
  for (const { storeys } of built)
    for (const { levels } of storeys)
      for (const level of levels) level.id = `floor-${(await sha256(level.key)).slice(0, 6)}`
  return { groups: built, joins }
}

const { unknownCost, nearCost } = { unknownCost: 8, nearCost: 2 }

type Spot = {
  text: string
  storey: Storey
  at: Flat
  room: number
  shownBy: Part | null
  thing?: ThingReading
  opening?: HomeOpening
}

const allRooms = ({ groups }: Home) =>
  groups.flatMap(({ storeys }, group) =>
    storeys.flatMap((storey) => storey.rooms.map((room, n) => ({ group, storey, room, n }))),
  )

export function findSpot(home: Home, text: string): Spot {
  const wanted = text.trim()
  const byRoom = allRooms(home).find(
    ({ room }) => room.id === wanted || `room ${room.number}` === wanted.toLowerCase().replace(/\s+/g, ' ') || String(room.number) === wanted,
  )
  if (byRoom) {
    const { room, storey, n } = byRoom
    const shownBy = storey.parts.find((p) => room.key.startsWith(`${p.recordingId}:`)) ?? room.parts[0] ?? null
    return { text: `Room ${room.number}`, storey, at: room.middle, room: n, shownBy }
  }
  const storeys = home.groups.flatMap((g) => g.storeys)
  const pair = /^(-?[\d.]+)\s*,\s*(-?[\d.]+)$/.exec(wanted)
  if (pair && storeys.length) {
    const at: Flat = [Number(pair[1]), Number(pair[2])]
    const [storey] = storeys
    const k = cellAt(storey.grid, at)
    const seen = storey.parts.filter((p) =>
      spreadOver([[-0.15, -0.15], [0.15, -0.15], [0.15, 0.15], [-0.15, 0.15]], 4).some(([dx, dz]) => {
        const j = cellIn(p, p.source.plan.grid, [at[0] + dx, at[1] + dz])
        return j >= 0 && p.source.plan.grid.state[j] === cellState.floor
      }),
    )
    const [frame] = seen.filter((p) => p.placement.uncertainty.metresAtPivot === 0)
    const shownBy = seen.length === 1 ? seen[0] : (frame ?? null)
    return { text: wanted, storey, at, room: k < 0 ? -1 : storey.room[k], shownBy }
  }
  for (const storey of storeys) {
    for (const thing of storey.things) {
      const reading = thing.readings.find((r) => nameOf(r.part, r.id) === wanted)
      if (!reading && thing.id !== wanted) continue
      const chosen = reading ?? thing
      return { text: wanted, storey, at: between(chosen.corners[0], chosen.corners[2]), room: thing.room, shownBy: chosen.part, thing: chosen }
    }
    for (const opening of storey.openings)
      if (opening.id === wanted || opening.readings.some((o) => nameOf(o.part, o.id) === wanted))
        return { text: wanted, storey, at: between(...opening.ends), room: -1, shownBy: opening.best.part, opening }
  }
  throw new Refusal(
    'unknown_spot',
    `Nothing here is called "${wanted}". Give a room such as "Room 1", the ID of a thing or opening from this plan, or a point as x,z in metres.`,
    'request',
    {
      rooms: allRooms(home).map(({ room }) => ({ id: room.id, name: `Room ${room.number}` })),
      things: storeys.flatMap((s) => s.things.map((t) => t.id)),
    },
  )
}

function groupOf(home: Home, storey: Storey) {
  return home.groups.findIndex((g) => g.storeys.includes(storey))
}

function requireJoined(home: Home, a: Spot, b: Spot, what: string) {
  const [from, to] = [groupOf(home, a.storey), groupOf(home, b.storey)]
  if (from !== to) {
    const named = [home.groups[from], home.groups[to]].flatMap((g) =>
      g.storeys.flatMap((s) => s.parts.map((p) => p.recordingId)),
    )
    const why = home.joins.find((j) => j.apart && named.includes(j.recordingId))
    throw refuse(
      'rooms_not_joined',
      `Kumo does not know where ${a.text} and ${b.text} are relative to each other, so there is no ${what}. ${why?.apart ? `${why.name}: ${why.apart.message}` : 'Record from one to the other in one go.'}`,
      { nextView: why?.apart?.nextView ?? null, recording: why?.name ?? null },
    )
  }
  return from
}

function inDoubt(a: Spot, b: Spot, what: string, { pair, why }: { pair: Part[]; why: string }) {
  const [one, other] = pair.map((p) => p.name)
  const nextView = `Walk from what ${one} shows to what ${other} shows in one recording, then correct where they go with ./kumo places align or map-space.`
  return refuse(
    'join_in_doubt',
    `${why}, which is more than their joins allow, so one of them is in the wrong place. The ${what} from ${a.text} to ${b.text} would rest on that, so Kumo gives none. ${nextView} Inside a single recording Kumo still answers.`,
    { nextView, recordings: [one, other] },
  )
}

function middleDoubt({ walls: all, doubted }: Storey, thing: ThingReading) {
  if (thing.inPart) return null
  const trusted = (part: Part) => part === thing.part || !(doubted.includes(part) || doubted.includes(thing.part))
  const walls = all.filter((wall) => wall.readings.some((r) => trusted(r.part)))
  const middle = between(thing.corners[0], thing.corners[2])
  const along = (what: 'width' | 'depth') => {
    const size = thing.size[what]
    if (!size) return thing.standing ? null : 0.05
    if (size.high !== null && !size.atLeast) return ((size.high - size.low) / 2) * (size.atMost ? 1 : 0.7)
    let slack = size.metres - size.low
    let open = 0
    for (const n of what === 'width' ? [1, 3] : [0, 2]) {
      if (thing.sides[n] === 'observed' || thing.wallSides.includes(n)) continue
      open++
      const side = between(thing.corners[n], thing.corners[(n + 1) % 4])
      const out = less(side, middle)
      const long = Math.hypot(...out) || 1
      const far: Flat = [side[0] + (out[0] / long) * 0.6, side[1] + (out[1] / long) * 0.6]
      const room = walls.flatMap((wall) => {
        const reach = dot(far, wall.normal) - wall.offset
        const near = dot(side, wall.normal) - wall.offset
        const ends: [Flat, Flat] = [point(wall, wall.low.at), point(wall, wall.high.at)]
        return near > -0.1 && reach < 0 && crosses(middle, far, ...ends) ? [(Math.max(0, near) * 0.6) / (near - reach)] : []
      })
      if (!room.length) return null
      slack += Math.min(...room) / 2
    }
    return open ? slack : null
  }
  const [width, depth] = [along('width'), along('depth')]
  return width === null || depth === null ? null : Math.hypot(width, depth)
}

export function distanceBetween(home: Home, a: Spot, b: Spot) {
  const one = a.thing
  const other = b.thing
  if (!one || !other) return null
  requireJoined(home, a, b, 'distance')
  const doubt = doubtBetween(a.storey, [...new Set([one.part, other.part])])
  if (doubt) throw inDoubt(a, b, 'distance', doubt)
  const [from, to] = [one, other].map((t) => between(t.corners[0], t.corners[2]))
  const metres = gap(from, to)
  const own = [middleDoubt(a.storey, one), middleDoubt(b.storey, other)]
  const joined = one.part !== other.part
  const centre = (part: Part, [x, z]: Flat): XYZ => [x, floorOf(part), z]
  const joins = joinErrors(joined ? [errorBetween(home, one.part, other.part, centre(one.part, from), centre(other.part, to))] : [])
  const unknown = joins.metres === null
  const joinError = joins.metres ?? 0
  const spare = Math.hypot(...own.map((d) => d ?? 0), 0.02 * metres) + joinError
  const partly = [one, other].filter((_, n) => own[n] === null).map((t) => nameOf(t.part, t.id))
  const [low, high] = unknown || partly.length ? [null, null] : [Math.max(0, metres - spare), metres + spare]
  const caution = cautionFor(a.storey, [...new Set([one.part, other.part])])
  const why = [
    ...(unknown ? [unknownError] : []),
    ...(partly.length ? [`to the middle of the part that was seen of ${partly.join(' and ')}, which may go further`] : []),
  ]
  return {
    metres: round(metres),
    low: low === null ? null : round(low),
    high: high === null ? null : round(high),
    say:
      low === null || high === null
        ? `about ${metres.toFixed(2)} m, ${why.join(', and ')}${caution ? `. ${caution}` : ''}`
        : `${metres.toFixed(2)} m, likely ${low.toFixed(2)} to ${high.toFixed(2)} m${caution ? `. ${caution}` : ''}`,
    measures: `Straight and level, from the middle of ${nameOf(one.part, one.id)} to the middle of ${nameOf(other.part, other.id)}`,
    from: flat(from),
    to: flat(to),
    readIn: [...new Set([one.part.name, other.part.name])],
    acrossJoin: joined,
    joinErrorMetres: unknown ? null : round(joinError),
    ...joins.evidence,
    ...(partly.length ? { seenOnlyInPart: partly } : {}),
  }
}

type Walk = {
  space: Storey
  open: Uint8Array
  far: Float32Array
  wide: Uint8Array
  room: Float32Array
  widePaths: Map<string, Flat[]>
}

const walks = new WeakMap<Storey, Walk>()

function walkable(space: Storey): Walk {
  const known = walks.get(space)
  if (known) return known
  const { grid, floorBy, blocked } = space
  const open = new Uint8Array(grid.state.length)
  let edge: number[] = []
  const reached = new Int16Array(open.length).fill(-1)
  for (let k = 0; k < open.length; k++)
    if (floorBy[k] && !blocked[k]) {
      open[k] = 2
      reached[k] = 0
      edge.push(k)
    }
  const paths = space.parts.map(pathOf)
  const looked = new Int8Array(open.length)
  const isLooked = (k: number) => {
    if (looked[k]) return looked[k] > 0
    const spot = centreOf(grid, k)
    const inOpening = space.openings.some((o) => isOpen(o) && gap(spot, nearestOn(o.ends, spot)) < 0.3)
    const passed = () =>
      paths.some((path) =>
        path.some(
          (at) => Math.abs(at[0] - spot[0]) < 0.3 && Math.abs(at[1] - spot[1]) < 0.3 && gap(at, spot) < 0.3,
        ),
      )
    const seen = () =>
      space.parts.some((part) => {
        const { met, through } = sight(part, spot, [0.4, 0.8, 1.2])
        return through > 0 && !met
      })
    const underDoor = space.leaves.some(({ ends }) => gap(spot, nearestOn(ends, spot)) < 0.1)
    looked[k] = inOpening || underDoor || passed() || seen() ? 1 : -1
    return looked[k] > 0
  }
  for (let n = 1; n <= settings.bridge; n++) {
    const next: number[] = []
    for (const k of edge)
      for (const { to, mark } of steps(space, k))
        if (
          mark !== wallMark &&
          reached[to] < 0 &&
          !blocked[to] &&
          grid.state[to] !== cellState.covered &&
          isLooked(to)
        ) {
          reached[to] = n
          open[to] = 1
          next.push(to)
        }
    edge = next
  }
  const room = clearanceOf(space, (k) => !blocked[k] && grid.state[k] !== cellState.covered)
  const half = settings.person / 2
  const wide = Uint8Array.from(room, (cells, k) => Number(open[k] > 0 && cells >= half / planCell - 0.5))
  for (const k of bodyCells(grid, space.parts)) if (open[k]) wide[k] = 1
  const walk = {
    space,
    open,
    far: clearanceOf(space, (k) => open[k] > 0),
    wide,
    room,
    widePaths: new Map<string, Flat[]>(),
  }
  walks.set(space, walk)
  return walk
}

function footprint() {
  const half = settings.person / 2
  const offsets: Flat[] = []
  for (let x = -half; x <= half; x += planCell)
    for (let z = -half; z <= half; z += planCell) if (Math.hypot(x, z) < half) offsets.push([x, z])
  return offsets
}

const footprintOffsets = footprint()

function bodyCells(grid: Grid, parts: Part[]) {
  const cells = new Set<number>()
  for (const part of parts) {
    const path = pathOf(part)
    for (const [n, at] of path.entries()) {
      const last = n && continuous(part.source.eyes, n) ? path[n - 1] : at
      const count = Math.ceil(gap(last, at) / planCell) + 1
      for (let i = 0; i < count; i++) {
        const [a, b] = between(at, last, i / count)
        for (const [x, z] of footprintOffsets) cells.add(cellAt(grid, [a + x, b + z]))
      }
    }
  }
  return cells
}

function footing({ space, open, wide }: Walk, from: number[]) {
  const met = new Set(from)
  let edge = from
  let left = edge.some((k) => wide[k]) ? 0 : 2
  let reached = left === 0
  for (let n = 0; n < 1 / planCell && left && edge.length; n++) {
    edge = edge.flatMap((k) =>
      steps(space, k).flatMap(({ to, mark }) => {
        if (mark === wallMark || !open[to] || met.has(to)) return []
        met.add(to)
        return [to]
      }),
    )
    reached ||= edge.some((k) => wide[k])
    if (reached) left--
  }
  return reached ? met : null
}

function findWidePath(walk: Walk, starts: number[], goals: number[], dear?: (k: number) => boolean) {
  const [first, last] = [footing(walk, starts), footing(walk, goals)]
  if (!first || !last) return null
  return findPath(walk, starts, goals, (k) => walk.wide[k] > 0 || first.has(k) || last.has(k), dear).path
}

function findPath({ space, open, far }: Walk, starts: number[], goals: number[], fits: (k: number) => boolean = () => true, dear: (k: number) => boolean = () => false) {
  const { columns } = space.grid
  const wanted = new Set(goals)
  const cost = new Float64Array(open.length).fill(Infinity)
  const from = new Int32Array(open.length).fill(-1)
  const heap: [number, number][] = []
  const push = (entry: [number, number]) => {
    heap.push(entry)
    for (let i = heap.length - 1; i; ) {
      const up = (i - 1) >> 1
      if (heap[up][0] <= heap[i][0]) break
      ;[heap[up], heap[i]] = [heap[i], heap[up]]
      i = up
    }
  }
  const pop = () => {
    const top = heap[0]
    const last = heap.pop() as [number, number]
    if (heap.length) {
      heap[0] = last
      for (let i = 0; ; ) {
        let least = i
        for (const c of [2 * i + 1, 2 * i + 2]) if (c < heap.length && heap[c][0] < heap[least][0]) least = c
        if (least === i) break
        ;[heap[least], heap[i]] = [heap[i], heap[least]]
        i = least
      }
    }
    return top
  }
  const clear = settings.clearance / planCell
  const weight = (k: number) =>
    (dear(k) ? 100 : open[k] === 2 ? 1 : unknownCost) + nearCost * Math.max(0, (clear - far[k]) / clear)
  for (const start of starts) {
    cost[start] = 0
    push([0, start])
  }
  let goal = -1
  while (heap.length) {
    const [total, k] = pop()
    if (total > cost[k]) continue
    if (wanted.has(k)) {
      goal = k
      break
    }
    const here = weight(k)
    const visit = (to: number, length = 1) => {
      if (!open[to] || !fits(to)) return false
      const next = total + (length * (here + weight(to))) / 2
      if (next < cost[to] - 1e-9) {
        cost[to] = next
        from[to] = k
        push([next, to])
      }
      return true
    }
    const { right, down } = space
    const x = k % columns
    const east = x + 1 < columns && right[k] !== wallMark && visit(k + 1)
    const west = x > 0 && right[k - 1] !== wallMark && visit(k - 1)
    const south = k + columns < open.length && down[k] !== wallMark && visit(k + columns)
    const north = k >= columns && down[k - columns] !== wallMark && visit(k - columns)
    if (east && south && down[k + 1] !== wallMark && right[k + columns] !== wallMark)
      visit(k + 1 + columns, Math.SQRT2)
    if (east && north && down[k + 1 - columns] !== wallMark && right[k - columns] !== wallMark)
      visit(k + 1 - columns, Math.SQRT2)
    if (west && south && down[k - 1] !== wallMark && right[k + columns - 1] !== wallMark)
      visit(k - 1 + columns, Math.SQRT2)
    if (west && north && down[k - 1 - columns] !== wallMark && right[k - columns - 1] !== wallMark)
      visit(k - 1 - columns, Math.SQRT2)
  }
  if (goal < 0) return { path: null, cost }
  const path: number[] = []
  for (let k = goal; k >= 0; k = from[k]) path.push(k)
  return { path: path.reverse(), cost }
}

const routeHeights = [0.3, 0.5, 0.7, 0.9]
const flank = 0.1
const turnReach = settings.stride + flank

function sideOfPath(from: Flat, to: Flat, length: number): Flat {
  return [((from[1] - to[1]) / length) * flank, ((to[0] - from[0]) / length) * flank]
}

function blocksPath(seen: ReturnType<typeof sight>[], least: number, centre = false) {
  return (
    seen.some(({ met }) => met >= least) &&
    (centre || !seen.some(({ met, through }) => !met && through >= least))
  )
}

function besideLeaf(leaves: Leaf[], spot: Flat) {
  return leaves.some(({ ends }) => gap(spot, nearestOn(ends, spot)) < 0.12)
}

function isSolidAt({ parts, leaves }: Storey, spot: Flat, heights: number[], least: number) {
  return (
    !besideLeaf(leaves, spot) &&
    blocksPath(
      parts.map((part) => sight(part, spot, heights)),
      least,
    )
  )
}

function surfaceHits(space: Storey, line: Flat[], from: Flat, to: Flat, quick = false) {
  const [first, last] = [line[0], line[line.length - 1]]
  const long = gap(from, to) || 1
  const side = sideOfPath(from, to, long)
  const points = quick ? [from, to, between(from, to)] : sightAlong(from, to)
  const hits: Flat[] = []
  for (const [x, z] of points)
    for (const offset of [0, 1, -1]) {
      const spot: Flat = [x + side[0] * offset, z + side[1] * offset]
      if (gap(spot, first) < 0.15 || gap(spot, last) < 0.15) continue
      if (isSolidAt(space, spot, routeHeights, 2)) {
        hits.push(spot)
        if (quick) return hits
      }
    }
  return hits
}

function surfacesOn(space: Storey, line: Flat[]) {
  return line.slice(1).flatMap((to, n) => surfaceHits(space, line, line[n], to))
}

function floorHit(grid: Grid, a: Flat, b: Flat, blocked: (k: number) => boolean, doors?: [Flat, Flat][]) {
  const hit = (p: Flat) => blocked(cellAt(grid, p)) && (!doors || nearEntrance(doors, p))
  if (hit(a)) return a
  if (hit(b)) return b
  const path = new Segment(a, b)
  path.grid(grid)
  if (doors) for (const ends of doors) path.within(turnReach, ...ends)
  return path.firstHit(hit)
}

function depthHit(space: Storey, line: Flat[], from: Flat, to: Flat, doors?: [Flat, Flat][]) {
  const first = line[0],
    last = line[line.length - 1]
  const length = gap(from, to)
  if (!length) return
  const side = sideOfPath(from, to, length)
  for (const offset of [0, 1, -1]) {
    const shift = ([x, z]: Flat): Flat => [x + offset * side[0], z + offset * side[1]]
    const path = new Segment(shift(from), shift(to))
    path.within(0.15, first)
    path.within(0.15, last)
    for (const { ends } of space.leaves) path.within(0.12, ...ends)
    if (doors) for (const ends of doors) path.within(turnReach, ...ends)
    const votes = space.parts.map((part) => {
      const floor = floorOf(part)
      return routeHeights.map((height) => {
        const local = ([x, z]: Flat) => apply(part.into, x, floor + height, z)
        return path.depth(
          part.source.views,
          local(path.from),
          local(path.to),
          settings.nearestView,
          settings.depthMargin,
        )
      })
    })
    const hit = path.firstHit(
      (p) =>
        gap(p, first) >= 0.15 &&
        gap(p, last) >= 0.15 &&
        (!doors || nearEntrance(doors, p)) &&
        !besideLeaf(space.leaves, p) &&
        blocksPath(votes.map(countSight), 2, offset === 0),
    )
    if (hit) return hit
  }
}

const nearEntrance = (doors: [Flat, Flat][], p: Flat) =>
  doors.some((ends) => gap(p, nearestOn(ends, p)) <= turnReach)

function atTurn({ space, open }: Walk, line: Flat[]) {
  const doors = [...space.visits].flatMap(([n, visit]) => {
    const door = entranceOf(space, n)
    return door && isThrough(line, door) ? [visit.opening.ends] : []
  })
  if (!doors.length) return
  const near = (a: Flat, b: Flat) =>
    doors.some((ends) => {
      const middle = between(...ends)
      return gap(middle, nearestOn([a, b], middle)) <= turnReach + flank + gap(...ends) / 2
    })
  for (let n = 1; n < line.length; n++) {
    const a = line[n - 1],
      b = line[n]
    if (!near(a, b)) continue
    const hit = floorHit(space.grid, a, b, (k) => !open[k], doors) ?? depthHit(space, line, a, b, doors)
    if (hit) return hit
  }
}

function bendsBetween(
  a: Flat,
  b: Flat,
  opening: HomeOpening,
  crossed: (number | null)[],
  pivots: Flat[],
  fits: (p: Flat, q: Flat) => boolean,
) {
  const { wall } = opening
  const side = (p: Flat) => dot(p, wall.normal) - wall.offset
  const sign = Math.sign(side(b))
  const mid = pivots.filter((p) => sign * side(p) > sign * side(a) && sign * side(p) < sign * side(b))
  const nodes = [a, ...mid.sort((p, q) => sign * (side(p) - side(q))), b]
  const last = nodes.length - 1
  const cost = new Float64Array(nodes.length)
  const prev = new Int32Array(nodes.length)
  const links = nodes.map((q, to) => {
    const row = new Float64Array(to).fill(Infinity)
    for (let from = 0; from < to; from++) {
      const p = nodes[from]
      if (sign * (side(q) - side(p)) < planCell / 2) continue
      const at = crossingOf(wall, p, q)
      if (
        at !== null &&
        (at <= opening.from ||
          at >= opening.to ||
          crossed.some((x) => x === null || Math.abs(x - at) > settings.person / 2))
      )
        continue
      row[from] = gap(p, q)
    }
    return row
  })
  let first = 1
  while (first <= last) {
    cost.fill(Infinity, first)
    for (let to = first; to <= last; to++)
      for (let from = 0; from < to; from++) {
        const next = cost[from] + links[to][from] + planCell
        if (next >= cost[to]) continue
        cost[to] = next
        prev[to] = from
      }
    if (cost[last] === Infinity) return
    const bends: Flat[] = []
    first = last + 1
    for (let t = last; t > 0; t = prev[t]) {
      const i = prev[t]
      if (!fits(nodes[i], nodes[t])) {
        links[t][i] = Infinity
        first = t
      }
      if (i) bends.push(nodes[i])
    }
    if (first > last) return bends.reverse()
  }
}

function scannedBend({ space, open, wide }: Walk, line: Flat[], surfaces: Flat[]) {
  const { grid } = space
  for (const [n, visit] of space.visits) {
    const { opening, part, entered, left } = visit
    const { ends, wall } = opening
    const door = entranceOf(space, n)
    if (!door) continue
    const near = (p: Flat) => gap(p, nearestOn(ends, p))
    if (surfaces.some((p) => near(p) > settings.wallThickness)) continue
    let j = line.findIndex((p, i) => i > 0 && crosses(line[i - 1], p, ...ends))
    if (j < 1) continue
    let i = j - 1
    while (i > 0 && near(line[i]) < settings.wallThickness) i--
    while (j < line.length - 1 && near(line[j]) < settings.wallThickness) j++
    const a = line[i],
      b = line[j]
    if (!crosses(a, b, ...ends)) continue
    if (space.doorways.some((d) => d !== door && isThrough(line.slice(i, j + 1), d))) continue
    const path = pathOf(part)
    const { eyes } = part.source
    const pivots: Flat[] = []
    const add = (p: Flat, spacing = planCell / 2) => {
      if (
        near(p) <= settings.wallThickness &&
        wide[cellAt(grid, p)] &&
        !pivots.some((q) => gap(p, q) < spacing)
      )
        pivots.push(p)
    }
    const crossed = [entered, left].map((frame) => {
      const k = eyes.findIndex((eye) => eye.frame === frame)
      if (k < 1 || !continuous(eyes, k)) return null
      for (const step of [-1, 1]) {
        for (let h = step < 0 ? k - 1 : k, d = 0; path[h] && d < 1; h += step) {
          add(flat(path[h]))
          if (!path[h + step] || !continuous(eyes, Math.max(h, h + step))) break
          d += gap(path[h], path[h + step])
        }
      }
      return crossingOf(wall, path[k - 1], path[k])
    })
    if (crossed.some((t) => t === null || t <= opening.from || t >= opening.to)) continue
    const solid = fencesIn(space).concat(
      space.doorways.flatMap((d) => (d === door ? [] : d.openings.map((o) => o.ends))),
    )
    const fits = (a: Flat, b: Flat) => {
      if (solid.some(([p, q]) => crosses(a, b, p, q))) return false
      if (floorHit(grid, a, b, (k) => !open[k] || !wide[k])) return false
      if (surfaceHits(space, line, a, b, true).length) return false
      return !depthHit(space, line, a, b)
    }
    const tested = new Map<Flat, Map<Flat, boolean>>()
    const clear = (from: Flat, to: Flat) => {
      const row = tested.get(from) ?? new Map<Flat, boolean>()
      const before = row.get(to)
      if (before !== undefined) return before
      const ok = fits(from, to)
      row.set(to, ok)
      tested.set(from, row)
      return ok
    }
    const trace = () => bendsBetween(a, b, opening, crossed, pivots, clear)
    let bends = trace()
    if (!bends) {
      const before = pivots.length
      for (const p of pivots.slice()) {
        if (Math.abs(dot(p, wall.normal) - wall.offset) > settings.clearance) continue
        for (const d of [-planCell, planCell, -planCell / 2, planCell / 2]) {
          const q = flat([p[0] + wall.along[0] * d, p[1] + wall.along[1] * d])
          if (!crossed.some((x) => x !== null && Math.abs(dot(q, wall.along) - x) <= settings.person / 2))
            continue
          add(q, planCell / 3)
        }
      }
      if (pivots.length > before) bends = trace()
    }
    if (bends) return [...line.slice(0, i + 1), ...bends, ...line.slice(j)]
  }
}

function findLine(walk: Walk, starts: number[], goals: number[]) {
  const { widePaths } = walk
  if (starts.length + goals.length > 256) return traceLine(walk, starts, goals)
  const key = `${starts.join(',')}/${goals.join(',')}`
  const copy = (line: Flat[]) => line.map(([x, z]): Flat => [x, z])
  const known = widePaths.get(key)
  if (known) return { line: copy(known), squeezed: false, cost: new Float64Array(0), stopped: undefined }
  const found = traceLine(walk, starts, goals)
  if (found.line && !found.squeezed && found.line.length <= 192) {
    if (widePaths.size >= 64) {
      const first = widePaths.keys().next()
      if (!first.done) widePaths.delete(first.value)
    }
    widePaths.set(key, copy(found.line))
  }
  return found
}

function traceLine(walk: Walk, starts: number[], goals: number[]) {
  const { space, open, wide } = walk
  let stopped: BlockedTurn | undefined
  for (let n = 0; n < 40; n++) {
    const path = findWidePath(walk, starts, goals)
    const any = path ? null : findPath(walk, starts, goals)
    const found = path ?? any?.path
    if (!found) return { line: null, squeezed: true, cost: any?.cost ?? new Float64Array(0), stopped }
    const line = straighten(walk, thin(found.map((k) => centreOf(space.grid, k)))).map(flat)
    const surfaces = surfacesOn(space, line)
    if (!surfaces.length && space.visits.size) {
      const hit = atTurn(walk, line)
      if (hit) surfaces.push(hit)
    }
    if (!surfaces.length) return { line, squeezed: !path, cost: new Float64Array(0) }
    const another = path && !n && space.visits.size && scannedBend(walk, line, surfaces)
    if (another && !atTurn(walk, another))
      return { line: another, squeezed: false, cost: new Float64Array(0) }
    if (!stopped && space.visits.size) stopped = blockedTurn(space, line, surfaces)
    for (let k = 0; k < open.length; k++) {
      if (!open[k]) continue
      const at = centreOf(space.grid, k)
      const near = Math.min(...surfaces.map((spot) => gap(spot, at)))
      if (near < 0.13) open[k] = 0
      if (near < settings.person / 2) wide[k] = 0
    }
  }
  return { line: null, squeezed: true, cost: findPath(walk, starts, goals).cost, stopped }
}

const fencesIn = ({ walls, jambs }: Space) =>
  walls
    .flatMap((wall) => wallPieces(wall).map(({ from, to }): [Flat, Flat] => [point(wall, from), point(wall, to)]))
    .concat(jambs)

function straighten({ space, open, far }: Walk, path: Flat[]) {
  const { grid } = space
  const solid = fencesIn(space)
  const need = (a: Flat, b: Flat) => {
    let nearest = Infinity
    let unknown = 0
    const count = Math.max(1, Math.ceil(gap(a, b) / 0.02))
    for (let n = 0; n <= count; n++) {
      const k = cellAt(grid, between(a, b, n / count))
      if (k < 0 || !open[k]) return null
      nearest = Math.min(nearest, far[k])
      unknown += Number(open[k] === 1) * (gap(a, b) / count)
    }
    return { nearest, unknown }
  }
  const legs = path.slice(1).map((p, n) => need(path[n], p) ?? { nearest: 0, unknown: 0 })
  const fits = (i: number, j: number) => {
    const direct = need(path[i], path[j])
    if (!direct) return false
    let [nearest, unknown] = [Infinity, 0]
    for (const leg of legs.slice(i, j)) {
      nearest = Math.min(nearest, leg.nearest)
      unknown += leg.unknown
    }
    if (direct.nearest < Math.min(nearest, settings.closest / planCell)) return false
    if (direct.unknown > unknown + 0.15) return false
    return !solid.some(([a, b]) => crosses(path[i], path[j], a, b))
  }
  const best: { total: number; next: number }[] = path.map(() => ({ total: Infinity, next: -1 }))
  best[path.length - 1] = { total: 0, next: -1 }
  for (let i = path.length - 2; i >= 0; i--)
    for (let j = i + 1; j < path.length; j++) {
      const unknown = need(path[i], path[j])?.unknown ?? 0
      const total = gap(path[i], path[j]) + 0.1 + 0.5 * unknown + best[j].total
      if (total < best[i].total && (j === i + 1 || fits(i, j))) best[i] = { total, next: j }
    }
  const out = [path[0]]
  for (let i = best[0].next; i > 0; i = best[i].next) out.push(path[i])
  return out
}

function thin(path: Flat[]) {
  const out = path.filter((p, n) => {
    if (!n || n === path.length - 1) return true
    return Math.abs(turn(path[n - 1], p, path[n + 1])) > 1e-6
  })
  const most = 160
  if (out.length <= most) return out
  return out.filter((_, n) => n % Math.ceil(out.length / most) === 0 || n === out.length - 1)
}

function onFloor({ space, open, far }: Walk, spot: Spot) {
  const { grid } = space
  const { thing, opening } = spot
  const edge = thing ? spreadOver(thing.corners, 9).concat(thing.corners) : [spot.at]
  const most = thing ? 1 : opening ? 0.6 : 0.3
  const near: { k: number; away: number }[] = []
  const xs = edge.map((p) => p[0]),
    zs = edge.map((p) => p[1])
  const x0 = Math.max(0, Math.floor((Math.min(...xs) - most - grid.x) / planCell))
  const x1 = Math.min(grid.columns - 1, Math.floor((Math.max(...xs) + most - grid.x) / planCell))
  const z0 = Math.max(0, Math.floor((Math.min(...zs) - most - grid.z) / planCell))
  const z1 = Math.min(grid.rows - 1, Math.floor((Math.max(...zs) + most - grid.z) / planCell))
  for (let j = z0; j <= z1; j++)
    for (let i = x0; i <= x1; i++) {
      const k = j * grid.columns + i
      if (open[k] !== 2) continue
      const at = centreOf(grid, k)
      const away = edge.reduce((least, p) => Math.min(least, gap(at, p)), Infinity)
      if (away < most) near.push({ k, away })
    }
  near.sort((p, q) => p.away - q.away || p.k - q.k)
  const unproven = space.walls.flatMap((wall) => wall.openings).filter(
    (o) => o !== opening && o !== opening?.other && isOpen(o) && !o.crossings.size && !o.clear.length,
  )
  const fences = [...fencesIn(space), ...unproven.map((o) => o.ends)]
  const ends = opening ? [opening, ...(opening.other ? [opening.other] : [])].map((o) => between(...o.ends)) : []
  const reaches = ({ k }: { k: number }) => {
    const at = centreOf(grid, k)
    const targets = thing ? [nearestIn(thing.corners, at)] : opening ? ends.map((end) => short(at, end)) : [spot.at]
    if (!targets.some((to) => !fences.some(([a, b]) => crosses(at, to, a, b)))) return false
    return !thing || !isWalledOff(space, thing, at, targets[0])
  }
  const first = near.find(reaches)
  if (!first)
    throw refuse(
      'no_floor_seen',
      `${near.length ? `The only floor seen near ${spot.text} is on the other side of a wall` : `No floor was seen beside ${spot.text}`}, so a route cannot start or end there. Film the floor beside it, or give another place.`,
    )
  if (!thing) return [first.k]
  const beside = near.filter((cell) => cell.away < first.away + 0.3 && reaches(cell))
  const roomy = Math.min(4, beside.reduce((widest, { k }) => Math.max(widest, far[k]), 0))
  return beside.filter(({ k }) => far[k] >= roomy).map(({ k }) => k)
}

function isWalledOff(space: Storey, thing: ThingReading, from: Flat, to: Flat) {
  const { grid } = space
  const top = thing.top - floorOf(thing.part)
  return sightAlong(from, to).some((spot) => {
    if (top < 1 && isSolidAt(space, spot, [top + 0.1, top + 0.18], 1)) return true
    const k = cellAt(grid, spot)
    return gap(spot, to) > 0.3 && grid.state[k] !== cellState.covered && isSolidAt(space, spot, routeHeights, 2)
  })
}

const short = (from: Flat, to: Flat) => between(from, to, Math.max(0, 1 - 0.02 / (gap(from, to) || 1)))

function nearestIn(corners: Flat[], at: Flat): Flat {
  const [wide, deep] = [gap(corners[0], corners[1]), gap(corners[1], corners[2])]
  const inner = grown(corners, -Math.min(settings.within, 0.3 * Math.min(wide, deep)))
  const sides = inner.map((corner, n) => nearestOn([corner, inner[(n + 1) % 4]], at))
  return inside(inner, at) ? at : sides.reduce((a, b) => (gap(a, at) <= gap(b, at) ? a : b))
}

const trustedStoreys = new WeakMap<Storey, Storey[]>()

function moveSpot(spot: Spot, storey: Storey): Spot {
  if (storey === spot.storey) return spot
  const k = cellAt(storey.grid, spot.at)
  const { thing } = spot
  const room = thing
    ? nearestRoom(storey, [...spreadOver(thing.corners, 3), ...thing.corners])
    : k < 0
      ? -1
      : storey.room[k]
  return { ...spot, storey, room }
}

export function routeBetween(home: Home, a: Spot, b: Spot) {
  requireJoined(home, a, b, 'route')
  const { storey } = a
  if (storey !== b.storey || !storey.doubted.length) return routeOver(home, a, b)
  const { parts, doubted } = storey
  const trusted = parts.filter((part) => !doubted.includes(part))
  const sets = [...(trusted.length ? [trusted] : []), ...doubted.map((part) => [part])]
  const built = trustedStoreys.get(storey) ?? sets.map(buildStorey)
  trustedStoreys.set(storey, built)
  const shows = (own: Part[], { shownBy }: Spot) => (shownBy ? own.includes(shownBy) : own === trusted && own.length > 1)
  for (const [n, own] of sets.entries()) {
    if (![a, b].every((spot) => shows(own, spot))) continue
    const part = built[n]
    try {
      const route = routeOver(home, moveSpot(a, part), moveSpot(b, part))
      return { ...route, usedOnly: own.map((p) => p.name) }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
    }
  }
  const doubt = doubtBetween(storey, parts)
  if (doubt) throw inDoubt(a, b, 'route', doubt)
  return routeOver(home, a, b)
}

export const mayBeGlass = 'No continuous camera path confirms a crossing here. It may be glass.'
const isUnwalked = ({ walked, openings }: Doorway) => !walked.length && openings.some((o) => o.kind !== 'window' && isOpen(o))
const isThrough = (line: Flat[], { openings }: Doorway) =>
  line.slice(1).some((to, n) => openings.some((o) => crosses(line[n], to, ...o.ends)))
const walkedOnly = new WeakMap<Storey, Storey>()

function withoutUnwalked(space: Storey): Storey {
  const known = walkedOnly.get(space)
  if (known) return known
  const [right, down] = [space.right.slice(), space.down.slice()]
  const ends = space.doorways.filter(isUnwalked).flatMap(({ openings }) => openings.map((o) => o.ends))
  for (const [p, q] of ends) fence(space.grid, right, down, p, q, wallMark)
  const without = { ...space, right, down, jambs: [...space.jambs, ...ends] }
  walkedOnly.set(space, without)
  return without
}

function walkedLine(space: Storey, a: Spot, b: Spot, line: Flat[]) {
  if (!space.doorways.some((door) => isUnwalked(door) && isThrough(line, door))) return null
  const walk = forRoute(withoutUnwalked(space))
  try {
    const found = findLine(walk, onFloor(walk, a), onFloor(walk, b))
    return found.line && !found.squeezed ? found.line : null
  } catch (error) {
    if (error instanceof Refusal) return null
    throw error
  }
}

function forRoute(space: Storey) {
  const walk = walkable(space)
  return { ...walk, wide: walk.wide.slice(), open: walk.open.slice() }
}

function routeOver(home: Home, a: Spot, b: Spot) {
  if (a.storey !== b.storey)
    throw refuse(
      'no_route',
      `${a.text} and ${b.text} are on different storeys, and Kumo does not follow stairs. Ask for a route on one storey.`,
      { nextView: null },
    )
  const walk = walkable(a.storey)
  const start = onFloor(walk, a)
  const end = onFloor(walk, b)
  const tryFrom = (back: boolean) => {
    try {
      return back ? oneWay(home, b, a, end, start, true) : oneWay(home, a, b, start, end, false)
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
      return error
    }
  }
  const outward = tryFrom(false)
  const returning = tryFrom(true)
  if (outward instanceof Refusal) {
    if (returning instanceof Refusal) throw outward
    return returning
  }
  if (returning instanceof Refusal) return outward
  const compare =
    compareRoutes(outward, returning) ||
    a.room - b.room ||
    a.at[0] - b.at[0] ||
    a.at[1] - b.at[1] ||
    (a.text <= b.text ? -1 : 1)
  return compare <= 0 ? outward : returning
}

type Direction = ReturnType<typeof oneWay>

function compareRoutes(a: Direction, b: Direction) {
  const unwalked = (r: Direction) => r.through.filter((d) => !d.walked).length
  const unseen = (r: Direction) => r.unknown.reduce((sum, u) => sum + Math.round(u.metres * 1000), 0)
  return (
    Number(!!a.narrowest) - Number(!!b.narrowest) ||
    (b.narrowest?.metres ?? 0) - (a.narrowest?.metres ?? 0) ||
    unwalked(a) - unwalked(b) ||
    Number(a.high === null) - Number(b.high === null) ||
    unseen(a) - unseen(b) ||
    (a.high ?? a.metres) - (b.high ?? b.metres) ||
    a.metres - b.metres ||
    a.bends - b.bends
  )
}

function oneWay(home: Home, a: Spot, b: Spot, starts: number[], goals: number[], back: boolean) {
  const space = a.storey
  const walk = forRoute(space)
  const { line: shortest, squeezed, cost, stopped } = findLine(walk, starts, goals)
  if (!shortest && stopped) throw passageRefusal(space, stopped)
  if (squeezed) {
    const door = doorInTheWay(walk, a, b, starts, goals)
    if (door) throw door
  }
  if (!shortest) throw noRoute(walk, a, b, cost, goals[0])
  const line = (squeezed ? null : walkedLine(space, a, b, shortest)) ?? shortest
  const legs = line.slice(1).map((to, n) => ({ from: line[n], to }))
  const samples = legs.flatMap(({ from, to }, leg) => {
    const count = Math.max(1, Math.round(gap(from, to) / 0.01))
    return Array.from({ length: count }, (_, n) => {
      const at = between(from, to, (n + 0.5) / count)
      const k = cellAt(space.grid, at)
      return { leg, at, step: gap(from, to) / count, by: k < 0 || space.blocked[k] ? 0 : space.floorBy[k] }
    })
  })
  const metres = legs.reduce((sum, { from, to }) => sum + gap(from, to), 0)
  const narrow = squeezed
    ? narrowestOn(
        walk,
        samples.map(({ at }) => at),
      )
    : null
  const unknown: { from: Flat; to: Flat; metres: number }[] = []
  let open = false
  for (const { at, by, step } of samples) {
    const last = unknown.at(-1)
    if (!by && open && last) {
      last.to = flat(at)
      last.metres += step
    } else if (!by) unknown.push({ from: flat(at), to: flat(at), metres: step })
    open = !by
  }
  const switches = switchesOf(space.parts, samples)
  const joins = joinErrors(
    switches.slice(1).map(({ part, at }, n) =>
      errorBetween(home, switches[n].part, part, [at[0], floorOf(part), at[1]]),
    ),
  )
  const missing = joins.metres === null
  const used = [...new Set(switches.map((s) => s.part))]
  const caution = [cautionFor(space, used), goingRound(space, line[0], line[line.length - 1])]
    .filter(Boolean)
    .join('. ')
  const joinError = joins.metres ?? 0
  const spare = 0.02 * metres + planCell + joinError
  const low = Math.max(0, metres - spare)
  const through = space.doorways
    .map((door, n) => ({ door, n }))
    .filter(({ door }) =>
      legs.some(({ from, to }) => door.openings.some((o) => crosses(from, to, ...o.ends))),
    )
  const passes = through
    .map(({ door }) => {
      const at = samples.findIndex(({ at }) =>
        door.openings.some((o) => gap(at, nearestOn(o.ends, at)) < 0.03),
      )
      return { door, at }
    })
    .sort((p, q) => p.at - q.at)
  if (back) passes.reverse()
  const glass = passes.filter(({ door }) => isUnwalked(door)).map(({ door }) => door.id)
  const carried = passes.filter(({ door }) => passageOf(space, door)).map(({ door }) => door.id)
  const passage = carried.length
    ? `. At ${listed(carried)} the camera passed both ways. The clear width is unknown`
    : ''
  const warned = glass.length ? `. It goes through ${listed(glass)}. ${mayBeGlass}`.replace(/\.$/, '') : ''
  const answer = {
    metres: round(metres),
    low: missing ? null : round(low),
    high: missing ? null : round(metres + spare),
    say: `${metres.toFixed(2)} m along the floor${missing ? `, ${unknownError}` : `, likely ${low.toFixed(2)} to ${(metres + spare).toFixed(2)} m`}${narrow ? `. It is only about ${narrow.metres.toFixed(2)} m wide near ${narrow.at.join(', ')}, which is too narrow to walk through` : ''}${passage}${caution ? `. ${caution}` : ''}${warned}`,
    from: a.text,
    to: b.text,
    line,
    bends: Math.max(0, line.length - 2),
    legs: legs.map(({ from, to }, n) => {
      const own = samples.filter((s) => s.leg === n)
      const seen = own.filter((s) => s.by)
      const by = space.parts.filter((_, bit) => seen.some((s) => s.by & (1 << bit)))
      return {
        from,
        to,
        metres: round(gap(from, to)),
        floorSeenIn: by.map((part) => {
          const bit = 1 << space.parts.indexOf(part)
          const share = seen.filter((s) => s.by & bit).length / Math.max(1, own.length)
          return { recording: part.name, share: round(share, 2) }
        }),
      }
    }),
    through: passes.map(({ door }) => {
      const seen = doorSeen(space, door)
      const recordedPassage = passageOf(space, door)
      return {
        id: door.id,
        ...crossingEvidence(door),
        ...(isUnwalked(door) ? { note: mayBeGlass } : {}),
        ...(recordedPassage
          ? { recordedPassage, note: 'The camera passed both ways. The clear width is unknown.' }
          : {}),
        ...(seen ? { door: seen } : {}),
      }
    }),
    unknown: unknown.map((u) => ({ ...u, metres: round(u.metres) })).filter((u) => u.metres >= 0.02),
    ...(narrow ? { narrowest: narrow } : {}),
    joinErrorMetres: missing ? null : round(joinError),
    ...joins.evidence,
    basis: `Along floor a camera saw, kept about 0.2 m or more from walls and furniture where there is room. A person is taken to need ${settings.person.toFixed(1)} m of width, except where a camera was carried through. It is not a promise that the way is clear at every height.`,
  }
  if (back) {
    answer.from = b.text
    answer.to = a.text
    answer.line.reverse()
    answer.legs.reverse()
    answer.unknown.reverse()
    for (const step of answer.relativeJoins?.reverse() ?? []) {
      const from = step.from
      step.from = step.to
      step.to = from
    }
    for (const leg of [...answer.legs, ...answer.unknown]) {
      const start = leg.from
      leg.from = leg.to
      leg.to = start
    }
  }
  return answer
}

export type HomeRoute = Direction & { usedOnly?: string[] }

function nearestOn([a, b]: [Flat, Flat], p: Flat): Flat {
  const long = gap(a, b) || 1
  const t = dot(less(p, a), less(b, a)) / long ** 2
  return between(a, b, Math.min(1, Math.max(0, t)))
}

function switchesOf(parts: Part[], samples: { by: number; at: Flat }[]) {
  const out: { part: Part; at: Flat }[] = []
  for (let at = 0; at < samples.length; ) {
    let best = { part: parts[0], end: at }
    for (const [bit, part] of parts.entries()) {
      let end = at
      while (end < samples.length && (!samples[end].by || samples[end].by & (1 << bit))) end++
      if (end > best.end) best = { part, end }
    }
    out.push({ part: best.part, at: samples[at].at })
    at = Math.max(best.end, at + 1)
  }
  return out
}

function narrowestOn({ space, room, wide }: Walk, line: Flat[]) {
  const spots = line.flatMap((at) => {
    const k = cellAt(space.grid, at)
    return k < 0 || wide[k] ? [] : [{ at: flat(at), metres: round(2 * planCell * room[k], 2) }]
  })
  const inner = spots.length > 8 ? spots.slice(4, -4) : spots
  return inner.length ? inner.reduce((a, b) => (b.metres < a.metres ? b : a)) : null
}

type Blocker = { parts: Part[]; ends: [Flat, Flat]; reach: number }

function blockersIn({ maybeDoors, openings }: Storey): Blocker[] {
  return [
    ...maybeDoors.map(({ part, ends }) => ({ parts: [part], ends, reach: 0.12 })),
    ...openings.flatMap((o): Blocker[] => {
      if (o.kind === 'window' || (isOpen(o) && !o.solid.length)) return []
      const seen = [o, ...(o.other ? [o.other] : [])]
      const shut = seen.flatMap((s) => s.shut.map(({ part }) => part))
      const parts = shut.length ? shut : seen.flatMap((s) => s.readings.map((r) => r.part))
      return [{ parts, ends: o.ends, reach: Math.max(0.12, o.other ? depthTo(o.wall, o.other) / 2 + 0.06 : 0.12) }]
    }),
  ]
}

const opened = new WeakMap<Storey, Storey>()

function withoutDoors(space: Storey): Storey {
  const known = opened.get(space)
  if (known) return known
  const blockers = blockersIn(space)
  const { columns } = space.grid
  const near = (at: Flat, spare = 0) => blockers.some(({ ends, reach }) => gap(at, nearestOn(ends, at)) < reach + spare)
  const [right, down, blocked, state] = [space.right.slice(), space.down.slice(), space.blocked.slice(), space.grid.state.slice()]
  for (let k = 0; k < state.length; k++) {
    const [x, z] = centreOf(space.grid, k)
    if (right[k] === wallMark && near([x + planCell / 2, z])) right[k] = 0
    if (k + columns < state.length && down[k] === wallMark && near([x, z + planCell / 2])) down[k] = 0
    if ((blocked[k] || state[k] === cellState.covered) && near([x, z])) {
      blocked[k] = 0
      if (state[k] === cellState.covered) state[k] = cellState.unseen
    }
  }
  const leaves = [
    ...space.leaves,
    ...blockers.map(({ parts, ends }): Leaf => ({ part: parts[0], of: 'thing', id: '', ends, by: null })),
  ]
  const without = { ...space, right, down, blocked, grid: { ...space.grid, state }, leaves }
  opened.set(space, without)
  return without
}

type BlockedTurn = { recordedPassage: NonNullable<ReturnType<typeof walkedEntrance>>; at: Flat }

function blockedTurn(space: Storey, line: Flat[], spots: Flat[]): BlockedTurn | undefined {
  for (const room of space.visits.keys()) {
    const door = entranceOf(space, room)
    if (!door || !isThrough(line, door)) continue
    const at = spots.find((p) =>
      door.openings.some((o) => gap(p, nearestOn(o.ends, p)) <= turnReach),
    )
    if (!at) continue
    const recordedPassage = walkedEntrance(space, room)
    if (recordedPassage) return { recordedPassage, at }
  }
}

function sampleBox(photo: ViewPhoto, pixels: Pixel[]) {
  const { imageWidth, imageHeight, turn, across, down } = photo
  const x = pixels.map(([u]) => u)
  const y = pixels.map(([, v]) => v)
  const [a, b] = toUpright(photo, turn, [
    Math.max(0, Math.floor((Math.min(...x) - 1) / across)),
    Math.max(0, Math.floor((Math.min(...y) - 1) / down)),
  ])
  const [c, d] = toUpright(photo, turn, [
    Math.min(imageWidth - 1, Math.ceil((Math.max(...x) + 1) / across)),
    Math.min(imageHeight - 1, Math.ceil((Math.max(...y) + 1) / down)),
  ])
  return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]
}

function passageRefusal(space: Storey, { recordedPassage, at }: BlockedTurn) {
  const passageViews = space.parts.flatMap((part) => {
    const past = new Map<number, number>()
    const pixels = new Map<number, Pixel[]>()
    const hits: FrameHits = { votes: new Map(), offsets: [], past, pixels }
    for (const height of routeHeights)
      depthVotes(
        part,
        [at[0], floorOf(part) + height, at[1]],
        settings.depthMargin,
        'camera',
        undefined,
        hits,
      )
    const views = part.source.views
      .map(({ frame, photo }) => ({
        frame,
        photo,
        near: hits.votes.get(frame) ?? 0,
        beyond: past.get(frame) ?? 0,
      }))
      .filter((v) => v.photo)
      .filter((v) => v.near >= 2 || v.beyond >= 2)
    const best = views.sort((a, b) => b.near - a.near || b.beyond - a.beyond)[0]
    const picks = best && pixels.get(best.frame)
    if (!best?.photo || !picks?.length) return []
    const box = sampleBox(best.photo, picks)
    return [
      {
        lookCloser: {
          room: part.recordingId,
          frame: best.frame,
          ...(box[2] > box[0] && box[3] > box[1] ? { box } : {}),
        },
        depth: { near: best.near, beyond: best.beyond, sampled: routeHeights.length },
      },
    ]
  })
  const nextView = 'Film the floor and both edges of the doorway in one slow pass.'
  return refuse(
    'no_route',
    `The camera passed ${recordedPassage.opening} both ways, but the floor and depth readings do not show a clear route near ${flat(at).join(', ')}. ${nextView}`,
    { nextView, at: flat(at), recordedPassage, ...(passageViews.length ? { passageViews } : {}) },
  )
}

function doorInTheWay(walk: Walk, a: Spot, b: Spot, starts: number[], goals: number[]) {
  const { space, wide } = walk
  const path = findWidePath(walkable(withoutDoors(space)), starts, goals, (k) => !wide[k])
  if (!path) return null
  const ends = [starts, goals].map((from) => footing(walk, from))
  const shut = path.filter((k) => !wide[k] && !ends.some((cells) => cells?.has(k)))
  const line = (shut.length ? shut : path).map((k) => centreOf(space.grid, k))
  const met = blockersIn(space).flatMap(({ parts, ends }) => {
    const by = line.find((spot) => gap(spot, nearestOn(ends, spot)) < settings.person / 2)
    return by ? [{ parts, at: nearestOn(ends, by) }] : []
  })
  if (!met.length) return null
  const { at } = met[0]
  const stopped = blockedTurn(space, path.map((k) => centreOf(space.grid, k)), [at])
  if (stopped) return passageRefusal(space, stopped)
  const names = space.parts.filter((part) => met.some(({ parts }) => parts.includes(part))).map(({ name }) => name)
  const nextView = 'Open it and walk through while recording.'
  return refuse(
    'door_in_the_way',
    `A door, or something like one, stood in the way near ${flat(at).join(', ')} in ${listed(names)}, and left less than the ${settings.person.toFixed(1)} m a person needs. No recording shows the way open, so there is no route from ${a.text} to ${b.text}. ${nextView}`,
    { nextView, at: flat(at), recordings: names, neededMetres: settings.person },
  )
}

function noRoute({ space, open }: Walk, a: Spot, b: Spot, cost: Float64Array, goal: number) {
  const { grid } = space
  const other = new Uint8Array(open.length)
  const queue = [goal]
  other[goal] = 1
  for (let k = queue.pop(); k !== undefined; k = queue.pop())
    for (const { to, mark } of steps(space, k))
      if (mark !== wallMark && open[to] && !other[to]) {
        other[to] = 1
        queue.push(to)
      }
  const reached = [...cost.keys()].filter((k) => Number.isFinite(cost[k]) && open[k] === 2)
  const wanted = [...other.keys()].filter((k) => other[k] && open[k] === 2)
  let nearest = { metres: Infinity, at: a.at }
  for (const k of reached.filter((_, n) => n % 3 === 0)) {
    const here = centreOf(grid, k)
    for (const j of wanted.filter((_, n) => n % 3 === 0)) {
      const there = centreOf(grid, j)
      const metres = gap(here, there)
      if (metres < nearest.metres) nearest = { metres, at: between(here, there) }
    }
  }
  const glass = goingRound(space, a.at, b.at)
  const nextView = `Walk from ${a.text} to ${b.text} in one recording with the phone tipped down, so the floor and every doorway on the way are filmed.`
  return refuse(
    'no_route',
    `No floor that was seen joins ${a.text} to ${b.text}, so Kumo will not draw a route. The floor seen from each side comes closest near ${flat(nearest.at).join(', ')}, ${nearest.metres.toFixed(1)} m apart. ${glass ? `${glass}. ` : ''}${nextView}`,
    { nextView, nearest: { at: flat(nearest.at), metres: round(nearest.metres, 2) } },
  )
}

export type BetterView = {
  number: number
  at: Flat[]
  group: number
  storey: number
  why: string
  film: string
  recordingId?: string
}

function blobs({ grid, room, parts, floorBy }: Storey) {
  const met = new Uint8Array(room.length)
  const out: { room: number; metres: number; at: Flat }[] = []
  if (!parts.length) return out
  for (let k = 0; k < room.length; k++) {
    if (met[k] || room[k] < 0 || grid.state[k] !== cellState.unseen || floorBy[k]) continue
    const cells: number[] = []
    const queue = [k]
    met[k] = 1
    for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
      cells.push(at)
      for (const to of [at + 1, at - 1, at + grid.columns, at - grid.columns])
        if (!met[to] && room[to] === room[k] && grid.state[to] === cellState.unseen) {
          met[to] = 1
          queue.push(to)
        }
    }
    const centre = [0, 1].map((n) => cells.reduce((sum, c) => sum + centreOf(grid, c)[n], 0) / cells.length) as Flat
    const middle = cells.reduce((a, b) => (gap(centreOf(grid, a), centre) <= gap(centreOf(grid, b), centre) ? a : b))
    out.push({ room: room[k], metres: cells.length * planCell ** 2, at: centreOf(grid, middle) })
  }
  return out.sort((a, b) => b.metres - a.metres)
}

export function betterViews(home: Home): BetterView[] {
  const views: Omit<BetterView, 'number'>[] = []
  const title = (room: HomeRoom) => `Room ${room.number}`
  for (const [group, { storeys }] of home.groups.entries()) {
    const parts = storeys.flatMap((s) => s.parts)
    const floors = storeys.map(({ parts }) => {
      const measured = parts.filter((p) => storeyBasis(p.source) === 'floor')
      const heights = (measured.length ? measured : parts.filter((p) => storeyBasis(p.source) === 'camera'))
        .map(floorOf)
        .sort((a, b) => a - b)
      return heights[(heights.length - 1) >> 1] ?? Infinity
    })
    const floorAt = (y: number) => {
      let index = -1
      for (const [n, height] of floors.entries()) {
        if (y < height - settings.sameLevel || y > height + settings.overhead) continue
        if (index !== -1) return -1
        index = n
      }
      return index
    }
    for (const join of home.joins) {
      const storey = storeys.findIndex((s) => s.parts.some((p) => p.recordingId === join.recordingId))
      if (storey < 0) continue
      if (join.apart?.nextView) {
        const room = storeys[storey].rooms[0]
        const look = lookedAt(home, join.apart)
        views.push({
          group,
          storey,
          at: room ? [room.middle] : [],
          why: `${join.name} is not joined to ${join.apart.from}.`,
          film: `${join.apart.nextView}${look?.say ? ` ${look.say}` : ''}`,
        })
      }
      const gap = join.found?.walk?.localGap
      if (!gap) continue
      const part = parts.find((p) => p.recordingId === join.recordingId)
      const other = parts.find((p) => p.recordingId === join.found?.to)
      if (!part || !other) continue
      const [x, y, z] = apply(part.placement.transform, ...gap.from.at)
      const level = floorAt(y)
      if (level < 0 || level !== floorAt(apply(other.placement.transform, ...gap.to.at)[1])) continue
      if (cellAt(storeys[level].grid, [x, z]) < 0) continue
      views.push({
        group,
        storey: level,
        recordingId: join.recordingId,
        at: [[x, z]],
        why: `The walks put nearby details about ${Math.round(100 * gap.metres)} cm apart.`,
        film: 'Measure here or film this spot and a fixed corner in one pass.',
      })
    }
  }
  for (const [group, { storeys }] of home.groups.entries())
    for (const [index, storey] of storeys.entries()) {
      for (const { rooms, openings, walked } of storey.doorways) {
        const known = rooms.filter((n) => n >= 0)
        if (known.length !== 1 || (openings[0].kind === 'door' && walked.length)) continue
        const { kind, ends } = openings[0]
        views.push({
          group,
          storey: index,
          at: [between(...ends)],
          why: `What is past this ${kind === 'door' ? 'door' : 'opening'} in ${title(storey.rooms[known[0]])} was never recorded.`,
          film: 'Walk through it while recording, starting a few steps before it.',
        })
      }
      for (const blob of blobs(storey).filter((b) => b.metres >= 0.4)) {
        const near = storey.things
          .filter((t) => t.standing && t.room === blob.room)
          .map((t) => ({ t, away: Math.min(...spreadOver(t.corners, 5).map((p) => gap(p, blob.at))) }))
          .sort((a, b) => a.away - b.away)[0]
        const beside = near && near.away < 1 ? ` beside the ${near.t.kind}` : ''
        views.push({
          group,
          storey: index,
          at: [blob.at],
          why: `About ${blob.metres.toFixed(1)} m² of floor in ${title(storey.rooms[blob.room])} was never seen${beside}.`,
          film: `Film down at it from another side${beside ? `, over or past the ${near.t.kind}` : ''}.`,
        })
      }
      const ends = storey.rooms.map((): Flat[] => [])
      for (const wall of storey.walls)
        for (const end of [wall.low, wall.high])
          if (end.is === 'open') ends[wallRoom(storey, wall)]?.push(point(wall, end.at))
      for (const [n, at] of ends.entries())
        if (at.length)
          views.push({
            group,
            storey: index,
            at,
            why: `The scan stops partway along ${at.length === 1 ? 'a wall' : 'the walls'} of ${title(storey.rooms[n])}${at.length === 1 ? '' : ` at ${at.length} ends`}.`,
            film: `Follow ${at.length === 1 ? 'that wall to its corner' : 'each one to its corner'}.`,
          })
    }
  return views.slice(0, 8).map((view, n) => ({ number: n + 1, ...view }))
}

function lookInside(storey: Storey, n: number) {
  const { grid, floorBy, room, rooms, parts } = storey
  const seen = parts.map((_, bit) => floorBy.reduce((sum, by, k) => sum + Number(room[k] === n && (by & (1 << bit)) !== 0), 0))
  const part = parts[seen.indexOf(Math.max(...seen))]
  const { middle } = rooms[n]
  const y = apply(part.placement.transform, 0, part.ground, 0)[1]
  const target = apply(part.into, middle[0], y + 0.8, middle[1])
  const eyes = part.source.eyes
    .map(({ frame, at }) => ({ frame, at, on: onto(part, [at[0], at[2]], at[1]) }))
    .filter(({ on }) => {
      const k = cellAt(grid, on)
      return k >= 0 && room[k] === n
    })
    .sort((a, b) => gap(b.on, middle) - gap(a.on, middle))
  const eye = eyes.find((e) => gap(e.on, middle) < 4)
  const tidy = (at: number[]) => at.map((v) => round(v, 2))
  return {
    drawPlan: { room: part.recordingId },
    viewRoom: eye
      ? { room: part.recordingId, eye: tidy(eye.at), target: tidy(target), fov: 80 }
      : { room: part.recordingId, preset: 'top' },
  }
}

const endWords = { corner: 'corner', edge: 'end', open: 'scan stops', crossing: 'may go on' }

function checkedSay({ residual: { heldOut }, walls, walk }: Alignment) {
  const { places, found, medianMetres, worstMetres } = heldOut
  if (walk && medianMetres !== null) {
    const gap = walk.localGap
    const pass = walk.pass ? `The room pass matches ${walk.pass.heldOut.landmarks} details on separate images. ` : ''
    const nearby = gap
      ? ` A cluster of ${gap.landmarks} features differs by about ${Math.round(100 * gap.metres)} cm. Check frame ${gap.from.frame} here and ${gap.to.frame} in the other walk before relying on this area.`
      : ''
    const review = walk.local.gapView
      ? ` Compare the same area in ${walk.local.gapView}. The home keeps its whole-walk placement.`
      : ''
    return `${pass}Held-out depth agrees in ${walk.regions} regions. The median gap on matching surfaces is ${Math.round(medianMetres * 1000)} mm, with 90% within ${Math.ceil(walk.p90Metres * 1000)} mm.${nearby}${review}`
  }
  const checked =
    medianMetres === null || worstMetres === null
      ? 'No place could be kept out of the fit to check it.'
      : `Checked at ${places} places kept out of the fit, of which ${found} fitted, ${Math.round(medianMetres * 1000)} mm off in the middle and ${Math.round(worstMetres * 1000)} mm at worst.`
  const left = walls?.notCompared ?? []
  return left.length ? `${checked} The ${left.join(' and the ')} could not be compared.` : checked
}

export function describeHome(home: Home, photos = new Map<Doorway, Approach>()) {
  const { groups, joins } = home
  const views = betterViews(home)
  const parts = groups.flatMap((g, index) =>
    g.storeys.flatMap((s, n) => s.parts.map((part) => {
      const basis = storeyBasis(part.source)
      return {
        recordingId: part.recordingId,
        revisit: part.source.revisit,
        group: index + 1,
        placement: {
          transform: part.placement.transform,
          uncertainty: part.placement.uncertainty,
          storey: n + 1,
          storeyBasis: basis,
          floorMetres: basis === 'floor' ? round(floorOf(part)) : null,
        },
      }
    })),
  )
  return {
    kind: 'home' as const,
    units: 'metres' as const,
    joins: joins.map(({ recordingId, name, how, to, found, evidence, stale, apart }) => {
      const doubt = found?.uncertainty
      const placed = parts.find((part) => part.recordingId === recordingId)
      return {
        recording: name,
        recordingId,
        group: placed?.group ?? 0,
        placement: placed?.placement,
        ...(placed?.revisit ? {
          revisit: placed.revisit,
          showRevisit: { room: recordingId, view: placed.revisit.id },
        } : {}),
        join: apart ? 'refused' : how === 'frame' ? 'sets the frame' : how,
        ...(to ? { to } : {}),
        ...(found && doubt
          ? {
              heldOutResidual: found.residual.heldOut,
              method: found.method,
              frames: found.frames,
              walls: found.walls,
              ...(found.walk ? { walk: found.walk, conflictShare: found.conflictShare, runnerUp: found.runnerUp } : {}),
              ...(found.walk?.local.views.length ? {
                showOverlap: {
                  from: found.from,
                  to: found.to,
                  view: found.walk.local.gapView ?? found.walk.local.views[0].id,
                },
              } : {}),
              say: `${checkedSay(found)} Estimated error at the shared part is ${doubt.metresAtPivot.toFixed(2)} m and ${doubt.degrees.toFixed(1)} degrees.`,
            }
          : {}),
        ...(found && (found.disagreeing.length || found.moved.length) ? { contradictions: contradictionsOf(home, name, to, found) } : {}),
        ...(evidence ? { evidence } : {}),
        ...unreadIn(home, recordingId),
        ...(groups.some((g) => g.storeys[0]?.parts[0]?.name === name) ? {} : doubtsOf(home, name)),
        ...(stale ? { stale: { ...stale, message: `Its saved join rests on ${stale.against}, which was corrected, so it was not used.` } } : {}),
        ...(apart ? { refused: { ...apart, ...(apart.look ? { look: lookedAt(home, apart) } : {}) } } : {}),
      }
    }),
    groups: groups.map(({ frame, storeys }, n) => ({
      group: n + 1,
      frame: frame === 'place' ? 'the place' : `the recording ${storeys.flatMap((s) => s.parts).sort((a, b) => a.index - b.index)[0].name}`,
      storeys: storeys.map((storey) => describeStorey(storey, photos)),
    })),
    betterViews: views.map(({ at, group, storey, ...rest }) => ({
      ...rest,
      group: group + 1,
      storey: storey + 1,
      at: at.map(flat),
    })),
  }
}

function unreadIn({ groups }: Home, recordingId: string) {
  const part = groups.flatMap((g) => g.storeys.flatMap((s) => s.parts)).find((p) => p.recordingId === recordingId)
  const notes = (part?.source.plan.issues ?? []).filter(({ code }) => /^damaged_/.test(code))
  return notes.length ? { notLoaded: notes.map(({ message }) => `${message} A wall or a thing may be missing there.`) } : {}
}

function lookedAt({ groups }: Home, { look, from }: Refused & { from: string }) {
  if (!look) return null
  const storey = groups.flatMap((g) => g.storeys).find((s) => s.parts.some((p) => p.name === from))
  const part = storey?.parts.find((p) => p.name === from)
  if (!storey || !part) return null
  const at = move(part.placement.transform, look.at)
  const spot: Flat = [at[0], at[2]]
  const [near] = storey.things
    .map((thing) => ({ thing, away: Math.min(...spreadOver(thing.corners, 7).map((p) => gap(p, spot))) }))
    .filter(({ thing, away }) => away < 0.3 && at[1] < thing.top + 0.15 && at[1] > thing.bottom - 0.3)
    .sort((a, b) => a.away - b.away)
  return {
    recording: from,
    frame: look.frame,
    at: at.map((v) => round(v, 2)),
    ...(near ? { thing: near.thing.id, say: `It is part of the ${near.thing.kind}, ${near.thing.id}.` } : {}),
  }
}

function doubtsOf({ groups }: Home, name: string) {
  const walls = groups.flatMap((g) => g.storeys.flatMap((s) => s.walls))
  const about = (key: 'missing' | 'shifted') =>
    walls
      .flatMap(({ readings, [key]: list }) =>
        list
          .filter((item) => !('asDoor' in item && item.asDoor))
          .filter(({ beyond, metres }) => beyond || key === 'missing' || metres > settings.noted)
          .map(({ part, metres }) => ({ metres, by: part.name, of: readings[0].part.name })),
      )
      .filter(({ by, of }) => by === name || of === name)
      .sort((a, b) => b.metres - a.metres)[0]
  const [through, corner] = [about('missing'), about('shifted')]
  if (!through && !corner) return {}
  const why = [
    ...(through ? [`${through.by} looked straight through ${through.metres.toFixed(1)} m of a wall ${through.of} saw.`] : []),
    ...(corner ? [`${corner.by} puts a corner ${corner.metres.toFixed(2)} m from where ${corner.of} puts it.`] : []),
  ]
  return {
    warning: `${why.join(' ')} Treat this join as unproven until one distance across it is checked with a tape.`,
  }
}

function contradictionsOf(
  { groups }: Home,
  name: string,
  to: string | null,
  { disagreeing, moved, walk }: Alignment,
) {
  const target = groups.flatMap((g) => g.storeys.flatMap((s) => s.parts)).find((p) => p.name === to)
  const placed = (at: number[]) =>
    (target ? move(target.placement.transform, at) : at).map((v) => round(v, 2))
  const seen = (seenIn: 'from' | 'to') => (seenIn === 'from' ? name : to)
  const count = walk ? walk.from.contradicted + walk.to.contradicted : disagreeing.length
  return {
    say: [
      ...(count
        ? [
            walk
              ? `Of the held-out depth patches, ${count} fall in space the other recording saw through. The points below are examples.`
              : `At ${count} place${count === 1 ? '' : 's'} one of the two saw a surface where the other saw something else or looked straight through.`,
          ]
        : []),
      ...(moved.length ? ['Some things seem to have moved a little between the two.'] : []),
    ].join(' '),
    places: disagreeing.slice(0, 6).map(({ at, seenIn }) => ({ at: placed(at), onlyIn: seen(seenIn) })),
    ...(moved.length
      ? { moved: moved.slice(0, 6).map(({ at, metres, seenIn }) => ({ at: placed(at), metres, as: seen(seenIn) })) }
      : {}),
  }
}

function crossingReadings({ openings }: Doorway) {
  return openings.flatMap((o) =>
    o.readings.flatMap(({ id, part, width, kind }) => {
      if (!width || id !== width.of) return []
      return [{ id: nameOf(part, id), recordingId: part.recordingId, kind, say: say(width), how: width.how }]
    }),
  )
}

function entranceOf(storey: Storey, n: number) {
  const visit = storey.visits.get(n)
  if (!visit || storey.doubted.includes(visit.part)) return
  return storey.doorways.find(
    (d) =>
      d.openings.includes(visit.opening) && d.rooms.includes(n) && d.rooms.some((r) => r >= 0 && r !== n),
  )
}

function walkedEntrance(storey: Storey, n: number) {
  const visit = storey.visits.get(n)
  const door = entranceOf(storey, n)
  if (!visit || !door) return
  const room = visit.part.recordingId
  return {
    opening: door.id,
    recordingId: room,
    enteredAtFrame: visit.entered,
    leftAtFrame: visit.left,
    lookCloser: { room, frame: visit.inside },
  }
}

function passageOf(storey: Storey, door: Doorway) {
  for (const n of door.rooms) {
    const entry = walkedEntrance(storey, n)
    if (entry?.opening === door.id) return entry
  }
}

function describeStorey(storey: Storey, photos: Map<Doorway, Approach>) {
  const { rooms, things, walls, doorways, levels, disagreements, parts } = storey
  const names = (list: Part[]) => list.map((p) => p.name)
  const roomId = (n: number) => rooms[n]?.id ?? null
  const faced = walls.map((wall) => roomsFaced(storey, wall))
  const told = new Set<HomeWall>()
  return {
    recordings: names(parts),
    floors: levels.filter((l) => l.cells).map(({ id, y, parts: own }) => ({ id, height: y, seenIn: names(own) })),
    rooms: rooms
      .map((room, n) => ({
        id: room.id,
        name: `Room ${room.number}`,
        floor: levels[room.level]?.id ?? null,
        seenIn: names(room.parts),
        walkedEntrance: walkedEntrance(storey, n),
        say: `${room.floor.toFixed(1)} m² of floor seen${room.unseen >= 0.1 ? `, about ${room.unseen.toFixed(1)} m² between things not seen` : ''}`,
        middle: flat(room.middle),
        walls: walls
          .map((wall, w) => ({ wall, here: faced[w].get(n) ?? 0 }))
          .filter(({ wall, here }, w) => here > 0.4 || (here > 0 && faced[w].size === 1) || (!faced[w].size && wallRoom(storey, wall) === n))
          .map(({ wall, here }) => {
            const size = wallLength(wall, storey)
            const others = [...(faced[walls.indexOf(wall)] ?? [])].some(([r, m]) => r !== n && m > 0.4)
            const inThisRoom = `about ${here.toFixed(1)} m`
            if (told.has(wall)) return { id: wall.id, say: say(size), inThisRoom }
            told.add(wall)
            return {
              id: wall.id,
              say: say(size),
              ends: [wall.low, wall.high].map((e) => endWords[e.is]),
              seenIn: [...new Set(wall.readings.map((r) => r.part.name))],
              ...(size.joins ? { acrossJoin: true } : {}),
              ...(size.doubt ? { joinInDoubt: true } : {}),
              ...(others ? { inThisRoom } : {}),
            }
          }),
        things: things.filter((t) => t.room === n).map(describeThing),
        ...lookInside(storey, n),
        number: room.number,
      }))
      .sort((a, b) => a.number - b.number)
      .map(({ number: _, ...room }) => room),
    openings: doorways.map((door) => {
      const main = bestReading(door)
      const { best } = main
      const known = door.rooms.filter((n) => n >= 0)
      return {
        id: door.id,
        kind: main.kind,
        joins: door.rooms.map(roomId),
        ...(photos.has(door) ? { approach: photos.get(door) } : {}),
        say: door.sameCrossing
          ? 'Several readings cover the same crossing. The clear width is unknown.'
          : main.frame
            ? best.how
            : passageOf(storey, door)
              ? 'The camera passed both ways. The clear width is unknown.'
              : best.width
                ? `${say(best.width)} wide`
                : `about ${(best.to - best.from).toFixed(2)} m wide`,
        ...(door.sameCrossing
          ? { sameCrossing: door.sameCrossing.others, readings: crossingReadings(door) }
          : {}),
        ...(main.frame
          ? {
              inferredFrame: {
                sides: main.frame.sides,
                observations: main.frame.observations.map(
                  ({ room, frame, crossedAtFrame, alongHallMetres }) => ({
                    ...(alongHallMetres ? { alongHallMetres } : {}),
                    lookCloser: { room, frame },
                    crossedAtFrame,
                  }),
                ),
              },
            }
          : {}),
        ...crossingEvidence(door),
        ...(main.closed ? { drawnClosed: true } : {}),
        ...(door.walked.length ? { walkedIn: names(door.walked) } : {}),
        seenIn: [...new Set(door.openings.flatMap((o) => o.readings.map((r) => r.part.name)))],
        ...(known.length < 2
          ? { note: 'What is on the other side was not recorded.' }
          : known[0] === known[1]
            ? { note: 'Both sides are the same room.' }
            : door.walked.length
              ? {}
              : { note: mayBeGlass }),
        ...(doorSeen(storey, door) ? { door: doorSeen(storey, door) } : {}),
        at: flat(between(...main.ends)),
      }
    }),
    ...(things.some((t) => t.room < 0) ? { elsewhere: things.filter((t) => t.room < 0).map(describeThing) } : {}),
    disagreements: disagreements.map(({ about, at, message }) => ({ about, at: flat(at), message })),
  }
}

function describeThing(thing: HomeThing) {
  const { size, id, kind, readings, corners, missingIn, frames, part } = thing
  const text = (what: 'width' | 'depth' | 'height', name: string) => {
    const m = size[what]
    if (!m) return []
    const { words, size: metres } = spoken(m as Parameters<typeof spoken>[0])
    return [`${words} ${metres} m ${name}`.trim()]
  }
  const partly = thing.standing ? readings.filter((r) => !isWhole(r)) : []
  const said = [...text('width', 'wide'), ...text('depth', 'deep'), ...text('height', 'high')].join(', ')
  return {
    id,
    kind,
    ...(said ? { say: said } : {}),
    at: flat(between(corners[0], corners[2])),
    seenIn: readings.map((r) => r.part.name),
    ...(readings.length > 1
      ? { alsoAs: readings.map((r) => nameOf(r.part, r.id)).filter((other) => other !== id) }
      : {}),
    ...(partly.length ? { seenOnlyInPartIn: partly.map((r) => r.part.name) } : {}),
    frames: { recording: part.name, best: frames },
    ...(missingIn.length ? { goneIn: missingIn.map((p) => p.name) } : {}),
  }
}
