import { lookAt, type PerspectiveCamera, project } from './camera.ts'
import { photo, type XYZ } from './capture.ts'
import { type Drawing, dimension, type Mark, type Point, textWidth } from './drawing.ts'
import { lettering } from './overlaylabels.ts'
import {
  finish,
  type Key,
  onPlan,
  type Proposed,
  proposedInk,
  scaleOf,
  sheet,
  subject,
} from './drawoverlay.ts'
import { ink } from './drawplan.ts'
import { type Fit, takenAway } from './fit.ts'
import { axesOf, type Room } from './layout.ts'
import { bodyOf, type Bounds, eachSample, freedBy, Hash, insideBox, structureOf } from './leftover.ts'
import type { OrientedBox, RoomObject } from './object.ts'
import {
  chooseFrame,
  chooseView,
  geometryOfLook,
  type Item,
  requireOutside,
  sightFrom,
  sizedTo,
  type Trace,
  traceAll,
  uprightCamera,
} from './overlay.ts'
import { type Document, geometryOf } from './proposal.ts'
import { sampleReference } from './recording.ts'
import { depthMap, type Geometry, openView, type Render } from './render.ts'
import { Refusal } from './select.ts'

export const fitPictures = ['before', 'after', 'plan', 'photograph'] as const
export type FitPicture = (typeof fitPictures)[number]
export type Layout = { proposed: Omit<Proposed, 'geometry'>; document: Document; fit: Fit }
export type Drawn = {
  shows: FitPicture
  nth: number | null
  layout: string | null
  revision?: number
  kind: 'drawn' | 'rendered' | 'photograph'
  say: string
  drawing: Drawing
  rendered?: Render
  frame?: number
  more: Record<string, unknown>
}
type Box = ReturnType<typeof geometryOf>['boxes'][number]
type Taken = ReturnType<typeof clearing>

const settings = {
  height: 860,
  fov: [50, 75],
  back: 1.5,
  fill: 0.72,
  mostlyHidden: 0.2,
  plain: '#ecd9e2',
  moved: '#cdc6ba',
  glowMetres: 0.42,
  glow: 0.72,
  above: 0.12,
  clear: {
    step: 0.025,
    cell: 0.05,
    outline: 0.04,
    wall: 0.04,
    offWall: 0.08,
    edge: 0.06,
    above: 0.8,
    underTop: 0.12,
    leg: 0.14,
    panel: 0.09,
    floor: 0.14,
  },
}
const sun: XYZ = [0.35, 0.8, 0.49]
const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))

export function shapesOf(document: Document) {
  const { boxes } = geometryOf(document)
  return boxes.map((box, n) => {
    const whole: Item = { type: 'equipment', id: box.id, name: box.name, box }
    const pieces = (box.parts ?? [box]).map((part) => ({ ...box, ...part, name: box.name }) as Box)
    const colours = (box.parts ?? [null]).map(
      (part) =>
        part?.colour ??
        box.light ??
        box.colour ??
        (document.equipment[n].moves ? settings.moved : settings.plain),
    )
    return { whole, pieces, colours, light: box.light ?? null, box }
  })
}
export type Shape = ReturnType<typeof shapesOf>[number]

const partItems = (shapes: Shape[]) =>
  shapes.flatMap(({ pieces }): Item[] =>
    pieces.map((box) => ({ type: 'equipment', id: box.id, name: box.name, box })),
  )

