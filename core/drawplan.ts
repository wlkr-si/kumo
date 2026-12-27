import { type PlanCamera, project } from './camera.ts'
import type { Scan, XYZ } from './capture.ts'
import {
  dimension,
  type Drawing,
  lineSlab,
  type Mark,
  type Point,
  type Slab,
  slabCorners,
  slabsTouch,
  textSlab,
  textWidth,
} from './drawing.ts'
import {
  cellState,
  centreOf,
  type Flat,
  type Grid,
  mix,
  type ObservedPlan,
  observePlan,
  outlines,
  planCell,
  type PlanMeasurement,
  type PlanReference,
} from './plan.ts'
import type { OpenedScan } from './recording.ts'
import { Refusal } from './select.ts'

export const ink = {
  paper: '#fbfaf7',
  floor: '#eceee8',
  wall: '#1c2220',
  text: '#1c2220',
  quiet: '#66706b',
  furniture: '#dbe2dc',
  edge: '#4e5a54',
  item: '#9aa59f',
  low: '#e4e9e4',
  raised: '#e0e2d6',
  measure: '#1f6a57',
  inferred: '#b8651b',
  unseen: '#bcc2bd',
}
const layout = {
  width: 1200,
  side: 116,
  header: 112,
  footer: 112,
  around: 76,
  maxScale: 260,
  maxHeight: 1500,
  minHeight: 640,
  text: 22,
  wall: 8,
}

const blank = [cellState.unknown, cellState.beyond, cellState.outside]

function planExtent({ grid, walls, furniture, items }: ObservedPlan) {
  let x0 = Infinity,
    z0 = Infinity,
    x1 = -Infinity,
    z1 = -Infinity
  for (let k = 0; k < grid.state.length; k++) {
    if (blank.includes(grid.state[k])) continue
    const [x, z] = centreOf(grid, k)
    x0 = Math.min(x0, x - planCell / 2)
    x1 = Math.max(x1, x + planCell / 2)
    z0 = Math.min(z0, z - planCell / 2)
    z1 = Math.max(z1, z + planCell / 2)
  }
  for (const [x, z] of [
    ...walls.flatMap((wall) => [wall.from.at, wall.to.at]),
    ...[...furniture, ...items].flatMap((thing) => thing.corners),
  ]) {
    x0 = Math.min(x0, x)
    x1 = Math.max(x1, x)
    z0 = Math.min(z0, z)
    z1 = Math.max(z1, z)
  }
  if (!Number.isFinite(x0))
    throw new Refusal(
      'nothing_to_draw',
      'Nothing in this scan is large enough or seen well enough to draw. Look at its pictures with ./kumo sheet, or scan the room again.',
      'unavailable',
    )
  return { x0, x1, z0, z1 }
}

function planCamera(plan: ObservedPlan): PlanCamera {
  const { heights, floors } = plan
  const { x0, x1, z0, z1 } = planExtent(plan)
  const lowest = floors.length ? Math.min(...floors.map((level) => level.height)) : heights.top - 2
  const { width, side, header, footer, around, maxScale, maxHeight, minHeight } = layout
  const frame = header + footer + 2 * around
  const pixelsPerMetre = Math.max(
    1,
    Math.floor(Math.min(maxScale, (width - 2 * side) / (x1 - x0), (maxHeight - frame) / (z1 - z0))),
  )
  const height = Math.max(minHeight, Math.ceil((z1 - z0) * pixelsPerMetre + frame))
  const spare = height - frame - (z1 - z0) * pixelsPerMetre
  const tidy = (v: number) => Number(v.toFixed(3)) + 0
  return {
    kind: 'plan',
    width,
    height,
    origin: [
      tidy((x0 + x1) / 2 - width / 2 / pixelsPerMetre),
      tidy(z0 - (header + around + spare / 2) / pixelsPerMetre),
    ],
    pixelsPerMetre,
    low: tidy(lowest - 0.1),
    high: tidy(heights.top + 0.01),
  }
}

