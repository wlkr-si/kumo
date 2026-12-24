import { photo, type Scan, type XYZ } from './capture.ts'
import { project } from './camera.ts'
import {
  type Drawing,
  type Mark,
  type Point,
  lineSlab,
  type Slab,
  slabCorners,
  slabsTouch,
  textSlab,
  textWidth,
} from './drawing.ts'
import { answerPlan, ink } from './drawplan.ts'
import { colourName } from './inventory.ts'
import type { PicturePanel, PictureSpec } from './picture.ts'
import type { OpenedScan } from './recording.ts'
import { Refusal } from './select.ts'
import { called, centreOf, footprint, type Named } from './things.ts'
import { depthPixel, type End, seenIn, spaced, type Trace } from './trace.ts'
import { depthToStored, toUpright, uprightSize, uprightTurn } from './upright.ts'

export const seenInk = { cable: '#1257d6', halo: '#ffffff', other: '#5b6b86', text: '#0b2f7a' }
const layout = {
  tile: 230,
  columns: 6,
  page: 30,
  photo: 1000,
  close: 1440,
  text: 20,
  photos: 3,
  line: 5,
  rail: 12,
}

export function thingSheet(opened: OpenedScan, inventory: Named, page = 1) {
  const { frames } = opened.index
  const shown = inventory.things.filter(
    (t) => !t.faint && t.views.length && frames[t.views[0].frame].jpegBytes,
  )
  const pages = Math.max(1, Math.ceil(shown.length / layout.page))
  if (!Number.isInteger(page) || page < 1 || page > pages)
    throw new Refusal('invalid_argument', `Choose a page from 1 to ${pages}.`, 'request')
  const some = shown.slice((page - 1) * layout.page, page * layout.page)
  if (!some.length)
    throw new Refusal(
      'nothing_to_show',
      'Nothing in this scan is large enough or seen well enough to list.',
      'unavailable',
    )
  const panels = some.map((t): PicturePanel => {
    const [{ frame, box }] = t.views
    const f = frames[frame]
    const turn = uprightTurn(opened.index, frame)
    const [width, height] = uprightSize(f, turn)
    const side = Math.min(
      Math.min(width, height),
      Math.round(Math.max((box[2] - box[0]) * 1.35, (box[3] - box[1]) * 1.35, width / 6)),
    )
    const start = (low: number, high: number, most: number) =>
      Math.round(Math.max(0, Math.min(most - side, (low + high - side) / 2)))
    return {
      offset: f.offset + f.width * f.height * 9,
      bytes: f.jpegBytes,
      turn,
      crop: [start(box[0], box[2], width), start(box[1], box[3], height), side, side],
      boxes: [box],
      label: called(inventory, t.id),
    }
  })
  const columns = Math.min(layout.columns, Math.max(1, Math.ceil(Math.sqrt(panels.length * 1.4))))
  const spec: Omit<PictureSpec, 'input' | 'out'> = { columns, panelWidth: layout.tile, panels }
  return { spec, page, pages, shown: some.map((t) => t.id) }
}

class Board {
  marks: Mark[] = []
  private taken: Slab[] = []
  readonly width: number
  readonly height: number
  readonly size: number
  readonly top: number
  readonly bottom: number
  constructor(width: number, height: number, size: number, top = 0, bottom = height) {
    this.width = width
    this.height = height
    this.size = size
    this.top = top
    this.bottom = bottom
  }
  avoid(slab: Slab) {
    this.taken.push(slab)
  }
  follow(points: Point[]) {
    for (let i = 1; i < points.length; i++) this.avoid(lineSlab([points[i - 1], points[i]], 10))
  }
  keep(at: Point, radius: number) {
    this.avoid({ x: at[0], y: at[1], width: 2 * radius, height: 2 * radius, angle: 0 })
  }
  write(text: string, at: Point, color: string, id: string, bold = true) {
    const { size } = this
    const wide = textWidth(text, size, bold)
    const away = [1.3, 2.4, 3.6, 5]
    const tries = away.flatMap((far): Point[] => {
      const d = far * size
      return [
        [at[0], at[1] - d],
        [at[0], at[1] + d],
        [at[0] + wide / 2 + d, at[1]],
        [at[0] - wide / 2 - d, at[1]],
        [at[0] + wide / 2 + d * 0.7, at[1] - d * 0.7],
        [at[0] - wide / 2 - d * 0.7, at[1] - d * 0.7],
        [at[0] + wide / 2 + d * 0.7, at[1] + d * 0.7],
        [at[0] - wide / 2 - d * 0.7, at[1] + d * 0.7],
      ]
    })
    const mark = (place: Point): Extract<Mark, { kind: 'text' }> => ({
      kind: 'text',
      id,
      at: place,
      text,
      size,
      color,
      bold,
      anchor: 'middle',
      halo: seenInk.halo,
    })
    const fits = (place: Point) => {
      const slab = textSlab(mark(place), 5)
      return (
        slabCorners(slab).every(
          ([x, y]) => x > 4 && x < this.width - 4 && y > this.top + 4 && y < this.bottom - 4,
        ) && !this.taken.some((other) => slabsTouch(slab, other))
      )
    }
    const place = tries.find(fits)
    if (!place) return false
    if (Math.hypot(place[0] - at[0], place[1] - at[1]) > 2.6 * size + (place[1] === at[1] ? wide / 2 : 0))
      this.marks.push({
        kind: 'line',
        id,
        points: [at, place],
        stroke: color,
        width: 1.5,
        halo: seenInk.halo,
      })
    this.marks.push(mark(place))
    this.taken.push(textSlab(mark(place), 5))
    return true
  }
}

