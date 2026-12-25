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
  partReach: 0.12,
  underTop: 0.12,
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
}
export const unlabelled = 'unlabelled'
const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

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
  const named = new Set(ids)
  const restsOn = (o: RoomObject, id: string) => {
    const holder = set.objects.find((other) => other.id === id)
    return !!holder && o.box.base[1] < topOf(holder) + settings.stoodOn
  }
  for (let grew = true; grew; ) {
    grew = false
    for (const o of set.objects)
      if (o.on && ids.has(o.on) && !ids.has(o.id) && restsOn(o, o.on)) {
        ids.add(o.id)
        grew = true
      }
  }
  return {
    ids,
    roots: [...named],
    with: [...ids].filter((id) => !named.has(id)),
    loose: new Set(set.objects.filter((o) => !ids.has(o.id) && likeChair(room, o)).map((o) => o.id)),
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
  const wallNear = (p: XYZ, within: number, normal?: XYZ) =>
    lines.find(({ from, facing, run, long }) => {
      const [x, z] = [p[0] - from[0], p[2] - from[1]]
      if (Math.abs(x * facing[0] + z * facing[1]) > within) return false
      if (normal && Math.abs(normal[0] * facing[0] + normal[2] * facing[1]) < settings.aligned) return false
      const along = x * run[0] + z * run[1]
      return along > -settings.nearWall && along < long + settings.nearWall
    })?.id
  const isFloor = (p: XYZ, normal: XYZ) => {
    const above = p[1] - floor(p[0], p[2])
    return above < settings.level && (above < 0.02 || Math.abs(normal[1]) > settings.upright)
  }
  return { wallNear, isFloor, floor }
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

type Lump = { below: number; low: number; high: number; at: (p: XYZ) => string; cells: Set<string> }

function lumpsUnder(room: Room, o: RoomObject, holds: (t: number) => boolean, skip: Structure) {
  const cell = 0.05
  const { right, front } = axesOf(o.box.yawDegrees)
  const below = topOf(o) - settings.underTop
  const flat = (p: XYZ): Flat => {
    const [x, z] = [p[0] - o.box.base[0], p[2] - o.box.base[2]]
    return [x * right[0] + z * right[1], x * front[0] + z * front[1]]
  }
  const at = (p: XYZ) =>
    flat(p)
      .map((v) => Math.floor(v / cell))
      .join()
  const cells = new Map<string, { flat: Flat; y: number }[]>()
  const b = o.bounds
  eachSample(
    room,
    { low: [b[0] - 0.05, b[1] - 0.1, b[2] - 0.05], high: [b[3] + 0.05, below, b[5] + 0.05] },
    0.04,
    (p, normal, t) => {
      if (!holds(t) || !insideBox({ ...o.box, height: 9 }, p, settings.outline)) return
      if (skip.isFloor(p, normal) || skip.wallNear(p, settings.onWall, normal)) return
      const key = at(p)
      const list = cells.get(key)
      const one = { flat: flat(p), y: p[1] }
      if (list) list.push(one)
      else cells.set(key, [one])
    },
  )
  const lumps: Lump[] = []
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
    const range = (value: (one: (typeof points)[number]) => number) =>
      points.reduce(
        (r, one) => [Math.min(r[0], value(one)), Math.max(r[1], value(one))],
        [Infinity, -Infinity],
      )
    const spread = [0, 1].map((k) => {
      const [low, high] = range((one) => one.flat[k])
      return high - low
    })
    const near = [o.box.width / 2, o.box.depth / 2].some((half, k) =>
      points.every((one) => half - Math.abs(one.flat[k]) < settings.legReach),
    )
    if (Math.min(...spread) <= settings.panel && (Math.max(...spread) <= settings.legReach || near)) continue
    const [low, high] = range((one) => one.y)
    lumps.push({ below, low, high, at, cells: new Set(group) })
  }
  return lumps
}

export type Staying = { as: 'left' | 'under'; who: string; high?: number }
export type Leaving = Staying | { as: 'own' | 'on top'; who: string }
const own: Leaving = { as: 'own', who: '' }
const onTop: Leaving = { as: 'on top', who: '' }

