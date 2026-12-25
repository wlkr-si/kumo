import type { Scan, XYZ } from './capture.ts'
import { unproject } from './capture.ts'
import { roomSurface } from './geometry.ts'
import { type Flat, observePlan, type RoomThing, roomThings } from './plan.ts'
import type { OpenedScan } from './recording.ts'
import { Refusal } from './select.ts'
import {
  type Bead,
  beads,
  type Colour,
  chromaGap,
  coloured,
  evenly,
  isCord,
  light,
  lightRatio,
  Near,
  seenIn,
  strandsIn,
  strung,
} from './trace.ts'
import { depthToStored, toUpright, uprightSize, uprightTurn } from './upright.ts'
import { type RoomCloud, roomCloud } from './view.ts'

const settings = {
  floorAbove: 0.015,
  floorFacing: 0.03,
  onFloor: 0.05,
  onSupport: 0.035,
  beside: 0.015,
  wallNear: 0.035,
  wallMount: 0.05,
  wallRaised: 0.008,
  wallSmall: 0.25,
  supportArea: 0.1,
  supportSlab: 0.018,
  flatAbove: 0.008,
  topOff: 0.09,
  leastPoints: 12,
  least: [0.05, 0.03],
  strandLong: 0.3,
  strandThick: 0.15,
  samples: 1.2e6,
  cloudFrames: 130,
  building: [1, 3, 6, 7],
  ownChroma: 0.1,
  ownLight: 1.35,
  flatPiece: 0.08,
  besideWall: 0.08,
  overhead: 1.9,
  cutAbove: 2,
  sheetThick: 0.28,
  sheetTall: 0.4,
  sheetGap: 0.12,
  planObject: 1.6,
  touches: 0.04,
  mostGap: 0.5,
  crumb: 0.15,
  seatLabel: 5,
  seatWide: 1.1,
  seatSpare: 0.3,
  seatOver: 0.4,
  seatDrop: 0.5,
  smallBox: 0.4,
  largest: 4,
  apartChroma: 0.15,
  apartLight: 2.6,
  apartShare: 0.12,
  apartPoints: 40,
  apartWide: 0.06,
  apartOver: 0.25,
  stepShare: 0.18,
  filled: 0.5,
  sameSpace: 0.6,
  cutNear: 0.025,
  cutShare: 0.35,
  ended: 0.3,
  offFloor: 0.2,
}

export type Cloud = Pick<RoomCloud, 'positions' | 'normals' | 'colors'> & {
  voxel: number
  noise: number
}
export type Placed = { base: XYZ; width: number; height: number; depth: number; yawDegrees: number }

const none = -1
const structure = -2

const flatCell = (x: number, z: number, size: number) =>
  (Math.floor(x / size) + 65536) * 131072 + Math.floor(z / size) + 65536

function joined({ positions }: Cloud, ids: number[], size: number) {
  const grid = new Near(size)
  for (const i of ids) grid.add(positions.subarray(3 * i, 3 * i + 3), i)
  return grid.groups()
}

const append = (into: number[], from: number[]) => {
  for (const i of from) into.push(i)
}

const middle = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[sorted.length >> 1] ?? 0
}

function medianColour(cloud: Cloud, ids: number[]): Colour {
  return [0, 1, 2].map((k) => middle(ids.map((i) => cloud.colors[3 * i + k]))) as Colour
}

const inBox = (corners: Flat[], margin: number) => {
  const [a, b, , d] = corners
  const side = (to: Flat): [Flat, number] => {
    const long = Math.hypot(to[0] - a[0], to[1] - a[1]) || 1
    return [[(to[0] - a[0]) / long, (to[1] - a[1]) / long], long]
  }
  const [u, wide] = side(b),
    [v, deep] = side(d)
  return (x: number, z: number) => {
    const s = (x - a[0]) * u[0] + (z - a[1]) * u[1],
      t = (x - a[0]) * v[0] + (z - a[1]) * v[1]
    return s >= -margin && s <= wide + margin && t >= -margin && t <= deep + margin
  }
}

type Plan = Awaited<ReturnType<typeof observePlan>>
type Support = { height: number; colour: Colour; points: number[]; cells: Set<number>; owner: number }
export type Part = {
  points: number[]
  from: 'furniture' | 'cluster' | 'wall'
  planned: RoomThing | null
  wall: string | null
  seat?: boolean
}

const cellsNear = (cells: Set<number>, x: number, z: number, size: number, reach: number) => {
  for (let dx = -reach; dx <= reach; dx++)
    for (let dz = -reach; dz <= reach; dz++)
      if (cells.has(flatCell(x + dx * size, z + dz * size, size))) return true
  return false
}

function noiseOf({ positions: p, normals: n }: Cloud, plan: Plan) {
  const off: number[] = []
  const floors = plan.floors.map((f) => f.height)
  for (let i = 0; i < p.length / 3; i++) {
    if (n[3 * i + 1] < 90) continue
    const away = Math.min(...floors.map((f) => Math.abs(p[3 * i + 1] - f)))
    if (away < 0.08) off.push(away)
  }
  return off.length > 200 ? Math.min(0.02, 1.48 * middle(off)) : 0
}

function markStructure(cloud: Cloud, plan: Plan, owner: Int32Array) {
  const { positions: p, normals: n } = cloud
  const spare = 2 * cloud.noise
  const floors = plan.floors.map((f) => f.height)
  const lowest = Math.min(...floors)
  const ceiling = plan.heights.ceiling
  const mounted = plan.walls.map((): number[] => [])
  const lines = plan.walls.map((w) => {
    const [a, b] = [w.from.at, w.to.at]
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    return { a, u: [(b[0] - a[0]) / long, (b[1] - a[1]) / long], long, facing: w.facing }
  })
  for (let i = 0; i < owner.length; i++) {
    const [x, y, z] = [p[3 * i], p[3 * i + 1], p[3 * i + 2]]
    const level = floors.some(
      (f) =>
        Math.abs(y - f) < settings.floorAbove + spare ||
        (Math.abs(y - f) < settings.floorFacing + spare && n[3 * i + 1] > 90),
    )
    if (level || y < lowest || (ceiling !== null && y > ceiling - 0.05)) {
      owner[i] = structure
      continue
    }
    for (const [k, { a, u, long, facing }] of lines.entries()) {
      const along = (x - a[0]) * u[0] + (z - a[1]) * u[1]
      if (along < -0.1 || along > long + 0.1) continue
      const off = (x - a[0]) * facing[0] + (z - a[1]) * facing[1]
      if (Math.abs(off) > settings.wallMount + spare) continue
      const toward = (n[3 * i] * facing[0] + n[3 * i + 2] * facing[1]) / 127
      if (toward > 0.6) mounted[k].push(i)
      if (off < 0.015 + spare || (off < settings.wallNear + spare && toward > 0.7)) {
        owner[i] = structure
        break
      }
    }
  }
  return mounted
}

function findSupports(cloud: Cloud, plan: Plan, owner: Int32Array) {
  const { positions: p, normals: n, voxel } = cloud
  const lowest = Math.min(...plan.floors.map((f) => f.height))
  const up: number[] = []
  for (let i = 0; i < owner.length; i++)
    if (owner[i] === none && n[3 * i + 1] > 108 && p[3 * i + 1] > lowest + 0.15) up.push(i)
  const bins = new Map<number, number[]>()
  for (const i of up) {
    const bin = Math.round(p[3 * i + 1] / 0.01)
    const held = bins.get(bin)
    if (held) held.push(i)
    else bins.set(bin, [i])
  }
  const count = (bin: number) => bins.get(bin)?.length ?? 0
  const supports: Support[] = []
  const peaks = [...bins.keys()].sort((a, b) => count(b) - count(a) || a - b)
  const used = new Set<number>()
  const size = 2 * voxel
  for (const peak of peaks) {
    if (count(peak) * voxel * voxel < settings.supportArea / 8) break
    const near = [-2, -1, 0, 1, 2].flatMap((d) => bins.get(peak + d) ?? []).filter((i) => !used.has(i))
    for (const points of joined(cloud, near, size)) {
      const cells = new Set(points.map((i) => flatCell(p[3 * i], p[3 * i + 2], size)))
      if (cells.size * size * size < settings.supportArea) continue
      const height = middle(points.map((i) => p[3 * i + 1]))
      for (const i of points) used.add(i)
      supports.push({ height, colour: medianColour(cloud, points), points, cells, owner: none })
    }
  }
  return supports
}

function mountedParts(
  cloud: Cloud,
  plan: Plan,
  mounted: number[][],
  taken: (i: number) => boolean,
  building: Building,
) {
  const parts: Part[] = []
  for (const [k, all] of mounted.entries()) {
    const wall = plan.walls[k]
    if (all.length < 50) continue
    const base = medianColour(cloud, all)
    const { positions: p, voxel } = cloud
    const strong = new Set<number>()
    const differs = all.filter((i) => {
      if (taken(i)) return false
      const c = cloud.colors.subarray(3 * i, 3 * i + 3)
      const [chroma, ratio] = [chromaGap(c, base), lightRatio(c, base)]
      if (chroma > 0.1 || ratio > 1.45) strong.add(i)
      const off =
        (p[3 * i] - wall.from.at[0]) * wall.facing[0] + (p[3 * i + 2] - wall.from.at[1]) * wall.facing[1]
      return (
        strong.has(i) || (off > settings.wallRaised + 2.5 * cloud.noise && (chroma > 0.04 || ratio > 1.1))
      )
    })
    for (const points of joined(cloud, differs, 2 * voxel)) {
      const { width, height, depth } = placedBox(cloud, points, yawOf(cloud, points, 0))
      const wide = Math.max(width, depth) + voxel,
        tall = height + voxel
      if (Math.max(wide, tall) > 10 * Math.min(wide, tall)) continue
      const sure = points.filter((i) => strong.has(i)).length > 0.2 * points.length
      const full = (points.length * voxel * voxel) / (wide * tall)
      const raised = middle(
        points.map(
          (i) =>
            (p[3 * i] - wall.from.at[0]) * wall.facing[0] + (p[3 * i + 2] - wall.from.at[1]) * wall.facing[1],
        ),
      )
      if (
        raised < settings.wallRaised + 2.5 * cloud.noise &&
        building.own(points) > 0.5 &&
        Math.max(wide, tall) > settings.wallSmall / 2
      ) {
        building.left++
        continue
      }
      if (!sure && (Math.max(wide, tall) > settings.wallSmall || full < 0.5)) continue
      parts.push({ points, from: 'wall', planned: null, wall: wall.id })
    }
  }
  return parts
}