export function endWords(inventory: Named, { state, join, thing, hiddenBy, near, begins }: End) {
  if (begins) return `stops where ${called(inventory, begins)} begins`
  if (state === 'contact seen') {
    const how = { 'ends at its side': 'meets', 'lies on it': 'lies on', unclear: 'touches' }[
      join ?? 'unclear'
    ]
    return `${how} ${called(inventory, thing as string)}`
  }
  if (state === 'disappears') return `goes behind ${hiddenBy ? called(inventory, hiddenBy) : 'something'}`
  return near ? `lost near ${called(inventory, near)}` : 'lost here'
}

const labelled = (inventory: Named, traces: Trace[], trace: Trace, end: End) =>
  traces.length > 1
    ? `${colourName(trace.colour)} cable ${endWords(inventory, end)}`
    : endWords(inventory, end)

function endMark(id: string, at: Point, { state, join }: End, radius: number): Mark[] {
  if (join === 'ends at its side')
    return [{ kind: 'dot', id, at, radius, fill: seenInk.cable, halo: seenInk.halo }]
  if (state === 'disappears')
    return [
      { kind: 'dot', id, at, radius: radius + 1, fill: seenInk.cable, halo: seenInk.halo },
      { kind: 'dot', id, at, radius: radius * 0.55, fill: seenInk.halo },
    ]
  const d = radius
  return [
    [
      [at[0] - d, at[1] - d],
      [at[0] + d, at[1] + d],
    ],
    [
      [at[0] - d, at[1] + d],
      [at[0] + d, at[1] - d],
    ],
  ].map((points) => ({
    kind: 'line',
    id,
    points: points as Point[],
    stroke: seenInk.cable,
    width: 4,
    halo: seenInk.halo,
  }))
}

function legend(marks: Mark[], height: number): Mark[] {
  const texts = marks.flatMap((m) => (m.kind === 'text' && m.at[1] > height - 100 ? [m] : []))
  const last = texts.find((m) => m.text === 'Floor seen') ?? texts.find((m) => m.text === 'Unseen')
  if (!last) return []
  const x = last.at[0] + textWidth(last.text, last.size, last.bold) + 28
  const y = last.at[1]
  const label = {
    kind: 'text' as const,
    id: 'legend',
    at: [x + 40, y] as Point,
    text: 'Cable seen',
    size: last.size,
    color: last.color,
  }
  const slab = textSlab(label, 6)
  if (texts.some((m) => slabsTouch(slab, textSlab(m, 2)))) return []
  return [
    {
      kind: 'line',
      id: 'legend',
      points: [
        [x, y],
        [x + 30, y],
      ],
      stroke: seenInk.cable,
      width: layout.line,
      round: true,
    },
    label,
  ]
}

