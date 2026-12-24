import type { AnyCamera, Item, State, Trace } from './overlay.ts'
import { type Mark, type Point, type Slab, slabCorners, slabsTouch, textWidth } from './drawing.ts'
import { ink } from './drawplan.ts'

export type Drawn = { item: Item; trace: Trace; number: number }
export type Taken = { words: Slab[]; sizes: Slab[]; walls: Slab[] }
export type Named = { number: number; name: string; detail: string }
type Spot = { cost: number; card: Slab; leader: Slab; from: Point; to: Point }
type Text = Extract<Mark, { kind: 'text' }>

export const lettering = { text: 23, small: 20, number: 18 }
export const labelLimits = { cards: 12, listed: 90, large: 0.12, cell: 6 }
const white = '#ffffff'

export function shorten(text: string, most: number, size: number, bold = false) {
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

function metres(v: number) {
  const text = v < 0.095 ? String(Number(v.toFixed(3))) : v.toFixed(2)
  return text === '0' ? '0.001' : text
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

export const isLarge = (camera: AnyCamera, { faces }: Trace) =>
  faces.reduce((n, face) => n + face.pixels, 0) > labelLimits.large * camera.width * camera.height

function footprint(camera: AnyCamera, drawn: Drawn[], s: number) {
  const cell = labelLimits.cell
  const wide = Math.ceil(camera.width / cell) + 1,
    tall = Math.ceil(camera.height / cell) + 1
  const owner = new Uint16Array(wide * tall)
  const put = (x: number, y: number, reach: number, id: number) => {
    const [i0, i1, j0, j1] = [x - reach, x + reach, y - reach, y + reach].map((v) => Math.round(v / cell))
    for (let j = Math.max(0, j0); j <= Math.min(tall - 1, j1); j++)
      for (let i = Math.max(0, i0); i <= Math.min(wide - 1, i1); i++) owner[j * wide + i] = id
  }
  for (const [n, { item, trace }] of drawn.entries()) {
    const id = n + 1
    if (!isLarge(camera, trace))
      for (const { ring } of trace.faces) {
        const ys = ring.map((p) => p[1])
        for (
          let j = Math.max(0, Math.ceil(Math.min(...ys) / cell));
          j <= Math.min(tall - 1, Math.max(...ys) / cell);
          j++
        ) {
          const y = j * cell
          const xs = ring.flatMap(([ax, ay], i) => {
            const [bx, by] = ring[(i + 1) % ring.length]
            return ay > y === by > y ? [] : [ax + ((bx - ax) * (y - ay)) / (by - ay)]
          })
          if (xs.length < 2) continue
          const [from, to] = [Math.min(...xs), Math.max(...xs)].map((x) => Math.round(x / cell))
          for (let i = Math.max(0, from); i <= Math.min(wide - 1, to); i++) owner[j * wide + i] = id
        }
      }
    for (const { points } of trace.runs)
      for (const [i, [bx, by]] of points.slice(1).entries()) {
        const [ax, ay] = points[i]
        const count = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / cell))
        for (let k = 0; k <= count; k++)
          put(
            ax + ((bx - ax) * k) / count,
            ay + ((by - ay) * k) / count,
            (item.type === 'path' ? 6 : 2) * s,
            id,
          )
      }
    for (const { at } of trace.dots) put(at[0], at[1], 9 * s, id)
  }
  const sums = new Uint32Array((wide + 1) * (tall + 1))
  for (let j = 0; j < tall; j++)
    for (let i = 0; i < wide; i++)
      sums[(j + 1) * (wide + 1) + i + 1] =
        (owner[j * wide + i] ? 1 : 0) +
        sums[j * (wide + 1) + i + 1] +
        sums[(j + 1) * (wide + 1) + i] -
        sums[j * (wide + 1) + i]
  const clamp = (v: number, most: number) => Math.min(most, Math.max(0, v))
  return {
    under({ x, y, width, height }: Slab) {
      const [i0, i1] = [Math.floor((x - width / 2) / cell), Math.ceil((x + width / 2) / cell) + 1].map((v) =>
        clamp(v, wide),
      )
      const [j0, j1] = [Math.floor((y - height / 2) / cell), Math.ceil((y + height / 2) / cell) + 1].map(
        (v) => clamp(v, tall),
      )
      const at = (i: number, j: number) => sums[j * (wide + 1) + i]
      return at(i1, j1) - at(i0, j1) - at(i1, j0) + at(i0, j0)
    },
    crossed([ax, ay]: Point, [bx, by]: Point, own: number) {
      const met = new Set<number>()
      const count = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / cell))
      for (let k = 0; k <= count; k++) {
        const i = clamp(Math.round((ax + ((bx - ax) * k) / count) / cell), wide - 1),
          j = clamp(Math.round((ay + ((by - ay) * k) / count) / cell), tall - 1)
        const id = owner[j * wide + i]
        if (id && id !== own) met.add(id)
      }
      const lines = [...met].filter((id) => drawn[id - 1].item.type === 'path').length
      return { lines, solids: met.size - lines }
    },
  }
}

