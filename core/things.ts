import type { Scan, XYZ } from './capture.ts'
import { type Camera, project } from './camera.ts'
import { type Inventory, look, type Placed, type Side, type Thing } from './inventory.ts'
import type { Flat } from './plan.ts'
import { Refusal } from './select.ts'
import { chromaGap, lightRatio } from './trace.ts'

const settings = {
  rests: 0.035,
  floor: 0.05,
  touches: 0.025,
  sample: 1200,
  nearest: 3,
  cell: 0.02,
  matchMetres: 0.06,
  sizeFraction: 0.12,
  colour: 0.1,
  light: 1.6,
}

export const tidy = (v: number, places = 3) => Number(v.toFixed(places)) + 0
export const spot = (p: ArrayLike<number>) => [tidy(p[0]), tidy(p[1]), tidy(p[2])] as XYZ
export const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)

export type Size = { metres: number; low: number; high: number | null; say: string }

export function sized(metres: number, error: number, open: boolean, slack = 0): Size {
  const low = Math.max(0, metres - error),
    high = open ? null : metres + error + slack
  const least = Math.floor(metres * 100 + 1e-6) / 100
  return {
    metres: tidy(metres),
    low: tidy(low),
    high: high === null ? null : tidy(high),
    say:
      high === null
        ? `at least ${least.toFixed(2)} m`
        : `${metres.toFixed(2)} m, likely ${low.toFixed(2)} to ${high.toFixed(2)} m`,
  }
}

const axes: Record<'width' | 'height' | 'depth', Side[]> = {
  width: ['left', 'right'],
  height: ['top'],
  depth: ['back', 'front'],
}

export function sizesOf({ box, open, error, slack }: Thing) {
  const of = (key: keyof typeof axes) => {
    const beyond = axes[key].reduce((sum, side) => sum + (slack[side] ?? 0), 0)
    const hidden = axes[key].some((side) => open.includes(side) && slack[side] === undefined)
    return sized(box[key], error, hidden, beyond)
  }
  return { width: of('width'), height: of('height'), depth: of('depth') }
}

export const centreOf = ({ base, height }: Placed): XYZ => [base[0], base[1] + height / 2, base[2]]

const turn = (yaw: number): [Flat, Flat] => {
  const a = (yaw * Math.PI) / 180
  return [
    [Math.cos(a), -Math.sin(a)],
    [Math.sin(a), Math.cos(a)],
  ]
}

export function footprint({ base, width, depth, yawDegrees }: Placed): Flat[] {
  const [u, v] = turn(yawDegrees)
  return [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([a, b]) => [
    base[0] + (a * width * u[0]) / 2 + (b * depth * v[0]) / 2,
    base[2] + (a * width * u[1]) / 2 + (b * depth * v[1]) / 2,
  ])
}

function within({ base, width, depth, yawDegrees }: Placed, [x, z]: Flat, margin = 0.02) {
  const [u, v] = turn(yawDegrees)
  const [dx, dz] = [x - base[0], z - base[2]]
  return (
    Math.abs(dx * u[0] + dz * u[1]) <= width / 2 + margin && Math.abs(dx * v[0] + dz * v[1]) <= depth / 2 + margin
  )
}

export type Support =
  | { on: string; how: 'stands on' | 'hangs on'; gapMetres: number; evidence: string }
  | { on: null; how: 'unknown'; evidence: string }

