import type { PerspectiveCamera } from './camera.ts'
import { transform as apply, type XYZ } from './capture.ts'
import { resized } from './camera.ts'
import { cellAt, type HomeOpening, type HomeThing, type HomeWall, isOpen, type Part, type Storey, wallPieces, worstDoubt } from './home.ts'
import { cellState, type Flat, planCell } from './plan.ts'
import type { RoomCloud } from './view.ts'

const settings = {
  detail: 2,
  voxel: 0.05,
  beside: 0.05,
  onWall: 0.08,
  onFloor: 0.05,
  onBlock: 0.08,
  same: 0.5,
  past: 0.12,
  graze: 0.25,
  farthest: 5,
  lintel: 1.6,
  slab: 0.06,
  underTop: 0.12,
  openUnder: 0.35,
  small: 0.1,
  pinhole: 6,
  leg: 0.05,
  higher: 0.4,
  halfWall: 0.15,
  mostDoubt: 0.1,
  jamb: 0.6,
}

export const cellIs = { open: 0, seen: 1, unseen: 2, worked: 3, back: 4, air: 5, window: 6, door: 7, leftOut: 8 } as const
type Cells = Uint8Array
export type Face = {
  id: string
  of: 'wall' | 'jamb' | 'floor' | 'ceiling' | 'block'
  corner: XYZ
  u: XYZ
  v: XYZ
  normal: XYZ
  wide: number
  high: number
  columns: number
  rows: number
  cells: Cells
  rgb: number[]
  both: boolean
}
export type Edge = { id: string; from: XYZ; to: XYZ; is: 'worked' | 'quiet'; facing?: XYZ }
export type Massing = {
  faces: Face[]
  edges: Edge[]
  blocks: { thing: HomeThing; openUnder: boolean; heightSeen: boolean }[]
  small: HomeThing[]
  ceiling: boolean
  floor: number
  heads: Map<HomeOpening, number | null>
}

const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const flatDot = (a: Flat, b: Flat) => a[0] * b[0] + a[1] * b[1]
const between = (a: Flat, b: Flat): Flat => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
const gap = (a: Flat, b: Flat) => Math.hypot(a[0] - b[0], a[1] - b[1])
export const onWall = ({ along, normal, offset }: Pick<HomeWall, 'along' | 'normal' | 'offset'>, at: number): Flat => [
  along[0] * at + normal[0] * offset,
  along[1] * at + normal[1] * offset,
]
export const groundOf = ({ placement, ground }: Part) => apply(placement.transform, 0, ground, 0)[1]
export const spareOf = (part: Part) => Math.min(settings.mostDoubt, worstDoubt(part) ?? settings.mostDoubt)

export class Surfaces {
  private index = new Map<number, number>()
  private sums = new Float64Array(8 << 14)
  count = 0

  private static axis(x: number, y: number, z: number) {
    const [a, b, c] = [Math.abs(x), Math.abs(y), Math.abs(z)]
    return a >= b && a >= c ? (x > 0 ? 0 : 1) : b >= c ? (y > 0 ? 2 : 3) : z > 0 ? 4 : 5
  }

  private key(i: number, j: number, k: number, axis: number) {
    return (((i + 2048) * 4096 + j + 2048) * 4096 + k + 2048) * 6 + axis
  }

  add(x: number, y: number, z: number, nx: number, ny: number, nz: number, radius: number) {
    const v = settings.voxel
    const key = this.key(Math.floor(x / v), Math.floor(y / v), Math.floor(z / v), Surfaces.axis(nx, ny, nz))
    let n = this.index.get(key)
    if (n === undefined) {
      n = this.count++
      this.index.set(key, n)
      if (8 * this.count > this.sums.length) {
        const more = new Float64Array(2 * this.sums.length)
        more.set(this.sums)
        this.sums = more
      }
    }
    const at = 8 * n
    const values = [x, y, z, nx, ny, nz, radius, 1]
    for (let k = 0; k < 8; k++) this.sums[at + k] += values[k]
    return n
  }

  entry(n: number) {
    const s = this.sums
    const at = 8 * n
    const count = s[at + 7]
    const long = Math.hypot(s[at + 3], s[at + 4], s[at + 5]) || 1
    return {
      at: [s[at] / count, s[at + 1] / count, s[at + 2] / count] as XYZ,
      normal: [s[at + 3] / long, s[at + 4] / long, s[at + 5] / long] as XYZ,
      radius: s[at + 6] / count,
      count,
    }
  }

