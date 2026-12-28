import { type PlanCamera, project } from './camera.ts'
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
import { hatch, ink } from './drawplan.ts'
import {
  type BetterView,
  bestReading,
  betterViews,
  cellAt,
  type Home,
  type HomeRoute,
  type HomeWall,
  openingMetres,
  type Storey,
  wallLength,
  wallPieces,
  wallRoom,
  worstDoubt,
} from './home.ts'
import { cellState, centreOf, type Flat, mix, outlines } from './plan.ts'
import { Refusal } from './select.ts'

const page = {
  width: 1200,
  left: 40,
  header: 104,
  key: 76,
  around: 62,
  caption: 34,
  line: 25,
  mostScale: 170,
  leastScale: 14,
  mostHeight: 1500,
  mostCaption: 560,
  wall: 7,
  text: 20,
}
const differ = '#2b5fa8'
type Text = Extract<Mark, { kind: 'text' }>
type Box = { x0: number; x1: number; z0: number; z1: number }
type Panel = { storey: Storey; group: number; box: Box; caption: [string[], string]; x: number; y: number; wide: number }
export type HomePicture = { group: number; storey: number; camera: PlanCamera }

function boxOf({ grid, walls, things }: Storey): Box {
  const box = { x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity }
  const add = ([x, z]: Flat) => {
    box.x0 = Math.min(box.x0, x)
    box.x1 = Math.max(box.x1, x)
    box.z0 = Math.min(box.z0, z)
    box.z1 = Math.max(box.z1, z)
  }
  for (const wall of walls) for (const end of [wall.low, wall.high]) add(onWall(wall, end.at))
  for (const thing of things) for (const corner of thing.corners) add(corner)
  for (let k = 0; k < grid.state.length; k++)
    if ([cellState.floor, cellState.covered, cellState.unseen].includes(grid.state[k])) add(centreOf(grid, k))
  return box
}

const onWall = ({ along, normal, offset }: HomeWall, at: number): Flat => [
  along[0] * at + normal[0] * offset,
  along[1] * at + normal[1] * offset,
]

function wrapped(text: string, size: number, width: number) {
  const lines = ['']
  for (const word of text.split(' ')) {
    const longer = `${lines.at(-1)} ${word}`.trim()
    if (textWidth(longer, size) > width && lines.at(-1)) lines.push(word)
    else lines[lines.length - 1] = longer
  }
  return lines
}

function captionIn([names, note]: [string[], string], width: number) {
  const room = Math.max(60, width - textWidth(note, 19, true))
  const fits = names.find((text) => textWidth(text, 19, true) <= room)
  return `${fits ?? clippedInside(names.at(-1) ?? '', 19, room)}${note}`
}

function captionOf(home: Home, group: number, storey: Storey, storeys: number): [string[], string] {
  const names = storey.parts.map((p) => p.name)
  const shown = [4, 3, 2, 1].map((count) =>
    names.length > count
      ? `${names.slice(0, count).join(', ')} and ${names.length - count} more`
      : names.join(', ').replace(/, ([^,]*)$/, ' and $1'),
  )
  if (names.length > 1) shown.push(`${names.length} recordings`)
  const level = storeys > 1 ? `, storey ${home.groups[group].storeys.indexOf(storey) + 1}` : ''
  const apart = home.joins.find((j) => j.apart && storey.parts.some((p) => p.recordingId === j.recordingId))
  const why: Record<string, string> = {
    ambiguous_alignment: 'fits more than one place',
    walls_disagree: 'a wall does not fit',
    contents_disagree: 'too much of it differs',
    heights_disagree: 'the floor or ceiling is at another height',
    no_overlap: 'nothing shared was found',
    weak_overlap: 'too little is shared',
    conflicting_alignment: 'two joins disagree',
  }
  if (apart?.apart && names.length < 2) return [shown, `${level}  ·  not joined, ${why[apart.apart.code] ?? 'so drawn apart'}`]
  const doubts = storey.parts.map(worstDoubt)
  if (names.length > 1 && storey.walls.some((w) => w.missing.some(({ asDoor }) => !asDoor) || w.shifted.length))
    return [shown, `${level}  ·  joined, but the walls disagree`]
  const joined = doubts.includes(null)
    ? '  ·  joined, with an unknown error'
    : `  ·  estimated join error up to ${Math.max(0.01, ...doubts.map((d) => d ?? 0)).toFixed(2)} m`
  return [shown, `${level}${names.length > 1 ? joined : ''}`]
}

