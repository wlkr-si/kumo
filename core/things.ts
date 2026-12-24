import type { Scan, XYZ } from './capture.ts'
import { type Camera, project } from './camera.ts'
import { type Inventory, look, type Look, type Placed, type Side, type Thing } from './inventory.ts'
import type { Applied, Naming } from './corrections.ts'
import { seenIn } from './trace.ts'
import { toStored, uprightSize, uprightTurn } from './upright.ts'
import { unproject } from './capture.ts'
import type { Flat } from './plan.ts'
import { Refusal } from './select.ts'
import { chromaGap, evenly, lightRatio, Near, type Room, spaced } from './trace.ts'

const settings = {
  rests: 0.035,
  floor: 0.05,
  reaches: 0.5,
  touches: 0.025,
  sample: 1200,
  nearest: 3,
  cell: 0.02,
  matchMetres: 0.06,
  sizeFraction: 0.12,
  colour: 0.1,
  light: 1.6,
  around: 0.09,
  beyond: 0.035,
  beside: 0.06,
  portReach: 0.035,
  disc: 0.05,
  face: 4,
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
      high !== null && low === 0
        ? `up to ${high.toFixed(2)} m`
        : high === null
          ? `at least ${least.toFixed(2)} m`
          : `${metres.toFixed(2)} m, likely ${low.toFixed(2)} to ${high.toFixed(2)} m`,
  }
}

const axes: Record<'width' | 'height' | 'depth', Side[]> = {
  width: ['left', 'right'],
  height: ['top', 'bottom'],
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
    Math.abs(dx * u[0] + dz * u[1]) <= width / 2 + margin &&
    Math.abs(dx * v[0] + dz * v[1]) <= depth / 2 + margin
  )
}

export type Support =
  | {
      on: string
      how: 'stands on' | 'hangs on'
      known: 'seen' | 'worked out'
      gapMetres: number
      evidence: string
    }
  | { on: null; how: 'unknown'; evidence: string }

function touchesWall({ box }: Thing, { from, to, facing }: Inventory['plan']['walls'][number]) {
  const long = Math.hypot(to.at[0] - from.at[0], to.at[1] - from.at[1])
  return footprint(box).some(([x, z]) => {
    const off = (x - from.at[0]) * facing[0] + (z - from.at[1]) * facing[1]
    const along = Math.abs((z - from.at[1]) * facing[0] - (x - from.at[0]) * facing[1])
    return Math.abs(off) < 0.08 && along < long + 0.1
  })
}

export function supportOf(inventory: Inventory, k: number): Support {
  const { things, levels, plan, spare } = inventory
  const { box, wall, standing, under: below, slack } = things[k]
  const bottom = box.base[1]
  if (wall)
    return {
      on: wall,
      how: 'hangs on',
      known: 'seen',
      gapMetres: 0,
      evidence: 'It lies flat against that wall, above the floor.',
    }
  const ground = plan.floors
    .map((f) => ({ id: f.id, gap: Math.abs(bottom - f.height) }))
    .sort((a, b) => a.gap - b.gap)[0]
  const corners = footprint(box)
  const middle: Flat = [box.base[0], box.base[2]]
  const samples = [middle, ...corners.map((c): Flat => [(c[0] + middle[0]) / 2, (c[1] + middle[1]) / 2])]
  const under = levels
    .filter(({ thing, height }) => {
      if (thing === k || things[thing].wall || Math.abs(bottom - height) > settings.rests + spare / 2)
        return false
      return samples.filter((s) => within(things[thing].box, s)).length >= 3
    })
    .map(({ thing, height }) => ({ id: things[thing].id, gap: Math.abs(bottom - height) }))
    .sort((a, b) => a.gap - b.gap)[0]
  if (under)
    return {
      on: under.id,
      how: 'stands on',
      known: 'seen',
      gapMetres: tidy(under.gap),
      evidence: `Its lowest point is ${Math.round(under.gap * 100)} cm from the top of ${under.id}, and it stands inside its outline.`,
    }
  if (ground && ground.gap <= settings.floor + spare)
    return {
      on: ground.id,
      how: 'stands on',
      known: 'seen',
      gapMetres: tidy(ground.gap),
      evidence: `Its lowest point is ${Math.round(ground.gap * 100)} cm from the floor.`,
    }
  if (ground && ground.gap === below.gap && (standing || below.filled) && ground.gap <= settings.reaches)
    return {
      on: ground.id,
      how: 'stands on',
      known: 'worked out',
      gapMetres: tidy(ground.gap),
      evidence: `Worked out, not seen: what was seen of it stops ${Math.round(ground.gap * 100)} cm above the floor, and ${below.filled ? 'other parts under it reach down to the floor' : 'nothing was seen between, and the plan or the phone says it is something that stands on the floor'}.`,
    }
  const [side] = Object.entries(slack).filter(([, gap]) => gap <= settings.floor)
  const back = side && plan.walls.find((w) => touchesWall(things[k], w))
  if (back && ground && ground.gap > settings.reaches)
    return {
      on: back.id,
      how: 'hangs on',
      known: 'worked out',
      gapMetres: tidy(side[1]),
      evidence: 'Worked out, not seen: nothing was seen under it, and its back is at that wall.',
    }
  return { on: null, how: 'unknown', evidence: 'No surface was seen under it, and it is not against a wall.' }
}