  near([x, y, z]: XYZ, [a, b, c]: XYZ, within: number, beside = settings.beside) {
    const v = settings.voxel
    const reach = Math.ceil(Math.max(within, beside) / v)
    const [i, j, k] = [Math.floor(x / v), Math.floor(y / v), Math.floor(z / v)]
    const axes: number[] = []
    for (const [axis, share] of [a, -a, b, -b, c, -c].entries()) if (share > 0.2) axes.push(axis)
    const s = this.sums
    const found: number[] = []
    for (let di = -reach; di <= reach; di++)
      for (let dj = -reach; dj <= reach; dj++)
        for (let dk = -reach; dk <= reach; dk++) {
          const [ex, ey, ez] = [(i + di + 0.5) * v - x, (j + dj + 0.5) * v - y, (k + dk + 0.5) * v - z]
          const off = ex * a + ey * b + ez * c
          if (Math.abs(off) > within + v || ex * ex + ey * ey + ez * ez - off * off > (beside + v) ** 2) continue
          for (const axis of axes) {
            const n = this.index.get(this.key(i + di, j + dj, k + dk, axis))
            if (n === undefined) continue
            const at = 8 * n
            const count = s[at + 7]
            const [px, py, pz] = [s[at] / count - x, s[at + 1] / count - y, s[at + 2] / count - z]
            const away = px * a + py * b + pz * c
            if (Math.abs(away) > within || px * px + py * py + pz * pz - away * away > beside * beside) continue
            const long = Math.hypot(s[at + 3], s[at + 4], s[at + 5]) || 1
            if (s[at + 3] * a + s[at + 4] * b + s[at + 5] * c > settings.same * long) found.push(n)
          }
        }
    return found
  }
}

export function surfacesOf(cloud: Pick<RoomCloud, 'positions' | 'normals' | 'radii'>, of?: Int32Array) {
  const { positions: p, normals: n, radii } = cloud
  const found = new Surfaces()
  for (let i = 0; i < radii.length; i++) {
    const at = 3 * i
    const entry = found.add(p[at], p[at + 1], p[at + 2], n[at] / 127, n[at + 1] / 127, n[at + 2] / 127, radii[i])
    if (of) of[i] = entry
  }
  return found
}

export function looked(parts: Part[], x: XYZ, normal: XYZ | null, spare: number = settings.past) {
  let past = 0
  let met = 0
  for (const part of parts) {
    const m = part.into
    const [a, b, c] = apply(m, x[0], x[1], x[2])
    const turned = normal && [0, 1, 2].map((k) => m[k] * normal[0] + m[4 + k] * normal[1] + m[8 + k] * normal[2])
    const limit = spare + spareOf(part)
    for (const { pose, lens, width, height, depth } of part.source.views) {
      const [ax, ay, az] = [a - pose[12], b - pose[13], c - pose[14]]
      const k = ax * pose[8] + ay * pose[9] + az * pose[10]
      if (k > -0.3) continue
      const u = Math.round(lens[2] + (lens[0] * (ax * pose[0] + ay * pose[1] + az * pose[2])) / -k)
      const v = Math.round(lens[3] - (lens[1] * (ax * pose[4] + ay * pose[5] + az * pose[6])) / -k)
      if (u < 0 || v < 0 || u >= width || v >= height) continue
      const seen = depth[v * width + u]
      if (!seen || seen > settings.farthest) continue
      const long = Math.hypot(ax, ay, az)
      const across = turned ? Math.abs(ax * turned[0] + ay * turned[1] + az * turned[2]) : long
      if (across < settings.graze * long) continue
      const beyond = (seen / -k - 1) * across
      if (beyond > limit) past++
      else if (beyond > -limit) met++
    }
  }
  return { past, met }
}

type Evidence = { parts: Part[]; surfaces: Surfaces; spare: number }

function judge({ parts, surfaces, spare }: Evidence, at: XYZ, normal: XYZ, within: number, both = false): number {
  if (surfaces.near(at, normal, within + spare).length) return cellIs.seen
  if (both && surfaces.near(at, normal.map((v) => -v) as XYZ, within + spare).length) return cellIs.seen
  const { past, met } = looked(parts, at, normal)
  return past > met ? cellIs.open : cellIs.unseen
}

function smooth(cells: Cells, columns: number, rows: number) {
  const was = cells.slice()
  for (let j = 1; j < rows - 1; j++)
    for (let i = 1; i < columns - 1; i++) {
      const counts = [0, 0, 0, 0, 0, 0, 0, 0, 0]
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) if (di || dj) counts[was[(j + dj) * columns + i + di]]++
      const most = counts.indexOf(Math.max(...counts))
      if (counts[most] >= 6) cells[j * columns + i] = most
    }
}

