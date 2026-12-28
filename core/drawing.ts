import type { Turn } from './upright.ts'

export type Point = [number, number]
export type Mark =
  | {
      kind: 'area'
      id?: string
      rings: Point[][]
      fill?: string
      stroke?: string
      width?: number
      opacity?: number
    }
  | {
      kind: 'line'
      id?: string
      points: Point[]
      stroke: string
      width: number
      round?: boolean
      halo?: string
    }
  | { kind: 'dot'; id?: string; at: Point; radius: number; fill: string; halo?: string }
  | {
      kind: 'text'
      id?: string
      at: Point
      text: string
      size: number
      color: string
      bold?: boolean
      anchor?: 'start' | 'middle' | 'end'
      angle?: number
      halo?: string
    }
export type Backdrop = {
  data: Uint8Array
  type: 'image/jpeg' | 'image/png'
  turn: Turn
  height?: number
}
export type Drawing = {
  width: number
  height: number
  background: string
  backdrop?: Backdrop
  marks: Mark[]
}
export type Slab = { x: number; y: number; width: number; height: number; angle: number }

const capMiddle = 0.36
const haloWidth = 6
const widths = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556,
  556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278,
  500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469,
  556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500,
  278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]

export function textWidth(text: string, size: number, bold = false) {
  let total = 0
  for (const char of text) total += widths[char.charCodeAt(0) - 32] ?? (char > '\u2e7f' ? 1000 : 600)
  return (total * size * (bold ? 1.07 : 1)) / 1000
}

export function textSlab(mark: Extract<Mark, { kind: 'text' }>, pad = 4): Slab {
  const width = textWidth(mark.text, mark.size, mark.bold)
  const angle = mark.angle ?? 0
  const shift = mark.anchor === 'middle' ? 0 : mark.anchor === 'end' ? -width / 2 : width / 2
  const turn = (angle * Math.PI) / 180
  return {
    x: mark.at[0] + shift * Math.cos(turn),
    y: mark.at[1] + shift * Math.sin(turn),
    width: width + 2 * pad,
    height: mark.size + 2 * pad,
    angle,
  }
}