export function paint<P extends Pick<Render, 'rgba' | 'depth'>>(
  picture: P,
  camera: PerspectiveCamera,
  shapes: Shape[],
  cutY: number | null,
): P {
  const { width, height, pose: m, intrinsics } = camera
  const [fx, fy, cx, cy] = intrinsics
  const rgba = picture.rgba.slice(),
    depth = picture.depth.slice()
  const eye = [m[12], m[13], m[14]]
  for (const { pieces, colours, light } of shapes)
    for (const [n, box] of pieces.entries()) {
      const axes = [0, 4, 8].map((k) => box.pose.slice(k, k + 3))
      const half = [box.width / 2, box.height / 2, box.depth / 2]
      const from = axes.map((axis) =>
        dot(
          axis,
          eye.map((v, k) => v - box.centre[k]),
        ),
      )
      const seen = box.corners.map((p) => project(camera, p))
      const inside = seen.flatMap((p) => (p ? [p] : []))
      const [x0, x1, y0, y1] =
        inside.length < 8
          ? [0, width - 1, 0, height - 1]
          : [
              Math.max(0, Math.floor(Math.min(...inside.map((p) => p.x)))),
              Math.min(width - 1, Math.ceil(Math.max(...inside.map((p) => p.x)))),
              Math.max(0, Math.floor(Math.min(...inside.map((p) => p.y)))),
              Math.min(height - 1, Math.ceil(Math.max(...inside.map((p) => p.y)))),
            ]
      const colour = rgb(colours[n])
      const ray = [0, 0, 0]
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++) {
          const rx = (x - cx) / fx,
            ry = (cy - y) / fy
          ray[0] = m[0] * rx + m[4] * ry - m[8]
          ray[1] = m[1] * rx + m[5] * ry - m[9]
          ray[2] = m[2] * rx + m[6] * ry - m[10]
          let enter = camera.near,
            leave = Infinity,
            face = 0
          for (let k = 0; k < 3; k++) {
            const along = dot(axes[k], ray)
            const step = Math.abs(along) < 1e-9 ? 1e-9 : along
            const a = (-half[k] - from[k]) / step,
              b = (half[k] - from[k]) / step
            if (Math.min(a, b) > enter) {
              enter = Math.min(a, b)
              face = (k + 1) * (step > 0 ? -1 : 1)
            }
            leave = Math.min(leave, Math.max(a, b))
          }
          const at = y * width + x
          if (!(leave > enter) || !face || enter > depth[at] + 0.004) continue
          if (cutY !== null && eye[1] + enter * ray[1] > cutY) continue
          const normal = axes[Math.abs(face) - 1].map((v) => v * Math.sign(face))
          const bright = light ? 1 : 0.6 + 0.42 * Math.max(0, dot(normal, sun))
          depth[at] = enter
          for (let k = 0; k < 3; k++) rgba[4 * at + k] = Math.min(255, colour[k] * bright)
        }
    }
  for (const { light, box } of shapes) {
    if (!light) continue
    const tint = rgb(light)
    const longest = [box.width, box.height, box.depth].indexOf(Math.max(box.width, box.height, box.depth))
    const axis = box.pose.slice(4 * longest, 4 * longest + 3)
    const reach = Math.max(box.width, box.height, box.depth) / 2
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const at = y * width + x
        const d = depth[at]
        if (!(d < Infinity)) continue
        const rx = (x - cx) / fx,
          ry = (cy - y) / fy
        const px = eye[0] + d * (m[0] * rx + m[4] * ry - m[8]) - box.centre[0],
          py = eye[1] + d * (m[1] * rx + m[5] * ry - m[9]) - box.centre[1],
          pz = eye[2] + d * (m[2] * rx + m[6] * ry - m[10]) - box.centre[2]
        const along = Math.min(reach, Math.max(-reach, px * axis[0] + py * axis[1] + pz * axis[2]))
        const away = Math.hypot(px - axis[0] * along, py - axis[1] * along, pz - axis[2] * along)
        if (away > 3 * settings.glowMetres) continue
        const shade = Math.max(settings.above, Math.min(1, 1 - (py - box.height / 2) / 0.2))
        const share = settings.glow * shade * Math.exp(-((away / settings.glowMetres) ** 2))
        if (share < 0.01) continue
        for (let k = 0; k < 3; k++) {
          const own = rgba[4 * at + k]
          const lit = (own * tint[k]) / 255
          rgba[4 * at + k] = own * (1 - share) + share * (0.55 * lit + 0.45 * tint[k])
        }
      }
  }
  return { ...picture, rgba, depth }
}

function standsUnder(room: Room, o: RoomObject, level: number) {
  const { clear } = settings
  const { set } = room
  const { box, bounds: b } = o
  if (o.kind !== 'table') {
    const body = bodyOf(room, o)
    return (p: XYZ, normal: XYZ) => {
      const found = body?.of(p, normal)
      if (!body || !found || p[1] > level) return false
      return (
        found.part === 'beside' ||
        (found.part === 'below' && body.lumps[found.lump].low - box.base[1] < clear.floor)
      )
    }
  }
  const structure = structureOf(room)
  const { right, front } = axesOf(box.yawDegrees)
  const flat = (p: XYZ) => {
    const [x, z] = [p[0] - box.base[0], p[2] - box.base[2]]
    return [x * right[0] + z * right[1], x * front[0] + z * front[1]]
  }
  const at = (p: XYZ) =>
    flat(p)
      .map((v) => Math.floor(v / clear.cell))
      .join()
  const below = level - clear.underTop
  const mine = set.objects.indexOf(o)
  const layers = [new Map<string, number[][]>(), new Map<string, number[][]>()]
  eachSample(
    room,
    { low: [b[0] - 0.05, b[1] - 0.1, b[2] - 0.05], high: [b[3] + 0.05, below, b[5] + 0.05] },
    clear.step,
    (p, normal, t) => {
      const owned = set.owner[t] === mine
      if ((!owned && set.owner[t] >= 0) || !insideBox({ ...box, height: 9 }, p, clear.outline)) return
      if (structure.isFloor(p, normal) || structure.wallNear(p, clear.wall, normal)) return
      const cells = layers[owned ? 0 : 1]
      const one = [...flat(p), p[1]]
      const list = cells.get(at(p))
      if (list) list.push(one)
      else cells.set(at(p), [one])
    },
  )
  const stays = new Set<string>()
  for (const cells of layers) {
    const seen = new Set<string>()
    for (const start of cells.keys()) {
      if (seen.has(start)) continue
      seen.add(start)
      const group = [start]
      for (const key of group) {
        const [i, j] = key.split(',').map(Number)
        for (const next of [-1, 0, 1].flatMap((a) => [-1, 0, 1].map((c) => `${i + a},${j + c}`)))
          if (cells.has(next) && !seen.has(next)) {
            seen.add(next)
            group.push(next)
          }
      }
      const low = [Infinity, Infinity, Infinity],
        high = [-Infinity, -Infinity, -Infinity]
      for (const key of group)
        for (const one of cells.get(key) ?? [])
          for (let k = 0; k < 3; k++) {
            low[k] = Math.min(low[k], one[k])
            high[k] = Math.max(high[k], one[k])
          }
      const spread = [high[0] - low[0], high[1] - low[1]]
      const near = [box.width / 2, box.depth / 2].some(
        (half, k) => half - Math.min(Math.abs(low[k]), Math.abs(high[k])) < clear.leg && low[k] * high[k] > 0,
      )
      const part = Math.min(...spread) <= clear.panel && (Math.max(...spread) <= clear.leg || near)
      if (part || low[2] - box.base[1] >= clear.floor) continue
      const tall = (key: string) => (cells.get(key) ?? []).some((one) => one[2] > below - clear.cell)
      const mostly = group.filter(tall).length > group.length / 2
      for (const key of group) {
        const [x, z] = key.split(',').map((v) => (Number(v) + 0.5) * clear.cell)
        const corner = box.width / 2 - Math.abs(x) < clear.leg && box.depth / 2 - Math.abs(z) < clear.leg
        if (mostly || !corner || !tall(key)) stays.add(key)
      }
    }
  }
  return (p: XYZ) => p[1] < below + 0.02 && stays.has(at(p))
}

