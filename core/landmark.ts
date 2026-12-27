import type { Scan, XYZ } from './capture.ts'
import type { PlanAnswer } from './drawplan.ts'
import { cloud, sectionOf, type Surface } from './geometry.ts'
import { fitsPlan, type RoomThing, roomThings } from './plan.ts'

type Flat = [number, number]
type Ray = { from: XYZ; way: XYZ; reach: number }
type Wall = PlanAnswer['walls'][number]
type Opening = PlanAnswer['openings'][number]

const settings = {
  above: 1,
  inFront: 0.5,
  beside: 0.3,
  behind: 0.1,
  onWall: 0.05,
  recess: 0.2,
  aligned: 0.7,
  voxel: 0.03,
  edge: 0.01,
  clear: 0.03,
}
const label = { wall: 1, window: 6, door: 7 }
const spread = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9]
const grid = spread
  .flatMap((a) => spread.map((b): Flat => [a, b]))
  .sort((a, b) => Math.hypot(a[0] - 0.5, a[1] - 0.5) - Math.hypot(b[0] - 0.5, b[1] - 0.5))

const mix = (a: number, b: number, t: number) => a + (b - a) * t

const groupSize = 128
const rayMargin = 1e-6
type Boxes = { faces: Float32Array; groups: Float32Array }

function boxesOf({ positions, indices }: Surface): Boxes {
  const boxes = new Float32Array(indices.length * 2)
  for (let i = 0; i < indices.length; i += 3)
    for (let k = 0; k < 3; k++) {
      const a = positions[3 * indices[i] + k]
      const b = positions[3 * indices[i + 1] + k]
      const c = positions[3 * indices[i + 2] + k]
      boxes[2 * i + k] = Math.min(a, b, c)
      boxes[2 * i + 3 + k] = Math.max(a, b, c)
    }
  const groups = new Float32Array(6 * Math.ceil(indices.length / 3 / groupSize))
  for (let g = 0; g < groups.length; g += 6) {
    const end = Math.min(boxes.length, (g + 6) * groupSize)
    for (let k = 0; k < 3; k++) {
      let lo = Infinity,
        hi = -Infinity
      for (let b = g * groupSize + k; b < end; b += 6) {
        if (boxes[b] < lo) lo = boxes[b]
        if (boxes[b + 3] > hi) hi = boxes[b + 3]
      }
      groups[g + k] = lo
      groups[g + k + 3] = hi
    }
  }
  return { faces: boxes, groups }
}

function overlaps(boxes: Float32Array, b: number, low: number[], high: number[]) {
  return (
    boxes[b] <= high[0] &&
    boxes[b + 3] >= low[0] &&
    boxes[b + 1] <= high[1] &&
    boxes[b + 4] >= low[1] &&
    boxes[b + 2] <= high[2] &&
    boxes[b + 5] >= low[2]
  )
}

function firstHit({ positions, indices }: Surface, among: Iterable<number>, { from, way, reach }: Ray) {
  let nearest = reach
  let triangle = -1
  const [wx, wy, wz] = way
  for (const t of among) {
    const a = 3 * indices[3 * t],
      b = 3 * indices[3 * t + 1],
      c = 3 * indices[3 * t + 2]
    const ux = positions[b] - positions[a],
      uy = positions[b + 1] - positions[a + 1],
      uz = positions[b + 2] - positions[a + 2]
    const vx = positions[c] - positions[a],
      vy = positions[c + 1] - positions[a + 1],
      vz = positions[c + 2] - positions[a + 2]
    const px = wy * vz - wz * vy,
      py = wz * vx - wx * vz,
      pz = wx * vy - wy * vx
    const scale = ux * px + uy * py + uz * pz
    if (Math.abs(scale) < 1e-12) continue
    const sx = from[0] - positions[a],
      sy = from[1] - positions[a + 1],
      sz = from[2] - positions[a + 2]
    const x = (sx * px + sy * py + sz * pz) / scale
    if (x < 0 || x > 1) continue
    const qx = sy * uz - sz * uy,
      qy = sz * ux - sx * uz,
      qz = sx * uy - sy * ux
    const y = (wx * qx + wy * qy + wz * qz) / scale
    if (y < 0 || x + y > 1) continue
    const far = (vx * qx + vy * qy + vz * qz) / scale
    if (far < 0 || far > nearest) continue
    nearest = far
    triangle = t
  }
  if (triangle < 0) return null
  return { triangle, at: from.map((v, k) => v + way[k] * nearest) as XYZ }
}

