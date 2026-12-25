import { classes, type XYZ } from './capture.ts'
import { axesOf, type Room } from './layout.ts'
import type { RoomObject } from './object.ts'
import type { Flat } from './plan.ts'
import type { Document } from './proposal.ts'

const settings = {
  mostTriangle: 12,
  looseSeat: 0.75,
  hollow: 0.25,
  contact: 0.03,
  stoodOn: 0.1,
  underTop: 0.12,
  overTop: 0.03,
  beyond: 0.035,
  aside: 0.05,
  closed: 0.6,
  reaches: 0.05,
  topShare: 0.25,
  topLike: 0.9,
  jut: 0.08,
  jutRun: 0.1,
  legReach: 0.14,
  panel: 0.09,
  floorCell: 0.25,
  level: 0.03,
  upright: 0.7,
  onWall: 0.04,
  nearWall: 0.12,
  aligned: 0.6,
  outline: 0.04,
  above: 0.8,
  mostly: 0.6,
  reachesFloor: 0.14,
  least: 6,
  together: 0.1,
  edge: 0.12,
  atWall: [0.05, 0.1, 0.15, 0.2],
  edgeUp: 0.06,
  edgeDown: 0.1,
}
export const edgeOf = 'edge-of-'
export const endOf = 'end-of-'
export const flatAt = 'flat-at-'
export const unlabelled = 'unlabelled'
const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]