type Building = {
  own: (ids: number[]) => number
  is: (part: Part) => boolean
  said: (ids: number[], labels: number[]) => number
  left: number
}

async function buildingOf(scan: Scan, cloud: Cloud, plan: Plan, owner: Int32Array): Promise<Building> {
  const { positions: p, normals: n, colors } = cloud
  const lowest = Math.min(...plan.floors.map((f) => f.height))
  const tints: { colour: number[]; n: number }[] = []
  const shell: number[] = []
  for (let i = 0; i < owner.length; i++)
    if (owner[i] === structure && Math.abs(n[3 * i + 1]) < 64 && p[3 * i + 1] > lowest + 0.1) shell.push(i)
    else if (owner[i] === structure && n[3 * i + 1] < -90) shell.push(i)
  const some = evenly(shell, 6000)
  for (const i of some) {
    const c = colors.subarray(3 * i, 3 * i + 3)
    const near = tints.find((t) => chromaGap(t.colour, c) < 0.06 && lightRatio(t.colour, c) < 1.2)
    if (near) near.n++
    else tints.push({ colour: [c[0], c[1], c[2]], n: 1 })
  }
  const usual = tints.filter((t) => t.n > 0.03 * some.length)
  const isOwn = (i: number) => {
    const c = colors.subarray(3 * i, 3 * i + 3)
    return usual.some(
      (t) => chromaGap(t.colour, c) < settings.ownChroma && lightRatio(t.colour, c) < settings.ownLight,
    )
  }
  const own = (ids: number[]) => {
    const few = evenly(ids, 400)
    return few.filter(isOwn).length / (few.length || 1)
  }
  const wall = new Near(settings.besideWall)
  for (const i of evenly(shell, 60000)) wall.add(p.subarray(3 * i, 3 * i + 3), i)
  const mesh = scan.meshes.length ? await roomSurface(scan).catch(() => null) : null
  const marks = new Float32Array(3 * (mesh?.categories.length ?? 0))
  const labelled = new Near(0.1)
  for (let t = 0; t < marks.length / 3; t++) {
    const { indices, positions } = mesh as NonNullable<typeof mesh>
    for (let k = 0; k < 3; k++)
      marks[3 * t + k] = [0, 1, 2].reduce((sum, j) => sum + positions[3 * indices[3 * t + j] + k] / 3, 0)
    labelled.add(marks.subarray(3 * t, 3 * t + 3), t)
  }
  const said = (ids: number[], wanted: number[]) => {
    const few = evenly(ids, 200)
    const like = few.filter((i) => {
      const t = labelled.closest(p.subarray(3 * i, 3 * i + 3), marks, 0.1)
      return t >= 0 && wanted.includes(mesh?.categories[t] ?? 0)
    })
    return like.length / (few.length || 1)
  }
  const ceiling = plan.heights.ceiling ?? Infinity
  const is = ({ points }: Part) => {
    const few = evenly(points, 200)
    const share = (test: (i: number) => boolean) => few.filter(test).length / few.length
    if (own(points) < 0.6) return false
    const at = (i: number) => p.subarray(3 * i, 3 * i + 3)
    const named = said(points, settings.building) > 0.5
    const { base, width, height, depth } = placedBox(cloud, points, yawOf(cloud, points, 0), true)
    const thin = settings.flatPiece + 4 * cloud.noise
    const high = base[1] > lowest + settings.overhead
    if (high && (named || Math.max(width, depth) > 0.6 || height < thin)) return true
    if (base[1] < lowest + 0.6 && base[1] + height > ceiling - 0.3 && own(points) > 0.8) return true
    const upright = share((i) => Math.abs(n[3 * i + 1]) < 70)
    if (upright < 0.7 || Math.min(width, depth) > thin) return false
    if (named) return true
    if (Math.max(width, depth, height) < settings.smallBox) {
      const raised = plan.walls.some(({ from, to, facing }) => {
        const off = (base[0] - from.at[0]) * facing[0] + (base[2] - from.at[1]) * facing[1]
        const along = (base[2] - from.at[1]) * facing[0] - (base[0] - from.at[0]) * facing[1]
        const long = Math.hypot(to.at[0] - from.at[0], to.at[1] - from.at[1])
        return off > 0.015 + 2.5 * cloud.noise && off < 0.2 && Math.abs(along) < long
      })
      if (raised) return false
    }
    return share((i) => wall.closest(at(i), p, settings.besideWall) >= 0) > 0.4
  }
  return { own, is, said, left: 0 }
}

function withoutBuilding(cloud: Cloud, parts: Part[], building: Building) {
  return parts.flatMap((part): Part[] => {
    if (part.from !== 'cluster') return [part]
    const { width, height, depth } = placedBox(cloud, part.points, yawOf(cloud, part.points, 0))
    if (Math.max(width, height, depth) < settings.cutAbove) return [part]
    const mixed = building.own(part.points)
    if (mixed < 0.05 || mixed > 0.9) return [part]
    const own = part.points.filter((i) => building.own([i]) > 0)
    const taken = new Set(own)
    const rest = part.points.filter((i) => !taken.has(i))
    return [rest, own].flatMap((ids) =>
      joined(cloud, ids, 1.5 * cloud.voxel).map((points) => ({ ...part, points })),
    )
  })
}

function joinSeats(cloud: Cloud, parts: Part[], building: Building) {
  const p = cloud.positions
  type Seat = { part: Part; plan: boolean; said: boolean; colour: Colour; box: Placed }
  const seatOf = (part: Part): Seat => ({
    part,
    plan: part.from === 'furniture',
    said: part.from === 'furniture' || building.said(part.points, [settings.seatLabel]) >= 0.5,
    colour: medianColour(cloud, part.points),
    box: placedBox(cloud, part.points, yawOf(cloud, part.points, 0), true),
  })
  const spans = ({ part }: Seat, yaw: number) => {
    const [u, v] = turnOf(yaw)
    const few = evenly(part.points, 1200)
    const along = (axis: Flat) =>
      extentOf(
        few.map((i) => p[3 * i] * axis[0] + p[3 * i + 2] * axis[1]),
        true,
      )
    return [
      along(u),
      extentOf(
        few.map((i) => p[3 * i + 1]),
        true,
      ),
      along(v),
    ]
  }
  const isSeat = (part: Part) => part.from === 'furniture' && part.planned?.kind === 'seat'
  const seats: Seat[] = []
  const others: Part[] = []
  for (const part of parts) {
    const near = isSeat(part) || (part.from === 'cluster' && part.points.length >= settings.leastPoints)
    if (near) seats.push(seatOf(part))
    else others.push(part)
  }
  const broad = ({ box }: Seat) => Math.max(box.width, box.depth)
  const one = (a: Seat, b: Seat) => {
    if (!a.said || (!a.plan && b.plan)) return false
    const [m, n] = [spans(a, a.box.yawDegrees), spans(b, a.box.yawDegrees)]
    const touch = () => touching(cloud, a.part.points, b.part.points)
    const within = m.every(([low, high], k) => n[k][0] > low - 0.03 && n[k][1] < high + 0.03)
    if (!b.plan && within && broad(b) < 0.2 && n[1][1] < (m[1][0] + m[1][1]) / 2) return touch()
    const alike = chromaGap(a.colour, b.colour) < 0.08 && lightRatio(a.colour, b.colour) < 1.8
    if (!b.said && !alike) return false
    if (broad(b) > broad(a) + settings.seatSpare) return false
    const gap = Math.max(m[1][0] - n[1][1], n[1][0] - m[1][1])
    if (gap > (b.said ? settings.seatDrop : settings.touches)) return false
    const most = Math.max(settings.seatWide, broad(a) + (b.plan ? 0.1 : settings.seatSpare))
    if ([0, 2].some((k) => Math.max(m[k][1], n[k][1]) - Math.min(m[k][0], n[k][0]) > most)) return false
    const over = [0, 2].reduce((share, k) => {
      const shared = Math.min(m[k][1], n[k][1]) - Math.max(m[k][0], n[k][0]) + 0.04
      return (share * Math.max(0, shared)) / (Math.min(m[k][1] - m[k][0], n[k][1] - n[k][0]) + 0.04)
    }, 1)
    if (over >= (b.plan ? 0.6 : settings.seatOver) && (b.said || touch())) return true
    return !b.plan && b.said && broad(b) < 0.8 * broad(a) + 0.1 && touch()
  }
  seats.sort((a, b) => Number(b.plan) - Number(a.plan) || b.part.points.length - a.part.points.length)
  const kept: Seat[] = []
  let left = seats
  for (let again = true; again; ) {
    again = false
    kept.length = 0
    for (const seat of left) {
      const at = kept.findIndex((k) => one(k, seat))
      if (at < 0) {
        kept.push(seat)
        continue
      }
      const into = kept[at].part
      kept[at] = { ...seatOf({ ...into, points: [...into.points, ...seat.part.points] }), said: true }
      again = true
    }
    left = [...kept]
  }
  return [...left.map(({ part, said }) => ({ ...part, seat: said })), ...others]
}

function touching(cloud: Cloud, a: number[], b: number[]) {
  const p = cloud.positions
  const grid = new Near(settings.touches)
  for (const i of a) grid.add(p.subarray(3 * i, 3 * i + 3), i)
  return (
    evenly(b, 3000).filter((i) => grid.closest(p.subarray(3 * i, 3 * i + 3), p, settings.touches) >= 0)
      .length >= 5
  )
}

