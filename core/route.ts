import type { PerspectiveCamera } from './camera.ts'
import { classes, observations, type Scan, type XYZ } from './capture.ts'
import { surface } from './geometry.ts'
import { type Anchor, type Document, geometryOf, type Vertex, type Weakness } from './proposal.ts'
import { type OpenedScan, Refusal, sampleReference } from './recording.ts'
import { type Geometry, locate, onTriangle, readyMesh, within } from './render.ts'
import { endVariance, limits as sizeLimits, pickEnd, sharedSigma } from './size.ts'
import { toUpright, uprightTurn } from './upright.ts'
import { roomCloud } from './view.ts'

export const routeLimits = {
  radiusMetres: 0.003,
  soldMetres: [0.5, 1, 1.5, 2, 3, 5, 7.5, 10, 15, 20, 25, 30, 50],
  surfaceMetres: 0.03,
  runMetres: 0.05,
  runDegrees: 35,
  solidMetres: 0.1,
  mostRadiusMetres: 0.5,
  mostClearanceMetres: 0.5,
  mostPathMetres: 500,
  mostSold: 100,
} as const

const stepMetres = 0.01
const matching = Math.SQRT1_2
const strayReadings = 3
const shortestSeenMetres = 0.03
const throughMetres = 0.35
const sinkMetres = 0.2

export type Slack = { metres: number } | { percent: number }
export type RouteOptions = {
  radiusMetres?: number
  clearanceMetres?: number
  slack?: Slack
  soldMetres?: number[]
}
export type RouteWanted = { document: Document; path: string }
export type State = 'clear' | 'touching' | 'blocked' | 'unknown'
export type Reason = 'outside_view' | 'no_depth' | 'hidden' | 'uncertain'

type Element = {
  from: 'mesh' | 'depth'
  normal: XYZ
  corners: XYZ[] | null
  centre: XYZ
  reach: number
  label: number
}
type PathLine = ReturnType<typeof geometryOf>['paths'][number]['vertices']
type Support = { normal: XYZ; on: XYZ; height: number }
type Contact = Support & { parallel: boolean }
type Collision = { kind: 'passes_through' | 'within_clearance'; element: Element; point: XYZ; gap: number }
type Sight = { frame: number; x: number; y: number; off: number }
type Piece = {
  segment: number
  a: number
  b: number
  state: State
  reason: Reason | null
  collision: Collision | null
  end: boolean
  near: Element | null
  gap: number
  views: number
  hidden: Sight | null
}

const round = (v: number) => Math.round(v * 1e4) / 1e4 + 0
const tidy = (p: XYZ) => p.map(round) as XYZ
const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const along = (p: XYZ, d: XYZ, t: number): XYZ => [p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t]
const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const size = (a: XYZ) => Math.sqrt(dot(a, a))
const unit = (a: XYZ): XYZ => {
  const n = size(a)
  return n ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0]
}
const shallow = Math.sin((routeLimits.runDegrees * Math.PI) / 180)

const bad = (message: string) => new Refusal('invalid_number', message, 'request')

function readOptions(options: RouteOptions) {
  const { slack, soldMetres } = options
  const most = routeLimits
  const radius = options.radiusMetres ?? most.radiusMetres
  const clearance = options.clearanceMetres ?? 0
  if (!(radius > 0 && radius <= most.mostRadiusMetres))
    throw bad(
      `Give the radius in metres, above 0 and at most ${most.mostRadiusMetres}. It is half the thickness.`,
    )
  if (!(clearance >= 0 && clearance <= most.mostClearanceMetres))
    throw bad(`Give the clearance in metres, from 0 to ${most.mostClearanceMetres}.`)
  if (slack) {
    const value = 'metres' in slack ? slack.metres : slack.percent
    if (!(Number.isFinite(value) && value >= 0 && value <= 1000))
      throw bad('Give the slack as metres or a percentage, from 0 to 1000.')
  }
  const sold = soldMetres ?? [...most.soldMetres]
  if (
    !sold.length ||
    sold.length > most.mostSold ||
    !sold.every((v) => Number.isFinite(v) && v > 0 && v <= 1e5)
  )
    throw bad(`Give the lengths sold as 1 to ${most.mostSold} numbers of metres above 0.`)
  return {
    radius,
    clearance,
    slack: slack ?? null,
    sold: [...new Set(sold)].sort((a, b) => a - b),
    given: {
      radius: options.radiusMetres !== undefined,
      clearance: options.clearanceMetres !== undefined,
      sold: soldMetres !== undefined,
    },
  }
}
type Options = ReturnType<typeof readOptions>

export async function routeGeometry(scan: Scan) {
  const stored = scan.meshes.length ? await surface(scan) : null
  const ready = stored?.indices.length ? readyMesh(scan, stored) : null
  const points = scan.frames.length ? await roomCloud(scan) : null
  const cloud = points?.radii.length ? points : null
  if (!ready && !cloud)
    throw new Refusal(
      'missing_geometry',
      'This scan has no mesh and no usable depth, so there is nothing to check a path against. Scan the room again.',
      'unavailable',
    )
  return { ready, cloud }
}
type RouteGeometry = Awaited<ReturnType<typeof routeGeometry>>