export function lineSlab([a, b]: Point[], thickness: number): Slab {
  return {
    x: (a[0] + b[0]) / 2,
    y: (a[1] + b[1]) / 2,
    width: Math.hypot(b[0] - a[0], b[1] - a[1]),
    height: thickness,
    angle: (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI,
  }
}

export function slabCorners({ x, y, width, height, angle }: Slab): Point[] {
  const turn = (angle * Math.PI) / 180
  const c = Math.cos(turn),
    s = Math.sin(turn)
  const dx = (width * c) / 2,
    dy = (width * s) / 2
  const px = (height * s) / 2,
    py = (height * c) / 2
  return [
    [x - dx + px, y - dy - py],
    [x + dx + px, y + dy - py],
    [x + dx - px, y + dy + py],
    [x - dx - px, y - dy + py],
  ]
}

export function slabsTouch(a: Slab, b: Slab) {
  const reach = (Math.abs(a.width) + Math.abs(a.height) + Math.abs(b.width) + Math.abs(b.height)) / 2 + 1e-6
  if (Math.abs(a.x - b.x) > reach || Math.abs(a.y - b.y) > reach) return false
  const p = slabCorners(a),
    q = slabCorners(b)
  for (const angle of [a.angle, a.angle + 90, b.angle, b.angle + 90]) {
    const c = Math.cos((angle * Math.PI) / 180),
      s = Math.sin((angle * Math.PI) / 180)
    let p0 = Infinity,
      p1 = -Infinity,
      q0 = Infinity,
      q1 = -Infinity
    for (let i = 0; i < 4; i++) {
      const x = p[i][0] * c + p[i][1] * s,
        y = q[i][0] * c + q[i][1] * s
      p0 = Math.min(p0, x)
      p1 = Math.max(p1, x)
      q0 = Math.min(q0, y)
      q1 = Math.max(q1, y)
    }
    if (p1 <= q0 || q1 <= p0) return false
  }
  return true
}

export type DimensionStyle = {
  color: string
  size: number
  halo: string
  width?: number
  tick?: number
}
export type DimensionEnds = ['tick' | 'arrow', 'tick' | 'arrow']

export function dimension(
  id: string,
  [from, to]: [Point, Point],
  offset: Point,
  text: string,
  style: DimensionStyle,
  ends: DimensionEnds = ['tick', 'tick'],
) {
  const a: Point = [from[0] + offset[0], from[1] + offset[1]],
    b: Point = [to[0] + offset[0], to[1] + offset[1]]
  const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
  const u: Point = [(b[0] - a[0]) / long, (b[1] - a[1]) / long]
  const away = Math.hypot(...offset) || 1
  const o: Point = [offset[0] / away, offset[1] / away]
  const width = style.width ?? 2,
    tick = style.tick ?? 8
  let angle = (Math.atan2(u[1], u[0]) * 180) / Math.PI
  if (angle > 90 || angle <= -90) angle += angle > 0 ? -180 : 180
  if (angle > 89.5) angle -= 180
  const line = (points: Point[], w = width): Mark => ({
    kind: 'line',
    id,
    points,
    stroke: style.color,
    width: w,
  })
  const half = Math.max(0, long - textWidth(text, style.size, true) - 16) / 2
  const guides: Slab[] = []
  const marks: Mark[] = [
    line([a, [a[0] + u[0] * half, a[1] + u[1] * half]]),
    line([[b[0] - u[0] * half, b[1] - u[1] * half], b]),
  ]
  for (const [end, base, sign, kind] of [
    [a, from, -1, ends[0]],
    [b, to, 1, ends[1]],
  ] as const) {
    if (away > 10) {
      const guide: Point[] = [
        [base[0] + o[0] * 6, base[1] + o[1] * 6],
        [end[0] + o[0] * tick, end[1] + o[1] * tick],
      ]
      marks.push(line(guide, 1))
      guides.push(lineSlab(guide, 4))
    }
    if (kind === 'tick') {
      const d: Point = [((u[0] - u[1]) * tick) / 1.42, ((u[1] + u[0]) * tick) / 1.42]
      marks.push(
        line(
          [
            [end[0] - d[0], end[1] - d[1]],
            [end[0] + d[0], end[1] + d[1]],
          ],
          width + 0.5,
        ),
      )
    } else {
      const back = (side: number): Point => [
        end[0] - sign * u[0] * tick * 1.7 - u[1] * tick * 0.7 * side,
        end[1] - sign * u[1] * tick * 1.7 + u[0] * tick * 0.7 * side,
      ]
      marks.push({ kind: 'area', id, rings: [[end, back(1), back(-1)]], fill: style.color })
    }
  }
  const label: Extract<Mark, { kind: 'text' }> = {
    kind: 'text',
    id,
    at: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
    text,
    size: style.size,
    color: style.color,
    bold: true,
    anchor: 'middle',
    angle,
    halo: style.halo,
  }
  marks.push(label)
  return {
    marks,
    label: textSlab(label, 5),
    line: lineSlab([a, b], 2 * tick),
    guides,
    room: long - textWidth(text, style.size, true) - 6 * tick,
  }
}

const number = (v: number) => String(Math.round(v * 100) / 100)
const escaped = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

function base64(bytes: Uint8Array) {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}

function backdropSvg({ data, type, turn }: Backdrop, width: number, height: number) {
  const [w, h] = turn % 180 ? [height, width] : [width, height]
  const move = {
    0: '',
    90: `translate(${width} 0) rotate(90)`,
    180: `translate(${width} ${height}) rotate(180)`,
    270: `translate(0 ${height}) rotate(270)`,
  }[turn]
  return `<g transform="translate(-0.5 -0.5) ${move}"><image width="${w}" height="${h}" preserveAspectRatio="none" href="data:${type};base64,${base64(data)}"/></g>`
}

function markSvg(mark: Mark) {
  const id = mark.id ? ` data-id="${escaped(mark.id)}"` : ''
  if (mark.kind === 'area') {
    const d = mark.rings
      .map((ring) => `M${ring.map(([x, y]) => `${number(x)} ${number(y)}`).join('L')}Z`)
      .join('')
    const stroke = mark.stroke
      ? ` stroke="${mark.stroke}" stroke-width="${number(mark.width ?? 1)}" stroke-linejoin="round"`
      : ''
    const opacity = mark.opacity === undefined ? '' : ` opacity="${mark.opacity}"`
    return `<path${id} d="${d}" fill="${mark.fill ?? 'none'}" fill-rule="evenodd"${stroke}${opacity}/>`
  }
  if (mark.kind === 'line') {
    const points = mark.points.map(([x, y]) => `${number(x)},${number(y)}`).join(' ')
    const draw = (color: string, width: number) =>
      `<polyline${id} points="${points}" fill="none" stroke="${color}" stroke-width="${number(width)}" stroke-linejoin="round"${mark.round ? ' stroke-linecap="round"' : ''}/>`
    return (mark.halo ? draw(mark.halo, mark.width + haloWidth) : '') + draw(mark.stroke, mark.width)
  }
  if (mark.kind === 'dot') {
    const halo = mark.halo ? ` stroke="${mark.halo}" stroke-width="${haloWidth / 2}"` : ''
    return `<circle${id} cx="${number(mark.at[0])}" cy="${number(mark.at[1])}" r="${number(mark.radius)}" fill="${mark.fill}"${halo}/>`
  }
  const turn = mark.angle ? ` rotate(${number(mark.angle)})` : ''
  const write = (paint: string) =>
    `<text${id} transform="translate(${number(mark.at[0])} ${number(mark.at[1])})${turn}" y="${number(mark.size * capMiddle)}" font-size="${number(mark.size)}" text-anchor="${mark.anchor ?? 'start'}"${mark.bold ? ' font-weight="700"' : ''} ${paint}>${escaped(mark.text)}</text>`
  const halo = mark.halo
    ? write(
        `aria-hidden="true" fill="${mark.halo}" stroke="${mark.halo}" stroke-width="${haloWidth}" stroke-linejoin="round"`,
      )
    : ''
  return halo + write(`fill="${mark.color}"`)
}

export function svg({ width, height, background, backdrop, marks }: Drawing) {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="-0.5 -0.5 ${width} ${height}" font-family="Helvetica, Arial, sans-serif">`,
    `<rect x="-0.5" y="-0.5" width="${width}" height="${height}" fill="${background}"/>`,
    ...(backdrop ? [backdropSvg(backdrop, width, backdrop.height ?? height)] : []),
    ...marks.map(markSvg),
    '</svg>',
    '',
  ].join('\n')
}

export function drawingSpec({ backdrop, ...drawing }: Drawing) {
  return {
    ...drawing,
    capMiddle,
    haloWidth,
    ...(backdrop
      ? { backdrop: { data: base64(backdrop.data), turn: backdrop.turn, height: backdrop.height } }
      : {}),
  }
}
