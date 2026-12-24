import { lookAt, type PerspectiveCamera, type PlanCamera, project } from './camera.ts'
import { photo, type Scan, type XYZ } from './capture.ts'
import {
  type Backdrop,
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
import { answerPlan, ink } from './drawplan.ts'
import {
  chooseFrame,
  chooseView,
  depthReading,
  type Item,
  itemsOf,
  type Layout,
  narrowed,
  outlineOf,
  planSight,
  sightFrom,
  sizedTo,
  type State,
  type Trace,
  traceItem,
  uprightCamera,
} from './overlay.ts'
import { type OpenedScan, sampleReference } from './recording.ts'
import { type Geometry, load, openView, type Render } from './render.ts'
import { Refusal } from './select.ts'

export const pictures = ['plan', 'view', 'photograph'] as const
export type PictureKind = (typeof pictures)[number]
export type Proposed = {
  proposal: { id: string; name: string }
  alternative: { id: string; name: string }
  revision: number
  latestRevision: number
  reference: { recordingId: string; proposal: string; alternative: string; revision: number }
  geometry: Layout
}
export type OverlayRequest = { pictures?: readonly PictureKind[]; frame?: number; view?: unknown }

export const proposedInk = {
  base: '#c8106e',
  light: '#ee6fab',
  dark: '#94094f',
  quiet: '#df7fb0',
  halo: '#ffffff',
  card: '#ffffff',
}
const sheet = { width: 1200, tall: 960, planTop: 104, planFoot: 92, text: 23, small: 20, labels: 40 }
const sun: XYZ = [0.35, 0.8, 0.49]

type AnyCamera = PerspectiveCamera | PlanCamera
type Drawn = { item: Item; trace: Trace }

const at = (camera: AnyCamera, point: XYZ): Point | null => {
  const p = project(camera, point)
  return p && Math.abs(p.x) < 1e5 && Math.abs(p.y) < 1e5 ? [p.x, p.y] : null
}
const line = (camera: AnyCamera, points: XYZ[]) =>
  points.flatMap((p) => {
    const q = at(camera, p)
    return q ? [q] : []
  })

function metres(v: number) {
  const text = v < 0.095 ? String(Number(v.toFixed(3))) : v.toFixed(2)
  return text === '0' ? '0.001' : text
}

function shorten(text: string, most: number, size: number, bold = false) {
  if (textWidth(text, size, bold) <= most) return text
  const letters = [...text]
  while (letters.length > 1 && textWidth(`${letters.join('').trimEnd()}…`, size, bold) > most) letters.pop()
  return `${letters.join('').trimEnd()}…`
}

function wrapped(text: string, most: number, size: number) {
  if (textWidth(text, size, true) <= most) return [text]
  const words = text.split(' ')
  let count = words.length - 1
  while (count > 0 && textWidth(words.slice(0, count).join(' '), size, true) > most) count--
  if (!count) return [shorten(text, most, size, true)]
  return [words.slice(0, count).join(' '), shorten(words.slice(count).join(' '), most, size, true)]
}

export function labelOf(item: Item) {
  if (item.type === 'equipment') {
    const { width, height, depth, dimensionsFrom } = item.box
    const size = [width, depth, height].map(metres).join(' × ')
    return { name: item.name, detail: `${size} m${dimensionsFrom === 'assumed' ? ', assumed' : ''}` }
  }
  if (item.type === 'path') return { name: item.name, detail: `${metres(item.path.lengthMetres)} m long` }
  const { status, weakEvidence } = item.point
  const detail =
    status === 'assumed'
      ? 'Assumed place'
      : weakEvidence.length
        ? 'Place seen, weak reading'
        : 'Place seen in the scan'
  return { name: item.name, detail }
}

function blend(from: string, to: string, t: number) {
  const part = (hex: string, i: number) => Number.parseInt(hex.slice(i, i + 2), 16)
  return `#${[1, 3, 5]
    .map((i) =>
      Math.round(part(from, i) + (part(to, i) - part(from, i)) * t)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`
}

function lines(camera: AnyCamera, item: Item, trace: Trace, s: number) {
  const quiet: Mark[] = [],
    loud: Mark[] = []
  const thick = (item.type === 'path' ? 6 : 2.5) * s
  for (const { state, points } of trace.runs) {
    const drawn = line(camera, points)
    if (drawn.length < 2 || state === 'outside') continue
    const mark = (stroke: string, width: number, halo?: string): Mark => ({
      kind: 'line',
      id: item.id,
      points: drawn,
      stroke,
      width,
      round: true,
      ...(halo ? { halo } : {}),
    })
    if (state === 'visible')
      loud.push(
        mark(
          item.type === 'path' ? proposedInk.base : proposedInk.dark,
          thick,
          item.type === 'path' ? proposedInk.halo : undefined,
        ),
      )
    else if (state === 'hidden') quiet.push(mark(proposedInk.quiet, 3 * s))
    else quiet.push(mark(proposedInk.quiet, 6 * s), mark(proposedInk.halo, 2.5 * s))
  }
  return { quiet, loud }
}

function solid(camera: AnyCamera, item: Item, trace: Trace, s: number) {
  const quiet: Mark[] = [],
    loud: Mark[] = [],
    halo: Mark[] = []
  const rings = (all: XYZ[][]) => all.map((ring) => line(camera, ring)).filter((ring) => ring.length > 2)
  for (const face of trace.faces) {
    const inside = rings(face.inside),
      visible = rings(face.visible)
    if (inside.length && face.visible.length !== face.inside.length)
      quiet.push({ kind: 'area', id: item.id, rings: inside, fill: proposedInk.base, opacity: 0.16 })
    if (!visible.length) continue
    const light = Math.max(0, face.normal[0] * sun[0] + face.normal[1] * sun[1] + face.normal[2] * sun[2])
    halo.push({ kind: 'area', id: item.id, rings: visible, stroke: proposedInk.halo, width: 7 * s })
    loud.push({
      kind: 'area',
      id: item.id,
      rings: visible,
      fill: blend(proposedInk.base, proposedInk.light, light),
    })
  }
  return { quiet, loud: [...halo, ...loud] }
}

function subject(camera: AnyCamera, drawn: Drawn[], s: number) {
  const eye = camera.kind === 'plan' ? null : camera.pose.slice(12, 15)
  const far = ({ item }: Drawn) => {
    const points = outlineOf(item)
    const middle = [0, 1, 2].map((k) => points.reduce((n, p) => n + p[k], 0) / points.length)
    return eye ? Math.hypot(...middle.map((v, k) => v - eye[k])) : -middle[1]
  }
  const ordered = [...drawn].sort((a, b) => far(b) - far(a))
  const under: Mark[] = [],
    boxes: Mark[] = [],
    over: Mark[] = []
  for (const { item, trace } of ordered) {
    const { quiet, loud } = lines(camera, item, trace, s)
    if (item.type === 'equipment') {
      const faces = solid(camera, item, trace, s)
      under.push(...faces.quiet, ...quiet)
      boxes.push(...faces.loud, ...loud)
    } else if (item.type === 'path') {
      under.push(...quiet)
      over.push(...loud)
      const states = new Map(
        trace.runs.flatMap((run) => run.points.map((p) => [p.join(), run.state] as const)),
      )
      for (const vertex of item.path.vertices) {
        const place = at(camera, vertex.at)
        if (place && states.get(vertex.at.join()) === 'visible')
          over.push({
            kind: 'dot',
            id: item.id,
            at: place,
            radius: 5.5 * s,
            fill: proposedInk.dark,
            halo: proposedInk.halo,
          })
      }
    }
  }
  for (const { item, trace } of ordered) {
    if (item.type !== 'point') continue
    const place = at(camera, item.point.at)
    const { state } = trace.runs[0]
    if (!place || state === 'outside') continue
    if (state === 'visible')
      over.push({
        kind: 'dot',
        id: item.id,
        at: place,
        radius: 9 * s,
        fill: proposedInk.base,
        halo: proposedInk.halo,
      })
    else
      over.push(
        { kind: 'dot', id: item.id, at: place, radius: 8 * s, fill: proposedInk.quiet },
        {
          kind: 'dot',
          id: item.id,
          at: place,
          radius: 5 * s,
          fill: state === 'hidden' ? '#fbe6f0' : proposedInk.halo,
        },
      )
  }
  return [...under, ...boxes, ...over]
}

const mid = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]

