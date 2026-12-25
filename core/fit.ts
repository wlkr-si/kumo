import type { Scan, XYZ } from './capture.ts'
import { damagedNote } from './geometry.ts'
import { type Arranged, arrange, axesOf, changed, roomFor, type Room } from './layout.ts'
import {
  type Bounds,
  clusters,
  eachSample,
  edgeOf,
  endOf,
  enclosure,
  flatAt,
  type Freed,
  freedBy,
  Hash,
  insideBox,
  leavesFor,
  nameAt,
  structureOf,
  unlabelled,
} from './leftover.ts'
import {
  bestSight,
  routeGeometry,
  type RouteGeometry,
  type Sight,
  type Span,
  surroundings,
} from './obstruct.ts'
import { type Flat, planCell } from './plan.ts'
import { notesOf, type SideName } from './product.ts'
import { type Document, type Equipment, geometryOf } from './proposal.ts'
import { type OpenedScan, Refusal, sampleReference } from './recording.ts'
import { toUpright, uprightTurn } from './upright.ts'

export const fitRules = {
  chairMetres: {
    metres: 0.81,
    what: 'Free floor in front to pull a chair out',
    source:
      'NKBA kitchen planning guidelines, traffic clearance at seating: 32 in with nobody passing behind',
  },
  walkMetres: {
    metres: 0.6,
    what: 'Width a person needs to walk through',
    source: "Kumo's own starting number, about the width of a person with room to turn",
  },
  kneeMetres: {
    metres: 0.685,
    what: 'Clear height under a surface someone sits at',
    source: '2010 ADA Standards 306.3: knee clearance up to 27 in',
  },
  shelfMetres: {
    metres: 0.45,
    what: 'Free height above a surface someone sits at',
    source: "Kumo's own starting number, about the height of a computer screen on its stand",
  },
} as const
export type RuleName = keyof typeof fitRules
export type Answer = 'fits' | 'does not fit' | 'cannot tell'
export type Usable = 'yes' | 'no' | 'cannot tell'

const settings = {
  errorMetres: 0.02,
  errorShare: 0.01,
  movedError: 0.02,
  contact: 0.03,
  overlap: 0.002,
  sample: 0.02,
  solidStep: 0.055,
  sideStep: 0.1,
  sideReach: 1,
  upReach: 0.9,
  beside: 0.02,
  nearSurface: 0.05,
  least: 3,
  seatWidth: 0.6,
  belowFloor: 0.09,
  hung: 0.7,
  sights: 8,
  every: 23,
  widest: 0.8,
  body: 0.35,
  sloping: 0.5,
  ownWall: 0.045,
  restError: 0.02,
  hits: 6,
  tallUnder: 0.55,
  settle: 3,
  sentences: 6,
  closeReach: 0.2,
  facing: 0.7,
  thin: 0.05,
  most: 0.05,
  walkError: 0.07,
  kept: 12,
  offWall: 0.03,
  stripe: 0.05,
  stands: 0.01,
  foot: 0.15,
  behind: 0.12,
  fringe: 0.04,
  pastContact: 0.038,
  fringeShare: 0.3,
}
const round = (v: number) => Math.round(v * 1000) / 1000 + 0
const spot = (p: XYZ) => p.map(round) as XYZ
const say = (v: number) => v.toFixed(2)
const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const sideNames = ['left', 'right', 'bottom', 'top', 'back', 'front'] as const
export type Side = (typeof sideNames)[number]
const facingSide: Record<Side, Side> = {
  left: 'right',
  right: 'left',
  bottom: 'top',
  top: 'bottom',
  back: 'front',
  front: 'back',
}

type Boxes = ReturnType<typeof geometryOf>['boxes']
type Solid = { name: string; assumed: boolean; centre: XYZ; half: XYZ; axes: [XYZ, XYZ, XYZ] }
type Item = { e: Equipment; name: string; whole: Solid; solids: Solid[]; guessed: boolean }
type Near = {
  at: XYZ
  who: string
  normal: XYZ
  sure: boolean
  mesh: boolean
  as?: 'left' | 'under'
  high?: number
}

function solidOf(
  b: Pick<Boxes[number], 'centre' | 'pose' | 'width' | 'height' | 'depth'>,
  name: string,
  assumed: boolean,
) {
  const axes = [0, 4, 8].map((k) => b.pose.slice(k, k + 3)) as Solid['axes']
  return { name, assumed, centre: b.centre, half: [b.width / 2, b.height / 2, b.depth / 2] as XYZ, axes }
}

const itemsOf = (document: Document) =>
  geometryOf(document).boxes.map((box, i): Item => {
    const whole = solidOf(box, box.name, false)
    const { parts } = box
    return {
      e: document.equipment[i],
      name: box.name,
      whole,
      solids: parts ? parts.map((part) => solidOf(part, part.name, part.from === 'assumed')) : [whole],
      guessed: !!document.equipment[i].product && !document.equipment[i].product?.parts.length,
    }
  })

const local = ({ centre, axes }: Solid, p: XYZ): XYZ => {
  const d = minus(p, centre)
  return [dot(axes[0], d), dot(axes[1], d), dot(axes[2], d)]
}
const placed = ({ centre, axes }: Solid, q: XYZ): XYZ =>
  [0, 1, 2].map((k) => centre[k] + axes[0][k] * q[0] + axes[1][k] * q[1] + axes[2][k] * q[2]) as XYZ

const errorOver = (span: number, moved: boolean) =>
  settings.errorMetres + settings.errorShare * span + (moved ? settings.movedError : 0)

type Probe = { p: XYZ; item: number; solid: number; side: number; q: XYZ; under?: true }

function probesOf(items: Item[], front: number[], sideReach: number) {
  const probes: Probe[] = []
  const steps = (long: number, step: number) => {
    const n = Math.max(1, Math.ceil(long / step))
    return Array.from({ length: n }, (_, i) => ((i + 0.5) / n - 0.5) * long)
  }
  for (const [n, { e, whole, solids }] of items.entries()) {
    const rests = e.rests ?? {}
    for (const [s, solid] of solids.entries()) {
      const offset = local(whole, solid.centre)
      const before = probes.length
      const every = [0, 1, 2].map((k) => steps(2 * solid.half[k], settings.solidStep))
      if (
        rests.back &&
        solid.half[2] > settings.contact &&
        Math.abs(offset[2] - solid.half[2] + whole.half[2]) < 0.01
      )
        every[2].push(settings.pastContact - solid.half[2])
      for (const x of every[0])
        for (const y of every[1])
          for (const z of every[2]) {
            const q: XYZ = [x + offset[0], y + offset[1], z + offset[2]]
            const touching = sideNames.some(
              (side, k) =>
                rests[side] &&
                whole.half[k >> 1] - (k % 2 ? 1 : -1) * q[k >> 1] < settings.contact &&
                solid.half[k >> 1] > settings.contact,
            )
            if (!touching) probes.push({ p: placed(solid, [x, y, z]), item: n, solid: s, side: -1, q })
          }
      if (probes.length === before) probes.push({ p: solid.centre, item: n, solid: s, side: -1, q: offset })
      if (rests.bottom === 'floor' && offset[1] - solid.half[1] < 0.02 - whole.half[1])
        for (const x of steps(2 * solid.half[0], 0.2))
          for (const z of steps(2 * solid.half[2], 0.2)) {
            const at: XYZ = [x, -solid.half[1] - settings.belowFloor, z]
            probes.push({ p: placed(solid, at), item: n, solid: s, side: -1, q: at, under: true })
          }
    }
    for (const [k, side] of sideNames.entries()) {
      if (rests[side]) continue
      const axis = k >> 1
      const reach =
        axis === 1 ? Math.min(settings.upReach, sideReach) : side === 'front' ? front[n] : sideReach
      const [a, b] = [0, 1, 2].filter((v) => v !== axis)
      const outward = steps(reach, settings.sideStep).map((v) => v + reach / 2)
      for (const u of steps(2 * whole.half[a], settings.sideStep))
        for (const v of steps(2 * whole.half[b], settings.sideStep))
          for (const d of outward) {
            const q: XYZ = [0, 0, 0]
            q[a] = u
            q[b] = v
            q[axis] = (k % 2 ? 1 : -1) * (whole.half[axis] + d)
            probes.push({ p: placed(whole, q), item: n, solid: -1, side: k, q })
          }
    }
  }
  return probes
}

type Seen = {
  room: Room
  items: Item[]
  freed: Freed
  cleared: string
  probes: Probe[]
  spans: Span[]
  unknown: Uint8Array
  near: Near[]
  staying: Near[]
  byWho: Map<string, Near[]>
  chairs: Set<string>
  hiddenBy: (p: XYZ) => { who: string; goes: boolean }
  floor: (x: number, z: number) => number
  off: ('seen' | 'hidden' | null)[]
  outline: (p: XYZ) => boolean
}

const isWall = (who: string) => /^(wall-|a wall|a window|a door)/.test(who)
const called = (who: string) =>
  who === 'floor' ? 'the floor' : who.startsWith(unlabelled) ? 'something the phone did not label' : who