function arrange(home: Home, footer: number) {
  const panels = home.groups.flatMap(({ storeys }, group) =>
    storeys.map((storey) => ({
      storey,
      group,
      box: boxOf(storey),
      caption: captionOf(home, group, storey, storeys.length),
    })),
  )
  const drawn = panels.filter(({ box }) => Number.isFinite(box.x0))
  if (!drawn.length)
    throw new Refusal(
      'nothing_to_draw',
      'Nothing in these recordings is large enough or seen well enough to draw. Record the rooms again.',
      'unavailable',
    )
  const joined = drawn[0].storey.parts.length > 1
  const lay = (scale: number, mostHeight: number) => {
    const placed: Panel[] = []
    let [x, y, tall] = [page.left / 2, page.header, 0]
    for (const [n, panel] of drawn.entries()) {
      const { box } = panel
      const wide = Math.max(
        (box.x1 - box.x0) * scale + 2 * page.around,
        Math.min(page.mostCaption, textWidth(`${panel.caption[0][0]}${panel.caption[1]}`, 19, true) + 60),
      )
      const high = (box.z1 - box.z0) * scale + 2 * page.around + page.caption
      if (n && (x + wide > page.width || (n === 1 && joined))) {
        x = page.left / 2
        y += tall
        tall = 0
      }
      if (x + wide > page.width) return null
      placed.push({ ...panel, x, y, wide })
      x += wide
      tall = Math.max(tall, high)
    }
    const height = y + tall + footer
    return height <= mostHeight + footer ? { panels: placed, scale, height: Math.ceil(height) } : null
  }
  for (const [most, least, mostHeight] of [
    [page.mostScale, 60, page.mostHeight],
    [60, page.leastScale, 2 * page.mostHeight],
  ])
    for (let scale = most; scale >= least; scale -= 1) {
      const found = lay(scale, mostHeight)
      if (found) return found
    }
  throw new Refusal(
    'home_too_large',
    'These recordings spread too far to draw on one page. Name fewer of them.',
    'unsupported',
  )
}

function keyRow(y: number, extra: { route: boolean; differs: boolean; unknown: boolean }): Mark[] {
  const marks: Mark[] = []
  let x = page.left
  const size = 17
  const rect = (more: Partial<Extract<Mark, { kind: 'area' }>>, w: number, h: number) => {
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
    x += w + 8
  }
  const line = (stroke: string, width: number) => {
    marks.push({ kind: 'line', points: [[x, y], [x + 26, y]], stroke, width, round: true })
    x += 34
  }
  const word = (text: string) => {
    marks.push({ kind: 'text', at: [x, y], text, size, color: ink.text })
    x += textWidth(text, size) + 22
  }
  rect({ fill: ink.wall }, 26, page.wall)
  word('Seen')
  rect({ fill: ink.paper, stroke: ink.inferred, width: 2.5 }, 26, page.wall)
  word('Worked out')
  const from = x
  rect({ fill: ink.paper, stroke: ink.unseen, width: 1.5 }, 26, 16)
  for (const d of [3, 11, 19])
    marks.push({ kind: 'line', points: [[from + d - 2, y + 7], [from + d + 10, y - 7]], stroke: ink.unseen, width: 1.5 })
  word('Not seen')
  rect({ fill: ink.floor, stroke: ink.unseen, width: 1 }, 26, 16)
  word('Floor seen')
  if (extra.route) {
    line(ink.measure, 5)
    word('Route')
  }
  if (extra.unknown) {
    line(ink.inferred, 5)
    word('Route over floor not seen')
  }
  if (extra.differs) {
    line(differ, 4)
    word('Recordings differ')
  }
  return marks
}