type Taken = { words: Slab[]; sizes: Slab[]; walls: Slab[] }
type Spot = { cost: number; card: Slab; leader: Slab; from: Point; to: Point }

function solidsOf(camera: AnyCamera, { item, trace }: Drawn, s: number): Slab[] {
  const slabs: Slab[] = []
  const add = (points: Point[], thick: number) => {
    let from = points[0]
    for (const [i, to] of points.entries()) {
      if (!i || (Math.hypot(to[0] - from[0], to[1] - from[1]) < 14 * s && i < points.length - 1)) continue
      slabs.push(lineSlab([from, to], thick))
      from = to
    }
  }
  if (item.type === 'point') {
    const place = at(camera, item.point.at)
    return place && trace.runs[0].state !== 'outside'
      ? [{ x: place[0], y: place[1], width: 24 * s, height: 24 * s, angle: 0 }]
      : []
  }
  for (const run of trace.runs)
    if (run.state !== 'outside') add(line(camera, run.points), (item.type === 'path' ? 18 : 10) * s)
  for (const { corners } of trace.faces) {
    const ring = line(camera, corners)
    if (ring.length === 4) {
      const middles = [0, 1, 2, 3].map((i) => mid(ring[i], ring[(i + 1) % 4]))
      slabs.push(
        lineSlab(
          [middles[0], middles[2]],
          Math.hypot(middles[1][0] - middles[3][0], middles[1][1] - middles[3][1]) / 2,
        ),
      )
    }
  }
  return slabs
}