function filled(cells: Cells, columns: number, rows: number) {
  const met = new Uint8Array(cells.length)
  for (let start = 0; start < cells.length; start++) {
    if (cells[start] !== cellIs.unseen || met[start]) continue
    const group = [start]
    met[start] = 1
    let seen = 0
    let other = 0
    for (const k of group) {
      const [i, j] = [k % columns, Math.floor(k / columns)]
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const [a, b] = [i + di, j + dj]
        if (a < 0 || b < 0 || a >= columns || b >= rows) {
          other++
          continue
        }
        const next = b * columns + a
        if (cells[next] === cellIs.unseen) {
          if (!met[next]) group.push(next)
          met[next] = 1
        } else if (cells[next] === cellIs.open) other++
        else seen++
      }
    }
    if (group.length <= settings.pinhole && seen > other) for (const k of group) cells[k] = cellIs.seen
  }
}

function quad(
  id: string,
  of: Face['of'],
  corner: XYZ,
  [u, wide]: [XYZ, number],
  [v, high]: [XYZ, number],
  normal: XYZ,
  rgb: number[],
  is: (at: XYZ, column: number, row: number) => number,
  both = false,
): Face {
  const columns = Math.max(1, Math.round(wide / planCell))
  const rows = Math.max(1, Math.round(high / planCell))
  const cells = new Uint8Array(columns * rows)
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < columns; i++) {
      const [s, t] = [((i + 0.5) * wide) / columns, ((j + 0.5) * high) / rows]
      cells[j * columns + i] = is([0, 1, 2].map((k) => corner[k] + u[k] * s + v[k] * t) as XYZ, i, j)
    }
  if (of !== 'wall') filled(cells, columns, rows)
  return { id, of, corner, u, v, normal, wide, high, columns, rows, cells, rgb, both }
}

const paint = {
  wall: [236, 232, 222],
  jamb: [222, 216, 204],
  floor: [205, 196, 180],
  ceiling: [246, 244, 239],
  block: [184, 194, 187],
}
const up: XYZ = [0, 1, 0]
const down: XYZ = [0, -1, 0]

function planOpening(opening: HomeOpening, floor: number) {
  for (const { part, id } of opening.readings) {
    const found = part.source.plan.openings.find((o) => o.id === id)
    if (found?.top !== null && found?.top !== undefined)
      return { bottom: groundOf(part) + (found.bottom ?? 0), top: groundOf(part) + found.top }
  }
  return { bottom: floor, top: floor + 2 }
}