function elementsNear({ ready, cloud }: RouteGeometry, nodes: XYZ[], reach: number) {
  const cell = Math.max(0.1, reach)
  const span = 65536
  const key = (x: number, y: number, z: number) =>
    ((x + span / 2) * span + y + span / 2) * span + z + span / 2
  const at = (v: number) => Math.floor(v / cell)
  const cells = new Map<number, number[]>()
  const count = nodes.length - 1
  for (let i = 0; i < count; i++) {
    const [p, q] = [nodes[i], nodes[i + 1]]
    const [low, high] = [0, 1].map((side) =>
      [0, 1, 2].map((k) => (side ? at(Math.max(p[k], q[k]) + reach) : at(Math.min(p[k], q[k]) - reach))),
    )
    for (let x = low[0]; x <= high[0]; x++)
      for (let y = low[1]; y <= high[1]; y++)
        for (let z = low[2]; z <= high[2]; z++) {
          const list = cells.get(key(x, y, z))
          if (list) list.push(i)
          else cells.set(key(x, y, z), [i])
        }
  }
  const all = Array.from({ length: count }, (_, i) => i)
  const pieces: Element[][] = Array.from({ length: count }, () => [])
  const stamp = new Int32Array(count).fill(-1)
  let turn = 0
  const add = (low: number[], high: number[], make: () => Element) => {
    turn++
    const [x0, y0, z0, x1, y1, z1] = [...low, ...high].map(at)
    const volume = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1)
    let element: Element | null = null
    const visit = (list: number[] | undefined) => {
      if (!list) return
      for (const i of list) {
        if (stamp[i] === turn) continue
        stamp[i] = turn
        const [p, q] = [nodes[i], nodes[i + 1]]
        let outside = false
        for (let k = 0; k < 3; k++)
          if (Math.min(p[k], q[k]) - reach > high[k] || Math.max(p[k], q[k]) + reach < low[k]) outside = true
        if (outside) continue
        element ??= make()
        pieces[i].push(element)
      }
    }
    if (volume > 4 * cells.size) return visit(all)
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) visit(cells.get(key(x, y, z)))
  }
  if (ready) {
    const { mesh, normals } = ready
    const { positions: p, indices } = mesh
    const corner = (i: number): XYZ => [p[3 * indices[i]], p[3 * indices[i] + 1], p[3 * indices[i] + 2]]
    for (let i = 0; i < indices.length; i += 3) {
      const normal: XYZ = [normals[i], normals[i + 1], normals[i + 2]]
      if (!normal[0] && !normal[1] && !normal[2]) continue
      const [a, b, c] = [3 * indices[i], 3 * indices[i + 1], 3 * indices[i + 2]]
      add(
        [0, 1, 2].map((k) => Math.min(p[a + k], p[b + k], p[c + k])),
        [0, 1, 2].map((k) => Math.max(p[a + k], p[b + k], p[c + k])),
        () => {
          const corners = [corner(i), corner(i + 1), corner(i + 2)]
          return {
            from: 'mesh',
            normal,
            corners,
            centre: corners[0],
            reach: 0,
            label: mesh.categories[i / 3],
          }
        },
      )
    }
  }
  if (cloud) {
    const { positions: p, normals: n, radii } = cloud
    for (let i = 0; i < radii.length; i++) {
      const j = 3 * i
      const radius = Math.min(radii[i], routeLimits.surfaceMetres)
      add(
        [p[j] - radius, p[j + 1] - radius, p[j + 2] - radius],
        [p[j] + radius, p[j + 1] + radius, p[j + 2] + radius],
        () => ({
          from: 'depth',
          normal: unit([n[j], n[j + 1], n[j + 2]]),
          corners: null,
          centre: [p[j], p[j + 1], p[j + 2]],
          reach: radius,
          label: cloud.confidence[i],
        }),
      )
    }
  }
  return pieces
}

function closestOn(e: Element, p: XYZ): XYZ {
  if (e.corners) return onTriangle(e.corners, e.normal, p)
  const flat = along(p, e.normal, -dot(minus(p, e.centre), e.normal))
  const off = minus(flat, e.centre)
  return along(e.centre, off, Math.min(1, e.reach / (size(off) || 1)))
}

function approach(e: Element, a: XYZ, b: XYZ) {
  const ha = dot(minus(a, e.centre), e.normal),
    hb = dot(minus(b, e.centre), e.normal)
  if (ha > 0 !== hb > 0) {
    const point = along(a, minus(b, a), ha / (ha - hb))
    if (e.corners ? within(e.corners, point) : size(minus(point, e.centre)) <= e.reach)
      return { gap: 0, point }
  }
  let best = { gap: Infinity, point: a }
  for (const t of [0, 0.5, 1]) {
    const from = along(a, minus(b, a), t)
    const point = closestOn(e, from)
    const gap = size(minus(from, point))
    if (gap < best.gap) best = { gap, point }
  }
  return best
}

function contactsAt(node: XYZ, directions: XYZ[], near: Element[][], radius: number, sided: boolean) {
  const { surfaceMetres } = routeLimits
  const groups: { sum: XYZ; on: XYZ; height: number; weight: number }[] = []
  const seen = new Set<Element>()
  for (const list of near)
    for (const e of list) {
      if (seen.has(e)) continue
      seen.add(e)
      const signed = dot(minus(node, e.centre), e.normal)
      const height = sided ? signed : Math.abs(signed)
      if (Math.abs(height - radius) > surfaceMetres) continue
      const gap = size(minus(node, closestOn(e, node)))
      if (gap * gap - signed * signed > stepMetres * stepMetres) continue
      const normal = height === signed ? e.normal : (e.normal.map((v) => -v) as XYZ)
      const weight = e.from === 'mesh' ? strayReadings : 1
      const group = groups.find((g) => dot(unit(g.sum), normal) > matching)
      if (group) {
        const share = weight / (group.weight + weight)
        group.sum = along(group.sum, normal, weight)
        group.on = along(group.on, minus(along(node, normal, -height), group.on), share)
        group.height += (height - group.height) * share
        group.weight += weight
      } else
        groups.push({
          sum: along([0, 0, 0], normal, weight),
          on: along(node, normal, -height),
          height,
          weight,
        })
    }
  return groups
    .filter((g) => g.weight >= strayReadings)
    .map(({ sum, on, height }): Contact => {
      const normal = unit(sum)
      return { normal, on, height, parallel: directions.some((u) => Math.abs(dot(u, normal)) <= shallow) }
    })
}