function anchorsOf(camera: AnyCamera, { item, trace }: Drawn): Point[] {
  const within = ([x, y]: Point) => x > 0 && y > 0 && x < camera.width && y < camera.height
  if (item.type === 'point') return line(camera, [item.point.at]).filter(within)
  const order: State[] = ['visible', 'unknown', 'hidden']
  if (item.type === 'equipment') {
    const rings = trace.faces.flatMap((face) => (face.visible.length ? face.visible : []))
    const shown = (rings.length ? rings : trace.faces.flatMap((face) => face.inside)).map((ring) =>
      line(camera, ring),
    )
    const middles = shown.map((ring): [Point, number] => {
      const middle: Point = [0, 1].map(
        (k) => ring.reduce((n, p) => n + p[k], 0) / (ring.length || 1),
      ) as Point
      const size = Math.max(0, ...ring.map((p) => Math.hypot(p[0] - middle[0], p[1] - middle[1])))
      return [middle, size]
    })
    return middles
      .filter(([middle]) => within(middle))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 1)
      .map(([middle]) => middle)
  }
  for (const state of order) {
    const places = trace.runs
      .flatMap((run) => (run.state === state ? line(camera, run.points) : []))
      .filter(within)
    if (places.length)
      return [0.5, 0.35, 0.65, 0.2, 0.8].map((t) => places[Math.round(t * (places.length - 1))])
  }
  return []
}

