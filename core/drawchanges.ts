import { type PlanCamera, project } from './camera.ts'
import { type Compared, holds, type Pair, type Side, type Told } from './changes.ts'
import { type Drawing, type Mark, type Point, textWidth } from './drawing.ts'
import { hatch, ink } from './drawplan.ts'
import type { PictureBox, PicturePanel } from './picture.ts'
import { cellState, centreOf, type Flat, outlines } from './plan.ts'
import { Refusal } from './select.ts'
import { called, centreOf as middleOf, footprint } from './things.ts'
import { uprightSize, uprightTurn } from './upright.ts'

const page = {
  width: 1200,
  left: 40,
  header: 112,
  around: 44,
  key: 62,
  line: 25,
  text: 18,
  mostScale: 210,
  mostHeight: 1100,
  wall: 7,
  dot: 12,
  notes: 14,
  side: 380,
  rows: 5,
}

function wrapped(text: string, width: number) {
  const lines = ['']
  for (const word of text.split(' ')) {
    const longer = `${lines.at(-1)} ${word}`.trim()
    if (textWidth(longer, page.text) > width && lines.at(-1)) lines.push(word)
    else lines[lines.length - 1] = longer
  }
  return lines
}

function dashed(points: Point[], width: number, stroke: string, on = 10, off = 7, closed = true): Mark[] {
  const ring = closed ? [...points, points[0]] : points
  return ring.slice(1).flatMap((b, i) => {
    const a = ring[i]
    const long = Math.hypot(b[0] - a[0], b[1] - a[1])
    const pieces = Math.max(1, Math.round((long + off) / (on + off)))
    const step = (long + off) / pieces
    const at = (t: number): Point => [
      a[0] + ((b[0] - a[0]) * t) / (long || 1),
      a[1] + ((b[1] - a[1]) * t) / (long || 1),
    ]
    return Array.from(
      { length: pieces },
      (_, n): Mark => ({
        kind: 'line',
        points: [at(n * step), at(Math.min(long, n * step + Math.max(3, step - off)))],
        stroke,
        width,
      }),
    )
  })
}

const cross = (ring: Point[], stroke = ink.text): Mark[] =>
  [
    [ring[0], ring[2]],
    [ring[1], ring[3]],
  ].map((points) => ({ kind: 'line', points, stroke, width: 2 }))

function arrow(a: Point, b: Point): Mark[] {
  const long = Math.hypot(b[0] - a[0], b[1] - a[1])
  if (long < 24) return []
  const [ux, uy] = [(b[0] - a[0]) / long, (b[1] - a[1]) / long]
  const tip: Point = [b[0] - ux * 15, b[1] - uy * 15]
  const wing = (s: number): Point => [tip[0] - ux * 13 + s * uy * 7, tip[1] - uy * 13 - s * ux * 7]
  return [
    {
      kind: 'line',
      points: [[a[0] + ux * 15, a[1] + uy * 15], tip],
      stroke: ink.text,
      width: 2.5,
      halo: ink.paper,
    },
    { kind: 'area', rings: [[tip, wing(1), wing(-1)]], fill: ink.text },
  ]
}