export function clearing(room: Room, document: Document) {
  const { clear } = settings
  const { set } = room
  const counted = takenAway(room, document)
  const freed = freedBy(room, document)
  const roots = set.objects.filter((o) => freed.ids.has(o.id))
  const mains = roots.map((o) => {
    const whole = o.box.base[1] + o.box.height
    const level =
      o.kind === 'table' && o.plan?.top
        ? Math.min(whole, o.box.base[1] + o.plan.top)
        : (bodyOf(room, o)?.level ?? whole)
    const height = Math.max(level + clear.above, whole) - o.box.base[1]
    return { o, level, box: { ...o.box, height }, stays: standsUnder(room, o, level) }
  })
  const structure = structureOf(room)
  const carried = set.objects.filter((o) => {
    if (freed.with.includes(o.id)) return true
    const under = !freed.ids.has(o.id) && !o.standing && mains.find((main) => main.o.id === o.on)
    if (!under || o.box.base[1] > under.level + clear.above / 2) return false
    return boxCorners(o.box).every((p) => !structure.wallNear(p, clear.offWall))
  })
  const out = [...roots, ...carried]
  const chairs = set.objects.filter((o) => o.kind === 'seat' && !out.includes(o))
  const seated = (p: XYZ, t: number) => set.label[t] === 5 || chairs.some((o) => insideBox(o.box, p, 0.03))
  const hash = new Hash(clear.cell)
  const gone: boolean[] = []
  const standing = new Map<string, number[]>()
  const reached: string[] = []
  const place = (p: XYZ) => p.map((v) => Math.floor(v / clear.cell)).join()
  const regions = [
    ...mains.map(({ o, box }) => ({ bounds: o.bounds, top: box.base[1] + box.height })),
    ...carried.map((o) => ({ bounds: o.bounds, top: o.bounds[4] })),
  ].map(
    ({ bounds: b, top }): Bounds => ({
      low: [b[0] - 0.1, b[1] - 0.1, b[2] - 0.1],
      high: [b[3] + 0.1, Math.max(top, b[4]) + 0.1, b[5] + 0.1],
    }),
  )
  for (const region of regions)
    eachSample(room, region, clear.step, (p, normal, t) => {
      const holder = set.owner[t] < 0 ? null : set.objects[set.owner[t]]
      const own = mains.find(({ o }) => o === holder)
      const main = own ?? mains.find(({ box }) => insideBox(box, p, clear.outline))
      const goes = own
        ? !own.stays(p, normal) &&
          (Math.abs(p[1] - own.level) < clear.edge || !chairs.some((o) => insideBox(o.box, p, 0.03)))
        : holder
          ? carried.includes(holder)
          : !!main &&
            p[1] < main.level + 0.02 &&
            !seated(p, t) &&
            !structure.isFloor(p, normal) &&
            !structure.wallNear(p, clear.wall, normal) &&
            !main.stays(p, normal)
      const id = gone.push(goes) - 1
      if (!hash.add(p, id)) return
      if (!main || p[1] < main.level - 0.02) return
      if (goes) reached.push(place(p))
      else if (
        !own &&
        (!holder || (holder.on && freed.ids.has(holder.on))) &&
        !structure.wallNear(p, clear.wall, normal)
      ) {
        const list = standing.get(place(p))
        if (list) list.push(id)
        else standing.set(place(p), [id])
      }
    })
  const joined = new Set(reached)
  for (const key of joined) {
    const [i, j, k] = key.split(',').map(Number)
    for (let a = i - 1; a <= i + 1; a++)
      for (let b = j - 1; b <= j + 1; b++)
        for (let c = k - 1; c <= k + 1; c++) {
          const next = `${a},${b},${c}`
          if (standing.has(next)) joined.add(next)
        }
    for (const id of standing.get(key) ?? []) gone[id] = true
  }
  const near = [...mains.map(({ box }) => box), ...carried.map((o) => o.box)]
  const test = (p: XYZ) => {
    if (!near.some((box) => insideBox(box, p, 0.1))) return false
    const n = hash.nearest(p)
    return (n >= 0 && gone[n]) || (n < 0 && carried.some((o) => insideBox(o.box, p, 0.02))) || counted.test(p)
  }
  return {
    ids: out.map((o) => o.id),
    named: roots.map((o) => o.id),
    carried: carried.map((o) => o.id),
    boxes: out.map((o) => o.box),
    test,
  }
}

