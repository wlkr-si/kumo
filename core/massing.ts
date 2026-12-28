import type { PerspectiveCamera } from './camera.ts'
import { transform as apply, type XYZ } from './capture.ts'
import { resized } from './camera.ts'
import { cellAt, type HomeOpening, type HomeThing, type HomeWall, isOpen, type Part, type Storey, wallPieces, worstDoubt } from './home.ts'
import { cellState, type Flat, planCell } from './plan.ts'
import { median } from './recording.ts'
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
  usualHead: 1.95,
  slab: 0.06,
  underTop: 0.12,
  openUnder: 0.35,
  small: 0.1,
  pinhole: 6,
  leg: 0.05,
  higher: 0.4,
  step: { level: 0.04, least: 0.12, apart: 0.09, edge: 0.08, thin: 0.04, whole: 0.6, full: 0.85, cells: 6 },
  piece: { least: 24, most: 20000, free: 14, share: 0.08, count: 8, cells: 6 },
  loose: { high: 2.1, wall: 0.12, least: 8, widest: 1.3, narrow: 0.08, dense: 0.25 },
  halfWall: 0.15,
  mostDoubt: 0.1,
  jamb: 0.6,
  leafHigh: 2.1,
}

export const cellIs = { open: 0, seen: 1, unseen: 2, worked: 3, back: 4, air: 5, window: 6, door: 7, leftOut: 8 } as const
type Cells = Uint8Array
export type Face = {
  id: string
  of: 'wall' | 'jamb' | 'door' | 'floor' | 'ceiling' | 'block'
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
export type Solid = Pick<HomeThing, 'corners' | 'top' | 'bottom'>
export type Block = { thing: HomeThing; main: Solid; more: Solid[]; openUnder: boolean; heightSeen: boolean; listed: boolean }
export type Massing = {
  faces: Face[]
  edges: Edge[]
  blocks: Block[]
  small: HomeThing[]
  doors: number[]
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
const spares = new WeakMap<Part, number>()
export function spareOf(part: Part) {
  let spare = spares.get(part)
  if (spare === undefined) {
    spare = Math.min(settings.mostDoubt, worstDoubt(part) ?? settings.mostDoubt)
    spares.set(part, spare)
  }
  return spare
}

const span = 3

export class Surfaces {
  private heads = new Int32Array(2 << 14).fill(-1)
  private cells = new Float64Array(5 << 14)
  private sums = new Float64Array(8 << 14)
  count = 0

  private static axis(x: number, y: number, z: number) {
    const [a, b, c] = [Math.abs(x), Math.abs(y), Math.abs(z)]
    return a >= b && a >= c ? (x > 0 ? 1 : 2) : b >= c ? (y > 0 ? 4 : 8) : z > 0 ? 16 : 32
  }

  private slot(i: number, j: number, k: number) {
    return (
      (Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ Math.imul(k, 83492791)) & (this.heads.length - 1)
    )
  }

  private bucket(i: number, j: number, k: number) {
    return this.slot(Math.floor(i / span), Math.floor(j / span), Math.floor(k / span))
  }

  private grow() {
    this.heads = new Int32Array(2 * this.heads.length).fill(-1)
    const sums = new Float64Array(2 * this.sums.length)
    sums.set(this.sums)
    this.sums = sums
    const cells = new Float64Array(2 * this.cells.length)
    cells.set(this.cells)
    this.cells = cells
    for (let n = 0; n < this.count; n++) {
      const m = 5 * n
      const slot = this.bucket(cells[m], cells[m + 1], cells[m + 2])
      cells[m + 4] = this.heads[slot]
      this.heads[slot] = n
    }
  }

  add(x: number, y: number, z: number, nx: number, ny: number, nz: number, radius: number) {
    const v = settings.voxel
    const i = Math.floor(x / v),
      j = Math.floor(y / v),
      k = Math.floor(z / v)
    const axis = Surfaces.axis(nx, ny, nz)
    if (8 * this.count === this.sums.length) this.grow()
    const slot = this.bucket(i, j, k)
    const cells = this.cells
    let n = this.heads[slot]
    while (n >= 0) {
      const m = n * 5
      if (cells[m] === i && cells[m + 1] === j && cells[m + 2] === k && cells[m + 3] === axis) break
      n = cells[m + 4]
    }
    if (n < 0) {
      n = this.count++
      const m = 5 * n
      cells[m] = i
      cells[m + 1] = j
      cells[m + 2] = k
      cells[m + 3] = axis
      cells[m + 4] = this.heads[slot]
      this.heads[slot] = n
    }
    const at = 8 * n
    const s = this.sums
    s[at] += x
    s[at + 1] += y
    s[at + 2] += z
    s[at + 3] += nx
    s[at + 4] += ny
    s[at + 5] += nz
    s[at + 6] += radius
    s[at + 7]++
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

  close(at: XYZ, by: number) {
    return this.search(at, null, by, 0)
  }

  has(at: XYZ, normal: XYZ, within: number, beside = settings.beside) {
    return this.search(at, normal, within, beside)
  }

  near(at: XYZ, normal: XYZ, within: number, beside = settings.beside, found: number[] = []) {
    this.search(at, normal, within, beside, found)
    return found
  }

  private search([x, y, z]: XYZ, normal: XYZ | null, within: number, beside: number, found?: number[]) {
    const v = settings.voxel
    const reach = Math.ceil(Math.max(within, beside) / v)
    const i = Math.floor(x / v),
      j = Math.floor(y / v),
      k = Math.floor(z / v)
    const a = normal?.[0] ?? 0,
      b = normal?.[1] ?? 0,
      c = normal?.[2] ?? 0
    const axes = normal
      ? (a > 0.2 ? 1 : a < -0.2 ? 2 : 0) |
        (b > 0.2 ? 4 : b < -0.2 ? 8 : 0) |
        (c > 0.2 ? 16 : c < -0.2 ? 32 : 0)
      : 63
    const s = this.sums,
      cells = this.cells
    const extra = Math.max(0, a * a + b * b + c * c - 1)
    const across = Math.sqrt(beside * beside + within * within * extra)
    const extent = (component: number) =>
      Math.min(reach, Math.ceil((Math.abs(component) * within + across) / v + 1e-6))
    const ri = normal ? extent(a) : reach,
      rj = normal ? extent(b) : reach,
      rk = normal ? extent(c) : reach
    const firstI = Math.floor((i - ri) / span),
      lastI = Math.floor((i + ri) / span)
    const firstJ = Math.floor((j - rj) / span),
      lastJ = Math.floor((j + rj) / span)
    const firstK = Math.floor((k - rk) / span),
      lastK = Math.floor((k + rk) / span)
    if (![firstI, firstJ, firstK, lastI, lastJ, lastK].every(Number.isSafeInteger)) return false
    for (let bx = firstI; bx <= lastI; bx++) {
      const minI = Math.max(i - ri, bx * span),
        maxI = Math.min(i + ri, bx * span + span - 1)
      for (let by = firstJ; by <= lastJ; by++) {
        const minJ = Math.max(j - rj, by * span),
          maxJ = Math.min(j + rj, by * span + span - 1)
        for (let bz = firstK; bz <= lastK; bz++) {
          const minK = Math.max(k - rk, bz * span),
            maxK = Math.min(k + rk, bz * span + span - 1)
          for (let n = this.heads[this.slot(bx, by, bz)]; n >= 0; n = cells[5 * n + 4]) {
            const m = 5 * n
            if (
              !(cells[m + 3] & axes) ||
              cells[m] < minI ||
              cells[m] > maxI ||
              cells[m + 1] < minJ ||
              cells[m + 1] > maxJ ||
              cells[m + 2] < minK ||
              cells[m + 2] > maxK
            )
              continue
            const at = 8 * n,
              count = s[at + 7]
            if (!normal) {
              if (Math.hypot(s[at] / count - x, s[at + 1] / count - y, s[at + 2] / count - z) < within)
                return true
              continue
            }
            const px = s[at] / count - x,
              py = s[at + 1] / count - y,
              pz = s[at + 2] / count - z
            const away = px * a + py * b + pz * c
            if (Math.abs(away) > within || px * px + py * py + pz * pz - away * away > beside * beside)
              continue
            const ex = (cells[m] + 0.5) * v - x,
              ey = (cells[m + 1] + 0.5) * v - y,
              ez = (cells[m + 2] + 0.5) * v - z
            const off = ex * a + ey * b + ez * c
            if (Math.abs(off) > within + v || ex * ex + ey * ey + ez * ez - off * off > (beside + v) ** 2)
              continue
            const long = Math.hypot(s[at + 3], s[at + 4], s[at + 5]) || 1
            if (s[at + 3] * a + s[at + 4] * b + s[at + 5] * c > settings.same * long) {
              if (!found) return true
              found.push(n)
            }
          }
        }
      }
    }
    return false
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
  if (surfaces.has(at, normal, within + spare)) return cellIs.seen
  if (both && surfaces.has(at, normal.map((v) => -v) as XYZ, within + spare)) return cellIs.seen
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
  door: [214, 188, 156],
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
        count += Number(evidence.surfaces.has([x, y, z], [normal[0], 0, normal[1]], settings.onWall + evidence.spare))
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
    const from = head ?? Math.max(passed + 1, Math.ceil((settings.usualHead * rows) / (top - floor)))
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
    const is = opening.crossings.size || opening.other?.crossings.size ? 'quiet' : 'worked'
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

function legsOf({ surfaces, spare }: Evidence, thing: Solid & { id: string }, bottom: number, rgb: number[]) {
  const { from, u, v, wide, deep } = boxOf(thing)
  const top = thing.top - settings.slab
  const half = settings.leg / 2
  return [0, 1, 2, 3].map((n) => {
    const [s, t] = [n === 1 || n === 2 ? wide - half : half, n > 1 ? deep - half : half]
    const [x, z] = [from[0] + u[0] * s + v[0] * t, from[1] + u[1] * s + v[1] * t]
    const heights = Array.from({ length: Math.max(1, Math.floor((top - bottom - 0.1) / 0.1)) }, (_, k) => bottom + 0.1 + k * 0.1)
    const sides: XYZ[] = [[u[0], 0, u[1]], [-u[0], 0, -u[1]], [v[0], 0, v[1]], [-v[0], 0, -v[1]]]
    const met = heights.filter((y) => sides.some((side) => surfaces.has([x, y, z], side, 0.1 + spare, 0.1))).length
    if (met < 0.5 * heights.length) return null
    return sides.map((normal, k) => {
      const run = k < 2 ? sides[2] : sides[0]
      const corner: XYZ = [x + normal[0] * half - run[0] * half, bottom, z + normal[2] * half - run[2] * half]
      return quad(thing.id, 'block', corner, [run, settings.leg], [up, top - bottom], normal, rgb.map((c) => c * 0.8), () => cellIs.seen)
    })
  })
}

function leafFace({ surfaces, spare }: Evidence, n: number, [a, b]: [Flat, Flat], floor: number): Face[] {
  const long = gap(a, b)
  if (long < 0.2) return []
  const u: XYZ = [(b[0] - a[0]) / long, 0, (b[1] - a[1]) / long]
  const normal: XYZ = [-u[2], 0, u[0]]
  const other: XYZ = [u[2], 0, -u[0]]
  return [normal, other].flatMap((facing, side) => {
    const far = side ? normal : other
    const face = quad(`door-${n + 1}`, 'door', [a[0], floor, a[1]], [u, long], [up, settings.leafHigh], facing, paint.door, (at) =>
      surfaces.has(at, facing, settings.onBlock + spare) ? cellIs.seen : surfaces.has(at, far, settings.onBlock + spare) ? cellIs.back : cellIs.open,
    )
    const { cells, columns, rows } = face
    smooth(cells, columns, rows)
    return cells.reduce((sum, v) => sum + Number(v !== cellIs.open), 0) > 0.15 * cells.length ? [face] : []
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

export function boxOf(thing: Pick<Solid, 'corners'>) {
  const [a, b, , d] = thing.corners
  const [wide, deep] = [gap(a, b), gap(a, d)]
  const axis = (p: Flat, long: number): Flat => (long ? [(p[0] - a[0]) / long, (p[1] - a[1]) / long] : [1, 0])
  return { from: a, u: axis(b, wide), v: axis(d, deep), wide, deep }
}

export function insideBox(thing: Solid) {
  const { from, u, v, wide, deep } = boxOf(thing)
  const { bottom, top } = thing
  return (at: XYZ, by: number) => {
    if (!(at[1] > bottom - by && at[1] < top + by)) return false
    const dx = at[0] - from[0],
      dz = at[2] - from[1]
    const s = dx * u[0] + dz * u[1]
    const t = dx * v[0] + dz * v[1]
    return s > -by && s < wide + by && t > -by && t < deep + by
  }
}

export function within(thing: Solid, at: XYZ, by: number) {
  return insideBox(thing)(at, by)
}

type Entry = { at: XYZ; normal: XYZ }

const nearWall = ({ walls }: Storey, { at, normal }: Entry, by: number, aligned: number) =>
  walls.some((wall) => {
    const spot: Flat = [at[0], at[2]]
    if (Math.abs(flatDot(spot, wall.normal) - wall.offset) > by) return false
    const along = flatDot(spot, wall.along)
    return along > wall.low.at - 0.1 && along < wall.high.at + 0.1 && Math.abs(normal[0] * wall.normal[0] + normal[2] * wall.normal[1]) >= aligned
  })

function groupsOf(cells: Set<string>, reach = 1) {
  const met = new Set<string>()
  const groups: string[][] = []
  for (const start of cells) {
    if (met.has(start)) continue
    met.add(start)
    const group = [start]
    for (const key of group) {
      const [i, j] = key.split(',').map(Number)
      for (let a = -reach; a <= reach; a++)
        for (let b = -reach; b <= reach; b++) {
          const next = `${i + a},${j + b}`
          if (!cells.has(next) || met.has(next)) continue
          met.add(next)
          group.push(next)
        }
    }
    groups.push(group)
  }
  return groups
}

type Seen = { s: number; t: number; y: number; up: boolean }

function cellsOf(thing: Solid, entries: Entry[]) {
  const { from, u, v } = boxOf(thing)
  const cells = new Map<string, Seen[]>()
  for (const { at, normal } of entries) {
    const away: Flat = [at[0] - from[0], at[2] - from[1]]
    const [s, t] = [flatDot(away, u), flatDot(away, v)]
    const key = `${Math.floor(s / planCell)},${Math.floor(t / planCell)}`
    const one = { s, t, y: at[1], up: normal[1] > 0.7 }
    const list = cells.get(key)
    if (list) list.push(one)
    else cells.set(key, [one])
  }
  return cells
}

function mainLevel(thing: Solid, cells: Map<string, Seen[]>) {
  const { step } = settings
  const count = (y: number) => [...cells.values()].filter((list) => list.some((one) => one.up && Math.abs(one.y - y) < step.level)).length
  let best = { y: 0, cells: 0 }
  for (let y = thing.bottom + step.level; y < thing.top + step.level; y += step.level / 2) {
    const found = count(y)
    if (found > best.cells) best = { y, cells: found }
  }
  const ups = [...cells.values()].flat().filter((one) => one.up && Math.abs(one.y - best.y) < step.level).map((one) => one.y).sort((a, b) => a - b)
  return { level: ups[ups.length >> 1] ?? thing.top, cells: best.cells }
}

function largestIn(open: Uint8Array, columns: number, rows: number) {
  const heights = new Int32Array(columns)
  let best = { i0: 0, i1: 0, j0: 0, j1: 0, count: 0 }
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) heights[i] = open[j * columns + i] ? heights[i] + 1 : 0
    for (let i0 = 0; i0 < columns; i0++) {
      let low = heights[i0]
      for (let i = i0; i < columns && low; i++) {
        low = Math.min(low, heights[i])
        const count = low * (i + 1 - i0)
        if (low > 1 && i > i0 && count > best.count) best = { i0, i1: i + 1, j0: j + 1 - low, j1: j + 1, count }
      }
    }
  }
  return best
}

function footprint(solid: Solid) {
  const { wide, deep } = boxOf(solid)
  return wide * deep
}

function piecesOf(evidence: Evidence, thing: Solid, entries: Entry[]): Solid[] | null {
  const { piece } = settings
  const { from, u, v, wide, deep } = boxOf(thing)
  const [columns, rows] = [wide, deep].map((long) => Math.max(1, Math.round(long / planCell)))
  if (columns * rows < piece.least || columns * rows > piece.most) return null
  const cells = cellsOf(thing, entries)
  const { level } = mainLevel(thing, cells)
  const corner = (i: number, j: number): Flat => {
    const [s, t] = [(i * wide) / columns, (j * deep) / rows]
    return [from[0] + u[0] * s + v[0] * t, from[1] + u[1] * s + v[1] * t]
  }
  const held = new Uint8Array(columns * rows)
  for (const [key] of cells) {
    const [i, j] = key.split(',').map((n, k) => Math.min((k ? rows : columns) - 1, Math.max(0, Number(n))))
    held[j * columns + i] = 1
  }
  const taken = new Uint8Array(columns * rows)
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < columns; i++) {
      const k = j * columns + i
      const [x, z] = corner(i + 0.5, j + 0.5)
      const { past, met } = held[k] ? { past: 0, met: 1 } : looked(evidence.parts, [x, level - 0.03, z], null, 0.05)
      taken[k] = Number(!(past > 0 && past > 2 * met))
    }
  const was = taken.slice()
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < columns; i++) {
      let [same, all] = [0, 0]
      for (let b = Math.max(0, j - 1); b <= Math.min(rows - 1, j + 1); b++)
        for (let a = Math.max(0, i - 1); a <= Math.min(columns - 1, i + 1); a++) {
          same += was[b * columns + a]
          all++
        }
      const k = j * columns + i
      taken[k] = Number(held[k] ? same > 0.25 * all : same > 0.5 * all)
    }
  const free = taken.reduce((sum, one) => sum + 1 - one, 0)
  if (free < Math.max(piece.free, piece.share * taken.length)) return null
  const edgesAlong = (lines: number, others: number, takenAt: (line: number, other: number) => number, key: (line: number, other: number) => string, along: (one: Seen) => number) =>
    Array.from({ length: lines + 1 }, (_, line) => {
      const sides: [number[], number[]] = [[], []]
      for (let other = 0; line && line < lines && other < others; other++) {
        const before = takenAt(line - 1, other)
        if (before === takenAt(line, other)) continue
        const list = cells.get(before ? key(line - 1, other) : key(line, other))
        if (list) sides[before ? 0 : 1].push(before ? Math.max(...list.map(along)) : Math.min(...list.map(along)))
      }
      const side = sides[0].length < sides[1].length ? sides[1] : sides[0]
      return side.length > 1 ? Math.min(line + 1, Math.max(line - 1, median(side))) : line
    })
  const acrossAt = edgesAlong(columns, rows, (i, j) => taken[j * columns + i], (i, j) => `${i},${j}`, ({ s }) => (s * columns) / wide)
  const alongAt = edgesAlong(rows, columns, (j, i) => taken[j * columns + i], (j, i) => `${i},${j}`, ({ t }) => (t * rows) / deep)
  const out: Solid[] = []
  while (out.length < piece.count) {
    const { i0, i1, j0, j1, count } = largestIn(taken, columns, rows)
    if (count < piece.cells) break
    for (let j = j0; j < j1; j++) taken.fill(0, j * columns + i0, j * columns + i1)
    const ys: number[] = []
    for (const [key, list] of cells) {
      const [i, j] = key.split(',').map(Number)
      if (i >= i0 && i < i1 && j >= j0 && j < j1) for (const one of list) ys.push(one.y)
    }
    if (ys.length < 4) continue
    ys.sort((a, b) => a - b)
    const [s0, s1, t0, t1] = [acrossAt[i0], acrossAt[i1], alongAt[j0], alongAt[j1]]
    out.push({ corners: [corner(s0, t0), corner(s1, t0), corner(s1, t1), corner(s0, t1)], top: ys[Math.ceil(0.98 * (ys.length - 1))], bottom: thing.bottom })
  }
  return out.length ? out : null
}

function stepsOf(thing: Solid, entries: Entry[]): { main: Solid; more: Solid[] } {
  const { step } = settings
  const { from, u, v, wide, deep } = boxOf(thing)
  const whole = { main: { corners: thing.corners, top: thing.top, bottom: thing.bottom }, more: [] }
  const cells = cellsOf(thing, entries)
  const { level, cells: flat } = mainLevel(thing, cells)
  if (flat < Math.max(4, (step.least * wide * deep) / planCell ** 2)) return whole
  const highest = (list: { y: number }[]) => Math.max(...list.map((one) => one.y))
  const raised = new Set([...cells].filter(([, list]) => highest(list) > level + step.apart).map(([key]) => key))
  const onMain = [...cells].filter(([, list]) => list.some((one) => one.up && Math.abs(one.y - level) < step.level)).map(([key]) => key)
  const rect = (keys: string[], keep: (y: number) => boolean): Solid | null => {
    const own = keys.flatMap((key) => cells.get(key) ?? []).filter((one) => keep(one.y))
    if (!own.length) return null
    const range = (values: number[], long: number): Flat => {
      const sorted = values.sort((a, b) => a - b)
      const [low, high] = [sorted[Math.floor(0.02 * sorted.length)], sorted[Math.ceil(0.98 * (sorted.length - 1))]]
      return [low < step.edge ? 0 : low, high > long - step.edge ? long : high]
    }
    let [s0, s1] = range(own.map((one) => one.s), wide)
    let [t0, t1] = range(own.map((one) => one.t), deep)
    if (s1 - s0 < step.thin) [s0, s1] = [(s0 + s1 - step.thin) / 2, (s0 + s1 + step.thin) / 2]
    if (t1 - t0 < step.thin) [t0, t1] = [(t0 + t1 - step.thin) / 2, (t0 + t1 + step.thin) / 2]
    const corner = (s: number, t: number): Flat => [from[0] + u[0] * s + v[0] * t, from[1] + u[1] * s + v[1] * t]
    const ys = own.map((one) => one.y).sort((a, b) => a - b)
    return { corners: [corner(s0, t0), corner(s1, t0), corner(s1, t1), corner(s0, t1)], top: ys[Math.ceil(0.97 * (ys.length - 1))], bottom: ys[0] }
  }
  const area = (solid: Solid) => gap(solid.corners[0], solid.corners[1]) * gap(solid.corners[1], solid.corners[2])
  const main = rect(onMain, (y) => Math.abs(y - level) < step.level)
  if (!main) return whole
  main.top = level
  main.bottom = thing.bottom
  const more: Solid[] = []
  let small = 0
  for (const group of groupsOf(raised)) {
    const solid = rect(group, (y) => y > level + step.level)
    if (!solid) continue
    if (area(solid) > step.whole * wide * deep) return whole
    if (group.length < step.cells) {
      small++
      continue
    }
    const beside = !within({ ...main, top: solid.top, bottom: thing.bottom }, middleOf(solid), 0.02)
    solid.bottom = beside ? thing.bottom : solid.bottom < level + step.apart + 0.05 ? level : solid.bottom
    more.push(solid)
  }
  const lower = new Set([...cells].filter(([key, list]) => !raised.has(key) && !onMain.includes(key) && highest(list) < level - step.apart).map(([key]) => key))
  for (const group of groupsOf(lower)) {
    const solid = rect(group, () => true)
    if (!solid || group.length < 2 * step.cells || within({ ...main, top: level, bottom: thing.bottom }, middleOf(solid), 0)) continue
    solid.bottom = Math.min(thing.bottom, solid.top - step.thin)
    more.push(solid)
  }
  const covered = [main, ...more].reduce((sum, solid) => sum + area(solid), 0)
  if (area(main) > step.full * wide * deep || covered < step.least * wide * deep) {
    main.corners = thing.corners
    for (let n = more.length - 1; n >= 0; n--) if (more[n].top < level && within({ ...main, bottom: thing.bottom }, middleOf(more[n]), 0)) more.splice(n, 1)
  }
  if (!more.length && !small && Math.abs(level - thing.top) < step.apart) return whole
  return { main, more: more.slice(0, 8) }
}

const middleOf = ({ corners, top, bottom }: Solid): XYZ => {
  const [x, z] = between(corners[0], corners[2])
  return [x, (top + bottom) / 2, z]
}

function unlisted(storey: Storey, entries: Entry[], floor: number): HomeThing[] {
  const { loose } = settings
  const axis = [...storey.walls].sort((a, b) => b.high.at - b.low.at - (a.high.at - a.low.at))[0]?.along ?? [1, 0]
  const across: Flat = [-axis[1], axis[0]]
  const free = entries.filter(
    (entry) => entry.at[1] > floor + 0.06 && entry.at[1] < floor + loose.high && !nearWall(storey, entry, loose.wall, 0) && !storey.leaves.some(({ ends }) => gap(between(...ends), [entry.at[0], entry.at[2]]) < 0.7),
  )
  const cells = new Map<string, Entry[]>()
  for (const entry of free) {
    const spot: Flat = [entry.at[0], entry.at[2]]
    const key = `${Math.floor(flatDot(spot, axis) / planCell)},${Math.floor(flatDot(spot, across) / planCell)}`
    const list = cells.get(key)
    if (list) list.push(entry)
    else cells.set(key, [entry])
  }
  const found: HomeThing[] = []
  for (const group of groupsOf(new Set(cells.keys()), 2)) {
    const own = group.flatMap((key) => cells.get(key) ?? [])
    const [s, t, y] = [(e: Entry) => flatDot([e.at[0], e.at[2]], axis), (e: Entry) => flatDot([e.at[0], e.at[2]], across), (e: Entry) => e.at[1]].map((of) => own.map(of).sort((a, b) => a - b))
    const range = (list: number[]): Flat => [list[Math.floor(0.02 * list.length)], list[Math.ceil(0.98 * (list.length - 1))]]
    const [[s0, s1], [t0, t1], [y0, y1]] = [range(s), range(t), range(y)]
    const [wide, deep] = [s1 - s0, t1 - t0]
    const bottom = y0 < floor + 0.2 ? floor : y0
    const high = y1 - bottom
    if (own.length < loose.least || Math.max(wide, deep) > loose.widest || Math.min(wide, deep) < loose.narrow || high < loose.narrow) continue
    if (own.length < (loose.dense * (Math.max(wide, deep) * high + wide * deep)) / planCell ** 2) continue
    const corner = (a: number, b: number): Flat => [axis[0] * a + across[0] * b, axis[1] * a + across[1] * b]
    found.push({
      id: `seen-${found.length + 1}`,
      kind: 'object',
      part: storey.parts[0],
      readings: [],
      missingIn: [],
      room: storey.room[cellAt(storey.grid, corner((s0 + s1) / 2, (t0 + t1) / 2))] ?? -1,
      standing: bottom === floor,
      on: null,
      corners: [corner(s0, t0), corner(s1, t0), corner(s1, t1), corner(s0, t1)],
      sides: [],
      wallSides: [],
      top: y1,
      bottom,
      frames: [],
      size: {},
    })
  }
  return found
}

function blockFaces(evidence: Evidence, thing: Solid & Pick<HomeThing, 'id' | 'kind' | 'standing' | 'outline'>, floor: number, rgb: number[]) {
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
    const long = Math.max(...thing.corners.map((c, n) => gap(c, thing.corners[(n + 1) % 4])))
    const deskLike = top - bottom > 0.6 && top - bottom < 1 && long > 0.8
    const [air, solid] = [counts[cellIs.air] / all, counts[cellIs.seen] / all]
    openUnder = solid < settings.openUnder && (thing.kind === 'table' || deskLike ? air > Math.min(settings.openUnder, solid) : air > 0.6)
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
  const { parts, walls, things, grid, room, levels, levelOf, jambs, leaves } = storey
  const evidence: Evidence = { parts, surfaces, spare: parts.length > 1 ? Math.max(...parts.map(spareOf)) / 2 : 0 }
  const main = levels.reduce((a, b) => (b.cells > a.cells ? b : a), levels[0])
  const floor = main?.y ?? Math.min(...parts.map(groundOf))
  const massing: Massing = { faces: [], edges: [], blocks: [], small: [], doors: [], ceiling: false, floor, heads: new Map() }
  const { faces } = massing
  for (const wall of walls) faces.push(...wallFaces(evidence, wall, floor, massing))
  const tops = faces.filter((f) => f.of === 'wall').map((f) => floor + f.high)
  const high = tops.length ? Math.max(...tops) : floor + 2.4
  const alone = jambs.filter(([a, b], n) => !jambs.slice(0, n).some(([c, d]) => (gap(a, c) < 0.04 && gap(b, d) < 0.04) || (gap(a, d) < 0.04 && gap(b, c) < 0.04)))
  for (const [n, jamb] of alone.entries()) faces.push(...jambFace(evidence, n, jamb, floor, high))
  for (const [n, { ends }] of leaves.entries()) {
    const panel = leafFace(evidence, n, ends, floor)
    if (panel.length) massing.doors.push(n)
    faces.push(...panel)
  }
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
        if (surfaces.has(at, up, settings.onFloor + evidence.spare)) return cellIs.seen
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
    faces.push(flat(y, down, 'ceiling', (at) => (surfaces.has(at, down, settings.onWall + evidence.spare) ? cellIs.seen : cellIs.open)))
  const kept = things.filter((thing) => !taken(thing))
  const owned = kept.map((): Entry[] => [])
  const free: Entry[] = []
  const boxes = kept.map((thing) => insideBox({ ...thing, bottom: thing.standing ? Math.max(floor, thing.bottom) + 0.05 : thing.bottom - 0.02 }))
  const allBoxes = things.map(insideBox)
  for (let n = 0; n < surfaces.count; n++) {
    const entry = surfaces.entry(n)
    let own = false
    for (let k = 0; k < boxes.length; k++) {
      if (!boxes[k](entry.at, 0.04)) continue
      own = true
      if (!nearWall(storey, entry, 0.05, 0.8)) owned[k].push(entry)
    }
    if (!own && !allBoxes.some((inside) => inside(entry.at, 0.08))) free.push(entry)
  }
  const extra = unlisted(storey, free, floor)
  const every = [
    ...kept.map((thing, n) => ({ thing, entries: owned[n], listed: true })),
    ...extra.map((thing) => {
      const owns = insideBox(thing)
      return { thing, entries: free.filter(({ at }) => owns(at, 0.04)), listed: false }
    }),
  ]
  for (const { thing, entries, listed } of every) {
    const { wide, deep } = boxOf(thing)
    const tall = thing.top - thing.bottom
    if ([wide, deep, tall].filter((v) => v < settings.small).length > 1 || Math.max(wide, deep, tall) < 2 * settings.small) {
      massing.small.push(thing)
      continue
    }
    const steps = stepsOf(thing, entries)
    const same = steps.main.top === thing.top && steps.main.corners === thing.corners
    const inOthers = every
      .filter((other) => other.thing !== thing && footprint(other.thing) < footprint(thing))
      .map((other) => insideBox(other.thing))
    const on = every.some((other) => other.thing !== thing && Math.abs(other.thing.top - thing.bottom) < 0.1 && thing.corners.every(([x, z]) => within({ ...other.thing, bottom: -Infinity, top: Infinity }, [x, 0, z], 0.1)))
    const alone = on || (same && thing.outline?.length) ? [] : entries.filter(({ at }) => !inOthers.some((inside) => inside(at, 0.02)))
    const pieces = alone.length ? piecesOf(evidence, thing, alone) : null
    const footprints = (pieces ?? []).map((piece) => insideBox({ ...piece, bottom: -Infinity, top: Infinity }))
    const nearest = footprints.length ? alone.map(({ at }) => footprints.findIndex((inside) => inside(at, 0.05))) : []
    const made = pieces?.map((piece, k) => stepsOf(piece, alone.filter((_, n) => nearest[n] === k))) ?? [steps]
    const [{ main }] = made
    const others = made.slice(1).map((one) => one.main)
    const more = made.flatMap((one) => one.more)
    const colours = coloursOf([main, ...others, ...more], cloud)
    const { faces: own, openUnder, edges } = blockFaces(evidence, { ...thing, ...main, outline: same ? thing.outline : undefined }, floor, colours[0])
    faces.push(...own)
    if (!pieces) massing.edges.push(...edges)
    for (const [k, solid] of [...others, ...more].entries())
      faces.push(...blockFaces(evidence, { ...solid, id: thing.id, kind: k < others.length ? thing.kind : 'object', standing: k < others.length ? thing.standing : solid.bottom <= floor + 0.05 }, floor, colours[k + 1]).faces)
    const seenTop = entries.some(({ at, normal }) => normal[1] > 0.7 && Math.abs(at[1] - main.top) < 0.04)
    const heightSeen = seenTop || thing.size.height?.atLeast !== true
    massing.blocks.push({ thing, main, more: [...others, ...more], openUnder, heightSeen, listed })
    if (!heightSeen)
      for (const [k, a] of main.corners.entries()) {
        const b = main.corners[(k + 1) % 4]
        massing.edges.push({ id: thing.id, from: [a[0], main.top, a[1]], to: [b[0], main.top, b[1]], is: 'worked' })
      }
  }
  return massing
}

function coloursOf(things: Solid[], { positions: p, colors, radii }: RoomCloud) {
  const sums = things.map(() => [0, 0, 0, 0])
  const boxes = things.map((thing) => {
    const xs = thing.corners.map((c) => c[0])
    const zs = thing.corners.map((c) => c[1])
    return { bounds: [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)], contains: insideBox(thing) }
  })
  const every = Math.max(1, Math.floor(radii.length / 200000))
  for (let i = 0; i < radii.length; i += every) {
    const at: XYZ = [p[3 * i], p[3 * i + 1], p[3 * i + 2]]
    for (let n = 0; n < boxes.length; n++) {
      const { bounds: box, contains } = boxes[n]
      if (at[0] < box[0] || at[0] > box[1] || at[2] < box[2] || at[2] > box[3]) continue
      if (at[1] < things[n].bottom + 0.03 || !contains(at, 0.02)) continue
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
  plain: Uint8Array
  mixed: Uint8Array
  block: Uint8Array
  on: Int32Array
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

function projectFaces(camera: PerspectiveCamera, faces: Face[]) {
  const { detail } = settings
  const big = resized(camera, camera.width * detail, camera.height * detail)
  const { width, height, pose: m, near } = big
  const [fx, fy, cx, cy] = big.intrinsics
  const total = width * height
  const depth = new Float32Array(total).fill(Infinity)
  const face = new Int32Array(total).fill(-1)
  const cell = new Uint8Array(total)
  const eye: XYZ = [m[12], m[13], m[14]]
  const rightward = m.slice(0, 3)
  const upward = m.slice(4, 7)
  const back = m.slice(8, 11)
  const linear = (axis: XYZ) => [dot(rightward, axis) / fx, dot(upward, axis) / fy, -dot(back, axis)]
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
      return [dot(rightward, d), dot(upward, d), -dot(back, d)]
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
    const [y0, y1] = [
      Math.max(0, Math.ceil(Math.min(...ys) - 0.5)),
      Math.min(height - 1, Math.floor(Math.max(...ys) + 0.5)),
    ]
    if (y1 < y0 || Math.max(...xs) < -1 || Math.min(...xs) > width) continue
    const [ln, lu, lv] = [linear(f.normal), linear(f.u), linear(f.v)]
    const [eu, ev] = [dot(toEye, f.u), dot(toEye, f.v)]
    for (let y = y0; y <= y1; y++) {
      let [left, right] = [Infinity, -Infinity]
      for (let k = 0; k < xs.length; k++) {
        const j = (k + 1) % xs.length
        const low = Math.min(ys[k], ys[j]),
          high = Math.max(ys[k], ys[j])
        if (high < y - 1 || low > y + 1) continue
        let a = xs[k]
        let b = xs[j]
        if (high - low >= 1e-6) {
          const dx = xs[j] - xs[k]
          const dy = ys[j] - ys[k]
          a = xs[k] + (dx * (Math.max(low, y - 1) - ys[k])) / dy
          b = xs[k] + (dx * (Math.min(high, y + 1) - ys[k])) / dy
        }
        left = Math.min(left, a, b)
        right = Math.max(right, a, b)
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
        const is =
          f.cells[Math.floor((t * f.rows) / f.high) * f.columns + Math.floor((s * f.columns) / f.wide)]
        if (!is) continue
        depth[at] = d
        face[at] = n
        cell[at] = front < 0 && !f.both && is !== cellIs.unseen && is !== cellIs.worked ? cellIs.back : is
      }
    }
  }
  return { width, depth, face, cell }
}

const solid = (is: number) =>
  is !== cellIs.open && is !== cellIs.unseen && is !== cellIs.worked && is !== cellIs.back

function majority(a: number, b: number, c: number, d: number) {
  if (a === b || a === c || a === d) return a
  if (b === c || b === d) return b
  return c === d ? c : a
}

function visible(camera: PerspectiveCamera, samples: ReturnType<typeof projectFaces>) {
  const { width, height } = camera
  const { width: wide, cell, face, depth: distances } = samples
  const depth = new Float32Array(width * height)
  const on = new Int32Array(depth.length)
  const is = new Uint8Array(depth.length)
  for (let y = 0, to = 0; y < height; y++) {
    for (let x = 0; x < width; x++, to++) {
      const a = (y * wide + x) * settings.detail
      const b = a + wide
      depth[to] = Math.min(distances[a], distances[a + 1], distances[b], distances[b + 1])
      on[to] = solid(cell[a]) ? face[a] : -1
      is[to] = majority(cell[a], cell[a + 1], cell[b], cell[b + 1]) || cellIs.unseen
    }
  }
  return { width, height, depth, on, is }
}

export function measureMassing(camera: PerspectiveCamera, { faces }: Pick<Massing, 'faces'>) {
  return visible(camera, projectFaces(camera, faces))
}

export function drawMassing(camera: PerspectiveCamera, { faces }: Pick<Massing, 'faces'>): Simple {
  const { detail } = settings
  const samples = projectFaces(camera, faces)
  const { width, depth, face, cell } = samples
  const total = depth.length
  const lights = faces.map(
    ({ normal, both }) => 0.86 + 0.13 * (both ? Math.abs(dot(normal, sun)) : dot(normal, sun)),
  )
  const out: Simple = {
    ...visible(camera, samples),
    rgba: new Uint8Array(4 * camera.width * camera.height),
    plain: new Uint8Array(3 * camera.width * camera.height),
    mixed: new Uint8Array(camera.width * camera.height),
    block: new Uint8Array(camera.width * camera.height),
  }
  const creased = (a: number, b: number) => {
    if (b >= total || face[a] === face[b]) return false
    if (face[a] < 0 || face[b] < 0) return solid(cell[face[a] < 0 ? b : a])
    if (!solid(cell[a]) && !solid(cell[b])) return false
    const apart = Math.abs(depth[a] - depth[b]) > 0.03 * Math.min(depth[a], depth[b])
    return apart || dot(faces[face[a]].normal, faces[face[b]].normal) < 0.95
  }
  const tones = faces.map(({ rgb }, n) => rgb.map((v) => Math.min(255, v * lights[n])))
  const tints: Record<number, number[]> = {
    [cellIs.window]: [0.86, 0.96, 1.06],
    [cellIs.door]: [0.94, 0.86, 0.76],
  }
  const colourOf = (at: number, x: number, y: number): readonly number[] => {
    const is = cell[at]
    const n = face[at]
    if (!solid(is))
      return hatched(x, y, is || cellIs.unseen, out.width, n >= 0 ? tones[n].map((v) => v * 0.86) : undefined)
    const tint = tints[is]
    return tint ? faces[n].rgb.map((v, c) => Math.min(255, v * lights[n] * tint[c])) : tones[n]
  }
  const four = [0, 0, 0, 0]
  for (let y = 0; y < out.height; y++)
    for (let x = 0; x < out.width; x++) {
      const to = y * out.width + x
      let [r, g, b] = [0, 0, 0]
      let known = -1
      let nearest = -1
      let rgb: readonly number[] = tones[0]
      for (let k = 0; k < 4; k++) {
        const bx = x * detail + (k & 1)
        const at = (y * detail + (k >> 1)) * width + bx
        four[k] = at
        if (known < 0 || face[at] !== face[known] || cell[at] !== cell[known]) rgb = colourOf(at, x, y)
        known = at
        const line = (bx < width - 1 && creased(at, at + 1)) || creased(at, at + width) ? 0.42 : 1
        r += rgb[0] * line
        g += rgb[1] * line
        b += rgb[2] * line
        if (nearest < 0 && face[at] >= 0) nearest = at
      }
      if (nearest >= 0) {
        out.block[to] = Number(faces[face[nearest]].of === 'block')
        for (let c = 0; c < 3; c++) out.plain[3 * to + c] = tones[face[nearest]][c]
      }
      const n = face[four[0]]
      if (n >= 0 && n === face[four[1]] && n === face[four[2]] && n === face[four[3]]) {
        const first = solid(cell[four[0]])
        for (let k = 1; k < 4; k++) if (solid(cell[four[k]]) !== first) out.mixed[to] = 1
      }
      out.rgba[4 * to] = Math.round(r / 4)
      out.rgba[4 * to + 1] = Math.round(g / 4)
      out.rgba[4 * to + 2] = Math.round(b / 4)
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