type Sheet = {
  part: Part
  colour: Colour
  low: number[]
  high: number[]
  tall: number
  thick: number
  way: Flat
}

function isSheet(cloud: Cloud, { points }: Part) {
  const few = evenly(points, 300)
  if (few.filter((i) => Math.abs(cloud.normals[3 * i + 1]) < 60).length < 0.75 * few.length) return false
  const { width, depth, height } = placedBox(cloud, points, yawOf(cloud, points, 0), true)
  return height > 1 && Math.min(width, depth) < settings.sheetThick && Math.max(width, depth) > 0.4
}

function joinSheets(cloud: Cloud, parts: Part[]) {
  const { positions: p, normals: n } = cloud
  const sheets: Sheet[] = []
  const others: Part[] = []
  for (const part of parts) {
    const { points } = part
    const few = evenly(points, 300)
    const upright = few.filter((i) => Math.abs(n[3 * i + 1]) < 60).length / few.length
    const box = placedBox(cloud, points, yawOf(cloud, points, 0), true)
    const thick = Math.min(box.width, box.depth)
    if (part.from === 'furniture' || upright < 0.75 || thick > settings.sheetThick || points.length < 40) {
      others.push(part)
      continue
    }
    const low = [Infinity, Infinity, Infinity],
      high = [-Infinity, -Infinity, -Infinity]
    for (const i of points)
      for (let k = 0; k < 3; k++) {
        low[k] = Math.min(low[k], p[3 * i + k])
        high[k] = Math.max(high[k], p[3 * i + k])
      }
    const [u, v] = turnOf(box.yawDegrees)
    const way = box.width < box.depth ? u : v
    sheets.push({ part, colour: medianColour(cloud, points), low, high, tall: box.height, thick, way })
  }
  sheets.sort((a, b) => b.part.points.length - a.part.points.length)
  const kept: Sheet[] = []
  const reach = settings.sheetGap
  const near = (a: Sheet, b: Sheet) => {
    if (a.low.some((v, k) => v - b.high[k] > reach) || b.low.some((v, k) => v - a.high[k] > reach))
      return false
    const grid = new Near(reach)
    for (const i of evenly(a.part.points, 6000)) grid.add(p.subarray(3 * i, 3 * i + 3), i)
    return evenly(b.part.points, 2000).some((i) => grid.closest(p.subarray(3 * i, 3 * i + 3), p, reach) >= 0)
  }
  const across = (ids: number[], way: Flat) =>
    extentOf(
      evenly(ids, 3000).map((i) => p[3 * i] * way[0] + p[3 * i + 2] * way[1]),
      true,
    )
  let joinedAny = true
  let left = sheets
  while (joinedAny) {
    joinedAny = false
    kept.length = 0
    for (const sheet of left) {
      const into = kept.find((k) => {
        const hangs = k.tall > 1 || (k.tall > settings.sheetTall && sheet.tall > settings.sheetTall)
        if (!hangs || (k.part.from === 'wall' && sheet.part.from === 'wall' && k.tall < 1)) return false
        if (chromaGap(k.colour, sheet.colour) > 0.09 || lightRatio(k.colour, sheet.colour) > 2.6) return false
        const [a, b] = [across(k.part.points, k.way), across(sheet.part.points, k.way)]
        const thick = Math.max(a[1], b[1]) - Math.min(a[0], b[0])
        return thick < settings.sheetThick && near(k, sheet)
      })
      if (!into) {
        kept.push(sheet)
        continue
      }
      const points = [...into.part.points, ...sheet.part.points]
      into.part = { ...into.part, points, from: into.part.from === 'wall' ? sheet.part.from : into.part.from }
      if (into.part.from !== 'wall') into.part.wall = null
      into.low = into.low.map((v, k) => Math.min(v, sheet.low[k]))
      into.high = into.high.map((v, k) => Math.max(v, sheet.high[k]))
      into.tall = into.high[1] - into.low[1]
      joinedAny = true
    }
    left = [...kept]
  }
  return [...others, ...left.map(({ part }) => part)]
}

function colourRegions(cloud: Cloud, points: number[]) {
  const groups: { sum: number[]; n: number; own: number[] }[] = []
  const few = evenly(points, 6000)
  for (const i of few) {
    const c = cloud.colors.subarray(3 * i, 3 * i + 3)
    const at = groups.findIndex((g) => {
      const mean = g.sum.map((v) => v / g.n)
      return chromaGap(mean, c) < settings.apartChroma / 2 && lightRatio(mean, c) < 1.6
    })
    const into = groups[at] ?? { sum: [0, 0, 0], n: 0, own: [] }
    if (at < 0) groups.push(into)
    for (let k = 0; k < 3; k++) into.sum[k] += c[k]
    into.n++
    into.own.push(i)
  }
  groups.sort((a, b) => b.n - a.n)
  const regions: typeof groups = []
  for (const g of groups) {
    const near = regions.find((r) => {
      const [a, b] = [r, g].map(({ sum, n }) => sum.map((v) => v / n))
      return chromaGap(a, b) <= settings.apartChroma && lightRatio(a, b) <= settings.apartLight
    })
    if (!near) regions.push({ ...g, own: [...g.own] })
    else {
      append(near.own, g.own)
      near.n += g.n
    }
  }
  return regions.map(({ n, own }) => ({ own, share: n / few.length }))
}

function regionsOf(cloud: Cloud, points: number[], u: Flat) {
  const large = colourRegions(cloud, points)
    .filter(({ own, share }) => share >= settings.apartShare && own.length >= settings.apartPoints)
    .sort((a, b) => b.own.length - a.own.length)
    .slice(0, 2)
  if (large.length < 2) return null
  const p = cloud.positions
  const boxes = large.map(({ own }) => {
    const { low, high } = flatBox(cloud, own, u)
    const [bottom, top] = extentOf(
      own.map((i) => p[3 * i + 1]),
      true,
    )
    return { low: [low[0], bottom, low[1]], high: [high[0], top, high[1]] }
  })
  const [a, b] = boxes
  const room = ({ low, high }: (typeof boxes)[number]) =>
    high.reduce((all, v, k) => all * (v - low[k] + 0.01), 1)
  const shared = a.low.map((v, k) => Math.max(0, Math.min(a.high[k], b.high[k]) - Math.max(v, b.low[k])))
  if (shared.reduce((all, v) => all * v, 1) > settings.apartOver * Math.min(room(a), room(b))) return null
  const flat = (box: (typeof boxes)[number]) => [box.high[0] - box.low[0], box.high[2] - box.low[2]]
  const [above, below] = a.low[1] > b.low[1] ? [a, b] : [b, a]
  const upright = above.low[1] > below.high[1] - 0.03
  const area = (box: (typeof boxes)[number]) => flat(box)[0] * flat(box)[1]
  const stands = shared[0] * shared[2] > 0.7 * area(above) && area(above) < 1.05 * area(below)
  const whole = large.every(({ own }, k) => {
    const [wide, deep] = flat(boxes[k])
    const largest = joined(cloud, own, 3 * cloud.voxel).reduce((most, g) => Math.max(most, g.length), 0)
    return (
      Math.min(wide, deep) >= settings.apartWide &&
      largest > 0.7 * own.length &&
      own.length * Math.max(1, points.length / 6000) * cloud.voxel ** 2 > 0.3 * wide * deep
    )
  })
  return { split: whole && (!upright || stands), own: large.map((g) => g.own) }
}

function endToEnd(cloud: Cloud, points: number[], [ux, uz]: Flat) {
  const [a, b] = colourRegions(cloud, points)
    .filter(({ own, share }) => share >= settings.apartShare && own.length >= settings.apartPoints)
    .sort((x, y) => y.own.length - x.own.length)
  if (!a || !b) return false
  const p = cloud.positions
  return [
    [ux, uz],
    [-uz, ux],
  ].some(([x, z]) => {
    const [m, n] = [a, b].map(({ own }) => {
      const along = own.map((i) => p[3 * i] * x + p[3 * i + 2] * z).sort((s, t) => s - t)
      return [along[Math.floor(0.05 * along.length)], along[Math.floor(0.95 * along.length)]]
    })
    return Math.min(m[1], n[1]) - Math.max(m[0], n[0]) < 0.2 * Math.min(m[1] - m[0], n[1] - n[0])
  })
}

function carried(cloud: Cloud, points: number[], u: Flat) {
  const regions = colourRegions(cloud, points).filter(({ own }) => own.length >= settings.leastPoints)
  const wide = (ids: number[]) => {
    const { low, high } = flatBox(cloud, ids, u)
    return high.map((v, k) => v - low[k])
  }
  const all = wide(regions.flatMap(({ own }) => own))
  return regions.some(({ share }, n) => {
    if (share < 0.03 || share > 0.4) return false
    const rest = wide(regions.flatMap(({ own }, k) => (k === n ? [] : own)))
    return all.some((v, k) => v > 1.3 * rest[k] + 0.03)
  })
}

function byColour(cloud: Cloud, points: number[], u: Flat, most = 4): number[][] {
  const found = most > 1 ? regionsOf(cloud, points, u) : null
  if (!found?.split) return [points]
  const p = cloud.positions
  const grids = found.own.map((own) => {
    const grid = new Near(0.03)
    for (const i of own) grid.add(p.subarray(3 * i, 3 * i + 3), i)
    return grid
  })
  const to = (i: number, k: number) => {
    const at = p.subarray(3 * i, 3 * i + 3)
    const near = grids[k].closest(at, p, 0.03)
    return near < 0 ? 1 : Math.hypot(at[0] - p[3 * near], at[1] - p[3 * near + 1], at[2] - p[3 * near + 2])
  }
  const parts: number[][] = [[], []]
  for (const i of points) parts[Number(to(i, 1) < to(i, 0))].push(i)
  return parts.flatMap((ids) => byColour(cloud, ids, u, most - 1))
}