function scaleMarks(y: number, scale: number): Mark[] {
  const size = 17
  const step = [10, 5, 2, 1, 0.5].find((m) => m * scale <= 190) ?? 0.5
  const [a, b] = [page.width - 130 - step * scale, page.width - 130]
  const marks: Mark[] = [
    { kind: 'line', id: 'scale', points: [[a, y], [b, y]], stroke: ink.text, width: 2.5 },
    ...[a, b].map((at): Mark => ({
      kind: 'line',
      id: 'scale',
      points: [[at, y - 7], [at, y + 7]],
      stroke: ink.text,
      width: 2.5,
    })),
    { kind: 'text', at: [(a + b) / 2, y - 18], text: `${step} m`, size, color: ink.text, anchor: 'middle' },
  ]
  const corner: Point = [page.width - 84, y - 18]
  for (const [name, dx, dy] of [
    ['X', 1, 0],
    ['Z', 0, 1],
  ] as const) {
    const tip: Point = [corner[0] + dx * 32, corner[1] + dy * 32]
    marks.push(
      { kind: 'line', id: 'axes', points: [corner, tip], stroke: ink.quiet, width: 2 },
      { kind: 'text', at: [tip[0] + dx * 12, tip[1] + dy * 13], text: name, size: 16, color: ink.quiet, anchor: 'middle' },
    )
  }
  return marks
}