function wallFaces(evidence: Evidence, wall: HomeWall, floor: number, massing: Massing): Face[] {
  const { low, high, readings, along, normal } = wall
  const own = readings.flatMap(({ part, top }) => (top === null ? [] : [groundOf(part) + top]))
  const ceilings = readings.flatMap(({ part }) => {
    const { ceiling, floor: base } = part.source.plan.heights
    return ceiling === null || base === null ? [] : [apply(part.placement.transform, 0, ceiling, 0)[1]]
  })
  const seenTop = own.length ? Math.max(...own) : floor + 1
  const ceiling = ceilings.length ? Math.max(...ceilings) : null
  const wide = high.at - low.at
  const highest = () => {
    let last = seenTop
    for (let y = seenTop + planCell / 2; y < seenTop + settings.higher; y += planCell) {
      let count = 0
      for (let at = low.at + planCell / 2; at < high.at; at += planCell) {
        const [x, z] = onWall(wall, at)
        count += Number(evidence.surfaces.near([x, y, z], [normal[0], 0, normal[1]], settings.onWall + evidence.spare).length > 0)
      }
      if (count < 3) break
      last = y + planCell / 2
    }
    return last
  }
  const top = ceiling !== null && ceiling > seenTop - 0.1 ? ceiling : highest()
  if (wide < 0.03 || top - floor < 0.05) return []
  const pieces = wallPieces(wall)
  const start = onWall(wall, low.at)
  const u: XYZ = [along[0], 0, along[1]]
  const n: XYZ = [normal[0], 0, normal[1]]
  const face = quad(wall.id, 'wall', [start[0], floor, start[1]], [u, wide], [up, top - floor], n, paint.wall, (at) =>
    judge(evidence, at, n, settings.onWall),
  )
  const { columns, rows, cells } = face
  smooth(cells, columns, rows)
  filled(cells, columns, rows)
  const atColumn = (i: number) => low.at + ((i + 0.5) * wide) / columns
  const yRow = (j: number) => floor + ((j + 0.5) * (top - floor)) / rows
  const above: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0]
  for (let j = 0; j < rows; j++) if (yRow(j) > seenTop) for (let i = 0; i < columns; i++) above[cells[j * columns + i]]++
  const half = seenTop < top && above[cellIs.open] > settings.halfWall * (above[cellIs.open] + above[cellIs.unseen])
  for (let i = 0; i < columns; i++) {
    const at = atColumn(i)
    const piece = pieces.find(({ from, to }) => at >= from && at <= to)
    for (let j = 0; j < rows; j++) {
      const k = j * columns + i
      if (half && yRow(j) > seenTop && cells[k] === cellIs.unseen) cells[k] = cellIs.open
      if (cells[k] === cellIs.unseen && piece?.status === 'inferred') cells[k] = cellIs.worked
    }
  }
  for (const opening of wall.openings) {
    const own = Array.from({ length: columns }, (_, i) => i).filter((i) => atColumn(i) > opening.from && atColumn(i) < opening.to)
    if (!own.length) continue
    if (!isOpen(opening)) {
      const { bottom, top: head } = planOpening(opening, floor)
      const tint = opening.kind === 'window' ? cellIs.window : cellIs.door
      for (const i of own)
        for (let j = 0; j < rows; j++) {
          const k = j * columns + i
          if (yRow(j) > bottom && yRow(j) < head && cells[k] === cellIs.seen) cells[k] = tint
        }
      continue
    }
    const free = own.filter((i) => !opening.solid.some(({ from, to }) => atColumn(i) > from && atColumn(i) < to))
    let head: number | null = null
    let passed = -1
    for (let j = 0; j < rows; j++) {
      const share = (what: number) => free.filter((i) => cells[j * columns + i] === what).length / (free.length || 1)
      if (share(cellIs.open) > 0.2) passed = j
      if (head === null && yRow(j) > floor + settings.lintel && share(cellIs.seen) >= 0.6) head = j
    }
    if (head !== null && passed > head) {
      const last = Array.from({ length: rows }, (_, j) => j).find(
        (j) => j > passed && free.filter((i) => cells[j * columns + i] === cellIs.seen).length >= 0.6 * free.length,
      )
      head = last ?? null
    }
    const from = head ?? Math.max(passed + 1, Math.ceil((settings.lintel * rows) / (top - floor)))
    for (const i of free)
      for (let j = 0; j < rows; j++) {
        const k = j * columns + i
        if (j < from) cells[k] = cellIs.open
        else if (cells[k] === cellIs.worked) cells[k] = cellIs.unseen
      }
    const y = head === null ? null : floor + (head * (top - floor)) / rows
    massing.heads.set(opening, y)
    const frame = [opening.from, opening.to].map((t) => onWall(wall, t))
    const to = y ?? Math.min(top, floor + (from * (top - floor)) / rows)
    const is = opening.walked.length || opening.other?.walked.length ? 'quiet' : 'worked'
    for (const [x, z] of frame) massing.edges.push({ id: opening.id, from: [x, floor, z], to: [x, to, z], is, facing: n })
    if (y !== null)
      massing.edges.push({ id: opening.id, from: [frame[0][0], y, frame[0][1]], to: [frame[1][0], y, frame[1][1]], is, facing: n })
  }
  if (wall.maybeDoor) face.rgb = [232, 203, 170]
  if (ceiling === null || half) {
    const [a, b] = [onWall(wall, low.at), onWall(wall, high.at)]
    if (!half) massing.edges.push({ id: wall.id, from: [a[0], top, a[1]], to: [b[0], top, b[1]], is: 'worked', facing: n })
  }
  return [face]
}

function legsOf({ surfaces, spare }: Evidence, thing: HomeThing, bottom: number, rgb: number[]) {
  const { from, u, v, wide, deep } = boxOf(thing)
  const top = thing.top - settings.slab
  const half = settings.leg / 2
  return [0, 1, 2, 3].map((n) => {
    const [s, t] = [n === 1 || n === 2 ? wide - half : half, n > 1 ? deep - half : half]
    const [x, z] = [from[0] + u[0] * s + v[0] * t, from[1] + u[1] * s + v[1] * t]
    const heights = Array.from({ length: Math.max(1, Math.floor((top - bottom - 0.1) / 0.1)) }, (_, k) => bottom + 0.1 + k * 0.1)
    const sides: XYZ[] = [[u[0], 0, u[1]], [-u[0], 0, -u[1]], [v[0], 0, v[1]], [-v[0], 0, -v[1]]]
    const met = heights.filter((y) => sides.some((side) => surfaces.near([x, y, z], side, 0.1 + spare, 0.1).length)).length
    if (met < 0.5 * heights.length) return null
    return sides.map((normal, k) => {
      const run = k < 2 ? sides[2] : sides[0]
      const corner: XYZ = [x + normal[0] * half - run[0] * half, bottom, z + normal[2] * half - run[2] * half]
      return quad(thing.id, 'block', corner, [run, settings.leg], [up, top - bottom], normal, rgb.map((c) => c * 0.8), () => cellIs.seen)
    })
  })
}

function headFace(evidence: Evidence, opening: HomeOpening, y: number): Face[] {
  const { wall, other } = opening
  if (!other) return []
  const deep = wall.offset - flatDot(between(...other.ends), wall.normal)
  if (deep < 0.03 || deep > settings.jamb) return []
  const [x, z] = onWall(wall, opening.from)
  const back: XYZ = [-wall.normal[0], 0, -wall.normal[1]]
  return [
    quad(opening.id, 'jamb', [x, y, z], [[wall.along[0], 0, wall.along[1]], opening.to - opening.from], [back, deep], down, paint.jamb, (at) =>
      judge(evidence, at, down, settings.onBlock),
    ),
  ]
}