function supportsOf(nodes: XYZ[], contacts: Contact[][]) {
  const { runMetres, surfaceMetres } = routeLimits
  const last = nodes.length - 1
  const step = (i: number) => size(minus(nodes[i + 1], nodes[i]))
  const like = (i: number, normal: XYZ, parallel: boolean) =>
    contacts[i].some((c) => (!parallel || c.parallel) && dot(c.normal, normal) > matching)
  const run = (from: number, normal: XYZ) => {
    let total = 0
    for (const way of [-1, 1]) {
      let misses = 0
      for (let i = from; i + way >= 0 && i + way <= last && misses < 3 && total < runMetres; i += way) {
        misses = like(i + way, normal, true) ? 0 : misses + 1
        if (!misses) total += step(Math.min(i, i + way))
      }
    }
    return total
  }
  let whole = 0
  for (let i = 0; i < last && whole < runMetres; i++) whole += step(i)
  const least = 0.8 * Math.min(runMetres, whole)
  const running = contacts.map((list, i) => list.map((c) => c.parallel && run(i, c.normal) >= least))
  return contacts.map((list, i) => {
    const held = list.filter((c, k) => {
      if (running[i][k]) return true
      for (const way of [-1, 1]) {
        let gone = 0
        for (let j = i + way; j >= 0 && j <= last && gone <= 2 * surfaceMetres; j += way) {
          if (!like(j, c.normal, false)) break
          if (contacts[j].some((o, n) => running[j][n] && dot(o.normal, c.normal) > matching)) return true
          gone += step(Math.min(j, j - way))
        }
      }
      return false
    })
    const chosen: Support[] = []
    for (const c of held.sort((a, b) => b.height - a.height))
      if (!chosen.some((other) => dot(other.normal, c.normal) < -0.5)) chosen.push(c)
    return chosen
  })
}

function lifted(node: XYZ, supports: Support[], radius: number) {
  return supports.reduce(
    (p, s) => along(p, s.normal, Math.max(0, routeLimits.surfaceMetres + radius - s.height)),
    node,
  )
}

function collisions(
  nodes: XYZ[],
  arc: Float64Array,
  near: Element[][],
  contacts: Contact[][],
  supports: Support[][],
  { radius, clearance }: Options,
  sided: boolean,
  inEquipment: (p: XYZ, end: 0 | 1) => boolean,
) {
  const { surfaceMetres, runMetres } = routeLimits
  const last = nodes.length - 1
  const raised = nodes.map((node, i) => lifted(node, supports[i], radius))
  const reach = Math.ceil(runMetres / stepMetres)
  const inside: [number, number] = [0, last]
  while (inside[0] < last && inEquipment(nodes[inside[0]], 0)) inside[0]++
  while (inside[1] > 0 && inEquipment(nodes[inside[1]], 1)) inside[1]--
  const start = arc[Math.min(inside[0], last)],
    finish = arc[Math.max(inside[1], 0)]
  const atEnd = (i: number, margin: number) => arc[i] <= start + margin || arc[i + 1] >= finish - margin
  type Touch = { element: Element; gap: number; point: XYZ }
  const touches = (i: number, line: XYZ[]): Touch[] =>
    near[i].flatMap((element) => {
      const { gap, point } = approach(element, line[i], line[i + 1])
      return gap < radius ? [{ element, gap, point }] : []
    })
  const direct = Array.from({ length: last }, (_, i) => touches(i, nodes))
  const held = Array.from({ length: last }, (_, i) =>
    supports[i].length || supports[i + 1].length ? touches(i, raised) : direct[i],
  )
  const alike = (a: XYZ, b: XYZ) => Math.abs(dot(a, b)) > matching
  const faceOf = (i: number, { element, point }: Touch) => {
    let sum: XYZ = [0, 0, 0],
      on: XYZ = [0, 0, 0],
      count = 0
    for (const e of near[i]) {
      const turn = dot(e.normal, element.normal)
      if (Math.abs(turn) <= matching) continue
      const spot = closestOn(e, point)
      if (size(minus(spot, point)) > surfaceMetres) continue
      sum = along(sum, e.normal, Math.sign(turn))
      on = along(on, spot, 1)
      count++
    }
    return { normal: unit(sum), on: along([0, 0, 0], on, 1 / count) }
  }
  const sinks = (i: number, { normal, on }: { normal: XYZ; on: XYZ }) => {
    let low = Infinity,
      high = -Infinity
    for (const way of [-1, 1])
      for (
        let j = way < 0 ? i : i + 1;
        j >= 0 && j <= last && Math.abs(arc[j] - arc[i]) <= sinkMetres;
        j += way
      ) {
        if (contacts[j].some((c) => alike(c.normal, normal))) continue
        const height = dot(minus(nodes[j], on), normal)
        low = Math.min(low, height)
        high = Math.max(high, height)
      }
    return low < -surfaceMetres || (!sided && high > surfaceMetres)
  }
  const carriesOn = (i: number, { element, point }: Touch) => {
    for (const way of [-1, 1])
      for (
        let j = way < 0 ? i : i + 1;
        j >= 0 && j < last && Math.abs(arc[j] - arc[i]) <= throughMetres;
        j += way
      )
        if (
          held[j].some(
            (h) =>
              alike(h.element.normal, element.normal) &&
              Math.abs(dot(minus(h.point, point), element.normal)) <= surfaceMetres,
          )
        )
          return true
    return false
  }
  const found: { collision: Collision | null; end: boolean }[] = []
  for (let i = 0; i < last; i++) {
    const [p, q, up, uq] = [nodes[i], nodes[i + 1], raised[i], raised[i + 1]]
    const u = unit(minus(q, p))
    const here = [...supports[i], ...supports[i + 1]]
    const before = supports[Math.max(0, i - reach)],
      after = supports[Math.min(last, i + 1 + reach)]
    const both = here.filter(
      (s, k) =>
        !here.slice(0, k).some((o) => dot(o.normal, s.normal) > matching) &&
        [before, after].every((side) => side.some((o) => dot(o.normal, s.normal) > matching)),
    )
    const meets = (touch: Touch) => {
      const face = faceOf(i, touch)
      const steep = Math.abs(dot(u, face.normal)) > shallow
      if (carriesOn(i, touch) && (steep || sinks(i, face))) return true
      if (!steep || here.some((s) => alike(s.normal, face.normal))) return false
      if (!both.length) return true
      return approach(touch.element, lifted(p, both, radius), lifted(q, both, radius)).gap < radius
    }
    let best: Collision | null = null
    let end = false
    const add = (kind: Collision['kind'], { element, point, gap }: Touch) => {
      if (atEnd(i, radius + surfaceMetres + (kind === 'within_clearance' ? clearance : 0))) {
        end = true
        return
      }
      const better =
        !best ||
        (kind === best.kind
          ? (element.from === 'mesh' && best.element.from !== 'mesh') ||
            (element.from === best.element.from && gap < best.gap)
          : kind === 'passes_through')
      if (better) best = { kind, element, point, gap }
    }
    for (const touch of direct[i]) if (meets(touch)) add('passes_through', touch)
    if (clearance > 0) {
      const wide = radius + clearance + surfaceMetres
      const lain: Support[] = []
      for (let j = i; j >= 0 && arc[i] - arc[j] <= wide; j--) lain.push(...supports[j])
      for (let j = i + 1; j <= last && arc[j] - arc[i + 1] <= wide; j++) lain.push(...supports[j])
      for (const element of near[i]) {
        const { gap, point } = approach(element, p, q)
        if (gap >= radius + clearance) continue
        const top = lain.length ? approach(element, up, uq).point : point
        if (lain.some((s) => dot(minus(top, s.on), s.normal) <= surfaceMetres)) continue
        add('within_clearance', { element, point, gap })
      }
    }
    found.push({ collision: best, end })
  }
  return found.map(({ collision, end }, i) => {
    if (!collision || collision.element.from === 'mesh') return { collision, end, stray: false }
    const { element, point } = collision
    const patch = near[i].filter(
      (e) =>
        e.from === 'depth' &&
        dot(e.normal, element.normal) > matching &&
        size(minus(e.centre, point)) <= 3 * element.reach,
    )
    return { collision, end, stray: patch.length < strayReadings }
  })
}