function pointOn(shape: Surface, { faces, groups }: Boxes, own: number[], rays: Ray[]) {
  if (!own.length || !rays.length) return null
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  for (const { from, way, reach } of rays)
    for (let k = 0; k < 3; k++) {
      low[k] = Math.min(low[k], from[k], from[k] + way[k] * reach)
      high[k] = Math.max(high[k], from[k], from[k] + way[k] * reach)
    }
  const near: number[] = []
  for (let g = 0; g < groups.length; g += 6) if (overlaps(groups, g, low, high)) near.push(g)
  const mine = new Set(own)
  const candidates: number[] = []
  const start: number[] = [],
    end: number[] = []
  for (const ray of rays) {
    const { from, way, reach } = ray
    for (let k = 0; k < 3; k++) {
      const to = from[k] + way[k] * reach
      start[k] = Math.max(low[k], Math.min(from[k], to) - rayMargin)
      end[k] = Math.min(high[k], Math.max(from[k], to) + rayMargin)
    }
    candidates.length = 0
    for (const g of near) {
      if (!overlaps(groups, g, start, end)) continue
      const stop = Math.min(faces.length, (g + 6) * groupSize)
      for (let b = g * groupSize; b < stop; b += 6) if (overlaps(faces, b, start, end)) candidates.push(b / 6)
    }
    const hit = firstHit(shape, candidates, ray)
    if (hit && mine.has(hit.triangle)) return hit.at
  }
  for (const ray of rays) {
    const hit = firstHit(shape, own, ray)
    if (hit) return hit.at
  }
  return null
}

function onPlane(
  shape: Surface,
  { groups }: Boxes,
  wall: Wall,
  from: Flat,
  to: Flat,
  wanted: number | null,
  off: number,
) {
  const { positions, indices, categories } = shape
  const [a, b] = wall.facing
  const long = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1
  const along = [(to[0] - from[0]) / long, (to[1] - from[1]) / long]
  const own: number[] = []
  const heights: Flat = [Infinity, -Infinity]
  const distance = (i: number) => (positions[i] - from[0]) * a + (positions[i + 2] - from[1]) * b
  const reach = (i: number) => (positions[i] - from[0]) * along[0] + (positions[i + 2] - from[1]) * along[1]
  function outside(g: number, x: number, z: number, low: number, high: number) {
    const left = (groups[g] - from[0]) * x
    const right = (groups[g + 3] - from[0]) * x
    const front = (groups[g + 2] - from[1]) * z
    const back = (groups[g + 5] - from[1]) * z
    return (
      Math.min(left, right) + Math.min(front, back) > high ||
      Math.max(left, right) + Math.max(front, back) < low
    )
  }
  for (let g = 0; g < groups.length; g += 6) {
    if (outside(g, a, b, -off, off) || outside(g, along[0], along[1], 0, long)) continue
    const stop = Math.min(categories.length, (g / 6 + 1) * groupSize)
    for (let t = (g / 6) * groupSize; t < stop; t++) {
      if (wanted !== null && categories[t] !== wanted) continue
      const p = 3 * indices[3 * t]
      if (!(Math.abs(distance(p)) <= off)) continue
      const q = 3 * indices[3 * t + 1],
        s = 3 * indices[3 * t + 2]
      if (Math.abs(distance(q)) > off || Math.abs(distance(s)) > off) continue
      const pt = reach(p),
        qt = reach(q),
        st = reach(s)
      if (Math.max(pt, qt, st) < 0 || Math.min(pt, qt, st) > long) continue
      const ux = positions[q] - positions[p],
        uy = positions[q + 1] - positions[p + 1],
        uz = positions[q + 2] - positions[p + 2]
      const vx = positions[s] - positions[p],
        vy = positions[s + 1] - positions[p + 1],
        vz = positions[s + 2] - positions[p + 2]
      const nx = uy * vz - uz * vy,
        ny = uz * vx - ux * vz,
        nz = ux * vy - uy * vx
      if (Math.abs(nx * a + nz * b) < settings.aligned * Math.hypot(nx, ny, nz)) continue
      own.push(t)
      heights[0] = Math.min(heights[0], positions[p + 1], positions[q + 1], positions[s + 1])
      heights[1] = Math.max(heights[1], positions[p + 1], positions[q + 1], positions[s + 1])
    }
  }
  return { own, heights }
}

