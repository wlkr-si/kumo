import { type PlanCamera, project } from './camera.ts'
import type { XYZ } from './capture.ts'
import { type Drawing, lineSlab, type Mark, type Point, type Slab, slabCorners, slabsTouch, textSlab, textWidth } from './drawing.ts'
import { proposedInk } from './drawoverlay.ts'
import { hatch, ink } from './drawplan.ts'
import { type HomeWall, type Storey, wallPieces } from './home.ts'
import type { Cable, CoverageMap, Networks } from './network.ts'
import { cellState, centreOf, type Flat, type Grid, outlines, planCell } from './plan.ts'

const page = { width: 1200, side: 40, gap: 40, top: 150, line: 24, text: 18, mostScale: 150, tall: 640, wall: 6 }
export const coverageBands = [
  { from: -40, fill: '#1757ac', label: '-40 or better' },
  { from: -50, fill: '#338ced', label: '-50 to -40' },
  { from: -60, fill: '#84b9f3', label: '-60 to -50' },
  { from: -70, fill: '#b9d8fa', label: '-70 to -60' },
  { from: -Infinity, fill: '#e3f0fe', label: 'below -70' },
]
const bandOf = (dbm: number) => coverageBands.findIndex((b) => dbm >= b.from)
type Text = Extract<Mark, { kind: 'text' }>

function wrapped(text: string, size: number, width: number, bold = false) {
  const lines = ['']
  for (const word of text.split(' ')) {
    const longer = `${lines.at(-1)} ${word}`.trim()
    if (textWidth(longer, size, bold) > width && lines.at(-1)) lines.push(word)
    else lines[lines.length - 1] = longer
  }
  return lines
}

function clipped(text: string, size: number, width: number) {
  let short = text
  while (short && textWidth(short, size, true) > width) short = short.slice(0, -1)
  return short === text ? text : `${short.trimEnd()}...`
}

const write = (text: string, at: Point, size: number, more: Partial<Text> = {}): Text => ({ kind: 'text', at, text, size, color: ink.text, ...more })
const box = (x: number, y: number, w: number, h: number): Point[] => [[x, y - h / 2], [x + w, y - h / 2], [x + w, y + h / 2], [x, y + h / 2]]
const diamond = ([x, y]: Point, r: number): Point[] => [[x, y - r], [x + r, y], [x, y + r], [x - r, y]]

function boundsOf({ grid, walls }: Storey) {
  const [xs, zs]: number[][] = [[], []]
  for (const { along, normal, offset, low, high } of walls)
    for (const end of [low.at, high.at]) {
      xs.push(along[0] * end + normal[0] * offset)
      zs.push(along[1] * end + normal[1] * offset)
    }
  for (let k = 0; k < grid.state.length; k++)
    if ([cellState.floor, cellState.covered, cellState.unseen].includes(grid.state[k])) {
      const [x, z] = centreOf(grid, k)
      xs.push(x)
      zs.push(z)
    }
  const least = (list: number[]) => list.reduce((a, b) => Math.min(a, b), Infinity)
  const most = (list: number[]) => list.reduce((a, b) => Math.max(a, b), -Infinity)
  return { x0: least(xs), x1: most(xs), z0: least(zs), z1: most(zs) }
}

function bandGrid({ storey: { grid }, cells, step }: CoverageMap): Grid {
  const every = Math.round(step / planCell)
  const wide = Math.ceil(grid.columns / every)
  const own = new Map(
    cells.map(({ at, dbm }) => [Math.floor((at[1] - grid.z) / step) * wide + Math.floor((at[0] - grid.x) / step), bandOf(dbm) + 1]),
  )
  const state = new Uint8Array(grid.state.length)
  for (let k = 0; k < state.length; k++)
    if (grid.state[k] === cellState.floor)
      state[k] = own.get(Math.floor(Math.floor(k / grid.columns) / every) * wide + Math.floor((k % grid.columns) / every)) ?? 0
  return { ...grid, state }
}

