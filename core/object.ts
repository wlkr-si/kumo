import { spoken } from './brief.ts'
import { classes, observations, type Scan, view, type XYZ } from './capture.ts'
import { type Box, surface } from './geometry.ts'
import { observePlan, type PlanMeasurement, roomThings } from './plan.ts'
import { type OpenedScan, Refusal } from './recording.ts'
import { pickEnd } from './size.ts'

export type ObjectReference = {
  kind: 'object'
  version: 1
  recordingId: string
  samples: { meshes: number; triangles: number }
  object: string
  triangles: number[]
}
export type ObjectPick =
  | { id: string }
  | { box: number[] }
  | { pixel: { frame: number; x: number; y: number } }
  | { point: XYZ }
  | { reference: unknown }
export type OrientedBox = { base: XYZ; width: number; height: number; depth: number; yawDegrees: number }
type Flat = [number, number]
type Doubts = Record<keyof typeof doubts, number[]>
type Planned = {
  sizes: PlanMeasurement[]
  sides: string[]
  top: number | null
  bottom: number | null
  class: string | null
  classShare: number | null
  frames: {
    count: number
    first: number | null
    last: number | null
    best: { index: number; time: number }[]
  }
}
export type RoomObject = {
  id: string
  kind: string
  standing: boolean
  on: string | null
  footprint: Flat[]
  triangles: number[]
  bounds: Box
  box: OrientedBox
  doubt: Doubts
  plan: Planned | null
}
export type ObjectSet = {
  recordingId: string
  meshes: number
  faces: number[]
  total: number
  corners: Float32Array
  label: Uint8Array
  section: Int32Array
  owner: Int32Array
  observed: Uint8Array
  objects: RoomObject[]
  issues: { code: string; message: string }[]
}

const settings = {
  near: 0.12,
  far: 5,
  minFacing: 0.08,
  recoverBelow: 0.1,
  recoverMargin: 0.02,
  flatOnFloor: 0.02,
  ownClassShare: 0.5,
  beyondClass: 0.01,
  touch: 0.02,
  wallPlane: 0.02,
  onWallLine: 0.005,
  outside: 0.03,
  reach: 0.04,
  apart: 0.02,
  sideFacing: 0.7,
  layoutMatch: 0.002,
  movedMetres: 0.001,
  turnedDegrees: 0.1,
  mostLayoutVertices: 4e6,
}
const doubts = {
  recovered_low:
    'Added back: these lie inside the footprint and close to the floor, where the plan stops separating things from the floor.',
  structure_class:
    'The phone labelled these as wall, window or door, so they may belong to the building rather than to this object.',
  touches_another: 'These share a corner with another object, so the line between the two is uncertain.',
  outside_footprint: 'These reach past the footprint or the height the plan found for this object.',
}
const structure = [1, 2, 3, 6, 7]
const notWall = [4, 5, 6, 7]
const furnitureClass: Record<string, number> = { table: 4, seat: 5, door: 7 }
const stays =
  'These stay with the rest of the room although they touch this object or lie inside its box. "of" counts them by class or object ID.'
const corner = [
  [1 / 3, 1 / 3, 1 / 3],
  [2 / 3, 1 / 6, 1 / 6],
  [1 / 6, 2 / 3, 1 / 6],
  [1 / 6, 1 / 6, 2 / 3],
]
const radians = Math.PI / 180
const sideNames = ['left', 'right', 'bottom', 'top', 'back', 'front'] as const
export type Side = (typeof sideNames)[number]

const round = (v: number, places = 4) => Number(v.toFixed(places)) + 0
const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)
const noMesh = (recordingId: string) =>
  new Refusal(
    'missing_mesh',
    'This scan has no surface mesh, so no object can be cut out of it. Scan the room again with Kumo on an iPhone with LiDAR.',
    'unavailable',
    { recordingId },
  )

function points({ corners: c }: ObjectSet, t: number): XYZ[] {
  const i = 9 * t
  return [
    [c[i], c[i + 1], c[i + 2]],
    [c[i + 3], c[i + 4], c[i + 5]],
    [c[i + 6], c[i + 7], c[i + 8]],
  ]
}
function cross(set: ObjectSet, t: number): XYZ {
  const [a, b, c] = points(set, t)
  const u = b.map((v, k) => v - a[k]),
    v = c.map((x, k) => x - a[k])
  return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
}
const areaOf = (set: ObjectSet, t: number) => Math.hypot(...cross(set, t)) / 2
const areaSum = (set: ObjectSet, ids: number[]) => ids.reduce((n, t) => n + areaOf(set, t), 0)
const centroid = (set: ObjectSet, t: number): XYZ => {
  const [a, b, c] = points(set, t)
  return [0, 1, 2].map((k) => (a[k] + b[k] + c[k]) / 3) as XYZ
}

function frameOf([first, second, , fourth]: Flat[]) {
  const side = (to: Flat): [Flat, number] => {
    const d: Flat = [to[0] - first[0], to[1] - first[1]]
    const long = Math.hypot(...d) || 1
    return [[d[0] / long, d[1] / long], long]
  }
  const [u, wide] = side(second),
    [v, deep] = side(fourth)
  return (x: number, z: number, margin: number) => {
    const a = (x - first[0]) * u[0] + (z - first[1]) * u[1],
      b = (x - first[0]) * v[0] + (z - first[1]) * v[1]
    return a >= -margin && a <= wide + margin && b >= -margin && b <= deep + margin
  }
}

const turned = (yaw: number): [Flat, Flat] => {
  const a = yaw * radians
  return [
    [Math.cos(a), -Math.sin(a)],
    [Math.sin(a), Math.cos(a)],
  ]
}

function boxesOf(set: ObjectSet, ids: number[], footprint: Flat[] | null): { bounds: Box; box: OrientedBox } {
  let yaw = 0
  if (footprint) {
    yaw = Math.atan2(footprint[0][1] - footprint[1][1], footprint[1][0] - footprint[0][0]) / radians
    while (yaw > 45) yaw -= 90
    while (yaw <= -45) yaw += 90
    if (Math.abs(yaw) < 0.05) yaw = 0
  }
  const [u, v] = turned(yaw)
  const bounds: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  const low = [Infinity, Infinity],
    high = [-Infinity, -Infinity]
  for (const t of ids)
    for (const p of points(set, t)) {
      for (let k = 0; k < 3; k++) {
        bounds[k] = Math.min(bounds[k], p[k])
        bounds[k + 3] = Math.max(bounds[k + 3], p[k])
      }
      for (const [n, axis] of [u, v].entries()) {
        const along = p[0] * axis[0] + p[2] * axis[1]
        low[n] = Math.min(low[n], along)
        high[n] = Math.max(high[n], along)
      }
    }
  const mid = [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2]
  const base = [u[0] * mid[0] + v[0] * mid[1], bounds[1], u[1] * mid[0] + v[1] * mid[1]]
  return {
    bounds: bounds.map((x) => round(x, 6)) as Box,
    box: {
      base: base.map((x) => round(x, 6)) as XYZ,
      width: round(high[0] - low[0]),
      height: round(bounds[4] - bounds[1]),
      depth: round(high[1] - low[1]),
      yawDegrees: round(yaw, 3),
    },
  }
}

async function readMesh(scan: Scan) {
  const faces = scan.meshes.map((m) => m.faces)
  const total = faces.reduce((n, f) => n + f, 0)
  const corners = new Float32Array(9 * total).fill(Number.NaN)
  const label = new Uint8Array(total)
  const section = new Int32Array(total)
  let at = 0,
    damaged = 0
  for (const [s, mesh] of scan.meshes.entries()) {
    section.fill(s, at, at + mesh.faces)
    try {
      const { positions, indices, categories } = await surface({ ...scan, meshes: [mesh] })
      for (let i = 0; i < categories.length; i++) {
        label[at + i] = categories[i]
        for (let k = 0; k < 3; k++) {
          const from = 3 * indices[3 * i + k]
          corners.set(positions.subarray(from, from + 3), 9 * (at + i) + 3 * k)
        }
      }
    } catch (e) {
      if (!/^(Non-finite vertex|Mesh index outside)/.test((e as Error).message)) throw e
      damaged++
    }
    at += mesh.faces
  }
  return { faces, total, corners, label, section, damaged }
}