function stepped(cloud: Cloud, points: number[], { base, width, height, depth, yawDegrees }: Placed) {
  if (Math.min(width, depth) < settings.apartWide) return false
  const { positions: p, normals: n } = cloud
  const [u, v] = turnOf(yawDegrees)
  const cell = Math.max(0.02, 2 * cloud.voxel)
  const tops = new Map<number, number>()
  const facing = new Set<number>()
  for (const i of points) {
    const [dx, dz] = [p[3 * i] - base[0], p[3 * i + 2] - base[2]]
    const at = flatCell(dx * u[0] + dz * u[1], dx * v[0] + dz * v[1], cell)
    tops.set(at, Math.max(tops.get(at) ?? -Infinity, p[3 * i + 1]))
    if (n[3 * i + 1] > 90) facing.add(at)
  }
  const low = [...tops.values()].filter((y) => y < base[1] + 0.6 * height).length
  if (height >= 0.12 && low * cell * cell > settings.stepShare * width * depth) return true
  return facing.size > 0.5 * tops.size && tops.size * cell * cell < settings.filled * width * depth
}

function stacked(cloud: Cloud, points: number[], along: Flat): number[][] {
  const { positions: p } = cloud
  const [low, high] = spanOf(points.map((i) => p[3 * i + 1]))
  if (high - low < 0.16) return [points]
  let best: { cut: number; score: number } | null = null
  const rows: number[][] = []
  for (const i of evenly(points, 4000)) {
    const row = Math.floor((p[3 * i + 1] - low) / 0.005)
    rows[row] = rows[row] ?? []
    rows[row].push(i)
  }
  for (let row = 6; low + 0.005 * row <= high - 0.08; row++) {
    const cut = low + 0.005 * row
    const [under, over] = [rows.slice(Math.max(0, row - 16), row).flat(), rows.slice(row, row + 16).flat()]
    if (under.length < settings.leastPoints || over.length < settings.leastPoints) continue
    const a = medianColour(cloud, under),
      b = medianColour(cloud, over)
    const agree = (ids: number[], own: Colour, other: Colour) =>
      ids.filter((i) => {
        const c = cloud.colors.subarray(3 * i, 3 * i + 3)
        const to = (q: Colour) => chromaGap(c, q) + 0.3 * Math.log(lightRatio(c, q))
        return to(own) < to(other)
      }).length / ids.length
    if (chromaGap(a, b) < 0.1 && lightRatio(a, b) < 1.6) continue
    const score = Math.min(agree(under, a, b), agree(over, b, a))
    if (score > 0.85 && score > (best?.score ?? 0)) best = { cut, score }
  }
  if (!best) return [points]
  const { cut } = best
  const parts = [points.filter((i) => p[3 * i + 1] < cut), points.filter((i) => p[3 * i + 1] >= cut)]
  const [below, above] = parts.map((ids) => flatBox(cloud, ids, along))
  const shared = [0, 1].map((k) =>
    Math.max(0, Math.min(above.high[k], below.high[k]) - Math.max(above.low[k], below.low[k])),
  )
  const broad = (above.high[0] - above.low[0]) * (above.high[1] - above.low[1])
  const under = (below.high[0] - below.low[0]) * (below.high[1] - below.low[1])
  const thin = Math.min(above.high[0] - above.low[0], above.high[1] - above.low[1])
  return shared[0] * shared[1] > 0.7 * broad && thin > 0.1 && broad > 0.3 * under ? parts : [points]
}

function flatBox(cloud: Cloud, ids: number[], u: Flat) {
  const low = [Infinity, Infinity],
    high = [-Infinity, -Infinity]
  for (const i of ids) {
    const x = cloud.positions[3 * i],
      z = cloud.positions[3 * i + 2]
    for (const [k, v] of [x * u[0] + z * u[1], z * u[0] - x * u[1]].entries()) {
      low[k] = Math.min(low[k], v)
      high[k] = Math.max(high[k], v)
    }
  }
  return { low, high }
}

function hull(points: Flat[]) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const half = (all: Flat[]) => {
    const out: Flat[] = []
    for (const q of all) {
      while (out.length > 1) {
        const [a, b] = out.slice(-2)
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 0) break
        out.pop()
      }
      out.push(q)
    }
    return out.slice(0, -1)
  }
  return [...half(sorted), ...half(sorted.reverse())]
}

export function yawOf(cloud: Cloud, ids: number[], preferred: number) {
  const outline = hull(ids.map((i): Flat => [cloud.positions[3 * i], cloud.positions[3 * i + 2]]))
  const areaAt = (degrees: number) => {
    const c = Math.cos((degrees * Math.PI) / 180),
      s = Math.sin((degrees * Math.PI) / 180)
    const a = outline.map(([x, z]) => x * c - z * s),
      b = outline.map(([x, z]) => x * s + z * c)
    const [across, along] = [spanOf(a), spanOf(b)]
    return (across[1] - across[0] + 0.01) * (along[1] - along[0] + 0.01)
  }
  let best = preferred
  let least = areaAt(preferred) * 0.88
  for (let degrees = -45; degrees < 45; degrees++) {
    const area = areaAt(degrees)
    if (area < least) {
      least = area
      best = degrees
    }
  }
  return best
}

function sortBeads(all: Bead[]) {
  const cables = strandsIn(all, settings.strandLong, (strand, some, members) =>
    isCord(some, members, strand, settings.strandThick),
  ).flatMap(({ ids }) => ids)
  const taken = new Set(cables)
  const others = strung(all).groups.filter((members) => members.length >= settings.leastPoints)
  return { cables, others: others.flat().filter((i) => all[i].frames > 1 && !taken.has(i)) }
}

function withThin(room: RoomCloud, all: Bead[], others: number[]): Cloud {
  const voxel = room.stats.voxel
  const grid = new Near(voxel)
  for (let i = 0; i < room.positions.length / 3; i++) grid.add(room.positions.subarray(3 * i, 3 * i + 3), i)
  const extra = others.filter((i) => {
    return grid.closest(all[i].at, room.positions, voxel) < 0
  })
  const positions = new Float32Array(room.positions.length + 3 * extra.length),
    colors = new Uint8Array(positions.length),
    normals = new Int8Array(positions.length)
  positions.set(room.positions)
  colors.set(room.colors)
  normals.set(room.normals)
  for (const [k, i] of extra.entries()) {
    positions.set(all[i].at, room.positions.length + 3 * k)
    colors.set(all[i].colour, room.positions.length + 3 * k)
  }
  return { positions, colors, normals, voxel, noise: 0 }
}

function cutStrands(cloud: Cloud, all: Bead[], cables: number[], owner: Int32Array) {
  const grid = new Near(0.02)
  for (const i of cables) grid.add(all[i].at, i)
  const cable = new Uint8Array(owner.length)
  const cloudGrid = new Near(0.03)
  for (let i = 0; i < owner.length; i++)
    if (owner[i] === none) cloudGrid.add(cloud.positions.subarray(3 * i, 3 * i + 3), i)
  const thin = (i: number) => {
    const at = cloud.positions.subarray(3 * i, 3 * i + 3)
    const c = cloud.colors.subarray(3 * i, 3 * i + 3)
    for (const j of grid.around(at)) {
      const b = all[j]
      if (Math.hypot(b.at[0] - at[0], b.at[1] - at[1], b.at[2] - at[2]) > 0.018) continue
      if (chromaGap(b.colour, c) < 0.13 && lightRatio(b.colour, c) < 2.4) return true
    }
    return false
  }
  for (let i = 0; i < owner.length; i++)
    if (owner[i] === structure && thin(i)) {
      owner[i] = none
      cable[i] = 1
    }
  const isThin = new Uint8Array(owner.length)
  for (let i = 0; i < owner.length; i++) if (owner[i] === none && !cable[i] && thin(i)) isThin[i] = 1
  for (let i = 0; i < owner.length; i++) {
    if (!isThin[i]) continue
    const at = cloud.positions.subarray(3 * i, 3 * i + 3)
    const c = cloud.colors.subarray(3 * i, 3 * i + 3)
    let alike = 0,
      thinToo = 0
    for (const j of cloudGrid.around(at)) {
      const o = cloud.colors.subarray(3 * j, 3 * j + 3)
      if (chromaGap(o, c) > 0.13 || lightRatio(o, c) > 2.4) continue
      alike++
      thinToo += isThin[j]
    }
    if (thinToo > 0.8 * alike) cable[i] = 1
  }
  return cable
}