function clearedWords({ named, carried }: Taken, { items }: Fit) {
  if (!named.length) return null
  const says = items.flatMap(({ why }) =>
    why.flatMap(({ code, say }) => (code === 'move_first' || code === 'left_there' ? [say] : [])),
  )
  const asked = [...new Set(says)]
  const hits = items.flatMap(({ runsInto }) =>
    runsInto.map(({ what }) => (what === 'unlabelled' ? 'something the phone did not label' : what)),
  )
  const ways = [...new Set(hits)]
  const more = carried.length
    ? ` and what stands on ${named.length === 1 ? 'it' : 'them'} (${listed(carried)})`
    : ''
  const cleared = `Cleared in this picture: ${listed(named)}${more}.`
  const unsure = carried.length || asked.length
  return {
    cleared: unsure ? `${cleared} Kumo cannot tell whether all of that goes, see the answer.` : cleared,
    told: [
      ...(asked.length ? [`Still in the check: ${asked.slice(0, 3).join(' ')}`] : []),
      ...(ways.length ? [`In the way: ${listed(ways.slice(0, 4))}.`] : []),
    ],
  }
}

function broken(lines: string[], width: number, s: number) {
  const most = width - 56 * s
  return lines.flatMap((line) => {
    const rows = ['']
    for (const word of line.split(' ')) {
      const last = rows[rows.length - 1]
      const longer = last ? `${last} ${word}` : word
      if (last && textWidth(longer, lettering.small * s) > most) rows.push(word)
      else rows[rows.length - 1] = longer
    }
    return rows
  })
}

const emptied = new WeakMap<Taken, Map<Geometry, Geometry>>()

function without(geometry: Geometry, taken: Taken) {
  if (!taken.ids.length) return geometry
  const known = emptied.get(taken) ?? new Map<Geometry, Geometry>()
  emptied.set(taken, known)
  const made = known.get(geometry) ?? cleared(geometry, taken)
  known.set(geometry, made)
  return made
}

export function cleared(geometry: Geometry, { test }: Pick<Taken, 'test'>): Geometry {
  if (geometry.look === 'colour') {
    const { cloud } = geometry
    const keep: number[] = []
    for (let i = 0; i < cloud.radii.length; i++)
      if (!test([cloud.positions[3 * i], cloud.positions[3 * i + 1], cloud.positions[3 * i + 2]]))
        keep.push(i)
    const three = <T extends Float32Array | Int8Array | Uint8Array>(from: T) => {
      const to = new (from.constructor as new (n: number) => T)(3 * keep.length)
      for (const [n, i] of keep.entries()) for (let k = 0; k < 3; k++) to[3 * n + k] = from[3 * i + k]
      return to
    }
    return {
      look: 'colour',
      cloud: {
        ...cloud,
        positions: three(cloud.positions),
        normals: three(cloud.normals),
        colors: three(cloud.colors),
        radii: Float32Array.from(keep, (i) => cloud.radii[i]),
        confidence: cloud.confidence.length
          ? Uint8Array.from(keep, (i) => cloud.confidence[i])
          : cloud.confidence,
      },
    }
  }
  const { mesh, normals } = geometry
  const { positions: p, indices } = mesh
  const kept: number[] = []
  const middle: XYZ = [0, 0, 0]
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [3 * indices[i], 3 * indices[i + 1], 3 * indices[i + 2]]
    for (let k = 0; k < 3; k++) middle[k] = (p[a + k] + p[b + k] + p[c + k]) / 3
    if (!test(middle)) kept.push(i)
  }
  const three = <T extends Uint32Array | Float32Array>(from: T, to: T) => {
    for (const [n, i] of kept.entries()) for (let k = 0; k < 3; k++) to[3 * n + k] = from[i + k]
    return to
  }
  return {
    ...geometry,
    mesh: {
      ...mesh,
      indices: three(indices, new Uint32Array(3 * kept.length)),
      categories: Uint8Array.from(kept, (i) => mesh.categories[i / 3]),
    },
    normals: three(normals, new Float32Array(3 * kept.length)),
  }
}