function requireRoom(plan: ObservedPlan, camera: PlanCamera, own: PlanCamera) {
  if (Math.abs(camera.low - own.low) > 0.005 || Math.abs(camera.high - own.high) > 0.005)
    throw new Refusal(
      'invalid_reference',
      `A plan always draws every height in the scan. Leave low at ${own.low} and high at ${own.high} in the reference.`,
      'request',
      { low: own.low, high: own.high },
    )
  const { x0, x1, z0, z1 } = planExtent(plan)
  const s = camera.width / layout.width
  const corner = project(camera, [x0, camera.low, z0]) as { x: number; y: number },
    far = project(camera, [x1, camera.low, z1]) as { x: number; y: number }
  if (
    corner.x >= -1 &&
    far.x <= camera.width + 1 &&
    corner.y >= layout.header * s - 1 &&
    far.y <= camera.height - layout.footer * s + 1
  )
    return
  throw new Refusal(
    'invalid_reference',
    `The camera in this reference cannot show the whole plan, which needs ${Math.ceil(far.x - corner.x)} × ${Math.ceil(far.y - corner.y)} pixels at ${camera.pixelsPerMetre} pixels per metre, between a ${Math.round(layout.header * s)} pixel title and a ${Math.round(layout.footer * s)} pixel key. Lower pixelsPerMetre, enlarge the picture or move origin.`,
    'request',
    { extent: { x: [x0, x1], z: [z0, z1] } },
  )
}

function readPlanReference(value: unknown): PlanReference {
  const record = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  const bad = (message: string): never => {
    throw new Refusal('invalid_reference', message, 'request')
  }
  const ref = record(value) && record(value.reference) ? value.reference : value
  if (!record(ref) || ref.kind !== 'plan' || !record(ref.camera))
    return bad('Give the reference from a plan, or the whole plan result containing it.')
  if (typeof ref.recordingId !== 'string' || !/^kumo1-[0-9a-f]{64}$/.test(ref.recordingId))
    return bad('The plan reference has no valid recordingId.')
  const { kind, width, height, origin, pixelsPerMetre, low, high } = ref.camera
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  const size = (v: unknown): v is number => Number.isInteger(v) && finite(v) && v >= 480 && v <= 4096
  if (
    kind !== 'plan' ||
    !size(width) ||
    !size(height) ||
    !Array.isArray(origin) ||
    origin.length !== 2 ||
    !origin.every((v) => finite(v) && Math.abs(v) < 1e6) ||
    !finite(pixelsPerMetre) ||
    pixelsPerMetre < 1 ||
    pixelsPerMetre > 5000 ||
    !finite(low) ||
    !finite(high) ||
    low >= high
  )
    return bad(
      'Check the plan camera: width and height from 480 to 4096 pixels, origin as two numbers in metres, pixelsPerMetre from 1 to 5000, and low below high.',
    )
  return {
    kind: 'plan',
    recordingId: ref.recordingId,
    camera: { kind, width, height, origin: [origin[0], origin[1]], pixelsPerMetre, low, high },
  }
}

export function hatch(grid: Grid, camera: PlanCamera, gap: number): Mark[] {
  const lines: Mark[] = []
  const wide = (grid.columns + grid.rows) * planCell
  const step = gap / camera.pixelsPerMetre
  const start = grid.x + grid.z
  const at = ([x, z]: Flat): Point => {
    const q = project(camera, [x, camera.low, z]) as { x: number; y: number }
    return [q.x, q.y]
  }
  const unseen = (x: number, z: number) => {
    const i = Math.floor((x - grid.x) / planCell),
      j = Math.floor((z - grid.z) / planCell)
    if (i < 0 || j < 0 || i >= grid.columns || j >= grid.rows) return false
    const state = grid.state[j * grid.columns + i]
    return state === cellState.unseen || state === cellState.beyond
  }
  for (let sum = Math.ceil(start / step) * step; sum < start + wide; sum += step) {
    let from: Flat | null = null
    let last: Flat = [0, 0]
    for (let x = grid.x; x <= grid.x + grid.columns * planCell; x += planCell / 4) {
      const here: Flat = [x, sum - x]
      const on = unseen(...here)
      if (on && !from) from = here
      if (!on && from) {
        lines.push({ kind: 'line', points: [at(from), at(last)], stroke: ink.unseen, width: 1.5 })
        from = null
      }
      last = here
    }
  }
  return lines
}

const limitText = (m?: Pick<PlanMeasurement, 'atLeast' | 'atMost'>) =>
  m?.atLeast ? 'at least ' : m?.atMost ? 'up to ' : ''