const inParts = (wall: Wall, [x, z]: Flat) =>
  wall.parts.some(({ status, from, to }) => {
    const long = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1
    const at = ((x - from[0]) * (to[0] - from[0]) + (z - from[1]) * (to[1] - from[1])) / long
    return status !== 'opening' && at >= 0 && at <= long
  })

function facingRays(wall: Wall, from: Flat, to: Flat, heights: Flat, off: number, keep = (_: Flat) => true) {
  const [a, b] = wall.facing
  return grid.flatMap(([s, t]): Ray[] => {
    const at: Flat = [mix(from[0], to[0], s), mix(from[1], to[1], s)]
    if (!keep(at)) return []
    const start: XYZ = [
      at[0] + a * settings.inFront,
      mix(heights[0], heights[1], t),
      at[1] + b * settings.inFront,
    ]
    return [{ from: start, way: [-a, 0, -b], reach: settings.inFront + off }]
  })
}

function fromMesh(shape: Surface, walls: Wall[], openings: Opening[], things: RoomThing[]) {
  const boxes = boxesOf(shape)
  const points = new Map<string, XYZ | null>()
  for (const wall of walls) {
    const [from, to] = [wall.from.at, wall.to.at]
    const wanted = wall.knownBy === 'label' ? label.wall : null
    const { own, heights } = onPlane(shape, boxes, wall, from, to, wanted, settings.onWall)
    const rays = facingRays(wall, from, to, heights, settings.behind, (at) => inParts(wall, at))
    points.set(wall.id, pointOn(shape, boxes, own, rays))
  }
  for (const { id, kind, wall: name, from, to } of openings) {
    const wall = walls.find((w) => w.id === name)
    if (kind === 'opening' || !wall) continue
    const { own, heights } = onPlane(shape, boxes, wall, from, to, label[kind], settings.recess)
    points.set(id, pointOn(shape, boxes, own, facingRays(wall, from, to, heights, settings.recess)))
  }
  for (const { id, corners, bottom, top, triangles } of things) {
    const [p, q, , s] = corners
    const rays = grid.map(([u, v]): Ray => {
      const x = p[0] + (q[0] - p[0]) * u + (s[0] - p[0]) * v
      const z = p[1] + (q[1] - p[1]) * u + (s[1] - p[1]) * v
      return { from: [x, top + settings.above, z], way: [0, -1, 0], reach: top - bottom + settings.above }
    })
    const sides = corners.flatMap((from, k) => {
      const to = corners[(k + 1) % 4]
      const back = corners[(k + 3) % 4]
      const deep = Math.hypot(back[0] - from[0], back[1] - from[1]) || 1
      const way: XYZ = [(back[0] - from[0]) / deep, 0, (back[1] - from[1]) / deep]
      return grid.map(([u, v]): Ray => {
        const [x, z] = [mix(from[0], to[0], u), mix(from[1], to[1], u)]
        const start: XYZ = [x - way[0] * settings.beside, mix(bottom, top, v), z - way[2] * settings.beside]
        return { from: start, way, reach: deep + settings.beside }
      })
    })
    points.set(id, pointOn(shape, boxes, triangles, rays) ?? pointOn(shape, boxes, triangles, sides))
  }
  return points
}