function inner(grid: Grid, state: number) {
  const { columns, rows } = grid
  const deep = Uint16Array.from(grid.state, (s) => (s === state ? 999 : 0))
  const pass = (order: number[], steps: number[]) => {
    for (const k of order) if (deep[k]) deep[k] = Math.min(deep[k], ...steps.map((s) => (deep[k + s] ?? 0) + 1))
  }
  const all = Array.from({ length: columns * rows }, (_, k) => k)
  pass(all, [-1, -columns])
  pass(all.reverse(), [1, columns])
  return deep
}

function drawPanel(networks: Networks, map: CoverageMap, camera: PlanCamera, bounds: { left: number; right: number; top: number; bottom: number }): Mark[] {
  const { drawn } = networks
  const { storey } = map
  const { grid, walls, things, rooms } = storey
  const scale = camera.pixelsPerMetre
  const at = ([x, z]: Flat): Point => {
    const p = project(camera, [x, camera.low, z]) as { x: number; y: number }
    return [p.x, p.y]
  }
  const back = ({ normal }: HomeWall, [x, y]: Point, d: number): Point => [x - normal[0] * d, y - normal[1] * d]
  const marks: Mark[] = []
  const bandCells = bandGrid(map)
  for (const [n, { fill }] of coverageBands.entries()) {
    const rings = outlines(bandCells, n + 1).map((ring) => ring.map(at))
    if (rings.length) marks.push({ kind: 'area', id: `band-${n + 1}`, rings, fill })
  }
  marks.push(...hatch(grid, camera, 10))
  for (const thing of things)
    if (thing.standing)
      marks.push({
        kind: 'area',
        id: thing.id,
        rings: thing.outline ? thing.outline.map((ring) => ring.map(at)) : [thing.corners.map(at)],
        fill: ink.furniture,
        stroke: ink.edge,
        width: 1.2,
      })
  const solids: Slab[] = []
  for (const wall of walls)
    for (const { from, to, status } of wallPieces(wall)) {
      const [a, b] = [from, to].map((v) => at([wall.along[0] * v + wall.normal[0] * wall.offset, wall.along[1] * v + wall.normal[1] * wall.offset]))
      marks.push({
        kind: 'area',
        id: wall.id,
        rings: [[a, b, back(wall, b, page.wall), back(wall, a, page.wall)]],
        ...(status === 'observed' ? { fill: ink.wall } : { fill: ink.paper, stroke: ink.inferred, width: 2 }),
      })
      solids.push(lineSlab([a, b], 2 * page.wall))
    }

  const { routers, cables } = drawn.layouts[map.layout]
  const flatOf = (p: XYZ) => at([p[0], p[2]])
  for (const cable of cables) {
    if (!cable.line || cable.storey !== storey) continue
    marks.push({ kind: 'line', id: cable.id, points: cable.line.map(flatOf), stroke: proposedInk.base, width: 5, round: true, halo: proposedInk.halo })
  }
  for (const router of routers) {
    if (router.backhaul !== 'wireless' || router.place.storey !== storey || routers[0].place.storey !== storey) continue
    const [a, b] = [at(routers[0].place.at), at(router.place.at)]
    const long = Math.hypot(b[0] - a[0], b[1] - a[1])
    for (let d = 16; d < long - 12; d += 20) {
      const spot = (t: number): Point => [a[0] + ((b[0] - a[0]) * t) / long, a[1] + ((b[1] - a[1]) * t) / long]
      marks.push({ kind: 'line', id: 'wireless-link', points: [spot(d), spot(Math.min(long - 8, d + 9))], stroke: proposedInk.base, width: 5, round: true, halo: proposedInk.halo })
    }
  }
  const taken: Slab[] = []
  const runs = cables.flatMap((c) => (c.line && c.storey === storey ? c.line.slice(1).map((p, n) => lineSlab([flatOf((c.line as XYZ[])[n]), flatOf(p)], 14)) : []))
  const free = (slabs: Slab[], avoid: Slab[]) =>
    slabs.every(
      (slab) =>
        slabCorners(slab).every(([x, y]) => x > bounds.left && x < bounds.right && y > bounds.top && y < bounds.bottom) &&
        !taken.some((other) => slabsTouch(slab, other)) &&
        !avoid.some((other) => slabsTouch(slab, other)),
    )
  const settle = (options: Text[][], avoid: Slab[] = []) => {
    const clearOf = (clear: Slab[]) => options.find((texts) => free(texts.map((t) => textSlab(t, 2)), clear))
    const found = clearOf([...avoid, ...runs]) ?? clearOf(avoid)
    if (!found) return false
    taken.push(...found.map((t) => textSlab(t, 2)))
    marks.push(...found)
    return true
  }
  const around = ([x, y]: Point, text: string, size: number, reach: number, more: Partial<Text> = {}) =>
    ([[reach, 0, 'start'], [-reach, 0, 'end'], [0, reach + 8, 'middle'], [0, -reach - 8, 'middle'], [reach, reach, 'start'], [-reach, -reach, 'end']] as const).map(
      ([dx, dy, anchor]) => [write(text, [x + dx, y + dy], size, { anchor, bold: true, halo: ink.paper, ...more })],
    )
  const wanted: (() => void)[] = []
  const symbols: Mark[] = []
  if (drawn.entry?.storey === storey) {
    const spot = at(drawn.entry.at)
    symbols.push({ kind: 'area', id: 'entry', rings: [box(spot[0] - 9, spot[1], 18, 18)], fill: ink.text, stroke: ink.paper, width: 3 })
    taken.push({ x: spot[0], y: spot[1], width: 24, height: 24, angle: 0 })
    wanted.push(() => settle(around(spot, 'Internet in', 16, 18), solids))
  }
  for (const [n, { place }] of routers.entries()) {
    if (place.storey !== storey) continue
    const spot = at(place.at)
    symbols.push(
      { kind: 'dot', id: `router-${n + 1}`, at: spot, radius: 13, fill: proposedInk.base, halo: proposedInk.halo },
      write(String(n + 1), spot, 17, { bold: true, color: proposedInk.halo, anchor: 'middle' }),
    )
    taken.push({ x: spot[0], y: spot[1], width: 32, height: 32, angle: 0 })
  }
  for (const reading of drawn.readings) {
    if (reading.at.storey !== storey) continue
    const spot = at(reading.at.at)
    symbols.push({ kind: 'area', id: 'reading', rings: [diamond(spot, 10)], ...(reading.synthetic ? madeUp : measured) })
    taken.push({ x: spot[0], y: spot[1], width: 22, height: 22, angle: 0 })
    const text = drawn.readings.length > 12 ? String(reading.dbm) : `${reading.dbm} (est. ${reading.estimated})`
    wanted.push(() => settle(around(spot, text, 15, 15), solids))
  }
  const { ranking } = networks.result
  const spots = 'settle' in ranking ? ranking.settle?.measureAt : null
  if (spots && storey === drawn.deciding)
    for (const [n, name] of ['A', 'B'].entries()) {
      const spot = at(spots[n])
      symbols.push(
        { kind: 'dot', id: `measure-${name}`, at: spot, radius: 12, fill: ink.text, halo: ink.paper },
        write(name, spot, 15, { bold: true, color: ink.paper, anchor: 'middle' }),
      )
      taken.push({ x: spot[0], y: spot[1], width: 28, height: 28, angle: 0 })
    }
  for (const target of drawn.targets) {
    if (target.storey !== storey || !target.reach) continue
    const spot = at(target.spot.at)
    const r = target.reach * scale
    const ring = Array.from({ length: 48 }, (_, n): Point => [spot[0] + r * Math.cos((n * Math.PI) / 24), spot[1] + r * Math.sin((n * Math.PI) / 24)])
    runs.push({ x: spot[0], y: spot[1], width: 2 * r, height: 2 * r, angle: 0 })
    marks.push({ kind: 'line', id: 'target', points: [...ring, ring[0]], stroke: ink.text, width: 2.5, halo: ink.paper })
    wanted.push(() => settle(around(spot, `${target.name} (target)`, 16, r + 6), solids))
  }
  for (const { path, layout, crossing } of networks.result.placementChecks ?? []) {
    if (
      layout !== drawn.layouts[map.layout].name ||
      !storey.parts.some((p) => p.recordingId === crossing.recordingId)
    )
      continue
    const spot = at(crossing.at)
    const places = [
      spot,
      ...Array.from(
        { length: 8 },
        (_, n): Point => [
          spot[0] + 32 * Math.cos((n * Math.PI) / 4),
          spot[1] + 32 * Math.sin((n * Math.PI) / 4),
        ],
      ),
    ]
    const boxAt = ([x, y]: Point) => ({ x, y, width: 24, height: 24, angle: 0 })
    const label = places.find((p) => free([boxAt(p)], []))
    if (!label) continue
    if (label !== spot)
      marks.push({ kind: 'line', points: [spot, label], stroke: ink.text, width: 2, halo: ink.paper })
    marks.push(...wallQuestion(label, `check-${path}`))
    taken.push(boxAt(label))
  }
  marks.push(...symbols)
  for (const want of wanted) want()
  const targetRooms = new Set(drawn.targets.filter((t) => t.storey === storey && !t.reach).map((t) => t.spot.room))
  for (const [n, room] of rooms.entries()) {
    const spots: Flat[] = []
    for (let k = 0; k < storey.room.length; k += 7) if (storey.room[k] === n) spots.push(centreOf(grid, k))
    const away = ([x, z]: Flat) => Math.hypot(x - room.middle[0], z - room.middle[1])
    spots.sort((a, b) => away(a) - away(b))
    const text = `Room ${room.number}${targetRooms.has(n) ? " (target)" : ""}`
    settle(
      [19, 16].flatMap((size) => [room.middle, ...spots].map((spot) => [write(text, at(spot), size, { bold: true, anchor: 'middle', halo: ink.paper })])),
      solids,
    )
  }
  for (const [n, { label }] of coverageBands.entries()) {
    const deep = inner(bandCells, n + 1)
    const best = [...deep.keys()].filter((k) => deep[k] * planCell * scale > 12).sort((a, b) => deep[b] - deep[a])
    settle(
      best.filter((_, i) => i % 5 === 0).slice(0, 300).map((k) => [write(label, at(centreOf(grid, k)), 15, { anchor: 'middle', color: n ? ink.text : ink.paper, halo: n ? undefined : coverageBands[0].fill })]),
      solids,
    )
  }
  return marks
}