export function drawChanges(compared: Compared, list: Told[], title: string, summary: string) {
  const { before, after, relation, coverage, changes, walls } = compared
  const { plan } = before.inventory
  const laterFoot = (n: number): Flat[] => {
    const { box } = after.inventory.things[n]
    return footprint(box).map(([x, z]) => {
      const p = relation.toEarlier([x, box.base[1], z])
      return [p[0], p[2]]
    })
  }
  const earlierFoot = (k: number) => footprint(before.inventory.things[k].box)
  const drawn = [cellState.floor, cellState.covered, cellState.unseen]
  const shown = Array.from(coverage.grid.state, (s, k) => (drawn.includes(s) ? k : -1))
    .filter((k) => k >= 0)
    .map((k) => centreOf(coverage.grid, k))
  const spots = [
    ...shown,
    ...plan.walls.flatMap((w) => [w.from.at, w.to.at]),
    ...changes.flatMap((c) => [...c.earlier.flatMap(earlierFoot), ...c.later.flatMap(laterFoot)]),
  ]
  if (!spots.length)
    throw new Refusal(
      'nothing_to_draw',
      'Nothing in the earlier recording is large enough to draw.',
      'unavailable',
    )
  const [x0, x1, z0, z1] = spots.reduce(
    (b, [x, z]) => [Math.min(b[0], x), Math.max(b[1], x), Math.min(b[2], z), Math.max(b[3], z)],
    [Infinity, -Infinity, Infinity, -Infinity],
  )
  const width = page.width - 2 * page.left - 40
  const marked = list.filter((t) => t.status !== 'not seen' && !t.change?.stillThere)
  const quiet = list.filter((t) => t.change?.stillThere).length
  const notes = marked.slice(0, page.notes).map((t) => ({ number: t.number, lines: wrapped(t.say, width) }))
  const lost = list.filter((t) => t.status === 'not seen')
  const more = [
    ...(marked.length > page.notes
      ? [`${marked.length - page.notes} more places are marked on the plan and listed in the answer.`]
      : []),
    ...(lost.length
      ? [
          `${lost.length} ${lost.length === 1 ? 'thing was' : 'things were'} seen in only one of the two recordings. They are in thin grey, and nothing is known about whether they changed.`,
        ]
      : []),
    ...(quiet
      ? [
          `${quiet} ${quiet === 1 ? 'thing was' : 'things were'} listed differently in the two scans, and the same surfaces still stand there. ${quiet === 1 ? 'It has' : 'They have'} a pale box without a number.`,
        ]
      : []),
    ...(marked.length
      ? []
      : ['No change was found among what both recordings saw. Hatched parts were not looked at again.']),
  ].map((text) => wrapped(text, width))
  const rows = [...notes.map((n) => n.lines), ...more].reduce(
    (sum, lines) => sum + lines.length * page.line + 6,
    0,
  )
  const scale = Math.max(
    8,
    Math.floor(
      Math.min(
        page.mostScale,
        (page.width - 2 * page.left - 2 * page.around) / (x1 - x0),
        (page.mostHeight - page.header - 2 * page.around) / (z1 - z0),
      ),
    ),
  )
  const plotted = Math.ceil((z1 - z0) * scale)
  const height = page.header + plotted + 2 * page.around + rows + 20 + page.key
  const tidy = (v: number) => Number(v.toFixed(3)) + 0
  const low = tidy((plan.heights.floor ?? 0) - 0.1)
  const camera: PlanCamera = {
    kind: 'plan',
    width: page.width,
    height,
    origin: [tidy((x0 + x1) / 2 - page.width / 2 / scale), tidy(z0 - (page.header + page.around) / scale)],
    pixelsPerMetre: scale,
    low,
    high: tidy(plan.heights.top + 0.01),
  }
  const at = ([x, z]: Flat): Point => {
    const q = project(camera, [x, camera.low, z]) as { x: number; y: number }
    return [q.x, q.y]
  }
  const marks: Mark[] = []
  const floor = [cellState.floor, cellState.covered].flatMap((s) => outlines(coverage.grid, s))
  marks.push({ kind: 'area', id: 'floor', rings: floor.map((ring) => ring.map(at)), fill: ink.floor })
  marks.push(...hatch(coverage.grid, camera, 10))
  for (const wall of plan.walls) {
    const seen = walls.find((w) => w.wall === wall.id && w.in === 'earlier' && !w.opening)
    const missed = seen?.status === 'not seen'
    for (const part of wall.parts)
      marks.push({
        kind: 'line',
        id: wall.id,
        points: [at(part.from), at(part.to)],
        stroke: missed ? ink.unseen : ink.wall,
        width: page.wall,
      })
  }
  const still = changes.filter((c) => c.status === 'same')
  const words: Extract<Mark, { kind: 'text' }>[] = []
  for (const { earlier } of still)
    for (const k of earlier) {
      const ring = earlierFoot(k).map(at)
      const thing = before.inventory.things[k]
      marks.push({
        kind: 'area',
        id: thing.id,
        rings: [ring],
        fill: ink.furniture,
        stroke: ink.item,
        width: 1.5,
      })
      const crowded = changes.some(
        (c) =>
          c.status !== 'same' &&
          c.status !== 'not seen' &&
          !c.stillThere &&
          [...c.earlier.flatMap(earlierFoot), ...c.later.flatMap(laterFoot)].some((p) =>
            holds(thing.box, [p[0], thing.box.base[1], p[1]]),
          ),
      )
      const name = before.inventory.names.has(thing.id)
        ? called(before.inventory, thing.id)
        : thing.kind === 'table'
          ? 'Table'
          : thing.kind === 'seat'
            ? 'Seat'
            : null
      const middle = middleOf(thing.box)
      const wide = Math.max(...ring.map((p) => p[0])) - Math.min(...ring.map((p) => p[0]))
      if (name && !crowded && textWidth(name, 16) < wide - 8)
        words.push({
          kind: 'text',
          at: at([middle[0], middle[2]]),
          text: name,
          size: 16,
          color: ink.quiet,
          anchor: 'middle',
        })
    }
  marks.push(...words)
  const dots: Point[] = []
  const number = (n: number, ring: Point[], filled: boolean) => {
    const middle: Point = [
      ring.reduce((s, p) => s + p[0], 0) / ring.length,
      ring.reduce((s, p) => s + p[1], 0) / ring.length,
    ]
    const [half, tall] = [0, 1].map(
      (k) => (Math.max(...ring.map((p) => p[k])) - Math.min(...ring.map((p) => p[k]))) / 2,
    )
    const r = page.dot
    const tries: Point[] = [
      ...(Math.min(half, tall) > r + 4 ? [middle] : []),
      ...[1, 2, 3].flatMap((far): Point[] =>
        [
          [half + r, 0],
          [-half - r, 0],
          [0, -tall - r],
          [0, tall + r],
          [half + r, -tall - r],
          [-half - r, -tall - r],
          [half + r, tall + r],
          [-half - r, tall + r],
        ].map(([dx, dy]) => [middle[0] + dx * far * 0.85, middle[1] + dy * far * 0.85]),
      ),
    ]
    const free = (p: Point) =>
      p[0] > r + 4 &&
      p[0] < page.width - r - 4 &&
      dots.every((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) > 2 * r + 3)
    const spot = tries.find(free) ?? middle
    dots.push(spot)
    marks.push({ kind: 'dot', at: spot, radius: r, fill: ink.text, halo: ink.paper })
    if (!filled) marks.push({ kind: 'dot', at: spot, radius: r - 2, fill: ink.paper })
    marks.push({
      kind: 'text',
      at: spot,
      text: String(n),
      size: n > 9 ? 13 : 15,
      bold: true,
      color: filled ? ink.paper : ink.text,
      anchor: 'middle',
    })
  }
  const later: (() => void)[] = []
  for (const { number: n, status, change, wall } of list) {
    if (wall) {
      const ends = [at(wall.from), at(wall.to)]
      if (wall.is === 'open now') {
        marks.push({ kind: 'line', points: ends, stroke: ink.paper, width: page.wall + 3 })
        marks.push(...dashed(ends, 3, ink.text, 8, 6, false))
      } else {
        marks.push({ kind: 'line', points: ends, stroke: ink.text, width: page.wall + 5 })
        marks.push({ kind: 'line', points: ends, stroke: ink.paper, width: 4 })
      }
      later.push(() => number(n, ends, wall.is === 'closed now'))
      continue
    }
    if (!change) continue
    const [was, is] = [
      change.earlier.map((k) => earlierFoot(k).map(at)),
      change.later.map((k) => laterFoot(k).map(at)),
    ]
    if (change.stillThere) {
      for (const ring of [...was, ...is])
        marks.push({ kind: 'area', rings: [ring], fill: ink.furniture, stroke: ink.item, width: 1.5 })
      continue
    }
    if (status === 'not seen') {
      for (const ring of [...was, ...is])
        marks.push({ kind: 'area', rings: [ring], stroke: ink.item, width: 1.5 })
      continue
    }
    if (status === 'unsure') {
      for (const ring of [...was, ...is]) marks.push(...dashed(ring, 2, ink.quiet, 3, 4))
      later.push(() => number(n, [...is, ...was][0], false))
      continue
    }
    for (const ring of was) marks.push(...dashed(ring, 2.5, ink.text))
    for (const ring of is)
      marks.push({ kind: 'area', rings: [ring], fill: ink.paper, stroke: ink.text, width: 4 })
    if (status === 'gone') marks.push(...was.flatMap((ring) => cross(ring)))
    if (status === 'moved') {
      const middle = (ring: Point[]): Point => [(ring[0][0] + ring[2][0]) / 2, (ring[0][1] + ring[2][1]) / 2]
      later.push(() => marks.push(...arrow(middle(was[0]), middle(is[0]))))
    }
    later.push(() => {
      for (const ring of was) number(n, ring, false)
      for (const ring of is) number(n, ring, true)
    })
  }
  for (const draw of later) draw()
  marks.push(
    { kind: 'text', at: [page.left, 42], text: title, size: 30, bold: true, color: ink.text },
    { kind: 'text', at: [page.left, 78], text: summary, size: 18, color: ink.quiet },
    {
      kind: 'line',
      points: [
        [page.width - page.left - scale, 42],
        [page.width - page.left, 42],
      ],
      stroke: ink.text,
      width: 2.5,
    },
    {
      kind: 'text',
      at: [page.width - page.left - scale / 2, 26],
      text: '1 m',
      size: 16,
      color: ink.text,
      anchor: 'middle',
    },
  )
  let y = page.header + plotted + 2 * page.around + 14
  for (const { number: n, lines } of notes) {
    marks.push(
      { kind: 'dot', at: [page.left + 12, y], radius: 11, fill: ink.text },
      {
        kind: 'text',
        at: [page.left + 12, y],
        text: String(n),
        size: n > 9 ? 13 : 15,
        bold: true,
        color: ink.paper,
        anchor: 'middle',
      },
    )
    for (const text of lines) {
      marks.push({ kind: 'text', at: [page.left + 36, y], text, size: page.text, color: ink.text })
      y += page.line
    }
    y += 6
  }
  for (const lines of more) {
    for (const text of lines) {
      marks.push({ kind: 'text', at: [page.left + 36, y], text, size: page.text, color: ink.quiet })
      y += page.line
    }
    y += 6
  }
  marks.push(...keyRow(height - 30))
  const drawing: Drawing = { width: page.width, height, background: ink.paper, marks }
  return { drawing, camera }
}