function drawStorey(
  { storey, box, caption, x, y, wide }: Panel,
  camera: PlanCamera,
  route: HomeRoute | null,
  views: BetterView[],
): Mark[] {
  const { grid, walls, things, rooms, openings, doorways, disagreements, levels, levelOf } = storey
  const scale = camera.pixelsPerMetre
  const marks: Mark[] = []
  const at = ([px, pz]: Flat): Point => {
    const q = project(camera, [px, camera.low, pz]) as { x: number; y: number }
    return [q.x, q.y]
  }
  const differing = new Set(disagreements.flatMap((d) => d.about))
  const area = (state: number, fill: string) => {
    const rings = outlines(grid, state).map((ring) => ring.map(at))
    if (rings.length) marks.push({ kind: 'area', rings, fill })
  }
  area(cellState.floor, ink.floor)
  const main = levels.reduce((a, b) => (b.cells > a.cells ? b : a), levels[0])
  for (const [n, level] of levels.entries()) {
    if (level === main || level.cells < 100) continue
    const rings = outlines({ ...grid, state: Uint8Array.from(levelOf, (v) => Number(v === n)) }, 1)
    if (rings.length)
      marks.push({
        kind: 'area',
        id: level.id,
        rings: rings.map((ring) => ring.map(at)),
        fill: ink.raised,
        stroke: ink.item,
        width: 1.5,
      })
  }
  area(cellState.covered, ink.low)
  marks.push(...hatch(grid, camera, 11))

  const labels: Slab[] = []
  const solids: Slab[] = []
  const bounds = {
    left: x,
    top: y + page.caption - 4,
    right: Math.max(at([box.x1, 0])[0] + page.around, x + 260),
    bottom: at([0, box.z1])[1] + page.around,
  }
  const free = (slabs: Slab[], avoid: Slab[]) =>
    slabs.every(
      (slab) =>
        slabCorners(slab).every(
          ([px, py]) => px > bounds.left && px < bounds.right && py > bounds.top && py < bounds.bottom,
        ) &&
        !labels.some((other) => slabsTouch(slab, other)) &&
        !avoid.some((other) => slabsTouch(slab, other)),
    )
  const settle = (options: { marks: Mark[]; slabs: Slab[] }[], avoid: Slab[]) => {
    const found = options.find((option) => free(option.slabs, avoid))
    if (!found) return false
    labels.push(...found.slabs)
    marks.push(...found.marks)
    return true
  }
  const write = (text: string, where: Point, size: number, more: Partial<Text> = {}): Text => ({
    kind: 'text',
    at: where,
    text,
    size,
    color: ink.text,
    anchor: 'middle',
    halo: ink.paper,
    ...more,
  })

  const boxes = new Map<string, Slab>()
  for (const thing of [...things].sort((a, b) => Number(b.standing) - Number(a.standing))) {
    const corners = thing.corners.map(at)
    const odd = differing.has(thing.id)
    marks.push({
      kind: 'area',
      id: thing.id,
      rings: thing.outline ? thing.outline.map((ring) => ring.map(at)) : [corners],
      ...(thing.standing ? { fill: ink.furniture } : {}),
      stroke: odd ? differ : thing.standing ? ink.edge : ink.item,
      width: odd ? 3.5 : thing.standing ? 2 : 1.2,
    })
    if (thing.standing && !thing.outline)
      for (const [n, side] of thing.sides.entries())
        if (side === 'inferred' && !odd)
          marks.push({
            kind: 'line',
            id: thing.id,
            points: [corners[n], corners[(n + 1) % 4]],
            stroke: ink.inferred,
            width: 2.5,
            round: true,
          })
    const slab = lineSlab(
      [mix(corners[0], corners[3], 0.5), mix(corners[1], corners[2], 0.5)],
      Math.hypot(corners[3][0] - corners[0][0], corners[3][1] - corners[0][1]),
    )
    boxes.set(thing.id, slab)
    if (thing.standing || odd) solids.push(slab)
  }
  const slabOf = (id: string) => boxes.get(id) as Slab
  const back = (wall: HomeWall, [px, py]: Point, d: number): Point => [
    px - wall.normal[0] * d,
    py - wall.normal[1] * d,
  ]
  const wallSlabs: Slab[] = []
  for (const wall of walls) {
    const corner = [wall.low, wall.high].map((end) => (end.is === 'corner' ? page.wall / scale : 0))
    for (const piece of wallPieces(wall)) {
      const [from, to] = [
        piece.from - (Math.abs(piece.from - wall.low.at) < 0.01 && outward(walls, wall, 0) ? corner[0] : 0),
        piece.to + (Math.abs(piece.to - wall.high.at) < 0.01 && outward(walls, wall, 1) ? corner[1] : 0),
      ]
      const [a, b] = [at(onWall(wall, from)), at(onWall(wall, to))]
      const seen = piece.status === 'observed'
      const odd = differing.has(wall.id)
      marks.push({
        kind: 'area',
        id: wall.id,
        rings: [[a, b, back(wall, b, page.wall), back(wall, a, page.wall)]],
        fill: odd ? differ : seen ? ink.wall : ink.paper,
        ...(seen || odd ? {} : { stroke: ink.inferred, width: 2.5 }),
      })
      wallSlabs.push(lineSlab([a, b], 2 * page.wall))
    }
  }
  const partial = new Set(doorways.flatMap((d) => d.sameCrossing?.others.map((o) => o.id) ?? []))
  for (const { kind, wall, ends, id, frame } of openings) {
    if (partial.has(id) && !differing.has(id)) continue
    const [a, b] = ends.map(at)
    if (kind === 'opening') {
      if (frame) {
        for (const tip of [mix(a, b, 0.16), mix(a, b, 0.84)]) {
          const tick: Point[] = [back(wall, tip, -5), back(wall, tip, 5)]
          marks.push({ kind: 'line', id, points: tick, stroke: ink.inferred, width: 3 })
          wallSlabs.push(lineSlab(tick, 4))
        }
      } else if (differing.has(id)) marks.push({ kind: 'line', id, points: [a, b], stroke: differ, width: 3.5 })
      continue
    }
    marks.push(
      {
        kind: 'area',
        id,
        rings: [[back(wall, a, -1), back(wall, b, -1), back(wall, b, page.wall + 1), back(wall, a, page.wall + 1)]],
        fill: ink.paper,
        stroke: ink.wall,
        width: 1.3,
      },
      { kind: 'line', id, points: [back(wall, a, page.wall / 2), back(wall, b, page.wall / 2)], stroke: ink.wall, width: 1.3 },
    )
  }

  const paths: Slab[] = []
  if (route) {
    const line = route.line.map(at)
    marks.push({ kind: 'line', id: 'route', points: line, stroke: ink.measure, width: 5, round: true, halo: ink.paper })
    for (const { from, to } of route.unknown) {
      const ends = [at(from), at(to)]
      marks.push({ kind: 'line', id: 'route-unseen', points: ends, stroke: ink.inferred, width: 6, round: true })
    }
    for (const [n, spot] of line.entries()) {
      const end = !n || n === line.length - 1
      marks.push({ kind: 'dot', id: 'route', at: spot, radius: end ? 8 : 5, fill: ink.measure, halo: ink.paper })
      if (n) paths.push(lineSlab([line[n - 1], spot], 12))
    }
  }

  const numbers = views.flatMap((v) =>
    v.at.filter((spot) => cellAt(grid, spot) >= 0).map((spot) => ({ number: v.number, spot })),
  )
  for (const view of numbers) {
    const [px, py] = at(view.spot)
    const spots = [0, 24, 40].flatMap((d) =>
      Array.from({ length: d ? 8 : 1 }, (_, n): Point => [
        px + d * Math.cos((n * Math.PI) / 4),
        py + d * Math.sin((n * Math.PI) / 4),
      ]),
    )
    settle(
      spots.map((spot) => ({
        marks: [
          { kind: 'dot', id: `view-${view.number}`, at: spot, radius: 13, fill: ink.text, halo: ink.paper } as Mark,
          write(String(view.number), spot, 17, { color: ink.paper, bold: true, halo: undefined }),
        ],
        slabs: [{ x: spot[0], y: spot[1], width: 30, height: 30, angle: 0 }],
      })),
      paths,
    )
  }
  const byRoom = rooms.map((): { spot: Flat; away: number }[] => [])
  for (let j = 0; j < grid.rows; j += 4)
    for (let i = 0; i < grid.columns; i += 4) {
      const k = j * grid.columns + i
      const n = storey.room[k]
      if (!rooms[n]) continue
      const spot = centreOf(grid, k)
      const [x, z] = rooms[n].middle
      byRoom[n].push({ spot, away: Math.hypot(spot[0] - x, spot[1] - z) })
    }
  const clear = [...solids, ...wallSlabs, ...paths]
  for (const [n, room] of rooms.entries()) {
    const title = `Room ${room.number}`
    const spots = byRoom[n].sort((a, b) => a.away - b.away).map((s) => at(s.spot))
    spots.unshift(at(room.middle))
    const trySize = (size: number, full: boolean, avoid: Slab[]) => {
      const label = write(title, [0, 0], size, { bold: true })
      const texts = [label]
      if (full)
        texts.push(
          write(`${room.floor.toFixed(1)} m² of floor seen`, [0, 0], Math.max(13, size * 0.62), {
            color: ink.quiet,
          }),
        )
      const slabs = texts.map((text) => textSlab(text, 4))
      for (const [x, y] of spots) {
        slabs[0].x = x
        slabs[0].y = full ? y - size * 0.45 : y
        if (full) {
          slabs[1].x = x
          slabs[1].y = y + size * 0.6
        }
        if (!free(slabs, avoid)) continue
        for (const [i, slab] of slabs.entries()) texts[i].at = [slab.x, slab.y]
        labels.push(...slabs)
        marks.push(...texts)
        return true
      }
      return false
    }
    const found =
      [28, 22, 18].some((size) => trySize(size, true, clear)) ||
      trySize(18, false, clear) ||
      trySize(18, false, [])
    if (!found) marks.push(write(title, at(room.middle), 16, { bold: true }))
  }
  if (route && route.line.length > 1) {
    const line = route.line.map(at)
    const text = `${route.metres.toFixed(2)} m`
    const options = line.slice(1).flatMap((b, n) => {
      const a = line[n]
      const long = Math.hypot(b[0] - a[0], b[1] - a[1])
      const side: Point = long ? [-(b[1] - a[1]) / long, (b[0] - a[0]) / long] : [0, 1]
      return [0.5, 0.3, 0.7].flatMap((t) =>
        [22, -22, 40, -40].map((d) => {
          const [mx, my] = mix(a, b, t)
          const mark = write(text, [mx + side[0] * d * 1.5, my + side[1] * d], 22, { color: ink.measure, bold: true })
          return { marks: [mark], slabs: [textSlab(mark, 3)] }
        }),
      )
    })
    settle(options, clear)
  }
  for (const [n] of rooms.entries()) {
    const own = walls
      .filter((wall) => wallRoom(storey, wall) === n && wall.high.at - wall.low.at > 0.8)
      .sort((a, b) => b.high.at - b.low.at - (a.high.at - a.low.at))
    const done: HomeWall[] = []
    for (const wall of own) {
      if (done.some((w) => Math.abs(w.along[0] * wall.along[0] + w.along[1] * wall.along[1]) > 0.9)) continue
      const size = wallLength(wall, storey)
      if (size.doubt) continue
      const ends = [wall.low, wall.high].map((e) => (e.is === 'open' || e.is === 'crossing' ? 'arrow' : 'tick')) as [
        'arrow' | 'tick',
        'arrow' | 'tick',
      ]
      const text =
        size.low === null
          ? `about ${size.metres.toFixed(2)} m`
          : `${size.atLeast ? 'at least ' : ''}${(size.atLeast ? size.low : size.metres).toFixed(2)} m`
      const [a, b] = [at(onWall(wall, wall.low.at)), at(onWall(wall, wall.high.at))]
      const options = [-34, 24, 40].flatMap((d) => {
        const [mx, mz] = onWall(wall, (wall.low.at + wall.high.at) / 2)
        const k = cellAt(grid, [mx + (wall.normal[0] * d) / scale, mz + (wall.normal[1] * d) / scale])
        if (d < 0 && k >= 0 && storey.room[k] >= 0) return []
        const style = { color: ink.measure, size: page.text, halo: ink.paper, width: 2, tick: 7 }
        const made = dimension(wall.id, [a, b], [wall.normal[0] * d, wall.normal[1] * d], text, style, ends)
        return made.room < 0 ? [] : [{ marks: made.marks, slabs: [made.label, made.line] }]
      })
      if (settle(options, [...wallSlabs, ...paths, ...solids])) done.push(wall)
    }
  }
  for (const door of doorways) {
    const opening = bestReading(door)
    const [a, b] = opening.ends.map(at)
    const text = opening.frame ? 'Frame' : door.sameCrossing ? 'Opening' : `${openingMetres(opening.best).toFixed(2)} m`
    const options = [1, -1].flatMap((sign) =>
      [30, 44].map((d) => {
        const [mx, my] = mix(a, b, 0.5)
        const spot: Point = [mx + opening.wall.normal[0] * d * sign, my + opening.wall.normal[1] * d * sign]
        const mark = write(text, spot, 16, { color: ink.quiet })
        return { marks: [mark], slabs: [textSlab(mark, 2)] }
      }),
    )
    settle(options, clear)
  }
  for (const thing of things) {
    const odd = differing.has(thing.id)
    if (!odd && (!thing.standing || Math.min(slabOf(thing.id).width, slabOf(thing.id).height) < 0.15 * scale)) continue
    const slab = slabOf(thing.id)
    const name = thing.kind[0].toUpperCase() + thing.kind.slice(1)
    const text = odd && thing.missingIn.length ? `${name}, only in ${thing.part.name}` : name
    const others = solids.filter((s) => s !== slab)
    const reachOut = Math.max(slab.width, slab.height) / 2 + 14
    const spots: Point[] = [
      [slab.x, slab.y],
      [slab.x, slab.y + reachOut],
      [slab.x, slab.y - reachOut],
      [slab.x + reachOut + textWidth(text, 16) / 2, slab.y],
      [slab.x - reachOut - textWidth(text, 16) / 2, slab.y],
    ]
    settle(
      spots.flatMap((spot, n) => {
        const mark = write(text, spot, 16, { color: odd ? differ : ink.quiet, halo: n ? ink.paper : undefined })
        const label = textSlab(mark, 1)
        const whole = slabCorners(label).every((corner) => within(slab, corner))
        return n || whole ? [{ marks: [mark], slabs: [label] }] : []
      }),
      [...others, ...wallSlabs, ...paths],
    )
  }
  marks.push(write(captionIn(caption, x + wide > page.width - page.left ? page.width - x - page.left : wide - 24), [x + page.left / 2, y + 16], 19, { anchor: 'start', bold: true, color: ink.quiet }))
  return marks
}

