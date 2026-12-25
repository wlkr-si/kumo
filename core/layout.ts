import type { Scan, XYZ } from './capture.ts'
import { type ObjectSet, objectsOf, planOf, type RoomObject } from './object.ts'
import type { Flat, ObservedPlan } from './plan.ts'
import {
  complete,
  dimensionsFrom,
  missingSides,
  type Product,
  readSpecification,
  readWhere,
  type SideName,
  type Specification,
  type Where,
} from './product.ts'
import { type Document, type Equipment, proposalLimits, type Rests } from './proposal.ts'
import { type OpenedScan, Refusal } from './recording.ts'

export type Room = { opened: OpenedScan; scan: Scan; set: ObjectSet; plan: ObservedPlan; ground: XYZ[] }
export type Wanted = { id: string; product?: unknown; object?: string; where: unknown }
export type LayoutInput = { takeOut?: string[]; place?: Wanted[] }
export type Gap = { id: string; name: string; missing: SideName[]; spec: Specification; where: Where }
export type Arranged = { document: Document; gaps: Gap[] }

const settings = { wallReach: 0.45, parallel: 0.95, onWall: 0.05, sliver: 0.02 }
const radians = Math.PI / 180
const tidy = (v: number) => Math.round(v * 1e4) / 1e4 + 0
const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)
const invalid = (message: string) => refuse('invalid_layout', message)

export const axesOf = (yaw: number): { right: Flat; front: Flat } => {
  const a = yaw * radians
  return { right: [Math.cos(a), -Math.sin(a)], front: [Math.sin(a), Math.cos(a)] }
}
const flatDot = (a: Flat, b: Flat) => a[0] * b[0] + a[1] * b[1]
const step = (p: Flat, d: Flat, t: number): Flat => [p[0] + d[0] * t, p[1] + d[1] * t]

const rooms = new WeakMap<Scan, Promise<Room>>()

export function roomFor(opened: OpenedScan, scan: Scan) {
  let room = rooms.get(scan)
  if (!room) {
    room = readRoom(opened, scan)
    rooms.set(scan, room)
    room.catch(() => rooms.delete(scan))
  }
  return room
}

async function readRoom(opened: OpenedScan, scan: Scan): Promise<Room> {
  const set = await objectsOf(opened, scan)
  const plan = await planOf(opened, scan)
  const levels = plan.floors.map((f) => f.height)
  const ground: XYZ[] = []
  const { corners: c } = set
  for (let t = 0; t < set.total; t++) {
    if (set.owner[t] >= 0 || (set.label[t] !== 2 && set.label[t] !== 0)) continue
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = c.subarray(9 * t, 9 * t + 9)
    if (Number.isNaN(ax)) continue
    if (!levels.some((y) => [ay, by, cy].every((v) => Math.abs(v - y) < 0.05))) continue
    const n = Math.max(
      1,
      Math.min(80, Math.ceil(Math.max(Math.hypot(bx - ax, bz - az), Math.hypot(cx - ax, cz - az)) / 0.15)),
    )
    for (let i = 0; i < n; i++)
      for (let j = 0; i + j < n; j++) {
        const u = (i + 1 / 3) / n,
          v = (j + 1 / 3) / n
        ground.push([
          ax + (bx - ax) * u + (cx - ax) * v,
          ay + (by - ay) * u + (cy - ay) * v,
          az + (bz - az) * u + (cz - az) * v,
        ])
      }
  }
  return { opened, scan, set, plan, ground }
}

export function floorAt({ plan, ground }: Room, [x, z]: Flat, reach: number) {
  const near = ground.filter((p) => Math.hypot(p[0] - x, p[2] - z) <= reach).map((p) => p[1])
  if (near.length >= 8) {
    near.sort((a, b) => a - b)
    return near[near.length >> 1]
  }
  if (plan.heights.floor === null)
    throw new Refusal(
      'missing_floor',
      'No floor was seen in this scan, so nothing can be stood on it. Scan the room again with the floor in view.',
      'unavailable',
    )
  return plan.heights.floor
}