function jambFace(evidence: Evidence, n: number, [a, b]: [Flat, Flat], floor: number, top: number): Face[] {
  const long = gap(a, b)
  if (long < 0.03 || long > settings.jamb) return []
  const u: XYZ = [(b[0] - a[0]) / long, 0, (b[1] - a[1]) / long]
  const normal: XYZ = [-u[2], 0, u[0]]
  return [
    quad(`jamb-${n + 1}`, 'jamb', [a[0], floor, a[1]], [u, long], [up, top - floor], normal, paint.jamb, (at) => judge(evidence, at, normal, settings.onWall, true), true),
  ]
}

const inside = (ring: Flat[], [x, z]: Flat) => {
  let odd = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [[ax, az], [bx, bz]] = [ring[i], ring[j]]
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) odd = !odd
  }
  return odd
}

export function boxOf(thing: Pick<HomeThing, 'corners'>) {
  const [a, b, , d] = thing.corners
  const [wide, deep] = [gap(a, b), gap(a, d)]
  const axis = (p: Flat, long: number): Flat => (long ? [(p[0] - a[0]) / long, (p[1] - a[1]) / long] : [1, 0])
  return { from: a, u: axis(b, wide), v: axis(d, deep), wide, deep }
}

export function within(thing: Pick<HomeThing, 'corners' | 'top' | 'bottom'>, [x, y, z]: XYZ, by: number) {
  const { from, u, v, wide, deep } = boxOf(thing)
  const away: Flat = [x - from[0], z - from[1]]
  const [s, t] = [flatDot(away, u), flatDot(away, v)]
  return s > -by && s < wide + by && t > -by && t < deep + by && y > thing.bottom - by && y < thing.top + by
}

function blockFaces(evidence: Evidence, thing: HomeThing, floor: number, rgb: number[]) {
  const bottom = thing.standing ? Math.min(floor, thing.bottom) : thing.bottom
  const { top, id } = thing
  const rings = thing.outline?.length ? thing.outline : [thing.corners]
  const is = (normal: XYZ) => (at: XYZ) => {
    const found = judge(evidence, at, normal, settings.onBlock)
    return found === cellIs.open ? cellIs.air : found
  }
  const sides = (from: number) =>
    rings.flatMap((ring) => {
      const area = ring.reduce((sum, p, n) => sum + p[0] * ring[(n + 1) % ring.length][1] - ring[(n + 1) % ring.length][0] * p[1], 0)
      const sign = area > 0 ? 1 : -1
      return ring.flatMap((p, n) => {
        const q = ring[(n + 1) % ring.length]
        const long = gap(p, q)
        if (long < 0.005) return []
        const u: XYZ = [(q[0] - p[0]) / long, 0, (q[1] - p[1]) / long]
        const normal: XYZ = [u[2] * sign, 0, -u[0] * sign]
        return [quad(id, 'block', [p[0], from, p[1]], [u, long], [up, top - from], normal, rgb, is(normal))]
      })
    })
  let made = sides(bottom)
  let openUnder = false
  if (thing.standing && top - bottom > 0.3) {
    const counts = [0, 0, 0, 0, 0, 0]
    for (const face of made)
      for (let j = 0; j < face.rows; j++)
        if (((j + 0.5) * face.high) / face.rows < face.high - settings.underTop)
          for (let i = 0; i < face.columns; i++) counts[face.cells[j * face.columns + i]]++
    const all = counts.reduce((x, y) => x + y, 0) || 1
    const [air, solid] = [counts[cellIs.air] / all, counts[cellIs.seen] / all]
    openUnder = solid < settings.openUnder && (thing.kind === 'table' ? air > Math.min(settings.openUnder, solid) : air > 0.6)
    if (openUnder) made = sides(Math.max(bottom, top - settings.slab))
  }
  const { from, u, v, wide, deep } = boxOf(thing)
  const lid = (y: number, normal: XYZ) =>
    quad(id, 'block', [from[0], y, from[1]], [[u[0], 0, u[1]], wide], [[v[0], 0, v[1]], deep], normal, rgb, (at) =>
      thing.outline?.length && rings.reduce((odd, ring) => odd !== inside(ring, [at[0], at[2]]), false) === false
        ? cellIs.open
        : is(normal)(at),
    )
  made.push(lid(top, up))
  if (openUnder || bottom > floor + 0.05) made.push(lid(openUnder ? Math.max(bottom, top - settings.slab) : bottom, down))
  const legs = openUnder ? legsOf(evidence, thing, bottom, rgb) : []
  made.push(...legs.flatMap((leg) => leg ?? []))
  const edges: Edge[] = legs.flatMap((leg, n) => {
    const [x, z] = thing.corners[n]
    return leg ? [] : [{ id, from: [x, bottom, z] as XYZ, to: [x, top - settings.slab, z] as XYZ, is: 'quiet' as const }]
  })
  return { faces: made, openUnder, edges }
}