function within({ x, y, width, height, angle }: Slab, [px, py]: Point) {
  const turn = (angle * Math.PI) / 180
  const [dx, dy] = [px - x, py - y]
  const [c, s] = [Math.cos(turn), Math.sin(turn)]
  return Math.abs(dx * c + dy * s) < width / 2 && Math.abs(dy * c - dx * s) < height / 2
}

function clippedInside(text: string, size: number, width: number) {
  if (textWidth(text, size, true) <= width) return text
  const end = text.slice(-6)
  return `${clipped(text.slice(0, -6), size, width - textWidth(end, size, true))}${end}`
}

function clipped(text: string, size: number, width: number) {
  if (textWidth(text, size, true) <= width) return text
  let short = text
  while (short && textWidth(`${short}...`, size, true) > width) short = short.slice(0, -1)
  return `${short.trimEnd()}...`
}

function outward(walls: HomeWall[], wall: HomeWall, n: 0 | 1) {
  const end = onWall(wall, n ? wall.high.at : wall.low.at)
  const sign = n ? 1 : -1
  return walls.some((other) => {
    if (other === wall) return false
    const near = [other.low, other.high].some((e) => {
      const p = onWall(other, e.at)
      return Math.hypot(p[0] - end[0], p[1] - end[1]) < 0.06
    })
    return near && (other.normal[0] * wall.along[0] + other.normal[1] * wall.along[1]) * sign < -0.3
  })
}