export function supportOf(inventory: Inventory, k: number): Support {
  const { things, levels, plan } = inventory
  const { box, wall } = things[k]
  const bottom = box.base[1]
  if (wall)
    return { on: wall, how: 'hangs on', gapMetres: 0, evidence: 'It lies flat against that wall, above the floor.' }
  const ground = plan.floors.map((f) => ({ id: f.id, gap: Math.abs(bottom - f.height) })).sort((a, b) => a.gap - b.gap)[0]
  const corners = footprint(box)
  const middle: Flat = [box.base[0], box.base[2]]
  const samples = [middle, ...corners.map((c): Flat => [(c[0] + middle[0]) / 2, (c[1] + middle[1]) / 2])]
  const under = levels
    .filter(({ thing, height }) => {
      if (thing === k || things[thing].wall || Math.abs(bottom - height) > settings.rests) return false
      return samples.filter((s) => within(things[thing].box, s)).length >= 3
    })
    .map(({ thing, height }) => ({ id: things[thing].id, gap: Math.abs(bottom - height) }))
    .sort((a, b) => a.gap - b.gap)[0]
  if (under)
    return {
      on: under.id,
      how: 'stands on',
      gapMetres: tidy(under.gap),
      evidence: `Its lowest point is ${Math.round(under.gap * 100)} cm from the top of ${under.id}, and it stands inside its outline.`,
    }
  if (ground && ground.gap <= settings.floor)
    return {
      on: ground.id,
      how: 'stands on',
      gapMetres: tidy(ground.gap),
      evidence: `Its lowest point is ${Math.round(ground.gap * 100)} cm from the floor.`,
    }
  return { on: null, how: 'unknown', evidence: 'No surface was seen under it, and it is not against a wall.' }
}

const at = (p: Float32Array, i: number): XYZ => [p[3 * i], p[3 * i + 1], p[3 * i + 2]]
const apart = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

export function closest(inventory: Inventory, a: number, b: number) {
  const { things, cloud } = inventory
  const p = cloud.positions
  const pairs = (first: number[], second: number[]) => {
    let best = { metres: Infinity, from: 0, to: 0 }
    for (const i of first)
      for (const j of second) {
        const d = (p[3 * i] - p[3 * j]) ** 2 + (p[3 * i + 1] - p[3 * j + 1]) ** 2 + (p[3 * i + 2] - p[3 * j + 2]) ** 2
        if (d < best.metres) best = { metres: d, from: i, to: j }
      }
    return best
  }
  const thin = (ids: number[]) => {
    const every = Math.max(1, Math.floor(ids.length / settings.sample))
    return ids.filter((_, n) => n % every === 0)
  }
  const [m, n] = [things[a].points, things[b].points]
  const rough = pairs(thin(m), thin(n))
  const near = (ids: number[], to: XYZ) => ids.filter((i) => apart(at(p, i), to) < 0.08)
  const fine = pairs(near(m, at(p, rough.from)), near(n, at(p, rough.to)))
  const best = fine.metres < rough.metres ? fine : rough
  return { metres: Math.sqrt(best.metres), from: at(p, best.from), to: at(p, best.to) }
}

const boxGap = (a: Thing, b: Thing) => {
  const radius = (t: Thing) => Math.hypot(t.box.width, t.box.height, t.box.depth) / 2
  return apart(centreOf(a.box), centreOf(b.box)) - radius(a) - radius(b)
}

export function nearestTo(inventory: Inventory, k: number, most = settings.nearest) {
  const { things } = inventory
  const order = things
    .map((t, i) => ({ i, bound: boxGap(things[k], t) }))
    .filter(({ i }) => i !== k && !things[i].faint)
    .sort((a, b) => a.bound - b.bound)
  const found: { id: string; metres: number }[] = []
  for (const { i, bound } of order) {
    if (found.length >= most && bound > found[most - 1].metres) break
    found.push({ id: things[i].id, metres: tidy(closest(inventory, k, i).metres) })
    found.sort((a, b) => a.metres - b.metres)
  }
  return found.slice(0, most)
}

function facingSide({ box }: Thing, to: XYZ): Side {
  const [u, v] = turn(box.yawDegrees)
  const c = centreOf(box)
  const d = [to[0] - c[0], to[1] - c[1], to[2] - c[2]]
  const reach: [Side, number][] = [
    ['right', (d[0] * u[0] + d[2] * u[1]) / (box.width || 0.01)],
    ['front', (d[0] * v[0] + d[2] * v[1]) / (box.depth || 0.01)],
    ['top', d[1] / (box.height || 0.01)],
  ]
  const [side, amount] = reach.sort((p, q) => Math.abs(q[1]) - Math.abs(p[1]))[0]
  const opposite: Partial<Record<Side, Side>> = { right: 'left', front: 'back', top: 'bottom' }
  return amount >= 0 ? side : (opposite[side] as Side)
}