function around(u: XYZ, radius: number) {
  if (radius <= 0.01) return [[0, 0, 0] as XYZ]
  const side = unit(Math.abs(u[1]) < 0.9 ? [u[2], 0, -u[0]] : [0, u[2], -u[1]])
  const other: XYZ = [
    u[1] * side[2] - u[2] * side[1],
    u[2] * side[0] - u[0] * side[2],
    u[0] * side[1] - u[1] * side[0],
  ]
  const rings = Math.min(4, Math.ceil(radius / 0.03))
  return [
    [0, 0, 0] as XYZ,
    ...Array.from({ length: rings * 8 }, (_, i) => {
      const r = (radius * (1 + (i >> 3))) / rings
      const turn = ((i & 7) * Math.PI) / 4
      return along(along([0, 0, 0], side, r * Math.cos(turn)), other, r * Math.sin(turn))
    }),
  ]
}

async function look(
  scan: Scan,
  nodes: XYZ[],
  pieces: Piece[],
  supports: Support[][],
  { radius, clearance }: Options,
  sided: boolean,
) {
  const { surfaceMetres } = routeLimits
  const places = pieces.map((piece, i) => {
    const mid = along(nodes[piece.a], minus(nodes[piece.b], nodes[piece.a]), 0.5)
    const u = unit(minus(nodes[piece.b], nodes[piece.a]))
    const held = [...supports[i], ...supports[i + 1]]
    const { near } = piece
    const beside = !!near && piece.gap > radius + surfaceMetres
    const behind = beside && sided && dot(minus(mid, near.centre), near.normal) < 0
    const normals = held.length ? held.map((s) => s.normal) : near && !behind ? [near.normal] : []
    const points = around(u, radius + clearance)
      .map((off) => along(mid, off, 1))
      .filter((p, k) => !k || held.every((s) => dot(minus(p, s.on), s.normal) > surfaceMetres))
    return {
      mid,
      normals,
      points,
      beside,
      resting: held.length > 0,
      slack: radius + surfaceMetres * (beside ? 2 : 1),
      open: new Uint8Array(points.length),
      hits: 0,
      reached: 0,
      shown: 0,
      image: false,
      depth: false,
    }
  })
  const targets = pieces.flatMap((piece) =>
    piece.collision ? [{ point: piece.collision.point, normal: piece.collision.element.normal }] : [],
  )
  const sights = new Map<XYZ, Sight>()
  for (const [index, f] of scan.frames.entries()) {
    const { depth, confidence } = await observations(scan, f)
    const [fx, fy, cx, cy] = f.intrinsics
    const m = f.pose
    const eye: XYZ = [m[12], m[13], m[14]]
    const { width: w, height: h } = f
    const project = (p: XYZ) => {
      const dx = p[0] - eye[0],
        dy = p[1] - eye[1],
        dz = p[2] - eye[2]
      const d = -(m[8] * dx + m[9] * dy + m[10] * dz)
      if (d < 0.05) return null
      const x = cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / d,
        y = cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / d
      const gx = Math.round((x * w) / f.imageWidth),
        gy = Math.round((y * h) / f.imageHeight)
      if (gx < 1 || gy < 1 || gx > w - 2 || gy > h - 2) return null
      return { d, x, y, at: gy * w + gx }
    }
    const read = (at: number) => {
      const level = confidence[at]
      const d = depth.getFloat32(4 * at, true)
      return level > 0 && level <= 2 && d > 0 && Number.isFinite(d) ? d : 0
    }
    const sigma = (d: number, at: number) =>
      (sizeLimits.depthSigmaMetres + sizeLimits.depthSigmaPerMetre * d) *
      sizeLimits.confidenceFactor[confidence[at]]
    const passes = (d: number, at: number, margin: number) => {
      for (const row of [-w, 0, w])
        for (const column of [-1, 0, 1]) {
          const seen = read(at + row + column)
          if (!seen || seen - d < margin * sigma(d, at + row + column)) return false
        }
      return true
    }
    for (const [i, place] of places.entries()) {
      const piece = pieces[i]
      for (let k = 0; k < place.points.length; k++) {
        if (k && place.open[k]) continue
        const seen = project(place.points[k])
        if (!seen) {
          if (!k) break
          continue
        }
        const open = passes(seen.d, seen.at, k && place.resting ? -2 : 3)
        if (open && place.open[k] < 255) place.open[k]++
        if (k) continue
        place.image = true
        const d = read(seen.at)
        if (!d) continue
        place.depth = true
        const spread = 2 * sigma(seen.d, seen.at)
        if (!open && Math.abs(d - seen.d) <= spread) place.hits++
        const sight = minus(eye, place.mid)
        const facing = place.normals.length
          ? Math.max(
              ...place.normals.map((n) => (sided ? dot(n, sight) : Math.abs(dot(n, sight))) / size(sight)),
            )
          : 0
        const short = seen.d - d
        const slack = spread + place.slack / Math.max(0.35, facing)
        if (facing > 0.1 && short <= (place.beside ? spread : slack) && -short <= slack) place.reached++
        if (short <= spread) place.shown++
        else {
          const off = Math.hypot(seen.x / f.imageWidth - 0.5, seen.y / f.imageHeight - 0.5)
          if (!piece.hidden || off < piece.hidden.off)
            piece.hidden = { frame: index, x: seen.x, y: seen.y, off }
        }
      }
    }
    for (const { point, normal } of targets) {
      const seen = project(point)
      if (!seen) continue
      const d = read(seen.at)
      if (!d || Math.abs(d - seen.d) > 2 * sigma(seen.d, seen.at) + stepMetres) continue
      const sight = unit(minus(eye, point))
      const off =
        Math.hypot(seen.x / f.imageWidth - 0.5, seen.y / f.imageHeight - 0.5) +
        1 -
        Math.abs(dot(sight, normal))
      const known = sights.get(point)
      if (!known || off < known.off) sights.set(point, { frame: index, x: seen.x, y: seen.y, off })
    }
  }
  for (const [i, place] of places.entries()) {
    const piece = pieces[i]
    const passed = place.open[0]
    const all = place.open.every((n) => n > 0)
    const rest = place.open.subarray(1).every((n) => n > 0)
    piece.views = Math.max(passed, piece.near ? place.reached : 0)
    if (piece.state === 'blocked') continue
    const settled = !piece.reason && passed >= place.hits
    if (all && settled && (!piece.near || place.beside)) piece.state = 'clear'
    else if (piece.near && !piece.reason && rest && (place.reached || (passed && !place.beside)))
      piece.state = 'touching'
    else
      piece.reason ??= !place.image
        ? 'outside_view'
        : !place.depth
          ? 'no_depth'
          : !place.shown
            ? 'hidden'
            : 'uncertain'
  }
  return sights
}