export function drawHome(home: Home, title: string, route: { group: number; storey: Storey; found: HomeRoute } | null) {
  const views = betterViews(home)
  const small = 18
  const notes = [
    ...views.map((v) => ({ number: v.number, text: `${v.why} ${v.film}`, color: ink.text })),
    ...home.groups
      .flatMap((g) => g.storeys.flatMap((s) => s.disagreements))
      .slice(0, 3)
      .map((d) => ({ number: 0, text: d.message, color: differ })),
  ].map((note) => ({ ...note, lines: wrapped(note.text, small, page.width - 2 * page.left - 40) }))
  const rows = notes.reduce((sum, note) => sum + note.lines.length, 0)
  const footer = page.key + (rows ? rows * page.line + notes.length * 5 + 44 : 10)
  const { panels, scale, height } = arrange(home, footer)
  const marks: Mark[] = []
  const cameras: HomePicture[] = []
  for (const panel of panels) {
    const { storey, group, box, x, y } = panel
    const tidy = (v: number) => Number(v.toFixed(3)) + 0
    const heights = storey.levels.map((l) => l.y)
    const low = tidy(Math.min(0, ...heights) - 0.1)
    const camera: PlanCamera = {
      kind: 'plan',
      width: page.width,
      height,
      origin: [
        tidy(box.x0 - (x + page.around) / scale),
        tidy(box.z0 - (y + page.caption + page.around) / scale),
      ],
      pixelsPerMetre: scale,
      low,
      high: tidy(Math.max(low + 3, ...storey.things.map((t) => t.top))),
    }
    const index = home.groups[group].storeys.indexOf(storey)
    const nearby = views.filter((v) => v.group === group && v.storey === index)
    cameras.push({ group: group + 1, storey: index + 1, camera })
    marks.push(...drawStorey(panel, camera, route?.storey === storey ? route.found : null, nearby))
  }
  const count = panels.reduce((sum, { storey }) => sum + storey.parts.length, 0)
  const apart = home.groups.length - 1
  const summary = [
    `${count} recording${count === 1 ? '' : 's'}`,
    ...(apart ? [`${apart} group${apart === 1 ? '' : 's'} kept apart, because Kumo cannot tell where ${apart === 1 ? 'it goes' : 'they go'}`] : []),
    ...(panels.some(({ storey }) => storey.walls.some((w) => openEnd(w))) ? ['arrows mark where a wall may go on'] : []),
  ].join('  ·  ')
  marks.push(
    { kind: 'text', at: [page.left, 40], text: clipped(title, 30, 760), size: 30, bold: true, color: ink.text },
    { kind: 'text', at: [page.left, 76], text: summary, size: 18, color: ink.quiet },
  )
  let y = height - footer + 18
  if (notes.length) {
    if (views.length) marks.push({ kind: 'text', at: [page.left, y], text: 'Where a better view is needed', size: 20, bold: true, color: ink.text })
    y += 30
  }
  for (const { number, lines, color } of notes) {
    const dot: Point = [page.left + 12, y]
    if (number)
      marks.push(
        { kind: 'dot', at: dot, radius: 11, fill: ink.text },
        { kind: 'text', at: dot, text: String(number), size: 15, bold: true, color: ink.paper, anchor: 'middle' },
      )
    else marks.push({ kind: 'line', points: [[page.left + 2, y], [page.left + 22, y]], stroke: differ, width: 4 })
    for (const text of lines) {
      marks.push({ kind: 'text', at: [page.left + 36, y], text, size: small, color })
      y += page.line
    }
    y += 5
  }
  const differs = home.groups.some((g) => g.storeys.some((s) => s.disagreements.length))
  const unknown = !!route?.found.unknown.length
  marks.push(...scaleMarks(48, scale), ...keyRow(height - 34, { route: !!route, differs, unknown }))
  const drawing: Drawing = { width: page.width, height, background: ink.paper, marks }
  return { drawing, cameras }
}

const openEnd = ({ low, high }: HomeWall) => [low, high].some((e) => e.is === 'open' || e.is === 'crossing')