export function findObject({ set }: Room, id: string): RoomObject {
  const found = set.objects.find((object) => object.id === id)
  if (found) return found
  throw refuse(
    'unknown_object',
    `There is no object called "${id}" in this scan. Use one of ${set.objects.map((o) => o.id).join(', ') || 'none, because no object was found'}.`,
    { objects: set.objects.map((o) => o.id) },
  )
}

type Wall = ObservedPlan['walls'][number]

function wallCalled({ plan }: Room, id: string): Wall {
  const found = plan.walls.find((wall) => wall.id === id)
  if (found) return found
  throw refuse(
    'unknown_wall',
    `There is no wall called "${id}" in this scan. Use one of ${plan.walls.map((w) => w.id).join(', ') || 'none, because no wall was found'}.`,
    { walls: plan.walls.map((w) => ({ id: w.id, from: w.from.at, to: w.to.at })) },
  )
}

const yawFacing = ([x, z]: Flat) => tidy(Math.atan2(x, z) / radians)

function towardCameras({ scan }: Room, from: Flat): Flat {
  const n = Math.max(1, scan.frames.length)
  const mean = scan.frames.reduce((m, { pose }): Flat => [m[0] + pose[12] / n, m[1] + pose[14] / n], [
    0, 0,
  ] as Flat)
  return [mean[0] - from[0], mean[1] - from[1]]
}

export function wallBehind(room: Room, object: RoomObject) {
  const { base, width, depth, yawDegrees } = object.box
  const { right, front } = axesOf(yawDegrees)
  const middle: Flat = [base[0], base[2]]
  let best: { wall: Wall; gap: number; yaw: number } | null = null
  for (const wall of room.plan.walls) {
    const long = Math.hypot(wall.to.at[0] - wall.from.at[0], wall.to.at[1] - wall.from.at[1])
    if (!long) continue
    const run: Flat = [(wall.to.at[0] - wall.from.at[0]) / long, (wall.to.at[1] - wall.from.at[1]) / long]
    const f = wall.facing as Flat
    const [across, along] = [Math.abs(flatDot(right, f)), Math.abs(flatDot(front, f))]
    if (Math.max(across, along) < settings.parallel) continue
    const off = flatDot([middle[0] - wall.from.at[0], middle[1] - wall.from.at[1]], f)
    const at = flatDot([middle[0] - wall.from.at[0], middle[1] - wall.from.at[1]], run)
    const gap = off - (along > across ? depth : width) / 2
    if (off < 0 || gap > settings.wallReach || at < 0 || at > long) continue
    const long_side = along > across ? width >= depth : depth >= width
    const cost = gap + (long_side ? 0 : 0.3)
    if (!best || cost < best.gap) best = { wall, gap: cost, yaw: yawFacing(f) }
  }
  return best?.wall ?? null
}

type Size = { width: number; height: number; depth: number }
type Spot = { position: XYZ; yawDegrees: number; rests: Rests }