function join(pieces: Piece[], arc: Float64Array) {
  const runs = () => {
    const list: { from: number; to: number; state: State }[] = []
    for (const [i, { state }] of pieces.entries()) {
      const last = list.at(-1)
      if (last?.state === state) last.to = i
      else list.push({ from: i, to: i, state })
    }
    return list
  }
  const long = ({ from, to }: { from: number; to: number }) => arc[to + 1] - arc[from]
  const set = ({ from, to }: { from: number; to: number }, change: Partial<Piece>) => {
    for (let i = from; i <= to; i++) Object.assign(pieces[i], change)
  }
  const blocked = runs().filter((r) => r.state === 'blocked')
  for (const [k, next] of blocked.entries()) {
    const gap = k && { from: blocked[k - 1].to + 1, to: next.from - 1 }
    if (!gap || long(gap) > routeLimits.solidMetres) continue
    if (pieces.slice(gap.from, gap.to + 1).some((p) => p.state === 'clear')) continue
    set(gap, { state: 'blocked', reason: null })
  }
  const list = runs()
  for (const [k, r] of list.entries())
    if (
      (r.state === 'clear' || r.state === 'touching') &&
      long(r) < shortestSeenMetres &&
      list[k - 1]?.state === 'unknown' &&
      list[k + 1]?.state === 'unknown'
    )
      set(r, { state: 'unknown', reason: 'uncertain' })
}

function sourceOf(document: Document, vertex: Vertex): { anchor: Anchor | null; name: string } {
  if ('point' in vertex)
    return {
      anchor: document.points.find((p) => p.id === vertex.point) ?? null,
      name: `point ${vertex.point}`,
    }
  if ('equipment' in vertex) {
    const e = document.equipment.find((item) => item.id === vertex.equipment)
    return {
      anchor: e && e.anchor === vertex.anchor ? e.position : null,
      name: `${vertex.anchor} of ${vertex.equipment}`,
    }
  }
  return { anchor: vertex, name: 'a place given by hand' }
}

type Doubt = 'assumed' | 'mesh_only' | Weakness

async function evidenceFor(scan: Scan, document: Document, vertices: Vertex[], line: PathLine) {
  return Promise.all(
    vertices.map(async (vertex, i) => {
      const { weakEvidence } = line[i]
      const { anchor, name } = sourceOf(document, vertex)
      const source = anchor?.status === 'observed' ? anchor.source : undefined
      if (!source || source.kind === 'mesh') {
        const because: Doubt[] = [source ? 'mesh_only' : 'assumed']
        return { name, source: source?.kind ?? null, end: null, off: null, because }
      }
      const pick = source.kind === 'pixel' ? source : source.reference[source.end][source.pair - 1]
      const end = await pickEnd(scan, { frame: pick.frame, x: pick.x, y: pick.y }, `Vertex ${i}`)
      const because: Doubt[] = weakEvidence
      return { name, source: source.kind, end, off: minus((anchor as Anchor).at, end.world), because }
    }),
  )
}