const touches = (a: Slab, b: Slab) =>
  Math.hypot(a.x - b.x, a.y - b.y) <= (Math.hypot(a.width, a.height) + Math.hypot(b.width, b.height)) / 2 &&
  slabsTouch(a, b)
const met = (all: Slab[], one: Slab) => all.reduce((n, slab) => n + (touches(slab, one) ? 1 : 0), 0)
const grown = (slab: Slab, by: number): Slab => ({
  ...slab,
  width: slab.width + by,
  height: slab.height + by,
})
const lineBetween = ([ax, ay]: Point, [bx, by]: Point, height: number): Slab => ({
  x: (ax + bx) / 2,
  y: (ay + by) / 2,
  width: Math.hypot(bx - ax, by - ay),
  height,
  angle: (Math.atan2(by - ay, bx - ax) * 180) / Math.PI,
})

function anchorsOf(camera: AnyCamera, { item, trace }: Drawn): Point[] {
  const within = ([x, y]: Point) => x > 0 && y > 0 && x < camera.width && y < camera.height
  if (item.type === 'point') return trace.dots.map((dot) => dot.at).filter(within)
  const order: State[] = ['visible', 'unknown', 'hidden']
  const along = () => {
    for (const state of order) {
      const places = trace.runs
        .filter((run) => run.state === state)
        .flatMap(({ points }) =>
          points.slice(1).flatMap(([bx, by], i) => {
            const [ax, ay] = points[i]
            const count = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 12))
            return Array.from(
              { length: count + 1 },
              (_, k): Point => [ax + ((bx - ax) * k) / count, ay + ((by - ay) * k) / count],
            )
          }),
        )
        .filter(within)
      if (places.length)
        return [0.5, 0.35, 0.65, 0.2, 0.8].map((t) => places[Math.round(t * (places.length - 1))])
    }
    return trace.dots.map((dot) => dot.at).filter(within)
  }
  if (item.type === 'path') return along()
  const rings = trace.faces.flatMap((face) => face.clear)
  const middles = (rings.length ? rings : trace.faces.map((face) => face.ring)).map(
    (ring): [Point, number] => {
      const xs = ring.map((p) => p[0]),
        ys = ring.map((p) => p[1])
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
      let best: [Point, number] = [[(x0 + x1) / 2, (y0 + y1) / 2], 0]
      for (const t of [0.5, 0.3, 0.7, 0.15, 0.85]) {
        const y = y0 + (y1 - y0) * t
        const cuts = ring
          .flatMap(([ax, ay], i) => {
            const [bx, by] = ring[(i + 1) % ring.length]
            return ay > y === by > y ? [] : [ax + ((bx - ax) * (y - ay)) / (by - ay)]
          })
          .sort((a, b) => a - b)
        for (let i = 1; i < cuts.length; i += 2)
          if (cuts[i] - cuts[i - 1] > best[1] * 1.3)
            best = [[(cuts[i] + cuts[i - 1]) / 2, y], cuts[i] - cuts[i - 1]]
      }
      return best
    },
  )
  const [first] = middles.filter(([middle]) => within(middle)).sort((a, b) => b[1] - a[1])
  return first ? [first[0]] : along()
}

type Labels = ReturnType<typeof place>