const stated = (m: PlanMeasurement) => {
  const value = m.atLeast ? Math.floor(m.low * 100 + 1e-6) / 100 : m.metres
  return value.toFixed(2)
}
const metresText = (m: PlanMeasurement) => `${limitText(m)}${stated(m)} m`

type Try = { marks: Mark[]; slabs: Slab[]; guides?: Slab[]; cost?: number }

export function drawPlan(plan: ObservedPlan, camera: PlanCamera): Drawing & { unlabelled: string[] } {
  const s = camera.width / layout.width
  const size = layout.text * s
  const marks: Mark[] = []
  const at = ([x, z]: Flat): Point => {
    const q = project(camera, [x, camera.low, z]) as { x: number; y: number }
    return [q.x, q.y]
  }
  const find = (id: string) => plan.measurements.find((m) => m.id === id)
  const style = { color: ink.measure, size, halo: ink.paper, width: 2 * s, tick: 8 * s }
  const top = layout.header * s,
    bottom = camera.height - layout.footer * s
  const labels: Slab[] = []
  const solids: { id: string; slab: Slab; weight: number }[] = []
  const settle = (id: string, tries: Try[]) => {
    let best: Try | null = null,
      least = Infinity
    for (const [order, option] of tries.entries()) {
      const outside = option.slabs.some((slab) =>
        slabCorners(slab).some(([x, y]) => x < 6 || x > camera.width - 6 || y < top || y > bottom),
      )
      if (outside || option.slabs.some((slab) => labels.some((other) => slabsTouch(slab, other)))) continue
      const cost =
        (option.cost ?? 0) +
        Math.min(order, 60) * 0.05 +
        (option.guides ?? []).filter((slab) => labels.some((other) => slabsTouch(slab, other))).length * 4 +
        solids.reduce(
          (n, solid) =>
            n +
            (solid.id !== id && option.slabs.some((slab) => slabsTouch(slab, solid.slab)) ? solid.weight : 0),
          0,
        )
      if (cost < least) {
        best = option
        least = cost
      }
    }
    if (!best || least >= 10) return false
    labels.push(...best.slabs)
    solids.push(...(best.guides ?? []).map((slab) => ({ id: '', slab, weight: 2 })))
    marks.push(...best.marks)
    return true
  }

  const floor = outlines(plan.grid, cellState.floor).map((ring) => ring.map(at))
  if (floor.length) marks.push({ kind: 'area', id: 'floor', rings: floor, fill: ink.floor })
  for (const [n, level] of plan.floors.entries()) {
    if (!n || !level.seenSquareMetres) continue
    const own = { ...plan.grid, state: plan.grid.level.map((v) => Number(v === n)) }
    const rings = outlines(own, 1).map((ring) => ring.map(at))
    if (rings.length)
      marks.push({ kind: 'area', id: level.id, rings, fill: ink.raised, stroke: ink.item, width: 1.5 * s })
  }
  const under = outlines(plan.grid, cellState.covered).map((ring) => ring.map(at))
  if (under.length) marks.push({ kind: 'area', rings: under, fill: ink.low })
  marks.push(...hatch(plan.grid, camera, 11 * s))

  for (const thing of plan.furniture) {
    const corners = thing.corners.map(at)
    marks.push(
      thing.outline
        ? {
            kind: 'area',
            id: thing.id,
            rings: thing.outline.map((ring) => ring.map(at)),
            fill: ink.furniture,
            stroke: ink.edge,
            width: 2.5 * s,
          }
        : { kind: 'area', id: thing.id, rings: [corners], fill: ink.furniture },
    )
    solids.push({
      id: thing.id,
      weight: 5,
      slab: lineSlab(
        [mix(corners[0], corners[3], 0.5), mix(corners[1], corners[2], 0.5)],
        Math.hypot(corners[3][0] - corners[0][0], corners[3][1] - corners[0][1]),
      ),
    })
  }
  for (const item of plan.items) {
    const corners = item.corners.map(at)
    solids.push({
      id: item.id,
      weight: 1.5,
      slab: lineSlab(
        [mix(corners[0], corners[3], 0.5), mix(corners[1], corners[2], 0.5)],
        Math.hypot(corners[3][0] - corners[0][0], corners[3][1] - corners[0][1]),
      ),
    })
    marks.push({
      kind: 'area',
      id: item.id,
      rings: [corners],
      ...(item.on ? {} : { fill: ink.low }),
      stroke: ink.item,
      width: 1.5 * s,
    })
  }
  for (const thing of plan.furniture)
    for (const seen of ['observed', 'inferred'] as const)
      for (const [n, side] of thing.sides.entries())
        if (side === seen)
          marks.push({
            kind: 'line',
            id: thing.id,
            points: [at(thing.corners[n]), at(thing.corners[(n + 1) % 4])],
            stroke: side === 'inferred' ? ink.inferred : thing.outline ? ink.item : ink.edge,
            width: (side === 'inferred' ? 3 : thing.outline ? 1.5 : 2.5) * s,
            round: true,
          })

  const thick = layout.wall * s
  for (const wall of plan.walls) {
    const [fx, fz] = wall.facing
    const others = [wall.from, wall.to].map((end) => plan.walls.find((w) => w.id === end.with))
    const ends = [wall.from.at, wall.to.at].map(at)
    const long = Math.hypot(ends[1][0] - ends[0][0], ends[1][1] - ends[0][1]) || 1
    const u: Point = [(ends[1][0] - ends[0][0]) / long, (ends[1][1] - ends[0][1]) / long]
    for (const part of wall.parts) {
      if (part.status === 'opening') continue
      let [a, b] = [at(part.from), at(part.to)]
      const grow = (n: 0 | 1, point: Flat) => {
        const other = others[n]
        const sign = n ? 1 : -1
        const same = Math.hypot(
          point[0] - [wall.from, wall.to][n].at[0],
          point[1] - [wall.from, wall.to][n].at[1],
        )
        return other && same < 1e-3 && (other.facing[0] * u[0] + other.facing[1] * u[1]) * sign < 0
          ? sign * thick
          : 0
      }
      a = [a[0] + u[0] * grow(0, part.from), a[1] + u[1] * grow(0, part.from)]
      b = [b[0] + u[0] * grow(1, part.to), b[1] + u[1] * grow(1, part.to)]
      const back = ([x, y]: Point): Point => [x - fx * thick, y - fz * thick]
      const observed = part.status === 'observed'
      marks.push({
        kind: 'area',
        id: wall.id,
        rings: [[a, b, back(b), back(a)]],
        fill: observed ? ink.wall : ink.paper,
        ...(observed ? {} : { stroke: ink.inferred, width: 2.5 * s }),
      })
      solids.push({ id: wall.id, weight: 8, slab: lineSlab([a, b], 2 * thick) })
    }
  }
  for (const opening of plan.openings) {
    const wall = plan.walls.find((w) => w.id === opening.wall)
    if (!wall || opening.kind === 'opening') continue
    const [fx, fz] = wall.facing
    const move = ([x, y]: Point, d: number): Point => [x - fx * d, y - fz * d]
    const [a, b] = [at(opening.from), at(opening.to)]
    marks.push(
      {
        kind: 'area',
        id: opening.id,
        rings: [[move(a, -1), move(b, -1), move(b, thick + 1), move(a, thick + 1)]],
        fill: ink.paper,
        stroke: ink.wall,
        width: 1.5 * s,
      },
      {
        kind: 'line',
        id: opening.id,
        points: [move(a, thick / 2), move(b, thick / 2)],
        stroke: ink.wall,
        width: 1.5 * s,
      },
    )
  }

  const unlabelled: string[] = []
  for (const wall of plan.walls) {
    const m = find(`${wall.id}.length`)
    if (!m) continue
    const [fx, fz] = wall.facing
    const ends = [wall.from, wall.to].map((end) =>
      end.is === 'open' || end.is === 'crossing' ? 'arrow' : 'tick',
    ) as ['arrow' | 'tick', 'arrow' | 'tick']
    const tries = [-42, -70, 34, 64].map((d): Try => {
      const made = dimension(
        m.id,
        [at(wall.from.at), at(wall.to.at)],
        [fx * d * s, fz * d * s],
        metresText(m),
        style,
        ends,
      )
      return {
        marks: made.marks,
        slabs: [made.label, made.line],
        guides: made.guides,
        cost: (made.room < 0 ? 10 : 0) + (d > 0 ? 1 : 0),
      }
    })
    if (!settle(wall.id, tries)) unlabelled.push(m.id)
  }

  for (const opening of plan.openings) {
    const m = find(`${opening.id}.width`),
      wall = plan.walls.find((w) => w.id === opening.wall)
    if (!m || !wall) continue
    const [a, b] = [at(opening.from), at(opening.to)]
    const text = `${opening.kind[0].toUpperCase()}${opening.kind.slice(1)} ${metresText(m)}`
    const made = [20, 32, 46, 60, 74, 96, 120].map((d): Try => {
      const mark = dimension(m.id, [a, b], [wall.facing[0] * d * s, wall.facing[1] * d * s], text, {
        ...style,
        color: ink.quiet,
        size: size * 0.91,
      }).marks.at(-1) as Extract<Mark, { kind: 'text' }>
      const label = { ...mark, bold: false }
      const room = Math.hypot(b[0] - a[0], b[1] - a[1]) - textWidth(text, label.size)
      return { marks: [label], slabs: [textSlab(label, 4)], cost: room < -label.size * 2 ? 10 : 0 }
    })
    if (!settle(opening.id, made)) unlabelled.push(m.id)
  }
  for (const thing of plan.furniture) {
    const corners = thing.corners.map(at)
    const sides = [0, 1].map((n) =>
      Math.hypot(corners[n + 1][0] - corners[n][0], corners[n + 1][1] - corners[n][1]),
    )
    const pair = [find(`${thing.id}.width`), find(`${thing.id}.depth`)]
    const text = pair.map((m) => (m ? metresText(m) : ''))
    const fits = text.every((t, n) => sides[n] > textWidth(t, size, true) + 34 * s)
    const name = `${thing.kind[0].toUpperCase()}${thing.kind.slice(1)}`
    const height = find(`${thing.id}.height`)
    const high = height ? `${metresText(height)} high` : 'height unknown'
    const centre = mix(corners[0], corners[2], 0.5)
    const block = (lines: string[], [x, y]: Point, halo: string, angle = 0): Try => {
      const turn = (angle * Math.PI) / 180
      const drop = (n: number) => (n - (lines.length - 1) / 2) * size * 1.28
      const rows = lines.map(
        (line, n): Extract<Mark, { kind: 'text' }> => ({
          kind: 'text',
          id: thing.id,
          at: [x - Math.sin(turn) * drop(n), y + Math.cos(turn) * drop(n)],
          angle,
          text: line,
          size: n ? size * 0.91 : size,
          color: n ? ink.quiet : ink.text,
          bold: !n,
          anchor: 'middle',
          halo,
        }),
      )
      return { marks: rows, slabs: rows.map((row) => textSlab(row, 3)) }
    }
    const inside = (option: Try) =>
      option.slabs.every((slab) =>
        slabCorners(slab).every(([x, y]) => {
          const d = [x - corners[0][0], y - corners[0][1]]
          return [0, 1].every((n) => {
            const u = [
              (corners[n ? 3 : 1][0] - corners[0][0]) / sides[n],
              (corners[n ? 3 : 1][1] - corners[0][1]) / sides[n],
            ]
            const t = d[0] * u[0] + d[1] * u[1]
            return t > 4 * s && t < sides[n] - 4 * s
          })
        }),
      )
    const settleSides = () => {
      let all = true
      for (const n of [0, 1]) {
        const m = pair[n]
        if (!m) continue
        const lines: [Point, Point][] = n
          ? [
              [corners[1], corners[2]],
              [corners[0], corners[3]],
            ]
          : [
              [corners[3], corners[2]],
              [corners[0], corners[1]],
            ]
        const tries = lines.flatMap(([a, b]) => {
          const out = [mix(a, b, 0.5)[0] - centre[0], mix(a, b, 0.5)[1] - centre[1]]
          const long = Math.hypot(...out) || 1
          return [28, 50, -24].map((d): Try => {
            const made = dimension(
              m.id,
              [a, b],
              [(out[0] / long) * d * s, (out[1] / long) * d * s],
              metresText(m),
              style,
              m.atLeast ? sideEnds(thing, n) : ['tick', 'tick'],
            )
            return {
              marks: made.marks,
              slabs: [made.label, made.line],
              guides: made.guides,
              cost: d < 0 ? 0.5 : 0,
            }
          })
        })
        if (!settle(thing.id, tries)) all = false
      }
      return all
    }
    let lean = (Math.atan2(corners[1][1] - corners[0][1], corners[1][0] - corners[0][0]) * 180) / Math.PI
    if (lean > 89.5) lean -= 180
    if (lean < -90.5) lean += 180
    const within = (lines: string[], angle = 0) =>
      [0, 1, -1, 2, -2].flatMap((i) =>
        [0, 1, -1].flatMap((j) => {
          const option = block(
            lines,
            mix(
              mix(corners[0], corners[2], 0.5),
              mix(corners[i > 0 ? 1 : 0], corners[i > 0 ? 2 : 3], 0.5),
              Math.abs(i) * 0.25,
            ).map((v, k) => v + ((corners[3][k] - corners[0][k]) * j) / 6) as Point,
            ink.furniture,
            angle,
          )
          return inside(option) ? [option] : []
        }),
      )
    if (fits && settle(thing.id, within([name, high]))) {
      if (!settleSides()) unlabelled.push(thing.id)
      continue
    }
    const across = pair.map((m) => (m ? stated(m) : '?'))
    const both = pair.every((m) => m?.atLeast)
      ? `at least ${across.join(' × ')} m`
      : `${pair.map((m, n) => limitText(m) + across[n]).join(' × ')} m`
    const full = [name, both, high]
    const compact = [`${name} ${full[1]}`, high]
    if ([0, lean].some((angle) => [compact, full].some((lines) => settle(thing.id, within(lines, angle)))))
      continue
    const around: Try[] = []
    const reach = Math.max(...full.map((line) => textWidth(line, size))) / 2
    for (const far of [30, 60, 100, 150])
      for (let k = 0; k < 16; k++) {
        const angle = (k * Math.PI) / 8
        const c = Math.cos(angle),
          z = Math.sin(angle)
        const half = [0, 1].map((n) => {
          const u = [
            (corners[n ? 3 : 1][0] - corners[0][0]) / sides[n],
            (corners[n ? 3 : 1][1] - corners[0][1]) / sides[n],
          ]
          return sides[n] / 2 / Math.max(1e-6, Math.abs(c * u[0] + z * u[1]))
        })
        const rim = Math.min(...half)
        const text = Math.min(reach / Math.max(1e-6, Math.abs(c)), (size * 2) / Math.max(1e-6, Math.abs(z)))
        const reachOut = (d: number): Point => [centre[0] + c * d, centre[1] + z * d]
        const option = block(full, reachOut(rim + far * s + text), ink.paper)
        option.cost = far / 200
        const lead: [Point, Point] = [reachOut(rim - 10 * s), reachOut(rim + far * s - 6 * s)]
        option.marks.unshift(
          { kind: 'line', id: thing.id, points: lead, stroke: ink.quiet, width: 1.5 * s },
          { kind: 'dot', id: thing.id, at: lead[0], radius: 3.5 * s, fill: ink.quiet },
        )
        option.slabs.push(lineSlab(lead, 4 * s))
        around.push(option)
      }
    if (!settle(thing.id, around)) unlabelled.push(thing.id)
  }
  for (const [n, level] of plan.floors.entries()) {
    if (!n || !level.seenSquareMetres) continue
    const spots: Flat[] = []
    for (let k = 0; k < plan.grid.level.length; k += 7)
      if (plan.grid.level[k] === n) spots.push(centreOf(plan.grid, k))
    const text = `Floor ${Math.abs(level.aboveFirst).toFixed(2)} m ${level.aboveFirst > 0 ? 'up' : 'down'}`
    const mean = [0, 1].map((k) => spots.reduce((sum, spot) => sum + spot[k], 0) / spots.length)
    const far = (spot: Flat) => Math.hypot(spot[0] - mean[0], spot[1] - mean[1])
    const tries = spots
      .sort((a, b) => far(a) - far(b))
      .slice(0, 400)
      .map((spot): Try => {
        const mark: Extract<Mark, { kind: 'text' }> = {
          kind: 'text',
          id: level.id,
          at: at(spot),
          text,
          size: size * 0.91,
          color: ink.quiet,
          anchor: 'middle',
          halo: ink.raised,
        }
        return { marks: [mark], slabs: [textSlab(mark, 4)] }
      })
    if (!settle(level.id, tries)) unlabelled.push(level.id)
  }
  if (!plan.walls.length)
    for (const id of ['floor.length', 'floor.width']) {
      const m = find(id)
      if (!m) continue
      const ends: [Point, Point] = [at([m.from[0], m.from[2]]), at([m.to[0], m.to[2]])]
      const out: Point = [ends[1][1] - ends[0][1], ends[0][0] - ends[1][0]]
      const long = Math.hypot(...out) || 1
      const other = find(id === 'floor.length' ? 'floor.width' : 'floor.length')
      const half = ((other?.metres ?? 0) / 2) * camera.pixelsPerMetre + 40 * s
      const tries = [1, -1].map((sign): Try => {
        const made = dimension(
          id,
          ends,
          [(sign * out[0] * half) / long, (sign * out[1] * half) / long],
          metresText(m),
          style,
          ['arrow', 'arrow'],
        )
        return { marks: made.marks, slabs: [made.label, made.line], guides: made.guides }
      })
      if (!settle('floor', tries)) unlabelled.push(id)
    }

  marks.push(...furnitureOfPage(plan, camera, s, unlabelled.length))
  return { width: camera.width, height: camera.height, background: ink.paper, marks, unlabelled }
}