async function confirm(scan: Scan, set: ObjectSet, ids: number[], least: number) {
  const pending = ids.filter((t) => !set.observed[t])
  const normals = pending.map((t) => {
    const n = cross(set, t)
    const size = Math.hypot(...n) || 1
    return n.map((v) => v / size)
  })
  const samples = pending.map((t) => {
    const p = points(set, t)
    return corner.map((w) => [0, 1, 2].map((k) => w[0] * p[0][k] + w[1] * p[1][k] + w[2] * p[2][k]))
  })
  const seen = new Uint8Array(pending.length)
  let left = pending.length
  for (const f of scan.frames) {
    if (!left) break
    const { depth, confidence } = await observations(scan, f)
    const { width: w, height: h, pose: m } = f
    const [fx, fy, cx, cy] = f.intrinsics
    const sx = w / f.imageWidth,
      sy = h / f.imageHeight
    for (const [n, t] of pending.entries()) {
      if (set.observed[t]) continue
      for (let s = 0; s < samples[n].length; s++) {
        if ((seen[n] >> s) & 1) continue
        const dx = samples[n][s][0] - m[12],
          dy = samples[n][s][1] - m[13],
          dz = samples[n][s][2] - m[14]
        const z = -(m[8] * dx + m[9] * dy + m[10] * dz)
        if (z < settings.near || z > settings.far) continue
        const u = Math.round((cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / z) * sx),
          v = Math.round((cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / z) * sy)
        if (u < 0 || v < 0 || u >= w || v >= h) continue
        const facing =
          -(normals[n][0] * dx + normals[n][1] * dy + normals[n][2] * dz) / Math.hypot(dx, dy, dz)
        if (facing < settings.minFacing) continue
        const level = confidence[v * w + u],
          d = depth.getFloat32(4 * (v * w + u), true)
        if (level < least || level > 2 || !(d >= settings.near && d <= settings.far)) continue
        if (Math.abs(d - z) > Math.min(0.15, 0.02 + 0.01 * z + (0.7 * z) / (fx * sx * facing))) continue
        seen[n] |= 1 << s
      }
      if (seen[n] & (seen[n] - 1)) {
        set.observed[t] = 1
        left--
      }
    }
  }
}

async function observe(scan: Scan, set: ObjectSet, ids: number[]) {
  await confirm(scan, set, ids, 1)
  if (ids.length && scan.frames.length && !ids.some((t) => set.observed[t])) await confirm(scan, set, ids, 0)
}

type Thing = Awaited<ReturnType<typeof roomThings>>[number]

function recover(set: ObjectSet, things: Thing[], doubt: Doubts[]) {
  const inside = things.map((thing) => frameOf(thing.corners))
  const floors = things.flatMap((thing) => (thing.standing && thing.floor !== null ? [thing.floor] : []))
  const lowest = Math.min(...floors) - settings.flatOnFloor,
    highest = Math.max(...floors) + settings.recoverBelow
  for (let t = 0; t < set.total; t++) {
    if (set.owner[t] >= 0 || structure.includes(set.label[t])) continue
    const y = set.corners[9 * t + 1]
    if (!(y >= lowest && y <= highest)) continue
    const p = points(set, t)
    const heights = p.map((c) => c[1])
    const high = Math.max(...heights),
      low = Math.min(...heights)
    const flat = Math.abs(cross(set, t)[1]) > 0.8 * 2 * areaOf(set, t)
    const centre = centroid(set, t)
    let best = -1,
      nearest = Infinity
    for (const [n, thing] of things.entries()) {
      const floor = thing.floor
      if (!thing.standing || floor === null) continue
      if (low < floor - settings.flatOnFloor || high > floor + settings.recoverBelow) continue
      if (flat && high <= floor + settings.flatOnFloor) continue
      if (!p.every((c) => inside[n](c[0], c[2], settings.recoverMargin))) continue
      const away = Math.hypot(
        centre[0] - (thing.corners[0][0] + thing.corners[2][0]) / 2,
        centre[2] - (thing.corners[0][1] + thing.corners[2][1]) / 2,
      )
      if (away < nearest) {
        nearest = away
        best = n
      }
    }
    if (best < 0) continue
    set.owner[t] = best
    doubt[best].recovered_low.push(t)
  }
}

function release(set: ObjectSet, things: Thing[]) {
  const owned = things.map((): number[] => [])
  for (let t = 0; t < set.total; t++) if (set.owner[t] >= 0) owned[set.owner[t]].push(t)
  for (const [n, thing] of things.entries()) {
    const own = furnitureClass[thing.kind]
    if (own === undefined) continue
    const named = owned[n].filter((t) => set.label[t] === own)
    if (!named.length || areaSum(set, named) < settings.ownClassShare * areaSum(set, owned[n])) continue
    const { box, bounds } = boxesOf(set, named, thing.corners)
    const [u, v] = turned(box.yawDegrees)
    const out = owned[n].filter((t) => {
      if (set.label[t] === own) return false
      const [x, , z] = centroid(set, t)
      const dx = x - box.base[0],
        dz = z - box.base[2]
      return (
        Math.abs(dx * u[0] + dz * u[1]) > box.width / 2 + settings.beyondClass ||
        Math.abs(dx * v[0] + dz * v[1]) > box.depth / 2 + settings.beyondClass ||
        points(set, t).some((p) => p[1] > bounds[4] + settings.beyondClass)
      )
    })
    for (const t of out) set.owner[t] = -1
  }
}

const pointKey = (p: XYZ) => p.map((v) => Math.round(v * 1000)).join()
const along = (p: XYZ, base: XYZ, axis: Flat) => (p[0] - base[0]) * axis[0] + (p[2] - base[2]) * axis[1]

function ownLabel(set: ObjectSet, kind: string, ids: number[]) {
  const furniture = furnitureClass[kind]
  if (furniture !== undefined) return furniture
  const areas = new Map<number, number>()
  for (const t of ids) areas.set(set.label[t], (areas.get(set.label[t]) ?? 0) + areaOf(set, t))
  const commonest = [...areas].sort((a, b) => b[1] - a[1])[0]?.[0]
  return commonest === undefined || structure.includes(commonest) ? null : commonest
}

type Wall = Awaited<ReturnType<typeof observePlan>>['walls'][number]

function wallFaces(set: ObjectSet, walls: Wall[]) {
  const faces = new Uint8Array(set.total)
  for (const { from, to, facing } of walls) {
    const long = Math.hypot(to.at[0] - from.at[0], to.at[1] - from.at[1])
    if (!long) continue
    const run: Flat = [(to.at[0] - from.at[0]) / long, (to.at[1] - from.at[1]) / long]
    const start: XYZ = [from.at[0], 0, from.at[1]]
    for (let t = 0; t < set.total; t++) {
      if (faces[t] || notWall.includes(set.label[t])) continue
      const { corners: c } = set
      const off = (c[9 * t] - start[0]) * facing[0] + (c[9 * t + 2] - start[2]) * facing[1]
      if (!(Math.abs(off) <= settings.wallPlane)) continue
      const inPlane = points(set, t).every((p) => {
        const at = along(p, start, run)
        return (
          Math.abs(along(p, start, facing)) <= settings.wallPlane &&
          at >= -settings.wallPlane &&
          at <= long + settings.wallPlane
        )
      })
      if (!inPlane) continue
      const [x, y, z] = cross(set, t)
      if (x * facing[0] + z * facing[1] > settings.sideFacing * Math.hypot(x, y, z)) faces[t] = 1
    }
  }
  return faces
}