export async function segment(opened: OpenedScan, scan: Scan) {
  if (!scan.frames.length)
    throw new Refusal(
      'missing_frames',
      'This scan kept no photographs or depth, so there is nothing to list things from. Scan the room again with Kumo.',
      'unavailable',
      { recordingId: opened.recordingId },
    )
  const plan = await observePlan(opened, scan)
  const planned = await roomThings(scan)
  const room = await roomCloud(
    scan.frames.length > settings.cloudFrames
      ? { ...scan, frames: evenly(scan.frames, settings.cloudFrames) }
      : scan,
  )
  const strands = await beads(scan)
  const { cables, others } = sortBeads(strands)
  const cloud = withThin(room, strands, others)
  const { positions: p, voxel } = cloud
  const count = p.length / 3
  const owner = new Int32Array(count).fill(none)
  cloud.noise = noiseOf(cloud, plan)
  const slab = settings.supportSlab + 2 * cloud.noise
  const flat = settings.flatAbove + 2 * cloud.noise
  const mounted = markStructure(cloud, plan, owner)
  const cable = cutStrands(cloud, strands, cables, owner)
  const supports = findSupports(cloud, plan, owner)
  const size = 2 * voxel
  const at = (i: number): [number, number, number] => [p[3 * i], p[3 * i + 1], p[3 * i + 2]]

  const furniture = planned.filter((t) => t.standing && (t.kind === 'table' || t.kind === 'seat'))
  const parts: Part[] = furniture.map((t) => ({ points: [], from: 'furniture', planned: t, wall: null }))
  const insides = furniture.map((t) => inBox(t.corners, settings.beside))
  const furnitureAt = (x: number, y: number, z: number) =>
    furniture.findIndex((t, k) => y <= t.top + (t.kind === 'table' ? flat : 0.03) && insides[k](x, z))
  for (const support of supports) {
    const votes = support.points.map((i) => furnitureAt(...at(i))).filter((k) => k >= 0)
    if (votes.length > 0.6 * support.points.length) support.owner = middle(votes)
    else
      support.owner = furniture.findIndex((t, k) => {
        const [a, b, , d] = t.corners
        const area = Math.hypot(b[0] - a[0], b[1] - a[1]) * Math.hypot(d[0] - a[0], d[1] - a[1])
        const over = support.points.filter((i) => insides[k](p[3 * i], p[3 * i + 2])).length
        return (
          t.kind === 'table' &&
          Math.abs(support.height - t.top) < settings.topOff &&
          support.cells.size * size * size > 0.5 * area &&
          over > 0.7 * support.points.length
        )
      })
  }
  const free: number[] = []
  const surfaces = supports.map((): number[] => [])
  for (let i = 0; i < count; i++) {
    if (owner[i] !== none) continue
    const [x, y, z] = at(i)
    const c = cloud.colors.subarray(3 * i, 3 * i + 3)
    const on = supports.findIndex((s) => {
      const above = y - s.height
      if (Math.abs(above) > slab || !cellsNear(s.cells, x, z, size, 1)) return false
      const alike = chromaGap(c, s.colour) < 0.1 && lightRatio(c, s.colour) < 1.7
      return alike || above < flat
    })
    if (on >= 0) {
      surfaces[on].push(i)
      owner[i] = structure
      continue
    }
    if (cable[i]) continue
    const inside = furnitureAt(x, y, z)
    if (inside >= 0) {
      parts[inside].points.push(i)
      owner[i] = structure
      continue
    }
    free.push(i)
  }
  const bodies = supports.map((s, k) => {
    if (s.owner >= 0) {
      append(parts[s.owner].points, surfaces[k])
      return parts[s.owner]
    }
    const part: Part = { points: [...surfaces[k]], from: 'cluster', planned: null, wall: null }
    parts.push(part)
    return part
  })
  for (const group of joined(cloud, free, 1.5 * voxel)) {
    const under = supports.findIndex((s) => {
      const inside = group.filter((i) => {
        const [x, y, z] = at(i)
        return y < s.height && cellsNear(s.cells, x, z, size, 2)
      })
      return inside.length > 0.6 * group.length && inside.some((i) => s.height - p[3 * i + 1] < slab * 2.5)
    })
    if (under >= 0) {
      append(bodies[under].points, group)
      continue
    }
    const back = supports.findIndex((s) => {
      const [low] = spanOf(group.map((i) => p[3 * i + 1]))
      if (Math.abs(low - s.height) > 0.06) return false
      const c = medianColour(cloud, group)
      if (!coloured(c) || chromaGap(c, s.colour) > 0.08) return false
      const foot = group.filter((i) => p[3 * i + 1] < low + 0.04)
      return (
        foot.filter((i) => {
          const [x, , z] = at(i)
          if (!cellsNear(s.cells, x, z, size, 1)) return false
          return [1, -1].some(
            (d) =>
              !cellsNear(s.cells, x + 3 * d * size, z, size, 0) ||
              !cellsNear(s.cells, x, z + 3 * d * size, size, 0),
          )
        }).length >
        0.8 * foot.length
      )
    })
    if (back >= 0) append(bodies[back].points, group)
    else parts.push({ points: group, from: 'cluster', planned: null, wall: null })
  }
  return { plan, planned, cloud, parts, mounted, owner, cable, supports }
}

export type Instance = { id: string; part: Part; from: string[] }

function ontoWall(cloud: Cloud, plan: Plan, part: Part, mounted: Part[]) {
  const p = cloud.positions
  const [x, y, z] = [0, 1, 2].map((k) => middle(part.points.map((i) => p[3 * i + k])))
  return mounted.find((other) => {
    const wall = plan.walls.find((w) => w.id === other.wall) as Plan['walls'][number]
    const [at, facing] = [wall.from.at, wall.facing]
    const off = (a: number, b: number) => (a - at[0]) * facing[0] + (b - at[1]) * facing[1]
    const along = (a: number, b: number) => (b - at[1]) * facing[0] - (a - at[0]) * facing[1]
    if (off(x, z) > 0.08) return false
    const wide = spanOf(other.points.map((i) => along(p[3 * i], p[3 * i + 2]))),
      tall = spanOf(other.points.map((i) => p[3 * i + 1]))
    const s = along(x, z)
    return s > wide[0] && s < wide[1] && y > tall[0] && y < tall[1]
  })
}

function assembled(cloud: Cloud, plan: Plan, planned: RoomThing[], parts: Part[], mounted: Part[]) {
  const { positions: p } = cloud
  const wide = ({ corners: [a, b, , d] }: RoomThing) =>
    Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(d[0] - a[0], d[1] - a[1]))
  const objects = planned.filter((t) => t.kind === 'object' && wide(t) < settings.planObject)
  const insides = objects.map((t) => inBox(t.corners, 0.04))
  const loose = parts
    .filter((part) => part.from === 'cluster')
    .flatMap((part) => {
      if (part.points.length < 2 * settings.leastPoints || isSheet(cloud, part)) return [part]
      const [u] = turnOf(yawOf(cloud, part.points, 0))
      return (part.seat ? [part.points] : byColour(cloud, part.points, u))
        .flatMap((points) => stacked(cloud, points, u))
        .map((points): Part => ({ ...part, points }))
    })
  const held = new Map<number, Part[]>()
  const alone: Part[] = []
  for (const part of loose) {
    const votes = objects.map(
      (t, k) =>
        part.points.filter((i) => {
          const y = p[3 * i + 1]
          return y >= t.bottom - 0.12 && y <= t.top + 0.04 && insides[k](p[3 * i], p[3 * i + 2])
        }).length / part.points.length,
    )
    const most = Math.max(0, ...votes)
    const best = votes.indexOf(most)
    if (most > 0.7) held.set(best, [...(held.get(best) ?? []), { ...part, planned: objects[best] }])
    else if (part.points.length >= settings.leastPoints) alone.push(part)
  }
  for (const group of held.values()) {
    group.sort((a, b) => b.points.length - a.points.length)
    const kept: Part[] = []
    for (const part of group) {
      const into = kept.find((k) => {
        const [a, b] = [medianColour(cloud, k.points), medianColour(cloud, part.points)]
        return chromaGap(a, b) < 0.12 && lightRatio(a, b) < 3.2
      })
      if (into) into.points = [...into.points, ...part.points]
      else kept.push(part)
    }
    for (const part of kept) alone.push(part)
  }
  const found: Part[] = parts.filter((part) => part.from === 'furniture' && part.points.length)
  const whole = joinSheets(cloud, [...alone, ...mounted])
  const pictures = whole.filter((part) => part.from === 'wall')
  for (const part of whole) {
    if (part.from === 'wall') continue
    const picture = ontoWall(cloud, plan, part, pictures)
    if (picture) {
      picture.points = [...picture.points, ...part.points]
      continue
    }
    found.push(part)
  }
  return [...found, ...pictures]
}

const turnOf = (yaw: number): [Flat, Flat] => {
  const a = (yaw * Math.PI) / 180
  return [
    [Math.cos(a), -Math.sin(a)],
    [Math.sin(a), Math.cos(a)],
  ]
}

const spanOf = (values: number[]) => {
  let low = Infinity,
    high = -Infinity
  for (const v of values) {
    low = Math.min(low, v)
    high = Math.max(high, v)
  }
  return [low, high]
}

function edgeOf(sorted: number[], sign: 1 | -1) {
  const at = (n: number) => sorted[sign > 0 ? n : sorted.length - 1 - n]
  const outer = at(Math.min(2, sorted.length - 1))
  const bins = new Array(8).fill(0)
  const sums = new Array(8).fill(0)
  for (let n = 0; n < sorted.length; n++) {
    const bin = Math.floor((sign * (at(n) - outer)) / 0.005)
    if (bin > 7) break
    bins[Math.max(0, bin)]++
    sums[Math.max(0, bin)] += at(n)
  }
  const peak = Math.max(...bins)
  const top = bins.indexOf(peak)
  const inner = bins.slice(top + 3)
  const usual = inner.length ? inner.reduce((sum, n) => sum + n, 0) / inner.length : peak
  if (top && peak > 3 * usual && peak > 8) {
    const near = [top - 1, top, top + 1].filter((k) => k < 8)
    return near.reduce((sum, k) => sum + sums[k], 0) / near.reduce((sum, k) => sum + bins[k], 0)
  }
  if (peak <= 8) return outer
  const first = bins.findIndex((n) => n >= 0.3 * peak)
  return first <= 0 ? at(0) : sums[first] / bins[first]
}

const extentOf = (values: number[], noisy: boolean) => {
  if (!noisy) return spanOf(values)
  const sorted = values.sort((a, b) => a - b)
  const trim = Math.floor(sorted.length / 200)
  const [low, high] = [sorted[trim], sorted[sorted.length - 1 - trim]]
  return high - low < 0.1 ? [low, high] : [edgeOf(sorted, 1), edgeOf(sorted, -1)]
}

function placedBox(cloud: Cloud, ids: number[], yaw: number, noisy = false): Placed {
  const [u, v] = turnOf(yaw)
  const p = cloud.positions
  const along = (axis: Flat) =>
    extentOf(
      ids.map((i) => p[3 * i] * axis[0] + p[3 * i + 2] * axis[1]),
      noisy,
    )
  const [a, b] = [along(u), along(v)]
  const [low, high] = extentOf(
    ids.map((i) => p[3 * i + 1]),
    noisy,
  )
  const mid = [(a[0] + a[1]) / 2, (b[0] + b[1]) / 2]
  return {
    base: [u[0] * mid[0] + v[0] * mid[1], low, u[1] * mid[0] + v[1] * mid[1]],
    width: a[1] - a[0],
    height: high - low,
    depth: b[1] - b[0],
    yawDegrees: yaw,
  }
}

