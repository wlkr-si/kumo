import { lookAt, type PlanCamera, project } from './camera.ts'
import { photo, type Scan, type XYZ } from './capture.ts'
import {
  type Backdrop,
  type Drawing,
  lineSlab,
  type Mark,
  type Point,
  slabCorners,
  textSlab,
  textWidth,
} from './drawing.ts'
import { answerPlan, ink } from './drawplan.ts'
import { damagedNote, damagedSections } from './geometry.ts'
import {
  type AnyCamera,
  chooseFrame,
  chooseView,
  depthRange,
  geometryOfLook,
  type Item,
  itemsOf,
  type Layout,
  outlineOf,
  planTraces,
  requireOutside,
  showsNothing,
  sightFrom,
  sizedTo,
  type State,
  type Trace,
  traceAll,
  uprightCamera,
} from './overlay.ts'
import {
  type Drawn,
  isLarge,
  label,
  labelOf,
  lettering,
  type Named,
  shorten,
  type Taken,
} from './overlaylabels.ts'
import { type OpenedScan, sampleReference } from './recording.ts'
import { depthMap, type Geometry, openView, type Render } from './render.ts'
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
export const sheet = { width: 1200, tall: 960, planTop: 108, planFoot: 92 }
const sun: XYZ = [0.35, 0.8, 0.49]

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

function lines(item: Item, { runs }: Trace, s: number) {
  const quiet: Mark[] = [],
    halo: Mark[] = [],
    loud: Mark[] = []
  const path = item.type === 'path'
  for (const { state, points } of runs) {
    const mark = (stroke: string, width: number): Mark => ({
      kind: 'line',
      id: item.id,
      points,
      stroke,
      width: width * s,
      round: true,
    })
    if (state === 'visible') {
      halo.push(mark(proposedInk.halo, path ? 12 : 7))
      loud.push(mark(path ? proposedInk.base : proposedInk.dark, path ? 6 : 2.5))
    } else if (state === 'hidden') quiet.push(mark(proposedInk.quiet, 3))
    else quiet.push(mark(proposedInk.quiet, 6), mark(proposedInk.halo, 2.5))
  }
  return { quiet, halo, loud }
}

function solid(item: Item, { faces, shares }: Trace, clearly: boolean) {
  const quiet: Mark[] = [],
    loud: Mark[] = []
  for (const { ring, clear, normal } of faces) {
    const area = (rings: Point[][], fill: string, opacity?: number): Mark => ({
      kind: 'area',
      id: item.id,
      rings,
      fill,
      ...(opacity ? { opacity } : {}),
    })
    if (clearly || shares.hidden + shares.unknown > 0) quiet.push(area([ring], proposedInk.base, 0.16))
    if (clearly || !clear.length) continue
    const light = Math.max(0, normal[0] * sun[0] + normal[1] * sun[1] + normal[2] * sun[2])
    loud.push(area(clear, blend(proposedInk.base, proposedInk.light, light)))
  }
  return { quiet, loud }
}

export function subject(camera: AnyCamera, drawn: Drawn[], s: number) {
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
  const dot = (id: string, at: Point, radius: number, fill: string, halo?: string): Mark => ({
    kind: 'dot',
    id,
    at,
    radius: radius * s,
    fill,
    ...(halo ? { halo } : {}),
  })
  for (const { item, trace } of ordered) {
    const { quiet, halo, loud } = lines(item, trace, s)
    if (item.type === 'equipment') {
      const faces = solid(item, trace, camera.kind === 'plan' && isLarge(camera, trace))
      under.push(...faces.quiet, ...quiet)
      boxes.push(...halo, ...faces.loud, ...loud)
      continue
    }
    under.push(...quiet)
    over.push(...halo, ...loud)
    if (item.type === 'path')
      for (const { at, state } of trace.dots)
        if (state === 'visible') over.push(dot(item.id, at, 5.5, proposedInk.dark, proposedInk.halo))
  }
  for (const { item, trace } of ordered) {
    if (item.type !== 'point') continue
    for (const { at, state } of trace.dots)
      if (state === 'visible') over.push(dot(item.id, at, 9, proposedInk.base, proposedInk.halo))
      else
        over.push(
          dot(item.id, at, 8, proposedInk.quiet),
          dot(item.id, at, 5, state === 'hidden' ? '#fbe6f0' : proposedInk.halo),
        )
  }
  return [...under, ...boxes, ...over]
}