function callouts(
  camera: AnyCamera,
  drawn: Drawn[],
  { words, sizes, walls }: Taken,
  [top, bottom]: [number, number],
  s: number,
) {
  const [size, small] = [sheet.text * s, sheet.small * s]
  const pad: Point = [11 * s, 8 * s]
  const solids = drawn.map((one) => solidsOf(camera, one, s))
  const wanted = drawn.flatMap((one, n) => {
    const anchors = anchorsOf(camera, one)
    if (!anchors.length) return []
    const label = labelOf(one.item)
    const most = Math.min(330 * s, camera.width * 0.42)
    const names = wrapped(label.name, most, size),
      detail = shorten(label.detail, most, small)
    const width =
      Math.max(...names.map((name) => textWidth(name, size, true)), textWidth(detail, small)) + 2 * pad[0]
    const height = names.length * size * 1.18 + small * 1.18 + 2 * pad[1]
    const spots: Spot[] = []
    for (const [order, from] of anchors.entries())
      for (let k = 0; k < 24; k++) {
        const angle = (k * Math.PI) / 12
        const u: Point = [Math.cos(angle), Math.sin(angle)]
        const reach = Math.min(
          width / 2 / Math.max(1e-6, Math.abs(u[0])),
          height / 2 / Math.max(1e-6, Math.abs(u[1])),
        )
        for (const gap of [34, 50, 70, 95, 125, 160, 205, 260, 330]) {
          const away = gap * s + reach
          const card: Slab = { x: from[0] + u[0] * away, y: from[1] + u[1] * away, width, height, angle: 0 }
          const [x0, y0, x1, y1] = [
            card.x - width / 2,
            card.y - height / 2,
            card.x + width / 2,
            card.y + height / 2,
          ]
          if (x0 < 12 * s || x1 > camera.width - 12 * s || y0 < top || y1 > bottom) continue
          const to: Point = [from[0] + u[0] * gap * s, from[1] + u[1] * gap * s]
          const leader = lineSlab([from, to], 6 * s)
          const roomy = { ...card, width: width + 12 * s, height: height + 12 * s }
          const covers = solids.flat().filter((slab) => slabsTouch(slab, roomy)).length
          const crosses = solids.reduce(
            (sum, all, m) => sum + (m !== n && all.some((slab) => slabsTouch(slab, leader)) ? 1 : 0),
            0,
          )
          const touching = (all: Slab[], one: Slab) => all.filter((slab) => slabsTouch(slab, one)).length
          const over =
            touching(words, card) * 14 + touching(sizes, card) * 8 + (touching(walls, card) ? 5 : 0)
          const through = touching(words, leader) * 10 + touching(sizes, leader) * 2
          spots.push({
            cost: gap / 40 + order * 0.4 + covers * 25 + crosses * 6 + over + through,
            card,
            leader,
            from,
            to,
          })
        }
      }
    spots.sort((a, b) => a.cost - b.cost)
    return [{ id: one.item.id, names, detail, spots: spots.filter((spot) => spot.cost < 60).slice(0, 240) }]
  })
  let best: { cost: number; placed: Map<string, Spot> } | null = null
  const attempt = (order: typeof wanted) => {
    const placed = new Map<string, Spot>()
    let cost = 0
    for (const one of order) {
      const others = [...placed.values()]
      const spot = one.spots.find(({ card, leader }) =>
        others.every(
          (other) =>
            !slabsTouch({ ...card, width: card.width + 10 * s, height: card.height + 10 * s }, other.card) &&
            !slabsTouch(card, other.leader) &&
            !slabsTouch(leader, other.card) &&
            !slabsTouch(leader, other.leader),
        ),
      )
      if (spot) placed.set(one.id, spot)
      cost += spot?.cost ?? 100
    }
    if (!best || cost < best.cost) best = { cost, placed }
    return placed
  }
  const few = wanted.slice(0, sheet.labels)
  if (few.length > 5) {
    let order = few
    for (let round = 0; round < 60; round++) {
      const placed = attempt(order)
      const left = order.filter((one) => !placed.has(one.id))
      const rest = order.filter((one) => placed.has(one.id))
      const turn = 1 + (round % Math.max(1, rest.length - 1))
      order = [...left, ...rest.slice(turn), ...rest.slice(0, turn)]
    }
  } else {
    const walk = (rest: typeof wanted, order: typeof wanted) => {
      if (!rest.length) attempt(order)
      for (const one of rest)
        walk(
          rest.filter((other) => other !== one),
          [...order, one],
        )
    }
    walk(few, [])
  }
  const placed = (best as { placed: Map<string, Spot> } | null)?.placed ?? new Map<string, Spot>()
  const leaders: Mark[] = [],
    cards: Mark[] = []
  for (const { id, names, detail } of few) {
    const spot = placed.get(id)
    if (!spot) continue
    const { card, from, to } = spot
    leaders.push(
      { kind: 'line', id, points: [from, to], stroke: ink.text, width: 2 * s, halo: proposedInk.halo },
      { kind: 'dot', id, at: from, radius: 4 * s, fill: ink.text, halo: proposedInk.halo },
    )
    const [x, y] = [card.x - card.width / 2, card.y - card.height / 2]
    cards.push(
      {
        kind: 'area',
        id,
        rings: [slabCorners(card)],
        fill: proposedInk.card,
        stroke: ink.text,
        width: 1.5 * s,
      },
      ...names.map(
        (text, n): Mark => ({
          kind: 'text',
          id,
          at: [x + pad[0], y + pad[1] + size * (0.59 + 1.18 * n)],
          text,
          size,
          color: ink.text,
          bold: true,
        }),
      ),
      {
        kind: 'text',
        id,
        at: [x + pad[0], y + pad[1] + names.length * size * 1.18 + small * 0.62],
        text: detail,
        size: small,
        color: ink.quiet,
      },
    )
  }
  const cover = [...solids.flat(), ...[...placed.values()].map((spot) => spot.card)]
  return { marks: [...leaders, ...cards], labelled: new Set(placed.keys()), cover }
}

type Key = 'proposed' | 'hidden' | 'unknown' | 'unscanned' | 'leftOut'