function sideEnds(
  { sides, wallSides = [] }: { sides: string[]; wallSides?: number[] },
  n: number,
): ['tick' | 'arrow', 'tick' | 'arrow'] {
  const end = (side: number) => (sides[side] === 'inferred' && !wallSides.includes(side) ? 'arrow' : 'tick')
  return n ? [end(0), end(2)] : [end(3), end(1)]
}

function furnitureOfPage(plan: ObservedPlan, camera: PlanCamera, s: number, missing: number): Mark[] {
  const marks: Mark[] = []
  const small = 19 * s
  const left = 40 * s
  for (const [from, to] of [
    [0, layout.header * s - 8 * s],
    [camera.height - 84 * s, camera.height],
  ])
    marks.push({
      kind: 'area',
      rings: [
        [
          [-1, from - 1],
          [camera.width, from - 1],
          [camera.width, to],
          [-1, to],
        ],
      ],
      fill: ink.paper,
    })
  const write = (text: string, at: Point, more: Partial<Extract<Mark, { kind: 'text' }>> = {}) => {
    marks.push({ kind: 'text', at, text, size: small, color: ink.quiet, ...more })
    return textWidth(text, more.size ?? small, more.bold)
  }
  write('Plan from above', [left, 42 * s], { size: 30 * s, bold: true, color: ink.text })
  const errors = plan.measurements.filter((m) => m.of !== 'floor' && !m.atMost).map((m) => m.metres - m.low)
  const date = /^\d{4}-\d{2}-\d{2}/.exec(plan.recordedAt)?.[0]
  const parts = [
    ...(date ? [`Scanned ${date}`] : []),
    ...(errors.length ? [`sizes likely within ${Math.max(...errors).toFixed(2)} m`] : []),
  ]
  const open = plan.walls.some((w) => [w.from, w.to].some((e) => e.is === 'open' || e.is === 'crossing'))
  if (open) parts.push('arrows mark where it may go on')
  if (missing) parts.push(`${missing} label${missing === 1 ? '' : 's'} left out`)
  const guessed = plan.walls.filter((w) => w.knownBy === 'shape')
  write(parts.join('  ·  '), [left, (guessed.length ? 71 : 78) * s])
  if (guessed.length)
    write(
      guessed.some((w) => w.parts.every((part) => part.status !== 'observed'))
        ? 'Walls come from shape alone. An orange one may be the front of a cupboard.'
        : 'Some walls come from shape alone, without a label.',
      [left, 95 * s],
      { color: ink.inferred },
    )

  const y = camera.height - 48 * s
  let x = left
  const box = (more: Partial<Extract<Mark, { kind: 'area' }>>, w = 30 * s, h = 18 * s) => {
    marks.push({
      kind: 'area',
      rings: [
        [
          [x, y - h / 2],
          [x + w, y - h / 2],
          [x + w, y + h / 2],
          [x, y + h / 2],
        ],
      ],
      ...more,
    })
    x += w + 10 * s
  }
  const word = (text: string) => {
    x += write(text, [x, y], { color: ink.text }) + 30 * s
  }
  box({ fill: ink.wall }, 30 * s, layout.wall * s)
  word('Observed')
  box({ fill: ink.paper, stroke: ink.inferred, width: 2.5 * s }, 30 * s, layout.wall * s)
  word('Inferred')
  const from = x
  box({ fill: ink.paper, stroke: ink.unseen, width: 1.5 * s })
  for (const d of [4, 13, 22])
    marks.push({
      kind: 'line',
      points: [
        [from + (d - 3) * s, y + 8 * s],
        [from + (d + 11) * s, y - 8 * s],
      ],
      stroke: ink.unseen,
      width: 1.5 * s,
    })
  word('Unseen')
  box({ fill: ink.floor, stroke: ink.unseen, width: 1 * s })
  word('Floor seen')

  const most = 230 * s
  const step = [10, 5, 2, 1, 0.5, 0.2, 0.1].find((m) => m * camera.pixelsPerMetre <= most) ?? 0.05
  const long = step * camera.pixelsPerMetre
  const right = camera.width - 150 * s
  const [a, b] = [right - long, right]
  marks.push(
    {
      kind: 'line',
      id: 'scale',
      points: [
        [a, y],
        [b, y],
      ],
      stroke: ink.text,
      width: 2.5 * s,
    },
    ...[a, b].map(
      (at): Mark => ({
        kind: 'line',
        id: 'scale',
        points: [
          [at, y - 8 * s],
          [at, y + 8 * s],
        ],
        stroke: ink.text,
        width: 2.5 * s,
      }),
    ),
  )
  write(`${step} m`, [(a + b) / 2, y - 20 * s], { color: ink.text, anchor: 'middle' })

  const corner: Point = [camera.width - 96 * s, y - 40 * s]
  for (const [name, dx, dy] of [
    ['X', 1, 0],
    ['Z', 0, 1],
  ] as const) {
    const tip: Point = [corner[0] + dx * 42 * s, corner[1] + dy * 42 * s]
    marks.push(
      { kind: 'line', id: 'axes', points: [corner, tip], stroke: ink.quiet, width: 2 * s },
      {
        kind: 'area',
        id: 'axes',
        rings: [
          [
            [tip[0] + dx * 10 * s, tip[1] + dy * 10 * s],
            [tip[0] + dy * 5 * s, tip[1] + dx * 5 * s],
            [tip[0] - dy * 5 * s, tip[1] - dx * 5 * s],
          ],
        ],
        fill: ink.quiet,
      },
    )
    write(name, [tip[0] + dx * 22 * s, tip[1] + dy * 23 * s], { anchor: 'middle' })
  }
  return marks
}