function claim(set: ObjectSet, things: Thing[], walls: Wall[], wall: Uint8Array) {
  const onWall = ([x, z]: Flat) =>
    walls.some(
      ({ from, facing }) =>
        Math.abs(along([x, 0, z], [from.at[0], 0, from.at[1]], facing)) <= settings.onWallLine,
    )
  const claimed: number[] = []
  const owned = things.map((): number[] => [])
  const held = new Map<string, number>()
  for (let t = 0; t < set.total; t++) {
    const n = set.owner[t]
    if (n < 0) continue
    owned[n].push(t)
    for (const p of points(set, t)) held.set(pointKey(p), n)
  }
  const boxes = things.flatMap((thing, n) => {
    const own = owned[n].length ? ownLabel(set, thing.kind, owned[n]) : null
    if (own === null) return []
    const { box, bounds } = boxesOf(set, owned[n], thing.corners)
    const axes = turned(box.yawDegrees)
    const [wide, deep] = axes.map((axis, k) => {
      const half = (k ? box.depth : box.width) / 2
      const reach = own ? thing.corners : thing.corners.filter((c) => !onWall(c))
      const plan = reach.map(([x, z]) => along([x, 0, z], box.base, axis))
      return [Math.min(-half, ...plan) - settings.touch, Math.max(half, ...plan) + settings.touch]
    })
    const foot = thing.standing && thing.floor !== null ? thing.floor : thing.bottom
    const high = [Math.min(foot, bounds[1]) - settings.touch, Math.max(thing.top, bounds[4]) + settings.touch]
    return [{ n, own, floor: thing.floor, base: box.base, axes, wide, deep, high }]
  })
  const within = (v: number, [low, up]: number[]) => v >= low && v <= up
  for (let t = 0; t < set.total; t++) {
    if (set.owner[t] >= 0 || wall[t] || Number.isNaN(set.corners[9 * t])) continue
    const p = points(set, t)
    const fits = boxes.filter(
      ({ own, floor, base, axes, wide, deep, high }) =>
        set.label[t] === own &&
        p.every(
          (c) =>
            within(c[1], high) &&
            within(along(c, base, axes[0]), wide) &&
            within(along(c, base, axes[1]), deep),
        ) &&
        !(
          own === 0 &&
          floor !== null &&
          cross(set, t)[1] > 0 &&
          p.every((c) => c[1] <= floor + settings.flatOnFloor)
        ),
    )
    if (!fits.length) continue
    const centre = centroid(set, t)
    const away = ({ base, n }: (typeof fits)[number]) =>
      (p.some((c) => held.get(pointKey(c)) === n) ? 0 : 1e6) +
      Math.hypot(centre[0] - base[0], centre[2] - base[2])
    set.owner[t] = fits.reduce((best, next) => (away(next) < away(best) ? next : best)).n
    claimed.push(t)
  }
  return claimed
}

function doubtful(set: ObjectSet, things: Thing[], doubt: Doubts[], claimed: number[]) {
  const at = new Map<string, number>()
  for (let t = 0; t < set.total; t++) {
    const n = set.owner[t]
    if (n < 0) continue
    for (const p of points(set, t)) {
      const held = at.get(pointKey(p))
      at.set(pointKey(p), held === undefined || held === n ? n : -1)
    }
  }
  const inside = things.map((thing) => frameOf(thing.corners))
  const expected = new Set([...claimed, ...doubt.flatMap((d) => d.recovered_low)])
  for (let t = 0; t < set.total; t++) {
    const n = set.owner[t]
    if (n < 0) continue
    const thing = things[n]
    if (structure.includes(set.label[t]) && !(thing.kind === 'door' && set.label[t] === 7))
      doubt[n].structure_class.push(t)
    if (points(set, t).some((p) => at.get(pointKey(p)) === -1)) doubt[n].touches_another.push(t)
    const [x, y, z] = centroid(set, t)
    if (
      !expected.has(t) &&
      (!inside[n](x, z, settings.outside) ||
        y > thing.top + settings.outside ||
        y < thing.bottom - settings.recoverBelow)
    )
      doubt[n].outside_footprint.push(t)
  }
}

const found = new WeakMap<Scan, Promise<ObjectSet>>()
const plans = new WeakMap<Scan, ReturnType<typeof observePlan>>()

export function planOf(opened: OpenedScan, scan: Scan) {
  let plan = plans.get(scan)
  if (!plan) {
    plan = observePlan(opened, scan)
    plans.set(scan, plan)
    plan.catch(() => plans.delete(scan))
  }
  return plan
}

export function objectsOf(opened: OpenedScan, scan: Scan) {
  let set = found.get(scan)
  if (!set) {
    set = findObjects(opened, scan)
    found.set(scan, set)
    set.catch(() => found.delete(scan))
  }
  return set
}

export async function readObjects(opened: OpenedScan, scan: Scan): Promise<ObjectSet> {
  const set = { ...(await objectsOf(opened, scan)) }
  set.observed = new Uint8Array(set.total)
  const owned = set.objects.flatMap((object) => object.triangles)
  await observe(scan, set, owned)
  return set
}

async function findObjects(opened: OpenedScan, scan: Scan): Promise<ObjectSet> {
  if (!scan.meshes.length) throw noMesh(opened.recordingId)
  const things = await roomThings(scan)
  const plan = await planOf(opened, scan)
  if (plan.issues.some((issue) => issue.code === 'missing_mesh')) throw noMesh(opened.recordingId)
  const { damaged, ...mesh } = await readMesh(scan)
  const set: ObjectSet = {
    recordingId: opened.recordingId,
    meshes: scan.meshes.length,
    ...mesh,
    owner: new Int32Array(mesh.total).fill(-1),
    observed: new Uint8Array(mesh.total),
    objects: [],
    issues: plan.issues.map(({ code, message }) => ({ code, message })),
  }
  if (damaged && !set.issues.some((issue) => issue.code === 'damaged_sections_left_out'))
    set.issues.push({
      code: 'damaged_sections_left_out',
      message: `${damaged} mesh section${damaged === 1 ? '' : 's'} could not be read and ${damaged === 1 ? 'is' : 'are'} left out.`,
    })
  if (!scan.frames.length)
    set.issues.push({
      code: 'surfaces_unconfirmed',
      message:
        'This scan kept no camera frames, so no surface can be confirmed as seen. All are marked inferred.',
    })
  for (const [n, thing] of things.entries()) for (const t of thing.triangles) set.owner[t] = n
  const doubt = things.map(
    (): Doubts => ({ recovered_low: [], structure_class: [], touches_another: [], outside_footprint: [] }),
  )
  recover(set, things, doubt)
  release(set, things)
  const wall = wallFaces(set, plan.walls)
  for (let t = 0; t < set.total; t++) if (wall[t]) set.owner[t] = -1
  const claimed = claim(set, things, plan.walls, wall)
  for (const [n, d] of doubt.entries()) d.recovered_low = d.recovered_low.filter((t) => set.owner[t] === n)
  doubtful(set, things, doubt, claimed)
  const owned = things.map((): number[] => [])
  for (let t = 0; t < set.total; t++) if (set.owner[t] >= 0) owned[set.owner[t]].push(t)
  const described = [...plan.furniture, ...plan.items]
  const kept = new Int32Array(things.length).fill(-1)
  for (const [n, thing] of things.entries()) {
    if (!owned[n].length) {
      set.issues.push({
        code: 'object_without_surface',
        message: `${thing.id} has no triangle of its own, so it cannot be picked or exported.`,
      })
      continue
    }
    const found = described.find((entry) => entry.id === thing.id)
    kept[n] = set.objects.length
    set.objects.push({
      id: thing.id,
      kind: thing.kind,
      standing: thing.standing,
      on: thing.on,
      footprint: thing.corners,
      triangles: owned[n],
      ...boxesOf(set, owned[n], thing.corners),
      doubt: doubt[n],
      plan: found
        ? {
            sizes: plan.measurements.filter((m) => m.of === thing.id),
            sides: found.sides,
            top: found.top,
            bottom: found.bottom,
            class: 'class' in found.source ? (found.source.class ?? null) : null,
            classShare: 'classShare' in found.source ? (found.source.classShare ?? null) : null,
            frames: found.source.frames,
          }
        : null,
    })
  }
  for (let t = 0; t < set.total; t++) if (set.owner[t] >= 0) set.owner[t] = kept[set.owner[t]]
  return set
}