function strip(camera: AnyCamera, title: string, what: string, keys: Key[], notes: string[], s: number) {
  const top = camera.height
  const left = 28 * s
  const small = sheet.small * s
  const width = camera.width
  const marks: Mark[] = []
  const row = (n: number) => top + (34 + n * 38) * s
  const write = (text: string, place: Point, more: Partial<Extract<Mark, { kind: 'text' }>> = {}) => {
    marks.push({ kind: 'text', at: place, text, size: small, color: ink.quiet, ...more })
    return textWidth(text, more.size ?? small, more.bold)
  }
  const right = write(what, [width - left, row(0)], { anchor: 'end' })
  write(shorten(title, width - 3 * left - right, sheet.text * s, true), [left, row(0)], {
    size: sheet.text * s,
    bold: true,
    color: ink.text,
  })
  let x = left,
    n = 1
  const words: Record<Key, string> = {
    proposed: 'Proposed, not in the room',
    hidden: 'Proposed, behind something',
    unknown: 'Proposed, may be hidden',
    unscanned: 'Not scanned',
    leftOut: 'Seen from behind, left out',
  }
  for (const key of keys) {
    const long = 34 * s
    const wide = long + 10 * s + textWidth(words[key], small)
    if (x > left && x + wide > width - left) {
      x = left
      n++
    }
    const y = row(n)
    const ends: Point[] = [
      [x + 3 * s, y],
      [x + long - 3 * s, y],
    ]
    const box = (more: Partial<Extract<Mark, { kind: 'area' }>>): Mark => ({
      kind: 'area',
      rings: [slabCorners({ x: x + long / 2, y, width: long, height: 18 * s, angle: 0 })],
      stroke: ink.unseen,
      width: 1 * s,
      ...more,
    })
    const stroke = (color: string, wide: number): Mark => ({
      kind: 'line',
      points: ends,
      stroke: color,
      width: wide * s,
      round: true,
    })
    if (key === 'proposed') marks.push(stroke(proposedInk.base, 7))
    if (key === 'hidden') marks.push(stroke(proposedInk.quiet, 3))
    if (key === 'unknown') marks.push(stroke(proposedInk.quiet, 6), stroke(proposedInk.halo, 2.5))
    if (key === 'unscanned') {
      marks.push(box({ fill: '#eeeeee' }))
      for (const d of [8, 16, 24])
        marks.push({
          kind: 'line',
          points: [
            [x + (d - 5) * s, y + 8 * s],
            [x + (d + 9) * s, y - 8 * s],
          ],
          stroke: '#c4c4c4',
          width: 1 * s,
        })
    }
    if (key === 'leftOut') {
      marks.push(box({ fill: '#d6dcec' }))
      for (const d of [7, 17, 27])
        for (const e of [-4, 4])
          marks.push({ kind: 'dot', at: [x + d * s, y + e * s], radius: 1.3 * s, fill: '#7884a8' })
    }
    write(words[key], [x + long + 10 * s, y], { color: ink.text })
    x += wide + 30 * s
  }
  for (const note of notes) write(shorten(note, width - 2 * left, small), [left, row(++n)])
  const height = Math.round((34 + n * 38 + 30) * s)
  const paper = (from: number, to: number, fill: string): Mark => ({
    kind: 'area',
    rings: [
      [
        [-1, from],
        [width, from],
        [width, to],
        [-1, to],
      ],
    ],
    fill,
  })
  return {
    height,
    marks: [paper(top - 0.5, top + height, ink.paper), paper(top - 0.5, top + 1 * s, ink.unseen), ...marks],
  }
}

function report(camera: AnyCamera, { item, trace }: Drawn, labelled: Set<string>) {
  const pixel = (point: XYZ) => at(camera, point)?.map((v) => Math.round(v * 10) / 10 + 0) ?? null
  const { visible, hidden, unknown, outside } = trace.shares
  return {
    id: item.id,
    type: item.type,
    label: labelOf(item),
    labelled: labelled.has(item.id),
    share:
      camera.kind === 'plan'
        ? { visible, hidden: null, unknown: null, outside }
        : { visible, hidden, unknown, outside },
    ...(hidden + unknown > 0 && trace.hiddenBy.length ? { because: trace.hiddenBy } : {}),
    image:
      item.type === 'equipment'
        ? { centre: pixel(item.box.centre), corners: item.box.corners.map(pixel) }
        : item.type === 'path'
          ? { vertices: item.path.vertices.map((v) => pixel(v.at)) }
          : { at: pixel(item.point.at) },
  }
}

type Page = {
  kind: 'drawn' | 'rendered' | 'photograph'
  what: string
  drawn: Drawn[]
  taken?: Taken
  area?: [number, number]
  keys?: Key[]
  background?: Mark[]
  backdrop?: Omit<Backdrop, 'data'> & { data?: Uint8Array }
}