const measured = { fill: ink.paper, stroke: ink.text, width: 3 }
const madeUp = { fill: ink.unseen, stroke: ink.text, width: 1.5 }

function wallQuestion(spot: Point, id?: string): Mark[] {
  return [
    { kind: 'dot', id, at: spot, radius: 10, fill: ink.text, halo: ink.paper },
    write('?', spot, 16, { bold: true, color: ink.paper, anchor: 'middle' }),
  ]
}

function key(y: number, networks: Networks): Mark[] {
  const marks: Mark[] = []
  let x = page.side
  const word = (text: string, gap = 18) => {
    marks.push(write(text, [x, y], 16))
    x += textWidth(text, 16) + gap
  }
  marks.push(write('Estimated signal, dBm', [x, y], 16, { bold: true }))
  x += textWidth('Estimated signal, dBm', 16, true) + 14
  for (const { fill, label } of coverageBands) {
    marks.push({ kind: 'area', rings: [box(x, y, 26, 18)], fill, stroke: ink.edge, width: 1 })
    x += 33
    word(label, 16)
  }
  marks.push({ kind: 'area', rings: [box(x, y, 26, 18)], fill: ink.paper, stroke: ink.unseen, width: 1.5 })
  for (const d of [3, 11, 19]) marks.push({ kind: 'line', points: [[x + d - 2, y + 8], [x + d + 9, y - 8]], stroke: ink.unseen, width: 1.5 })
  x += 33
  word('Not seen, no estimate')
  x = page.side
  y += 28
  marks.push({ kind: 'dot', at: [x + 10, y], radius: 10, fill: proposedInk.base })
  x += 28
  word('Proposed router')
  const { layouts, entry, readings } = networks.drawn
  const line = (points: Point[]) => marks.push({ kind: 'line', points, stroke: proposedInk.base, width: 5, round: true })
  if (layouts.some((l) => l.cables.some((c) => c.line))) {
    line([[x, y], [x + 28, y]])
    x += 38
    word('Proposed cable')
  }
  if (layouts.some((l) => l.routers.some((r) => r.backhaul === 'wireless'))) {
    line([[x, y], [x + 8, y]])
    line([[x + 20, y], [x + 28, y]])
    x += 38
    word('Wireless link')
  }
  if (entry) {
    marks.push({ kind: 'area', rings: [box(x, y, 16, 16)], fill: ink.text })
    x += 24
    word('Internet in')
  }
  const { ranking } = networks.result
  if ('settle' in ranking && ranking.settle?.measureAt) {
    marks.push({ kind: 'dot', at: [x + 10, y], radius: 10, fill: ink.text }, write('A', [x + 10, y], 13, { bold: true, color: ink.paper, anchor: 'middle' }))
    x += 28
    word('Measure here to learn what the wall is')
  }
  if (networks.result.placementChecks?.length) {
    marks.push(...wallQuestion([x + 10, y]))
    x += 28
    word('Check wall crossing')
  }
  if (readings.length) {
    const kinds = [
      ...(readings.some((r) => !r.synthetic) ? [{ look: measured, text: 'Measured reading' }] : []),
      ...(readings.some((r) => r.synthetic) ? [{ look: madeUp, text: 'Made-up reading' }] : []),
    ]
    for (const [n, { look, text }] of kinds.entries()) {
      if (x + 28 + textWidth(`${text}, not part of the estimate`, 16) > page.width - page.side) {
        x = page.side
        y += 28
      }
      marks.push({ kind: 'area', rings: [diamond([x + 10, y], 9)], ...look })
      x += 28
      word(n === kinds.length - 1 ? `${text}, not part of the estimate` : text)
    }
  }
  return marks
}