export function runs(ids: number[]) {
  const out: number[] = []
  for (const t of [...ids].sort((a, b) => a - b)) {
    if (out.length && out[out.length - 2] + out[out.length - 1] === t) out[out.length - 1]++
    else out.push(t, 1)
  }
  return out
}

export const referenceOf = (set: ObjectSet, object: RoomObject): ObjectReference => ({
  kind: 'object',
  version: 1,
  recordingId: set.recordingId,
  samples: { meshes: set.meshes, triangles: set.total },
  object: object.id,
  triangles: runs(object.triangles),
})

export function readObjectReference(value: unknown): ObjectReference {
  const outer = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const ref = (outer.reference ?? outer) as ObjectReference
  const whole = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0
  if (
    ref.kind !== 'object' ||
    ref.version !== 1 ||
    typeof ref.recordingId !== 'string' ||
    typeof ref.object !== 'string' ||
    !whole(ref.samples?.meshes) ||
    !whole(ref.samples?.triangles) ||
    !Array.isArray(ref.triangles) ||
    !ref.triangles.length ||
    ref.triangles.length % 2 ||
    !ref.triangles.every(whole)
  )
    throw refuse(
      'invalid_reference',
      'This is not an object reference this version of Kumo can read. Pass the reference that ./kumo object show returned.',
    )
  return ref
}

function fromReference(set: ObjectSet, value: unknown): RoomObject {
  const ref = readObjectReference(value)
  if (ref.recordingId !== set.recordingId)
    throw refuse('wrong_recording', 'This reference belongs to another recording. Open its original scan.', {
      expected: ref.recordingId,
      actual: set.recordingId,
    })
  if (ref.samples.meshes !== set.meshes || ref.samples.triangles !== set.total)
    throw refuse(
      'changed_recording',
      'This copy of the recording holds a different mesh from the one the reference was made on. Use the same copy, or pick the object again.',
      { samples: { meshes: set.meshes, triangles: set.total } },
    )
  const ids: number[] = []
  for (let i = 0; i < ref.triangles.length; i += 2) {
    const [start, count] = [ref.triangles[i], ref.triangles[i + 1]]
    if (!count || start + count > set.total || (i && start < ref.triangles[i - 2] + ref.triangles[i - 1]))
      throw refuse(
        'invalid_reference',
        'This reference names triangles outside the mesh. Pick the object again.',
      )
    for (let t = start; t < start + count; t++) if (!Number.isNaN(set.corners[9 * t])) ids.push(t)
  }
  if (!ids.length)
    throw refuse('invalid_reference', 'This reference names no readable triangle. Pick the object again.')
  const held = set.objects.find((object) => object.id === ref.object)
  if (held && runs(held.triangles).join() === ref.triangles.join()) return held
  return {
    id: ref.object,
    kind: held?.kind ?? 'object',
    standing: held?.standing ?? false,
    on: held?.on ?? null,
    footprint: held?.footprint ?? [],
    triangles: ids,
    ...boxesOf(set, ids, held?.footprint ?? null),
    doubt: { recovered_low: [], structure_class: [], touches_another: [], outside_footprint: [] },
    plan: null,
  }
}

export function nearestOnTriangle(p: XYZ, a: XYZ, b: XYZ, c: XYZ): XYZ {
  const minus = (u: XYZ, v: XYZ): XYZ => [u[0] - v[0], u[1] - v[1], u[2] - v[2]]
  const dot = (u: XYZ, v: XYZ) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
  const along = (from: XYZ, direction: XYZ, t: number): XYZ => from.map((v, i) => v + t * direction[i]) as XYZ
  const ab = minus(b, a),
    ac = minus(c, a),
    ap = minus(p, a)
  const d1 = dot(ab, ap),
    d2 = dot(ac, ap)
  if (d1 <= 0 && d2 <= 0) return a
  const bp = minus(p, b),
    d3 = dot(ab, bp),
    d4 = dot(ac, bp)
  if (d3 >= 0 && d4 <= d3) return b
  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return along(a, ab, d1 / (d1 - d3))
  const cp = minus(p, c),
    d5 = dot(ab, cp),
    d6 = dot(ac, cp)
  if (d6 >= 0 && d5 <= d6) return c
  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return along(a, ac, d2 / (d2 - d6))
  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return along(b, minus(c, b), (d4 - d3) / (d4 - d3 + (d5 - d6)))
  const sum = va + vb + vc
  return along(along(a, ab, vb / sum), ac, vc / sum)
}

const known = (set: ObjectSet) => set.objects.map((object) => object.id)

function near(set: ObjectSet, point: XYZ) {
  return set.objects
    .map((object) => {
      let metres = Infinity
      for (const t of object.triangles) {
        const [a, b, c] = points(set, t)
        const hit = nearestOnTriangle(point, a, b, c)
        metres = Math.min(metres, Math.hypot(hit[0] - point[0], hit[1] - point[1], hit[2] - point[2]))
      }
      return { object, metres }
    })
    .sort((a, b) => a.metres - b.metres)
}

function atPoint(set: ObjectSet, point: XYZ, what: 'pixel' | 'point', behind?: XYZ) {
  const found = near(set, point)
  const [first] = found
  const where = point.map((v) => round(v))
  if (!first || first.metres > settings.reach)
    throw refuse(
      'no_object_there',
      `No object is within ${settings.reach} m of that ${what}. It may be a wall or the floor. List the objects to see what can be picked.`,
      { point: where, ...(first ? { nearest: { id: first.object.id, metres: round(first.metres) } } : {}) },
    )
  const close = found.filter((f) => f.metres <= settings.reach && f.metres - first.metres < settings.apart)
  const under = behind ? near(set, behind)[0] : undefined
  if (under && under.metres <= settings.reach && !close.some((f) => f.object === under.object))
    close.push(under)
  if (close.length > 1)
    throw refuse(
      `ambiguous_${what}`,
      `That ${what} is on the edge between ${close.map((f) => f.object.id).join(' and ')}. Pick further inside one of them, or name it by ID.`,
      { point: where, candidates: close.map((f) => ({ id: f.object.id, metres: round(f.metres) })) },
    )
  return first.object
}

function inBox(set: ObjectSet, box: number[]) {
  if (box.length !== 6 || !box.every(Number.isFinite) || [0, 1, 2].some((k) => box[k] > box[k + 3]))
    throw refuse(
      'invalid_box',
      "Give the box as x0,y0,z0,x1,y1,z1 in metres in the scan's own coordinates, lower corner first.",
    )
  const found = set.objects.flatMap((object) => {
    const within = object.triangles.filter((t) => {
      const c = centroid(set, t)
      return [0, 1, 2].every((k) => c[k] >= box[k] && c[k] <= box[k + 3])
    })
    const share = areaSum(set, within) / areaSum(set, object.triangles)
    return within.length ? [{ object, share }] : []
  })
  if (!found.length)
    throw refuse(
      'no_object_there',
      'No object has any surface in that box. List the objects to see where each one is.',
      { box },
    )
  const mostly = found.filter((f) => f.share >= 0.5)
  if (found.length === 1) return found[0].object
  if (mostly.length === 1) return mostly[0].object
  const candidates = (mostly.length ? mostly : found).sort((a, b) => b.share - a.share)
  throw refuse(
    'ambiguous_box',
    `That box holds ${mostly.length ? 'most' : 'parts'} of ${candidates.map((f) => f.object.id).join(', ')}. Make the box tighter around one, or name it by ID.`,
    { box, candidates: candidates.map((f) => ({ id: f.object.id, share: round(f.share, 2) })) },
  )
}

