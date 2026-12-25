import { classes, type Scan, type XYZ } from './capture.ts'
import { damagedNote } from './geometry.ts'
import type { RoomObject } from './object.ts'
import { type Arranged, axesOf, roomFor, type Room } from './layout.ts'
import {
  bestSight,
  routeGeometry,
  type RouteGeometry,
  type Sight,
  type Span,
  surroundings,
} from './obstruct.ts'
import { type Flat, planCell } from './plan.ts'
import type { SideName } from './product.ts'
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
  looseSeat: 0.9,
  seatWidth: 0.6,
  stoodOn: 0.1,
  belowFloor: 0.09,
  hung: 0.7,
  sights: 8,
  every: 23,
  widest: 0.8,
  body: 0.35,
  partReach: 0.12,
  underTop: 0.12,
  legReach: 0.14,
  panel: 0.09,
  facing: 0.7,
  thin: 0.05,
  most: 0.05,
  walkError: 0.07,
  mostTriangle: 12,
  kept: 12,
}
const round = (v: number) => Math.round(v * 1000) / 1000 + 0
const spot = (p: XYZ) => p.map(round) as XYZ
const say = (v: number) => v.toFixed(2)
const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const sideNames = ['left', 'right', 'bottom', 'top', 'back', 'front'] as const
export type Side = (typeof sideNames)[number]
const opposite: Record<Side, Side> = {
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
type Near = { at: XYZ; who: string; normal: XYZ; sure: boolean; mesh: boolean }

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

class Hash {
  private cells = new Map<number, number[]>()
  private around: number[][] = []
  private last = [Infinity, Infinity, Infinity]
  private cell: number
  private every: boolean
  constructor(cell: number, every = false) {
    this.cell = cell
    this.every = every
  }
  private near(p: ArrayLike<number>) {
    const i = Math.floor(p[0] / this.cell),
      j = Math.floor(p[1] / this.cell),
      k = Math.floor(p[2] / this.cell)
    if (this.last[0] === i && this.last[1] === j && this.last[2] === k) return this.around
    this.last = [i, j, k]
    this.around = []
    for (let x = i - 1; x <= i + 1; x++)
      for (let y = j - 1; y <= j + 1; y++)
        for (let z = k - 1; z <= k + 1; z++) {
          const list = this.cells.get(this.key(x, y, z))
          if (list) this.around.push(list)
        }
    return this.around
  }
  private key(i: number, j: number, k: number) {
    return ((i + 32768) * 65536 + j + 32768) * 65536 + k + 32768
  }
  add(p: ArrayLike<number>, id: number) {
    const key = this.key(
      Math.floor(p[0] / this.cell),
      Math.floor(p[1] / this.cell),
      Math.floor(p[2] / this.cell),
    )
    this.last[0] = Infinity
    let list = this.cells.get(key)
    if (!list) {
      list = []
      this.cells.set(key, list)
    }
    if (!this.every)
      for (let n = 0; n < list.length; n += 4)
        if (list[n] === p[0] && list[n + 1] === p[1] && list[n + 2] === p[2]) return
    list.push(p[0], p[1], p[2], id)
  }
  some(p: ArrayLike<number>, holds: (id: number) => boolean) {
    for (const list of this.near(p)) for (let n = 3; n < list.length; n += 4) if (holds(list[n])) return true
    return false
  }
  nearest(p: ArrayLike<number>, among?: (id: number) => boolean) {
    const [x, y, z] = [p[0], p[1], p[2]]
    let best = this.cell * this.cell,
      found = -1
    for (const list of this.near(p)) {
      for (let n = 0; n < list.length; n += 4) {
        const a = list[n] - x,
          b = list[n + 1] - y,
          c = list[n + 2] - z
        const gap = a * a + b * b + c * c
        if (gap < best && (!among || among(list[n + 3]))) {
          best = gap
          found = list[n + 3]
        }
      }
    }
    return found
  }
}

type Bounds = { low: XYZ; high: XYZ }

function eachSample(
  { set }: Room,
  { low, high }: Bounds,
  step: number,
  use: (p: XYZ, normal: XYZ, t: number) => void,
) {
  const { corners: c } = set
  for (let t = 0; t < set.total; t++) {
    const at = 9 * t
    if (Number.isNaN(c[at])) continue
    let outside = false
    for (let k = 0; k < 3 && !outside; k++) {
      const [a, b, d] = [c[at + k], c[at + 3 + k], c[at + 6 + k]]
      outside = Math.max(a, b, d) < low[k] || Math.min(a, b, d) > high[k]
    }
    if (outside) continue
    const u: XYZ = [c[at + 3] - c[at], c[at + 4] - c[at + 1], c[at + 5] - c[at + 2]],
      v: XYZ = [c[at + 6] - c[at], c[at + 7] - c[at + 1], c[at + 8] - c[at + 2]]
    const n: XYZ = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    const size = Math.hypot(...n)
    const longest = Math.max(Math.hypot(...u), Math.hypot(...v), Math.hypot(...minus(u, v)))
    if (!size || longest > settings.mostTriangle) continue
    const normal: XYZ = [n[0] / size, n[1] / size, n[2] / size]
    const count = Math.max(1, Math.ceil(longest / step))
    for (let i = 0; i <= count; i++)
      for (let j = 0; i + j <= count; j++) {
        const [s, r] = [i / count, j / count]
        const p: XYZ = [
          c[at] + u[0] * s + v[0] * r,
          c[at + 1] + u[1] * s + v[1] * r,
          c[at + 2] + u[2] * s + v[2] * r,
        ]
        if (p.every((x, k) => x >= low[k] && x <= high[k])) use(p, normal, t)
      }
  }
}

function namer({ set, plan }: Room) {
  return (t: number, p: XYZ) => {
    const own = set.owner[t]
    if (own >= 0) return set.objects[own].id
    const label = classes[set.label[t]] ?? 'unknown'
    if (label === 'wall' || label === 'window' || label === 'door') {
      const near = plan.walls.find(({ from, to, facing }) => {
        const off = (p[0] - from.at[0]) * facing[0] + (p[2] - from.at[1]) * facing[1]
        const long = Math.hypot(to.at[0] - from.at[0], to.at[1] - from.at[1])
        const along =
          ((p[0] - from.at[0]) * (to.at[0] - from.at[0]) + (p[2] - from.at[1]) * (to.at[1] - from.at[1])) /
          (long || 1)
        return Math.abs(off) < 0.12 && along > -0.12 && along < long + 0.12
      })
      return label === 'wall' ? (near?.id ?? 'a wall') : `a ${label}${near ? ` in ${near.id}` : ''}`
    }
    return label === 'unknown' ? 'something without a name' : `a ${label}`
  }
}

type Freed = { ids: Set<string>; with: string[]; loose: Set<string> }

function freedBy({ set }: Room, document: Document): Freed {
  const ids = new Set([
    ...(document.takeOut ?? []).map((t) => t.object),
    ...document.equipment.flatMap((e) => (e.moves ? [e.moves.object] : [])),
  ])
  const named = new Set(ids)
  for (let grew = true; grew; ) {
    grew = false
    for (const o of set.objects)
      if (o.on && ids.has(o.on) && !ids.has(o.id)) {
        ids.add(o.id)
        grew = true
      }
  }
  const loose = set.objects.filter(
    (o) =>
      o.kind === 'seat' &&
      o.standing &&
      o.box.width <= settings.looseSeat &&
      o.box.depth <= settings.looseSeat &&
      !ids.has(o.id),
  )
  return { ids, with: [...ids].filter((id) => !named.has(id)), loose: new Set(loose.map((o) => o.id)) }
}

function insideBox(
  o: { base: XYZ; width: number; height: number; depth: number; yawDegrees: number },
  p: XYZ,
  by = 0,
) {
  const { right, front } = axesOf(o.yawDegrees)
  const [x, z] = [p[0] - o.base[0], p[2] - o.base[2]]
  return (
    Math.abs(x * right[0] + z * right[1]) <= o.width / 2 + by &&
    Math.abs(x * front[0] + z * front[1]) <= o.depth / 2 + by &&
    p[1] >= o.base[1] - by &&
    p[1] <= o.base[1] + o.height + by
  )
}

function enclosure(room: Room, ids: Set<string>) {
  const cell = 0.05
  const things = room.set.objects.filter((o) => ids.has(o.id))
  const maps = things.map((o) => {
    const { right, front } = axesOf(o.box.yawDegrees)
    const reach = [0, 1, 2, 3, 4].map(() => new Map<string, number>())
    const frame = (p: XYZ): XYZ => {
      const [x, z] = [p[0] - o.box.base[0], p[2] - o.box.base[2]]
      return [x * right[0] + z * right[1], p[1] - o.box.base[1], x * front[0] + z * front[1]]
    }
    const keys = (q: XYZ) => {
      const [a, b, c] = q.map((v) => Math.round(v / cell))
      return [`${a} ${c}`, `${b} ${c}`, `${b} ${c}`, `${a} ${b}`, `${a} ${b}`]
    }
    const values = (q: XYZ) => [q[1], -q[0], q[0], -q[2], q[2]]
    return { o, reach, frame, keys, values }
  })
  const byId = new Map(maps.map((m) => [m.o.id, m]))
  return {
    add(id: string, p: XYZ) {
      const m = byId.get(id)
      if (!m) return
      const q = m.frame(p)
      const v = m.values(q)
      for (const [n, key] of m.keys(q).entries())
        m.reach[n].set(key, Math.max(m.reach[n].get(key) ?? -Infinity, v[n]))
    },
    inside(p: XYZ) {
      return maps.some((m) => {
        if (!insideBox(m.o.box, p)) return false
        const q = m.frame(p)
        const v = m.values(q)
        const beyond = m.keys(q).map((key, n) => (m.reach[n].get(key) ?? -Infinity) > v[n])
        return beyond[0] && beyond.slice(1).filter(Boolean).length >= 3
      })
    },
  }
}

function bulkUnder(room: Room, out: RoomObject[]) {
  const { set } = room
  const cell = 0.05
  const found = new Map<string, { below: number; at: (p: XYZ) => string; bulk: Set<string> }>()
  for (const o of out) {
    if (o.kind !== 'table') continue
    const { right, front } = axesOf(o.box.yawDegrees)
    const below = o.box.base[1] + o.box.height - settings.underTop
    const flat = (p: XYZ): Flat => {
      const [x, z] = [p[0] - o.box.base[0], p[2] - o.box.base[2]]
      return [x * right[0] + z * right[1], x * front[0] + z * front[1]]
    }
    const at = (p: XYZ) =>
      flat(p)
        .map((v) => Math.floor(v / cell))
        .join()
    const cells = new Map<string, Flat[]>()
    const [b, n] = [o.bounds, set.objects.indexOf(o)]
    eachSample(room, { low: [b[0], b[1], b[2]], high: [b[3], below, b[5]] }, 0.04, (p, _, t) => {
      if (set.owner[t] !== n) return
      const key = at(p)
      const list = cells.get(key)
      if (list) list.push(flat(p))
      else cells.set(key, [flat(p)])
    })
    const bulk = new Set<string>()
    const seen = new Set<string>()
    for (const start of cells.keys()) {
      if (seen.has(start)) continue
      seen.add(start)
      const group = [start]
      for (const key of group) {
        const [i, j] = key.split(',').map(Number)
        for (let a = i - 1; a <= i + 1; a++)
          for (let c = j - 1; c <= j + 1; c++) {
            const next = `${a},${c}`
            if (!cells.has(next) || seen.has(next)) continue
            seen.add(next)
            group.push(next)
          }
      }
      const points = group.flatMap((key) => cells.get(key) ?? [])
      const spread = [0, 1].map(
        (k) => Math.max(...points.map((p) => p[k])) - Math.min(...points.map((p) => p[k])),
      )
      const near = [o.box.width / 2, o.box.depth / 2].some((half, k) =>
        points.every((p) => half - Math.abs(p[k]) < settings.legReach),
      )
      if (Math.min(...spread) > settings.panel || (Math.max(...spread) > settings.legReach && !near))
        for (const key of group) bulk.add(key)
    }
    found.set(o.id, { below, at, bulk })
  }
  return (id: string, p: XYZ) => {
    const one = found.get(id)
    return !!one && p[1] < one.below && one.bulk.has(one.at(p))
  }
}

type Leaves = ReturnType<typeof leavesOf>
const gone = new WeakMap<Room, Map<string, Leaves>>()

function goneFrom(room: Room, freed: Freed) {
  const known = gone.get(room) ?? new Map<string, Leaves>()
  gone.set(room, known)
  const key = [...freed.ids].sort().join()
  const leaves = known.get(key) ?? leavesOf(room, freed)
  known.set(key, leaves)
  return leaves
}

function leavesOf(room: Room, { ids }: Freed) {
  const { set } = room
  const out = set.objects.filter((o) => ids.has(o.id))
  const own: { p: XYZ; normal: XYZ }[] = []
  const hash = new Hash(settings.partReach, true)
  for (const { bounds: b } of out)
    eachSample(room, { low: [b[0], b[1], b[2]], high: [b[3], b[4], b[5]] }, 0.04, (p, normal, t) => {
      if (set.owner[t] >= 0 && ids.has(set.objects[set.owner[t]].id)) hash.add(p, own.push({ p, normal }) - 1)
    })
  const partOf = (p: XYZ, normal: XYZ) =>
    out.some((o) => insideBox(o.box, p, 0.03)) &&
    hash.some(p, (id) => {
      const one = own[id]
      return dot(one.normal, normal) > 0.9 && Math.abs(dot(minus(p, one.p), one.normal)) < settings.contact
    })
  const bulky = bulkUnder(room, out)
  return (t: number, p: XYZ, normal: XYZ): 'own' | 'on top' | 'maybe' | null => {
    const holder = set.owner[t]
    if (holder >= 0) {
      if (!ids.has(set.objects[holder].id)) return null
      return bulky(set.objects[holder].id, p) ? 'maybe' : 'own'
    }
    if (partOf(p, normal)) return 'own'
    if (set.label[t] !== 0 && set.label[t] !== 4) return null
    const above = out.some((o) => {
      const top = o.box.base[1] + o.box.height
      return p[1] > top - 0.02 && p[1] < top + settings.stoodOn && insideBox({ ...o.box, height: 9 }, p)
    })
    return above ? 'on top' : null
  }
}

type Probe = { p: XYZ; item: number; solid: number; side: number; q: XYZ; under?: true }

function probesOf(items: Item[], front: number[]) {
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
      const reach = axis === 1 ? settings.upReach : side === 'front' ? front[n] : settings.sideReach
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
  probes: Probe[]
  spans: Span[]
  unknown: Uint8Array
  near: Near[]
  doubtful: Near[]
  hiddenBy: (p: XYZ) => string
  stoodOn: number
}

async function gather(
  room: Room,
  geometry: RouteGeometry,
  document: Document,
  front: number[],
): Promise<Seen> {
  const { scan, set } = room
  const items = itemsOf(document)
  const freed = freedBy(room, document)
  const corners = geometryOf(document).boxes.flatMap((box) => box.corners)
  const reach = [1.35, 1, 1.35].map((v, k) => (k === 1 ? v : Math.max(v, ...front.map((f) => f + 0.2))))
  const bounds: Bounds = {
    low: [0, 1, 2].map((k) => Math.min(...corners.map((p) => p[k])) - reach[k]) as XYZ,
    high: [0, 1, 2].map((k) => Math.max(...corners.map((p) => p[k])) + reach[k]) as XYZ,
  }
  const name = namer(room)
  const out = set.objects.filter((o) => freed.ids.has(o.id))
  const enclosed = enclosure(room, freed.ids)
  const leaves = goneFrom(room, freed)
  const at: XYZ[] = [],
    who: string[] = [],
    gone: boolean[] = [],
    maybe: boolean[] = [],
    normals: XYZ[] = []
  const hash = new Hash(0.05),
    goneHash = new Hash(settings.nearSurface)
  let stoodOn = 0
  eachSample(room, bounds, settings.sample, (p, normal, t) => {
    const left = leaves(t, p, normal)
    if (left === 'own' && set.owner[t] >= 0) enclosed.add(set.objects[set.owner[t]].id, p)
    if (left === 'on top') stoodOn++
    const n = at.push(p) - 1
    who.push(
      left === 'maybe'
        ? `something under ${set.objects[set.owner[t]].id}, which may be part of it,`
        : name(t, p),
    )
    maybe.push(left === 'maybe')
    gone.push(left === 'own' || left === 'on top')
    normals.push(normal)
    hash.add(p, n)
    if (gone[n]) goneHash.add(p, n)
  })
  const probes = probesOf(items, front)
  const { cells, spans } = await surroundings(
    scan,
    geometry,
    probes.map((probe) => probe.p),
    0.06,
  )
  const seats = set.objects.filter((o) => freed.loose.has(o.id))
  const near: Near[] = [],
    doubtful: Near[] = []
  for (const [n, p] of at.entries())
    if (!gone[n])
      (maybe[n] ? doubtful : near).push({
        at: p,
        who: who[n],
        normal: normals[n],
        sure: !maybe[n],
        mesh: true,
      })
  for (const cell of cells) {
    const n = hash.nearest(cell.centre)
    if (n >= 0 && gone[n]) continue
    const one: Near = {
      at: cell.centre,
      who:
        seats.find((o) => insideBox(o.box, cell.centre, 0.03) && (n < 0 || !isFloor(who[n])))?.id ??
        (n < 0 ? 'something the phone left out of its mesh' : who[n]),
      normal: cell.normal,
      sure: !cell.thin && !cell.loose && cell.count >= settings.least,
      mesh: false,
    }
    if (n >= 0 && maybe[n]) doubtful.push({ ...one, sure: false })
    else if (n < 0 && out.some((o) => insideBox(o.box, cell.centre, 0.03)))
      doubtful.push({ ...one, sure: false, who: 'something that may be part of what was taken out' })
    else near.push(one)
  }
  const unknown = Uint8Array.from(probes, ({ p, under, solid }, i) => {
    if (under || spans[i].open[0]) return 0
    if (goneHash.nearest(p) >= 0) return 0
    if (seats.some((o) => insideBox(o.box, p, solid < 0 ? 0.1 : 0.03))) return 0
    return enclosed.inside(p) ? 0 : 1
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
    return n < 0 ? 'something' : who[n]
  }
  return { room, items, freed, probes, spans, unknown, near, doubtful, hiddenBy, stoodOn }
}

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
  seenIn: { frame: number; x: number; y: number; time: number; sampleId: string } | null
  say: string
}
export type Unseen = {
  part: string
  size: XYZ
  middle: XYZ
  hiddenBy: string | null
  frame: number | null
  say: string
}

const isFloor = (who: string) => who === 'a floor'

type Shape = { solid: Solid; offset: XYZ }

function escapes(seen: Seen, shapes: Shape[], whole: Solid, what: string, sure: boolean) {
  const all = (sure ? seen.near.filter((one) => one.sure) : [...seen.near, ...seen.doubtful]).flatMap(
    (one) => (one.who === what ? [local(whole, one.at)] : []),
  )
  return sideNames.map((_, k) => {
    const [axis, sign] = [k >> 1, k % 2 ? 1 : -1]
    const lanes = shapes.map(({ solid, offset }) => ({
      from: -solid.half[axis] - sign * offset[axis],
      to: solid.half[axis] - sign * offset[axis],
      at: all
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

function hitsOf(seen: Seen, n: number) {
  const { items } = seen
  const { e, whole, solids } = items[n]
  const rests = e.rests ?? {}
  const moved = !!e.moves
  const groups = new Map<
    string,
    { sure: number; count: number; assumed: boolean; deep: Near; most: number; some: Near[] }
  >()
  const far = Math.hypot(...whole.half)
  const shapes = solids.map((solid) => ({ solid, offset: local(whole, solid.centre) }))
  for (const one of [...seen.near, ...seen.doubtful]) {
    if (seen.freed.loose.has(one.who)) continue
    const d = minus(one.at, whole.centre)
    if (Math.abs(d[0]) > far || Math.abs(d[1]) > far || Math.abs(d[2]) > far) continue
    const q = local(whole, one.at)
    if (q.some((v, k) => Math.abs(v) >= whole.half[k])) continue
    const contact = sideNames.some(
      (side, k) =>
        rests[side] &&
        whole.half[k >> 1] - (k % 2 ? 1 : -1) * q[k >> 1] < settings.contact &&
        ((!one.sure && whole.half[k >> 1] > settings.thin) ||
          isFloor(one.who) ||
          Math.abs(dot(one.normal, whole.axes[k >> 1])) > settings.facing),
    )
    if (contact) continue
    for (const { solid, offset } of shapes) {
      const own = q.map((v, k) => v - offset[k])
      const inner = Math.min(...own.map((v, k) => solid.half[k] - Math.abs(v)))
      if (inner <= 0.001) continue
      const group = groups.get(one.who) ?? {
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
  return [...groups].flatMap(([what, { sure, count, assumed, deep, some }]) => {
    if (count < 2) return []
    const need = escapes(seen, shapes, whole, what, sure > 0)
    let best = -1
    for (const [k, side] of sideNames.entries()) {
      if (rests[opposite[side]]) continue
      if (rests.bottom && k >> 1 === 1) continue
      if (best < 0 || need[k] < need[best]) best = k
    }
    if (best < 0) best = 5
    if (rests.bottom && isFloor(what)) best = 2
    const errors = sideNames.map(
      (side, k) => errorOver(2 * whole.half[k >> 1], moved) + (rests[side] ? settings.contact : 0),
    )
    const close = [0, 1, 4, 5, 3, 2].filter((k) => need[k] <= errors[k]).sort((a, b) => need[a] - need[b])
    const slight = close.find((k) => k !== 2) ?? close[0] ?? -1
    const side = slight < 0 ? best : slight
    const certain = slight < 0 && sure >= settings.least && !assumed && !Object.values(rests).includes(what)
    return [{ what, side: sideNames[side], metres: need[side], error: errors[side], certain, deep, some }]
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
    if (seen.freed.loose.has(one.who) || !one.sure) continue
    if (axis !== 1 && e.rests?.bottom && one.at[1] < floorY + settings.contact) continue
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
    const by = new Map<string, { count: number; frame: number }>()
    for (const { i } of own) {
      const { hidden } = spans[i]
      if (!hidden) continue
      const who = seen.hiddenBy(hidden.world)
      const known = by.get(who) ?? { count: 0, frame: hidden.frame }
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
        hiddenBy: most?.[0] ?? null,
        frame: most?.[1].frame ?? null,
        say: `The place for ${part} was not fully seen: up to ${say(size[0])} by ${say(size[2])} m of it, ${most ? `behind ${most[0]}` : 'where no camera looked'}.`,
        volume: size[0] * size[1] * size[2],
      },
    ]
  })
  return found.sort((a, b) => b.volume - a.volume).map(({ volume: _, ...one }) => one)
}

type Reason = 'too_close' | 'not_seen' | 'assumed_size' | 'no_floor' | 'no_wall' | 'no_support'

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
  tryMoving?: { shift: { right: number }; say: string }
}

const words: Record<Side, string> = {
  left: 'on its left',
  right: 'on its right',
  bottom: 'below it',
  top: 'above it',
  back: 'behind it',
  front: 'in front of it',
}

function described({ side, metres, low, high, to, unseen, touches, ...rest }: Cleared): Clearance {
  const where = words[side]
  const text = touches
    ? `${where}: against ${touches === 'floor' ? 'the floor' : touches}`
    : 'proposed' in rest && rest.proposed
      ? `${say(metres ?? 0)} m ${where}, to ${to}, as planned`
      : metres !== null
        ? `${say(metres)} m ${where}, likely ${say(low)} to ${say(high ?? metres)} m, to ${to}`
        : unseen === null
          ? `more than ${say(low)} m free ${where}`
          : low < 0.05
            ? `what is ${where} was not seen`
            : `at least ${say(low)} m free ${where}, not seen past that`
  return {
    side,
    metres: metres === null ? null : round(metres),
    low: round(low),
    high: high === null ? null : round(high),
    to,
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
const named = (who: string) => (who === 'floor' ? 'the floor' : who)

async function fitOf(seen: Seen, n: number, limits: number[]): Promise<{ item: FitItem; sides: Cleared[] }> {
  const { items, probes, spans } = seen
  const { e, whole, solids, name } = items[n]
  const why: FitItem['why'] = [],
    settle: string[] = []
  const hits = hitsOf(seen, n).sort((a, b) => Number(b.certain) - Number(a.certain) || b.metres - a.metres)
  const sides = sideNames.map((_, k) => clearanceOf(seen, n, k, limits[k]))
  const runsInto: Hit[] = []
  const about = (side: Side) => (side === 'top' || side === 'bottom' ? `the ${side}` : `its ${side} side`)
  for (const { what, side, metres, error, certain, deep, some } of hits.slice(0, 6)) {
    if (!certain && isFloor(what)) continue
    let at: Hit['seenIn'] = null
    for (const one of [deep, ...some]) at ??= await sightOf(seen, one)
    runsInto.push({
      what,
      side,
      metres: round(metres),
      low: round(Math.max(0, metres - error)),
      high: round(metres + error),
      certain,
      at: spot(deep.at),
      seenIn: at,
      say:
        certain && metres > 2 * whole.half[sideNames.indexOf(side) >> 1]
          ? `It stands where ${what} is.`
          : certain
            ? `It runs into ${what} by ${say(metres)} m at ${about(side)}, likely ${say(Math.max(0, metres - error))} to ${say(metres + error)} m.`
            : side === 'bottom' && e.rests?.bottom
              ? upper(
                  `${what} may stick up under it, by up to ${say(metres + error)} m. That is too close for this scan to tell.`,
                )
              : upper(
                  `${what} may be in the way at ${about(side)}, by up to ${say(metres + error)} m. That is too close for this scan to tell.`,
                ),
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
      say: `It runs into ${other.name}, which is also proposed, by ${say(deep)} m.`,
    })
  }
  const unsure = runsInto.filter((hit) => !hit.certain)
  const needs = (axis: number) => (axis === 0 ? 'width' : axis === 1 ? 'height' : 'depth')
  const tape = (k: number, to: string) => {
    const axis = k >> 1
    const other = sides[k ^ 1]
    const from = other.touches ?? other.to
    const long = 2 * whole.half[axis]
    return from
      ? `Measure from ${named(from)} to ${named(to)} with a tape${axis === 1 ? '' : `, at the height of ${name}`}. It needs more than its ${needs(axis)} of ${say(long)} m.`
      : `Measure with a tape from ${named(to)} to where the ${sideNames[k ^ 1]} side of ${name} will be. It needs more than ${say(long)} m.`
  }
  if (unsure.length) {
    why.push({ code: 'too_close', say: unsure[0].say })
    for (const { side, what } of unsure)
      settle.push(
        side === 'bottom' && e.rests?.bottom
          ? `Check that nothing sticks up from the floor where ${name} goes, near ${named(what)}.`
          : tape(sideNames.indexOf(side), what),
      )
  }
  for (const [k, cleared] of sides.entries()) {
    const { side, metres, error, to, touches } = cleared
    if (touches || metres === null || 'proposed' in cleared || !to) continue
    if (metres > error || runsInto.some((hit) => hit.what === to)) continue
    why.push({
      code: 'too_close',
      say: `The gap ${words[side]} to ${to} is ${say(metres)} m, and this scan can be out by ${say(error)} m.`,
    })
    settle.push(tape(k, to))
  }
  const unseen = unseenIn(seen, n)
  if (unseen.length) {
    const more = unseen.length - 1
    why.push({
      code: 'not_seen',
      say: `${unseen[0].say}${more ? ` So ${more === 1 ? 'was one other part' : `were ${more} other parts`} of it.` : ''}`,
    })
    settle.push(
      `Look at the place for ${unseen[0].part}${unseen[0].hiddenBy ? `, behind ${unseen[0].hiddenBy}` : ''}. If nothing stands or sticks out there, this is settled.`,
    )
  }
  const { product } = e
  if (product) {
    const assumed = (['width', 'depth', 'height'] as const).filter(
      (side) => product.size[side].from === 'assumed',
    )
    if (assumed.length) {
      const list = assumed.map((side) => `${side} of ${say(product.size[side].metres)} m`).join(' and ')
      why.push({ code: 'assumed_size', say: `Its ${list} is assumed, not read from a source.` })
      settle.push(`Find the ${assumed.join(' and ')} of ${name} in its specification.`)
    }
  }
  const drops = probes.flatMap((probe, i) =>
    probe.item === n && probe.under && spans[i].open[0] === 2 ? [probe] : [],
  )
  if (drops.length) {
    why.push({
      code: 'no_floor',
      say: 'The camera saw below the floor level under part of it, so it may not stand level there.',
    })
    settle.push(`Check that the floor under ${name} is one level.`)
  }
  if (e.rests && !Object.keys(e.rests).length) {
    why.push({
      code: 'no_support',
      say: 'Nothing holds it up there: it stands on nothing and touches no wall.',
    })
    settle.push(`Say what ${name} stands on or hangs from.`)
  }
  if (e.rests?.back && !e.rests.bottom && product && !product.light) {
    const { half } = whole
    let seenWall = 0,
      all = 0
    const columns = Math.max(2, Math.ceil(half[0] / 0.05))
    const rows = Math.max(1, Math.ceil(half[1] / 0.05))
    const wall = new Uint8Array(columns * rows)
    for (const one of seen.near) {
      if (!/wall/.test(one.who) || /window|door/.test(one.who)) continue
      const q = local(whole, one.at)
      if (Math.abs(q[2] + half[2]) > 0.06 || Math.abs(q[0]) >= half[0] || Math.abs(q[1]) >= half[1] + 0.05)
        continue
      const i = Math.min(columns - 1, Math.floor(((q[0] + half[0]) / (2 * half[0])) * columns))
      const j = Math.min(rows - 1, Math.max(0, Math.floor(((q[1] + half[1]) / (2 * half[1])) * rows)))
      wall[j * columns + i] = 1
    }
    for (const cell of wall) {
      all++
      seenWall += cell
    }
    if (seenWall / all < settings.hung) {
      why.push({
        code: 'no_wall',
        say: `Only ${Math.round((100 * seenWall) / all)}% of the wall it hangs on was seen behind it.`,
      })
      settle.push(`Check that there is solid wall behind all of ${name}.`)
    }
  }
  const certain = runsInto.filter((hit) => hit.certain)
  const answer: Answer = certain.length ? 'does not fit' : why.length ? 'cannot tell' : 'fits'
  let tryMoving: FitItem['tryMoving']
  const [first] = [...certain, ...unsure].filter((hit) => hit.side === 'left' || hit.side === 'right')
  const tight =
    why.some((w) => w.code === 'too_close') && !first
      ? sides.slice(0, 2).find((s) => s.metres !== null && !s.touches && s.metres <= s.error)
      : undefined
  const from = first?.side ?? tight?.side
  if (from) {
    const room = sides[from === 'left' ? 1 : 0]
    const by = (first ? first.high : 0) + 2 * errorOver(2 * whole.half[0], !!e.moves) - (tight?.metres ?? 0)
    if (!room.touches && room.low >= by) {
      const right = round(from === 'left' ? by : -by)
      tryMoving = {
        shift: { right },
        say: `${say(room.low)} m is free ${words[room.side]}, so moving it ${say(by)} m that way would clear ${first?.what ?? tight?.to}.`,
      }
    }
  }
  const listed = sides.map((one) => {
    const hit = certain.find((h) => h.side === one.side && h.what === one.to)
    const cleared = described(one)
    return hit
      ? {
          ...cleared,
          metres: -hit.metres,
          low: -hit.high,
          high: -hit.low,
          say: `${say(hit.metres)} m into ${hit.what} ${words[one.side]}`,
        }
      : cleared
  })
  const lead =
    answer === 'fits'
      ? `${name} fits.`
      : answer === 'does not fit'
        ? `${name} does not fit there. ${certain[0].say}`
        : `Kumo cannot tell whether ${name} fits. ${why.some((w) => w.code === 'too_close') ? '' : 'Nothing it saw is in the way. '}${why[0].say}`
  return {
    item: {
      id: e.id,
      name,
      answer,
      say: lead,
      sides: listed,
      runsInto,
      why,
      settle: certain.length ? [] : [...new Set(settle)],
      unseen: unseen.slice(0, 4),
      ...(tryMoving ? { tryMoving } : {}),
    },
    sides,
  }
}

type Rules = Record<RuleName, number>
export type Check = {
  check: 'chair' | 'in_use' | 'walk' | 'knees' | 'above' | 'door' | 'window' | 'opening' | 'front'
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
  for (const one of near) {
    if (seen.freed.loose.has(one.who) || !one.sure) continue
    if (one.at[1] < floorY + 0.05 || one.at[1] > floorY + 1.3) continue
    const q = local(whole, one.at)
    if (Math.abs(q[0]) > hx || q[2] < hz - 0.001) continue
    put(q[0], q[2] - hz, one.who)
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
    if (y < 0.05 || y > 1.3) continue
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
  const low = Math.max(0, best.who ? best.near - error : best.near)
  return {
    low,
    high: best.who ? best.near + error : null,
    who: best.who,
    at: best.at,
    unseen: !best.who && best.seen < reach,
  }
}

function judged(low: number, high: number | null, wanted: number): Usable {
  if (low >= wanted) return 'yes'
  return high !== null && high < wanted ? 'no' : 'cannot tell'
}

const ranged = (low: number, high: number | null) =>
  high === null ? `at least ${say(low)} m` : `${say(low)} to ${say(high)} m`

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
  const leaves = goneFrom(room, freed)
  eachSample(room, everywhere, 0.045, (p, normal, t) => {
    const own = set.owner[t]
    const left = leaves(t, p, normal)
    if (left === 'own' || left === 'on top' || (own >= 0 && freed.loose.has(set.objects[own].id))) return
    const k = indexOf(p[0], p[2])
    if (k >= 0) solid[k] = 1
  })
  for (const { solids } of items)
    for (const s of solids) {
      if (s.centre[1] - s.half[1] > floor + 1.8 || s.centre[1] + s.half[1] < floor + 0.12) continue
      const steps = [Math.ceil((2 * s.half[0]) / 0.04), Math.ceil((2 * s.half[2]) / 0.04)]
      for (let i = 0; i <= steps[0]; i++)
        for (let j = 0; j <= steps[1]; j++) {
          const p = placed(s, [(i / steps[0] - 0.5) * 2 * s.half[0], 0, (j / steps[1] - 0.5) * 2 * s.half[2]])
          const k = indexOf(p[0], p[2])
          if (k >= 0) solid[k] = 1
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
          say: `${of} stands ${say(Math.max(0, gap))} m in front of ${name}, and covers about ${share}% of it.`,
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
        say: `${of} leaves ${ranged(Math.max(0, gap - error), gap + error)} in front of ${name}${blocks ? ', which blocks the way through' : ''}.${kind === 'door' ? ' The scan does not show which way the door opens.' : ''}`,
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
      return [
        {
          check: 'front',
          of: name,
          answer: 'cannot tell',
          low: round(Math.max(0, gap - error)),
          high: round(gap + error),
          say: `${name} leaves ${ranged(Math.max(0, gap - error), gap + error)} in front of ${o.id}. The scan does not say whether ${o.id} has doors or drawers.`,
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
    hits[n].runsInto.some((hit) => hit.what === sides[n][3].to)
      ? 0
      : coveredShare(seen, item, rules.shelfMetres + 0.1),
  )
  const checks: Check[] = []
  for (const [n, item] of items.entries()) {
    const { e, whole, name, solids } = item
    const { product } = e
    if (product?.seated || product?.inUse) {
      const wanted = product.inUse?.front.metres ?? rules.chairMetres
      const front = frontRoom(seen, n, wanted + 0.3)
      const answer = judged(front.low, front.high, wanted)
      const end = front.who
        ? ` before ${front.who}`
        : front.unseen
          ? ', and what is past that was not seen'
          : ''
      const from = product.inUse
        ? `${say(wanted)} m its specification asks for`
        : `${say(wanted)} m Kumo assumes a chair needs`
      checks.push({
        check: product.inUse ? 'in_use' : 'chair',
        of: name,
        answer,
        low: round(front.low),
        high: front.high === null ? null : round(front.high),
        wanted,
        say: `There is ${ranged(front.low, front.high)} of free floor in front of ${name}${end}. That is ${answer === 'yes' ? 'enough for' : answer === 'no' ? 'less than' : 'too close to call against'} the ${from}.`,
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
      checks.push({
        check: 'walk',
        of: name,
        answer: passes,
        low: round(walk.low),
        high: round(walk.high),
        wanted: rules.walkMetres,
        say:
          passes === 'yes'
            ? `A person can walk from where the room was recorded to the front of ${name}. The way is at least ${say(walk.low)} m wide.`
            : passes === 'no'
              ? `The way from where the room was recorded to the front of ${name} is ${say(walk.high)} m wide at most, less than the ${say(rules.walkMetres)} m Kumo assumes a person needs.`
              : `Kumo cannot tell whether a person can reach the front of ${name}: the widest way it saw is ${ranged(walk.low, walk.high)}.`,
        ...(passes === 'cannot tell'
          ? { settle: `Walk the way to ${name} and measure its narrowest place.` }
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
      checks.push(
        knee === null
          ? {
              check: 'knees',
              of: name,
              answer: 'cannot tell',
              wanted: rules.kneeMetres,
              say: `The specification does not say how much clear height there is under ${name}.`,
              settle: `Find the clear height under ${name} in its specification.`,
            }
          : {
              check: 'knees',
              of: name,
              answer: knee >= rules.kneeMetres ? 'yes' : 'no',
              low: round(knee),
              high: round(knee),
              wanted: rules.kneeMetres,
              say: `There is ${round(knee)} m of clear height under ${name}, ${knee >= rules.kneeMetres ? 'enough for' : 'less than'} the ${rules.kneeMetres} m Kumo assumes knees need.`,
            },
      )
      const above = sides[n][3]
      const covers = 'proposed' in above || spans[n] >= 0.25
      if (above.metres !== null && above.to && covers) {
        const answer = judged(above.low, above.high, rules.shelfMetres)
        const taken = seen.room.set.objects.filter(
          (o) => seen.freed.with.includes(o.id) && o.box.height > above.low,
        )
        checks.push({
          check: 'above',
          of: name,
          answer,
          low: round(above.low),
          high: above.high === null ? null : round(above.high),
          wanted: rules.shelfMetres,
          say: `There is ${above.low === above.high ? `${say(above.low)} m` : ranged(above.low, above.high)} between the top of ${name} and ${above.to}, ${answer === 'yes' ? 'enough for' : answer === 'no' ? 'less than' : 'too close to call against'} the ${say(rules.shelfMetres)} m Kumo assumes.${taken.map((o) => ` ${o.id}, which stood on what was taken out, is ${say(o.box.height)} m high and would not go under it.`).join('')}`,
        })
      }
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

const limitsOf = (front: number) => [
  settings.sideReach,
  settings.sideReach,
  settings.upReach,
  settings.upReach,
  settings.sideReach,
  front,
]

function standing({ items, room, freed }: Seen, n: number) {
  const { whole, e } = items[n]
  if (e.rests?.bottom !== 'floor') return []
  return room.set.objects.flatMap((o) => {
    if (!freed.loose.has(o.id)) return []
    const q = local(whole, [o.box.base[0], whole.centre[1], o.box.base[2]])
    const reach = Math.min(o.box.width, o.box.depth) / 2
    return Math.abs(q[0]) < whole.half[0] + reach && Math.abs(q[2]) < whole.half[2] + reach ? [o.id] : []
  })
}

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

async function workOut({ room, geometry, rules }: Checker, given: Document, deep: number) {
  const document = resting(room, given)
  const front = document.equipment.map(({ product }) =>
    product?.seated || product?.inUse
      ? Math.max(deep, rules.chairMetres + 0.35, (product.inUse?.front.metres ?? 0) + 0.35)
      : Math.max(deep, settings.sideReach),
  )
  const seen = await gather(room, geometry, document, front)
  const all: FitItem[] = [],
    sides: Cleared[][] = []
  for (const n of seen.items.keys()) {
    const { item, sides: own } = await fitOf(seen, n, limitsOf(front[n]))
    all.push(item)
    sides.push(own)
  }
  const checks = usableChecks(seen, sides, all, rules)
  for (const [n, item] of all.entries()) {
    const ids = standing(seen, n)
    if (ids.length && item.answer === 'fits')
      item.say = `${item.name} fits, once ${ids.join(' and ')} ${ids.length === 1 ? 'is' : 'are'} moved out of the way.`
  }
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
  const { freed, stoodOn } = seen
  const notes = [
    ...(freed.with.length
      ? [
          `${freed.with.join(', ')} stood on what was taken out, so ${freed.with.length === 1 ? 'it is' : 'they are'} taken out too.`,
        ]
      : []),
    ...(stoodOn ? ['Small things without a name on top of what was taken out are left out as well.'] : []),
    ...[...new Set(all.flatMap((_, n) => standing(seen, n)))].map(
      (id) => `${id} stands where something goes. Kumo treats a small seat as a chair that can move.`,
    ),
    ...(seen.doubtful.length > 20
      ? [
          'Some depth readings where the old thing stood belong to nothing Kumo could name. They may be parts of it or something behind it.',
        ]
      : []),
    ...(geometry.damaged ? [`${damagedNote(geometry.damaged)} Something there may be missed.`] : []),
    ...(document.equipment.some((e) => e.rests?.back && !e.rests.bottom && !e.product?.light)
      ? ['A scan cannot show what is inside a wall or whether it can carry a load.']
      : []),
  ]
  const past = sides.map((own) => own.map((side) => ('past' in side ? side.past : null)))
  return { answer, usable, items: all, checks, notes, withThem: freed.with, past }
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
      say: [`${name} does not fit there, whatever its ${missing.join(' and ')}. ${blocked[0].say}`],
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
    const before = ended && ends[0] ? ` before ${[...new Set(ends.map((end) => end?.to))].join(' and ')}` : ''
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

export function briefFit(fit: Fit) {
  const lines = fit.items.flatMap((item) => {
    const { sides, answer, tryMoving, runsInto, why } = item
    const shown = sides.filter((s) => (s.side === 'left' || s.side === 'right') && !s.touches)
    const e = item
    return [
      e.say,
      ...(shown.some((s) => s.metres !== null || s.unseenFrom !== undefined) &&
      (answer === 'fits' || shown.some((s) => s.metres !== null))
        ? [`Around ${e.name}: ${shown.map((s) => s.say).join('; ')}.`]
        : []),
      ...(answer === 'does not fit'
        ? runsInto
            .filter((hit) => hit.certain)
            .slice(1, 3)
            .map((hit) => hit.say)
        : why.slice(1, 3).map((one) => one.say)
      ).map((text) => `${e.name}: ${text}`),
      ...(tryMoving ? [`${e.name}: ${tryMoving.say}`] : []),
    ]
  })
  const order: Usable[] = ['no', 'cannot tell', 'yes']
  const checks = [...fit.checks].sort((a, b) => order.indexOf(a.answer) - order.indexOf(b.answer))
  return {
    answer: fit.answer,
    ...(fit.usable ? { usable: fit.usable } : {}),
    say: [
      ...new Set([
        ...lines,
        ...checks
          .filter((check) => fit.answer !== 'does not fit' || check.answer === 'no')
          .map((check) => check.say),
      ]),
    ],
    settle: [
      ...new Set([
        ...fit.items.flatMap((item) => item.settle),
        ...checks.flatMap((check) =>
          check.settle && check.answer === 'cannot tell' && fit.answer !== 'does not fit'
            ? [check.settle]
            : [],
        ),
      ]),
    ].slice(0, 8),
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

export function takenAway(room: Room, document: Document) {
  const freed = freedBy(room, document)
  const out = room.set.objects.filter((o) => freed.ids.has(o.id))
  const leaves = goneFrom(room, freed)
  const gone: boolean[] = []
  const hash = new Hash(0.05)
  for (const { box, bounds } of out) {
    const top = box.base[1] + box.height
    const region: Bounds = {
      low: [bounds[0] - 0.1, bounds[1] - 0.1, bounds[2] - 0.1],
      high: [bounds[3] + 0.1, top + settings.stoodOn + 0.05, bounds[5] + 0.1],
    }
    eachSample(room, region, 0.025, (p, normal, t) => {
      const left = leaves(t, p, normal)
      hash.add(p, gone.push(left === 'own' || left === 'on top') - 1)
    })
  }
  const taller = out.map((o) => ({ ...o.box, height: o.box.height + settings.stoodOn }))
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