export async function between(inventory: Inventory, scan: Scan, a: number, b: number) {
  const { things } = inventory
  const { metres, from, to } = closest(inventory, a, b)
  const error = Math.hypot(things[a].error, things[b].error)
  const hidden = [
    { t: things[a], to },
    { t: things[b], to: from },
  ].flatMap(({ t, to }) => (t.open.includes(facingSide(t, to)) ? [t.id] : []))
  const steps = Math.max(1, Math.min(12, Math.floor(metres / 0.04)))
  const probes = Array.from({ length: steps }, (_, i) => {
    const s = (i + 1) / (steps + 1)
    return from.map((v, k) => v + (to[k] - v) * s)
  })
  const seen = metres > 0.08 ? await look(scan, probes) : []
  const clear = seen.filter((s) => s.clear).length
  const low = hidden.length ? 0 : Math.max(0, metres - error)
  const touching = metres <= settings.touches
  return {
    from: things[a].id,
    to: things[b].id,
    metres: tidy(metres),
    low: tidy(low),
    high: tidy(metres + error),
    say: touching
      ? 'touching, or closer than Kumo can tell'
      : hidden.length
        ? `at most ${(metres + error).toFixed(2)} m`
        : `${metres.toFixed(2)} m, likely ${low.toFixed(2)} to ${(metres + error).toFixed(2)} m`,
    touching,
    points: [spot(from), spot(to)],
    space: !seen.length
      ? ('too short to check' as const)
      : clear === seen.length
        ? ('seen empty' as const)
        : ('not all seen' as const),
    ...(hidden.length
      ? { hidden, note: `The side of ${hidden.join(' and ')} that faces the other was not seen, so they may be closer.` }
      : {}),
  }
}

export function inView(inventory: Inventory, camera: Camera, a: number, b: number) {
  const { things, cloud } = inventory
  const p = cloud.positions
  const buffer = (k: number) => {
    const cells = new Map<number, number>()
    let inside = 0,
      across = 0
    for (const i of things[k].points) {
      const q = project(camera, at(p, i))
      if (!q?.inside) continue
      inside++
      across += q.x
      const key = Math.floor(q.x) * 8192 + Math.floor(q.y)
      cells.set(key, Math.min(cells.get(key) ?? Infinity, q.depth))
    }
    return { cells, share: inside / things[k].points.length, x: across / (inside || 1) }
  }
  const [m, n] = [buffer(a), buffer(b)]
  const depths = ({ cells }: typeof m) => [...cells.values()].sort((x, y) => x - y)
  const middle = (all: number[]) => all[all.length >> 1] ?? null
  let shared = 0,
    first = 0
  for (const [key, d] of m.cells) {
    const other = n.cells.get(key)
    if (other === undefined || Math.abs(other - d) < 0.02) continue
    shared++
    if (d < other) first++
  }
  const [near, far] = [middle(depths(m)), middle(depths(n))]
  const out = [m.share < 0.05 ? things[a].id : null, n.share < 0.05 ? things[b].id : null].filter((v) => v !== null)
  if (out.length || near === null || far === null)
    return { from: things[a].id, to: things[b].id, order: 'unknown' as const, evidence: `${out.join(' and ')} is outside this view.` }
  const leads = shared > 3 ? first > shared / 2 : near < far
  const [ahead, behind] = leads ? [a, b] : [b, a]
  const covered = shared / Math.max(1, (leads ? n : m).cells.size)
  const level = Math.abs(near - far) < 0.05 && shared <= 3
  return {
    from: things[a].id,
    to: things[b].id,
    order: level ? ('level' as const) : ('ordered' as const),
    ...(level ? {} : { inFront: things[ahead].id, behind: things[behind].id }),
    covers: tidy(covered, 2),
    leftmost: m.x < n.x ? things[a].id : things[b].id,
    depthMetres: { [things[a].id]: tidy(near, 2), [things[b].id]: tidy(far, 2) },
    evidence: level
      ? 'They are equally far from the camera and neither covers the other.'
      : `${things[ahead].id} is nearer the camera${covered > 0.02 ? ` and lies over about ${Math.round(covered * 100)}% of the seen part of ${things[behind].id}` : ', beside it and not over it'}.`,
  }
}