function finish(camera: AnyCamera, proposed: Proposed, page: Page) {
  const s = camera.width / sheet.width < 1 ? (camera.width / sheet.width + 1) / 2 : 1
  const { drawn, taken = { words: [], sizes: [], walls: [] }, area = [12 * s, camera.height - 12 * s] } = page
  const labels = callouts(camera, drawn, taken, area, s)
  const covered = (page.background ?? []).filter(
    (mark) => mark.kind === 'text' && labels.cover.some((slab) => slabsTouch(slab, textSlab(mark, 0))),
  )
  const unread = new Set(
    covered.flatMap((mark) =>
      mark.kind === 'text' && mark.color === ink.measure && mark.id ? [mark.id] : [],
    ),
  )
  const background = (page.background ?? []).filter(
    (mark) => !covered.includes(mark) && !(mark.id && unread.has(mark.id)),
  )
  const items = drawn.map((one) => report(camera, one, labels.labelled))
  if (drawn.every(({ trace }) => trace.shares.outside === 1))
    throw new Refusal(
      camera.kind === 'plan' ? 'proposal_outside_plan' : 'proposal_outside_view',
      camera.kind === 'plan'
        ? 'The proposal is too far from the scanned room to fit on its plan at a readable size. Check its coordinates, which are metres in this scan.'
        : 'Nothing in this proposal is inside that 3D view. Pass a view that looks at it, or leave the view out and Kumo will choose one.',
      'unavailable',
    )
  const some = (state: State) => drawn.some(({ trace }) => trace.shares[state] > 0)
  const keys: Key[] = ['proposed']
  if (camera.kind !== 'plan' && some('hidden')) keys.push('hidden')
  if (camera.kind !== 'plan' && some('unknown')) keys.push('unknown')
  keys.push(...(page.keys ?? []))
  const names = (keep: (share: number) => boolean) =>
    drawn.filter(({ trace }) => keep(trace.shares.outside)).map(({ item }) => item.name)
  const gone = names((share) => share === 1),
    past = names((share) => share > 0 && share < 1)
  const notes = [
    ...(gone.length ? [`Not in this picture: ${gone.join(', ')}`] : []),
    ...(past.length ? [`Goes past the edge: ${past.join(', ')}`] : []),
  ]
  const { proposal, alternative, revision } = proposed
  const legend = strip(
    camera,
    `${proposal.name}: ${alternative.name}, revision ${revision}`,
    page.what,
    keys,
    notes,
    s,
  )
  const height = camera.height + legend.height
  const { data, ...behind } = page.backdrop ?? {}
  const drawing: Drawing = {
    width: camera.width,
    height,
    background: ink.paper,
    ...(page.backdrop
      ? { backdrop: { ...behind, data: data ?? new Uint8Array(), height: camera.height } as Backdrop }
      : {}),
    marks: [...background, ...subject(camera, drawn, s), ...labels.marks, ...legend.marks],
  }
  return {
    drawing,
    shared: { kind: page.kind, width: camera.width, height, camera, items },
  }
}

export type OverlayPicture = {
  result: ReturnType<typeof finish>['shared'] & Record<string, unknown> & { id: string; picture: PictureKind }
  drawing: Drawing
  rendered?: Render
}

function roomier(camera: PlanCamera, points: XYZ[]): PlanCamera | null {
  const { width, height, origin, pixelsPerMetre: scale } = camera
  const top = sheet.planTop,
    foot = sheet.planFoot,
    edge = 40
  const inside = points.every(([x, , z]) => {
    const u = (x - origin[0]) * scale,
      v = (z - origin[1]) * scale
    return u >= edge && u <= width - edge && v >= top && v <= height - foot
  })
  if (inside) return null
  const [xs, zs] = [points.map((p) => p[0]), points.map((p) => p[2])]
  const x0 = Math.min(origin[0], ...xs) - 0.2,
    x1 = Math.max(origin[0] + width / scale, ...xs) + 0.2,
    z0 = Math.min(origin[1] + (top + 8) / scale, ...zs) - 0.2,
    z1 = Math.max(origin[1] + (height - foot - 20) / scale, ...zs) + 0.2
  const smaller = Math.floor(Math.min((width - 2 * edge) / (x1 - x0), (height - top - foot - 28) / (z1 - z0)))
  if (smaller < scale * 0.4) return null
  return {
    ...camera,
    pixelsPerMetre: smaller,
    origin: [(x0 + x1) / 2 - width / 2 / smaller, (z0 + z1) / 2 - (top + height - foot) / 2 / smaller].map(
      (v) => Number(v.toFixed(3)),
    ) as [number, number],
  }
}