function againstWall(room: Room, wall: Wall, item: Size, where: Where, near: Flat | null): Spot {
  const [a, b] = [wall.from.at as Flat, wall.to.at as Flat]
  const long = Math.hypot(b[0] - a[0], b[1] - a[1])
  const run: Flat = [(b[0] - a[0]) / long, (b[1] - a[1]) / long]
  const facing = wall.facing as Flat
  const yawDegrees = yawFacing(facing)
  const { right } = axesOf(yawDegrees)
  const rests: Rests = where.gap ? {} : { back: wall.id }
  let along: number
  if (where.flush) {
    const forward = flatDot(run, right) > 0
    const start = (where.flush === 'left') === forward
    const end = start ? wall.from : wall.to
    if (end.is !== 'corner')
      throw refuse(
        'no_corner_there',
        `The ${where.flush} end of ${wall.id} is not a corner that was seen, so nothing can be set flush in it. Give near or along.`,
      )
    along = start ? item.width / 2 : long - item.width / 2
    if ('with' in end && typeof end.with === 'string') rests[where.flush] = end.with
  } else if (where.along !== undefined) along = where.along
  else along = flatDot([(near as Flat)[0] - a[0], (near as Flat)[1] - a[1]], run)
  if (along < 0 || along > long)
    throw refuse(
      'place_off_wall',
      `That place is ${tidy(along < 0 ? -along : along - long)} m past the end of ${wall.id}, which was seen for ${tidy(long)} m. Choose a place along it.`,
    )
  const on = step(a, run, along)
  const middle = step(on, facing, (where.gap ?? 0) + item.depth / 2)
  const floor = floorAt(room, middle, Math.max(item.width, item.depth) / 2 + 0.3)
  if (!where.height) rests.bottom = 'floor'
  return { position: [middle[0], floor + (where.height ?? 0), middle[1]], yawDegrees, rests }
}

type Target = { base: XYZ; yaw: number; size: Size; wall: string | null }

function spotFor(room: Room, item: Size, where: Where, placed: Map<string, Equipment>): Spot {
  const target = (id: string): Target => {
    const e = placed.get(id)
    if (e)
      return {
        base: e.position.at,
        yaw: e.yawDegrees ?? 0,
        size: e,
        wall: e.rests?.back ?? e.where?.wall ?? null,
      }
    if (!room.set.objects.some((o) => o.id === id))
      throw refuse(
        'unknown_item',
        `Nothing called "${id}" has been placed before this item, and no scanned object has that ID. List items in the order they rest on each other.`,
      )
    const { box } = findObject(room, id)
    const wall = wallBehind(room, findObject(room, id))
    const yaw = wall ? yawFacing(wall.facing as Flat) : box.yawDegrees
    const turned = Math.abs(flatDot(axesOf(yaw).right, axesOf(box.yawDegrees).right)) < 0.7
    const size = {
      width: turned ? box.depth : box.width,
      depth: turned ? box.width : box.depth,
      height: box.height,
    }
    return { base: box.base, yaw, size, wall: wall?.id ?? null }
  }
  if (where.instead) {
    const object = findObject(room, where.instead)
    const wall = wallBehind(room, object)
    const middle: Flat = [object.box.base[0], object.box.base[2]]
    if (wall) return againstWall(room, wall, item, where, middle)
    const away = towardCameras(room, middle)
    const turns = [0, 90, 180, 270].map((t) => object.box.yawDegrees + t)
    const sideways = (t: number) => (t % 180 ? object.box.depth : object.box.width)
    const yawDegrees = [0, 90, 180, 270]
      .map((t, i) => ({
        yaw: turns[i],
        fit:
          flatDot(axesOf(turns[i]).front, away) / (Math.hypot(...away) || 1) +
          (sideways(t) >= sideways(t + 90) ? 1 : 0),
      }))
      .sort((a, b) => b.fit - a.fit)[0].yaw
    const floor = floorAt(room, middle, Math.max(item.width, item.depth) / 2 + 0.3)
    return {
      position: [middle[0], floor + (where.height ?? 0), middle[1]],
      yawDegrees: tidy(where.yawDegrees ?? yawDegrees),
      rests: where.height ? {} : { bottom: 'floor' },
    }
  }
  if (where.wall) return againstWall(room, wallCalled(room, where.wall), item, where, where.near ?? null)
  if (where.at) {
    const floor = floorAt(room, where.at, Math.max(item.width, item.depth) / 2 + 0.3)
    return {
      position: [where.at[0], floor + (where.height ?? 0), where.at[1]],
      yawDegrees: tidy(where.yawDegrees ?? 0),
      rests: where.height ? {} : { bottom: 'floor' },
    }
  }
  const id = (where.above ?? where.under) as string
  const t = target(id)
  const { front } = axesOf(t.yaw)
  if (where.under) {
    const gap = where.gap ?? 0
    return {
      position: [t.base[0], t.base[1] - gap - item.height, t.base[2]],
      yawDegrees: t.yaw,
      rests: gap ? {} : { top: id },
    }
  }
  if (where.gap === undefined)
    throw invalid(
      `Give gap for what goes above "${id}": metres between the top of "${id}" and its underside, or 0 to stand on it.`,
    )
  const up = t.base[1] + t.size.height + where.gap
  if (where.gap && t.wall) {
    const wall = wallCalled(room, t.wall)
    const spot = againstWall(room, wall, item, { height: where.gap }, [t.base[0], t.base[2]])
    return { ...spot, position: [spot.position[0], up, spot.position[2]] }
  }
  const middle = step([t.base[0], t.base[2]], front, (item.depth - t.size.depth) / 2)
  return {
    position: [middle[0], up, middle[1]],
    yawDegrees: t.yaw,
    rests: where.gap ? {} : { bottom: id },
  }
}