function joined(shapes: Shape[], parts: Trace[], wholes: Trace[]) {
  let at = 0
  return shapes.map(({ pieces }, n): Trace => {
    const own = parts.slice(at, at + pieces.length)
    at += pieces.length
    const area = ({ faces }: Trace) =>
      faces.reduce((sum, face) => sum + (face.clear.length ? 1 : 0.2) * face.pixels, 0)
    const main = own.reduce((best, one) => (area(one) > area(best) ? one : best))
    return { ...wholes[n], faces: main.faces, runs: main.runs }
  })
}

const labelled = (shapes: Shape[], traces: Trace[], shown: Shape[]) =>
  traces.filter((_, n) => shown.includes(shapes[n]))

function outlines(items: Item[], traces: Trace[], wholes: Trace[], shapes: Shape[], s: number): Mark[] {
  const quiet: Mark[] = [],
    halo: Mark[] = [],
    loud: Mark[] = []
  for (const [n, { runs }] of traces.entries()) {
    const { id } = items[n]
    const whole = wholes[shapes.findIndex((shape) => shape.whole.id === id)]
    for (const { state, points } of runs) {
      const mark = (stroke: string, width: number): Mark => ({
        kind: 'line',
        id,
        points,
        stroke,
        width: width * s,
        round: true,
      })
      if (state === 'visible') {
        halo.push(mark(proposedInk.halo, 5.5))
        loud.push(mark(proposedInk.base, 3))
      } else if (whole.shares.visible < settings.mostlyHidden) quiet.push(mark(proposedInk.quiet, 2))
    }
  }
  return [...quiet, ...halo, ...loud]
}

function boxCorners({ base, width, height, depth, yawDegrees }: OrientedBox): XYZ[] {
  const { right, front } = axesOf(yawDegrees)
  return Array.from({ length: 8 }, (_, i) => {
    const a = ((i & 1 ? 1 : -1) * width) / 2,
      b = ((i & 4 ? 1 : -1) * depth) / 2
    return [
      base[0] + right[0] * a + front[0] * b,
      base[1] + (i & 2 ? height : 0),
      base[2] + right[1] * a + front[1] * b,
    ]
  })
}
const edges = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) =>
  [1, 2, 4].flatMap((bit) => (i & bit ? [] : [[i, i | bit]])),
)

function tagged(camera: PerspectiveCamera, { ids, boxes }: Taken, named: string[], s: number): Mark[] {
  return ids.flatMap((id, n): Mark[] => {
    if (!named.includes(id)) return []
    const at = boxCorners(boxes[n]).map((p): Point | null => {
      const on = project(camera, p)
      return on ? [on.x, on.y] : null
    })
    if (at.some((p) => !p)) return []
    const lines = edges.map(([a, b]) => [at[a], at[b]] as Point[])
    const top = [2, 3, 6, 7].map((i) => at[i] as Point)
    const middle: Point = [0, 1].map((k) => top.reduce((sum, p) => sum + p[k], 0) / 4) as Point
    const line = (points: Point[], stroke: string, width: number): Mark => ({
      kind: 'line',
      points,
      stroke,
      width: width * s,
      round: true,
    })
    return [
      ...lines.map((points) => line(points, ink.paper, 5)),
      ...lines.map((points) => line(points, ink.text, 2)),
      {
        kind: 'text',
        at: middle,
        text: `${id}, to be taken out`,
        size: 21 * s,
        color: ink.text,
        bold: true,
        anchor: 'middle',
        halo: ink.paper,
      },
    ]
  })
}

function standingAt(eye: XYZ, wholes: Item[]) {
  const points = wholes.flatMap((item) => (item.type === 'equipment' ? item.box.corners : []))
  const target = [0, 1, 2].map((k) => {
    const all = points.map((p) => p[k])
    return (Math.min(...all) + Math.max(...all)) / 2
  }) as XYZ
  const lens = { width: sheet.width, height: settings.height }
  const level = Math.hypot(eye[0] - target[0], eye[2] - target[2]) || 1
  for (let fov: number = settings.fov[0], back = 0; ; ) {
    const from: XYZ = [
      eye[0] + ((eye[0] - target[0]) / level) * back,
      eye[1],
      eye[2] + ((eye[2] - target[2]) / level) * back,
    ]
    const camera = lookAt(from, target, { ...lens, fov })
    const inside = points.every((p) => {
      const at = project(camera, p)
      return (
        at &&
        Math.abs(at.x / lens.width - 0.5) < settings.fill / 2 &&
        Math.abs(at.y / lens.height - 0.5) < settings.fill / 2
      )
    })
    if (inside || back >= settings.back) return { camera, target, back }
    if (fov < settings.fov[1]) fov += 5
    else back += 0.1
  }
}