export class Hash {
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
        if (list[n] === p[0] && list[n + 1] === p[1] && list[n + 2] === p[2]) return false
    list.push(p[0], p[1], p[2], id)
    return true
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

export type Bounds = { low: XYZ; high: XYZ }

export function eachSample(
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

export type Freed = { ids: Set<string>; roots: string[]; with: string[]; loose: Set<string> }

export function freedBy(room: Room, document: Document): Freed {
  const { set } = room
  const ids = new Set([
    ...(document.takeOut ?? []).map((t) => t.object),
    ...document.equipment.flatMap((e) => (e.moves ? [e.moves.object] : [])),
  ])
  const going = new Set(ids)
  const restsOn = (o: RoomObject, id: string) => {
    const holder = set.objects.find((other) => other.id === id)
    return !!holder && o.box.base[1] < topOf(holder) + settings.stoodOn
  }
  for (let grew = true; grew; ) {
    grew = false
    for (const o of set.objects)
      if (o.on && going.has(o.on) && !going.has(o.id) && restsOn(o, o.on)) {
        going.add(o.id)
        grew = true
      }
  }
  return {
    ids,
    roots: [...ids],
    with: [...going].filter((id) => !ids.has(id)),
    loose: new Set(set.objects.filter((o) => !going.has(o.id) && likeChair(room, o)).map((o) => o.id)),
  }
}

const chairs = new WeakMap<RoomObject, boolean>()

function likeChair(room: Room, o: RoomObject) {
  if (o.kind !== 'seat' || !o.standing) return false
  const { width, depth, height, base } = o.box
  if (Math.max(width, depth) > settings.looseSeat || height < 0.35 || height > 1.4) return false
  const known = chairs.get(o)
  if (known !== undefined) return known
  const n = room.set.objects.indexOf(o)
  const cells = new Set<string>()
  const b = o.bounds
  eachSample(
    room,
    { low: [b[0], base[1] + 0.12, b[2]], high: [b[3], base[1] + 0.34, b[5]] },
    0.03,
    (p, _, t) => {
      if (room.set.owner[t] === n) cells.add(`${Math.floor(p[0] / 0.05)} ${Math.floor(p[2] / 0.05)}`)
    },
  )
  const hollow = (cells.size * 0.05 ** 2) / (width * depth) < settings.hollow
  chairs.set(o, hollow)
  return hollow
}

export function insideBox(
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

export function enclosure(room: Room, ids: Set<string>) {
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

const floors = new WeakMap<Room, (x: number, z: number) => number>()

export function floorUnder(room: Room) {
  const known = floors.get(room)
  if (known) return known
  const { plan, ground } = room
  const cell = settings.floorCell
  const heights = new Map<string, number[]>()
  const at = (v: number) => Math.floor(v / cell)
  for (const [x, y, z] of ground) {
    const key = `${at(x)} ${at(z)}`
    const list = heights.get(key)
    if (list) list.push(y)
    else heights.set(key, [y])
  }
  const usual = plan.heights.floor ?? 0
  const worked = new Map<string, number>()
  const height = (x: number, z: number) => {
    const [i, j] = [at(x), at(z)]
    const key = `${i} ${j}`
    let y = worked.get(key)
    if (y === undefined) {
      const near = [-1, 0, 1].flatMap((a) =>
        [-1, 0, 1].flatMap((b) => heights.get(`${i + a} ${j + b}`) ?? []),
      )
      near.sort((a, b) => a - b)
      y = near.length < settings.least ? usual : near[near.length >> 1]
      worked.set(key, y)
    }
    return y
  }
  floors.set(room, height)
  return height
}

export function structureOf(room: Room) {
  const { walls } = room.plan
  const floor = floorUnder(room)
  const lines = walls.map(({ id, from, to, facing }) => {
    const long = Math.hypot(to.at[0] - from.at[0], to.at[1] - from.at[1]) || 1
    return {
      id,
      from: from.at,
      facing,
      long,
      run: [(to.at[0] - from.at[0]) / long, (to.at[1] - from.at[1]) / long],
    }
  })
  const lineNear = (p: XYZ, within: number, normal?: XYZ) =>
    lines.find(({ from, facing, run, long }) => {
      const [x, z] = [p[0] - from[0], p[2] - from[1]]
      if (Math.abs(x * facing[0] + z * facing[1]) > within) return false
      if (normal && Math.abs(normal[0] * facing[0] + normal[2] * facing[1]) < settings.aligned) return false
      const along = x * run[0] + z * run[1]
      return along > -settings.nearWall && along < long + settings.nearWall
    })
  const wallNear = (p: XYZ, within: number, normal?: XYZ) => lineNear(p, within, normal)?.id
  const isFloor = (p: XYZ, normal: XYZ) => {
    const above = p[1] - floor(p[0], p[2])
    return above < settings.level && (above < 0.02 || Math.abs(normal[1]) > settings.upright)
  }
  return { lineNear, wallNear, isFloor, floor }
}
type Structure = ReturnType<typeof structureOf>

export function nameAt(room: Room, { wallNear, isFloor }: Structure, freed: Freed) {
  const { set } = room
  const boxes = set.objects.filter((o) => o.standing && !freed.ids.has(o.id) && o.kind !== 'table')
  return (p: XYZ, normal: XYZ, t: number) => {
    const own = t < 0 ? -1 : set.owner[t]
    if (own >= 0) return set.objects[own].id
    if (isFloor(p, normal)) return 'floor'
    const label = t < 0 ? 'unknown' : (classes[set.label[t]] ?? 'unknown')
    if (label === 'window' || label === 'door') {
      const wall = wallNear(p, settings.nearWall)
      return `a ${label}${wall ? ` in ${wall}` : ''}`
    }
    const wall = wallNear(p, settings.onWall, normal)
    if (wall) return wall
    if (label === 'wall') return wallNear(p, settings.nearWall) ?? 'a wall'
    if (label === 'ceiling') return 'the ceiling'
    return boxes.find((o) => insideBox(o.box, p, settings.contact))?.id ?? unlabelled
  }
}

function topOf({ kind, box, plan }: RoomObject) {
  const whole = box.base[1] + box.height
  return kind === 'table' && plan?.top ? Math.min(whole, box.base[1] + plan.top) : whole
}

type Cell = { points: { flat: Flat; y: number }[]; high: number }
type Lump = { low: number; high: number; cells: Set<string> }
type Rect = [number, number, number, number]
export type Body = {
  level: number
  of: (
    p: XYZ,
    normal: XYZ,
  ) => { part: 'own' | 'above' | 'beside' } | { part: 'below'; lump: number } | { part: 'flat'; wall: string }
  lumps: Lump[]
  covers: (p: XYZ) => boolean
}

function groupsOf(cells: { keys: () => Iterable<string>; has: (key: string) => boolean }) {
  const seen = new Set<string>()
  const groups: string[][] = []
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
    groups.push(group)
  }
  return groups
}

const bodies = new WeakMap<RoomObject, Body | null>()

export function bodyOf(room: Room, o: RoomObject) {
  const known = bodies.get(o)
  if (known !== undefined) return known
  const body = findBody(room, o)
  bodies.set(o, body)
  return body
}

function findBody(room: Room, o: RoomObject): Body | null {
  const { set } = room
  const n = set.objects.indexOf(o)
  const structure = structureOf(room)
  const cell = 0.05
  const { right, front } = axesOf(o.box.yawDegrees)
  const flat = (p: XYZ): Flat => {
    const [x, z] = [p[0] - o.box.base[0], p[2] - o.box.base[2]]
    return [x * right[0] + z * right[1], x * front[0] + z * front[1]]
  }
  const at = (q: Flat) => q.map((v) => Math.floor(v / cell)).join()
  const own: { q: Flat; y: number; normal: XYZ; mine: boolean }[] = []
  const b = o.bounds
  eachSample(
    room,
    { low: [b[0] - 0.05, b[1] - 0.1, b[2] - 0.05], high: [b[3] + 0.05, b[4] + 0.05, b[5] + 0.05] },
    0.04,
    (p, normal, t) => {
      const mine = set.owner[t] === n
      if (!mine && (set.owner[t] >= 0 || !insideBox({ ...o.box, height: 9 }, p, settings.outline))) return
      if (structure.isFloor(p, normal) || structure.wallNear(p, settings.contact, normal)) return
      own.push({ q: flat(p), y: p[1], normal, mine })
    },
  )
  const floor = o.box.base[1]
  const levels = new Map<number, Set<string>>()
  const step = 0.02
  for (const { q, y, normal, mine } of own) {
    if (!mine || normal[1] < settings.upright || y < floor + settings.stoodOn) continue
    const k = Math.round(y / step)
    for (const near of [k - 1, k, k + 1]) {
      const list = levels.get(near)
      if (list) list.add(at(q))
      else levels.set(near, new Set([at(q)]))
    }
  }
  const most = Math.max(0, ...[...levels.values()].map((list) => list.size))
  const table = o.kind === 'table' && o.plan?.top
  const area = (o.box.width * o.box.depth) / cell ** 2
  if (!table && most < settings.topShare * area) return null
  const wide = [...levels].filter(([, list]) => list.size >= settings.topLike * most).map(([k]) => k)
  let level = table ? topOf(o) : Math.min(...wide) * step
  const near = own.filter(
    ({ y, normal, mine }) => mine && normal[1] > settings.upright && Math.abs(y - level) < 0.04,
  )
  const top = new Map<string, Flat[]>()
  for (const { q } of near) {
    const list = top.get(at(q))
    if (list) list.push(q)
    else top.set(at(q), [q])
  }
  const [widest] = groupsOf(top).sort((a, c) => c.length - a.length)
  if (!widest) return null
  const chosen = widest.flatMap((key) => top.get(key) ?? [])
  const heights = near.map(({ y }) => y).sort((a, c) => a - c)
  if (!table) level = heights[Math.floor(heights.length * 0.75)]
  const trimmed = (k: 0 | 1) => {
    const all = chosen.map((q) => q[k]).sort((a, c) => a - c)
    return [all[Math.floor(all.length * 0.005)], all[Math.ceil(all.length * 0.995) - 1]]
  }
  const [[u0, u1], [v0, v1]] = [trimmed(0), trimmed(1)]
  const rect: Rect = [u0, v0, u1, v1]
  if (juts(room, o, chosen, rect)) return null
  const beside = ([u, v]: Flat, by: number) => u < u0 - by || u > u1 + by || v < v0 - by || v > v1 + by
  const below = level - settings.underTop
  const sideOf = ([u, v]: Flat, normal: XYZ) => {
    const across = Math.abs(normal[0] * right[0] + normal[2] * right[1])
    const deep = Math.abs(normal[0] * front[0] + normal[2] * front[1])
    return [u - u0, u1 - u, v - v0, v1 - v].findIndex(
      (gap, k) => Math.abs(gap) < settings.aside && (k < 2 ? across : deep) > settings.aligned,
    )
  }
  const faces = [0, 1, 2, 3].map(() => new Set<string>())
  for (const { q, y, normal } of own) {
    const k = sideOf(q, normal)
    if (k >= 0 && y < below && !beside(q, settings.beyond))
      faces[k].add(`${Math.floor((k < 2 ? q[1] - v0 : q[0] - u0) / 0.1)} ${Math.floor((y - floor) / 0.1)}`)
  }
  const closed = faces.map((list, k) => {
    const long = Math.ceil((k < 2 ? v1 - v0 : u1 - u0) / 0.1)
    const tall = Math.max(1, Math.round((below - floor) / 0.1))
    const last = Math.floor((below - floor) / 0.1 - 0.5)
    const upper = [...list].filter((key) => Number(key.split(' ')[1]) === last).length
    return list.size > settings.closed * long * tall && upper > settings.closed * long
  })
  const walls = [0, 1, 2, 3].map((side) => {
    const axis = side < 2 ? right : front
    const out = side % 2 ? 1 : -1
    const normal: XYZ = [axis[0] * out, 0, axis[1] * out]
    for (const share of [0.5, 0.2, 0.8]) {
      const u = side < 2 ? [u0, u1][side] : u0 + (u1 - u0) * share
      const v = side < 2 ? v0 + (v1 - v0) * share : [v0, v1][side - 2]
      const p: XYZ = [
        o.box.base[0] + right[0] * u + front[0] * v,
        floor,
        o.box.base[2] + right[1] * u + front[1] * v,
      ]
      for (const within of settings.atWall) {
        const wall = structure.lineNear(p, within, normal)
        if (wall && wall.facing[0] * normal[0] + wall.facing[1] * normal[2] < 0) return wall.id
      }
    }
    return null
  })
  const margins = closed.map((is, side) => (is && !walls[side] ? settings.aside : -0.005))
  const cells = new Map<string, Cell>()
  const above = new Set<string>()
  for (const { q, y, normal } of own) {
    if (beside(q, settings.beyond)) continue
    if (y > level + settings.overTop) above.add(at(q))
    if (y > below || closed[sideOf(q, normal)]) continue
    const key = at(q)
    const known = cells.get(key) ?? { points: [], high: -Infinity }
    known.points.push({ flat: q, y })
    known.high = Math.max(known.high, y)
    cells.set(key, known)
  }
  const lumps: Lump[] = []
  const lumpOf = new Map<string, number>()
  const flatOf = new Map<string, string>()
  for (const group of groupsOf(cells)) {
    const points = group.flatMap((key) => cells.get(key)?.points ?? [])
    const range = (value: (one: (typeof points)[number]) => number) =>
      points.reduce(
        (r, one) => [Math.min(r[0], value(one)), Math.max(r[1], value(one))],
        [Infinity, -Infinity],
      )
    const [low, high] = range((one) => one.y)
    const ends = [0, 1].map((k) => range((one) => one.flat[k]))
    const spread = ends.map(([from, to]) => to - from)
    const long = spread[0] > spread[1] ? 0 : 1
    const by = [
      Math.min(Math.abs(ends[0][0] - u0), Math.abs(u1 - ends[0][1])),
      Math.min(Math.abs(ends[1][0] - v0), Math.abs(v1 - ends[1][1])),
    ]
    const upTo = below - settings.reaches
    const reaching = group.filter((key) => (cells.get(key)?.high ?? 0) > upTo).length / group.length
    const goesOn = group.some((key) => above.has(key))
    const leg = Math.max(...spread) <= settings.legReach && Math.min(...by) < settings.legReach && high > upTo
    const panel =
      spread[1 - long] <= settings.panel &&
      by[1 - long] < settings.legReach &&
      reaching > settings.closed &&
      spread[long] > settings.closed * (long === 0 ? u1 - u0 : v1 - v0)
    if (panel) {
      const [low, high] = ends[1 - long]
      const [from, to] = long === 0 ? [v0, v1] : [u0, u1]
      const side = (long === 0 ? 2 : 0) + (Math.abs(low - from) < Math.abs(to - high) ? 0 : 1)
      const wall = walls[side]
      if (wall) for (const key of group) flatOf.set(key, wall)
      continue
    }
    if (leg && !goesOn) continue
    for (const key of group) lumpOf.set(key, lumps.length)
    lumps.push({ low, high, cells: new Set(group) })
  }
  return {
    level,
    lumps,
    covers(p) {
      const [u, v] = flat(p)
      return [u - u0, u1 - u, v - v0, v1 - v].every((gap, k) => gap > -margins[k])
    },
    of(p, normal) {
      const q = flat(p)
      if (beside(q, settings.beyond)) return { part: 'beside' }
      if (p[1] > level + settings.overTop) return { part: 'above' }
      if (p[1] > below + 0.02) return { part: 'own' }
      const side = sideOf(q, normal)
      const wall = closed[side] ? walls[side] : flatOf.get(at(q))
      if (wall) return { part: 'flat', wall }
      if (closed[side]) return { part: 'own' }
      const lump = lumpOf.get(at(q))
      return lump === undefined ? { part: 'own' } : { part: 'below', lump }
    },
  }
}

function juts(room: Room, o: RoomObject, top: Flat[], [u0, v0, u1, v1]: Rect) {
  const structure = structureOf(room)
  const { right, front } = axesOf(o.box.yawDegrees)
  const world = (u: number, v: number): XYZ => [
    o.box.base[0] + right[0] * u + front[0] * v,
    o.box.base[1],
    o.box.base[2] + right[1] * u + front[1] * v,
  ]
  const middle: Flat = [(u0 + u1) / 2, (v0 + v1) / 2]
  const sides = [
    { k: 0 as const, end: u0, sign: -1, at: world(u0, middle[1]) },
    { k: 0 as const, end: u1, sign: 1, at: world(u1, middle[1]) },
    { k: 1 as const, end: v0, sign: -1, at: world(middle[0], v0) },
    { k: 1 as const, end: v1, sign: 1, at: world(middle[0], v1) },
  ]
  return sides.some(({ k, end, sign, at }) => {
    if (structure.wallNear(at, 0.2)) return false
    const [from, to] = k === 0 ? [v0, v1] : [u0, u1]
    const count = Math.max(1, Math.round((to - from) / settings.aside))
    const reach = new Float64Array(count).fill(-Infinity)
    for (const q of top) {
      const i = Math.min(count - 1, Math.max(0, Math.floor(((q[1 - k] - from) / (to - from)) * count)))
      reach[i] = Math.max(reach[i], sign * q[k])
    }
    const short = [...reach].map((v) => sign * end - v > settings.jut)
    const run = Math.max(2, Math.round(settings.jutRun / settings.aside))
    return short.slice(0, run).every(Boolean) || short.slice(-run).every(Boolean)
  })
}

export type Staying = { as: 'left' | 'under'; who: string; high?: number }
export type Leaving = Staying | { as: 'own'; who: string }
const own: Leaving = { as: 'own', who: '' }

export type Leaves = {
  of: (t: number, p: XYZ, normal: XYZ) => Leaving | null
  loose: (p: XYZ, normal: XYZ) => Leaving | null
  edge: (p: XYZ) => Staying | null
  covers: (p: XYZ) => boolean
}
const worked = new WeakMap<Room, Map<string, Leaves>>()

export function leavesFor(room: Room, freed: Freed) {
  const known = worked.get(room) ?? new Map<string, Leaves>()
  worked.set(room, known)
  const key = [...freed.ids].sort().join()
  const leaves = known.get(key) ?? leavesOf(room, freed)
  known.set(key, leaves)
  return leaves
}

function leavesOf(room: Room, { ids, with: carried, loose }: Freed): Leaves {
  const { set } = room
  const structure = structureOf(room)
  const base = set.objects.filter((o) => ids.has(o.id))
  const stands = new Set(base.filter((o) => o.on && ids.has(o.on)).map((o) => o.id))
  const mains = base
    .filter((o) => !stands.has(o.id))
    .map((o) => {
      const body = bodyOf(room, o)
      const top = body?.level ?? topOf(o)
      const tallest = Math.max(
        top + settings.above,
        o.box.base[1] + o.box.height,
        ...set.objects.flatMap((other) =>
          carried.includes(other.id) || stands.has(other.id) ? [other.box.base[1] + other.box.height] : [],
        ),
      )
      return { o, body, top, box: { ...o.box, height: tallest - o.box.base[1] } }
    })
  const outlineAt = (p: XYZ, by: number) => mains.find(({ box }) => insideBox(box, p, by))
  const standing = new Map<string, Staying>(carried.map((id) => [id, { as: 'left', who: id }]))
  for (const o of set.objects) {
    if (ids.has(o.id) || loose.has(o.id) || standing.has(o.id)) continue
    const { right, front } = axesOf(o.box.yawDegrees)
    let inside = 0
    for (let i = 0; i < 5; i++)
      for (let j = 0; j < 5; j++) {
        const [a, b] = [((i + 0.5) / 5 - 0.5) * o.box.width, ((j + 0.5) / 5 - 0.5) * o.box.depth]
        const p: XYZ = [
          o.box.base[0] + right[0] * a + front[0] * b,
          o.box.base[1] + 0.01,
          o.box.base[2] + right[1] * a + front[1] * b,
        ]
        if (outlineAt(p, settings.outline)) inside++
      }
    if (inside / 25 < settings.mostly) continue
    const under = o.standing && mains.some(({ top }) => o.box.base[1] + o.box.height < top)
    standing.set(o.id, { as: under ? 'under' : 'left', who: o.id, high: o.box.height })
  }
  const left: Staying = { as: 'left', who: unlabelled }
  const edgeAt = (p: XYZ): Staying | null => {
    const level = mains.filter(({ top }) => p[1] > top - settings.edgeDown && p[1] < top + settings.edgeUp)
    if (!level.length || structure.wallNear(p, settings.contact)) return null
    const wall = structure.lineNear(p, settings.edge)
    if (!wall) return null
    const { facing } = wall
    const nearer: XYZ = [p[0] + facing[0] * settings.edge, p[1], p[2] + facing[1] * settings.edge]
    const held = level.some(({ box }) => [p, nearer].some((q) => insideBox(box, q, settings.outline)))
    return held ? { as: 'left', who: `${edgeOf}${wall.id}` } : null
  }
  const within = ({ o, body }: (typeof mains)[number], p: XYZ, normal: XYZ): Leaving => {
    if (!body) return { as: 'left', who: `${endOf}${o.id}` }
    const found = body.of(p, normal)
    if (found.part === 'own') return own
    if (found.part === 'flat') return { as: 'left', who: `${flatAt}${found.wall}` }
    if (found.part !== 'below') return left
    const lump = body.lumps[found.lump]
    return lump.low - o.box.base[1] < settings.reachesFloor
      ? {
          as: 'under',
          who: `${unlabelled}-under-${mains.findIndex((m) => m.o === o) + 1}-${found.lump + 1}`,
          high: lump.high - o.box.base[1],
        }
      : left
  }
  const looseAt = (p: XYZ, normal: XYZ): Leaving | null => {
    if (structure.isFloor(p, normal)) return null
    const edge = edgeAt(p)
    if (edge) return edge
    const main = outlineAt(p, settings.outline)
    if (!main || structure.wallNear(p, settings.onWall, normal)) return null
    return main.body ? within(main, p, normal) : left
  }
  return {
    of(t, p, normal) {
      const holder = set.owner[t]
      if (holder < 0) return looseAt(p, normal)
      const { id } = set.objects[holder]
      if (loose.has(id)) return null
      if (stands.has(id)) return own
      const main = mains.find(({ o }) => o.id === id)
      if (!main) return standing.get(id) ?? (outlineAt(p, 0) ? { as: 'left', who: id } : null)
      if (structure.isFloor(p, normal) || structure.wallNear(p, settings.contact, normal)) return own
      return within(main, p, normal)
    },
    loose: looseAt,
    edge: edgeAt,
    covers: (p) =>
      mains.some(({ body }) => body?.covers(p)) ||
      base.some((o) => stands.has(o.id) && insideBox(o.box, p, settings.aside)),
  }
}

export function clusters<T extends { at: XYZ; who: string }>(all: T[]) {
  const cell = settings.together
  const cells = new Map<string, T[]>()
  for (const one of all) {
    if (one.who !== unlabelled) continue
    const key = one.at.map((v) => Math.floor(v / cell)).join()
    const list = cells.get(key)
    if (list) list.push(one)
    else cells.set(key, [one])
  }
  let count = 0
  const seen = new Set<string>()
  for (const start of cells.keys()) {
    if (seen.has(start)) continue
    seen.add(start)
    count++
    const group = [start]
    for (const key of group) {
      const [i, j, k] = key.split(',').map(Number)
      for (const one of cells.get(key) ?? []) one.who = `${unlabelled}-${count}`
      for (let a = i - 1; a <= i + 1; a++)
        for (let b = j - 1; b <= j + 1; b++)
          for (let c = k - 1; c <= k + 1; c++) {
            const next = `${a},${b},${c}`
            if (!cells.has(next) || seen.has(next)) continue
            seen.add(next)
            group.push(next)
          }
    }
  }
}