function shifted(spot: Spot, { right = 0, front = 0, up = 0 }: NonNullable<Where['shift']>): Spot {
  const axes = axesOf(spot.yawDegrees)
  const [x, z] = step(step([spot.position[0], spot.position[2]], axes.right, right), axes.front, front)
  const { back, left, right: beside, bottom, top } = spot.rests
  return {
    ...spot,
    position: [x, spot.position[1] + up, z],
    rests: {
      ...(back && !front ? { back } : {}),
      ...(left && !right ? { left } : {}),
      ...(beside && !right ? { right: beside } : {}),
      ...(bottom && !up ? { bottom } : {}),
      ...(top && !up ? { top } : {}),
    },
  }
}

const identifier = (value: unknown) => {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value))
    throw invalid('Give every placed item an id of letters, numbers, dots, dashes or underscores, up to 64.')
  return value
}

export function arrange(
  room: Room,
  { takeOut = [], place = [] }: LayoutInput,
  products: Record<string, unknown>,
): Arranged {
  if (!Array.isArray(place) || !place.length || place.length > 50)
    throw invalid(
      'Give place as a list of 1 to 50 items, each with an id, a product or an object, and where.',
    )
  if (!Array.isArray(takeOut) || !takeOut.every((id) => typeof id === 'string'))
    throw invalid('Give takeOut as a list of object IDs.')
  const placed = new Map<string, Equipment>()
  const gaps: Gap[] = []
  const out = new Set(takeOut)
  const moved = new Set(place.flatMap((item) => (item?.object ? [item.object] : [])))
  for (const [n, entry] of place.entries()) {
    const extra = Object.keys(entry ?? {}).find((key) => !['id', 'product', 'object', 'where'].includes(key))
    if (extra !== undefined)
      throw invalid(
        `Placed item ${n + 1} has an unknown field "${extra}". Use id, product or object, and where.`,
      )
    const id = identifier(entry?.id)
    if (placed.has(id)) throw invalid(`"${id}" is placed twice. Give each item its own id.`)
    const where = readWhere(entry.where, `The place of "${id}"`)
    if ((entry.product === undefined) === (entry.object === undefined))
      throw invalid(
        `"${id}" needs either a product or an object: an object is a thing already in the room that moves.`,
      )
    let spec: Specification | null = null
    let size: Size
    let own: Partial<Equipment>
    if (entry.object !== undefined) {
      const object = findObject(room, entry.object)
      const { box } = object
      const wall = wallBehind(room, object)
      const turned =
        wall &&
        Math.abs(flatDot(axesOf(yawFacing(wall.facing as Flat)).right, axesOf(box.yawDegrees).right)) < 0.7
      size = {
        width: Math.max(0.001, turned ? box.depth : box.width),
        height: Math.max(0.001, box.height),
        depth: Math.max(0.001, turned ? box.width : box.depth),
      }
      own = {
        name: `${object.id} moved`,
        kind: object.kind,
        dimensionsFrom: 'measured',
        moves: { object: object.id, at: box.base, yawDegrees: box.yawDegrees },
      }
    } else {
      const given = typeof entry.product === 'string' ? products[entry.product] : entry.product
      if (given === undefined)
        throw refuse(
          'unknown_product',
          `"${id}" uses the product "${entry.product}", which is not in products. It has ${Object.keys(products).join(', ') || 'none'}.`,
        )
      spec =
        'complete' in (given as object) ? (given as { complete: Product }).complete : readSpecification(given)
      const missing = missingSides(spec)
      if (missing.length) gaps.push({ id, name: spec.name, missing, spec, where })
      const metres = (side: SideName) => spec?.size[side]?.metres ?? settings.sliver
      size = { width: metres('width'), height: metres('height'), depth: metres('depth') }
      const product = missing.length ? null : complete(spec)
      own = {
        name: spec.name,
        kind: spec.kind,
        dimensionsFrom: product ? dimensionsFrom(product) : 'assumed',
        ...(product ? { product } : {}),
      }
    }
    if (where.instead && !moved.has(where.instead)) out.add(where.instead)
    const start = spotFor(room, size, where, placed)
    const { position, yawDegrees, rests } = where.shift ? shifted(start, where.shift) : start
    placed.set(id, {
      id,
      ...size,
      anchor: 'bottom',
      position: { at: position.map(tidy) as XYZ, status: 'assumed' },
      yawDegrees: tidy(((((yawDegrees + 180) % 360) + 360) % 360) - 180),
      ...own,
      where,
      rests,
    } as Equipment)
    if (gaps.length) break
  }
  const document: Document = {
    equipment: [...placed.values()],
    points: [],
    paths: [],
    ...(out.size
      ? { takeOut: [...out].map((object) => ({ object, at: findObject(room, object).box.base })) }
      : {}),
  }
  if (document.equipment.length > proposalLimits.items) throw invalid('That is too many items.')
  return { document, gaps }
}