async function matched(room: Room, layouts: Layout[], frame: number | null) {
  const { scan, opened } = room
  const wholes = layouts.flatMap(({ document }) => shapesOf(document)).map(({ whole }) => whole)
  const shared = {
    kind: 'view',
    version: 1,
    recordingId: opened.recordingId,
    samples: { frames: scan.frames.length, meshes: scan.meshes.length },
  }
  if (frame !== null) {
    const { pose } = scan.frames[frame]
    const geometry = await geometryOfLook(scan, 'colour')
    const { back, ...stand } = standingAt([pose[12], pose[13], pose[14]], wholes)
    return {
      from: { ...shared, look: geometry ? 'colour' : 'surface', cutY: null, ...stand },
      how: `It stands ${back ? `${back.toFixed(1)} m behind ` : ''}where the camera stood for photograph ${frame}, which shows the most of the layout.`,
    }
  }
  const { geometry, eye, target, cutY, fov, tried } = await chooseView(
    scan,
    wholes,
    await geometryOfLook(scan, 'surface'),
  )
  return {
    from: {
      ...shared,
      look: geometry.look,
      cutY,
      target,
      camera: lookAt(eye, target, { fov, width: sheet.width, height: settings.height }),
    },
    how: `Of ${tried} directions around the layout, this one shows the most of it from near where the room was recorded.`,
  }
}

async function bestFrame({ scan }: Room, layouts: { shapes: Shape[]; taken: Taken }[]) {
  const solid = await geometryOfLook(scan, 'surface')
  const { taken } = layouts[0]
  const none = layouts.every((layout) => !layout.taken.ids.length)
  try {
    return await chooseFrame(
      scan,
      layouts.flatMap(({ shapes }) => shapes.map(({ whole }) => whole)),
      solid && without(solid, taken),
      undefined,
      none,
    )
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    return null
  }
}

function apart(document: Document, shapes: Shape[]) {
  const holder = (id: string | undefined) => document.equipment.find((e) => e.id === id)
  const under = document.equipment.filter((e) => holder(e.rests?.top))
  return {
    shown: shapes.filter(({ box }) => !under.some((e) => e.id === box.id)),
    hung: under.map((e) => `${e.name} is under ${holder(e.rests?.top)?.name}`),
  }
}

const listed = (ids: string[]) =>
  ids.length > 1 ? `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}` : (ids[0] ?? '')

function colourNote(shapes: Shape[], keys: Key[]) {
  if (shapes.some(({ light }) => !light)) keys.push('shape')
  if (shapes.some(({ light }) => light)) keys.push('glow')
}