async function measured(scan: Scan, document: Document, vertices: Vertex[], placed: PathLine) {
  const evidence = await evidenceFor(scan, document, vertices, placed)
  const line = placed.map((v) => v.at)
  const doubts = (among: number[]) =>
    among.flatMap((vertex) => {
      const { because } = evidence[vertex]
      return because.length ? [{ vertex, because }] : []
    })
  const variance = (i: number, pull: XYZ) => {
    const { end, off, because } = evidence[i]
    const strength = size(pull)
    if (!end || !off || because.length) return null
    if (!strength) return 0
    const { depth, pick } = endVariance(scan, end, unit(pull))
    return (depth + pick) * strength ** 2 + dot(off, pull) ** 2
  }
  const directions = line.slice(1).map((p, i) => unit(minus(p, line[i])))
  const common = (i: number) => {
    const [a, b] = [evidence[i].end, evidence[i + 1].end]
    return a && b ? Math.hypot(...Object.values(sharedSigma(a, b, 'line'))) : null
  }
  const covered = (parts: (number | null)[], shared: (number | null)[]) => {
    if ([...parts, ...shared].includes(null)) return null
    const ends = (parts as number[]).reduce((n, v) => n + v, 0)
    const both = (shared as number[]).reduce((n, v) => n + v, 0)
    return round(sizeLimits.coverageFactor * Math.sqrt(ends + both ** 2))
  }
  const zero: XYZ = [0, 0, 0]
  return {
    segments: directions.map((u, i) => ({
      plusMinusMetres: covered([variance(i, u), variance(i + 1, u)], [common(i)]),
      unknownFrom: doubts([i, i + 1]),
    })),
    total: {
      plusMinusMetres: covered(
        line.map((_, i) => variance(i, minus(directions[i - 1] ?? zero, directions[i] ?? zero))),
        directions.map((_, i) => common(i)),
      ),
      unknownFrom: doubts([...evidence.keys()]),
    },
    vertices: evidence.map(({ name, source, end }) => ({
      name,
      source,
      ...(end
        ? {
            frame: end.frame,
            time: round(end.time),
            depthMetres: round(end.depth),
            depthPlusMinusMetres: round(sizeLimits.coverageFactor * end.sigmaDepth),
          }
        : {}),
    })),
  }
}

function buying(length: number, { slack, sold, given }: Options) {
  const extra = !slack ? 0 : 'metres' in slack ? slack.metres : (length * slack.percent) / 100
  const needed = length + extra
  const chosen = sold.find((v) => v >= needed - 1e-6) ?? null
  const reason = !slack ? 'no slack chosen' : 'metres' in slack ? 'slack' : `slack, ${slack.percent}%`
  const sum = `${round(length)} m path + ${round(extra)} m ${reason} = ${round(needed)} m`
  return {
    slack: {
      metres: round(extra),
      ...(slack && 'percent' in slack ? { percent: slack.percent } : {}),
      chosen: !!slack,
    },
    neededMetres: round(needed),
    purchaseMetres: chosen,
    spareMetres: chosen === null ? null : round(chosen - needed),
    sold: { metres: sold, from: given.sold ? 'given' : 'default' },
    rounding: 'Up to the next length sold, never down.',
    arithmetic:
      chosen === null
        ? `${sum}, longer than the longest length sold, ${sold[sold.length - 1]} m. Give longer lengths, or plan a join.`
        : `${sum}, bought as ${chosen} m`,
  }
}

function camera(scan: Scan, frame: number): PerspectiveCamera {
  const f = scan.frames[frame]
  return {
    kind: 'perspective',
    width: f.imageWidth,
    height: f.imageHeight,
    intrinsics: f.intrinsics as PerspectiveCamera['intrinsics'],
    pose: f.pose,
    near: 0.01,
    far: Infinity,
  }
}

const named = (e: Element) =>
  e.from === 'mesh'
    ? { from: 'mesh', class: classes[e.label] ?? 'unknown' }
    : { from: 'depth', confidence: e.label }