export async function pickObject(set: ObjectSet, scan: Scan, pick: ObjectPick): Promise<RoomObject> {
  if ('id' in pick) {
    const found = set.objects.find((object) => object.id === pick.id)
    if (found) return found
    throw refuse(
      'unknown_object',
      `There is no object called "${pick.id}" in this scan. Use one of ${known(set).join(', ') || 'none, because no object was found'}.`,
      { objects: known(set) },
    )
  }
  if ('box' in pick) return inBox(set, pick.box)
  if ('reference' in pick) {
    const object = fromReference(set, pick.reference)
    await observe(scan, set, object.triangles)
    return object
  }
  if ('point' in pick) return atPoint(set, pick.point, 'point')
  const { frame, x, y } = pick.pixel
  if (![frame, x, y].every(Number.isSafeInteger))
    throw refuse('invalid_argument', 'Give the pixel as whole frame,x,y numbers.')
  const end = await pickEnd(scan, { frame, x, y }, '--pixel')
  return atPoint(set, end.world, 'pixel', end.edge ? end.behindWorld : undefined)
}

const boundsOf = (box: Box) => ({ min: box.slice(0, 3), max: box.slice(3) })
const sizeOf = (box: Box) => [0, 1, 2].map((k) => round(box[k + 3] - box[k]))
const sizes = (object: RoomObject) =>
  (object.plan?.sizes ?? []).map(({ what, metres, low, high, atLeast, atMost, how }) => ({
    what,
    metres,
    low,
    high,
    atLeast,
    ...(atMost ? { atMost } : {}),
    how,
  }))

export function listObjects(set: ObjectSet) {
  return {
    recordingId: set.recordingId,
    units: 'metres' as const,
    up: '+y' as const,
    objects: set.objects.map((object) => ({
      id: object.id,
      kind: object.kind,
      class: object.plan?.class ?? null,
      standing: object.standing,
      on: object.on,
      bounds: boundsOf(object.bounds),
      size: sizeOf(object.bounds),
      sizes: sizes(object).map(({ how, ...size }) => size),
      triangles: object.triangles.length,
    })),
    issues: set.issues,
  }
}

const long = { width: 'wide', depth: 'deep', height: 'high', length: 'long' }
const extent = (box: Box) => {
  const [x, y, z] = sizeOf(box).map((v) => v.toFixed(2))
  return `${x} m along X, ${z} m along Z and ${y} m high`
}

const worded = (m: PlanMeasurement) => spoken(m as Parameters<typeof spoken>[0])

export function briefList(set: ObjectSet) {
  return {
    recordingId: set.recordingId,
    objects: set.objects.map((object) => ({
      id: object.id,
      kind: object.kind,
      ...(object.on ? { on: object.on } : {}),
      say: object.plan?.sizes.length
        ? object.plan.sizes
            .map((m) => {
              const { words, size } = worded(m)
              return `${words} ${size} m ${long[m.what]}`.trim()
            })
            .join(', ')
        : `seen over ${extent(object.bounds)}`,
    })),
    issues: set.issues,
  }
}

export function briefObject(set: ObjectSet, object: RoomObject) {
  const { id, kind, on, carries, bounds, selection, doubt, leftOut, sources } = describeObject(set, object)
  const unsure = [
    ...doubt.reasons.map((reason) => reason.message),
    ...(leftOut?.mayBelong
      ? [
          `${leftOut.mayBelong} surfaces inside or against it are not counted as part of it and may belong to it.`,
        ]
      : []),
  ]
  return {
    recordingId: set.recordingId,
    id,
    kind,
    ...(on ? { on } : {}),
    ...(carries.length ? { carries } : {}),
    sizes: (object.plan?.sizes ?? []).map((m) => {
      const { words, size, range } = worded(m)
      return { id: m.id, say: `${words} ${size} m${range ? `, likely ${range} m` : ''}`.trim() }
    }),
    seen: extent(object.bounds),
    ...bounds,
    ...(selection.inferred.triangles ? { inferredSquareMetres: selection.inferred.squareMetres } : {}),
    ...(unsure.length ? { unsure } : {}),
    ...(leftOut ? { staysWithRoom: leftOut.of } : {}),
    frames: sources.frames?.best.map((frame) => frame.index) ?? [],
  }
}

function split(set: ObjectSet, object: RoomObject) {
  const own = new Set(object.triangles)
  const by = new Map<number, number>()
  for (const t of object.triangles) by.set(set.section[t], (by.get(set.section[t]) ?? 0) + 1)
  const others = new Map<number, Set<string>>(),
    rest = new Map<number, number>()
  for (let t = 0; t < set.total; t++) {
    const s = set.section[t]
    if (!by.has(s) || own.has(t)) continue
    const n = set.owner[t]
    if (n < 0) rest.set(s, (rest.get(s) ?? 0) + 1)
    else {
      const ids = others.get(s) ?? new Set<string>()
      ids.add(set.objects[n].id)
      others.set(s, ids)
    }
  }
  return [...by].map(([section, selected]) => ({
    section,
    selected,
    of: set.faces[section],
    otherObjects: [...(others.get(section) ?? [])],
    unassigned: rest.get(section) ?? 0,
  }))
}

function staying(set: ObjectSet, object: RoomObject) {
  const own = new Set(object.triangles)
  const { base, width, height, depth, yawDegrees } = object.box
  const [u, v] = turned(yawDegrees)
  const spans = [
    [-width / 2, width / 2, (p: XYZ) => along(p, base, u)],
    [0, height, (p: XYZ) => p[1] - base[1]],
    [-depth / 2, depth / 2, (p: XYZ) => along(p, base, v)],
  ] as const
  const ids: number[] = []
  for (let t = 0; t < set.total; t++) {
    if (own.has(t) || Number.isNaN(set.corners[9 * t])) continue
    const p = points(set, t)
    const touching = spans.every(([low, high, measure]) => {
      const at = p.map(measure)
      return Math.max(...at) >= low - settings.touch && Math.min(...at) <= high + settings.touch
    })
    if (touching) ids.push(t)
  }
  if (!ids.length) return null
  const of: Record<string, number> = {}
  for (const t of ids) {
    const name = set.objects[set.owner[t]]?.id ?? classes[set.label[t]] ?? 'unknown'
    of[name] = (of[name] ?? 0) + 1
  }
  return {
    triangles: ids.length,
    squareMetres: round(areaSum(set, ids), 3),
    of,
    mayBelong: ids.filter((t) => set.owner[t] < 0 && !structure.includes(set.label[t])).length,
    message: stays,
    which: runs(ids),
  }
}

export function describeObject(set: ObjectSet, object: RoomObject) {
  const half = (seen: boolean) => {
    const ids = object.triangles.filter((t) => !!set.observed[t] === seen)
    return { triangles: ids.length, squareMetres: round(areaSum(set, ids), 3) }
  }
  const unsure = [...new Set(Object.values(object.doubt).flat())]
  const named = new Map<string, number>()
  for (const t of object.triangles) {
    const name = classes[set.label[t]] ?? 'unknown'
    named.set(name, (named.get(name) ?? 0) + 1)
  }
  const commonest = [...named].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'unknown'
  return {
    recordingId: set.recordingId,
    units: 'metres' as const,
    up: '+y' as const,
    id: object.id,
    kind: object.kind,
    standing: object.standing,
    on: object.on,
    carries: set.objects.filter((other) => other.on === object.id).map((other) => other.id),
    bounds: boundsOf(object.bounds),
    size: sizeOf(object.bounds),
    box: object.box,
    sizes: sizes(object),
    topAboveFloor: object.plan?.top ?? null,
    footprint: object.footprint.length ? object.footprint : null,
    footprintSides: object.plan?.sides ?? null,
    selection: {
      triangles: object.triangles.length,
      squareMetres: round(areaSum(set, object.triangles), 3),
      observed: half(true),
      inferred: half(false),
    },
    doubt: {
      triangles: unsure.length,
      squareMetres: round(areaSum(set, unsure), 3),
      reasons: (Object.keys(doubts) as (keyof typeof doubts)[])
        .filter((code) => object.doubt[code].length)
        .map((code) => ({
          code,
          triangles: object.doubt[code].length,
          message: doubts[code],
          which: runs(object.doubt[code]),
        })),
    },
    leftOut: staying(set, object),
    sources: {
      recordingId: set.recordingId,
      class: object.plan?.class ?? commonest,
      classShare: object.plan?.classShare ?? null,
      sections: split(set, object),
      frames: object.plan?.frames ?? null,
    },
    notes: [
      ...(object.plan
        ? []
        : [
            'This selection is not one the plan makes now, so it has no plan sizes. Bounds are measured on its triangles.',
          ]),
      ...(object.plan && !object.plan.sizes.length
        ? [
            'The plan does not size things that do not stand on the floor. Bounds are measured on its triangles.',
          ]
        : []),
      'Bounds cover only what the mesh holds. A side no camera saw may reach further.',
    ],
    reference: referenceOf(set, object),
  }
}