export async function drawFit(
  room: Room,
  layouts: Layout[],
  {
    pictures = fitPictures,
    view,
    frame,
  }: { pictures?: readonly FitPicture[]; view?: unknown; frame?: number } = {},
) {
  const { scan, opened } = room
  const drawn: Drawn[] = []
  const omitted: { picture: FitPicture; layout: string | null; code: string; message: string }[] = []
  const attempt = async (picture: FitPicture, layout: string | null, work: () => Promise<Drawn>) => {
    try {
      drawn.push(await work())
    } catch (e) {
      if (!(e instanceof Refusal) || e.issue.kind === 'request') throw e
      omitted.push({ picture, layout, code: e.issue.code, message: e.issue.message })
    }
  }
  const prepared = layouts.map((layout, nth) => ({
    nth,
    ...layout,
    proposed: { ...layout.proposed, geometry: geometryOf(layout.document) },
    shapes: shapesOf(layout.document),
    taken: clearing(room, layout.document),
    name: layout.proposed.alternative.name,
  }))
  let reference: unknown = null
  let best: Awaited<ReturnType<typeof bestFrame>> = null
  if (pictures.includes('before') || pictures.includes('after')) {
    if (view === undefined && frame === undefined) best = await bestFrame(room, prepared)
    const { from, how } =
      view === undefined
        ? await matched(room, layouts, frame ?? best?.frame ?? null)
        : { from: view, how: 'You asked for this view.' }
    const { look } = from as { look?: Geometry['look'] }
    const ready = look && (await geometryOfLook(scan, look))
    const opening = await openView(opened, scan, { saved: from }, ready ?? undefined)
    const { camera: asked, cutY } = opening.view
    const camera = sizedTo(asked, asked.width >= asked.height ? sheet.width : sheet.tall)
    for (const { shapes } of prepared)
      requireOutside(
        camera,
        shapes.map(({ whole }) => whole),
        'The eye of this 3D view',
      )
    reference = { ...opening.view, camera }
    const hatches = (picture: Render): Key[] => [
      ...(picture.emptyFraction > 0.005 ? ['unscanned' as const] : []),
      ...(picture.leftOutFraction > 0.005 ? ['leftOut' as const] : []),
    ]
    const page = {
      kind: 'rendered' as const,
      what: 'Drawn from the scan',
      backdrop: { type: 'image/png' as const, turn: 0 as const },
    }
    if (pictures.includes('before'))
      await attempt('before', null, async () => {
        const { picture } = opening.draw(camera.width, camera.height)
        const outIds = new Set(
          prepared.flatMap(({ document }) => (document.takeOut ?? []).map((t) => t.object)),
        )
        const { drawing } = finish(camera, prepared[0].proposed, {
          ...page,
          items: [],
          traces: [],
          keys: hatches(picture),
          title: 'Now, as it was scanned',
          subject:
            prepared.length === 1 ? tagged(camera, prepared[0].taken, [...outIds], scaleOf(camera)) : [],
        })
        return {
          shows: 'before',
          nth: null,
          layout: null,
          kind: 'rendered',
          say: 'The room as it was scanned, from the same place as the picture after.',
          drawing,
          rendered: picture,
          more: { why: how },
        }
      })
    if (pictures.includes('after'))
      for (const { nth, proposed, shapes, taken, name, document, fit } of prepared)
        await attempt('after', name, async () => {
          const geometry = without(opening.geometry, taken)
          const bare = await openView(opened, scan, { saved: from }, geometry)
          const { picture } = bare.draw(camera.width, camera.height)
          const rendered = paint(picture, camera, shapes, cutY)
          const layers = [{ geometry, map: picture }]
          const mesh = geometry.look === 'colour' ? await geometryOfLook(scan, 'surface') : null
          if (mesh) {
            const solid = without(mesh, taken)
            layers.push({ geometry: solid, map: { ...picture, ...depthMap(camera, solid, cutY) } })
          }
          const items = partItems(shapes)
          const traces = traceAll(camera, items, sightFrom(camera, layers, { cutY }))
          const wholes = traceAll(
            camera,
            shapes.map(({ whole }) => whole),
            sightFrom(camera, layers, { cutY }),
          )
          const keys: Key[] = []
          colourNote(shapes, keys)
          const { shown, hung } = apart(document, shapes)
          const words = clearedWords(taken, fit)
          const { drawing, shared } = finish(camera, proposed, {
            ...page,
            items: shown.map(({ whole }) => whole),
            traces: labelled(shapes, joined(shapes, traces, wholes), shown),
            keys: [...keys, ...hatches(picture)],
            glow: shapes.find(({ light }) => light)?.light ?? undefined,
            subject: outlines(items, traces, wholes, shapes, scaleOf(camera)),
            onlyVisible: wholes.every(({ shares }) => shares.visible >= settings.mostlyHidden),
            told: broken(
              [
                ...(words ? [`${words.cleared} What stood behind was never scanned.`, ...words.told] : []),
                ...hung.map((text) => `${text}.`),
              ],
              camera.width,
              scaleOf(camera),
            ),
          })
          return {
            shows: 'after',
            nth,
            layout: name,
            revision: proposed.revision,
            kind: 'rendered',
            say: `The same view with "${name}", revision ${proposed.revision}. Outlined in pink is proposed. Shapes are simple, and colours${shapes.some(({ light }) => light) ? ' and light' : ''} are illustrative.${words ? ` ${words.cleared}` : ''}`,
            drawing,
            rendered,
            more: { shares: Object.fromEntries(shared.items.map(({ id, share }) => [id, share])) },
          }
        })
  }
  if (pictures.includes('plan'))
    for (const { nth, proposed, shapes, taken, name, fit, document } of prepared)
      await attempt('plan', name, async () => {
        const gone = (id: string | undefined) =>
          !!id && taken.ids.some((t) => id === t || id.startsWith(`${t}.`))
        const named = new Set([
          ...(document.takeOut ?? []).map((t) => t.object),
          ...document.equipment.flatMap((e) => (e.moves ? [e.moves.object] : [])),
        ])
        const { shown, hung } = apart(document, shapes)
        const words = clearedWords(taken, fit)
        const made = await onPlan(
          opened,
          scan,
          proposed,
          shown.map(({ whole }) => whole),
          {
            background: (marks, camera) => [
              ...marks.filter((mark) => !gone(mark.id)),
              ...taken.boxes.flatMap((box, n): Mark[] => {
                if (!named.has(taken.ids[n])) return []
                const c = boxCorners(box)
                const outline: Mark = {
                  kind: 'area',
                  id: 'taken-out',
                  rings: [
                    [c[0], c[1], c[5], c[4]].map(
                      ([x, , z]): Point => [
                        (x - camera.origin[0]) * camera.pixelsPerMetre,
                        (z - camera.origin[1]) * camera.pixelsPerMetre,
                      ],
                    ),
                  ],
                  stroke: ink.quiet,
                  width: 1.5,
                }
                return [outline]
              }),
            ],
            over: (camera, s) =>
              fit.items.flatMap((item, n): Mark[] => {
                if (document.equipment[n].rests?.bottom !== 'floor') return []
                const { box } = shapes[n]
                return item.sides.flatMap(({ side, metres }): Mark[] => {
                  const axis = side === 'left' || side === 'right' ? 0 : side === 'front' ? 8 : -1
                  if (axis < 0 || metres === null || Math.abs(metres) < 0.03 || metres > 3) return []
                  const sign = side === 'left' ? -1 : 1
                  const half = (axis ? box.depth : box.width) / 2
                  const at = (d: number): Point => {
                    const [x, z] = [0, 2].map((k) => box.centre[k] + sign * box.pose[axis + k] * d)
                    return [
                      (x - camera.origin[0]) * camera.pixelsPerMetre,
                      (z - camera.origin[1]) * camera.pixelsPerMetre,
                    ]
                  }
                  if (metres < 0) {
                    const [x, y] = at(half)
                    return [
                      {
                        kind: 'text',
                        id: `${item.id}.${side}`,
                        at: [x + (at(half + 1)[0] >= x ? 8 : -8) * s, y],
                        text: `${(-metres).toFixed(2)} m too far`,
                        size: 20 * s,
                        color: ink.text,
                        bold: true,
                        anchor: at(half + 1)[0] >= x ? 'start' : 'end',
                        halo: ink.paper,
                      },
                    ]
                  }
                  const text = `${metres.toFixed(2)} m`
                  const { marks } = dimension(
                    `${item.id}.${side}`,
                    [at(half), at(half + metres)],
                    [0, 0],
                    text,
                    {
                      color: ink.text,
                      size: 20 * s,
                      halo: ink.paper,
                      tick: 6 * s,
                    },
                  )
                  return metres * camera.pixelsPerMetre > textWidth(text, 20 * s, true) * 0.6
                    ? marks
                    : marks.filter((mark) => mark.kind !== 'text')
                })
              }),
            keys: taken.ids.length ? ['taken'] : [],
            told: broken(
              [
                ...(words ? [words.cleared, ...words.told] : []),
                ...hung.map((text) => `${text}, so it does not show from above.`),
              ],
              sheet.width,
              1,
            ),
          },
        )
        return {
          shows: 'plan',
          nth,
          layout: name,
          revision: proposed.revision,
          kind: 'drawn',
          say: `Plan from above, to scale, with "${name}", revision ${proposed.revision}, in pink and the free space beside it.`,
          drawing: made.drawing,
          more: { camera: made.result.camera },
        }
      })
  if (pictures.includes('photograph'))
    for (const { nth, proposed, shapes, taken, name, document } of prepared)
      await attempt('photograph', name, async () => {
        const { shown, hung } = apart(document, shapes)
        const solid = await geometryOfLook(scan, 'surface')
        const geometry = solid && without(solid, taken)
        const wholes = shapes.map(({ whole }) => whole)
        const chosen =
          best && prepared.length === 1
            ? best
            : await chooseFrame(scan, wholes, geometry, frame, !taken.ids.length)
        const { camera: original, turn } = uprightCamera(scan, chosen.frame)
        const camera = sizedTo(original, original.width >= original.height ? sheet.width : sheet.tall)
        const layers = geometry ? [{ geometry, map: depthMap(camera, geometry, null, true) }] : []
        const items = partItems(shapes)
        const sight = () => sightFrom(camera, layers)
        const traces = traceAll(camera, items, sight())
        const f = scan.frames[chosen.frame]
        const { drawing, shared } = finish(camera, proposed, {
          kind: 'photograph',
          what: `Photograph, frame ${chosen.frame}`,
          items: shown.map(({ whole }) => whole),
          traces: labelled(shapes, joined(shapes, traces, traceAll(camera, wholes, sight())), shown),
          subject: subject(
            camera,
            items.map((item, i) => ({ item, trace: traces[i], number: i + 1 })),
            scaleOf(camera),
          ),
          told: broken(
            [
              ...(taken.ids.length
                ? [
                    `${listed(taken.ids)} ${taken.ids.length === 1 ? 'is' : 'are'} still in this photograph. The marks are drawn over ${taken.ids.length === 1 ? 'it' : 'them'}.`,
                  ]
                : []),
              ...hung.map((text) => `${text}.`),
            ],
            camera.width,
            scaleOf(camera),
          ),
          backdrop: { type: 'image/jpeg', turn, data: await photo(scan, f) },
        })
        return {
          shows: 'photograph',
          nth,
          layout: name,
          revision: proposed.revision,
          kind: 'photograph',
          say: `Original photograph, frame ${chosen.frame}, with "${name}", revision ${proposed.revision}, marked in pink on a copy.${taken.ids.length ? ` ${listed(taken.ids)} can still be seen in it.` : ''}`,
          drawing,
          frame: chosen.frame,
          more: {
            time: f.time,
            sampleId: sampleReference(opened, 'image', chosen.frame).sampleId,
            why: chosen.why,
            shares: Object.fromEntries(shared.items.map(({ id, share }) => [id, share])),
          },
        }
      })
  return { drawn, omitted, view: reference }
}