function toWalls(plan: Plan, { base, width, depth, yawDegrees }: Placed) {
  const [u, v] = turnOf(yawDegrees)
  const slack: Partial<Record<Side, number>> = {}
  for (const [side, axis, sign] of faces.slice(0, 4))
    for (const { from, to, facing } of plan.walls) {
      const way = axis ? v : u
      if (sign * (way[0] * facing[0] + way[1] * facing[1]) > -0.95) continue
      const half = (sign * (axis ? depth : width)) / 2
      const at = [base[0] + way[0] * half, base[2] + way[1] * half]
      const off = (at[0] - from.at[0]) * facing[0] + (at[1] - from.at[1]) * facing[1]
      const long = Math.hypot(to.at[0] - from.at[0], to.at[1] - from.at[1])
      const along = Math.abs((at[1] - from.at[1]) * facing[0] - (at[0] - from.at[0]) * facing[1])
      if (off > -0.02 && off < 0.08 && along < long + 0.1) slack[side] = Math.max(0, off)
    }
  return slack
}

export type Look = { clear: number; hidden: number; surface: number; frames: number }

export async function look(
  scan: Scan,
  points: ArrayLike<number>[],
  own: (k: number, q: XYZ) => boolean = () => false,
  most = 200,
): Promise<Look[]> {
  const found = points.map((): Look => ({ clear: 0, hidden: 0, surface: 0, frames: 0 }))
  const every = Math.max(1, Math.ceil(scan.frames.length / most))
  for (let n = 0; n < scan.frames.length; n += every) {
    const f = scan.frames[n]
    let seen: Awaited<ReturnType<typeof seenIn>> | null = null
    const m = f.pose
    const [fx, fy, cx, cy] = f.intrinsics
    for (const [k, q] of points.entries()) {
      const d = [q[0] - m[12], q[1] - m[13], q[2] - m[14]]
      const z = -(m[8] * d[0] + m[9] * d[1] + m[10] * d[2])
      if (!(z > 0.12)) continue
      const x = Math.round(
          ((cx + (fx * (m[0] * d[0] + m[1] * d[1] + m[2] * d[2])) / z) * f.width) / f.imageWidth,
        ),
        y = Math.round(
          ((cy - (fy * (m[4] * d[0] + m[5] * d[1] + m[6] * d[2])) / z) * f.height) / f.imageHeight,
        )
      if (x < 0 || y < 0 || x >= f.width || y >= f.height) continue
      seen ??= await seenIn(scan, f)
      const at = seen.z[y * f.width + x]
      if (!at || !seen.level[y * f.width + x]) continue
      const margin = 0.015 + 0.01 * z
      found[k].frames++
      if (at > z + margin) found[k].clear++
      else if (at < z - margin) found[k].hidden++
      else if (!own(k, unproject(f, x, y, at))) found[k].surface++
    }
  }
  return found
}

export type Side = 'left' | 'right' | 'back' | 'front' | 'bottom' | 'top'
export type Region = { frame: number; time: number; box: [number, number, number, number]; share: number }
export type Thing = {
  id: string
  from: string[]
  kind: string
  plan: string | null
  wall: string | null
  points: number[]
  box: Placed
  open: Side[]
  slack: Partial<Record<Side, number>>
  error: number
  colours: { name: string; hex: string; share: number }[]
  colour: Colour
  frames: number[]
  spread: number
  views: Region[]
  confidence: 'high' | 'medium' | 'low'
  why: string[]
  faint: boolean
  standing: boolean
  under: { gap: number; filled: boolean }
  overlaps: string[]
}

export function colourName(c: ArrayLike<number>) {
  const l = light(c)
  if (chromaGap(c, [128, 128, 128]) < 0.1 || Math.max(c[0], c[1], c[2]) < 55)
    return l < 35 ? 'black' : l < 85 ? 'dark grey' : l < 165 ? 'grey' : l < 225 ? 'light grey' : 'white'
  const [r, g, b] = [c[0], c[1], c[2]]
  const most = Math.max(r, g, b),
    range = most - Math.min(r, g, b)
  const hue =
    most === r
      ? (60 * ((g - b) / range) + 360) % 360
      : most === g
        ? 60 * ((b - r) / range + 2)
        : 60 * ((r - g) / range + 4)
  const names: [number, string][] = [
    [14, 'red'],
    [42, 'orange'],
    [68, 'yellow'],
    [165, 'green'],
    [195, 'teal'],
    [255, 'blue'],
    [310, 'purple'],
    [345, 'pink'],
    [361, 'red'],
  ]
  const name = names.find(([most]) => hue < most)?.[1] as string
  const pale = range / most < 0.35
  if (hue < 25 && most < 140 && range / most < 0.6) return 'brown'
  if (name === 'orange' && (pale || most < 150)) return pale && most > 150 ? 'beige' : 'brown'
  return most < 95 ? `dark ${name}` : pale && most > 170 ? `pale ${name}` : name
}

function coloursOf(cloud: Cloud, ids: number[]) {
  const groups: { sum: number[]; n: number }[] = []
  const every = Math.max(1, Math.floor(ids.length / 1500))
  for (let k = 0; k < ids.length; k += every) {
    const c = cloud.colors.subarray(3 * ids[k], 3 * ids[k] + 3)
    const near = groups.find(({ sum, n }) => {
      const own = sum.map((v) => v / n)
      return chromaGap(own, c) < 0.1 && lightRatio(own, c) < (coloured(c) ? 2.2 : 1.7)
    })
    if (near) {
      for (let j = 0; j < 3; j++) near.sum[j] += c[j]
      near.n++
    } else groups.push({ sum: [...c], n: 1 })
  }
  const total = groups.reduce((sum, g) => sum + g.n, 0)
  return groups
    .sort((a, b) => b.n - a.n)
    .slice(0, 4)
    .map(({ sum, n }) => {
      const c = sum.map((v) => Math.round(v / n))
      return {
        name: colourName(c),
        hex: `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`,
        share: Number((n / total).toFixed(2)),
      }
    })
    .filter(({ share }, k) => !k || share >= 0.04)
}

export type Whose = (p: ArrayLike<number>) => number

export function labels({ positions, voxel }: Cloud, owned: Int32Array): Whose {
  const grid = new Near(1.5 * voxel)
  for (let i = 0; i < owned.length; i++) grid.add(positions.subarray(3 * i, 3 * i + 3), i)
  return (q) => {
    const i = grid.closest(q, positions, 1.5 * voxel)
    return i < 0 ? none : owned[i]
  }
}

type Sight = { frame: number; count: number; box: number[]; cut: boolean; way: XYZ; level: number }

async function sights(scan: Scan, whose: Whose, things: number) {
  const seenBy = Array.from({ length: things }, (): Sight[] => [])
  const samples = scan.frames.reduce((n, f) => n + f.width * f.height, 0)
  const step = Math.max(1, Math.ceil(Math.sqrt(samples / settings.samples)))
  for (const [n, f] of scan.frames.entries()) {
    const seen = await seenIn(scan, f)
    const found = new Map<number, Sight & { sum: number[] }>()
    for (let y = 0; y < f.height; y += step)
      for (let x = 0; x < f.width; x += step) {
        const i = y * f.width + x
        if (!seen.z[i] || !seen.level[i]) continue
        const q = unproject(f, x, y, seen.z[i])
        const k = whose(q)
        if (k < 0) continue
        let s = found.get(k)
        if (!s) {
          s = { frame: n, count: 0, box: [x, y, x, y], cut: false, way: [0, 0, 0], level: 0, sum: [0, 0, 0] }
          found.set(k, s)
        }
        s.count += step * step
        s.level += seen.level[i]
        for (let j = 0; j < 3; j++) s.sum[j] += q[j]
        s.box = [Math.min(s.box[0], x), Math.min(s.box[1], y), Math.max(s.box[2], x), Math.max(s.box[3], y)]
      }
    for (const [k, { sum, ...s }] of found) {
      const samples = s.count / (step * step)
      if (samples < 6) continue
      const way = sum.map((v, j) => f.pose[12 + j] - v / samples)
      const long = Math.hypot(...way) || 1
      s.cut = s.box[0] < step || s.box[1] < step || s.box[2] >= f.width - step || s.box[3] >= f.height - step
      seenBy[k].push({ ...s, way: way.map((v) => v / long) as XYZ })
    }
  }
  return seenBy
}

const angle = (a: XYZ, b: XYZ) =>
  (Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180) / Math.PI

export function regionOf(scan: Scan, frame: number, [x0, y0, x1, y1]: number[]): Region['box'] {
  const f = scan.frames[frame]
  const turn = uprightTurn(scan, frame)
  const [width, height] = uprightSize(f, turn)
  const a = toUpright(f, turn, depthToStored(f, [x0 - 0.5, y0 - 0.5])),
    b = toUpright(f, turn, depthToStored(f, [x1 + 0.5, y1 + 0.5]))
  const clamp = (v: number, most: number) => Math.min(most - 1, Math.max(0, Math.round(v)))
  const [u, v] = [[a[0], b[0]].map((q) => clamp(q, width)), [a[1], b[1]].map((q) => clamp(q, height))]
  return [Math.min(...u), Math.min(...v), Math.max(...u), Math.max(...v)]
}

function bestViews(scan: Scan, seen: Sight[]) {
  const ranked = [...seen].sort((a, b) => b.count * (b.cut ? 0.35 : 1) - a.count * (a.cut ? 0.35 : 1))
  const chosen: Sight[] = []
  for (const apart of [35, 20, 10])
    for (const s of ranked) {
      if (chosen.length >= 3 || s.count < 0.12 * ranked[0].count) break
      if (chosen.every((c) => angle(c.way, s.way) >= apart)) chosen.push(s)
    }
  return chosen.map(
    (s): Region => ({
      frame: s.frame,
      time: Number(scan.frames[s.frame].time.toFixed(3)),
      box: regionOf(scan, s.frame, s.box),
      share: Number((s.count / (scan.frames[s.frame].width * scan.frames[s.frame].height)).toFixed(4)),
    }),
  )
}

const faces: [Side, number, number][] = [
  ['left', 0, -1],
  ['right', 0, 1],
  ['back', 1, -1],
  ['front', 1, 1],
  ['top', 2, 1],
]

