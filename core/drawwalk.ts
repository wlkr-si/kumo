import { type PerspectiveCamera, project } from './camera.ts'
import type { XYZ } from './capture.ts'
import { type Drawing, type Mark, type Point, type Slab, slabsTouch, textSlab, textWidth } from './drawing.ts'
import { ink } from './drawplan.ts'
import { proposedInk } from './drawoverlay.ts'
import { isOpen, type Storey, wallPieces } from './home.ts'
import { cellIs, hatching, onWall } from './massing.ts'
import { type Flat, outlines } from './plan.ts'
import { cellSized, listed, look, type Scene, type Shown, type Station, type WalkLook, type WalkState } from './walk.ts'

export type Raster = { width: number; height: number; rgba: Uint8Array }
export type Sheet = { drawing: Drawing; raster: Raster }
export type Titled = { state: WalkState; title: string }

const hex = (rgb: number[]) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`
const page = { foot: 122, left: 24, text: 18, title: 24, gap: 10, head: 86, label: 40, key: 54, wide: 1200 }
const between = (a: XYZ, b: XYZ, t: number) => a.map((v, k) => v + (b[k] - v) * t) as XYZ

function runs(camera: PerspectiveCamera, shown: Shown, from: XYZ, to: XYZ, spare: number) {
  const count = Math.max(2, Math.ceil(Math.hypot(...from.map((v, k) => to[k] - v)) / 0.02))
  const out: { seen: boolean; points: Point[] }[] = []
  for (let n = 0; n <= count; n++) {
    const at = project(camera, between(from, to, n / count))
    if (!at?.inside) {
      out.push({ seen: false, points: [] })
      continue
    }
    const k = Math.round(at.y) * shown.width + Math.round(at.x)
    const seen = at.depth < shown.depth[k] + spare + 0.01 * at.depth
    const last = out.at(-1)
    if (last?.seen === seen && last.points.length) last.points.push([at.x, at.y])
    else out.push({ seen, points: [...(last?.points.length ? [last.points[last.points.length - 1]] : []), [at.x, at.y]] })
  }
  return out.filter(({ points }) => points.length > 1)
}

export function proposedMarks(camera: PerspectiveCamera, shown: Shown, scene: Scene, named: boolean): Mark[] {
  const s = Math.max(0.5, camera.width / page.wide)
  const marks: Mark[] = []
  const names: { id: string; text: string; top: XYZ; seen: boolean }[] = []
  for (const { pieces, box } of scene.shapes) {
    const edges = pieces.flatMap(({ corners }) => [0, 1, 2, 3, 4, 5, 6, 7].flatMap((a) => [1, 2, 4].filter((bit) => !(a & bit)).map((bit): [XYZ, XYZ] => [corners[a], corners[a | bit]])))
    const drawn = edges.flatMap(([a, b]) => runs(camera, shown, a, b, 0.012))
    const seen = drawn.filter((run) => run.seen)
    const long = (list: typeof drawn) => list.reduce((sum, { points }) => sum + points.length, 0)
    const hidden = long(seen) < 0.12 * long(drawn)
    if (hidden) for (const { points } of drawn) marks.push({ kind: 'line', id: box.id, points, stroke: proposedInk.quiet, width: 1.4 * s })
    for (const { points } of seen) marks.push({ kind: 'line', id: box.id, points, stroke: proposedInk.base, width: 3 * s, round: true })
    if (drawn.length) {
      const high = Math.max(...box.corners.map((c) => c[1]))
      names.push({ id: box.id, text: box.name, top: [box.centre[0], high, box.centre[2]], seen: !hidden })
    }
  }
  for (const { id, name, at } of scene.lines) {
    const drawn = at.slice(1).flatMap((b, n) => runs(camera, shown, at[n], b, 0.05))
    for (const { seen, points } of drawn)
      marks.push({ kind: 'line', id, points, stroke: seen ? proposedInk.base : proposedInk.quiet, width: (seen ? 5 : 1.6) * s, round: true, ...(seen && named ? { halo: proposedInk.halo } : {}) })
    if (drawn.length) names.push({ id, text: name, top: at[Math.floor(at.length / 2)], seen: drawn.some((run) => run.seen) })
  }
  for (const { id, name, at } of scene.spots) {
    const spot = project(camera, at)
    if (!spot?.inside) continue
    marks.push({ kind: 'dot', id, at: [spot.x, spot.y], radius: 7 * s, fill: proposedInk.base, halo: proposedInk.halo })
    names.push({ id, text: name, top: at, seen: true })
  }
  if (!named) return marks
  const put: Slab[] = []
  for (const { id, text, top, seen } of names) {
    const at = project({ ...camera, near: 0.05 }, top)
    if (!at) continue
    const words = `${text}, proposed${seen ? '' : ', hidden here'}`
    const wide = textWidth(words, 20, true)
    const x = Math.min(camera.width - wide / 2 - 14, Math.max(wide / 2 + 14, at.x))
    for (const d of [24, 52, 80, -24, -52, 110]) {
      const y = Math.min(camera.height - 20, Math.max(20, at.y - d))
      const mark: Extract<Mark, { kind: 'text' }> = { kind: 'text', id, at: [x, y], text: words, size: 20, bold: true, anchor: 'middle', color: seen ? proposedInk.dark : proposedInk.quiet, halo: proposedInk.halo }
      const slab = textSlab(mark, 4)
      if (put.some((other) => slabsTouch(slab, other))) continue
      put.push(slab)
      marks.push(mark)
      break
    }
  }
  return marks
}

export function workedMarks(camera: PerspectiveCamera, shown: Shown, { massing }: Scene): Mark[] {
  const s = Math.max(0.5, camera.width / page.wide)
  const eye = camera.pose.slice(12, 15)
  const front = massing.edges.filter(({ from, facing }) => !facing || eye.reduce((sum, v, k) => sum + (v - from[k]) * facing[k], 0) > 0)
  return front.flatMap(({ id, from, to, is }) =>
    runs(camera, shown, from, to, 0.03)
      .filter(({ seen }) => seen)
      .map(({ points }): Mark => ({ kind: 'line', id, points, stroke: is === 'worked' ? ink.inferred : ink.edge, width: (is === 'worked' ? 3 : 1.5) * s })),
  )
}

type Key = 'unseen' | 'back' | 'worked' | 'leftOut' | 'proposed'
const keyWords: Record<Key, string> = {
  unseen: 'No recording saw this',
  back: 'Seen only from the other side',
  worked: 'Worked out, not seen',
  leftOut: 'Seen, but left out of the simple drawing',
  proposed: 'Proposed',
}

export const showsWorked = ({ is }: Shown, marks: Mark[]) =>
  marks.some((mark) => mark.kind === 'line' && mark.stroke === ink.inferred) || is.reduce((n, v) => n + Number(v === cellIs.worked), 0) > 0.002 * is.length

function keysIn(list: { shown: Shown; look: WalkLook; marks: Mark[] }[], proposed: boolean): Key[] {
  const share = (is: number) => Math.max(...list.map(({ shown }) => shown.is.reduce((n, v) => n + Number(v === is), 0) / shown.is.length))
  return [
    ...(share(cellIs.unseen) > 0.002 ? ['unseen' as const] : []),
    ...(share(cellIs.back) > 0.004 ? ['back' as const] : []),
    ...(list.some(({ shown, marks }) => showsWorked(shown, marks)) ? ['worked' as const] : []),
    ...(share(cellIs.leftOut) > 0.004 ? ['leftOut' as const] : []),
    ...(proposed ? ['proposed' as const] : []),
  ]
}

function keyRow(keys: Key[], y: number, size: number, width: number): Mark[] {
  const marks: Mark[] = []
  let x = page.left
  let row = y
  for (const key of keys) {
    const text = keyWords[key]
    const wide = 34 + textWidth(text, size) + 22
    if (x + wide > width) {
      x = page.left
      row += size + 8
    }
    const [h, w] = [16, 26]
    const fill = key === 'back' ? hatching.backPaper : key === 'worked' ? [248, 236, 222] : key === 'leftOut' ? [196, 188, 206] : hatching.paper
    const ring: Point[] = [[x, row - h / 2], [x + w, row - h / 2], [x + w, row + h / 2], [x, row + h / 2]]
    marks.push({ kind: 'area', rings: [ring], fill: key === 'proposed' ? '#ffffff' : hex(fill), stroke: key === 'proposed' ? proposedInk.base : ink.item, width: key === 'proposed' ? 3 : 1 })
    if (key === 'unseen' || key === 'worked')
      for (const d of [2, 10, 18]) marks.push({ kind: 'line', points: [[x + d, row + 7], [x + d + 7, row - 7]], stroke: hex(key === 'worked' ? hatching.worked : hatching.unseen), width: 1.8 })
    if (key === 'back') for (const d of [6, 13, 20]) for (const e of [-4, 4]) marks.push({ kind: 'dot', at: [x + d, row + e], radius: 1.5, fill: hex(hatching.back) })
    marks.push({ kind: 'text', at: [x + 34, row], text, size, color: ink.text })
    x += wide
  }
  return marks
}

export type Told = { recordings: string[]; layouts: string[]; taken: string; along: string; joined: string }

function shorten(text: string, size: number, width: number, bold = false) {
  if (textWidth(text, size, bold) <= width) return text
  let short = text
  while (short && textWidth(`${short}...`, size, bold) > width) short = short.slice(0, -1)
  return `${short.trimEnd()}...`
}

export const stateWords = (state: WalkState, layouts: string[]) => (state === 'now' ? 'As it is' : `Proposed: ${listed(layouts)}`)

export function leftOutWords(scene: Scene) {
  const small = scene.massing.small.length
  return small ? `${small} small thing${small === 1 ? '' : 's'}` : ''
}

export function drawStation(
  { camera, name }: Station,
  [n, total]: [number, number],
  shown: Shown,
  scene: Scene,
  which: WalkLook,
  { layouts, taken, joined }: Told,
  plain = false,
): Sheet {
  const { width, height } = shown
  const marks: Mark[] = [...(which === 'architectural' ? workedMarks(camera, shown, scene) : []), ...proposedMarks(camera, shown, scene, true)]
  const raster = { width, height, rgba: shown.rgba }
  const base = { type: 'image/png' as const, turn: 0 as const, data: new Uint8Array(), height }
  if (plain) return { raster, drawing: { width, height, background: ink.paper, backdrop: base, marks } }
  const keys = keysIn([{ shown, look: which, marks }], scene.state === 'proposed')
  const state = stateWords(scene.state, layouts)
  const right = textWidth(state, 20, true)
  const small = leftOutWords(scene)
  const by = (shown.by ?? []).map((part) => part.name)
  const from = by.length ? ` ${listed(by)}${by.length > 1 && joined ? `, ${joined}` : ''}` : ''
  const scans = `the scan${by.length > 1 ? 's' : ''}${from}`
  const what =
    which === 'detailed'
      ? `Drawn from ${scans}. Not a photograph.`
      : `Simplified from ${scans}, with flat walls and plain blocks. Not a photograph.${small ? ` ${small} left out.` : ''}`
  const gone = taken && scene.state === 'proposed' ? ` Taken out: ${taken}.` : ''
  const y = height + 30
  const heading = `${n} of ${total}  ${name}`
  const beside = textWidth(heading, page.title, true) + right + 3 * page.left < width
  const down = beside ? 0 : 30
  const keyed = keyRow(keys, y + 60 + down, 16, width)
  marks.push(
    { kind: 'area', rings: [[[-1, height - 0.5], [width, height - 0.5], [width, height + page.foot + 60], [-1, height + page.foot + 60]]], fill: ink.paper },
    { kind: 'text', at: [page.left, y], text: shorten(heading, page.title, width - 2 * page.left, true), size: page.title, bold: true, color: ink.text },
    { kind: 'text', at: beside ? [width - page.left, y] : [page.left, y + 30], text: shorten(state, 20, width - 2 * page.left, true), size: 20, bold: true, anchor: beside ? 'end' : 'start', color: scene.state === 'now' ? ink.quiet : proposedInk.dark },
    { kind: 'text', at: [page.left, y + 30 + down], text: shorten(what + gone, page.text, width - 2 * page.left), size: page.text, color: ink.quiet },
    ...keyed,
  )
  const low = keyed.reduce((most, mark) => (mark.kind === 'text' ? Math.max(most, mark.at[1]) : most), y + 38)
  return { raster, drawing: { width, height: Math.ceil(low + 24), background: ink.paper, backdrop: base, marks } }
}

function moved(mark: Mark, dx: number, dy: number): Mark {
  const to = ([x, y]: Point): Point => [x + dx, y + dy]
  if (mark.kind === 'area') return { ...mark, rings: mark.rings.map((ring) => ring.map(to)) }
  if (mark.kind === 'line') return { ...mark, points: mark.points.map(to) }
  return { ...mark, at: to(mark.at) }
}

export function drawStrip(all: Station[], shownStops: number[], scenes: Scene[], title: string, { layouts }: Told): Sheet {
  const stations = shownStops.map((n) => ({ ...all[n], n }))
  const columns = scenes.flatMap((scene) => (['detailed', 'architectural'] as const).map((which) => ({ scene, which })))
  const inRow = scenes.length > 1 || stations.length < 4 ? 1 : 2
  const across = inRow * columns.length
  const width = across > 2 ? 1600 : 1200
  const wide = Math.floor((width - 2 * page.left - (across - 1) * page.gap) / across)
  const high = Math.round(wide * 0.75)
  const rows = Math.ceil(stations.length / inRow)
  const top = page.head + (scenes.length > 1 ? 34 : 0)
  const bodies = top + rows * (high + page.label)
  const marks: Mark[] = []
  const cells: { shown: Shown; look: WalkLook; marks: Mark[] }[] = []
  const height = bodies + page.key
  const rgba = new Uint8Array(4 * width * height)
  const paper = [1, 3, 5].map((k) => Number.parseInt(ink.paper.slice(k, k + 2), 16))
  for (let k = 0; k < width * height; k++) rgba.set([...paper, 255], 4 * k)
  for (const [n, station] of stations.entries()) {
    const camera = cellSized(station.camera, wide)
    const y0 = top + Math.floor(n / inRow) * (high + page.label) + page.label - 8
    const x0 = page.left + (n % inRow) * columns.length * (wide + page.gap)
    marks.push({ kind: 'text', at: [x0, y0 - 16], text: shorten(`${station.n + 1}  ${station.name}`, 20, columns.length * wide, true), size: 20, bold: true, color: ink.text })
    for (const [s, scene] of scenes.entries()) {
      const both = look(camera, scene)
      for (const [w, which] of (['detailed', 'architectural'] as const).entries()) {
        const shown = both[which]
        const x = x0 + (2 * s + w) * (wide + page.gap)
        for (let row = 0; row < shown.height; row++) rgba.set(shown.rgba.subarray(4 * row * wide, 4 * (row + 1) * wide), 4 * ((y0 + row) * width + x))
        const own = [...(which === 'architectural' ? workedMarks(camera, shown, scene) : []), ...proposedMarks(camera, shown, scene, false)]
        cells.push({ shown, look: which, marks: own })
        marks.push(...own.map((mark) => moved(mark, x, y0)))
      }
    }
  }
  const head: Mark[] = [{ kind: 'text', at: [page.left, 32], text: shorten(title, 28, width - 2 * page.left, true), size: 28, bold: true, color: ink.text }]
  for (let k = 0; k < inRow; k++)
    for (const [s, scene] of scenes.entries()) {
      const x = page.left + (k * columns.length + 2 * s) * (wide + page.gap)
      if (scenes.length > 1)
        head.push({ kind: 'text', at: [x, 70], text: shorten(stateWords(scene.state, layouts), 22, 2 * wide, true), size: 22, bold: true, color: scene.state === 'now' ? ink.text : proposedInk.dark })
      const y = scenes.length > 1 ? 98 : 68
      for (const [w, text] of ['Drawn from the scan', 'Simplified'].entries()) head.push({ kind: 'text', at: [x + w * (wide + page.gap), y], text, size: 18, color: ink.quiet })
    }
  const keys = keysIn(cells, scenes.some((s) => s.state === 'proposed'))
  marks.push(...head, ...keyRow(keys, bodies + 24, 17, width))
  return {
    raster: { width, height, rgba },
    drawing: { width, height, background: ink.paper, backdrop: { type: 'image/png', turn: 0, data: new Uint8Array(), height }, marks },
  }
}

export function pathPlan(storey: Storey, line: Flat[][]) {
  const tidy = ([x, z]: Flat): Flat => [Number(x.toFixed(2)), Number(z.toFixed(2))]
  const walls = storey.walls.flatMap((wall) => wallPieces(wall).map(({ from, to, status }) => ({ seen: status === 'observed', line: [from, to].map((t) => tidy(onWall(wall, t))) })))
  const openings = storey.walls.flatMap((wall) => wall.openings.filter(isOpen).map((o) => o.ends.map(tidy)))
  const seen = { ...storey.grid, state: Uint8Array.from(storey.floorBy, (v) => Number(v > 0)) }
  return {
    floor: outlines(seen, 1).map((ring) => ring.map(tidy)),
    walls,
    openings,
    things: storey.things.filter((t) => t.standing).map((t) => t.corners.map(tidy)),
    rooms: storey.rooms.map((room) => ({ name: `Room ${room.number}`, at: tidy(room.middle) })),
    line,
  }
}
export type PathPlan = ReturnType<typeof pathPlan>