const at = (p: Float32Array, i: number): XYZ => [p[3 * i], p[3 * i + 1], p[3 * i + 2]]
const apart = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  const [x, y, z] = [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
  return Math.sqrt(x * x + y * y + z * z)
}

export function closest(inventory: Inventory, a: number, b: number) {
  const { things, cloud } = inventory
  const p = cloud.positions
  const pairs = (first: number[], second: number[]) => {
    let best = { metres: Infinity, from: 0, to: 0 }
    for (const i of first)
      for (const j of second) {
        const d =
          (p[3 * i] - p[3 * j]) ** 2 + (p[3 * i + 1] - p[3 * j + 1]) ** 2 + (p[3 * i + 2] - p[3 * j + 2]) ** 2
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
      ? {
          hidden,
          note: `The side of ${hidden.join(' and ')} that faces the other was not seen, so they may be closer.`,
        }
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
  const out = [m.share < 0.05 ? things[a].id : null, n.share < 0.05 ? things[b].id : null].filter(
    (v) => v !== null,
  )
  if (out.length || near === null || far === null)
    return {
      from: things[a].id,
      to: things[b].id,
      order: 'unknown' as const,
      evidence: `${out.join(' and ')} is outside this view.`,
    }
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

export function roomOf(inventory: Inventory): Room {
  const { cloud, owned, things, whose } = inventory
  const { positions: p, normals: n } = cloud
  let grid: Near | null = null
  const all = () => {
    if (grid) return grid
    grid = new Near(settings.around)
    for (let i = 0; i < p.length / 3; i++) grid.add(p.subarray(3 * i, 3 * i + 3), i)
    return grid
  }
  const solid = (q: XYZ, colour: ArrayLike<number>) => {
    let faces = 0,
      strands = 0
    for (const i of all().around(q)) {
      if (apart(at(p, i), q) > settings.disc) continue
      const c = cloud.colors.subarray(3 * i, 3 * i + 3)
      if (chromaGap(c, colour) > 0.13 || lightRatio(c, colour) > 1.8) continue
      if (n[3 * i] || n[3 * i + 1] || n[3 * i + 2]) faces++
      else strands++
    }
    return faces >= settings.face && faces > 1.5 * strands
  }
  const bodies = new Map<number, boolean>()
  const hasBody = (k: number) => {
    let body = bodies.get(k)
    if (body === undefined) {
      const some = evenly(things[k].points, 80)
      const full = some.filter((i) => solid(at(p, i), cloud.colors.subarray(3 * i, 3 * i + 3)))
      body = full.length > 0.6 * some.length
      bodies.set(k, body)
    }
    return body
  }
  return {
    whose,
    solid,
    partOfFace: (q, colour) => {
      const k = whose(q)
      if (k < 0) return false
      const tint = things[k].colour
      return chromaGap(tint, colour) < 0.13 && lightRatio(tint, colour) < 3 && hasBody(k)
    },
    name: (k) => (k >= 0 ? things[k].id : k === -1 ? null : 'the floor or a wall'),
    meets: (k, q, way) => {
      let found = 0,
        against = 0
      for (const i of all().around(q)) {
        if (owned[i] !== k || apart(at(p, i), q) > settings.portReach) continue
        const long = Math.hypot(n[3 * i], n[3 * i + 1], n[3 * i + 2])
        if (!long) continue
        found++
        if ((n[3 * i] * way[0] + n[3 * i + 1] * way[1] + n[3 * i + 2] * way[2]) / long < -0.5) against++
      }
      return against >= 3 && against > 0.4 * found
    },
    furniture: (k) => k >= 0 && ['table', 'seat'].includes(things[k].kind),
    touches: (k, q) => {
      for (const i of all().around(q))
        if (owned[i] === k && apart(at(p, i), q) < settings.touches) return true
      return false
    },
    nearest: (k, q) => {
      let best: { to: XYZ | null; away: number } = { to: null, away: settings.beside }
      for (const i of all().around(q)) {
        const away = owned[i] === k ? apart(at(p, i), q) : Infinity
        if (away < best.away) best = { to: at(p, i), away }
      }
      return best.to
    },
    near: (q) => {
      let best = { k: -1, away: settings.beside }
      for (const i of all().around(q)) {
        const away = owned[i] >= 0 ? apart(at(p, i), q) : Infinity
        if (away < best.away) best = { k: owned[i], away }
      }
      return best.k
    },
    wider: (line, colour) => {
      const along = spaced(line, 0.02)
      const own = new Near(settings.around)
      for (const [i, q] of along.entries()) own.add(q, i)
      const outside = (i: number) => {
        const q = at(p, i)
        for (const k of own.around(q)) if (apart(along[k], q) < settings.beyond) return false
        return true
      }
      const wide = along.filter((q) => {
        let found = 0
        for (const i of all().around(q)) {
          if (apart(at(p, i), q) > settings.around) continue
          const c = cloud.colors.subarray(3 * i, 3 * i + 3)
          if (chromaGap(c, colour) < 0.08 && lightRatio(c, colour) < 1.7 && outside(i)) found++
          if (found > 3) return true
        }
        return false
      })
      return wide.length / along.length
    },
  }
}

export type Named = Inventory & { names: Map<string, Naming> } & Partial<
    Pick<Applied, 'rejected' | 'detached'>
  >

export const called = ({ names }: Named, id: string) => names.get(id)?.name ?? id

export const worded = (inventory: Named, text: string) =>
  text.replace(/\b(thing|table|seat|door)-\d+[ab]*\b/g, (id) => called(inventory, id))

export function indexOf({ things, names }: Named, query: string) {
  const own = things.findIndex((t) => t.id === query)
  if (own >= 0) return own
  const wanted = query.normalize('NFC').trim().toLowerCase()
  const named = things.flatMap((t, k) => (names.get(t.id)?.name.toLowerCase() === wanted ? [k] : []))
  if (named.length === 1) return named[0]
  const merged = things.find((t) => t.from.includes(query))
  throw refuse(
    named.length ? 'ambiguous_thing' : 'unknown_thing',
    named.length
      ? `${named.length} things are called "${query}": ${named.map((k) => things[k].id).join(', ')}. Use an ID.`
      : merged
        ? `"${query}" is now part of ${merged.id}. Use that ID.`
        : `There is no "${query}" in this room. List the things to see their IDs.`,
    {
      things: things.filter((t) => !t.faint).map((t) => ({ id: t.id, name: names.get(t.id)?.name ?? null })),
    },
  )
}

const kindWords: Record<string, string> = { table: 'table', seat: 'seat' }

export function described(inventory: Named, k: number) {
  const t = inventory.things[k]
  const size = sizesOf(t)
  const named = inventory.names.get(t.id)
  const support = supportOf(inventory, k)
  return {
    id: t.id,
    ...(named ? { name: named.name, ...(named.what ? { what: named.what } : {}), namedBy: named.by } : {}),
    phoneCalledIt: kindWords[t.kind] ?? null,
    plan: t.plan,
    ...(t.from.length > 1 || t.from[0] !== t.id ? { madeFrom: t.from } : {}),
    colours: t.colours,
    centre: spot(centreOf(t.box)),
    yawDegrees: tidy(t.box.yawDegrees, 1),
    size,
    hiddenSides: t.open,
    support,
    ...(t.overlaps.length ? { mayBeOneWith: t.overlaps } : {}),
    nearest: nearestTo(inventory, k),
    confidence: t.confidence,
    ...(t.why.length ? { why: t.why } : {}),
    seen: {
      photographs: t.frames.length,
      first: t.frames[0] ?? null,
      last: t.frames.at(-1) ?? null,
      spreadDegrees: t.spread,
    },
    photographs: t.views,
  }
}

export function brief(inventory: Named, k: number) {
  const d = described(inventory, k)
  const { width, height, depth } = d.size
  return {
    id: d.id,
    ...(d.name ? { name: d.name, ...(d.what ? { what: d.what } : {}) } : {}),
    ...(d.phoneCalledIt ? { phoneCalledIt: d.phoneCalledIt } : {}),
    looks: d.colours
      .slice(0, 2)
      .map((c) => c.name)
      .join(' and '),
    say: `${width.say} wide; ${height.say} tall; ${depth.say} deep`,
    centre: d.centre,
    where: d.support.on
      ? `${d.support.how} ${called(inventory, d.support.on)}${d.support.known === 'seen' ? '' : ' (worked out, not seen)'}`
      : 'unknown: nothing was seen under it',
    ...(d.mayBeOneWith ? { mayBeOneWith: d.mayBeOneWith } : {}),
    nearest: d.nearest.slice(0, 2).map((n) => `${called(inventory, n.id)}, ${n.metres.toFixed(2)} m`),
    sure: d.confidence,
    photographs: d.photographs.map(({ frame, box }) => ({ frame, box })),
  }
}

export async function whichAt(inventory: Named, scan: Scan, pick: { frame: number; x: number; y: number }) {
  const f = scan.frames[pick.frame]
  if (!f)
    throw refuse(
      'frame_out_of_range',
      `There is no frame ${pick.frame}. This scan has frames 0 to ${scan.frames.length - 1}.`,
    )
  const upright = uprightTurn(scan, pick.frame)
  const [width, height] = uprightSize(f, upright)
  if (!(pick.x >= 0 && pick.y >= 0 && pick.x < width && pick.y < height))
    throw refuse(
      'outside_image',
      `Pixel ${pick.x},${pick.y} is outside the ${width}×${height} upright picture of frame ${pick.frame}.`,
      { width, height },
    )
  const [sx, sy] = toStored(f, upright, [pick.x, pick.y])
  const [x, y] = [Math.round((sx * f.width) / f.imageWidth), Math.round((sy * f.height) / f.imageHeight)]
  const seen = await seenIn(scan, f)
  const votes = new Map<number, number>()
  let point: XYZ | null = null
  for (let v = y - 2; v <= y + 2; v++)
    for (let u = x - 2; u <= x + 2; u++) {
      const i = v * f.width + u
      if (u < 0 || v < 0 || u >= f.width || v >= f.height || !seen.z[i]) continue
      const q = unproject(f, u, v, seen.z[i])
      const own = u === x && v === y
      if (own) point = q
      const k = inventory.whose(q)
      votes.set(k, (votes.get(k) ?? 0) + (own ? 4 : 1))
    }
  if (!point)
    throw new Refusal(
      'missing_depth',
      'There is no usable depth at that pixel. Pick a nearby one.',
      'unavailable',
      { pick },
    )
  const things = [...votes].filter(([k]) => k >= 0).sort((a, b) => b[1] - a[1])
  if (!things.length)
    throw refuse(
      'no_thing_there',
      votes.get(-2)
        ? 'That pixel is on the floor, a wall or a surface Kumo does not list by itself.'
        : 'Nothing listed is at that pixel. It may be too small, or a cable. Use trace for a cable.',
      { point: spot(point) },
    )
  const total = [...votes.values()].reduce((sum, n) => sum + n, 0)
  const [first, second] = things
  const sure = !second || first[1] > 2 * second[1]
  return {
    point: spot(point),
    match: sure ? inventory.things[first[0]].id : null,
    decidedBy: 'position' as const,
    alternatives: (sure ? things.slice(0, 1) : things).map(([k, n]) => ({
      id: inventory.things[k].id,
      ...(inventory.names.has(inventory.things[k].id)
        ? { name: called(inventory, inventory.things[k].id) }
        : {}),
      shareAround: tidy(n / total, 2),
    })),
    ...(sure ? {} : { note: 'The pixel is on the edge between these. Pick further inside one of them.' }),
  }
}

export type Relation = (point: XYZ) => { at: XYZ; uncertaintyMetres: number | null }

function alikeness(a: Thing, b: Thing) {
  const flat = ({ width, depth }: Placed) => [Math.min(width, depth), Math.max(width, depth)]
  const [p, q] = [
    [...flat(a.box), a.box.height],
    [...flat(b.box), b.box.height],
  ]
  const spare = a.error + b.error + 0.01
  const partly = a.open.length > 0 || b.open.length > 0
  const off = p.map((v, k) => Math.abs(v - q[k]))
  const size = off.every((d, k) => d <= spare + 0.05 * p[k])
    ? 'same'
    : partly && smaller(a, b, spare)
      ? 'may be the same'
      : 'different'
  const colour =
    chromaGap(a.colour, b.colour) < settings.colour && lightRatio(a.colour, b.colour) < settings.light
      ? 'alike'
      : 'different'
  return { size, colour, sizeOffMetres: tidy(Math.max(...off)) } as const
}

function smaller(a: Thing, b: Thing, spare: number) {
  const dims = ({ box }: Thing) => [box.width, box.depth, box.height].sort((x, y) => x - y)
  const [first, second] = [a, b].map((t) => Math.max(...dims(t)) * dims(t)[1])
  const [part, whole] = first < second ? [a, b] : [b, a]
  return part.open.length > 0 && dims(part).every((v, k) => v <= dims(whole)[k] + spare)
}

const seenShare = (seen: Look[]) => {
  const checked = seen.filter((s) => s.frames)
  const clear = checked.filter((s) => s.clear > 0).length
  const full = checked.filter((s) => !s.clear && s.surface > 0).length
  const hidden = checked.length - clear - full
  if (checked.length < 0.3 * seen.length) return 'outside the later photographs' as const
  if (clear > 0.6 * checked.length) return 'seen empty' as const
  if (hidden > 0.5 * checked.length) return 'hidden' as const
  return 'something is there' as const
}

const inside = ({ box }: Thing): XYZ[] => {
  const [u, v] = turn(box.yawDegrees)
  const out: XYZ[] = []
  for (const a of [-0.35, 0, 0.35])
    for (const b of [-0.35, 0, 0.35])
      for (const h of [0.2, 0.5, 0.85])
        out.push([
          box.base[0] + a * box.width * u[0] + b * box.depth * v[0],
          box.base[1] + h * box.height,
          box.base[2] + a * box.width * u[1] + b * box.depth * v[1],
        ])
  return out
}

export type Match = {
  later: string
  status: 'same' | 'moved' | 'uncertain' | 'not listed before'
  earlier: string | null
  movedMetres?: number
  evidence: string
  alternatives: { id: string; offMetres: number; size: string; colour: string; against: string | null }[]
}

export async function matched(
  before: { inventory: Named; scan: Scan },
  after: { inventory: Named; scan: Scan },
  toBefore: Relation,
  toAfter: Relation,
) {
  const [old, now] = [before.inventory, after.inventory]
  const [was, is] = [old.things, now.things]
  const barred = (a: Thing, b: Thing) =>
    [
      ...(now.rejected ?? []).map((r) => ({ ...r, own: b.id, away: a.id, to: old.recordingId })),
      ...(old.rejected ?? []).map((r) => ({ ...r, own: a.id, away: b.id, to: now.recordingId })),
    ].some((r) => r.recordingId === r.to && r.thing === r.own && r.other === r.away)
  const placed = is.map((t) => toBefore(centreOf(t.box)))
  const pairs = is.map((b, n) =>
    was.flatMap((a, k) => {
      if (a.faint) return []
      const off = apart(centreOf(a.box), placed[n].at)
      const like = alikeness(a, b)
      const partial =
        Math.hypot(a.box.width - b.box.width, a.box.height - b.box.height, a.box.depth - b.box.depth) / 2
      const allowed =
        settings.matchMetres +
        (placed[n].uncertaintyMetres ?? 0) +
        (like.size === 'may be the same' ? partial : 0)
      return [{ k, off, like, here: off <= allowed && like.size !== 'different', barred: barred(a, b) }]
    }),
  )
  const sole = pairs.map((all, n) => {
    const here = all.filter((p) => p.here && !p.barred)
    return !is[n].faint && here.length === 1 && here[0].like.colour === 'alike' ? here[0].k : -1
  })
  const claimed = new Map<number, number>()
  for (const [n, k] of sole.entries())
    if (k >= 0 && sole.filter((other) => other === k).length === 1) claimed.set(k, n)
  const openTo = pairs.map((all, n) =>
    is[n].faint || all.some((p) => p.here && !p.barred)
      ? []
      : all.filter(
          (p) => p.like.size !== 'different' && p.like.colour === 'alike' && !claimed.has(p.k) && !p.barred,
        ),
  )
  const rivals = (k: number, n: number) =>
    openTo.flatMap((open, other) => (other !== n && open.some((p) => p.k === k) ? [is[other].id] : []))
  const matches: Match[] = []
  for (const [n, b] of is.entries()) {
    if (b.faint) continue
    const list = (all: (typeof pairs)[number]) =>
      all.map(({ k, off, like, barred }) => ({
        id: was[k].id,
        offMetres: tidy(off),
        size: like.size,
        colour: like.colour,
        against: barred
          ? 'This match was rejected earlier.'
          : claimed.has(k) && claimed.get(k) !== n
            ? `The earlier ${was[k].id} is still at its own place: it is ${is[claimed.get(k) as number].id} in the later scan.`
            : null,
      }))
    const here = pairs[n].filter((p) => p.here && !p.barred)
    if (sole[n] >= 0 && claimed.get(sole[n]) === n) {
      const [{ k, off, like }] = here
      matches.push({
        later: b.id,
        status: 'same',
        earlier: was[k].id,
        evidence: `At the same place to ${Math.round(off * 100)} cm, with ${like.size === 'same' ? 'the same size' : 'a size that fits what was seen'} and alike colour.`,
        alternatives: [],
      })
      continue
    }
    if (here.length) {
      matches.push({
        later: b.id,
        status: 'uncertain',
        earlier: null,
        evidence:
          sole[n] >= 0
            ? `${sole.flatMap((k, m) => (k === sole[n] ? [is[m].id] : [])).join(' and ')} all fit the place of the earlier ${was[sole[n]].id}, and only one of them can be it.`
            : here.length > 1
              ? 'More than one earlier thing fits this place.'
              : 'It stands at that place and fits the size, but its colour differs. It may have been replaced, or the light changed.',
        alternatives: list(here),
      })
      continue
    }
    const alike = pairs[n].filter((p) => p.like.size !== 'different' && p.like.colour === 'alike')
    const open = openTo[n]
    const refused = alike.filter((p) => claimed.has(p.k) || p.barred)
    const checks = await Promise.all(
      open.map(async (p) => ({
        ...p,
        place: seenShare(
          await look(
            after.scan,
            inside(was[p.k]).map((q) => toAfter(q).at),
          ),
        ),
      })),
    )
    const free = checks.filter((p) => p.place === 'seen empty' && p.like.size === 'same')
    const others = open.length === 1 ? rivals(open[0].k, n) : []
    if (others.length) {
      matches.push({
        later: b.id,
        status: 'uncertain',
        earlier: null,
        evidence: `It is ambiguous: ${[b.id, ...others].join(' and ')} fit the one earlier ${was[open[0].k].id} equally well, and at most one of them can be it.`,
        alternatives: list([...open, ...refused]),
      })
      continue
    }
    if (free.length === 1 && open.length === 1) {
      const [{ k, off }] = free
      matches.push({
        later: b.id,
        status: 'moved',
        earlier: was[k].id,
        movedMetres: tidy(off),
        evidence: `The only unmatched thing of this size and colour stood ${off.toFixed(2)} m away, and the later scan saw that place empty. An identical one swapped in would look the same.`,
        alternatives: list(refused),
      })
      continue
    }
    if (open.length) {
      matches.push({
        later: b.id,
        status: 'uncertain',
        earlier: null,
        evidence: `It looks like ${open.map((p) => was[p.k].id).join(' and ')}, but looks alone do not decide it: ${checks.map((p) => `the old place of ${was[p.k].id} is ${p.place}`).join(', ')}.`,
        alternatives: list([...open, ...refused]),
      })
      continue
    }
    const place = seenShare(
      await look(
        before.scan,
        inside(b).map((q) => toBefore(q).at),
      ),
    )
    matches.push({
      later: b.id,
      status: 'not listed before',
      earlier: null,
      evidence:
        place === 'seen empty'
          ? 'The earlier scan saw this place empty.'
          : 'The earlier scan did not see this place empty, so it may have been there already.',
      alternatives: list(refused),
    })
  }
  const taken = new Set(matches.flatMap((m) => (m.earlier ? [m.earlier] : [])))
  const maybe = new Set(matches.flatMap((m) => m.alternatives.filter((a) => !a.against).map((a) => a.id)))
  const rest = was.filter((t) => !t.faint && !taken.has(t.id))
  const missing = await Promise.all(
    rest.map(async (t) => {
      const place = seenShare(
        await look(
          after.scan,
          inside(t).map((q) => toAfter(q).at),
        ),
      )
      return {
        earlier: t.id,
        status:
          place === 'seen empty'
            ? ('no longer there' as const)
            : place === 'something is there'
              ? ('unclear' as const)
              : ('not seen' as const),
        evidence:
          place === 'seen empty'
            ? 'The later scan saw its place empty.'
            : place === 'hidden'
              ? 'Something was in front of its place in every later photograph that looks there. It may still be there.'
              : place === 'something is there'
                ? 'Something is at its place, but it was not recognised.'
                : 'No later photograph looks at its place. It may still be there.',
        ...(maybe.has(t.id)
          ? { maybe: matches.filter((m) => m.alternatives.some((a) => a.id === t.id)).map((m) => m.later) }
          : {}),
      }
    }),
  )
  return { matches, missing }
}

export function requireMatch(result: Awaited<ReturnType<typeof matched>>, earlier: string, later: string) {
  const match = result.matches.find((m) => m.later === later)
  if (match?.earlier === earlier) return match
  const against = match?.alternatives.find((a) => a.id === earlier)
  throw refuse(
    'match_refused',
    `The later ${later} is not matched to the earlier ${earlier}. ${against?.against ?? ''} ${match?.earlier ? `The later ${later} is ${match.status === 'moved' ? 'the moved' : 'the same as the'} earlier ${match.earlier}. ${match.evidence}` : (match?.evidence ?? '')} Looking alike is not enough.`.replace(
      /\s+/g,
      ' ',
    ),
    { match: match ?? null },
  )
}