async function openSides(scan: Scan, boxes: Placed[], error: number[], own: (n: number, q: XYZ) => boolean) {
  const probes: XYZ[] = []
  for (const [n, { base, width, height, depth, yawDegrees }] of boxes.entries()) {
    const [u, v] = turnOf(yawDegrees)
    const beyond = 0.02 + error[n]
    for (const [, axis, sign] of faces)
      for (const across of [-0.4, -0.2, 0, 0.2, 0.4])
        for (const up of [0.3, 0.6, 0.95]) {
          const a = axis === 0 ? sign * (width / 2 + beyond) : across * width,
            b = axis === 1 ? sign * (depth / 2 + beyond) : (axis === 2 ? 1.2 * up - 0.72 : across) * depth
          const y = base[1] + (axis === 2 ? height + beyond : up * height)
          probes.push([base[0] + u[0] * a + v[0] * b, y, base[2] + u[1] * a + v[1] * b])
        }
  }
  const seen = await look(scan, probes, (k, q) => own(Math.floor(k / (15 * faces.length)), q))
  return boxes.map((_, n) =>
    faces.flatMap(([side], k) => {
      const at = 15 * (faces.length * n + k)
      const known = seen.slice(at, at + 15).filter((s) => s.clear || s.surface).length
      return known >= 3 ? [] : [side]
    }),
  )
}

export type Inventory = {
  recordingId: string
  plan: Plan
  cloud: Cloud
  things: Thing[]
  whose: Whose
  levels: { thing: number; height: number }[]
  owned: Int32Array
  spare: number
  building: number
}

const kept = new WeakMap<Scan, ReturnType<typeof findInstances>>()

export function instances(opened: OpenedScan, scan: Scan) {
  let found = kept.get(scan)
  if (!found) {
    found = findInstances(opened, scan)
    kept.set(scan, found)
    found.catch(() => kept.delete(scan))
  }
  return found
}

async function findInstances(opened: OpenedScan, scan: Scan) {
  const { plan, planned, cloud, parts, mounted, owner, cable, supports } = await segment(opened, scan)
  const { positions: p, voxel } = cloud
  const claimed = new Uint8Array(owner.length)
  for (const part of parts) if (part.points.length > 40) for (const i of part.points) claimed[i] = 1
  const building = await buildingOf(scan, cloud, plan, owner)
  const onWall = mountedParts(cloud, plan, mounted, (i) => claimed[i] + cable[i] > 0, building)
  const loose = joinSeats(cloud, withoutBuilding(cloud, parts, building), building)
  const whole = sameSpace(cloud, assembled(cloud, plan, planned, loose, onWall)).filter((part) => {
    const { points, from } = part
    if (points.length < settings.leastPoints) return false
    if (from === 'cluster' && building.is(part)) {
      building.left++
      return false
    }
    const yaw = yawOf(cloud, points, 0)
    const { width, height, depth } = placedBox(cloud, points, yaw)
    const sides = [width, height, depth].sort((a, b) => b - a)
    const enough = points.length * voxel * voxel > (from === 'wall' ? 0.3 : 0.05) * sides[0] * sides[1]
    if (sides[0] >= settings.largest) building.left++
    return (
      sides[0] >= settings.least[0] && sides[1] >= settings.least[1] && sides[0] < settings.largest && enough
    )
  })
  const middleOf = (part: Part) => [0, 1, 2].map((k) => middle(part.points.map((i) => p[3 * i + k])))
  const size = (part: Part) => part.points.length
  const named = whole
    .map((part) => ({ part, at: middleOf(part) }))
    .sort(
      (a, b) =>
        Number(b.part.from === 'furniture') - Number(a.part.from === 'furniture') ||
        size(b.part) - size(a.part) ||
        a.at[0] - b.at[0],
    )
  let n = 0
  const all = named.map(({ part }): Instance => {
    const id = part.from === 'furniture' ? (part.planned as RoomThing).id : `thing-${++n}`
    return { id, part, from: [id] }
  })
  return { plan, planned, cloud, all, supports, owner, building: building.left, own: building.own }
}

function sameSpace(cloud: Cloud, parts: Part[]) {
  const kept: { part: Part; box: Placed }[] = []
  for (const part of [...parts].sort((a, b) => b.points.length - a.points.length)) {
    const box = placedBox(cloud, part.points, yawOf(cloud, part.points, 0), true)
    const into = part.from === 'cluster' && kept.find((k) => k.part.from === 'cluster' && fills(k.box, box))
    if (into && touching(cloud, into.part.points, part.points))
      into.part = { ...into.part, points: [...into.part.points, ...part.points] }
    else kept.push({ part, box })
  }
  return kept.map(({ part }) => part)
}

function fills(a: Placed, b: Placed) {
  const [u, v] = turnOf(a.yawDegrees)
  const [dx, dz] = [b.base[0] - a.base[0], b.base[2] - a.base[2]]
  const turned = Math.round(Math.abs(a.yawDegrees - b.yawDegrees) / 90) % 2 === 1
  const [wide, deep] = turned ? [b.depth, b.width] : [b.width, b.depth]
  const shared = (off: number, m: number, n: number) =>
    Math.max(0, Math.min(m / 2, off + n / 2) - Math.max(-m / 2, off - n / 2)) / Math.max(m, n)
  const tall = Math.min(a.base[1] + a.height, b.base[1] + b.height) - Math.max(a.base[1], b.base[1])
  return (
    shared(dx * u[0] + dz * u[1], a.width, wide) *
      shared(dx * v[0] + dz * v[1], a.depth, deep) *
      Math.max(0, tall / Math.max(a.height, b.height)) >
    settings.sameSpace
  )
}

function columns(cloud: Cloud, owned: Int32Array, boxes: Placed[], floors: number[]) {
  const p = cloud.positions
  const bands = 5
  const wanted = boxes.map(({ base, width, depth, yawDegrees }) => {
    const floor = floors.filter((f) => f < base[1] + 0.05).sort((a, b) => b - a)[0]
    const gap = floor === undefined ? Infinity : base[1] - floor
    const [u, v] = turnOf(yawDegrees)
    return {
      base,
      floor,
      gap,
      u,
      v,
      width: width / 2 + 0.03,
      depth: depth / 2 + 0.03,
      seen: new Array(bands).fill(0),
    }
  })
  const open = [...wanted.entries()].filter(([, w]) => w.gap > 0 && w.gap <= settings.mostGap)
  for (let i = 0; i < owned.length; i++) {
    if (owned[i] === structure) continue
    const y = p[3 * i + 1]
    for (const [k, w] of open) {
      if (owned[i] === k || y >= w.base[1] || y <= w.floor) continue
      const [dx, dz] = [p[3 * i] - w.base[0], p[3 * i + 2] - w.base[2]]
      if (Math.abs(dx * w.u[0] + dz * w.u[1]) > w.width || Math.abs(dx * w.v[0] + dz * w.v[1]) > w.depth)
        continue
      w.seen[Math.min(bands - 1, Math.floor((bands * (y - w.floor)) / w.gap))]++
    }
  }
  return wanted.map(({ gap, seen }) => ({ gap, filled: seen.filter((n) => n > 2).length >= 3 }))
}

function cutSides(cloud: Cloud, all: Instance[], boxes: Placed[], owned: Int32Array) {
  const { positions: p, normals: n } = cloud
  const grid = new Near(settings.cutNear)
  for (let i = 0; i < owned.length; i++) if (owned[i] >= 0) grid.add(p.subarray(3 * i, 3 * i + 3), i)
  return all.map(({ part }, k) => {
    const cuts: { side: Side; by: number }[] = []
    if (part.wall) return cuts
    const { base, width, height, depth, yawDegrees } = boxes[k]
    const [u, v] = turnOf(yawDegrees)
    const lowest = base[1] + Math.max(0.03, 0.15 * height)
    const some = evenly(part.points, 20000)
    for (const [side, axis, sign] of faces) {
      if (axis === 2) continue
      const [way, half] = axis === 0 ? [u, width / 2] : [v, depth / 2]
      const out = (i: number) =>
        sign * ((p[3 * i] - base[0]) * way[0] + (p[3 * i + 2] - base[2]) * way[1]) - half
      const edge = some.filter((i) => out(i) > -settings.cutNear && p[3 * i + 1] > lowest)
      if (edge.length < settings.leastPoints) continue
      const ended = edge.filter((i) => sign * (n[3 * i] * way[0] + n[3 * i + 2] * way[1]) > 80).length
      if (ended > settings.ended * edge.length) continue
      const by = new Map<number, number>()
      for (const i of evenly(edge, 400)) {
        const beyond = new Set<number>()
        for (const j of grid.around(p.subarray(3 * i, 3 * i + 3)))
          if (owned[j] !== k && p[3 * j + 1] > lowest && out(j) > out(i)) beyond.add(owned[j])
        for (const j of beyond) by.set(j, (by.get(j) ?? 0) + 1)
      }
      const [most] = [...by].sort((a, b) => b[1] - a[1])
      if (most && most[1] > settings.cutShare * Math.min(400, edge.length)) cuts.push({ side, by: most[0] })
    }
    return cuts
  })
}