export type Taken = (thing: HomeThing) => boolean

export function buildMassing(storey: Storey, surfaces: Surfaces, cloud: RoomCloud, taken: Taken = () => false): Massing {
  const { parts, walls, things, grid, room, levels, levelOf, jambs } = storey
  const evidence: Evidence = { parts, surfaces, spare: parts.length > 1 ? Math.max(...parts.map(spareOf)) / 2 : 0 }
  const main = levels.reduce((a, b) => (b.cells > a.cells ? b : a), levels[0])
  const floor = main?.y ?? Math.min(...parts.map(groundOf))
  const massing: Massing = { faces: [], edges: [], blocks: [], small: [], ceiling: false, floor, heads: new Map() }
  const { faces } = massing
  for (const wall of walls) faces.push(...wallFaces(evidence, wall, floor, massing))
  const tops = faces.filter((f) => f.of === 'wall').map((f) => floor + f.high)
  const high = tops.length ? Math.max(...tops) : floor + 2.4
  const alone = jambs.filter(([a, b], n) => !jambs.slice(0, n).some(([c, d]) => (gap(a, c) < 0.04 && gap(b, d) < 0.04) || (gap(a, d) < 0.04 && gap(b, c) < 0.04)))
  for (const [n, jamb] of alone.entries()) faces.push(...jambFace(evidence, n, jamb, floor, high))
  for (const [opening, y] of massing.heads) if (y !== null) faces.push(...headFace(evidence, opening, y))
  const shown: number[] = [cellState.floor, cellState.covered, cellState.unseen]
  const flat = (y: number, normal: XYZ, of: 'floor' | 'ceiling', is: (at: XYZ, k: number) => number) =>
    quad(of, of, [grid.x, y, grid.z], [[1, 0, 0], grid.columns * planCell], [[0, 0, 1], grid.rows * planCell], normal, paint[of], (at) =>
      is(at, cellAt(grid, [at[0], at[2]])),
    )
  for (const level of levels.filter((l) => l === main || l.cells > 20)) {
    const n = levels.indexOf(level)
    faces.push(
      flat(level.y, up, 'floor', (at, k) => {
        if (levelOf[k] !== n && !(level === main && levelOf[k] < 0)) return cellIs.open
        if (surfaces.near(at, up, settings.onFloor + evidence.spare).length) return cellIs.seen
        return level === main && (room[k] >= 0 || shown.includes(grid.state[k])) && looked(parts, at, up).past === 0
          ? cellIs.unseen
          : cellIs.open
      }),
    )
  }
  const ceilings: number[] = []
  for (const part of parts) {
    const { ceiling } = part.source.plan.heights
    if (ceiling === null) continue
    const y = apply(part.placement.transform, 0, ceiling, 0)[1]
    if (!ceilings.some((c) => Math.abs(c - y) < 0.1)) ceilings.push(y)
  }
  massing.ceiling = ceilings.length > 0
  for (const y of ceilings)
    faces.push(flat(y, down, 'ceiling', (at) => (surfaces.near(at, down, settings.onWall + evidence.spare).length ? cellIs.seen : cellIs.open)))
  const kept = things.filter((thing) => !taken(thing))
  const colours = coloursOf(kept, cloud)
  for (const [n, thing] of kept.entries()) {
    const { wide, deep } = boxOf(thing)
    const tall = thing.top - thing.bottom
    if ([wide, deep, tall].filter((v) => v < settings.small).length > 1 || Math.max(wide, deep, tall) < 2 * settings.small) {
      massing.small.push(thing)
      continue
    }
    const { faces: own, openUnder, edges } = blockFaces(evidence, thing, floor, colours[n])
    faces.push(...own)
    massing.edges.push(...edges)
    const heightSeen = thing.size.height?.atLeast !== true
    massing.blocks.push({ thing, openUnder, heightSeen })
    if (!heightSeen)
      for (const [k, a] of thing.corners.entries()) {
        const b = thing.corners[(k + 1) % 4]
        massing.edges.push({ id: thing.id, from: [a[0], thing.top, a[1]], to: [b[0], thing.top, b[1]], is: 'worked' })
      }
  }
  return massing
}