export type Leaves = {
  of: (t: number, p: XYZ, normal: XYZ) => Leaving | null
  loose: (p: XYZ, normal: XYZ) => Staying | null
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

function leavesOf(room: Room, { ids, roots, loose }: Freed): Leaves {
  const { set } = room
  const structure = structureOf(room)
  const out = set.objects.filter((o) => ids.has(o.id))
  const base = out.filter((o) => roots.includes(o.id))
  const parts: { p: XYZ; normal: XYZ }[] = []
  const hash = new Hash(settings.partReach, true)
  for (const { bounds: b } of out)
    eachSample(room, { low: [b[0], b[1], b[2]], high: [b[3], b[4], b[5]] }, 0.04, (p, normal, t) => {
      if (set.owner[t] >= 0 && ids.has(set.objects[set.owner[t]].id))
        hash.add(p, parts.push({ p, normal }) - 1)
    })
  const partOf = (p: XYZ, normal: XYZ) =>
    out.some((o) => insideBox(o.box, p, 0.03)) &&
    hash.some(p, (id) => {
      const one = parts[id]
      return dot(one.normal, normal) > 0.9 && Math.abs(dot(minus(p, one.p), one.normal)) < settings.contact
    })
  const outlines = base.map((o) => {
    const top = topOf(o)
    const tallest = Math.max(
      top + settings.above,
      ...out.flatMap((other) => (other === o ? [] : [other.box.base[1] + other.box.height])),
    )
    return { ...o.box, height: tallest - o.box.base[1] }
  })
  const inOutline = (p: XYZ, by: number) => outlines.some((box) => insideBox(box, p, by))
  const standing = new Map<string, Staying>()
  for (const o of set.objects) {
    if (ids.has(o.id) || loose.has(o.id)) continue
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
        if (inOutline(p, settings.outline)) inside++
      }
    if (inside / 25 < settings.mostly) continue
    const under = o.standing && base.some((b) => o.box.base[1] + o.box.height < topOf(b))
    standing.set(o.id, { as: under ? 'under' : 'left', who: o.id, high: o.box.height })
  }
  const tables = base.filter((o) => o.kind === 'table')
  const lumps = tables.flatMap((o) => {
    const n = set.objects.indexOf(o)
    return [
      ...lumpsUnder(room, o, (t) => set.owner[t] === n, structure),
      ...lumpsUnder(room, o, (t) => set.owner[t] < 0, structure),
    ]
  })
  const named = lumps.map((lump, i): Staying => {
    const floor = Math.min(...tables.map((o) => o.box.base[1]))
    return lump.low - floor < settings.reachesFloor
      ? { as: 'under', who: `${unlabelled}-under-${i + 1}`, high: lump.high - floor }
      : { as: 'left', who: unlabelled }
  })
  const lumpAt = (p: XYZ) => {
    const i = lumps.findIndex((lump) => p[1] < lump.below + 0.02 && lump.cells.has(lump.at(p)))
    return i < 0 ? null : named[i]
  }
  const left: Staying = { as: 'left', who: unlabelled }
  const looseAt = (p: XYZ, normal: XYZ) => {
    if (!inOutline(p, settings.outline)) return null
    if (structure.isFloor(p, normal) || structure.wallNear(p, settings.onWall, normal)) return null
    return lumpAt(p) ?? left
  }
  return {
    of(t, p, normal) {
      const holder = set.owner[t]
      if (holder >= 0) {
        const { id } = set.objects[holder]
        if (ids.has(id)) {
          if (!roots.includes(id)) return own
          const held = set.objects[holder]
          return held.kind === 'table' && p[1] > topOf(held) + settings.stoodOn ? left : (lumpAt(p) ?? own)
        }
        if (loose.has(id)) return null
        return standing.get(id) ?? (inOutline(p, 0) ? { as: 'left', who: id } : null)
      }
      if (structure.isFloor(p, normal)) return null
      if (partOf(p, normal)) return own
      if (structure.wallNear(p, settings.onWall, normal)) return null
      const label = set.label[t]
      if (label === 0 || label === 4) {
        const above = out.some((o) => {
          const top = topOf(o)
          return p[1] > top - 0.02 && p[1] < top + settings.stoodOn && insideBox({ ...o.box, height: 9 }, p)
        })
        if (above) return onTop
      }
      return looseAt(p, normal)
    },
    loose: looseAt,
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