type Part = {
  name: string
  surface: 'observed' | 'inferred'
  corners: number[]
  closure?: boolean
}

const cornersOf = (set: ObjectSet, ids: number[]) =>
  ids.flatMap((t) => Array.from(set.corners.subarray(9 * t, 9 * t + 9)))

function sidesOf(set: ObjectSet, object: RoomObject, close: boolean) {
  const [u, v] = turned(object.box.yawDegrees)
  const axes: XYZ[] = [
    [-u[0], 0, -u[1]],
    [u[0], 0, u[1]],
    [0, -1, 0],
    [0, 1, 0],
    [-v[0], 0, -v[1]],
    [v[0], 0, v[1]],
  ]
  const facing = axes.map(() => ({ observed: false, inferred: false }))
  for (const t of object.triangles) {
    const n = cross(set, t)
    const size = Math.hypot(...n) || 1
    for (const [k, axis] of axes.entries())
      if ((n[0] * axis[0] + n[1] * axis[1] + n[2] * axis[2]) / size > settings.sideFacing)
        facing[k][set.observed[t] ? 'observed' : 'inferred'] = true
  }
  const { base, width, height, depth } = object.box
  const at = (a: number, b: number, c: number): XYZ => [
    base[0] + (u[0] * a * width) / 2 + (v[0] * c * depth) / 2,
    base[1] + b * height,
    base[2] + (u[1] * a * width) / 2 + (v[1] * c * depth) / 2,
  ]
  const faces = [
    [at(-1, 0, -1), at(-1, 0, 1), at(-1, 1, 1), at(-1, 1, -1)],
    [at(1, 0, 1), at(1, 0, -1), at(1, 1, -1), at(1, 1, 1)],
    [at(-1, 0, -1), at(1, 0, -1), at(1, 0, 1), at(-1, 0, 1)],
    [at(-1, 1, 1), at(1, 1, 1), at(1, 1, -1), at(-1, 1, -1)],
    [at(1, 0, -1), at(-1, 0, -1), at(-1, 1, -1), at(1, 1, -1)],
    [at(-1, 0, 1), at(1, 0, 1), at(1, 1, 1), at(-1, 1, 1)],
  ]
  const added: number[] = []
  const sides = {} as Record<Side, 'observed' | 'inferred' | 'open' | 'closed'>
  for (const [k, name] of sideNames.entries()) {
    const flat = k < 2 ? width : k < 4 ? height : depth
    const has = facing[k].observed ? 'observed' : facing[k].inferred ? 'inferred' : 'open'
    sides[name] = has
    if (has !== 'open' || !close || flat <= 0) continue
    const [a, b, c, d] = faces[k]
    added.push(...a, ...b, ...c, ...a, ...c, ...d)
    sides[name] = 'closed'
  }
  return { sides, added }
}

type Placed = { name: string; origin: XYZ; extras: Record<string, unknown>; parts: Part[] }

function writeGlb(nodes: Placed[], extras: Record<string, unknown>) {
  const chunks: Uint8Array[] = []
  const bufferViews: Record<string, number>[] = []
  const accessors: Record<string, unknown>[] = []
  const meshes: Record<string, unknown>[] = []
  const tree: Record<string, unknown>[] = []
  let length = 0
  const add = (array: Float32Array | Uint32Array, target: number) => {
    chunks.push(new Uint8Array(array.buffer, array.byteOffset, array.byteLength))
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: array.byteLength, target })
    length += array.byteLength
  }
  const mesh = (part: Part, origin: XYZ) => {
    const index = new Map<string, number>()
    const positions: number[] = []
    const indices = new Uint32Array(part.corners.length / 3)
    for (let i = 0; i < part.corners.length; i += 3) {
      const p = [0, 1, 2].map((k) => Math.fround(part.corners[i + k] - origin[k]))
      const key = p.join()
      let at = index.get(key)
      if (at === undefined) {
        at = positions.length / 3
        positions.push(...p)
        index.set(key, at)
      }
      indices[i / 3] = at
    }
    const low = [0, 1, 2].map((k) =>
      positions.reduce((n, v, i) => (i % 3 === k ? Math.min(n, v) : n), Infinity),
    )
    const high = [0, 1, 2].map((k) =>
      positions.reduce((n, v, i) => (i % 3 === k ? Math.max(n, v) : n), -Infinity),
    )
    add(Float32Array.from(positions), 34962)
    accessors.push({
      bufferView: bufferViews.length - 1,
      componentType: 5126,
      type: 'VEC3',
      count: positions.length / 3,
      min: low,
      max: high,
    })
    const POSITION = accessors.length - 1
    add(indices, 34963)
    accessors.push({
      bufferView: bufferViews.length - 1,
      componentType: 5125,
      type: 'SCALAR',
      count: indices.length,
    })
    meshes.push({
      name: part.name,
      primitives: [
        {
          attributes: { POSITION },
          indices: accessors.length - 1,
          material: part.surface === 'observed' ? 0 : 1,
        },
      ],
    })
    return meshes.length - 1
  }
  const roots = nodes.map(({ name, origin, extras, parts }) => {
    const moved = origin.some((v) => v !== 0) ? { translation: origin } : {}
    const top = parts.find((part) => part.name === name)
    const node: Record<string, unknown> = {
      name,
      ...moved,
      ...(top ? { mesh: mesh(top, origin) } : {}),
      extras: { ...extras, kumoSurface: 'observed' },
    }
    const at = tree.push(node) - 1
    const children = parts
      .filter((part) => part !== top)
      .map((part) => {
        const child = {
          name: part.name,
          mesh: mesh(part, origin),
          extras: { ...extras, kumoSurface: part.surface, ...(part.closure ? { kumoClosure: true } : {}) },
        }
        return tree.push(child) - 1
      })
    if (children.length) node.children = children
    return at
  })
  const material = (name: string, colour: number[]) => ({
    name,
    doubleSided: true,
    pbrMetallicRoughness: { baseColorFactor: [...colour, 1], metallicFactor: 0, roughnessFactor: 0.85 },
  })
  const json = {
    asset: { version: '2.0', generator: 'kumo', extras },
    scene: 0,
    scenes: [{ nodes: roots, extras }],
    nodes: tree,
    meshes,
    materials: [material('observed', [0.55, 0.57, 0.53]), material('inferred', [0.9, 0.42, 0.12])],
    buffers: [{ byteLength: length }],
    bufferViews,
    accessors,
  }
  const text = new TextEncoder().encode(JSON.stringify(json))
  const padded = Math.ceil(text.length / 4) * 4
  const output = new Uint8Array(28 + padded + length)
  const header = view(output)
  for (const [i, x] of [0x46546c67, 2, output.length, padded, 0x4e4f534a].entries())
    header.setUint32(i * 4, x, true)
  output.fill(32, 20, 20 + padded)
  output.set(text, 20)
  header.setUint32(20 + padded, length, true)
  header.setUint32(24 + padded, 0x004e4942, true)
  let offset = 28 + padded
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.length
  }
  return output
}

function writeObj(nodes: Placed[], head: string[]) {
  const lines = head.map((line) => `# ${line}`)
  let count = 1
  for (const { parts } of nodes)
    for (const part of parts) {
      lines.push(`o ${part.name.replaceAll(' ', '_')}`)
      for (let i = 0; i < part.corners.length; i += 3)
        lines.push(
          `v ${part.corners
            .slice(i, i + 3)
            .map((v) => round(v, 7))
            .join(' ')}`,
        )
      for (let i = 0; i < part.corners.length / 3; i += 3, count += 3)
        lines.push(`f ${count} ${count + 1} ${count + 2}`)
    }
  return new TextEncoder().encode(`${lines.join('\n')}\n`)
}