export type Change = {
  id: string
  remove?: boolean
  size?: Record<string, unknown>
  where?: Record<string, unknown>
  product?: unknown
  object?: string
} & Record<string, unknown>
const productKeys = [
  'name',
  'source',
  'colour',
  'material',
  'light',
  'seated',
  'clearUnder',
  'inUse',
  'parts',
  'unit',
]
const starts = ['instead', 'wall', 'above', 'under', 'at']

function lengthAgain({ given, from, words }: { given: string; from: string; words?: string }) {
  return { value: given, ...(words ? { words } : {}), ...(from === 'assumed' ? { assumed: true } : {}) }
}

function unread(product: Product): Record<string, unknown> {
  const { size, clearUnder, inUse, parts, ...rest } = product
  const inMetres = (v: number) => (v === 0 ? 0 : `${v} m`)
  return {
    ...rest,
    size: Object.fromEntries(Object.entries(size).map(([side, l]) => [side, lengthAgain(l)])),
    ...(clearUnder
      ? { clearUnder: Object.fromEntries(Object.entries(clearUnder).map(([k, l]) => [k, lengthAgain(l)])) }
      : {}),
    ...(inUse ? { inUse: { front: lengthAgain(inUse.front) } } : {}),
    ...(parts.length
      ? {
          parts: parts.map(({ at, size, from, ...part }) => ({
            ...part,
            at: at.map(inMetres),
            size: size.map(inMetres),
            ...(from === 'assumed' ? { assumed: true } : {}),
          })),
        }
      : {}),
  }
}