async function onPlan(opened: OpenedScan, scan: Scan, proposed: Proposed, items: Item[]) {
  let plan = await answerPlan(opened, scan)
  const points = items.flatMap(outlineOf)
  const wider = roomier(plan.result.camera, points)
  if (wider) plan = await answerPlan(opened, scan, { ...plan.result.reference, camera: wider })
  const heights = points.map((p) => p[1])
  const { camera: own, issues, reference } = plan.result
  const camera = { ...own, low: Math.min(own.low, ...heights), high: Math.max(own.high, ...heights) }
  const sight = planSight(camera)
  const drawn = items.map((item) => ({ item, trace: traceItem(camera, item, sight) }))
  const { marks } = plan.drawing
  const words = marks.flatMap((mark) => (mark.kind === 'text' ? [textSlab(mark, 2)] : []))
  const sizes = marks.flatMap((mark) =>
    mark.kind === 'line' && mark.stroke === ink.measure
      ? mark.points.slice(1).map((p, i) => lineSlab([mark.points[i], p], 6))
      : [],
  )
  const walls = marks.flatMap((mark) => {
    if (mark.kind !== 'area' || mark.fill !== ink.wall || mark.rings[0].length !== 4) return []
    const [a, b, c, d] = mark.rings[0]
    return [lineSlab([mid(a, d), mid(b, c)], Math.hypot(d[0] - a[0], d[1] - a[1]))]
  })
  const { drawing, shared } = finish(camera, proposed, {
    kind: 'drawn',
    what: 'Plan from above',
    drawn,
    taken: { words, sizes, walls },
    area: [sheet.planTop, camera.height - sheet.planFoot],
    background: marks,
  })
  return {
    drawing,
    result: {
      ...shared,
      planReference: reference,
      planIssues: issues.map((issue) => issue.code),
      notes: ['A plan is drawn from above through everything, so nothing counts as hidden in it.'],
    },
  }
}

async function surfaceOf(scan: Scan, look: 'surface' | 'colour' = 'surface') {
  try {
    return (await load(scan, look, false)).geometry
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    return null
  }
}

async function onView(opened: OpenedScan, scan: Scan, proposed: Proposed, items: Item[], saved?: unknown) {
  let chosen: Record<string, unknown> = { how: 'asked' }
  let ready: Geometry | undefined
  let from = saved
  let solid: Geometry | null | undefined
  if (from === undefined) {
    solid = scan.meshes.length ? await surfaceOf(scan) : null
    const { geometry, eye, target, cutY, azimuth, elevation, fov } = await chooseView(scan, items, solid)
    ready = geometry
    const camera = lookAt(eye, target, { fov, width: sheet.width, height: 900 })
    chosen = {
      how: 'chosen',
      azimuth,
      elevation,
      why: 'Of 36 directions around the proposal, this one shows the most of it with the least in front, and the scan looked from near this side.',
    }
    from = {
      kind: 'view',
      version: 1,
      recordingId: opened.recordingId,
      samples: { frames: scan.frames.length, meshes: scan.meshes.length },
      look: geometry.look,
      cutY,
      target,
      camera,
    }
  }
  const opening = await openView(opened, scan, { saved: from }, ready)
  const { width, height } = opening.view.camera
  const size = sizedTo(opening.view.camera, width >= height ? sheet.width : sheet.tall)
  const { picture, result } = opening.draw(size.width, size.height)
  const { camera, look, emptyFraction, leftOutFraction, reference, eye, fov, notes } = result
  if (saved === undefined && emptyFraction + leftOutFraction > 0.995)
    throw new Refusal(
      'nothing_scanned_there',
      'Nothing was scanned around the proposal, so there is no 3D view to put it in. Check its coordinates, or scan that place.',
      'unavailable',
    )
  const boxes = items.flatMap((item) => (item.type === 'equipment' ? [item.box] : []))
  const drawnFrom = narrowed(opening.geometry, camera, items)
  const trace = (backup?: Geometry | null) => {
    const sight = sightFrom(camera, drawnFrom, opening.view.cutY, boxes, { backup })
    return items.map((item) => ({ item, trace: traceItem(camera, item, sight) }))
  }
  let drawn = trace()
  if (look === 'colour' && scan.meshes.length && drawn.some((one) => one.trace.shares.unknown > 0)) {
    const mesh = solid === undefined ? await surfaceOf(scan) : solid
    if (mesh) drawn = trace(narrowed(mesh, camera, items))
  }
  const { drawing, shared } = finish(camera, proposed, {
    kind: 'rendered',
    what: '3D view drawn from the scan',
    drawn,
    keys: [
      ...(emptyFraction > 0.005 ? ['unscanned' as const] : []),
      ...(leftOutFraction > 0.005 ? ['leftOut' as const] : []),
    ],
    backdrop: { type: 'image/png', turn: 0 },
  })
  return {
    drawing,
    rendered: picture,
    result: {
      ...shared,
      look,
      eye,
      fov,
      chosen,
      emptyFraction,
      leftOutFraction,
      notes,
      viewReference: reference,
    },
  }
}