const plainName = (who: string) => (who.startsWith(unlabelled) ? unlabelled : who)
const listed = (all: string[]) =>
  all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}` : (all[0] ?? '')

function standsOff({ e, whole, solids }: Item, near: Near[], staying: Near[]) {
  const rests = e.rests ?? {}
  if (!rests.back || !isWall(rests.back)) return null
  const { half } = whole
  const at = (v: number) => Math.floor(v / settings.stripe)
  const touching = solids.flatMap((solid) => {
    const offset = local(whole, solid.centre)
    return offset[2] - solid.half[2] < settings.offWall - half[2] ? [{ half: solid.half, offset }] : []
  })
  const depths: number[] = []
  const cells = new Map<string, number[]>()
  const columns = new Set<number>()
  for (const { at: p, who } of [...near, ...staying]) {
    const q = local(whole, p)
    const into = q[2] + half[2]
    const up = q[1] + half[1]
    if (Math.abs(into) > settings.nearSurface || Math.abs(q[0]) > half[0] + 0.02) continue
    if (up > 0.02 && up < settings.foot) columns.add(at(q[0]))
    if (who === 'floor') continue
    if (isWall(who) && up > 0.3) depths.push(into)
    if (rests.bottom === 'floor' && up < 0.04) continue
    const over = touching.some(({ half, offset }) =>
      [0, 1].every((k) => Math.abs(q[k] - offset[k]) < half[k] + 0.02),
    )
    if (!over) continue
    const key = `${at(q[0])} ${at(q[1])}`
    const list = cells.get(key)
    if (list) list.push(into)
    else cells.set(key, [into])
  }
  const middle = (all: number[]) => all.sort((a, b) => a - b)[all.length >> 1] ?? 0
  const wall = Math.max(0, middle(depths))
  let out = 0
  for (const list of cells.values())
    if (list.length >= settings.least && middle(list) - wall > settings.stands) out++
  if (out >= 2) return 'seen'
  if (rests.bottom !== 'floor') return null
  const hidden = touching.some(({ half: own, offset }) => {
    if (offset[1] - own[1] + half[1] > settings.foot) return false
    let missed = 0,
      run = 0
    const [from, to] = [at(offset[0] - own[0]), at(offset[0] + own[0] - 0.001)]
    for (let k = from; k <= to; k++) {
      run = columns.has(k) ? 0 : run + 1
      missed = Math.max(missed, run)
    }
    return missed >= Math.min(2, to - from + 1)
  })
  return hidden ? 'hidden' : null
}

async function gather(
  room: Room,
  geometry: RouteGeometry,
  document: Document,
  front: number[],
  reach: number,
): Promise<Seen> {
  const { scan, set } = room
  const items = itemsOf(document)
  const freed = freedBy(room, document)
  const corners = geometryOf(document).boxes.flatMap((box) => box.corners)
  const around = [reach + 0.35, Math.min(1, reach + 0.1), reach + 0.35].map((v, k) =>
    k === 1 ? v : Math.max(v, ...front.map((f) => f + 0.2)),
  )
  const bounds: Bounds = {
    low: [0, 1, 2].map((k) => Math.min(...corners.map((p) => p[k])) - around[k]) as XYZ,
    high: [0, 1, 2].map((k) => Math.max(...corners.map((p) => p[k])) + around[k]) as XYZ,
  }
  const structure = structureOf(room)
  const nameOf = nameAt(room, structure, freed)
  const leaves = leavesFor(room, freed)
  const enclosed = enclosure(room, freed.ids)
  const all: (Near & { goes?: true })[] = []
  const hash = new Hash(0.05),
    goneHash = new Hash(settings.nearSurface),
    chairHash = new Hash(settings.nearSurface)
  const cleared = listed(
    freed.roots.filter((id) => !freed.ids.has(set.objects.find((o) => o.id === id)?.on ?? '')),
  )
  const edges: Near[] = []
  eachSample(room, bounds, settings.sample, (p, normal, t) => {
    if (!hash.add(p, all.length)) return
    const left = leaves.of(t, p, normal)
    const holder = set.owner[t] < 0 ? null : set.objects[set.owner[t]].id
    if (left?.as === 'own') {
      if (holder) enclosed.add(holder, p)
      goneHash.add(p, all.length)
      const edge = leaves.edge(p)
      if (edge) edges.push({ at: p, who: edge.who, normal, sure: false, mesh: true, as: 'left' })
      all.push({ at: p, who: cleared, normal, sure: true, mesh: true, goes: true })
    } else if (left)
      all.push({ at: p, who: left.who, normal, sure: false, mesh: true, as: left.as, high: left.high })
    else {
      if (holder && freed.loose.has(holder)) chairHash.add(p, all.length)
      all.push({ at: p, who: nameOf(p, normal, t), normal, sure: true, mesh: true })
    }
  })
  const probes = probesOf(items, front, reach)
  const { cells, spans } = await surroundings(
    scan,
    geometry,
    probes.map((probe) => probe.p),
    0.06,
  )
  const near: Near[] = [],
    staying: Near[] = edges
  const put = (one: Near) => (one.as ? staying : near).push(one)
  for (const one of all) if (!one.goes) put(one)
  for (const cell of cells) {
    const n = hash.nearest(cell.centre)
    const from = n < 0 ? null : all[n]
    if (from?.goes) continue
    const { centre: at, normal } = cell
    const sure = !cell.thin && !cell.loose && cell.count >= settings.least
    const one = { at, normal, sure, mesh: false }
    if (from && from.who !== 'floor' && !isWall(from.who)) {
      put({ ...one, who: from.who, as: from.as, high: from.high, sure: sure && !from.as })
      continue
    }
    const low = at[1] - structure.floor(at[0], at[2])
    if (structure.isFloor(at, normal) || (!sure && from?.who === 'floor' && low < 0.05)) {
      put({ ...one, who: 'floor' })
      continue
    }
    const left = leaves.loose(at, normal)
    if (left?.as === 'own') continue
    const wall = structure.wallNear(at, from ? 0.06 : 0.04, normal)
    if (left) put({ ...one, who: left.who, as: left.as, high: left.high, sure: false })
    else put({ ...one, who: wall ?? (from && isWall(from.who) ? unlabelled : nameOf(at, normal, -1)) })
  }
  clusters(near)
  const byWho = new Map<string, Near[]>()
  for (const one of near) {
    const list = byWho.get(one.who)
    if (list) list.push(one)
    else byWho.set(one.who, [one])
  }
  const unknown = Uint8Array.from(probes, ({ p, under, solid }, i) => {
    if (under || spans[i].open[0]) return 0
    if (solid < 0 && chairHash.nearest(p) >= 0) return 0
    return leaves.covers(p) && (goneHash.nearest(p) >= 0 || enclosed.inside(p)) ? 0 : 1
  })
  const lonely = new Hash(0.17, true)
  for (const [i, { p }] of probes.entries()) if (unknown[i]) lonely.add(p, i)
  const alone: number[] = []
  for (const [i, { p, item, side }] of probes.entries()) {
    if (!unknown[i]) continue
    const close = lonely.nearest(p, (id) => id !== i && probes[id].item === item && probes[id].side === side)
    if (close < 0) alone.push(i)
  }
  for (const i of alone) unknown[i] = 0
  const hiddenBy = (p: XYZ) => {
    const n = hash.nearest(p)
    if (n < 0) return { who: '', goes: false }
    const { who, goes, as } = all[n]
    return goes || as ? { who: cleared, goes: true } : { who, goes: false }
  }
  return {
    room,
    items,
    freed,
    cleared,
    probes,
    spans,
    unknown,
    near,
    staying,
    byWho,
    chairs: freed.loose,
    hiddenBy,
    floor: structure.floor,
    off: items.map((item) => standsOff(item, near, staying)),
    outline: (p) =>
      set.objects.some((o) => freed.ids.has(o.id) && insideBox({ ...o.box, height: 9 }, p, settings.behind)),
  }
}

type SeenIn = { frame: number; x: number; y: number; time: number; sampleId: string } | null
export type Clearance = {
  side: Side
  metres: number | null
  low: number
  high: number | null
  to: string | null
  touches?: string
  unseenFrom?: number
  say: string
}
export type Hit = {
  what: string
  side: Side
  metres: number
  low: number
  high: number
  certain: boolean
  at: XYZ
  seenIn: SeenIn
  say: string
}
export type Unseen = {
  part: string
  size: XYZ
  middle: XYZ
  hiddenBy: string | null
  goes: boolean
  frame: number | null
  say: string
}

const cm = (v: number) => (v < 0.01 ? 'less than 1 cm' : `${Math.round(v * 100)} cm`)
const len = (v: number) => (v < 0.095 ? cm(v) : `${say(v)} m`)
const range = (low: number, high: number) =>
  high < 0.095
    ? `${Math.floor(low * 100)} to ${Math.ceil(high * 100)} cm`
    : low < 0.01
      ? `up to ${say(high)} m`
      : `${say(low)} to ${say(high)} m`

type Shape = { solid: Solid; offset: XYZ }

function escapes(points: XYZ[], shapes: Shape[]) {
  return sideNames.map((_, k) => {
    const [axis, sign] = [k >> 1, k % 2 ? 1 : -1]
    const lanes = shapes.map(({ solid, offset }) => ({
      from: -solid.half[axis] - sign * offset[axis],
      to: solid.half[axis] - sign * offset[axis],
      at: points
        .flatMap((q) =>
          [0, 1, 2].every((v) => v === axis || Math.abs(q[v] - offset[v]) < solid.half[v] - 0.001)
            ? [-sign * q[axis]]
            : [],
        )
        .sort((a, b) => a - b),
    }))
    let moved = 0
    for (let round = 0; round < 60; round++) {
      const needs = lanes.flatMap(({ from, to, at }) => {
        const inside = at.filter((v) => v > from + moved + 0.001 && v < to + moved - 0.001)
        if (inside.length < (round ? settings.least : 1)) return []
        return [inside[Math.max(0, Math.ceil(inside.length * (1 - settings.most)) - 1)] - from]
      })
      const next = Math.max(moved, ...needs)
      if (next <= moved + 0.001) break
      moved = next
    }
    return moved
  })
}

type Group = {
  who: string
  as?: Near['as']
  high?: number
  sure: number
  count: number
  assumed: boolean
  deep: Near
  most: number
  some: Near[]
}

function fringeOf({ e, whole }: Item, points: Near[]) {
  if (!isWall(e.rests?.back ?? '')) return () => false
  const { half } = whole
  const cells = new Map<string, [number, number]>()
  const into = (q: XYZ) => q[2] + half[2]
  const at = (q: XYZ) => `${Math.floor(q[0] / 0.1)} ${Math.floor(q[1] / 0.1)}`
  for (const one of points) {
    const q = local(whole, one.at)
    const deep = into(q)
    if (deep < settings.stands || deep > settings.nearSurface) continue
    if (Math.abs(q[0]) > half[0] || Math.abs(q[1]) > half[1]) continue
    const known = cells.get(at(q)) ?? [0, 0]
    known[deep < settings.contact ? 0 : 1]++
    cells.set(at(q), known)
  }
  return (q: XYZ) => {
    if (into(q) > settings.fringe) return false
    const [skin, past] = cells.get(at(q)) ?? [0, 0]
    return past < settings.fringeShare * (skin + past)
  }
}

function inside(seen: Seen, n: number, points: Near[], by = 0) {
  const { e, whole, solids } = seen.items[n]
  const rests = e.rests ?? {}
  const groups = new Map<string, Group>()
  const far = Math.hypot(...whole.half) + by
  const shapes = solids.map((solid) => ({ solid, offset: local(whole, solid.centre) }))
  const fringe = fringeOf(seen.items[n], points)
  for (const one of points) {
    if (one.who === 'floor' && !one.sure) continue
    const d = minus(one.at, whole.centre)
    if (Math.abs(d[0]) > far || Math.abs(d[1]) > far || Math.abs(d[2]) > far) continue
    const q = local(whole, one.at)
    if (q.some((v, k) => Math.abs(v) >= whole.half[k] + by)) continue
    const contact = sideNames.some((side, k) => {
      if (!rests[side]) return false
      const into = whole.half[k >> 1] - (k % 2 ? 1 : -1) * q[k >> 1]
      const flat = Math.abs(dot(one.normal, whole.axes[k >> 1]))
      if (rests[side] === one.who && k !== 2 && into < settings.ownWall && flat > settings.facing) return true
      return into < settings.contact && (whole.half[k >> 1] > settings.thin || flat > settings.sloping)
    })
    if (contact || fringe(q)) continue
    for (const { solid, offset } of shapes) {
      const inner = by + Math.min(...q.map((v, k) => solid.half[k] - Math.abs(v - offset[k])))
      if (inner <= 0.001) continue
      const group = groups.get(one.who) ?? {
        who: one.who,
        as: one.as,
        high: one.high,
        sure: 0,
        count: 0,
        assumed: true,
        deep: one,
        most: 0,
        some: [],
      }
      if (group.count++ % settings.every === 0 && group.some.length < settings.sights) group.some.push(one)
      if (one.sure) group.sure++
      group.assumed &&= solid.assumed
      if (inner > group.most) {
        group.most = inner
        group.deep = one
      }
      groups.set(one.who, group)
    }
  }
  return { groups: [...groups.values()].filter(({ count }) => count >= 2), shapes }
}

function hitsOf(seen: Seen, n: number) {
  const { e, whole } = seen.items[n]
  const rests = e.rests ?? {}
  const { groups, shapes } = inside(seen, n, seen.near)
  const errors = sideNames.map(
    (side, k) => errorOver(2 * whole.half[k >> 1], !!e.moves) + (rests[side] ? settings.restError : 0),
  )
  const reach = Math.max(...whole.half) * 2 + 0.5
  return groups.flatMap((group) => {
    const { who, sure, assumed } = group
    if (seen.chairs.has(who)) return []
    const points = (seen.byWho.get(who) ?? []).flatMap((one) => {
      if (sure && !one.sure) return []
      const q = local(whole, one.at)
      return q.every((v) => Math.abs(v) < reach) ? [q] : []
    })
    const need = escapes(points, shapes)
    const order = [0, 1, 4, 5, 3, 2].sort((a, b) => need[a] - need[b])
    const close = order.filter((k) => need[k] <= errors[k])
    const slight = close.find((k) => k !== 2) ?? close[0] ?? -1
    const k = slight < 0 ? order[0] : slight
    const certain = slight < 0 && sure >= settings.least && !assumed
    const size = 2 * whole.half[k >> 1]
    return [
      {
        ...group,
        side: sideNames[k],
        metres: Math.min(need[k], size),
        error: errors[k],
        size,
        certain,
      },
    ]
  })
}

function clearanceOf(seen: Seen, n: number, k: number, unseenLimit: number) {
  const { items, near, probes, unknown } = seen
  const { e, whole } = items[n]
  const side = sideNames[k]
  const touches = e.rests?.[side]
  if (touches)
    return { side, metres: 0, low: 0, high: 0, to: touches, touches, unseen: null, error: 0, point: null }
  const axis = k >> 1
  const sign = k % 2 ? 1 : -1
  const others = [0, 1, 2].filter((v) => v !== axis)
  const least: { d: number; one: Near }[] = []
  const floorY = whole.centre[1] - whole.half[1]
  for (const one of near) {
    if (!one.sure) continue
    if (Object.values(e.rests ?? {}).includes(one.who)) continue
    if (axis !== 1 && (one.who === 'floor' || (e.rests?.bottom && one.at[1] < floorY + settings.contact)))
      continue
    const q = local(whole, one.at)
    const d = sign * q[axis] - whole.half[axis]
    if (d < -0.001 || d > 3 || (least.length === settings.least && d >= least[settings.least - 1].d)) continue
    if (others.some((v) => Math.abs(q[v]) > whole.half[v] - Math.min(settings.beside, whole.half[v] / 2)))
      continue
    if (axis !== 2 && e.rests?.back && q[2] < -whole.half[2] + settings.contact) continue
    least.push({ d, one })
    least.sort((a, b) => a.d - b.d)
    if (least.length > settings.least) least.pop()
  }
  const found = least.length ? least[least.length - 1] : null
  let proposed: { d: number; name: string } | null = null
  for (const [m, other] of items.entries()) {
    if (m === n) continue
    for (const solid of other.solids) {
      const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
        local(whole, placed(solid, solid.half.map((h, a) => (i & (1 << a) ? h : -h)) as XYZ)),
      )
      const d = Math.min(...corners.map((q) => sign * q[axis])) - whole.half[axis]
      const across = others.every((v) => {
        const values = corners.map((q) => q[v])
        return Math.min(...values) < whole.half[v] - 0.001 && Math.max(...values) > -whole.half[v] + 0.001
      })
      if (across && d > -0.001 && (!proposed || d < proposed.d))
        proposed = { d: Math.max(0, d), name: other.name }
    }
  }
  let unseen: number | null = null
  for (const [i, probe] of probes.entries()) {
    if (!unknown[i] || probe.item !== n || probe.side !== k) continue
    const d = sign * probe.q[axis] - whole.half[axis] - settings.sideStep / 2
    if (unseen === null || d < unseen) unseen = Math.max(0, d)
  }
  if (proposed && (!found || proposed.d <= found.d)) {
    const { d, name } = proposed
    return { side, metres: d, low: d, high: d, to: name, unseen: null, error: 0, point: null, proposed: true }
  }
  const error = errorOver(2 * whole.half[axis] + Math.min(found?.d ?? 0, 2), !!e.moves)
  const known = found && (unseen === null || found.d <= unseen + settings.sideStep) ? found : null
  const cut = known ? null : (unseen ?? unseenLimit)
  return {
    side,
    metres: known ? Math.max(0, known.d) : null,
    low: known ? Math.max(0, known.d - error) : Math.max(0, cut ?? 0),
    high: known ? known.d + error : null,
    to: known?.one.who ?? null,
    past: found && { metres: Math.max(0, found.d - error), to: found.one.who },
    unseen: known ? null : unseen,
    error,
    point: known?.one ?? null,
  }
}
type Cleared = ReturnType<typeof clearanceOf>

function overlapOf(a: Solid, b: Solid) {
  let least = Infinity
  const d = minus(b.centre, a.centre)
  for (const axis of [...a.axes, ...b.axes]) {
    const reach = (s: Solid) => s.axes.reduce((n, own, k) => n + Math.abs(dot(own, axis)) * s.half[k], 0)
    least = Math.min(least, reach(a) + reach(b) - Math.abs(dot(d, axis)))
    if (least <= 0) return 0
  }
  return least
}

function unseenIn(seen: Seen, n: number): Unseen[] {
  const { items, probes, unknown, spans } = seen
  const { solids, whole, e } = items[n]
  const found = solids.flatMap((solid, s): (Unseen & { volume: number })[] => {
    const own = probes.flatMap((probe, i) =>
      probe.item === n && probe.solid === s && !probe.under && unknown[i] ? [{ ...probe, i }] : [],
    )
    if (!own.length) return []
    const low = [0, 1, 2].map((k) => Math.min(...own.map(({ q }) => q[k]))),
      high = [0, 1, 2].map((k) => Math.max(...own.map(({ q }) => q[k])))
    const middle = placed(whole, low.map((v, k) => (v + high[k]) / 2) as XYZ)
    const size = low.map((v, k) =>
      round(Math.min(2 * solid.half[k], high[k] - v + Math.min(settings.solidStep, 2 * solid.half[k]))),
    ) as XYZ
    const by = new Map<string, { count: number; frame: number; goes: boolean }>()
    for (const { i } of own) {
      const { hidden } = spans[i]
      if (!hidden) continue
      const { who, goes } = seen.hiddenBy(hidden.world)
      if (!who) continue
      const known = by.get(who) ?? { count: 0, frame: hidden.frame, goes }
      known.count++
      by.set(who, known)
    }
    const [most] = [...by].sort((a, b) => b[1].count - a[1].count)
    const part =
      solids.length > 1 ? `the ${solid.name} of ${e.product?.name ?? e.name}` : (e.product?.name ?? e.name)
    return [
      {
        part,
        size,
        middle: spot(middle),
        hiddenBy: most ? plainName(most[0]) : null,
        goes: most?.[1].goes ?? false,
        frame: most?.[1].frame ?? null,
        say: `The place for ${part} was not fully seen: up to ${len(size[0])} by ${len(size[2])} of it, ${most ? `behind ${called(most[0])}` : 'where no camera looked'}.`,
        volume: size[0] * size[1] * size[2],
      },
    ]
  })
  return found.sort((a, b) => b.volume - a.volume).map(({ volume: _, ...one }) => one)
}

type Reason =
  | 'too_close'
  | 'chair'
  | 'move_first'
  | 'left_there'
  | 'not_seen'
  | 'assumed_size'
  | 'no_floor'
  | 'no_wall'
  | 'no_support'
type Shift = { right?: number; front?: number; up?: number }
type Ask = { key: string; rank: number; say: string }

export type FitItem = {
  id: string
  name: string
  answer: Answer
  say: string
  sides: Clearance[]
  runsInto: Hit[]
  why: { code: Reason; say: string }[]
  settle: string[]
  unseen: Unseen[]
  tryMoving?: { shift: Shift; say: string }
  offWall?: { metres: number; because: string; wall: string }
}

const words: Record<Side, string> = {
  left: 'on its left',
  right: 'on its right',
  bottom: 'below it',
  top: 'above it',
  back: 'behind it',
  front: 'in front of it',
}

function described(
  { side, metres, low, high, to, unseen, touches, ...rest }: Cleared,
  where = '',
): Clearance {
  const place = words[side]
  const text = touches
    ? `${place}: against ${called(touches)}`
    : 'proposed' in rest && rest.proposed
      ? `${len(metres ?? 0)} ${place}, to ${to}, as planned`
      : metres !== null
        ? `${len(metres)} ${place}, likely ${range(low, high ?? metres)}, to ${called(to as string)}${where}`
        : unseen === null
          ? `more than ${say(low)} m free ${place}`
          : low < 0.05
            ? `what is ${place} was not seen`
            : `at least ${say(low)} m free ${place}, not seen past that`
  return {
    side,
    metres: metres === null ? null : round(metres),
    low: round(low),
    high: high === null ? null : round(high),
    to: to === null ? null : plainName(to),
    ...(touches ? { touches } : {}),
    ...(unseen === null ? {} : { unseenFrom: round(unseen) }),
    say: text,
  }
}

async function sightOf({ room: { scan, opened } }: Seen, one: Near) {
  const element = {
    from: one.mesh ? ('mesh' as const) : ('depth' as const),
    normal: one.normal,
    corners: null,
    centre: one.at,
    reach: 0,
    label: 0,
    count: 1,
    thin: false,
    loose: false,
  }
  const sight: Sight | null = await bestSight(scan, {
    kind: 'passes_through',
    element,
    point: one.at,
    gap: 0,
  })
  if (!sight) return null
  const f = scan.frames[sight.frame]
  const [x, y] = toUpright(f, uprightTurn(scan, sight.frame), [Math.round(sight.x), Math.round(sight.y)])
  return {
    frame: sight.frame,
    x,
    y,
    time: round(f.time),
    sampleId: sampleReference(opened, 'image', sight.frame).sampleId,
  }
}

const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

function whereOf({ floor }: Seen, whole: Solid, p: XYZ, side?: Side) {
  const q = local(whole, p)
  const part = (v: number, half: number, [low, high]: [string, string]) =>
    v < -half / 3 ? low : v > half / 3 ? high : ''
  const across = side === 'left' || side === 'right' ? side : part(q[0], whole.half[0], ['left', 'right'])
  const deep = side === 'back' || side === 'front' ? side : part(q[2], whole.half[2], ['back', 'front'])
  const corner = [across, deep].filter(Boolean).join(' ')
  const up = Math.max(0, p[1] - floor(p[0], p[2]))
  return `${corner ? `at its ${corner}` : 'at its middle'}, ${up < 0.095 ? cm(up) : `${up.toFixed(1)} m`} up`
}

const photo = (at: SeenIn) => (at ? ` (photograph ${at.frame})` : '')

async function seenBest(seen: Seen, points: Near[]) {
  for (const one of points) {
    const at = await sightOf(seen, one)
    if (at) return at
  }
  return null
}

function toldHit(seen: Seen, n: number, hit: ReturnType<typeof hitsOf>[number], at: SeenIn) {
  const { whole, e } = seen.items[n]
  const { who, side, metres, error, certain, size, deep } = hit
  const thing = called(who)
  const own = isWall(who) && Object.values(e.rests ?? {}).includes(who)
  const goes = own && !certain && seen.outline(deep.at) ? `, or it is the back edge of ${seen.cleared}` : ''
  const where = `${whereOf(seen, whole, deep.at, side)}${photo(at)}${goes}`
  const high = Math.min(size, metres + error)
  const opposite = e.rests?.[facingSide[side]]
  if (!certain) {
    const few = metres > error ? ', though too few readings show it' : `, by up to ${len(high)}`
    if (own) return `something may stick out of ${thing} there${few}, ${where}`
    return side === 'bottom' && e.rests?.bottom
      ? `${thing} may stick up under it${few}, ${where}`
      : `${thing} may be in the way${few}, ${where}`
  }
  const likely = `likely ${range(Math.max(0, metres - error), high)}`
  if (own) return `something sticks out of ${thing} by ${len(metres)} (${likely}), ${where}`
  if (metres > 0.98 * size) return `it would stand where ${thing} is, ${where}`
  if (side === 'bottom' && e.rests?.bottom)
    return who === 'floor'
      ? `the floor is ${len(metres)} higher under part of it, ${where}`
      : `${thing} sticks up ${len(metres)} under it, ${where}`
  if (opposite && side === 'top')
    return `it is ${cm(metres)} too high to go under ${thing} (${likely}), ${where}`
  if (opposite)
    return `it is ${cm(metres)} too ${side === 'left' || side === 'right' ? 'wide' : 'deep'} to go between ${called(opposite)} and ${thing} (${likely}), ${where}`
  return `it runs into ${thing} by ${len(metres)} (${likely}), ${where}`
}

async function fitOf(seen: Seen, n: number, limits: number[]) {
  const { items, probes, spans, cleared, freed } = seen
  const { e, whole, solids, name } = items[n]
  const why: FitItem['why'] = []
  const asks: Ask[] = []
  const rests = e.rests ?? {}
  const hits = hitsOf(seen, n).sort((a, b) => Number(b.certain) - Number(a.certain) || b.metres - a.metres)
  const off = seen.off[n] ? settings.offWall : 0
  const sides = sideNames.map((side, k) => {
    const one = clearanceOf(seen, n, k, limits[k])
    return side === 'front' && !one.touches ? { ...one, low: Math.max(0, one.low - off) } : one
  })
  const runsInto: Hit[] = []
  for (const hit of hits) {
    if (runsInto.length >= settings.hits) break
    if (runsInto.some((known) => known.side === hit.side)) continue
    const { who, side, metres, error, certain, deep, some, size } = hit
    const at = await seenBest(seen, [deep, ...some])
    runsInto.push({
      what: plainName(who),
      side,
      metres: round(metres),
      low: round(Math.max(0, metres - error)),
      high: round(Math.min(size, metres + error)),
      certain,
      at: spot(deep.at),
      seenIn: at,
      say: toldHit(seen, n, hit, at),
    })
  }
  for (const [m, other] of items.entries()) {
    if (m === n) continue
    const deep = Math.max(0, ...solids.flatMap((a) => other.solids.map((b) => overlapOf(a, b))))
    if (deep <= settings.overlap) continue
    runsInto.push({
      what: other.name,
      side: 'top',
      metres: round(deep),
      low: round(deep),
      high: round(deep),
      certain: true,
      at: spot(other.whole.centre),
      seenIn: null,
      say: `it runs into ${other.name}, which is also proposed, by ${len(deep)}`,
    })
  }
  const certain = runsInto.filter((hit) => hit.certain)
  const unsure = runsInto.filter((hit) => !hit.certain)
  const needs = (axis: number) => (axis === 0 ? 'width' : axis === 1 ? 'height' : 'depth')
  const tape = (k: number, to: string): Ask => {
    const axis = k >> 1
    const other = sides[k ^ 1]
    const from = other.touches ?? (other.metres === null || seen.chairs.has(other.to ?? '') ? null : other.to)
    const size = `${say(2 * whole.half[axis])} m`
    const level = axis === 1 ? '' : ', at the height it will stand'
    return {
      key: `${axis} ${[from ?? name, to].sort().join()}`,
      rank: 2,
      say: from
        ? `Measure from ${called(from)} to ${called(to)} with a tape${level}. ${name} needs more than its ${needs(axis)} of ${size}.`
        : `Measure with a tape from ${called(to)} to where the ${sideNames[k ^ 1]} of ${name} will be. It needs more than ${size}.`,
    }
  }
  if (unsure.length) {
    why.push({ code: 'too_close', say: `${upper(unsure[0].say)}.` })
    for (const { side, what } of unsure)
      asks.push(
        isWall(what) && Object.values(rests).includes(what)
          ? {
              key: `ledge ${what}`,
              rank: 2,
              say: `Look whether anything sticks out of ${what} where ${name} goes.`,
            }
          : side === 'bottom' && rests.bottom
            ? {
                key: 'floor',
                rank: 2,
                say: `Check that nothing sticks up from the floor where ${name} goes.`,
              }
            : tape(sideNames.indexOf(side), what),
      )
  }
  for (const [k, side] of sides.entries()) {
    const { metres, error, to, touches } = side
    if (touches || metres === null || 'proposed' in side || !to || seen.chairs.has(to)) continue
    if (
      metres > error + (side.side === 'front' ? off : 0) ||
      runsInto.some((hit) => hit.side === side.side || hit.what === plainName(to))
    )
      continue
    why.push({
      code: 'too_close',
      say: `${upper(called(to))} is ${len(metres)} away ${words[side.side]}, and this scan can be out by ${len(error)}${side.side === 'front' && off ? `, and it may stand up to ${len(off)} off the wall` : ''}.`,
    })
    asks.push(tape(k, to))
  }
  const chairs = inside(seen, n, seen.near).groups.filter(({ who }) => seen.chairs.has(who))
  if (chairs.length) {
    const ids = listed(chairs.map(({ who }) => who))
    why.push({
      code: 'chair',
      say: `${upper(ids)} ${chairs.length === 1 ? 'stands' : 'stand'} there and would have to move.`,
    })
    asks.push({
      key: 'chair',
      rank: 1,
      say: `Move ${ids} away, film the place where ${chairs.length === 1 ? 'it' : 'they'} stood, and ask again.`,
    })
  }
  const isFlat = ({ who }: { who: string }) => who.startsWith(flatAt)
  const [flat] = inside(
    seen,
    n,
    seen.staying.filter(isFlat),
    errorOver(2 * Math.max(...whole.half), !!e.moves),
  ).groups.sort((a, b) => b.count - a.count)
  const stays = inside(
    seen,
    n,
    seen.staying.filter((one) => !isFlat(one)),
  ).groups.sort((a, b) => b.count - a.count)
  const under = stays.filter(({ as }) => as === 'under')
  const carried = stays.filter(({ who }) => freed.with.includes(who)).map(({ who }) => who)
  const ends = stays.find(({ who }) => who.startsWith(endOf))
  const left = stays.filter(
    ({ as, who }) =>
      as === 'left' && !who.startsWith(edgeOf) && !who.startsWith(endOf) && !carried.includes(who),
  )
  const edge = stays.find(({ who }) => who.startsWith(edgeOf))
  const clearing: Ask = {
    key: 'clear',
    rank: 0,
    say: `Clear ${cleared} with everything on and under it, film the wall and the floor behind it, and ask again.`,
  }
  if (under.length) {
    const things = []
    for (const { who, high, deep, some } of under.slice(0, 2)) {
      const tall = (high ?? 0) > settings.tallUnder
      const shown = !who.startsWith(unlabelled)
        ? who
        : tall
          ? 'something tall'
          : `something ${len(high ?? 0)} high`
      const at = await seenBest(seen, [deep, ...some])
      things.push(`${shown} ${whereOf(seen, whole, deep.at).replace(/, [^,]* up$/, '')}${photo(at)}`)
    }
    why.push({
      code: 'move_first',
      say: `Under ${cleared}, ${listed(under.length > 2 ? [...things, 'more'] : things)} ${under.length === 1 ? 'has' : 'have'} to move first.`,
    })
    asks.push(clearing)
  }
  if (flat) {
    const at = await seenBest(seen, [flat.deep, ...flat.some])
    why.push({
      code: 'left_there',
      say: `Something flat stands at ${flat.who.slice(flatAt.length)} where ${cleared} stands, ${whereOf(seen, whole, flat.deep.at)}${photo(at)}: is it part of what goes?`,
    })
    asks.push(clearing)
  }
  if (ends) {
    const id = ends.who.slice(endOf.length)
    why.push({
      code: 'left_there',
      say: `Kumo cannot tell where ${id} ends and what is only joined to it in the scan, so it does not count ${id} as gone.`,
    })
    asks.push(clearing)
  }
  if (carried.length) {
    const one = carried.length === 1
    why.push({
      code: 'left_there',
      say: `${upper(listed(carried))} ${one ? 'stands' : 'stand'} on ${cleared} or just above it: ${one ? 'does it' : 'do they'} go too?`,
    })
    asks.push(clearing)
  }
  if (left.length) {
    const [{ who, deep, some }] = left
    const others = [...new Set(left.map((one) => plainName(one.who)))].filter((one) => one !== plainName(who))
    const more = others.length ? ` Is ${listed(others.slice(0, 3).map(called))} too?` : ''
    const at = await seenBest(seen, [deep, ...some])
    why.push({
      code: 'left_there',
      say: who.startsWith(unlabelled)
        ? `Something the phone did not label is seen where ${cleared} stands, ${whereOf(seen, whole, deep.at)}${photo(at)}: is it part of what goes?${more}`
        : `${upper(who)} reaches into where ${cleared} stands, ${whereOf(seen, whole, deep.at)}${photo(at)}: does that part go too?${more}`,
    })
    asks.push(clearing)
  }
  if (edge) {
    const at = await seenBest(seen, [edge.deep, ...edge.some])
    why.push({
      code: 'left_there',
      say: `Something sticks out of ${edge.who.slice(edgeOf.length)} ${whereOf(seen, whole, edge.deep.at)}${photo(at)}, or it is the back edge of ${cleared}.`,
    })
    asks.push(clearing)
  }
  const unseen = unseenIn(seen, n)
  const [first] = unseen
  if (first) {
    const more = unseen.length - 1
    why.push({
      code: 'not_seen',
      say: `${first.say}${more ? ` So ${more === 1 ? 'was one other part' : `were ${more} other parts`} of it.` : ''}`,
    })
    asks.push(
      unseen.some(({ goes }) => goes)
        ? clearing
        : {
            key: `film ${first.hiddenBy}`,
            rank: 1,
            say: `Film the place for ${name}${first.hiddenBy ? ` from where ${called(first.hiddenBy)} does not hide it` : ''}, and ask again.`,
          },
    )
  }
  const { product } = e
  if (product) {
    const assumed = (['width', 'depth', 'height'] as const).filter(
      (side) => product.size[side].from === 'assumed',
    )
    if (assumed.length) {
      const list = assumed.map((side) => `${side} of ${say(product.size[side].metres)} m`).join(' and ')
      why.push({
        code: 'assumed_size',
        say: `The ${list} of ${name} ${assumed.length === 1 ? 'is' : 'are'} assumed, not read from a source.`,
      })
      asks.push({
        key: `size ${name}`,
        rank: 3,
        say: `Find the ${assumed.join(' and ')} of ${name} in its specification.`,
      })
    }
  }
  if (probes.some((probe, i) => probe.item === n && probe.under && spans[i].open[0] === 2)) {
    why.push({
      code: 'no_floor',
      say: 'The camera saw below the floor level under part of it, so it may not stand level there.',
    })
    asks.push({ key: 'level', rank: 3, say: `Check that the floor under ${name} is one level.` })
  }
  if (e.rests && !Object.keys(e.rests).length) {
    why.push({
      code: 'no_support',
      say: 'Nothing holds it up there: it stands on nothing and touches no wall.',
    })
    asks.push({ key: `holds ${name}`, rank: 3, say: `Say what ${name} stands on or hangs from.` })
  }
  if (rests.back && !rests.bottom && product && !product.light) {
    const { half } = whole
    const columns = Math.max(2, Math.ceil(half[0] / 0.05))
    const rows = Math.max(1, Math.ceil(half[1] / 0.05))
    const wall = new Uint8Array(columns * rows)
    for (const one of seen.near) {
      if (!/^(wall-|a wall)/.test(one.who)) continue
      const q = local(whole, one.at)
      if (Math.abs(q[2] + half[2]) > 0.06 || Math.abs(q[0]) >= half[0] || Math.abs(q[1]) >= half[1] + 0.05)
        continue
      const i = Math.min(columns - 1, Math.floor(((q[0] + half[0]) / (2 * half[0])) * columns))
      const j = Math.min(rows - 1, Math.max(0, Math.floor(((q[1] + half[1]) / (2 * half[1])) * rows)))
      wall[j * columns + i] = 1
    }
    const share = wall.reduce((sum, cell) => sum + cell, 0) / wall.length
    if (share < settings.hung) {
      why.push({
        code: 'no_wall',
        say: `Only ${Math.round(100 * share)}% of the wall it hangs on was seen behind it.`,
      })
      asks.push({
        key: `wall ${name}`,
        rank: 3,
        say: `Check that there is solid wall behind all of ${name}.`,
      })
    }
  }
  const answer: Answer = certain.length ? 'does not fit' : why.length ? 'cannot tell' : 'fits'
  const [shy] = [...certain, ...unsure].filter((hit) => hit.side === 'left' || hit.side === 'right')
  const tight = shy
    ? undefined
    : sides
        .slice(0, 2)
        .find((s) => s.metres !== null && !s.touches && !('proposed' in s) && s.metres <= s.error)
  const from = shy?.side ?? tight?.side
  let moving: { right: number; from: string } | null = null
  if (from) {
    const open = sides[from === 'left' ? 1 : 0]
    const by = (shy ? shy.high : 0) + 2 * errorOver(2 * whole.half[0], !!e.moves) - (tight?.metres ?? 0)
    if (!open.touches && open.low >= by)
      moving = { right: round(from === 'left' ? by : -by), from: called(shy?.what ?? (tight?.to as string)) }
  }
  const listedSides: Clearance[] = []
  for (const one of sides) {
    const hit = certain.find((h) => h.side === one.side && one.to && h.what === plainName(one.to))
    const at = one.to?.startsWith(unlabelled) && one.point ? await sightOf(seen, one.point) : null
    const clear = described(
      one,
      one.to?.startsWith(unlabelled) && one.point
        ? `, ${whereOf(seen, whole, one.point.at).replace(/^.*, /, '')}${photo(at)}`
        : '',
    )
    listedSides.push(
      hit
        ? {
            ...clear,
            metres: -hit.metres,
            low: -hit.high,
            high: -hit.low,
            say: `${len(hit.metres)} into ${called(hit.what)} ${words[one.side]}`,
          }
        : clear,
    )
  }
  const once =
    stays.length || flat || unseen.some(({ goes }) => goes)
      ? ` once ${cleared} and what stands there are gone`
      : ''
  const look = unseen.some(({ goes }) => goes)
    ? `${cleared} hid part of the place, so look behind it first`
    : first
      ? `part of the place was ${first.hiddenBy ? `hidden by ${called(first.hiddenBy)}` : 'never filmed'}, so look there first`
      : chairs.length
        ? `${listed(chairs.map(({ who }) => who))} stands there: move it and look at the place first`
        : under.length
          ? `what stands under ${cleared} has to move first`
          : left.length || carried.length || ends || flat
            ? 'something seen there may stay, so check that first'
            : edge
              ? `look at the wall behind ${cleared} first`
              : why.length
                ? why[0].say.charAt(0).toLowerCase() + why[0].say.slice(1).replace(/\.$/, '')
                : ''
  const lead =
    answer === 'fits'
      ? `${name} fits.`
      : answer === 'does not fit'
        ? `${name} does not fit there: ${certain[0].say}.`
        : why[0].code === 'too_close'
          ? `Kumo cannot tell whether ${name} fits: ${why[0].say.charAt(0).toLowerCase()}${why[0].say.slice(1)}`
          : `Kumo cannot tell whether ${name} fits: nothing ${edge || flat ? 'else ' : ''}it saw is in the way${once}, but ${look}.`
  asks.sort((a, b) => a.rank - b.rank)
  const item: FitItem = {
    id: e.id,
    name,
    answer,
    say: lead,
    sides: listedSides,
    runsInto,
    why,
    settle: certain.length ? [] : [...new Set(asks.map((ask) => ask.say))].slice(0, settings.settle),
    unseen: unseen.slice(0, 4),
    ...(off ? { offWall: { metres: off, because: seen.off[n] as string, wall: rests.back as string } } : {}),
  }
  return { item, sides, moving, asks: certain.length ? [] : asks }
}

type Rules = Record<RuleName, number>
export type Check = {
  check:
    | 'chair'
    | 'in_use'
    | 'walk'
    | 'knees'
    | 'above'
    | 'stood_on'
    | 'door'
    | 'window'
    | 'opening'
    | 'front'
  of: string
  answer: Usable
  low?: number
  high?: number | null
  wanted?: number
  say: string
  settle?: string
}

function frontRoom(seen: Seen, n: number, reach: number) {
  const { items, near, probes, unknown } = seen
  const { whole, e } = items[n]
  const [hx, hy, hz] = whole.half
  const floorY = whole.centre[1] - hy
  const count = Math.max(1, Math.round((2 * hx) / 0.05))
  const free = Array.from({ length: count }, () => [Infinity, Infinity])
  const names = Array.from({ length: count }, () => '')
  const unseen = new Float64Array(count).fill(Infinity)
  const column = (x: number) => Math.min(count - 1, Math.max(0, Math.floor(((x + hx) / (2 * hx)) * count)))
  const put = (x: number, d: number, who: string) => {
    const k = column(x)
    if (d < free[k][0]) {
      free[k][1] = free[k][0]
      free[k][0] = d
      names[k] = who
    } else if (d < free[k][1]) free[k][1] = d
  }
  const seats = seen.room.set.objects.filter((o) => seen.chairs.has(o.id)).map((o) => o.box)
  for (const one of near) {
    if (seen.chairs.has(one.who) || one.who === 'floor' || !one.sure) continue
    if (one.at[1] < floorY + 0.03 || one.at[1] > floorY + 1.3) continue
    const q = local(whole, one.at)
    if (Math.abs(q[0]) > hx || q[2] < hz - 0.001) continue
    if (one.who.startsWith(unlabelled) && seats.some((box) => insideBox(box, one.at, 0.05)))
      unseen[column(q[0])] = Math.min(unseen[column(q[0])], q[2] - hz)
    else put(q[0], q[2] - hz, one.who)
  }
  for (const [m, other] of items.entries()) {
    if (m === n) continue
    for (const solid of other.solids) {
      const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
        placed(solid, solid.half.map((h, a) => (i & (1 << a) ? h : -h)) as XYZ),
      )
      if (Math.min(...corners.map((p) => p[1])) > floorY + 1.3) continue
      const q = corners.map((p) => local(whole, p))
      const d = Math.min(...q.map((p) => p[2])) - hz
      if (d < -0.001) continue
      const [x0, x1] = [Math.min(...q.map((p) => p[0])), Math.max(...q.map((p) => p[0]))]
      for (let x = Math.max(-hx, x0); x <= Math.min(hx, x1); x += 0.05) {
        put(x, d, other.name)
        put(x, d, other.name)
      }
    }
  }
  for (const [i, probe] of probes.entries()) {
    if (!unknown[i] || probe.item !== n || probe.side !== 5) continue
    const y = probe.p[1] - floorY
    if (y < 0.03 || y > 1.3) continue
    const d = Math.max(0, probe.q[2] - hz - settings.sideStep / 2)
    for (let x = probe.q[0] - settings.sideStep / 2; x <= probe.q[0] + settings.sideStep / 2; x += 0.05)
      unseen[column(x)] = Math.min(unseen[column(x)], d)
  }
  const wide = Math.min(count, Math.max(1, Math.round(settings.seatWidth / ((2 * hx) / count))))
  let best = { near: -1, seen: 0, at: 0, who: '' }
  for (let from = 0; from + wide <= count; from++) {
    let metres = Infinity,
      known = Infinity,
      who = ''
    for (let k = from; k < from + wide; k++) {
      const d = Number.isFinite(free[k][1]) ? free[k][1] : free[k][0]
      if (d < metres) {
        metres = d
        who = names[k]
      }
      known = Math.min(known, unseen[k])
    }
    const score = Math.min(metres, known, reach)
    const middle = ((from + wide / 2) / count - 0.5) * 2 * hx
    if (score > best.near + 1e-6 || (score > best.near - 1e-6 && Math.abs(middle) < Math.abs(best.at)))
      best = { near: score, seen: known, at: middle, who: metres <= Math.min(known, reach) ? who : '' }
  }
  const error = errorOver(2 * hz + best.near, !!e.moves)
  const low = Math.max(0, (best.who ? best.near - error : best.near) - (seen.off[n] ? settings.offWall : 0))
  return {
    low,
    high: best.who ? best.near + error : null,
    who: best.who,
    at: best.at,
    unseen: !best.who && best.seen < reach,
    chairs: [
      ...new Set(
        seen.near.flatMap((one) => {
          if (!seen.chairs.has(one.who)) return []
          const q = local(whole, one.at)
          return Math.abs(q[0]) <= hx && q[2] > hz - 0.3 && q[2] < hz + reach ? [one.who] : []
        }),
      ),
    ],
  }
}

function judged(low: number, high: number | null, wanted: number): Usable {
  if (low >= wanted) return 'yes'
  return high !== null && high < wanted ? 'no' : 'cannot tell'
}

const ranged = (low: number, high: number | null) =>
  high === null ? (low < 0.01 ? 'no free floor that was seen' : `at least ${len(low)}`) : range(low, high)

function walkTo(seen: Seen, goal: XYZ) {
  const { room, items, freed } = seen
  const { plan, scan, set } = room
  const cell = planCell
  const { grid } = plan
  const track = scan.frames.map(({ pose }): Flat => [pose[12], pose[14]])
  const [x0, z0] = [grid.x, grid.z].map(
    (from, k) =>
      from - cell * Math.max(0, Math.ceil((from - Math.min(...track.map((p) => p[k])) + 0.5) / cell)),
  )
  const columns = Math.ceil(
    (Math.max(grid.x + grid.columns * cell, ...track.map((p) => p[0] + 0.5)) - x0) / cell,
  )
  const rows = Math.ceil((Math.max(grid.z + grid.rows * cell, ...track.map((p) => p[1] + 0.5)) - z0) / cell)
  const [left, before] = [Math.round((grid.x - x0) / cell), Math.round((grid.z - z0) / cell)]
  const stateAt = (k: number) => {
    const [i, j] = [(k % columns) - left, Math.floor(k / columns) - before]
    return i < 0 || j < 0 || i >= grid.columns || j >= grid.rows ? 0 : grid.state[j * grid.columns + i]
  }
  const total = columns * rows
  const walked = new Uint8Array(total)
  for (const [n, a] of track.entries()) {
    const next = track[n + 1] ?? a
    const b = Math.hypot(next[0] - a[0], next[1] - a[1]) > 1 ? a : next
    const run: Flat = [b[0] - a[0], b[1] - a[1]]
    const long = Math.hypot(...run)
    const range = (k: 0 | 1, from: number, count: number) => [
      Math.max(0, Math.floor((Math.min(a[k], b[k]) - settings.body - from) / cell)),
      Math.min(count - 1, Math.ceil((Math.max(a[k], b[k]) + settings.body - from) / cell)),
    ]
    const [i0, i1] = range(0, x0, columns),
      [j0, j1] = range(1, z0, rows)
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const [x, z] = [x0 + (i + 0.5) * cell - a[0], z0 + (j + 0.5) * cell - a[1]]
        const t = long ? Math.min(1, Math.max(0, (x * run[0] + z * run[1]) / long ** 2)) : 0
        if (Math.hypot(x - run[0] * t, z - run[1] * t) < settings.body) walked[j * columns + i] = 1
      }
  }
  const [solid, unsure] = [new Uint8Array(total), new Uint8Array(total)]
  const indexOf = (x: number, z: number) => {
    const [i, j] = [Math.floor((x - x0) / cell), Math.floor((z - z0) / cell)]
    return i < 0 || j < 0 || i >= columns || j >= rows ? -1 : j * columns + i
  }
  const seats = set.objects.filter((o) => freed.loose.has(o.id))
  for (let k = 0; k < total; k++) {
    if (stateAt(k) === 1) continue
    const p: XYZ = [x0 + ((k % columns) + 0.5) * cell, 0, z0 + (Math.floor(k / columns) + 0.5) * cell]
    if (seats.some((o) => insideBox(o.box, [p[0], o.box.base[1] + 0.1, p[2]], 0.05))) continue
    if (!walked[k]) unsure[k] = 1
  }
  const floor = plan.heights.floor ?? goal[1]
  const everywhere: Bounds = { low: [-1e3, floor + 0.12, -1e3], high: [1e3, floor + 1.8, 1e3] }
  const leaves = leavesFor(room, freed)
  eachSample(room, everywhere, 0.045, (p, normal, t) => {
    const own = set.owner[t]
    if (leaves.of(t, p, normal) || (own < 0 && seats.some((o) => insideBox(o.box, p, 0.05)))) return
    if (own >= 0 && freed.loose.has(set.objects[own].id)) return
    const k = indexOf(p[0], p[2])
    if (k >= 0) solid[k] = 1
  })
  for (const [n, { solids }] of items.entries())
    for (const s of solids) {
      if (s.centre[1] - s.half[1] > floor + 1.8 || s.centre[1] + s.half[1] < floor + 0.12) continue
      const steps = [Math.ceil((2 * s.half[0]) / 0.04), Math.ceil((2 * s.half[2]) / 0.04)]
      for (let i = 0; i <= steps[0]; i++)
        for (let j = 0; j <= steps[1]; j++) {
          const p = placed(s, [(i / steps[0] - 0.5) * 2 * s.half[0], 0, (j / steps[1] - 0.5) * 2 * s.half[2]])
          const k = indexOf(p[0], p[2])
          if (k >= 0) solid[k] = 1
          if (!seen.off[n] || j < steps[1]) continue
          const further = p.map((v, a) => v + s.axes[2][a] * settings.offWall)
          const next = indexOf(further[0], further[2])
          if (next >= 0) unsure[next] = 1
        }
    }
  const widest = (blocked: (k: number) => boolean) => {
    const reach = Math.ceil(settings.widest / cell)
    const away = new Float32Array(total).fill(settings.widest)
    for (let k = 0; k < total; k++) {
      if (!blocked(k)) continue
      away[k] = 0
      const [i, j] = [k % columns, Math.floor(k / columns)]
      const inner = i > 0 && j > 0 && i < columns - 1 && j < rows - 1
      if (inner && blocked(k - 1) && blocked(k + 1) && blocked(k - columns) && blocked(k + columns)) continue
      for (let b = Math.max(0, j - reach); b <= Math.min(rows - 1, j + reach); b++)
        for (let a = Math.max(0, i - reach); a <= Math.min(columns - 1, i + reach); a++) {
          const d = Math.hypot(a - i, b - j) * cell
          if (d < away[b * columns + a]) away[b * columns + a] = d
        }
    }
    const from = indexOf(goal[0], goal[2])
    if (from < 0) return 0
    const starts = new Set(scan.frames.map(({ pose }) => indexOf(pose[12], pose[14])))
    const best = new Float32Array(total)
    const queue: number[][] = Array.from({ length: 41 }, () => [])
    const level = (v: number) => Math.min(40, Math.floor((v / settings.widest) * 40))
    best[from] = away[from]
    queue[level(best[from])].push(from)
    for (let top = 40; top >= 0; top--)
      while (queue[top].length) {
        const k = queue[top].pop() as number
        if (starts.has(k)) return 2 * best[k]
        const i = k % columns
        for (const next of [i ? k - 1 : -1, i < columns - 1 ? k + 1 : -1, k - columns, k + columns]) {
          if (next < 0 || next >= total) continue
          const v = Math.min(best[k], away[next])
          if (v <= best[next]) continue
          best[next] = v
          queue[Math.min(top, level(v))].push(next)
        }
      }
    return 0
  }
  const most = settings.widest
  return {
    low: Math.max(
      0,
      Math.min(
        most,
        widest((k) => !!(solid[k] || unsure[k])),
      ) - settings.walkError,
    ),
    high:
      Math.min(
        most,
        widest((k) => !!solid[k]),
      ) + settings.walkError,
  }
}

function standsBefore(seen: Seen, item: Item) {
  const { plan } = seen.room
  const corners = item.solids.flatMap((s) =>
    [0, 1, 2, 3, 4, 5, 6, 7].map((i) => placed(s, s.half.map((h, a) => (i & (1 << a) ? h : -h)) as XYZ)),
  )
  const floor = plan.heights.floor ?? 0
  return plan.openings.flatMap((opening) => {
    const wall = plan.walls.find((w) => w.id === opening.wall)
    if (!wall) return []
    const [a, b] = [opening.from as Flat, opening.to as Flat]
    const long = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (!long) return []
    const run: Flat = [(b[0] - a[0]) / long, (b[1] - a[1]) / long]
    const along = corners.map((p) => (p[0] - a[0]) * run[0] + (p[2] - a[1]) * run[1])
    const off = corners.map((p) => (p[0] - a[0]) * wall.facing[0] + (p[2] - a[1]) * wall.facing[1])
    const [bottom, top] = [opening.bottom ?? floor, opening.top ?? floor + 2]
    const [y0, y1] = [Math.min(...corners.map((p) => p[1])), Math.max(...corners.map((p) => p[1]))]
    const across = Math.min(long, Math.max(...along)) - Math.max(0, Math.min(...along))
    const up = Math.min(top, y1) - Math.max(bottom, y0)
    return [
      {
        opening,
        long,
        high: top - bottom,
        across,
        up,
        gap: Math.max(-0.05, Math.min(...off)),
        behind: Math.max(...off) < 0,
      },
    ]
  })
}

function openingChecks(seen: Seen, item: Item, rules: Rules): Check[] {
  return standsBefore(seen, item).flatMap(({ opening, long, high, across, up, gap, behind }): Check[] => {
    if (behind || across <= 0.02 || up <= 0.02) return []
    const { id, kind, wall } = opening
    const of = item.name
    const name = `${id}, in ${wall}`
    if (kind === 'window') {
      if (gap > rules.walkMetres) return []
      const share = Math.round((100 * across * up) / (long * high))
      if (share < 2) return []
      return [
        {
          check: 'window',
          of,
          answer: 'no',
          say: `${of} stands ${len(Math.max(0, gap))} in front of ${name}, and covers about ${share}% of it.`,
        },
      ]
    }
    const swing = kind === 'door' ? Math.max(long, rules.walkMetres) : rules.walkMetres
    const error = errorOver(gap, false)
    if (gap - error > swing) return []
    const blocks = gap + error < rules.walkMetres && across > errorOver(across, false)
    return [
      {
        check: kind === 'door' ? 'door' : 'opening',
        of,
        answer: blocks ? 'no' : 'cannot tell',
        low: round(Math.max(0, gap - error)),
        high: round(gap + error),
        wanted: round(swing),
        say: `${of} leaves ${range(Math.max(0, gap - error), gap + error)} in front of ${name}${blocks ? `, less than the ${say(rules.walkMetres)} m Kumo assumes a person needs to go through` : `. Kumo assumes it needs ${say(swing)} m`}${kind === 'door' && !blocks ? ', and the scan does not show which way the door opens' : ''}.`,
        ...(blocks ? {} : { settle: `Open ${id} and measure how far it swings into the room.` }),
      },
    ]
  })
}

function frontChecks(seen: Seen, n: number, rules: Rules): Check[] {
  const { items, room, freed } = seen
  const { whole, e, name } = items[n]
  if (e.rests?.bottom !== 'floor' && whole.centre[1] - whole.half[1] > (room.plan.heights.floor ?? 0) + 1)
    return []
  return room.set.objects.flatMap((o): Check[] => {
    if (!o.standing || o.kind !== 'object' || freed.ids.has(o.id) || o.box.height < 0.4) return []
    const { base, width, depth, yawDegrees } = o.box
    const { right, front } = axesOf(yawDegrees)
    const facings = [
      { f: front, r: right, half: depth / 2, wide: width },
      { f: front.map((v) => -v) as Flat, r: right, half: depth / 2, wide: width },
      { f: right, r: front, half: width / 2, wide: depth },
      { f: right.map((v) => -v) as Flat, r: front, half: width / 2, wide: depth },
    ]
    const longest = Math.max(width, depth)
    const against = (f: Flat) =>
      room.plan.walls.some((w) => {
        const off = (base[0] - w.from.at[0]) * w.facing[0] + (base[2] - w.from.at[1]) * w.facing[1]
        return (
          f[0] * w.facing[0] + f[1] * w.facing[1] < -0.9 && off > 0 && off < Math.max(width, depth) / 2 + 0.3
        )
      })
    for (const { f, r, half, wide } of facings) {
      if (wide < longest - 0.1 || against(f)) continue
      const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
        placed(whole, whole.half.map((h, a) => (i & (1 << a) ? h : -h)) as XYZ),
      )
      const off = corners.map((p) => (p[0] - base[0]) * f[0] + (p[2] - base[2]) * f[1] - half)
      const across = corners.map((p) => (p[0] - base[0]) * r[0] + (p[2] - base[2]) * r[1])
      const overlap = Math.min(wide / 2, Math.max(...across)) - Math.max(-wide / 2, Math.min(...across))
      const gap = Math.min(...off)
      if (overlap < 0.05 || gap < -0.05 || gap > rules.walkMetres || Math.max(...off) < 0) continue
      const error = errorOver(gap, false)
      const least = Math.max(0, gap - error - (seen.off[n] ? settings.offWall : 0))
      return [
        {
          check: 'front',
          of: name,
          answer: 'cannot tell',
          low: round(least),
          high: round(gap + error),
          say: `${name} leaves ${range(least, gap + error)} in front of ${o.id}, and the scan does not say whether ${o.id} has doors or drawers.`,
          settle: `Check that anything that opens on the front of ${o.id} still can.`,
        },
      ]
    }
    return []
  })
}

function coveredShare(seen: Seen, { whole, e }: Item, most: number) {
  let [low, high] = [Infinity, -Infinity]
  for (const one of seen.near) {
    if (!one.sure) continue
    const q = local(whole, one.at)
    if (q[1] < whole.half[1] || q[1] > whole.half[1] + most) continue
    if (Math.abs(q[0]) > whole.half[0] || Math.abs(q[2]) > whole.half[2]) continue
    if (e.rests?.back && q[2] < settings.contact - whole.half[2]) continue
    low = Math.min(low, q[2])
    high = Math.max(high, q[2])
  }
  return high > low ? (high - low) / (2 * whole.half[2]) : 0
}

function usableChecks(seen: Seen, sides: Cleared[][], hits: FitItem[], rules: Rules): Check[] {
  const { items } = seen
  const spans = items.map((item, n) =>
    hits[n].runsInto.some((hit) => hit.side === 'top')
      ? 0
      : coveredShare(seen, item, rules.shelfMetres + 0.1),
  )
  const verdict = (answer: Usable) =>
    answer === 'yes' ? 'enough for' : answer === 'no' ? 'less than' : 'too close to call against'
  const checks: Check[] = []
  for (const [n, item] of items.entries()) {
    const { e, whole, name, solids } = item
    const { product } = e
    if (product?.seated || product?.inUse) {
      const wanted = product.inUse?.front.metres ?? rules.chairMetres
      const front = frontRoom(seen, n, wanted + 0.3)
      const answer = judged(front.low, front.high, wanted)
      const end = front.who
        ? ` before ${called(front.who)}`
        : front.unseen
          ? ', and what is past that was not seen'
          : ''
      const moved = front.chairs.length ? `With ${listed(front.chairs)} moved, there` : 'There'
      const from = product.inUse
        ? `${say(wanted)} m its specification asks for`
        : `${say(wanted)} m Kumo assumes a chair needs`
      const free = front.low < 0.01 && front.high === null
      checks.push({
        check: product.inUse ? 'in_use' : 'chair',
        of: name,
        answer,
        low: round(front.low),
        high: front.high === null ? null : round(front.high),
        wanted,
        say: free
          ? `No free floor was seen in front of ${name}, and it needs the ${from}.`
          : `${moved} is ${ranged(front.low, front.high)} of free floor in front of ${name}${end}, ${verdict(answer)} the ${from}.`,
        ...(answer === 'cannot tell'
          ? { settle: `Measure the free floor in front of ${name} with a tape. It needs ${say(wanted)} m.` }
          : {}),
      })
      const goal = placed(whole, [
        front.at,
        -whole.half[1],
        whole.half[2] + Math.min(0.45, Math.max(0.15, (front.high ?? 0.9) / 2)),
      ])
      const walk = walkTo(seen, goal)
      const passes = judged(walk.low, walk.high, rules.walkMetres)
      const assumed = `${say(rules.walkMetres)} m Kumo assumes a person needs`
      checks.push({
        check: 'walk',
        of: name,
        answer: passes,
        low: round(walk.low),
        high: round(walk.high),
        wanted: rules.walkMetres,
        say:
          passes === 'yes'
            ? `The way from where the room was recorded to the front of ${name} is at least ${say(walk.low)} m wide, enough for the ${assumed}.`
            : passes === 'no'
              ? `The way from where the room was recorded to the front of ${name} is at most ${len(walk.high)} wide, less than the ${assumed}.`
              : `The widest way seen to the front of ${name} is ${range(walk.low, walk.high)} wide, too close to call against the ${assumed}.`,
        ...(passes === 'cannot tell'
          ? {
              settle: `Measure the narrowest place on the way to ${name}. A person is assumed to need ${say(rules.walkMetres)} m.`,
            }
          : {}),
      })
    }
    if (product?.seated) {
      const under = solids.filter((s) => {
        const q = local(whole, s.centre)
        return q[1] - s.half[1] > -whole.half[1] + 0.15 && s.half[0] > whole.half[0] / 2
      })
      const knee =
        product.clearUnder?.height?.metres ??
        (product.parts.length && under.length
          ? Math.min(...under.map((s) => local(whole, s.centre)[1] - s.half[1] + whole.half[1]))
          : null)
      const answer: Usable = knee === null ? 'cannot tell' : knee >= rules.kneeMetres ? 'yes' : 'no'
      checks.push({
        check: 'knees',
        of: name,
        answer,
        ...(knee === null ? {} : { low: round(knee), high: round(knee) }),
        wanted: rules.kneeMetres,
        say:
          knee === null
            ? `The specification does not say how much clear height there is under ${name}. Kumo assumes knees need ${rules.kneeMetres} m.`
            : `There is ${round(knee)} m of clear height under ${name}, ${verdict(answer)} the ${rules.kneeMetres} m Kumo assumes knees need.`,
        ...(knee === null ? { settle: `Find the clear height under ${name} in its specification.` } : {}),
      })
      const above = sides[n][3]
      if (above.metres !== null && above.to && ('proposed' in above || spans[n] >= 0.25)) {
        const answer = judged(above.low, above.high, rules.shelfMetres)
        checks.push({
          check: 'above',
          of: name,
          answer,
          low: round(above.low),
          high: above.high === null ? null : round(above.high),
          wanted: rules.shelfMetres,
          say: `There is ${above.low === above.high ? len(above.low) : ranged(above.low, above.high)} between the top of ${name} and ${called(above.to)}, ${verdict(answer)} the ${say(rules.shelfMetres)} m Kumo assumes.`,
        })
      }
    }
    const above = sides[n][3]
    if (above.metres !== null && above.to && e.rests?.bottom && !product?.light) {
      const [tallest] = seen.room.set.objects
        .filter((o) => seen.freed.with.includes(o.id) && o.box.height > above.low)
        .sort((a, b) => b.box.height - a.box.height)
      if (tallest)
        checks.push({
          check: 'stood_on',
          of: name,
          answer: 'no',
          high: round(above.low),
          wanted: round(tallest.box.height),
          say: `${upper(tallest.id)}, which stands on ${seen.cleared}, is ${say(tallest.box.height)} m high and would not go between ${name} and ${called(above.to)}.`,
        })
    }
    checks.push(...openingChecks(seen, item, rules), ...frontChecks(seen, n, rules))
  }
  return checks
}

const worst = <T extends string>(all: T[], order: T[]) =>
  order.find((one) => all.includes(one)) ?? order[order.length - 1]

export function rulesFrom(given: Record<string, unknown> = {}): Rules {
  const rules = Object.fromEntries(
    Object.entries(fitRules).map(([name, rule]) => [name, rule.metres]),
  ) as Rules
  for (const [name, value] of Object.entries(given)) {
    if (!Object.hasOwn(fitRules, name))
      throw new Refusal(
        'unknown_rule',
        `There is no rule called "${name}". The rules are ${Object.keys(fitRules).join(', ')}.`,
        'request',
      )
    if (typeof value !== 'number' || !(value >= 0 && value <= 5))
      throw new Refusal('invalid_number', `Give ${name} in metres, from 0 to 5.`, 'request')
    rules[name as RuleName] = value
  }
  return rules
}

const checked = new WeakMap<Room, Map<string, Promise<Fit>>>()
const surfaces = new WeakMap<Scan, Promise<RouteGeometry>>()

function geometryFor(scan: Scan) {
  let geometry = surfaces.get(scan)
  if (!geometry) {
    geometry = routeGeometry(scan)
    surfaces.set(scan, geometry)
    geometry.catch(() => surfaces.delete(scan))
  }
  return geometry
}

export type Checker = { room: Room; geometry: RouteGeometry; rules: Rules; changed: string[] }

export async function openChecker(
  opened: OpenedScan,
  scan: Scan,
  given: Record<string, unknown> = {},
): Promise<Checker> {
  const rules = rulesFrom(given)
  const room = await roomFor(opened, scan)
  return { room, geometry: await geometryFor(scan), rules, changed: Object.keys(given) }
}

const limitsOf = (front: number, reach: number) => [
  reach,
  reach,
  Math.min(settings.upReach, reach),
  Math.min(settings.upReach, reach),
  reach,
  front,
]

function resting(room: Room, document: Document): Document {
  const { boxes } = geometryOf(document)
  const { set, plan } = room
  return {
    ...document,
    equipment: document.equipment.map((e, n) => {
      if (e.rests) return e
      const low = Math.min(...boxes[n].corners.map((p) => p[1]))
      const [x, , z] = boxes[n].centre
      const under = set.objects.find(
        (o) =>
          Math.abs(o.box.base[1] + o.box.height - low) < settings.contact &&
          insideBox(o.box, [x, o.box.base[1] + 0.01, z]),
      )
      const floor = plan.floors.some((level) => Math.abs(level.height - low) < settings.contact)
      return { ...e, rests: under ? { bottom: under.id } : floor ? { bottom: 'floor' } : {} }
    }),
  }
}

export function checkFit(checker: Checker, document: Document, deep = 0): Promise<Fit> {
  const { room, rules } = checker
  const known = checked.get(room) ?? new Map<string, Promise<Fit>>()
  checked.set(room, known)
  const { equipment, takeOut } = document
  const key = JSON.stringify([equipment, takeOut?.map((t) => t.object) ?? [], rules, deep], (name, value) =>
    name === 'checked'
      ? undefined
      : value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
        : value,
  )
  let fit = known.get(key)
  if (!fit) {
    fit = workOut(checker, document, deep)
    known.set(key, fit)
    fit.catch(() => known.delete(key))
    for (const [oldest] of known) {
      if (known.size <= settings.kept) break
      known.delete(oldest)
    }
  }
  return fit
}

async function workOut(checker: Checker, given: Document, deep: number) {
  const { room, geometry, rules } = checker
  const document = resting(room, given)
  const front = document.equipment.map(({ product }) =>
    product?.seated || product?.inUse
      ? Math.max(deep, rules.chairMetres + 0.35, (product.inUse?.front.metres ?? 0) + 0.35)
      : Math.max(deep, settings.sideReach),
  )
  const seen = await gather(room, geometry, document, front, settings.sideReach)
  const all: FitItem[] = [],
    sides: Cleared[][] = [],
    asks: Ask[] = []
  for (const n of seen.items.keys()) {
    const found = await fitOf(seen, n, limitsOf(front[n], settings.sideReach))
    if (found.moving && !deep) {
      const { right, from } = found.moving
      const { id, where } = given.equipment[n]
      const shift = { ...where?.shift, right: round((where?.shift?.right ?? 0) + right) }
      if (await fitsMoved(checker, given, id, shift))
        found.item.tryMoving = {
          shift,
          say: `Moved ${len(Math.abs(right))} to its ${right > 0 ? 'right' : 'left'}, ${found.item.name} would fit and clear ${from}.`,
        }
    }
    all.push(found.item)
    sides.push(found.sides)
    asks.push(...found.asks)
  }
  const checks = usableChecks(seen, sides, all, rules)
  const answer = worst(
    all.map((item) => item.answer),
    ['does not fit', 'cannot tell', 'fits'],
  )
  const usable = checks.length
    ? worst(
        checks.map((check) => check.answer),
        ['no', 'cannot tell', 'yes'],
      )
    : null
  const { freed, cleared, chairs } = seen
  const seats = [...chairs].filter((id) => seen.byWho.has(id))
  const notes = [
    ...(freed.with.length
      ? [
          `${upper(listed(freed.with))} ${freed.with.length === 1 ? 'stands' : 'stand'} on ${cleared} or just above it, and ${freed.with.length === 1 ? 'stays' : 'stay'} in the check and the pictures. Put ${freed.with.length === 1 ? 'it' : 'them'} in takeOut as well if ${freed.with.length === 1 ? 'it goes' : 'they go'} too.`,
        ]
      : []),
    ...(cleared && checks.length
      ? [`The chair and walking checks assume everything at ${cleared} goes.`]
      : []),
    ...(seats.length
      ? [
          `${listed(seats)} ${seats.length === 1 ? 'looks like a chair' : 'look like chairs'}. The chair and walking checks assume ${seats.length === 1 ? 'it' : 'they'} can move, and nothing else does.`,
        ]
      : []),
    ...(geometry.damaged ? [`${damagedNote(geometry.damaged)} Something there may be missed.`] : []),
    ...document.equipment.flatMap(({ product }) => (product ? notesOf(product) : [])),
    ...(document.equipment.some((e) => e.rests?.back && !e.rests.bottom && !e.product?.light)
      ? ['A scan cannot show what is inside a wall or whether it can carry a load.']
      : []),
  ]
  for (const { name, answer, offWall } of all)
    if (offWall && answer === 'cannot tell')
      notes.push(
        `${name} may stand up to ${len(offWall.metres)} off ${offWall.wall}. The free floor in front of it is counted that way.`,
      )
  const past = sides.map((own) => own.map((side) => ('past' in side ? side.past : null)))
  return { answer, usable, items: all, checks, notes, withThem: freed.with, past, asks }
}

async function fitsMoved({ room, geometry }: Checker, given: Document, id: string, shift: Shift) {
  if (given.equipment.some((one) => !one.where)) return false
  let moved: Document
  try {
    moved = arrange(room, changed(given, [{ id, where: { shift } }]), {}).document
  } catch (error) {
    if (error instanceof Refusal) return false
    throw error
  }
  const document = resting(room, moved)
  const reach = settings.closeReach
  const seen = await gather(
    room,
    geometry,
    document,
    document.equipment.map(() => reach),
    reach,
  )
  for (const [n, { e }] of seen.items.entries()) {
    const { item } = await fitOf(seen, n, limitsOf(reach, reach))
    if (item.answer === 'does not fit' || (e.id === id && item.answer !== 'fits')) return false
  }
  return true
}
export type Fit = Awaited<ReturnType<typeof workOut>>

export const checkedAgainst =
  'Only what the scan holds was checked. Glass, shiny things and anything thinner than about 1 cm can be missing from it, and things that stand out less than 3 cm from the wall or floor something rests on are not counted.'

export function usedRules({ rules, changed }: Checker, fits: Fit[]) {
  const uses: Record<Check['check'], RuleName | null> = {
    chair: 'chairMetres',
    in_use: null,
    walk: 'walkMetres',
    knees: 'kneeMetres',
    above: 'shelfMetres',
    stood_on: null,
    door: 'walkMetres',
    window: null,
    opening: 'walkMetres',
    front: 'walkMetres',
  }
  const used = new Set(fits.flatMap((fit) => fit.checks.flatMap(({ check }) => uses[check] ?? [])))
  return [...used].map((name) => ({
    rule: name,
    metres: rules[name],
    what: fitRules[name].what,
    from: changed.includes(name) ? 'given with this question' : fitRules[name].source,
  }))
}

export type Need = {
  of: string
  dimension: SideName
  matters: boolean
  roomMetres: number | null
  say: string
}

export async function needsOf(
  checker: Checker,
  { document, gaps }: Arranged,
): Promise<{ answer: Answer; needs: Need[]; say: string[] }> {
  const [gap] = gaps
  const deep = 2.2
  const fit = await checkFit(checker, document, deep)
  const item = fit.items[fit.items.length - 1]
  const past = fit.past[fit.items.length - 1]
  const { name, missing, spec } = gap
  const blocked = item.runsInto.filter((hit) => hit.certain)
  if (blocked.length)
    return {
      answer: 'does not fit',
      needs: missing.map((dimension) => ({
        of: name,
        dimension,
        matters: false,
        roomMetres: null,
        say: `The ${dimension} of ${name} is missing, but it would not change the answer.`,
      })),
      say: [`${name} does not fit there, whatever its ${missing.join(' and ')}: ${blocked[0].say}.`],
    }
  const side = (name: Side) => item.sides.find((s) => s.side === name) as Clearance
  const small = 0.02
  const needs = missing.map((dimension): Need => {
    const pair: Side[] =
      dimension === 'width'
        ? ['left', 'right']
        : dimension === 'depth'
          ? ['back', 'front']
          : ['bottom', 'top']
    const open = pair.filter((name) => !side(name).touches)
    const ends = open.map((name) => past[sideNames.indexOf(name)])
    const limit =
      dimension === 'depth' ? deep : dimension === 'height' ? settings.upReach : settings.sideReach
    const free = small + ends.reduce((n, end) => n + (end ? Math.min(end.metres, limit) : limit), 0)
    const ended = ends.every((end) => end)
    const matters = dimension !== 'height' || !!spec.seated || ends.some((end) => end)
    const chair = dimension === 'depth' && spec.seated ? free - checker.rules.chairMetres : null
    const before =
      ended && ends[0]
        ? ` before ${[...new Set(ends.map((end) => called(end?.to ?? '')))].join(' and ')}`
        : ''
    return {
      of: name,
      dimension,
      matters,
      roomMetres: round(free),
      say: matters
        ? `How ${dimension === 'width' ? 'wide' : dimension === 'depth' ? 'deep' : 'high'} is ${name}? Its source does not say. Nothing Kumo saw is in the way for ${ended ? '' : 'at least '}${say(free)} m${before}${chair !== null && chair > 0 ? `, or ${say(chair)} m if a chair keeps ${say(checker.rules.chairMetres)} m in front of it` : ''}.`
        : `The ${dimension} of ${name} is missing. Nothing seen there depends on it, so give it as printed, or as an assumed number.`,
    }
  })
  const asked = needs.filter((need) => need.matters)
  return {
    answer: 'cannot tell',
    needs,
    say: [
      asked.length
        ? `Kumo cannot tell whether ${name} fits without its ${asked.map((need) => need.dimension).join(' and ')}.`
        : `${name} was not saved, because its ${missing.join(' and ')} is missing.`,
      ...needs.map((need) => need.say),
    ],
  }
}

const sentences = (text: string) => text.split(/[.?](?:\s|$)/).filter(Boolean).length

export function briefFit(fit: Fit) {
  const order: Usable[] = ['no', 'cannot tell', 'yes']
  const checks = [...fit.checks].sort((a, b) => order.indexOf(a.answer) - order.indexOf(b.answer))
  const misses = fit.answer === 'does not fit'
  const failing = checks.filter(
    (check) => check.answer === 'no' || (check.answer === 'cannot tell' && !misses),
  )
  const passing = checks.filter((check) => check.answer === 'yes')
  const told: Record<string, string> = {
    chair: 'a chair',
    in_use: 'the space it asks for',
    walk: 'the way to it',
    knees: 'knees',
    above: 'the space above it',
  }
  const passed = passing.filter((check) => told[check.check])
  const summary = passed.length
    ? `There is at least ${passed.map((check) => `${say(check.low ?? 0)} m for ${told[check.check]} (${check.check === 'in_use' ? 'asked for' : 'assumed need'} ${say(check.wanted ?? 0)} m)`).join(', ')}.`
    : ''
  const around = fit.items.flatMap(({ name, answer, sides }) => {
    const shown = sides.filter(
      (s) => (s.side === 'left' || s.side === 'right') && s.metres !== null && !s.touches,
    )
    return shown.length && answer !== 'does not fit'
      ? [`Around ${name}: ${shown.map((s) => s.say).join('; ')}.`]
      : []
  })
  const reasons = (code: Reason) =>
    fit.items
      .flatMap(({ why }) => why.filter((one) => one.code === code).map((one) => one.say))
      .slice(0, code === 'left_there' ? 2 : 1)
  const rest = fit.items.flatMap(({ name, answer, runsInto, tryMoving }) => [
    ...(answer === 'does not fit'
      ? runsInto
          .filter((hit) => hit.certain)
          .slice(1, 2)
          .map((hit) => `${name}: ${hit.say}.`)
      : []),
    ...(tryMoving ? [tryMoving.say] : []),
  ])
  const wrong = failing.filter((check) => check.answer === 'no')
  const lines = [
    ...rest,
    ...(misses ? [] : [...reasons('move_first'), ...reasons('left_there'), ...reasons('chair')]),
    ...failing.filter((check) => check.answer !== 'no').map((check) => check.say),
    ...(misses ? [] : [summary, ...around]),
  ].filter(Boolean)
  const same = new Map<string, string[]>()
  for (const { name, answer, say } of fit.items) {
    const key =
      answer === 'cannot tell' ? say.replace(name, '\u0000').replace('nothing else it', 'nothing it') : say
    same.set(key, [...(same.get(key) ?? []), name])
  }
  const either = (names: string[]) => listed(names).replace(/ and ([^,]*)$/, ' or $1')
  const verdicts = [...same].map(([key, names]) => {
    const more = fit.items.some(({ name, say }) => names.includes(name) && say.includes('nothing else it'))
    return key
      .replace('\u0000', () => either(names))
      .replace('nothing it', more ? 'nothing else it' : 'nothing it')
  })
  const standing = fit.items.filter(({ answer, offWall }) => answer === 'fits' && offWall)
  const must = [
    ...(standing.length
      ? [
          `${fit.items.length === 1 ? 'It' : listed(standing.map(({ name }) => name))} may stand up to ${len(settings.offWall)} off the wall.`,
        ]
      : []),
    ...fit.items.flatMap(({ why }) => why.filter((one) => one.code === 'assumed_size').map((one) => one.say)),
    ...wrong.map((check) => check.say),
  ]
  const total = (all: string[]) => all.reduce((sum, line) => sum + sentences(line), 0)
  const joined = (all: string[]) =>
    all.length ? [`${all.map((line) => line.replace(/\.$/, '')).join('; ')}.`] : []
  const having = (answer: Answer) => fit.items.filter((item) => item.answer === answer)
  const tight = total([...verdicts, ...must]) > settings.sentences
  const [good, bad, open] = [having('fits'), having('does not fit'), having('cannot tell')]
  const spoken = tight
    ? [
        ...joined(bad.map((item) => item.say)),
        ...(open.length
          ? [open[0].say.replace(open[0].name, () => either(open.map(({ name }) => name)))]
          : []),
        ...(good.length > 1 ? [`${listed(good.map(({ name }) => name))} fit.`] : good.map(({ say }) => say)),
      ]
    : verdicts
  spoken.push(...(total([...spoken, ...must]) > settings.sentences ? joined(must) : must))
  let count = total(spoken)
  for (const line of new Set(lines)) {
    const more = sentences(line)
    if (count + more > settings.sentences) continue
    spoken.push(line)
    count += more
  }
  const asks = [
    ...fit.asks,
    ...checks.flatMap((check): Ask[] =>
      check.settle && check.answer === 'cannot tell'
        ? [{ key: `${check.check} ${check.of}`, rank: 4, say: check.settle }]
        : [],
    ),
  ].sort((a, b) => a.rank - b.rank)
  const settle = new Map<string, string>()
  if (!misses) for (const ask of asks) if (!settle.has(ask.key)) settle.set(ask.key, ask.say)
  return {
    answer: fit.answer,
    ...(fit.usable ? { usable: fit.usable } : {}),
    say: spoken,
    settle: [...settle.values()].slice(0, settings.settle),
    photographs: [
      ...new Set(
        fit.items.flatMap((item) => [
          ...item.runsInto.flatMap((hit) => (hit.seenIn ? [hit.seenIn.frame] : [])),
          ...item.unseen.flatMap((one) => (one.frame === null ? [] : [one.frame])),
        ]),
      ),
    ].slice(0, 6),
    notes: fit.notes,
    ...(fit.items.some((item) => item.tryMoving)
      ? {
          tryMoving: fit.items.flatMap((item) =>
            item.tryMoving ? [{ id: item.id, where: { shift: item.tryMoving.shift } }] : [],
          ),
        }
      : {}),
  }
}

export const wordedDetail = ({ items, checks }: Pick<Fit, 'items' | 'checks'>) => ({
  items: items.map(({ id, sides, runsInto, why, unseen }) => ({
    id,
    sides: sides.map((side) => side.say),
    ...(runsInto.length ? { hits: runsInto.map((hit) => hit.say) } : {}),
    ...(why.length ? { why: why.map((one) => one.say) } : {}),
    ...(unseen.length ? { unseen: unseen.map((one) => one.say) } : {}),
  })),
  checks: checks.map((check) => check.say),
})

export function takenAway(room: Room, document: Document) {
  const freed = freedBy(room, document)
  const out = room.set.objects.filter((o) => freed.ids.has(o.id))
  const leaves = leavesFor(room, freed)
  const gone: boolean[] = []
  const hash = new Hash(0.05)
  for (const { box, bounds } of out) {
    const top = box.base[1] + box.height
    const region: Bounds = {
      low: [bounds[0] - 0.1, bounds[1] - 0.1, bounds[2] - 0.1],
      high: [bounds[3] + 0.1, top + 0.15, bounds[5] + 0.1],
    }
    eachSample(room, region, 0.025, (p, normal, t) => {
      hash.add(p, gone.push(leaves.of(t, p, normal)?.as === 'own' && !leaves.edge(p)) - 1)
    })
  }
  const taller = out.map((o) => ({ ...o.box, height: o.box.height + 0.1 }))
  const reach = Math.max(0, ...taller.map((box) => Math.hypot(box.width, box.depth) / 2 + 0.2))
  return {
    ids: [...freed.ids],
    boxes: out.map((o) => o.box),
    test(p: XYZ) {
      if (!taller.some((box) => Math.abs(p[0] - box.base[0]) < reach && Math.abs(p[2] - box.base[2]) < reach))
        return false
      if (!taller.some((box) => insideBox(box, p, 0.08))) return false
      const n = hash.nearest(p)
      return n < 0 ? out.some((o) => insideBox(o.box, p, 0.02)) : gone[n]
    },
  }
}