export async function planOf(
  opened: OpenedScan,
  scan: Scan,
  inventory: Named,
  ids: number[],
  traces: Trace[],
) {
  const { result, drawing } = await answerPlan(opened, scan)
  const { camera } = result
  const at = (p: ArrayLike<number>): Point => {
    const q = project(camera, [p[0], camera.low, p[2]] as XYZ) as { x: number; y: number }
    return [q.x, q.y]
  }
  const kept = drawing.marks.filter((m) => !Object.values(m).includes(ink.measure))
  const board = new Board(camera.width, camera.height, layout.text, 112, camera.height - 112)
  for (const m of kept) if (m.kind === 'text') board.avoid(textSlab(m, 2))
  for (const k of ids) {
    const t = inventory.things[k]
    const ring = footprint(t.box).map(([x, z]) => at([x, 0, z]))
    board.marks.push({ kind: 'area', id: t.id, rings: [ring], stroke: seenInk.halo, width: 7 })
    board.marks.push({ kind: 'area', id: t.id, rings: [ring], stroke: seenInk.text, width: 3 })
  }
  for (const [n, trace] of traces.entries()) {
    const id = `cable-${n + 1}`
    if (!trace.line.length) continue
    board.marks.push({
      kind: 'line',
      id,
      points: trace.line.map(at),
      stroke: seenInk.cable,
      width: layout.line,
      round: true,
      halo: seenInk.halo,
    })
    board.follow(trace.line.map(at))
    for (const end of trace.ends) {
      if (!end.at) continue
      board.marks.push(...endMark(id, at(end.at), end, 8))
      board.keep(at(end.at), 10)
    }
  }
  for (const k of ids) {
    const t = inventory.things[k]
    board.write(called(inventory, t.id), at(centreOf(t.box)), seenInk.text, t.id)
  }
  for (const [n, trace] of traces.entries())
    for (const end of trace.ends)
      if (end.at && end.join !== 'ends at its side')
        board.write(labelled(inventory, traces, trace, end), at(end.at), seenInk.cable, `cable-${n + 1}`)
  if (traces.length) board.marks.push(...legend(kept, camera.height))
  return {
    shows: 'plan' as const,
    kind: 'drawn' as const,
    frame: null,
    drawing: { ...drawing, marks: [...kept, ...board.marks] } as Drawing,
    reference: result.reference,
  }
}

async function visible(scan: Scan, frame: number, points: XYZ[]) {
  const f = scan.frames[frame]
  const seen = await seenIn(scan, f)
  return points.map((q) => {
    const at = depthPixel(f, q)
    if (!at) return null
    const [x, y] = [Math.round(at.x), Math.round(at.y)]
    if (x < 0 || y < 0 || x >= f.width || y >= f.height) return null
    let near = false
    for (let v = Math.max(0, y - 1); v <= Math.min(f.height - 1, y + 1); v++)
      for (let u = Math.max(0, x - 1); u <= Math.min(f.width - 1, x + 1); u++)
        if (Math.abs(seen.z[v * f.width + u] - at.z) < 0.03 + 0.01 * at.z) near = true
    return near ? at : null
  })
}

async function choose(scan: Scan, traces: Trace[], most: number) {
  const samples = traces.flatMap((t) => spaced(t.line, 0.04))
  const weight = [...samples.map(() => 1), ...traces.flatMap((t) => t.ends.map(() => samples.length / 6))]
  const points = [...samples, ...traces.flatMap((t) => t.ends.flatMap((e) => (e.at ? [e.at] : [])))]
  const every = Math.max(1, Math.ceil(scan.frames.length / 200))
  const views: { frame: number; sees: Set<number> }[] = []
  for (let frame = 0; frame < scan.frames.length; frame += every) {
    if (!scan.frames[frame].jpegBytes) continue
    const seen = await visible(scan, frame, points)
    views.push({ frame, sees: new Set(seen.flatMap((q, i) => (q ? [i] : []))) })
  }
  const chosen: number[] = []
  const covered = new Set<number>()
  while (chosen.length < most) {
    let best: { frame: number; gain: number; sees: Set<number> } | null = null
    for (const { frame, sees } of views) {
      const gain = [...sees].reduce((sum, i) => sum + (covered.has(i) ? 0.02 : 1) * weight[i], 0)
      if (!chosen.includes(frame) && gain > (best?.gain ?? 0)) best = { frame, gain, sees }
    }
    if (!best || (chosen.length && best.gain < 0.12 * points.length)) break
    chosen.push(best.frame)
    for (const i of best.sees) covered.add(i)
  }
  return chosen
}

function beside(points: Point[], off: number): Point[] {
  const some = points.filter((_, i) => i % 3 === 0 || i === points.length - 1)
  return some.map(([x, y], i) => {
    const [a, b] = [some[Math.max(0, i - 2)], some[Math.min(some.length - 1, i + 2)]]
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    return [x - (off * (b[1] - a[1])) / long, y + (off * (b[0] - a[0])) / long]
  })
}