export function changed(document: Document, changes: Change[], takeOut?: string[]): LayoutInput {
  if (!Array.isArray(changes) || !changes.length || changes.length > 50)
    throw invalid('Give change as a list of 1 to 50 entries, each with the id of an item and what to change.')
  const place = document.equipment.map(
    (e): Wanted => ({
      id: e.id,
      ...(e.moves
        ? { object: e.moves.object }
        : { product: e.product ? { complete: e.product } : undefined }),
      where: e.where,
    }),
  )
  for (const change of changes) {
    const { id, remove, size, where, product, object, ...looks } = change ?? {}
    const at = place.findIndex((item) => item.id === id)
    if (product !== undefined || object !== undefined) {
      const item = {
        id,
        ...(object === undefined ? { product } : { object }),
        where: where ?? place[at]?.where,
      }
      if (at < 0) place.push(item)
      else place[at] = item
      continue
    }
    const e = document.equipment.find((item) => item.id === id)
    if (at < 0 || !e)
      throw refuse(
        'unknown_item',
        `There is no "${id}" in this layout. It holds ${place.map((p) => p.id).join(', ')}. To add something, give its product and where.`,
      )
    if (remove) {
      place.splice(at, 1)
      continue
    }
    if (!e.where)
      throw refuse(
        'not_a_layout',
        `"${id}" was not placed as a product, so there is nothing to work its place out from. Change it with ./kumo proposal revise.`,
      )
    const extra = Object.keys(looks).find((key) => !productKeys.includes(key))
    if (extra !== undefined)
      throw invalid(
        `The change to "${id}" has an unknown field "${extra}". Use size, where, remove, product, or ${productKeys.join(', ')}.`,
      )
    if (where) place[at].where = starts.some((key) => key in where) ? where : { ...e.where, ...where }
    if (!size && !Object.keys(looks).length) continue
    if (!e.product)
      throw invalid(
        `"${id}" is a thing already in the room, so its size and looks cannot change. Move it with where.`,
      )
    const before = unread(e.product)
    const { source: _, invented: __, ...plain } = before
    place[at].product = {
      ...(size ? { ...plain, name: `${e.product.name.replace(/ \(resized\)$/, '')} (resized)` } : before),
      ...(size ? stretched(e.product, size, looks.unit) : {}),
      ...looks,
      size: { ...(before.size as object), ...size },
    }
  }
  const removed = new Set(changes.flatMap(({ id, remove }) => (remove ? [id] : [])))
  for (const { id, where } of place) {
    const { above, under } = (where ?? {}) as Where
    const holder = above ?? under
    if (holder && removed.has(holder))
      throw refuse(
        'holds_something',
        `"${id}" is placed from "${holder}", so "${holder}" cannot be removed on its own. Remove "${id}" too, or give it another where in the same change.`,
      )
  }
  return { place, takeOut: takeOut ?? (document.takeOut ?? []).map((t) => t.object) }
}

function stretched({ name, size, parts }: Product, sizes: Record<string, unknown>, unit: unknown) {
  if (!parts.length) return {}
  const probe = readSpecification({
    name,
    kind: 'size',
    size: sizes,
    ...(unit === undefined ? {} : { unit }),
  })
  const [w, h, d] = (['width', 'height', 'depth'] as const).map((s) => [
    size[s].metres,
    probe.size[s]?.metres ?? size[s].metres,
  ])
  return {
    parts: parts.map((part) => {
      const at = [...part.at],
        long = [...part.size]
      for (const [k, [from, to]] of [w, h, d].entries()) {
        const [low, high] = [part.at[k], from - part.at[k] - part.size[k]]
        const spans = part.size[k] > from / 2
        if (spans) long[k] = Math.max(0.003, part.size[k] + to - from)
        else if (high < low) at[k] = Math.max(0, part.at[k] + to - from)
      }
      const inMetres = (v: number) => (v < 0.003 ? 0 : `${tidy(v)} m`)
      return {
        name: part.name,
        at: at.map(inMetres),
        size: long.map((v) => `${tidy(v)} m`),
        assumed: true,
        ...(part.colour ? { colour: part.colour } : {}),
      }
    }),
  }
}