function within({ corners, bottom, top }: RoomThing, [x, y, z]: XYZ, by: number) {
  if (y < bottom - by || y > top + by) return false
  const [p, q, , s] = corners
  return [q, s].every((end) => {
    const long = Math.hypot(end[0] - p[0], end[1] - p[1]) || 1
    const at = ((x - p[0]) * (end[0] - p[0]) + (z - p[1]) * (end[1] - p[1])) / long
    return at >= -by && at <= long + by
  })
}

async function fromDepth(scan: Scan, walls: Wall[], things: RoomThing[]) {
  const { positions } = await cloud(scan, { voxel: settings.voxel })
  const best = new Map<string, { at: XYZ; far: number }>()
  const offer = (id: string, at: XYZ, far: number) => {
    if (far < (best.get(id)?.far ?? Infinity)) best.set(id, { at, far })
  }
  const tops = new Map<string, Flat>()
  const onWalls: { wall: Wall; at: XYZ; along: number }[] = []
  for (let i = 0; i < positions.length; i += 3) {
    const at: XYZ = [positions[i], positions[i + 1], positions[i + 2]]
    const [x, y, z] = at
    const holding = things.filter((thing) => within(thing, at, settings.clear))
    if (holding.length === 1 && within(holding[0], at, -settings.edge)) {
      const { id, corners, top } = holding[0]
      const [mx, mz] = [0, 1].map((k) => corners.reduce((sum, c) => sum + c[k], 0) / 4)
      offer(id, at, Math.hypot(x - mx, z - mz) + (top - y) / 2)
    }
    if (holding.length) continue
    for (const wall of walls) {
      const [a, b] = wall.facing
      const [from, to] = [wall.from.at, wall.to.at]
      if (Math.abs((x - from[0]) * a + (z - from[1]) * b) > settings.edge || !inParts(wall, [x, z])) continue
      const range = tops.get(wall.id) ?? [Infinity, -Infinity]
      tops.set(wall.id, [Math.min(range[0], y), Math.max(range[1], y)])
      onWalls.push({ wall, at, along: Math.hypot(x - (from[0] + to[0]) / 2, z - (from[1] + to[1]) / 2) })
    }
  }
  for (const { wall, at, along } of onWalls) {
    const [low, high] = tops.get(wall.id) as Flat
    offer(wall.id, at, Math.hypot(along, at[1] - (low + high) / 2))
  }
  return new Map([...best].map(([id, { at }]) => [id, at]))
}

async function readable(scan: Scan): Promise<Surface> {
  const faces = scan.meshes.reduce((n, mesh) => n + mesh.faces, 0)
  const vertices = scan.meshes.reduce((n, mesh) => n + mesh.vertices, 1)
  const shape = {
    positions: new Float32Array(3 * vertices),
    indices: new Uint32Array(3 * faces),
    categories: new Uint8Array(faces),
  }
  shape.positions.fill(Number.NaN, 0, 3)
  let point = 1
  let face = 0
  for (const mesh of scan.meshes) {
    const section = await sectionOf(scan, mesh)
    if (section) {
      shape.positions.set(section.positions, 3 * point)
      shape.categories.set(section.categories, face)
      for (let i = 0; i < section.indices.length; i += 3) {
        if (!fitsPlan(section, i / 3)) continue
        const at = 3 * face + i
        shape.indices[at] = point + section.indices[i]
        shape.indices[at + 1] = point + section.indices[i + 1]
        shape.indices[at + 2] = point + section.indices[i + 2]
      }
      point += section.positions.length / 3
    }
    face += mesh.faces
  }
  return { ...shape, bounds: [0, 0, 0, 0, 0, 0] }
}

export async function landmarks(
  plan: Pick<PlanAnswer, 'walls' | 'openings' | 'furniture' | 'items'>,
  scan: Scan,
  known?: RoomThing[],
): Promise<Map<string, XYZ | null>> {
  const things = known ?? (await roomThings(scan))
  if ([...plan.walls, ...plan.furniture, ...plan.items].some(({ source }) => source.from === 'mesh'))
    return fromMesh(await readable(scan), plan.walls, plan.openings, things)
  return fromDepth(scan, plan.walls, things)
}