export function label(
  camera: AnyCamera,
  drawn: Drawn[],
  taken: Taken,
  area: [number, number],
  s: number,
): Labels {
  const first = place(camera, drawn, taken, area, s, labelLimits.cards)
  if (!first.unnamed || !first.carded.size) return first
  const numbers = place(camera, drawn, taken, area, s, 0)
  return numbers.unnamed < first.unnamed ? numbers : first
}

function place(
  camera: AnyCamera,
  drawn: Drawn[],
  { words: written, sizes, walls }: Taken,
  [top, bottom]: [number, number],
  s: number,
  most: number,
) {
  const [size, small] = [lettering.text * s, lettering.small * s]
  const pad: Point = [11 * s, 8 * s]
  const ground = footprint(camera, drawn, s)
  const words = written.filter((slab) => !ground.under({ ...slab, ...upright(slab) }))
  const shown = drawn.flatMap((one, n) => {
    const anchors = anchorsOf(camera, one)
    return anchors.length ? [{ one, own: n + 1, anchors }] : []
  })
  const inside = ({ x, y, width, height }: Slab) =>
    x - width / 2 >= 12 * s &&
    x + width / 2 <= camera.width - 12 * s &&
    y - height / 2 >= top &&
    y + height / 2 <= bottom
  const wanted = (shown.length > most ? [] : shown).map(({ one, own, anchors }) => {
    const { name, detail: more } = labelOf(one.item)
    const most = Math.min(330 * s, camera.width * 0.42)
    const names = wrapped(name, most, size),
      detail = shorten(more, most, small)
    const width =
      Math.max(...names.map((text) => textWidth(text, size, true)), textWidth(detail, small)) + 2 * pad[0]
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
          if (!inside(card)) continue
          const covered = ground.under(grown(card, 12 * s))
          if (covered > 40) continue
          const to: Point = [from[0] + u[0] * gap * s, from[1] + u[1] * gap * s]
          const leader = lineBetween(from, to, 6 * s)
          const over = ground.crossed(from, to, own)
          if (over.solids || met(words, leader)) continue
          const cost =
            gap / 40 +
            order * 0.4 +
            (covered ? 25 + covered : 0) +
            over.lines * 6 +
            met(words, card) * 14 +
            met(sizes, card) * 8 +
            (met(walls, card) ? 5 : 0) +
            met(sizes, leader) * 2
          if (cost < 60) spots.push({ cost, card, leader, from, to })
        }
      }
    spots.sort((a, b) => a.cost - b.cost)
    return { number: one.number, id: one.item.id, names, detail, spots: spots.slice(0, 240) }
  })
  let best: { cost: number; placed: Map<number, Spot> } = { cost: Infinity, placed: new Map() }
  const attempt = (order: typeof wanted) => {
    const placed = new Map<number, Spot>()
    let cost = 0
    for (const one of order) {
      const others = [...placed.values()]
      const spot = one.spots.find(({ card, leader }) =>
        others.every(
          (other) =>
            !touches(grown(card, 10 * s), other.card) &&
            !touches(card, other.leader) &&
            !touches(leader, other.card) &&
            !touches(leader, other.leader),
        ),
      )
      if (spot) placed.set(one.number, spot)
      cost += spot?.cost ?? 40
    }
    if (cost < best.cost) best = { cost, placed }
    return placed
  }
  if (wanted.length > 5) {
    let order = wanted
    for (let round = 0; round < 60; round++) {
      const placed = attempt(order)
      const left = order.filter((one) => !placed.has(one.number))
      const rest = order.filter((one) => placed.has(one.number))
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
    walk(wanted, [])
  }
  const { placed } = best
  const leaders: Mark[] = [],
    cards: Mark[] = []
  const lead = (id: string, from: Point, to: Point) =>
    leaders.push(
      { kind: 'line', id, points: [from, to], stroke: ink.text, width: 2 * s, halo: white },
      { kind: 'dot', id, at: from, radius: 4 * s, fill: ink.text, halo: white },
    )
  const card = (id: string, slab: Slab, stroke = ink.text) =>
    cards.push({
      kind: 'area',
      id,
      rings: [slabCorners(slab)],
      fill: white,
      stroke,
      width: 1.5 * s,
    })
  for (const { number, id, names, detail } of wanted) {
    const spot = placed.get(number)
    if (!spot) continue
    lead(id, spot.from, spot.to)
    card(id, spot.card)
    const [x, y] = [spot.card.x - spot.card.width / 2, spot.card.y - spot.card.height / 2]
    cards.push(
      ...names.map(
        (text, n): Text => ({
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
  const taken: Slab[] = [...placed.values()].flatMap((spot) => [grown(spot.card, 6 * s), spot.leader])
  const cover = [...placed.values()].map((spot) => spot.card)
  const named: Named[] = []
  const small2 = lettering.number * s
  const seen = ({ trace }: Drawn) => trace.shares.visible > 0
  const waiting = shown.filter(({ one }) => !placed.has(one.number))
  const inTurn = [...waiting.filter(({ one }) => seen(one)), ...waiting.filter(({ one }) => !seen(one))]
  for (const { one, own, anchors } of inTurn.slice(0, labelLimits.listed)) {
    const text = String(one.number)
    const [width, height] = [textWidth(text, small2, true) + 12 * s, small2 + 9 * s]
    const [from] = anchors
    let chosen: { cost: number; slab: Slab; to: Point | null } | null = null
    const consider = (slab: Slab, to: Point | null, gap: number) => {
      if (!inside(slab) || taken.some((other) => touches(slab, other))) return
      const leader = to && lineBetween(from, to, 3 * s)
      if (leader && taken.some((other) => touches(leader, other))) return
      const over = to ? ground.crossed(from, to, own) : { lines: 0, solids: 0 }
      const cost =
        gap / 20 +
        Math.min(12, ground.under(slab)) * (to ? 0.35 : 0.1) +
        (to ? 1 + over.lines * 0.8 + over.solids * 3 : 0) +
        met(words, slab) * 4 +
        (leader ? met(words, leader) * 4 : 0)
      if (!chosen || cost < chosen.cost) chosen = { cost, slab, to }
    }
    consider({ x: from[0], y: from[1], width, height, angle: 0 }, null, 0)
    for (const gap of [14, 24, 38, 56, 80, 110, 150, 200])
      for (let k = 0; k < 16; k++) {
        const angle = (k * Math.PI) / 8
        const u: Point = [Math.cos(angle), Math.sin(angle)]
        const reach = Math.min(
          width / 2 / Math.max(1e-6, Math.abs(u[0])),
          height / 2 / Math.max(1e-6, Math.abs(u[1])),
        )
        const away = gap * s + reach
        consider(
          { x: from[0] + u[0] * away, y: from[1] + u[1] * away, width, height, angle: 0 },
          [from[0] + u[0] * gap * s, from[1] + u[1] * gap * s],
          gap,
        )
      }
    const spot = chosen as { slab: Slab; to: Point | null } | null
    if (!spot) continue
    const { slab, to } = spot
    if (to) {
      lead(one.item.id, from, to)
      taken.push(lineBetween(from, to, 3 * s))
    }
    card(one.item.id, slab, seen(one) ? ink.text : '#df7fb0')
    cards.push({
      kind: 'text',
      id: one.item.id,
      at: [slab.x, slab.y],
      text,
      size: small2,
      color: seen(one) ? ink.text : ink.quiet,
      bold: true,
      anchor: 'middle',
    })
    taken.push(grown(slab, 3 * s))
    cover.push(slab)
    named.push({ number: one.number, ...labelOf(one.item) })
  }
  named.sort((a, b) => a.number - b.number)
  return {
    marks: [...leaders, ...cards],
    carded: new Set(placed.keys()),
    numbered: new Set(named.map((one) => one.number)),
    named,
    unnamed: shown.length - placed.size - named.length,
    covers: (slab: Slab) =>
      ground.under({ ...slab, ...upright(slab) }) > 0 || cover.some((other) => touches(slab, other)),
  }
}

function upright(slab: Slab) {
  const corners = slabCorners(slab)
  const [xs, ys] = [corners.map((p) => p[0]), corners.map((p) => p[1])]
  return { width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys), angle: 0 }
}