function overlapping(cloud: Cloud, all: Instance[], boxes: Placed[], tints: Colour[]) {
  const p = cloud.positions
  const found = all.map((): string[] => [])
  const inside = (ids: number[], { base, width, height, depth, yawDegrees }: Placed, flat: boolean) => {
    const [u, v] = turnOf(yawDegrees)
    const few = evenly(ids, 500)
    const n = few.filter((i) => {
      const [dx, dy, dz] = [p[3 * i] - base[0], p[3 * i + 1] - base[1], p[3 * i + 2] - base[2]]
      return (
        (flat || (dy > -0.03 && dy < height + 0.03)) &&
        Math.abs(dx * u[0] + dz * u[1]) < width / 2 + 0.03 &&
        Math.abs(dx * v[0] + dz * v[1]) < depth / 2 + 0.03
      )
    }).length
    return n / few.length
  }
  for (const [a, one] of all.entries())
    for (let b = a + 1; b < all.length; b++) {
      const other = all[b]
      const [x, y] = [boxes[a], boxes[b]]
      const [low, high] = x.base[1] < y.base[1] ? [x, y] : [y, x]
      const apart = high.base[1] - low.base[1] - low.height
      const [chroma, ratio] = [chromaGap(tints[a], tints[b]), lightRatio(tints[a], tints[b])]
      const most = chroma < 0.08 && ratio < 1.8 ? settings.touches : -settings.touches
      if (most < apart) continue
      const near = (Math.hypot(x.width, x.depth) + Math.hypot(y.width, y.depth)) / 2 + 0.06
      if (Math.hypot(x.base[0] - y.base[0], x.base[2] - y.base[2]) > near) continue
      const share = Math.max(inside(one.part.points, y, apart > 0), inside(other.part.points, x, apart > 0))
      if (share < 0.4) continue
      if (!touching(cloud, one.part.points, other.part.points)) continue
      found[a].push(other.id)
      found[b].push(one.id)
    }
  return found
}

export function boxOf({ cloud }: Pick<Awaited<ReturnType<typeof instances>>, 'cloud'>, points: number[]) {
  return placedBox(cloud, points, yawOf(cloud, points, 0))
}

export async function measured(
  opened: OpenedScan,
  scan: Scan,
  base: Awaited<ReturnType<typeof instances>>,
  all = base.all,
): Promise<Inventory> {
  const { plan, cloud, supports, owner, own } = base
  const main = plan.walls[0]
  const facing = main ? (Math.atan2(main.facing[0], main.facing[1]) * 180) / Math.PI : 0
  const square = ((((facing + 45) % 90) + 90) % 90) - 45
  const owned = Int32Array.from(owner, (o) => (o === structure ? structure : none))
  for (const [k, { part }] of all.entries()) for (const i of part.points) owned[i] = k
  const whose = labels(cloud, owned)
  const seen = await sights(scan, whose, all.length)
  const yaws = all.map(({ part }) => {
    const wall = plan.walls.find((w) => w.id === part.wall)
    if (wall) return (Math.atan2(wall.facing[0], wall.facing[1]) * 180) / Math.PI
    if (!part.planned || part.from !== 'furniture') return yawOf(cloud, part.points, square)
    const [a, b] = part.planned.corners
    const yaw = (Math.atan2(a[1] - b[1], b[0] - a[0]) * 180) / Math.PI
    return ((((yaw + 45) % 90) + 90) % 90) - 45
  })
  const { noise } = cloud
  const boxes = all.map(({ part }, k) => placedBox(cloud, part.points, yaws[k], noise > 0.002))
  const pixel = (k: number) => {
    const best = [...seen[k]].sort((a, b) => b.count - a.count)[0]
    if (!best) return cloud.voxel
    const f = scan.frames[best.frame]
    const { base } = boxes[k]
    const away = Math.hypot(f.pose[12] - base[0], f.pose[13] - base[1], f.pose[14] - base[2])
    return (away * f.imageWidth) / f.width / f.intrinsics[0]
  }
  const error = boxes.map((_, k) => 0.01 + pixel(k) + 3 * noise)
  const tints = all.map(({ part }) => medianColour(cloud, part.points))
  const open = await openSides(scan, boxes, error, (n, q) => {
    const k = whose(q)
    return (
      k >= 0 && (k === n || (chromaGap(tints[k], tints[n]) < 0.06 && lightRatio(tints[k], tints[n]) < 1.4))
    )
  })
  const floors = plan.floors.map((f) => f.height)
  const spare = settings.floorAbove + 2 * noise
  const under = columns(cloud, owned, boxes, floors)
  const overlaps = overlapping(cloud, all, boxes, tints)
  const sheets = all.map(({ part }) => part.from !== 'furniture' && isSheet(cloud, part))
  const crumb = (k: number) => {
    const { width, height, depth } = boxes[k]
    return overlaps[k].some((id) => {
      const other = all.findIndex((one) => one.id === id)
      if (all[other].part.points.length < 20 * all[k].part.points.length) return false
      if (Math.max(width, height, depth) > (sheets[other] ? 2 : 1) * settings.crumb) return false
      const [chroma, ratio] = [chromaGap(tints[k], tints[other]), lightRatio(tints[k], tints[other])]
      return sheets[other] ? chroma < 0.2 : chroma < 0.1 && ratio < 2
    })
  }
  const faint = all.map(({ part }, k) => {
    const once = seen[k].length < Math.min(2, scan.frames.length) && part.points.length < 150
    return once || crumb(k)
  })
  for (const list of overlaps.values())
    list.splice(0, list.length, ...list.filter((id) => !faint[all.findIndex((one) => one.id === id)]))
  const cuts = cutSides(cloud, all, boxes, owned)
  const isTable = (j: number) => all[j].part.planned?.kind === 'table' && all[j].part.from === 'furniture'
  const seatOnTable = all.map(({ part }, k) => {
    if (!part.seat && part.planned?.kind !== 'seat') return -1
    const { base } = boxes[k]
    if (floors.some((f) => Math.abs(base[1] - f) < settings.offFloor)) return -1
    return boxes.findIndex(
      (box, j) =>
        j !== k &&
        isTable(j) &&
        base[1] < box.base[1] + box.height + 0.06 &&
        touching(cloud, all[j].part.points, part.points),
    )
  })
  for (const [k, { id }] of all.entries())
    for (const j of [...cuts[k].map(({ by }) => by), seatOnTable[k]]) {
      if (j < 0 || faint[k] || faint[j]) continue
      if (!overlaps[k].includes(all[j].id)) overlaps[k].push(all[j].id)
      if (!overlaps[j].includes(id)) overlaps[j].push(id)
    }
  const things = all.map(({ id, part, from }, k): Thing => {
    const { base } = boxes[k]
    for (const { side } of cuts[k]) if (!open[k].includes(side)) open[k].push(side)
    const ground = [
      ...floors.filter((f) => Math.abs(base[1] - f) < settings.onFloor + spare),
      ...supports.flatMap((s) =>
        Math.abs(base[1] - s.height) < settings.onSupport + noise &&
        cellsNear(s.cells, base[0], base[2], 2 * cloud.voxel, 8)
          ? [s.height]
          : [],
      ),
    ][0]
    if (ground !== undefined && !part.wall) {
      boxes[k].height += base[1] - ground
      base[1] = ground
    }
    const { points } = part
    const frames = seen[k].map((s) => s.frame)
    let spread = 0
    for (const a of seen[k]) for (const b of seen[k]) spread = Math.max(spread, angle(a.way, b.way))
    const why: string[] = []
    if (frames.length < 2) why.push('Only one photograph shows it.')
    if (open[k].length && frames.length && seen[k].every((s) => s.cut))
      why.push('Every photograph cuts it off at its edge, so it may go on.')
    if (spread < 20) why.push('It was seen from nearly one direction.')
    if (points.length < 60) why.push('Few depth readings fell on it.')
    if (cuts[k].length)
      why.push(
        `Its ${cuts[k].map(({ side }) => side).join(' and ')} side was not seen to end: it stops where ${[...new Set(cuts[k].map(({ by }) => all[by].id))].join(' and ')} begins.`,
      )
    if (seatOnTable[k] >= 0)
      why.push(
        `It is a seat that seems to stand on ${all[seatOnTable[k]].id}, so part of it may be listed there.`,
      )
    if (overlaps[k].length)
      why.push(
        `It touches ${overlaps[k].join(' and ')} or stands within a few centimetres, so they may be one thing.`,
      )
    const tall =
      boxes[k].height > 2 ||
      (plan.heights.ceiling !== null && base[1] + boxes[k].height > plan.heights.ceiling - 0.3)
    if (part.from === 'cluster' && tall && boxes[k].height > 1.6 && own(points) > 0.8)
      why.push(
        'It has the colour of the walls and runs up to the ceiling, so it may be part of the building.',
      )
    if (
      part.from === 'cluster' &&
      from.length === 1 &&
      !part.seat &&
      !sheets[k] &&
      (regionsOf(cloud, points, turnOf(yaws[k])[0]) ||
        carried(cloud, points, turnOf(yaws[k])[0]) ||
        stepped(cloud, points, boxes[k]))
    )
      why.push('Its shape or its colours change part way, so it may be more than one thing.')
    if (part.from === 'furniture' && from.length === 1 && endToEnd(cloud, points, turnOf(yaws[k])[0]))
      why.push('One end of it has other colours than the rest, so it may be more than one thing.')
    const doubts = why.length
    return {
      id,
      from,
      standing: !!part.planned?.standing || !!part.seat,
      under: under[k],
      overlaps: overlaps[k],
      kind: part.planned && part.from === 'furniture' ? part.planned.kind : 'object',
      plan: part.planned?.id ?? null,
      wall: part.wall,
      points,
      box: boxes[k],
      open: part.wall
        ? open[k].filter((side) => side !== 'back')
        : ground === undefined && under[k].gap > 0 && (under[k].filled || part.planned?.standing || part.seat)
          ? [...open[k], 'bottom']
          : open[k],
      slack: part.wall ? {} : toWalls(plan, boxes[k]),
      faint: faint[k],
      error: error[k],
      colours: coloursOf(cloud, points),
      colour: tints[k],
      frames,
      spread: Math.round(spread),
      views: seen[k].length ? bestViews(scan, seen[k]) : [],
      confidence: doubts === 0 ? 'high' : doubts === 1 ? 'medium' : 'low',
      why,
    }
  })
  const levels = supports.flatMap((s) => {
    const votes = s.points.map((i) => owned[i]).filter((k) => k >= 0)
    return votes.length > 0.4 * s.points.length ? [{ thing: middle(votes), height: s.height }] : []
  })
  for (const [k, { box }] of things.entries()) levels.push({ thing: k, height: box.base[1] + box.height })
  return {
    recordingId: opened.recordingId,
    plan,
    cloud,
    things,
    whose,
    levels,
    owned,
    spare,
    building: base.building,
  }
}