export async function answerPlan(opened: OpenedScan, scan: Scan, saved?: unknown, read = observePlan) {
  const wanted = saved === undefined ? undefined : readPlanReference(saved)
  if (wanted && wanted.recordingId !== opened.recordingId)
    throw new Refusal(
      'wrong_recording',
      'This plan belongs to another recording. Open its original scan.',
      'request',
      { expected: wanted.recordingId, actual: opened.recordingId },
    )
  const plan = await read(opened, scan)
  const own = planCamera(plan)
  const camera = wanted?.camera ?? own
  if (wanted) requireRoom(plan, camera, own)
  const { unlabelled, ...drawing } = drawPlan(plan, camera)
  const pixel = (at: XYZ): Flat => {
    const q = project(camera, at) as { x: number; y: number }
    return [Number(q.x.toFixed(2)), Number(q.y.toFixed(2))]
  }
  const { grid: _, measurements, ...rest } = plan
  const reference: PlanReference = { kind: 'plan', recordingId: opened.recordingId, camera }
  const metres = (v: number) => Number(v.toFixed(3)) + 0
  const { width, height, origin, pixelsPerMetre } = camera
  const result = {
    ...rest,
    camera,
    origin: { x: origin[0], z: origin[1], image: [0, 0] },
    bounds: {
      x: [origin[0], metres(origin[0] + width / pixelsPerMetre)],
      z: [origin[1], metres(origin[1] + height / pixelsPerMetre)],
      y: [camera.low, camera.high],
    },
    measurements: measurements.map((m) => ({ ...m, image: { from: pixel(m.from), to: pixel(m.to) } })),
    unlabelled,
    reference,
  }
  return { result, drawing: drawing as Drawing }
}

export type PlanAnswer = Awaited<ReturnType<typeof answerPlan>>['result']