async function onPhotograph(
  opened: OpenedScan,
  scan: Scan,
  proposed: Proposed,
  items: Item[],
  asked?: number,
) {
  const geometry = (await surfaceOf(scan)) ?? (await surfaceOf(scan, 'colour'))
  const chosen = await chooseFrame(scan, items, geometry, asked)
  const { frame } = chosen
  const { camera: original, turn } = uprightCamera(scan, frame)
  const camera = sizedTo(original, original.width >= original.height ? sheet.width : sheet.tall)
  const boxes = items.flatMap((item) => (item.type === 'equipment' ? [item.box] : []))
  const reading = await depthReading(scan, frame, turn)
  const sight = sightFrom(camera, narrowed(geometry, camera, items), null, boxes, { reading })
  const drawn = items.map((item) => ({ item, trace: traceItem(camera, item, sight) }))
  const f = scan.frames[frame]
  const { drawing, shared } = finish(camera, proposed, {
    kind: 'photograph',
    what: `Original photograph, frame ${frame}`,
    drawn,
    backdrop: { type: 'image/jpeg', turn, data: await photo(scan, f) },
  })
  const { sampleId } = sampleReference(opened, 'image', frame)
  const times = camera.width / original.width
  return {
    frame,
    drawing,
    result: {
      ...shared,
      frame,
      time: f.time,
      sampleId,
      chosen,
      original: {
        width: original.width,
        height: original.height,
        turn,
        reference: {
          recordingId: opened.recordingId,
          sampleId,
          frame,
          time: f.time,
          region: null,
          points: [],
        },
      },
      notes: [
        'The stored photograph is unchanged. The marks are on this copy only.',
        ...(times > 1.5
          ? [
              `The stored photograph is ${original.width} × ${original.height} pixels, so this copy is enlarged and looks soft.`,
            ]
          : []),
        ...(geometry
          ? []
          : [
              'No surface could be built from this scan, so only the depth of this frame says what is in front.',
            ]),
      ],
    },
  }
}

export async function answerOverlay(
  opened: OpenedScan,
  scan: Scan,
  proposed: Proposed,
  { pictures: wanted = pictures, frame, view }: OverlayRequest,
) {
  if (proposed.reference.recordingId !== opened.recordingId)
    throw new Refusal(
      'wrong_recording',
      'This proposal belongs to another recording. Open its original scan.',
      'request',
    )
  if (frame !== undefined && !wanted.includes('photograph'))
    throw new Refusal(
      'invalid_argument',
      'A frame chooses the photograph. Ask for the photograph too.',
      'request',
    )
  if (view !== undefined && !wanted.includes('view'))
    throw new Refusal(
      'invalid_argument',
      'A view reference chooses the 3D view. Ask for the view too.',
      'request',
    )
  if (frame !== undefined && !(Number.isSafeInteger(frame) && frame >= 0))
    throw new Refusal('invalid_argument', 'Give the frame as a whole number from 0.', 'request')
  const items = itemsOf(proposed.geometry)
  const { recordingId, proposal, alternative, revision } = proposed.reference
  const drawn: OverlayPicture[] = []
  const omitted: { picture: PictureKind; code: string; message: string }[] = []
  let refused: Refusal | null = null
  for (const picture of pictures.filter((kind) => wanted.includes(kind))) {
    try {
      const made =
        picture === 'plan'
          ? await onPlan(opened, scan, proposed, items)
          : picture === 'view'
            ? await onView(opened, scan, proposed, items, view)
            : await onPhotograph(opened, scan, proposed, items, frame)
      const again = {
        room: recordingId,
        proposal,
        alternative,
        revision,
        pictures: [picture],
        ...('frame' in made ? { frame: made.frame } : {}),
        ...('viewReference' in made.result ? { view: made.result.viewReference } : {}),
      }
      const { viewReference: _, ...result } = made.result as typeof made.result & { viewReference?: unknown }
      drawn.push({
        drawing: made.drawing,
        ...('rendered' in made ? { rendered: made.rendered } : {}),
        result: {
          id: `${alternative}@${revision}/${picture}${'frame' in made ? `-${made.frame}` : ''}`,
          picture,
          recordingId,
          units: 'metres',
          proposal: proposed.reference,
          surface: 'proposed',
          ...result,
          reference: again,
        },
      })
    } catch (e) {
      if (!(e instanceof Refusal) || e.issue.kind === 'request') throw e
      refused ??= e
      omitted.push({ picture, code: e.issue.code, message: e.issue.message })
    }
  }
  if (refused && !drawn.length) throw refused
  return { drawn, omitted }
}