export function drawNetworks(networks: Networks, title: string, noteOn: (cable: Cable) => string = () => ''): Drawing {
  const { result, maps, drawn } = networks
  const storeys = drawn.storeys.filter((s) => maps.some((m) => m.storey === s && m.cells.length))
  const across = Math.min(2, drawn.layouts.length)
  const wide = (page.width - 2 * page.side - (across - 1) * page.gap) / across
  const boxes = storeys.map(boundsOf)
  const scale = Math.min(
    page.mostScale,
    ...boxes.flatMap((b) => [(wide - 24) / (b.x1 - b.x0), (page.tall - 24) / (b.z1 - b.z0)]),
  )
  const marks: Mark[] = []
  marks.push(
    write(clipped(title, 30, page.width - 2 * page.side), [page.side, 38], 30, { bold: true }),
    write(
      `Estimated from distance and walls, not measured. ${result.assumptions.equipment.band} GHz, ${result.assumptions.equipment.powerDbm + result.assumptions.equipment.antennaDbi} dBm, phone ${result.assumptions.phone.match(/[\d.]+/)?.[0]} m above the floor.`,
      [page.side, 72],
      page.text,
      { color: ink.quiet },
    ),
    ...key(104, networks),
  )
  let y = page.top + 20
  const height = 100000
  for (let row = 0; row < drawn.layouts.length; row += across) {
    const shown = drawn.layouts.slice(row, row + across)
    for (const [i, { name }] of shown.entries())
      marks.push(write(clipped(name, 22, wide), [page.side + i * (wide + page.gap), y], 22, { bold: true }))
    y += 24
    for (const [s, storey] of storeys.entries()) {
      const b = boxes[s]
      const tall = (b.z1 - b.z0) * scale + 24
      if (storeys.length > 1) {
        marks.push(write(`Storey ${s + 1}`, [page.side, y + 6], 16, { color: ink.quiet }))
        y += 22
      }
      for (const i of shown.keys()) {
        const left = page.side + i * (wide + page.gap)
        const map = maps.find((m) => m.storey === storey && m.layout === row + i)
        if (!map) continue
        const inset = (wide - (b.x1 - b.x0) * scale) / 2
        const camera: PlanCamera = {
          kind: 'plan',
          width: page.width,
          height,
          origin: [b.x0 - (left + inset) / scale, b.z0 - (y + 12) / scale],
          pixelsPerMetre: scale,
          low: -100,
          high: 100,
        }
        marks.push(...drawPanel(networks, map, camera, { left: left - 6, right: left + wide + 6, top: y - 4, bottom: y + tall + 4 }))
      }
      y += tall + 14
    }
    const texts = shown.map((_, i) => {
      const own = result.layouts[row + i]
      const parts = [
        ...own.targets.map((t) => `${t.target}: estimated ${t.estimatedDbm} dBm, likely ${t.low} to ${t.high}`),
        ...own.cables.map((c, n) => {
          if (c.metres === null) return `${c.from} to ${c.to}: no route seen${c.drilled ? `, ${c.drilled.metres.toFixed(1)} m straight through` : ''}`
          const note = noteOn(drawn.layouts[row + i].cables[n])
          return `Cable ${c.from} to ${c.to}: ${c.metres.toFixed(1)} m${c.buyMetres ? `, buy ${c.buyMetres} m` : ''}${note ? `, ${note}` : ''}`
        }),
        ...(own.atEntry?.includes('short lead') ? [`Internet entry to ${own.routers[0].name}: a short lead`] : []),
        ...own.routers.flatMap((r) => ('link' in r && r.link ? [`Wireless link to ${r.name}: estimated ${r.link.dbm} dBm`] : [])),
      ]
      return parts.flatMap((p) => wrapped(p, page.text, wide))
    })
    for (const [i, lines] of texts.entries())
      for (const [n, text] of lines.entries()) marks.push(write(text, [page.side + i * (wide + page.gap), y + 10 + n * page.line], page.text))
    y += Math.max(...texts.map((t) => t.length)) * page.line + 34
  }
  const notes = [
    ...result.say.filter((s) => !s.startsWith('All coverage')).map((text, n) => ({ text, bold: n === 0, color: ink.text })),
    { text: `Not known: ${notKnown(result.missing)}.`, bold: false, color: ink.quiet },
    { text: 'Method: ITU-R P.1238-13 for distance and P.2040-4 for walls. Reflections, metal and furniture are left out.', bold: false, color: ink.quiet },
  ]
  for (const { text, bold, color } of notes) {
    for (const line of wrapped(text, page.text, page.width - 2 * page.side, bold)) {
      marks.push(write(line, [page.side, y], page.text, { bold, color }))
      y += page.line
    }
    y += 6
  }
  return { width: page.width, height: Math.ceil(y + 10), background: ink.paper, marks }
}

const unknowns: Record<string, string> = {
  no_entry: 'where the internet comes in',
  entry_assumed: 'where the internet comes in, which is assumed',
  power: 'power sockets',
  wall_materials: 'what the walls are made of',
  maybe_door: 'whether something is a door',
  maybe_glass: 'whether a wall is glass',
  recording_apart: 'where a recording that was left out belongs',
  inside_walls: 'what is inside the walls',
  permission: 'whether you may drill',
  floor_not_seen: 'the floor nobody saw',
  path_not_seen: 'space nobody recorded',
  floor_between: 'what the floor between storeys is made of',
}
const notKnown = (missing: { code: string }[]) => [...new Set(missing.map((m) => unknowns[m.code]))].join(', ').replace(/, ([^,]*)$/, ' and $1')