function coloursOf(things: HomeThing[], { positions: p, colors, radii }: RoomCloud) {
  const sums = things.map(() => [0, 0, 0, 0])
  const boxes = things.map((thing) => {
    const xs = thing.corners.map((c) => c[0])
    const zs = thing.corners.map((c) => c[1])
    return [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)]
  })
  const every = Math.max(1, Math.floor(radii.length / 200000))
  for (let i = 0; i < radii.length; i += every) {
    const at: XYZ = [p[3 * i], p[3 * i + 1], p[3 * i + 2]]
    for (const [n, box] of boxes.entries()) {
      if (at[0] < box[0] || at[0] > box[1] || at[2] < box[2] || at[2] > box[3]) continue
      if (at[1] < things[n].bottom + 0.03 || !within(things[n], at, 0.02)) continue
      for (let k = 0; k < 3; k++) sums[n][k] += colors[3 * i + k]
      sums[n][3]++
    }
  }
  return sums.map(([r, g, b, count]) => (count < 5 ? paint.block : [r, g, b].map((v, k) => 0.55 * (v / count) + 0.45 * paint.block[k])))
}

export type Simple = {
  width: number
  height: number
  rgba: Uint8Array
  depth: Float32Array
  is: Uint8Array
}

const sun: XYZ = [0.35, 0.8, 0.49]
export const hatching = {
  paper: [238, 239, 236],
  unseen: [168, 174, 170],
  worked: [205, 128, 60],
  back: [116, 130, 172],
  backPaper: [218, 223, 238],
  leftOut: [150, 134, 160],
}

export function hatched(x: number, y: number, is: number, width: number, base: ArrayLike<number> = hatching.paper): readonly number[] {
  const step = Math.max(6, Math.round(width / 100))
  const line = (x + y) % step < Math.max(1.5, step / 5)
  if (is === cellIs.back) {
    const spot = x % step < step / 3 && y % step < step / 3
    return spot ? hatching.back : hatching.backPaper
  }
  if (line) return is === cellIs.worked ? hatching.worked : hatching.unseen
  return is === cellIs.worked ? [248, 236, 222] : [0, 1, 2].map((k) => 0.8 * hatching.paper[k] + 0.2 * base[k])
}