export async function photographOf(
  scan: Scan,
  inventory: Named,
  frame: number,
  ids: number[],
  traces: Trace[],
) {
  const f = scan.frames[frame]
  const turn = uprightTurn(scan, frame)
  const [width, height] = uprightSize(f, turn)
  const close = traces.some((t) => t.followed)
  const scale =
    (close ? Math.min(layout.close, Math.max(width, height)) : layout.photo) / Math.max(width, height)
  const [wide, tall] = [Math.round(width * scale), Math.round(height * scale)]
  const place = ({ x, y }: { x: number; y: number }): Point => {
    const [u, v] = toUpright(f, turn, depthToStored(f, [x, y]))
    return [(u + 0.5) * scale - 0.5, (v + 0.5) * scale - 0.5]
  }
  const board = new Board(wide, tall, layout.text, 0, tall - 34)
  const labels: [string, Point, string, string][] = []
  for (const [n, trace] of traces.entries()) {
    const id = `cable-${n + 1}`
    const track = trace.followed?.tracks.find((t) => t.frame === frame)
    if (trace.followed) {
      if (!track) continue
      const points = track.points.map((p): Point => {
        const [u, v] = toUpright(f, turn, p)
        return [(u + 0.5) * scale - 0.5, (v + 0.5) * scale - 0.5]
      })
      for (const side of [-1, 1])
        board.marks.push({
          kind: 'line',
          id,
          points: beside(points, side * layout.rail),
          stroke: seenInk.cable,
          width: 2.5,
          round: true,
          halo: seenInk.halo,
        })
      board.follow(points.filter((_, i) => i % 8 === 0))
      for (const end of trace.ends) {
        if (end.photograph?.frame !== frame) continue
        const at = end.photograph.at.map((v) => (v + 0.5) * scale - 0.5) as Point
        board.marks.push(...endMark(id, at, end, 9))
        board.keep(at, 12)
        labels.push([labelled(inventory, traces, trace, end), at, seenInk.cable, id])
      }
      continue
    }
    const line = spaced(trace.line, 0.02)
    const seen = await visible(scan, frame, line)
    let run: Point[] = []
    const flush = () => {
      if (run.length > 1) board.follow(run)
      if (run.length > 1)
        board.marks.push({
          kind: 'line',
          id,
          points: run,
          stroke: seenInk.cable,
          width: layout.line,
          round: true,
          halo: seenInk.halo,
        })
      run = []
    }
    for (const q of seen) {
      if (q) run.push(place(q))
      else flush()
    }
    flush()
    const shown = await visible(
      scan,
      frame,
      trace.ends.flatMap((e) => (e.at ? [e.at] : [])),
    )
    for (const [i, q] of shown.entries()) {
      if (!q) continue
      const at = place(q)
      board.marks.push(...endMark(id, at, trace.ends[i], 9))
      board.keep(at, 12)
      labels.push([labelled(inventory, traces, trace, trace.ends[i]), at, seenInk.cable, id])
    }
  }
  for (const [text, at, color, id] of labels) board.write(text, at, color, id)
  for (const k of ids) {
    const t = inventory.things[k]
    const c = depthPixel(f, centreOf(t.box))
    if (!t.frames.includes(frame) || !c || c.x < 0 || c.y < 0 || c.x >= f.width || c.y >= f.height) continue
    board.write(called(inventory, t.id), place(c), seenInk.text, t.id)
  }
  board.marks.push({
    kind: 'text',
    at: [12, tall - 18],
    text: `Photograph, frame ${frame}, ${f.time.toFixed(2)} s`,
    size: 16,
    color: ink.text,
    halo: seenInk.halo,
  })
  return {
    shows: 'photograph' as const,
    kind: 'photograph' as const,
    frame,
    drawing: {
      width: wide,
      height: tall,
      background: ink.paper,
      backdrop: { data: await photo(scan, f), type: 'image/jpeg', turn },
      marks: board.marks,
    } as Drawing,
    reference: null,
  }
}

export async function picturesOf(
  opened: OpenedScan,
  scan: Scan,
  inventory: Named,
  ids: number[],
  traces: Trace[],
) {
  const pictures: (Awaited<ReturnType<typeof planOf>> | Awaited<ReturnType<typeof photographOf>>)[] =
    traces.length && traces.every((t) => t.followed?.inPicture)
      ? []
      : [await planOf(opened, scan, inventory, ids, traces)]
  const proof = traces.flatMap((t) => t.ends.flatMap((e) => (e.photograph ? [e.photograph.frame] : [])))
  const tracked = traces.flatMap((t) => t.followed?.tracks.map((k) => k.frame) ?? [])
  const frames = tracked.length
    ? [...new Set(tracked)].slice(0, layout.photos)
    : traces.length
      ? [...new Set([...(await choose(scan, traces, 1)), ...proof])].slice(0, layout.photos)
      : [...new Set(ids.flatMap((k) => inventory.things[k].views.slice(0, 1).map((v) => v.frame)))].slice(
          0,
          layout.photos,
        )
  for (const frame of frames) pictures.push(await photographOf(scan, inventory, frame, ids, traces))
  return pictures
}