const translation = ([x, y, z]: XYZ) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]

export type ExportOptions = {
  format: 'glb' | 'obj'
  at: 'room' | 'base'
  close: boolean
  wholeRoom: boolean
}

export async function exportObject(
  set: ObjectSet,
  scan: Scan,
  object: RoomObject,
  { format, at, close, wholeRoom }: ExportOptions,
) {
  if (wholeRoom && at === 'base')
    throw refuse(
      'invalid_argument',
      'The whole room is exported in room coordinates. Leave out --at base, or export the object on its own.',
    )
  const { base } = object.box
  const shift: XYZ = at === 'base' ? base : [0, 0, 0]
  const moved = (corners: number[]) => corners.map((v, i) => v - shift[i % 3])
  const part = (name: string, surface: Part['surface'], ids: number[]): Part[] =>
    ids.length ? [{ name, surface, corners: moved(cornersOf(set, ids)) }] : []
  const halves = (name: string, ids: number[]) => [
    ...part(
      name,
      'observed',
      ids.filter((t) => set.observed[t]),
    ),
    ...part(
      `${name} inferred`,
      'inferred',
      ids.filter((t) => !set.observed[t]),
    ),
  ]
  const { sides, added } = sidesOf(set, object, close)
  const parts = [
    ...halves(object.id, object.triangles),
    ...(added.length
      ? [
          {
            name: `${object.id} closed sides`,
            surface: 'inferred' as const,
            corners: moved(added),
            closure: true,
          },
        ]
      : []),
  ]
  const originInRoom = base.map((v) => round(v, 6)) as XYZ
  const toRoom = translation(at === 'base' ? originInRoom : [0, 0, 0])
  const shared = {
    kumoRecording: set.recordingId,
    kumoObject: object.id,
    kumoUnits: 'metres',
    kumoUp: '+Y',
    kumoOrigin: at,
    kumoOriginInRoom: originInRoom,
    kumoToRoom: toRoom,
  }
  const nodes: Placed[] = [
    { name: object.id, origin: at === 'room' ? originInRoom : [0, 0, 0], extras: shared, parts },
  ]
  if (wholeRoom) {
    const own = new Set(object.triangles)
    const others: number[] = []
    for (let t = 0; t < set.total; t++) if (!own.has(t) && !Number.isNaN(set.corners[9 * t])) others.push(t)
    await observe(scan, set, others)
    nodes.push({
      name: 'rest of room',
      origin: [0, 0, 0],
      extras: { kumoRecording: set.recordingId, kumoUnits: 'metres', kumoUp: '+Y', kumoWithout: object.id },
      parts: halves('rest of room', others),
    })
  }
  const origin =
    at === 'base'
      ? "The object's own base is at 0,0,0. Apply toRoom to put it back."
      : "Coordinates are the recording's own. Nothing needs moving."
  const axes =
    "Metres. +Y is up and X and Z are the recording's own, so nothing is turned or scaled. North is unknown."
  const bytes =
    format === 'glb'
      ? writeGlb(nodes, shared)
      : writeObj(nodes, [
          'Kumo object export',
          `recording ${set.recordingId}`,
          `object ${object.id}`,
          'units metres',
          `axes ${axes} Import with forward -Z and up +Y.`,
          `origin ${origin}`,
          `origin in room ${originInRoom.join(' ')}`,
          `toRoom column-major ${toRoom.join(' ')}`,
          'objects ending in inferred or closed_sides were not confirmed by a camera',
        ])
  const all = nodes.flatMap((node) => node.parts)
  const left = staying(set, object)
  return {
    bytes,
    manifest: {
      recordingId: set.recordingId,
      object: object.id,
      format,
      units: 'metres' as const,
      up: '+y' as const,
      axes,
      origin: { at, inRoom: originInRoom, meaning: origin },
      toRoom,
      bounds: boundsOf(object.bounds),
      nodes: all.map(({ name, surface, corners, closure }) => {
        const box: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
        for (let i = 0; i < corners.length; i++) {
          const k = i % 3
          box[k] = Math.min(box[k], corners[i] + shift[k])
          box[k + 3] = Math.max(box[k + 3], corners[i] + shift[k])
        }
        return {
          name: format === 'obj' ? name.replaceAll(' ', '_') : name,
          surface,
          ...(closure ? { closure } : {}),
          triangles: corners.length / 9,
          boundsInRoom: boundsOf(box.map((v) => round(v, 6)) as Box),
        }
      }),
      sides,
      doubtfulTriangles: new Set(Object.values(object.doubt).flat()).size,
      leftOut: left && {
        triangles: left.triangles,
        squareMetres: left.squareMetres,
        of: left.of,
        mayBelong: left.mayBelong,
        message: left.message,
      },
      reference: referenceOf(set, object),
    },
  }
}

type Matrix = number[]
const times = (a: Matrix, b: Matrix) =>
  Array.from({ length: 16 }, (_, i) =>
    [0, 1, 2, 3].reduce((n, k) => n + a[4 * k + (i % 4)] * b[4 * Math.floor(i / 4) + k], 0),
  )
const identity = translation([0, 0, 0])
const applied = (m: Matrix, [x, y, z]: number[]): XYZ => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
]

type GltfNode = {
  name?: string
  matrix?: number[]
  translation?: number[]
  rotation?: number[]
  scale?: number[]
  mesh?: number
  children?: number[]
  extras?: Record<string, unknown>
}

function localMatrix({
  matrix,
  translation: t = [0, 0, 0],
  rotation = [0, 0, 0, 1],
  scale = [1, 1, 1],
}: GltfNode) {
  if (matrix) return matrix
  const [x, y, z, w] = rotation
  return [
    (1 - 2 * (y * y + z * z)) * scale[0],
    2 * (x * y + z * w) * scale[0],
    2 * (x * z - y * w) * scale[0],
    0,
    2 * (x * y - z * w) * scale[1],
    (1 - 2 * (x * x + z * z)) * scale[1],
    2 * (y * z + x * w) * scale[1],
    0,
    2 * (x * z + y * w) * scale[2],
    2 * (y * z - x * w) * scale[2],
    (1 - 2 * (x * x + y * y)) * scale[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ]
}

const badLayout = () =>
  refuse('unsupported_layout', 'Save the second layout as a binary glTF (.glb) with the object still in it.')

function readGlb(bytes: Uint8Array) {
  const data = view(bytes)
  if (bytes.length < 20 || data.getUint32(0, true) !== 0x46546c67 || data.getUint32(16, true) !== 0x4e4f534a)
    throw badLayout()
  const length = data.getUint32(12, true)
  try {
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length)))
    const bin = bytes.subarray(28 + length)
    const nodes = (json.nodes ?? []) as GltfNode[]
    const world = new Map<number, Matrix>()
    const walk = (at: number, parent: Matrix) => {
      if (world.has(at)) return
      world.set(at, times(parent, localMatrix(nodes[at])))
      for (const child of nodes[at].children ?? []) walk(child, world.get(at) as Matrix)
    }
    for (const root of json.scenes[json.scene ?? 0].nodes) walk(root, identity)
    let read = 0
    const vertices = (mesh: number): number[][] =>
      json.meshes[mesh].primitives.flatMap((primitive: { attributes: { POSITION: number } }) => {
        const accessor = json.accessors[primitive.attributes.POSITION]
        const slice = json.bufferViews[accessor.bufferView]
        if (accessor.componentType !== 5126 || !slice) throw badLayout()
        read += accessor.count
        if (!(read <= settings.mostLayoutVertices)) throw badLayout()
        const start = (slice.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
        const stride = slice.byteStride ?? 12
        const at = view(bin)
        return Array.from({ length: accessor.count }, (_, i) =>
          [0, 4, 8].map((k) => at.getFloat32(start + i * stride + k, true)),
        )
      })
    return { nodes, world, vertices }
  } catch (e) {
    if (e instanceof Refusal) throw e
    throw badLayout()
  }
}