export function drawMassing(camera: PerspectiveCamera, { faces }: Pick<Massing, 'faces'>): Simple {
  const { detail } = settings
  const big = resized(camera, camera.width * detail, camera.height * detail)
  const { width, height, pose: m, near } = big
  const [fx, fy, cx, cy] = big.intrinsics
  const total = width * height
  const depth = new Float32Array(total).fill(Infinity)
  const face = new Int32Array(total).fill(-1)
  const cell = new Uint8Array(total)
  const eye: XYZ = [m[12], m[13], m[14]]
  for (const [n, f] of faces.entries()) {
    const toEye = eye.map((v, k) => v - f.corner[k]) as XYZ
    const front = dot(toEye, f.normal)
    if (Math.abs(front) < 1e-4) continue
    if (front < 0 && !f.both && f.of !== 'wall') continue
    const corners = [
      [0, 0],
      [f.wide, 0],
      [f.wide, f.high],
      [0, f.high],
    ].map(([s, t]) => {
      const d = [0, 1, 2].map((k) => f.corner[k] + f.u[k] * s + f.v[k] * t - eye[k])
      return [dot(m.slice(0, 3), d), dot(m.slice(4, 7), d), -dot(m.slice(8, 11), d)]
    })
    const ring: number[][] = []
    for (const [k, a] of corners.entries()) {
      const b = corners[(k + 1) % 4]
      if (a[2] >= near) ring.push(a)
      if (a[2] >= near !== b[2] >= near) {
        const t = (near - a[2]) / (b[2] - a[2])
        ring.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, near])
      }
    }
    if (ring.length < 3) continue
    const xs = ring.map(([a, , d]) => cx + (fx * a) / d)
    const ys = ring.map(([, b, d]) => cy - (fy * b) / d)
    const [y0, y1] = [Math.max(0, Math.ceil(Math.min(...ys) - 0.5)), Math.min(height - 1, Math.floor(Math.max(...ys) + 0.5))]
    const linear = (axis: XYZ) => [dot(m.slice(0, 3), axis) / fx, dot(m.slice(4, 7), axis) / fy, -dot(m.slice(8, 11), axis)]
    const [ln, lu, lv] = [linear(f.normal), linear(f.u), linear(f.v)]
    const [eu, ev] = [dot(toEye, f.u), dot(toEye, f.v)]
    for (let y = y0; y <= y1; y++) {
      let [left, right] = [Infinity, -Infinity]
      for (let k = 0; k < xs.length; k++) {
        const j = (k + 1) % xs.length
        const [low, high] = [Math.min(ys[k], ys[j]), Math.max(ys[k], ys[j])]
        if (high < y - 1 || low > y + 1) continue
        const run = high - low
        const spots = run < 1e-6 ? [xs[k], xs[j]] : [y - 1, y + 1].map((v) => xs[k] + ((xs[j] - xs[k]) * (Math.min(high, Math.max(low, v)) - ys[k])) / (ys[j] - ys[k]))
        left = Math.min(left, ...spots)
        right = Math.max(right, ...spots)
      }
      const last = Math.min(width - 1, Math.floor(right + 1))
      const ry = cy - y
      for (let x = Math.max(0, Math.ceil(left - 1)); x <= last; x++) {
        const rx = x - cx
        const d = -front / (ln[0] * rx + ln[1] * ry + ln[2])
        const at = y * width + x
        if (!(d > near) || !(d < depth[at])) continue
        const s = eu + d * (lu[0] * rx + lu[1] * ry + lu[2])
        const t = ev + d * (lv[0] * rx + lv[1] * ry + lv[2])
        if (s < 0 || t < 0 || s >= f.wide || t >= f.high) continue
        const is = f.cells[Math.floor((t * f.rows) / f.high) * f.columns + Math.floor((s * f.columns) / f.wide)]
        if (!is) continue
        depth[at] = d
        face[at] = n
        cell[at] = front < 0 && !f.both && is !== cellIs.unseen && is !== cellIs.worked ? cellIs.back : is
      }
    }
  }
  const lights = faces.map(({ normal, both }) => 0.86 + 0.13 * (both ? Math.abs(dot(normal, sun)) : dot(normal, sun)))
  const out: Simple = {
    width: camera.width,
    height: camera.height,
    rgba: new Uint8Array(4 * camera.width * camera.height),
    depth: new Float32Array(camera.width * camera.height).fill(Infinity),
    is: new Uint8Array(camera.width * camera.height),
  }
  const solid = (is: number) => is !== cellIs.open && is !== cellIs.unseen && is !== cellIs.worked && is !== cellIs.back
  const creased = (a: number, b: number) => {
    if (b >= total || face[a] === face[b]) return false
    if (face[a] < 0 || face[b] < 0) return solid(cell[face[a] < 0 ? b : a])
    if (!solid(cell[a]) && !solid(cell[b])) return false
    const apart = Math.abs(depth[a] - depth[b]) > 0.03 * Math.min(depth[a], depth[b])
    return apart || dot(faces[face[a]].normal, faces[face[b]].normal) < 0.95
  }
  for (let y = 0; y < out.height; y++)
    for (let x = 0; x < out.width; x++) {
      const to = y * out.width + x
      const sum = [0, 0, 0]
      const counts = new Map<number, number>()
      for (let k = 0; k < detail * detail; k++) {
        const bx = x * detail + (k % detail)
        const at = (y * detail + Math.floor(k / detail)) * width + bx
        const is = cell[at]
        counts.set(is, (counts.get(is) ?? 0) + 1)
        let rgb: ArrayLike<number>
        if (solid(is)) {
          const { rgb: base } = faces[face[at]]
          const light = lights[face[at]]
          const tint = is === cellIs.window ? [0.86, 0.96, 1.06] : is === cellIs.door ? [0.94, 0.86, 0.76] : [1, 1, 1]
          rgb = [0, 1, 2].map((c) => Math.min(255, base[c] * light * tint[c]))
        } else rgb = hatched(x, y, is || cellIs.unseen, out.width, is && face[at] >= 0 ? faces[face[at]].rgb.map((v) => v * lights[face[at]] * 0.86) : undefined)
        const line = (bx < width - 1 && creased(at, at + 1)) || creased(at, at + width)
        for (let c = 0; c < 3; c++) sum[c] += line ? rgb[c] * 0.42 : rgb[c]
        if (depth[at] < out.depth[to]) out.depth[to] = depth[at]
      }
      const [most] = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a))
      out.is[to] = most || cellIs.unseen
      for (let c = 0; c < 3; c++) out.rgba[4 * to + c] = Math.round(sum[c] / detail ** 2)
      out.rgba[4 * to + 3] = 255
    }
  return out
}

export function cleaned(mask: Uint8Array, width: number, height: number, reach: number, least = 0.55) {
  const sums = new Int32Array((width + 1) * (height + 1))
  for (let y = 0; y < height; y++) {
    let row = 0
    for (let x = 0; x < width; x++) {
      row += mask[y * width + x]
      sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1] + row
    }
  }
  const out = new Uint8Array(mask.length)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [x0, x1, y0, y1] = [Math.max(0, x - reach), Math.min(width, x + reach + 1), Math.max(0, y - reach), Math.min(height, y + reach + 1)]
      const count = sums[y1 * (width + 1) + x1] - sums[y0 * (width + 1) + x1] - sums[y1 * (width + 1) + x0] + sums[y0 * (width + 1) + x0]
      out[y * width + x] = Number(count >= least * (x1 - x0) * (y1 - y0))
    }
  return out
}