function keyRow(y: number): Mark[] {
  let x = page.left
  const marks: Mark[] = []
  const box = (): Point[] => [
    [x, y - 9],
    [x + 26, y - 9],
    [x + 26, y + 9],
    [x, y + 9],
  ]
  const entry = (text: string, draw: Mark[]) => {
    marks.push(...draw, { kind: 'text', at: [x + 36, y], text, size: 16, color: ink.text })
    x += 36 + textWidth(text, 16) + 26
  }
  entry('Unchanged', [{ kind: 'area', rings: [box()], fill: ink.furniture, stroke: ink.item, width: 1.5 }])
  entry('Stood here', dashed(box(), 2.5, ink.text))
  entry('Gone', [...dashed(box(), 2.5, ink.text), ...cross(box())])
  entry('New, or moved to here', [
    { kind: 'area', rings: [box()], fill: ink.paper, stroke: ink.text, width: 4 },
  ])
  entry('Unsure', dashed(box(), 2, ink.quiet, 3, 4))
  entry(
    'Not looked at again',
    [2, 11, 20].map(
      (d): Mark => ({
        kind: 'line',
        points: [
          [x + d, y + 9],
          [x + d + 8, y - 9],
        ],
        stroke: ink.unseen,
        width: 1.5,
      }),
    ),
  )
  return marks
}