export async function checkRoute(
  opened: OpenedScan,
  scan: Scan,
  geometry: RouteGeometry,
  { document, path: id }: RouteWanted,
  given: RouteOptions = {},
) {
  const options = readOptions(given)
  const { radius, clearance } = options
  const { surfaceMetres } = routeLimits
  const { boxes, paths } = geometryOf(document)
  const path = paths.find((p) => p.id === id)
  const stored = document.paths.find((p) => p.id === id)
  if (!path || !stored)
    throw new Refusal(
      'path_not_found',
      paths.length
        ? `There is no path "${id}" here. Choose one of ${paths
            .slice(0, 20)
            .map((p) => p.id)
            .join(', ')}.`
        : `There is no path "${id}" here, and no other path. Add one with ./kumo proposal revise.`,
      'request',
      { paths: paths.slice(0, 20).map((p) => ({ id: p.id, name: p.name })) },
    )
  const line = path.vertices.map((v) => v.at)
  const lengths = line.slice(1).map((p, i) => size(minus(p, line[i])))
  const length = lengths.reduce((n, v) => n + v, 0)
  if (!(length > 1e-4))
    throw new Refusal(
      'empty_path',
      `Path "${id}" has no length: every vertex is the same place. Move one.`,
      'request',
    )
  if (length > routeLimits.mostPathMetres)
    throw new Refusal(
      'path_too_long',
      `Path "${id}" is ${round(length)} m. Kumo checks up to ${routeLimits.mostPathMetres} m at a time, so split it.`,
      'request',
    )
  const nodes: XYZ[] = [line[0]]
  const pieces: Piece[] = []
  for (const [segment, long] of lengths.entries()) {
    const count = Math.ceil(long / stepMetres - 1e-9)
    for (let k = 1; k <= count; k++) {
      nodes.push(
        k === count
          ? line[segment + 1]
          : along(line[segment], minus(line[segment + 1], line[segment]), k / count),
      )
      pieces.push({
        segment,
        a: nodes.length - 2,
        b: nodes.length - 1,
        state: 'unknown',
        reason: null,
        collision: null,
        end: false,
        near: null,
        gap: Infinity,
        views: 0,
        hidden: null,
      })
    }
  }
  const arc = new Float64Array(nodes.length)
  for (let i = 1; i < nodes.length; i++) arc[i] = arc[i - 1] + size(minus(nodes[i], nodes[i - 1]))

  const { ready, cloud } = geometry
  const sided = !ready || ready.winding.facing === 'kept' || ready.winding.facing === 'reversed'
  const near = elementsNear(geometry, nodes, 2 * radius + 3 * surfaceMetres + clearance)
  const directions = pieces.map((p) => unit(minus(nodes[p.b], nodes[p.a])))
  const contacts = nodes.map((node, i) =>
    contactsAt(
      node,
      [directions[i - 1], directions[i]].filter((u) => u),
      [near[i - 1] ?? [], near[i] ?? []],
      radius,
      sided,
    ),
  )
  const supports = supportsOf(nodes, contacts)
  const owners = [stored.vertices[0], stored.vertices[stored.vertices.length - 1]].map((v) =>
    'equipment' in v ? boxes.find((b) => b.id === v.equipment) : undefined,
  )
  const hits = collisions(nodes, arc, near, contacts, supports, options, sided, (p, end) => {
    const box = owners[end]
    if (!box) return false
    const off = minus(p, box.centre)
    return [box.width, box.height, box.depth].every((side, k) => {
      const axis: XYZ = [box.pose[4 * k], box.pose[4 * k + 1], box.pose[4 * k + 2]]
      return Math.abs(dot(off, axis)) <= side / 2 + 1e-6
    })
  })
  for (const [i, piece] of pieces.entries()) {
    const { collision, end, stray } = hits[i]
    piece.end = end
    piece.gap = radius + 2 * surfaceMetres
    for (const e of near[i]) {
      const { gap } = approach(e, nodes[piece.a], nodes[piece.b])
      if (gap > piece.gap || (gap === piece.gap && piece.near)) continue
      piece.gap = gap
      piece.near = e
    }
    if (!collision) continue
    if (stray) piece.reason = 'uncertain'
    else {
      piece.state = 'blocked'
      piece.collision = collision
    }
  }
  const sights = await look(scan, nodes, pieces, supports, options, sided)
  join(pieces, arc)

  const seenIn = (sight: Sight | undefined) => {
    if (!sight) return null
    const f = scan.frames[sight.frame]
    const [x, y] = toUpright(f, uprightTurn(scan, sight.frame), [Math.round(sight.x), Math.round(sight.y)])
    const { sampleId } = sampleReference(opened, 'image', sight.frame)
    return { frame: sight.frame, time: round(f.time), sampleId, x, y }
  }
  const drawn: Geometry | null = ready
    ? { look: 'surface', ...ready }
    : cloud
      ? { look: 'colour', cloud }
      : null
  const totals: Record<State, number> = { clear: 0, touching: 0, blocked: 0, unknown: 0 }
  const reasons: Partial<Record<Reason, number>> = {}
  const uncertainty = await measured(scan, document, stored.vertices, path.vertices)
  const segments = lengths.map((long, segment) => {
    const own = pieces.filter((p) => p.segment === segment)
    const base = own.length ? arc[own[0].a] : 0
    const groups: Piece[][] = []
    for (const piece of own) {
      const last = groups.at(-1)
      if (last?.[0].state === piece.state && last[0].reason === piece.reason) last.push(piece)
      else groups.push([piece])
    }
    const stretches = groups.map((group) => {
      const [first, last] = [group[0], group[group.length - 1]]
      const { state, reason } = first
      const stretch = arc[last.b] - arc[first.a]
      totals[state] += stretch
      if (reason && state === 'unknown') reasons[reason] = (reasons[reason] ?? 0) + stretch
      const place = {
        state,
        fromMetres: round(arc[first.a] - base),
        toMetres: round(arc[last.b] - base),
        lengthMetres: round(stretch),
        from: tidy(nodes[first.a]),
        to: tidy(nodes[last.b]),
      }
      if (state === 'clear') return { ...place, fewestViews: Math.min(...group.map((p) => p.views)) }
      if (state === 'touching') {
        const found = new Map(
          group.flatMap(({ near }) => {
            const surface = near && (near.from === 'mesh' ? named(near) : { from: 'depth' })
            return surface ? [[JSON.stringify(surface), surface]] : []
          }),
        )
        return {
          ...place,
          surfaces: [...found.values()],
          ...(group.some((p) => p.end) ? { endContact: true } : {}),
          fewestViews: Math.min(...group.map((p) => p.views)),
        }
      }
      if (state === 'blocked') {
        const found = new Map<string, Record<string, unknown>>()
        for (const { collision } of group) {
          if (!collision) continue
          const surface = named(collision.element)
          const key = `${collision.kind} ${JSON.stringify(surface)}`
          if (found.has(key)) continue
          found.set(key, {
            kind: collision.kind,
            ...surface,
            point: tidy(collision.point),
            ...(collision.kind === 'within_clearance'
              ? { gapMetres: round(Math.max(0, collision.gap - radius)) }
              : {}),
            seenIn: seenIn(sights.get(collision.point)),
          })
        }
        return { ...place, hits: [...found.values()] }
      }
      const middle = group[group.length >> 1]
      let hiddenBy: Record<string, unknown> | null = null
      if (reason === 'hidden' && middle.hidden && drawn) {
        const point = along(nodes[middle.a], minus(nodes[middle.b], nodes[middle.a]), 0.5)
        const spot = locate(camera(scan, middle.hidden.frame), drawn, null, point)
        if (spot.state === 'hidden' && spot.drawn) {
          const { depthMetres: _, world, ...surface } = spot.drawn
          hiddenBy = { ...surface, point: world, seenIn: seenIn(middle.hidden) }
        }
      }
      return { ...place, reason: reason ?? 'uncertain', ...(hiddenBy ? { hiddenBy } : {}) }
    })
    const delta = minus(line[segment + 1], line[segment])
    return {
      index: segment,
      from: line[segment],
      to: line[segment + 1],
      lengthMetres: round(long),
      riseMetres: round(delta[1]),
      levelMetres: round(Math.hypot(delta[0], delta[2])),
      ...uncertainty.segments[segment],
      stretches,
    }
  })
  const vertices = path.vertices.map((v, i) => ({ index: i, ...v, evidence: uncertainty.vertices[i] }))
  const ends = [vertices[0], vertices[vertices.length - 1]].map((v, k) => ({
    end: k ? 'finish' : 'start',
    at: v.at,
    status: v.status,
    weakEvidence: v.weakEvidence,
    connectsTo: v.equipment
      ? { equipment: v.equipment, anchor: v.anchor }
      : v.point
        ? { point: v.point }
        : null,
  }))
  const blocked = segments.flatMap((s) =>
    s.stretches.flatMap((t) =>
      'hits' in t ? [{ segment: s.index, fromMetres: t.fromMetres, toMetres: t.toMetres, hits: t.hits }] : [],
    ),
  )
  const words: Record<Reason, string> = {
    outside_view: 'no camera looked there',
    no_depth: 'cameras looked there but recorded no usable depth',
    hidden: 'something stood in front of it in every view',
    uncertain: 'the depth readings there were too few, too close to a surface or disagreed',
  }
  const doubtWords: Record<Doubt, string> = {
    assumed: 'assumed',
    mesh_only: 'from the mesh, which records no error',
    edge: 'picked on an edge between two surfaces',
    low_confidence: 'low depth confidence',
  }
  const purchase = buying(length, options)
  const attention = [
    ...blocked.map(({ segment, fromMetres, toMetres }) => ({
      code: 'blocked',
      message: `Segment ${segment} is blocked from ${fromMetres} to ${toMetres} m along it. Move the path there.`,
    })),
    ...Object.entries(reasons).map(([reason, metres]) => ({
      code: 'unknown',
      reason,
      metres: round(metres),
      message: `${round(metres)} m is unknown: ${words[reason as Reason]}. Look at it on site.`,
    })),
    ...ends.flatMap(({ end, status, weakEvidence, connectsTo }) => [
      ...(status === 'assumed'
        ? [{ code: 'assumed_end', message: `The ${end} is an assumed place, not one seen in the scan.` }]
        : []),
      ...(weakEvidence.length
        ? [
            {
              code: 'weak_end',
              message: `The ${end} was seen, but not firmly: ${weakEvidence.map((w) => doubtWords[w]).join(' and ')}. Pick it again in a clearer view.`,
            },
          ]
        : []),
      ...(connectsTo
        ? []
        : [{ code: 'loose_end', message: `The ${end} is not joined to any equipment or named point.` }]),
    ]),
    ...(uncertainty.total.plusMinusMetres === null
      ? [
          {
            code: 'unknown_error',
            message: `The length is exact for this proposal, but its error in the real room is unknown, because these vertices have no firm depth reading: ${uncertainty.total.unknownFrom.map((u) => `${u.vertex} (${u.because.map((b) => doubtWords[b]).join(', ')})`).join(', ')}.`,
          },
        ]
      : []),
    ...(purchase.purchaseMetres === null
      ? [{ code: 'longer_than_sold', message: 'No length sold is long enough.' }]
      : []),
  ]
  const only =
    'Only scanned surfaces and recorded depth were checked. Glass, shiny and thin things can be missing from a scan, and proposed equipment is not checked. This does not say the run can be installed.'
  return {
    path: { id: path.id, name: path.name, kind: path.kind },
    units: 'metres' as const,
    length: {
      totalMetres: round(length),
      riseMetres: round(segments.reduce((n, s) => n + Math.max(0, s.riseMetres), 0)),
      fallMetres: round(segments.reduce((n, s) => n + Math.max(0, -s.riseMetres), 0)),
      levelMetres: round(segments.reduce((n, s) => n + s.levelMetres, 0)),
      ...uncertainty.total,
      coverage: uncertainty.total.plusMinusMetres === null ? null : 0.95,
    },
    purchase,
    summary: {
      result: blocked.length ? 'blocked' : totals.unknown > 1e-6 ? 'partly_unknown' : 'no_obstruction_found',
      blockedPlaces: blocked.length,
      metres: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round(v)])) as Record<
        State,
        number
      >,
      unknownBecause: Object.fromEntries(Object.entries(reasons).map(([k, v]) => [k, round(v)])),
      attention,
      checked: only,
    },
    ends,
    vertices,
    segments,
    assumptions: {
      radiusMetres: radius,
      radiusFrom: options.given.radius ? 'given' : 'default',
      clearanceMetres: clearance,
      clearanceFrom: options.given.clearance ? 'given' : 'default',
      surfaceToleranceMetres: surfaceMetres,
      checkedAgainst: { mesh: !!ready, depth: !!cloud, frames: scan.frames.length },
      ...(ready ? { meshFacing: ready.winding } : {}),
      recordingStatus: opened.status,
    },
  }
}
export type Route = Awaited<ReturnType<typeof checkRoute>>

export function compareRoutes(from: Route, to: Route) {
  const side = (r: Route) => ({
    lengthMetres: r.length.totalMetres,
    plusMinusMetres: r.length.plusMinusMetres,
    neededMetres: r.purchase.neededMetres,
    purchaseMetres: r.purchase.purchaseMetres,
    result: r.summary.result,
    blockedPlaces: r.summary.blockedPlaces,
    blockedMetres: r.summary.metres.blocked,
    unknownMetres: r.summary.metres.unknown,
    touchingMetres: r.summary.metres.touching,
    clearMetres: r.summary.metres.clear,
  })
  const [a, b] = [side(from), side(to)]
  const change = Object.fromEntries(
    Object.entries(a).flatMap(([key, before]) => {
      const after = b[key as keyof typeof b]
      if (key === 'result' || key === 'plusMinusMetres') return []
      return [[key, typeof before === 'number' && typeof after === 'number' ? round(after - before) : null]]
    }),
  )
  return { from: a, to: b, change }
}