function compared(expected: number[][], found: number[][]) {
  const size = settings.layoutMatch
  const cell = (p: number[]) => p.map((v) => Math.floor(v / size))
  const index = new Map<string, number[]>()
  for (const [i, p] of expected.entries()) {
    const key = cell(p).join()
    index.set(key, [...(index.get(key) ?? []), i])
  }
  const matched = new Uint8Array(expected.length)
  let stray = false
  for (const p of found) {
    const [x, y, z] = cell(p)
    let hit = false
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const i of index.get([x + dx, y + dy, z + dz].join()) ?? [])
            if (Math.hypot(...expected[i].map((v, k) => v - p[k])) <= size) {
              matched[i] = 1
              hit = true
            }
    if (!hit) stray = true
  }
  return { within: !stray, complete: matched.every(Boolean) }
}

const isShift = (m: unknown): m is Matrix =>
  Array.isArray(m) &&
  m.length === 16 &&
  m.every((v, i) => Number.isFinite(v) && (i >= 12 && i < 15 ? true : v === identity[i]))

function quaternionOf(m: Matrix) {
  const [a, b, c, d, e, f, g, h, i] = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]]
  const w = Math.sqrt(Math.max(0, 1 + a + e + i)) / 2,
    x = Math.sqrt(Math.max(0, 1 + a - e - i)) / 2,
    y = Math.sqrt(Math.max(0, 1 - a + e - i)) / 2,
    z = Math.sqrt(Math.max(0, 1 - a - e + i)) / 2
  const largest = Math.max(w, x, y, z)
  if (largest === w) return [(h - f) / (4 * w), (c - g) / (4 * w), (d - b) / (4 * w), w]
  if (largest === x) return [x, (b + d) / (4 * x), (c + g) / (4 * x), (h - f) / (4 * x)]
  if (largest === y) return [(b + d) / (4 * y), y, (f + h) / (4 * y), (c - g) / (4 * y)]
  return [(c + g) / (4 * z), (f + h) / (4 * z), z, (d - b) / (4 * z)]
}

export function readLayout(set: ObjectSet, object: RoomObject, bytes: Uint8Array) {
  const { nodes, world, vertices } = readGlb(bytes)
  const named = [...world.keys()].filter((n) => nodes[n].name === object.id)
  if (named.length !== 1)
    throw refuse(
      'object_not_in_layout',
      `The layout needs exactly one node called "${object.id}". Export it with ./kumo object export and keep its name.`,
      { nodes: [...world.keys()].map((n) => nodes[n].name ?? null) },
    )
  const [root] = named
  const { kumoRecording: recording, kumoToRoom: toRoom } = nodes[root].extras ?? {}
  if (typeof recording === 'string' && recording !== set.recordingId)
    throw refuse('wrong_recording', 'This layout was exported from another recording.', {
      expected: recording,
      actual: set.recordingId,
    })
  if (typeof recording !== 'string' || !isShift(toRoom))
    throw refuse(
      'layout_without_origin',
      `"${object.id}" has lost the custom properties Kumo wrote, so the layout does not say where its coordinates sit in the room. Save it again with custom properties turned on.`,
    )
  const matrix = times(toRoom, world.get(root) as Matrix)
  const scale = [0, 4, 8].map((k) => Math.hypot(matrix[k], matrix[k + 1], matrix[k + 2]))
  const mirrored =
    matrix[0] * (matrix[5] * matrix[10] - matrix[6] * matrix[9]) -
      matrix[4] * (matrix[1] * matrix[10] - matrix[2] * matrix[9]) +
      matrix[8] * (matrix[1] * matrix[6] - matrix[2] * matrix[5]) <
    0
  if (mirrored || scale.some((s) => !(Math.abs(s - 1) <= 0.001)))
    throw refuse(
      'layout_scaled',
      `"${object.id}" was scaled or mirrored, so it is no longer the observed object. Move and turn it only.`,
      { scale: scale.map((s) => round(s)) },
    )
  const gather = (at: number, to: Matrix, found: number[][] = []) => {
    const { mesh, children, extras, name } = nodes[at]
    if (extras?.kumoClosure || name?.startsWith(`${object.id} closed sides`)) return found
    if (mesh !== undefined) for (const p of vertices(mesh)) found.push(applied(to, p))
    for (const child of children ?? []) gather(child, times(to, localMatrix(nodes[child])), found)
    return found
  }
  const { base } = object.box
  const expected = object.triangles.flatMap((t) => points(set, t).map((p) => p.map((v, k) => v - base[k])))
  const shape = compared(expected, gather(root, identity))
  if (!shape.within || !shape.complete)
    throw refuse(
      'layout_geometry_changed',
      `The shape under "${object.id}" is not the one Kumo exported. Move the node itself without applying its transform to the mesh, and do not edit or add geometry under it.`,
    )
  const rest = [...world.keys()].find(
    (n) => nodes[n].extras?.kumoWithout === object.id || nodes[n].name === 'rest of room',
  )
  if (rest !== undefined) {
    const own = new Set(object.triangles)
    const others: number[][] = []
    for (let t = 0; t < set.total; t++)
      if (!own.has(t) && !Number.isNaN(set.corners[9 * t])) others.push(...points(set, t))
    if (!compared(others, gather(rest, world.get(rest) as Matrix)).within)
      throw refuse(
        'room_moved',
        `The rest of the room is not where the scan has it, so this layout does not show "${object.id}" moving within the room. Move only "${object.id}" and leave "rest of room" as it was exported.`,
      )
  }
  const place = [matrix[12], matrix[13], matrix[14]].map((v) => round(v, 4)) as XYZ
  const rotation = quaternionOf(
    matrix.map((v, i) => (i < 11 && i % 4 < 3 ? v / scale[Math.floor(i / 4)] : v)),
  )
  const metres = Math.hypot(...place.map((v, k) => v - base[k]))
  const degrees = (2 * Math.acos(Math.min(1, Math.abs(rotation[3])))) / radians
  if (metres <= settings.movedMetres && degrees <= settings.turnedDegrees)
    throw refuse(
      'object_not_moved',
      `"${object.id}" is still where it was scanned. Move it in the other tool and save the layout again.`,
    )
  const upright = Math.abs(rotation[0]) < 1e-4 && Math.abs(rotation[2]) < 1e-4
  const yaw = (2 * Math.atan2(rotation[1], rotation[3])) / radians
  const total = ((((object.box.yawDegrees + yaw + 180) % 360) + 360) % 360) - 180
  const [qx, qy, qz, qw] = rotation
  const half = (object.box.yawDegrees * radians) / 2
  const [s, c] = [Math.sin(half), Math.cos(half)]
  const combined = [qx * c - qz * s, qy * c + qw * s, qz * c + qx * s, qw * c - qy * s]
  return {
    object: object.id,
    from: { base, yawDegrees: object.box.yawDegrees },
    to: {
      base: place,
      ...(upright
        ? { yawDegrees: round(total, 3) }
        : { rotation: combined.map((v) => round(v / Math.hypot(...combined), 6)) }),
    },
    movedMetres: round(metres),
    turnedDegrees: round(degrees, 2),
    restOfRoom: rest === undefined ? ('not_in_layout' as const) : ('unmoved' as const),
  }
}

export function movedEquipment(object: RoomObject, layout: ReturnType<typeof readLayout>) {
  const { base: position, ...turn } = layout.to
  const { width, height, depth } = object.box
  const least = (v: number) => Math.max(v, 0.001)
  return {
    id: object.id,
    name: `${object.id} moved`,
    kind: object.kind,
    width: least(width),
    height: least(height),
    depth: least(depth),
    dimensionsFrom: 'measured' as const,
    anchor: 'bottom',
    position,
    ...turn,
    moves: { object: object.id, at: layout.from.base, yawDegrees: layout.from.yawDegrees },
  }
}