export type Key = 'proposed' | 'hidden' | 'unknown' | 'unscanned' | 'leftOut' | 'shape' | 'glow' | 'taken'

function titled({ proposal, alternative, revision }: Proposed, most: number, size: number) {
  const end = `, revision ${revision}`
  const room = most - textWidth(`: ${end}`, size, true)
  const wide = [proposal.name, alternative.name].map((name) => textWidth(name, size, true))
  const first = Math.min(wide[0], Math.max(room / 2, room - wide[1]))
  const names = [
    shorten(proposal.name, first, size, true),
    shorten(alternative.name, room - first, size, true),
  ]
  return `${names.join(': ')}${end}`
}

function listed(before: string, names: string[], most: number, size: number) {
  const say = (count: number) => {
    const left = names.length - count
    const rest = left
      ? `${count ? ' and ' : ''}${left} ${count ? 'more' : left === 1 ? 'item' : 'items'}`
      : ''
    return `${before}: ${names.slice(0, count).join(', ')}${rest}`
  }
  let count = names.length
  while (count && textWidth(say(count), size) > most) count--
  return say(count)
}

function strip(
  camera: AnyCamera,
  proposed: Proposed,
  what: string,
  keys: Key[],
  gone: string[],
  past: string[],
  named: Named[],
  unnamed: number,
  s: number,
  title?: string,
  told: string[] = [],
  glow = '#7a5cff',
) {
  const top = camera.height
  const left = 28 * s
  const small = lettering.small * s
  const width = camera.width
  const marks: Mark[] = []
  const row = (n: number) => top + (34 + n * 38) * s
  const write = (text: string, place: Point, more: Partial<Extract<Mark, { kind: 'text' }>> = {}) => {
    marks.push({ kind: 'text', at: place, text, size: small, color: ink.quiet, ...more })
    return textWidth(text, more.size ?? small, more.bold)
  }
  const right = write(what, [width - left, row(0)], { anchor: 'end' })
  write(title ?? titled(proposed, width - 3 * left - right, lettering.text * s), [left, row(0)], {
    size: lettering.text * s,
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
    shape: 'Simple shape, colour illustrative',
    glow: 'Light illustrative, not its brightness',
    taken: 'Taken out',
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
    if (key === 'shape') marks.push(box({ fill: '#c49a6c', stroke: proposedInk.base, width: 2.5 * s }))
    if (key === 'glow')
      for (const [radius, fill] of [
        [9, blend(glow, '#ffffff', 0.75)],
        [6, blend(glow, '#ffffff', 0.45)],
        [3, glow],
      ] as const)
        marks.push({ kind: 'dot', at: [x + long / 2, y], radius: radius * s, fill })
    if (key === 'taken') marks.push(box({ fill: ink.paper, stroke: ink.quiet, width: 1.5 * s }))
    if (key === 'leftOut') {
      marks.push(box({ fill: '#d6dcec' }))
      for (const d of [7, 17, 27])
        for (const e of [-4, 4])
          marks.push({ kind: 'dot', at: [x + d * s, y + e * s], radius: 1.3 * s, fill: '#7884a8' })
    }
    write(words[key], [x + long + 10 * s, y], { color: ink.text })
    x += wide + 30 * s
  }
  const notes = [
    ...(gone.length ? [listed('Not in this picture', gone, width - 2 * left, small)] : []),
    ...(past.length ? [listed('Goes past the edge', past, width - 2 * left, small)] : []),
    ...told.map((text) => shorten(text, width - 2 * left, small)),
    ...(unnamed ? [`${unnamed} more ${unnamed === 1 ? 'is' : 'are'} marked but not named here`] : []),
  ]
  for (const note of notes) write(note, [left, row(++n)])
  const columns = named.length > 24 ? 3 : 2
  const column = (width - 2 * left) / columns,
    rows = Math.ceil(named.length / columns),
    line = 29 * s
  const start = row(n) + 40 * s
  for (const [i, { number, name, detail }] of named.entries()) {
    const at: Point = [left + Math.floor(i / rows) * column, start + (i % rows) * line]
    write(String(number), [at[0] + 34 * s, at[1]], { bold: true, color: ink.text, anchor: 'end' })
    const most = column - 60 * s
    const text = shorten(name, most, small)
    const used = write(text, [at[0] + 44 * s, at[1]], { color: ink.text }) + 12 * s
    if (used + textWidth(detail, small) <= most) write(detail, [at[0] + 44 * s + used, at[1]])
  }
  const height = Math.round((34 + n * 38 + 30) * s + (named.length ? rows * line + 14 * s : 0))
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

const at = (camera: AnyCamera, point: XYZ): Point | null => {
  const p = project(camera, point)
  return p && Math.abs(p.x) < 1e5 && Math.abs(p.y) < 1e5 ? [p.x, p.y] : null
}

function report(camera: AnyCamera, { item, trace, number }: Drawn, labels: ReturnType<typeof label>) {
  const pixel = (point: XYZ) => at(camera, point)?.map((v) => Math.round(v * 10) / 10 + 0) ?? null
  const { visible, hidden, unknown, outside } = trace.shares
  const numbered = labels.numbered.has(number)
  return {
    id: item.id,
    type: item.type,
    label: labelOf(item),
    labelled: numbered || labels.carded.has(number),
    ...(numbered ? { number } : {}),
    share:
      camera.kind === 'plan'
        ? { visible, hidden: null, unknown: null, outside }
        : { visible, hidden, unknown, outside },
    ...(trace.because.length ? { because: trace.because } : {}),
    image:
      item.type === 'equipment'
        ? { centre: pixel(item.box.centre), corners: item.box.corners.map(pixel) }
        : item.type === 'path'
          ? { vertices: item.path.vertices.map((v) => pixel(v.at)) }
          : { at: pixel(item.point.at) },
  }
}

export type Page = {
  kind: 'drawn' | 'rendered' | 'photograph'
  what: string
  items: Item[]
  traces: Trace[]
  taken?: Taken
  area?: [number, number]
  keys?: Key[]
  background?: Mark[]
  subject?: Mark[]
  onlyVisible?: boolean
  over?: (s: number) => Mark[]
  title?: string
  told?: string[]
  glow?: string
  backdrop?: Omit<Backdrop, 'data'> & { data?: Uint8Array }
}

const nowhere = {
  drawn: [
    'proposal_outside_plan',
    'The proposal is too far from the scanned room to fit on its plan at a readable size. Check its coordinates, which are metres in this scan.',
  ],
  rendered: [
    'proposal_outside_view',
    'Nothing in this proposal is inside that 3D view. Pass a view that looks at it, or leave the view out and Kumo will choose one.',
  ],
  photograph: [
    'proposal_outside_frame',
    'Nothing in this proposal is inside that photograph. Name another frame, or leave the frame out and Kumo will choose one.',
  ],
} as const

export const scaleOf = ({ width }: AnyCamera) => (width < sheet.width ? (width / sheet.width + 1) / 2 : 1)

export function finish(camera: AnyCamera, proposed: Proposed, page: Page) {
  const s = scaleOf(camera)
  const { taken = { words: [], sizes: [], walls: [] }, area = [12 * s, camera.height - 12 * s] } = page
  if (page.traces.length && showsNothing(page.traces))
    throw new Refusal(nowhere[page.kind][0], nowhere[page.kind][1], 'unavailable')
  const drawn = page.traces.map((trace, i): Drawn => ({ item: page.items[i], trace, number: i + 1 }))
  const labels = label(camera, drawn, taken, area, s)
  const covered = new Set(
    (page.background ?? []).filter((mark) => mark.kind === 'text' && labels.covers(textSlab(mark, 0))),
  )
  const unread = new Set(
    [...covered].flatMap((mark) =>
      mark.kind === 'text' && mark.color === ink.measure && mark.id ? [mark.id] : [],
    ),
  )
  const background = (page.background ?? []).filter(
    (mark) => !covered.has(mark) && !(mark.id && unread.has(mark.id)),
  )
  const items = drawn.map((one) => report(camera, one, labels))
  const some = (state: State) => drawn.some(({ trace }) => trace.shares[state] > 0)
  const keys: Key[] = page.traces.length ? ['proposed'] : []
  if (camera.kind !== 'plan' && !page.onlyVisible) {
    if (some('hidden')) keys.push('hidden')
    if (some('unknown')) keys.push('unknown')
  }
  keys.push(...(page.keys ?? []))
  const names = (keep: (share: number) => boolean) =>
    drawn.filter(({ trace }) => keep(trace.shares.outside)).map(({ item }) => item.name)
  const gone = names((share) => share === 1),
    past = names((share) => share > 0 && share < 1)
  const legend = strip(
    camera,
    proposed,
    page.what,
    keys,
    gone,
    past,
    labels.named,
    labels.unnamed,
    s,
    page.title,
    page.told,
    page.glow,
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
    marks: [
      ...background,
      ...(page.subject ?? subject(camera, drawn, s)),
      ...(page.over?.(s) ?? []),
      ...labels.marks,
      ...legend.marks,
    ],
  }
  return {
    drawing,
    shared: {
      kind: page.kind,
      width: camera.width,
      height,
      camera,
      sharesWithin: Math.ceil(100 * Math.max(0.01, ...page.traces.map((trace) => trace.within))) / 100,
      unnamed: labels.unnamed,
      items,
    },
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

const mid = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]

export type PlanTouch = {
  background: (marks: Mark[], camera: PlanCamera) => Mark[]
  over: (camera: PlanCamera, s: number) => Mark[]
  keys: Key[]
  told: string[]
}

export async function onPlan(
  opened: OpenedScan,
  scan: Scan,
  proposed: Proposed,
  items: Item[],
  touch?: PlanTouch,
) {
  let plan = await answerPlan(opened, scan)
  const points = items.flatMap(outlineOf)
  const wider = roomier(plan.result.camera, points)
  if (wider) plan = await answerPlan(opened, scan, { ...plan.result.reference, camera: wider })
  const heights = points.map((p) => p[1])
  const { camera: own, issues, reference } = plan.result
  const camera = { ...own, low: Math.min(own.low, ...heights), high: Math.max(own.high, ...heights) }
  const area: [number, number] = [sheet.planTop, camera.height - sheet.planFoot]
  const traces = planTraces(camera, items, [-0.5, area[0], camera.width - 0.5, area[1]])
  const marks = touch ? touch.background(plan.drawing.marks, camera) : plan.drawing.marks
  const free = (touch?.over(camera, scaleOf(camera)) ?? []).flatMap((mark) =>
    mark.kind === 'text'
      ? [textSlab(mark, 4)]
      : mark.kind === 'line'
        ? mark.points.slice(1).map((p, i) => lineSlab([mark.points[i], p], 10))
        : [],
  )
  const words = [...marks.flatMap((mark) => (mark.kind === 'text' ? [textSlab(mark, 2)] : [])), ...free]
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
    items,
    traces,
    taken: { words, sizes, walls },
    area,
    background: marks,
    ...(touch ? { over: (s: number) => touch.over(camera, s), keys: touch.keys, told: touch.told } : {}),
  })
  return {
    drawing,
    result: {
      ...shared,
      planReference: reference,
      planIssues: issues.map((issue) => issue.code),
      notes: [
        'A plan is drawn from above through everything, so nothing counts as hidden in it.',
        ...issues.filter((issue) => issue.code === 'damaged_sections_left_out').map((issue) => issue.message),
      ],
    },
  }
}

async function onView(opened: OpenedScan, scan: Scan, proposed: Proposed, items: Item[], saved?: unknown) {
  let chosen: Record<string, unknown> = { how: 'asked' }
  let ready: Geometry | undefined
  let from = saved
  if (from === undefined) {
    const { geometry, eye, target, cutY, azimuth, elevation, fov, tried } = await chooseView(
      scan,
      items,
      await geometryOfLook(scan, 'surface'),
    )
    ready = geometry
    const camera = lookAt(eye, target, { fov, width: sheet.width, height: 900 })
    chosen = {
      how: 'chosen',
      azimuth,
      elevation,
      why: `Of ${tried} directions around the proposal, this one shows the most of it with the least in front, and the scan looked from near this side.`,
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
  const colour =
    (from as { look?: unknown; reference?: { look?: unknown } }).reference?.look ??
    (from as { look?: unknown }).look
  ready ??= (colour === 'colour' ? await geometryOfLook(scan, 'colour') : null) ?? undefined
  const opening = await openView(opened, scan, { saved: from }, ready)
  requireOutside(opening.view.camera, items, 'The eye of this 3D view')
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
  const { geometry } = opening
  const { cutY } = opening.view
  const mesh =
    look === 'colour' && emptyFraction + leftOutFraction > 0 ? await geometryOfLook(scan, 'surface') : null
  const layers = [{ geometry, map: picture }]
  if (mesh) layers.push({ geometry: mesh, map: { ...picture, ...depthMap(camera, mesh, cutY) } })
  const traces = traceAll(camera, items, sightFrom(camera, layers, { cutY }))
  const { drawing, shared } = finish(camera, proposed, {
    kind: 'rendered',
    what: '3D view drawn from the scan',
    items,
    traces,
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
  const geometry = (await geometryOfLook(scan, 'surface')) ?? (await geometryOfLook(scan, 'colour'))
  const damaged = await damagedSections(scan)
  const chosen = await chooseFrame(scan, items, geometry, asked)
  const { frame } = chosen
  const { camera: original, turn } = uprightCamera(scan, frame)
  const camera = sizedTo(original, original.width >= original.height ? sheet.width : sheet.tall)
  const layers = geometry ? [{ geometry, map: depthMap(camera, geometry, null, true) }] : []
  const range = await depthRange(scan, frame, turn, camera)
  const traces = traceAll(camera, items, sightFrom(camera, layers, { range }))
  const f = scan.frames[frame]
  const { drawing, shared } = finish(camera, proposed, {
    kind: 'photograph',
    what: `Original photograph, frame ${frame}`,
    items,
    traces,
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
        ...(damaged ? [damagedNote(damaged)] : []),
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

const briefLimits = { items: 24, told: 5 }

type Reported = OverlayPicture['result']['items'][number]

function placed({ label, share, because = [] }: Reported) {
  const parts = [
    [share.visible, 'visible'],
    [share.hidden, 'hidden'],
    [share.unknown, 'may be hidden'],
    [share.outside, 'outside the picture'],
  ].flatMap(([amount, word]) =>
    amount ? [amount === 1 ? word : `${Math.round(Number(amount) * 100)}% ${word}`] : [],
  )
  const front = because.filter((reason) => !/^(nothing was|it is above|the scan and)/.test(reason))
  const why = share.hidden && front.length ? ` (${front.slice(0, 2).join(' and ')} in front)` : ''
  return `${label.name}: ${parts.join(', ')}${why}.`
}

function told({ picture, items, chosen, unnamed }: OverlayPicture['result']) {
  const what = {
    plan: 'Plan from above, to scale. It looks through everything, so nothing in it counts as hidden.',
    view: '3D view made from the scan.',
    photograph: `Original photograph, frame ${(chosen as { frame?: number } | undefined)?.frame}, with marks on a copy.`,
  }[picture]
  const partly = items
    .filter(({ share }) => share.visible < 1)
    .sort((a, b) => a.share.visible - b.share.visible)
  const left = partly.length - briefLimits.told
  return [
    what,
    ...partly.slice(0, briefLimits.told).map(placed),
    ...(left > 0 ? [`${left} more are partly hidden or outside.`] : []),
    partly.length === items.length
      ? ''
      : partly.length
        ? 'Everything else is visible.'
        : 'Every item is visible.',
    ...(unnamed ? [`${unnamed} marks have no name in it.`] : []),
  ]
    .filter(Boolean)
    .join(' ')
}

export function briefOverlay(made: OverlayPicture['result'][]) {
  const items = made[0].items
  const many = items.length > briefLimits.items
  return {
    items: many
      ? { count: items.length, note: 'Too many to list. Their names are in read_proposals.' }
      : items.map(({ id, label }) => ({ id, say: `${label.name}, ${label.detail}` })),
    pictures: made.map((picture) => {
      const { id, kind, picture: shows, camera, sharesWithin, unnamed, notes, reference } = picture
      const { chosen, frame, time, shownScale } = picture
      return {
        kind,
        shows,
        brief: {
          shows,
          id,
          say: told(picture),
          ...(frame === undefined ? {} : { frame, time }),
          ...(chosen ? { why: (chosen as { why?: string }).why ?? 'You asked for this view.' } : {}),
          ...(many
            ? {}
            : {
                shares: Object.fromEntries(
                  picture.items.map(({ id, share }) => [
                    id,
                    Object.fromEntries(Object.entries(share).filter(([, amount]) => amount)),
                  ]),
                ),
              }),
          sharesWithin,
          unnamed,
          ...(shows === 'plan' && (notes as string[]).length < 2 ? {} : { notes }),
          ...(shownScale ? { shownScale } : {}),
          ...(shows === 'view' ? {} : { camera }),
          reference,
        },
      }
    }),
  }
}