export type Shown = { number: number; of: Pair['of']; earlier: number | null; later: number | null }

export function pairSheet({ before, after }: Compared, list: Told[]) {
  const wanted = list.flatMap((t) =>
    (t.change?.stillThere ? [] : (t.change?.photographs ?? [])).map((pair) => ({ t, pair })),
  )
  const rows = wanted.filter(({ pair }) => pair.earlier && pair.later).slice(0, page.rows)
  const panel = (
    { scan }: Side,
    own: 'before' | 'after',
    number: number,
    { frame, box }: { frame: number; box: PictureBox },
  ) => {
    const f = scan.frames[frame]
    const turn = uprightTurn(scan, frame)
    const [width, height] = uprightSize(f, turn)
    const side = Math.min(
      width,
      height,
      Math.round(Math.max(3 * (box[2] - box[0]), 3 * (box[3] - box[1]), 0.6 * Math.min(width, height))),
    )
    const start = (low: number, high: number, most: number) =>
      Math.round(Math.max(0, Math.min(most - side, (low + high - side) / 2)))
    return {
      own,
      offset: f.offset + f.width * f.height * 9,
      bytes: f.jpegBytes,
      turn,
      crop: [start(box[0], box[2], width), start(box[1], box[3], height), side, side] as PictureBox,
      boxes: [box],
      label: `${number} ${own === 'before' ? 'earlier' : 'later'}`,
    }
  }
  const panels = rows.flatMap(({ t, pair }) => [
    panel(before, 'before', t.number, pair.earlier as { frame: number; box: PictureBox }),
    panel(after, 'after', t.number, pair.later as { frame: number; box: PictureBox }),
  ])
  return {
    panels,
    panelWidth: page.side,
    shown: rows.map(
      ({ t, pair }): Shown => ({
        number: t.number,
        of: pair.of,
        earlier: pair.earlier?.frame ?? null,
        later: pair.later?.frame ?? null,
      }),
    ),
  }
}
export type SheetPanel = PicturePanel & { own: 'before' | 'after' }
