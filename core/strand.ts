import type { Frame } from './capture.ts'

export type Photograph = { width: number; height: number; rgb: Uint8Array }
export type Photographs = (f: Frame) => Promise<Photograph>
export type RGB = [number, number, number]
export type Look = { colour: RGB; width: number; clear?: number; picked?: RGB }
export type Spot = {
  x: number
  y: number
  angle: number
  width: number
  contrast: number
  shade: boolean
  crisp: number
  colour: RGB
  uneven: number
}
export type Stop = 'border' | 'ended' | 'faded' | 'look-alike' | 'together' | 'changed' | 'too long'
export type Crossing = {
  x: number
  y: number
  kind: 'look-alike' | 'beside' | 'covered' | 'faded' | 'gap'
  pixels: number
}
export type Run = {
  spots: Spot[]
  stop: Stop
  crossings: Crossing[]
  ahead: number | null
  rivals: number
}

const settings = {
  thinnest: 2.2,
  widest: 34,
  contrast: 18,
  leaps: 30,
  lately: 220,
  leastSure: 24,
  weak: 9,
  steepest: 7,
  mostUnlike: 1,
  turns: [0, -12, 12, -24, 24],
  longest: 6000,
  jump: 5,
  leastJump: 26,
  confirm: 5,
  jumpTurn: 25,
  like: 0.75,
  tinted: 0.17,
  offTint: 0.5,
  changed: 4,
  uneven: 0.6,
  unevenRun: 9,
  twoWide: 6,
  open: 0.35,
  bare: 0.45,
  gap: 3,
}
const radians = Math.PI / 180

type Section = { reach: number; rgb: Float64Array }
export type Found = {
  at: number
  width: number
  colour: RGB
  contrast: number
  score: number
  sides: [RGB, RGB]
  shade: boolean
  crisp: number
}

export function section(
  { width, height, rgb }: Photograph,
  x: number,
  y: number,
  angle: number,
  reach: number,
  along: number,
): Section {
  const [dx, dy] = [Math.cos(angle), Math.sin(angle)]
  const out = new Float64Array(3 * (2 * reach + 1))
  const steps = Math.max(1, Math.round(along))
  for (let u = -reach; u <= reach; u++) {
    let [r, g, b, n] = [0, 0, 0, 0]
    for (let v = -steps; v <= steps; v += 2) {
      const px = x - dy * u + dx * v,
        py = y + dx * u + dy * v
      if (px < 0 || py < 0 || px >= width - 1 || py >= height - 1) continue
      const [i, j] = [Math.floor(px), Math.floor(py)]
      const [a, c] = [px - i, py - j]
      const at = 3 * (j * width + i)
      const down = at + 3 * width
      const [p, q, s, t] = [(1 - a) * (1 - c), a * (1 - c), (1 - a) * c, a * c]
      r += p * rgb[at] + q * rgb[at + 3] + s * rgb[down] + t * rgb[down + 3]
      g += p * rgb[at + 1] + q * rgb[at + 4] + s * rgb[down + 1] + t * rgb[down + 4]
      b += p * rgb[at + 2] + q * rgb[at + 5] + s * rgb[down + 2] + t * rgb[down + 5]
      n++
    }
    const k = 3 * (u + reach)
    out[k] = n ? r / n : -1
    out[k + 1] = n ? g / n : -1
    out[k + 2] = n ? b / n : -1
  }
  return { reach, rgb: out }
}

const apart = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  const [x, y, z] = [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
  return Math.sqrt(x * x + y * y + z * z)
}
const light = (c: ArrayLike<number>) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]

export function unlike(a: ArrayLike<number>, b: ArrayLike<number>, lighting = 0.55) {
  const [p, q] = [light(a) + 12, light(b) + 12]
  const scale = 100 / Math.max(45, (p + q) / 2)
  const [u, v] = [a[0] - a[1] - (b[0] - b[1]), (a[0] + a[1]) / 2 - a[2] - ((b[0] + b[1]) / 2 - b[2])]
  return (scale * Math.sqrt(u * u + v * v)) / 45 + Math.abs(Math.log(p / q)) / lighting
}

function shaded(inner: RGB, side: RGB) {
  const k =
    (inner[0] * side[0] + inner[1] * side[1] + inner[2] * side[2]) /
    (side[0] * side[0] + side[1] * side[1] + side[2] * side[2] || 1)
  return k > 0.4 && k < 0.97 && apart(inner, [k * side[0], k * side[1], k * side[2]]) < 7 + 0.04 * light(side)
}

export function strandsAcross({ reach, rgb }: Section, look?: Look, lighting?: number): Found[] {
  const size = 2 * reach + 1
  const steep = new Float64Array(size)
  for (let i = 1; i < size - 1; i++) {
    if (rgb[3 * i - 3] < 0 || rgb[3 * i + 3] < 0) continue
    steep[i] = apart(rgb.subarray(3 * i + 3, 3 * i + 6), rgb.subarray(3 * i - 3, 3 * i))
  }
  const edges: number[] = []
  for (let i = 1; i < size - 1; i++)
    if (steep[i] > settings.steepest && steep[i] >= steep[i - 1] && steep[i] > steep[i + 1]) {
      const [a, b, c] = [steep[i - 1], steep[i], steep[i + 1]]
      edges.push(i + (0.5 * (a - c)) / (a - 2 * b + c || -1))
    }
  const mean = (from: number, to: number): RGB | null => {
    const sum: RGB = [0, 0, 0]
    let n = 0
    for (let i = Math.max(0, Math.ceil(from)); i <= Math.min(size - 1, Math.floor(to)); i++) {
      if (rgb[3 * i] < 0) continue
      for (let k = 0; k < 3; k++) sum[k] += rgb[3 * i + k]
      n++
    }
    return n ? (sum.map((v) => v / n) as RGB) : null
  }
  const found: Found[] = []
  for (let i = 0; i < edges.length; i++)
    for (let j = i + 1; j < edges.length; j++) {
      const [a, b] = [edges[i], edges[j]]
      const wide = b - a
      if (wide < settings.thinnest || wide > settings.widest) continue
      if (look && Math.abs(Math.log(wide / look.width)) > 0.6) continue
      const middle = (a + b) / 2
      const slack = Math.max(0.5, 0.28 * wide)
      const inner = mean(middle - slack, middle + slack)
      const band = Math.max(3, 0.6 * wide)
      const [left, right] = [mean(a - 1 - band, a - 1), mean(b + 1, b + 1 + band)]
      if (!inner || !left || !right) continue
      const [p, q] = [apart(inner, left), apart(inner, right)]
      const across = apart(left, right)
      let slope = false
      if (across > 12) {
        let t = 0
        for (let k = 0; k < 3; k++) t += (inner[k] - left[k]) * (right[k] - left[k])
        t /= across * across
        const off = apart(
          inner,
          left.map((v, k) => v + t * (right[k] - v)),
        )
        slope = t > 0.08 && t < 0.92 && off < 0.3 * across
      }
      let worst = 0
      for (let k = Math.ceil(a + 1.2); k <= Math.floor(b - 1.2); k++)
        worst = Math.max(worst, apart(rgb.subarray(3 * k, 3 * k + 3), inner))
      const contrast = Math.min(p, q)
      if (slope && (wide < 4 || worst > 0.35 * contrast)) continue
      const ramp = p / steep[Math.round(a)] + q / steep[Math.round(b)]
      const mixed = Math.max(0, worst - 0.7 * contrast) / 40
      const gap = look ? unlike(inner, look.colour, lighting) : 0
      const off = look ? Math.abs(Math.log(wide / look.width)) / 0.45 : 0
      found.push({
        at: middle - reach,
        width: wide,
        colour: inner,
        contrast,
        sides: [left, right],
        shade: shaded(inner, left) && shaded(inner, right),
        crisp: ramp > 0.35 * wide ? Math.min(wide, ramp) : wide,
        score:
          Math.min(1.5, contrast / 40) - 0.55 * gap - 0.35 * off - mixed - 0.2 * Math.min(1, across / 70),
      })
    }
  return found
}

const clearOf = (s: Found, colour: RGB) =>
  Math.min(settings.like, 0.55 * Math.min(...s.sides.map((side) => unlike(side, colour))))

const fits = (s: Found, look: Look, lighting?: number) =>
  s.contrast >= settings.weak &&
  unlike(s.colour, look.colour, lighting) < settings.mostUnlike &&
  Math.abs(Math.log(s.width / look.width)) < 0.5

function isGap(image: Photograph, x: number, y: number, angle: number, { width, colour, sides }: Found) {
  const { rgb, reach } = section(image, x, y, angle, Math.ceil(2.2 * width + 14), 6)
  const near = Math.min(...sides.map((side) => unlike(side, colour)))
  return [-1, 1].every((way) => {
    for (let u = Math.ceil(0.5 * width + 3); u < reach; u++) {
      const at = 3 * (reach + way * u)
      if (rgb[at] >= 0 && unlike(rgb.subarray(at, at + 3), colour) < Math.min(0.2, 0.3 * near)) return true
    }
    return false
  })
}

export function strandsNear(
  image: Photograph,
  x: number,
  y: number,
  angle: number,
  reach: number,
  look: Look,
) {
  const all = strandsAcross(
    section(image, x, y, angle, Math.ceil(reach + 1.6 * look.width + 4), 5),
    look,
    0.8,
  )
  return all
    .filter((s) => Math.abs(s.at) <= reach && fits(s, look, 0.8))
    .sort((a, b) => b.score - a.score)
    .filter((s, i, list) => !list.slice(0, i).some((o) => Math.abs(o.at - s.at) < 0.7 * look.width))
}

export function pickStrand(
  image: Photograph,
  x: number,
  y: number,
  reach = 9,
  avoid?: number,
  widest?: number,
) {
  let best: { found: Found; angle: number; x: number; y: number; score: number } | null = null
  for (let turn = 0; turn < 180; turn += 7.5) {
    const angle = turn * radians
    if (avoid !== undefined && slant(angle, avoid) < 32 * radians) continue
    for (const slide of [-5, 0, 5]) {
      const [cx, cy] = [x + slide * Math.cos(angle), y + slide * Math.sin(angle)]
      for (const found of strandsAcross(section(image, cx, cy, angle, 44, 8))) {
        const off = Math.max(0, Math.abs(found.at) - 0.35 * found.width)
        if (off > reach || found.contrast < settings.contrast) continue
        if (widest !== undefined && found.width > widest) continue
        const score =
          Math.min(1.4, found.contrast / 60) -
          0.16 * off -
          0.012 * found.width -
          0.6 * Math.min(1, apart(...found.sides) / 70) -
          (found.shade ? 0.25 : 0)
        if (score <= (best?.score ?? -Infinity)) continue
        const [px, py] = [cx - Math.sin(angle) * found.at, cy + Math.cos(angle) * found.at]
        if (score > 0 && isGap(image, px, py, angle, found)) continue
        best = { found, angle, x: px, y: py, score }
      }
    }
  }
  return best
}

function stepFrom(image: Photograph, x: number, y: number, angle: number, look: Look, far: number) {
  let best: { x: number; y: number; angle: number; found: Found; score: number; all: Found[] } | null = null
  const reach = Math.ceil(3.2 * look.width + 6)
  for (const turn of settings.turns) {
    const way = angle + turn * radians
    const [cx, cy] = [x + far * Math.cos(way), y + far * Math.sin(way)]
    const all = strandsAcross(
      section(image, cx, cy, way, reach, Math.min(7, Math.max(3, 0.8 * look.width))),
      look,
    )
    for (const found of all) {
      if (Math.abs(found.at) > 0.6 * look.width + 1.5 || !fits(found, look)) continue
      const score = found.score - 0.004 * Math.abs(turn) - 0.03 * Math.abs(found.at)
      if (score <= (best?.score ?? -Infinity)) continue
      best = {
        x: cx - Math.sin(way) * found.at,
        y: cy + Math.cos(way) * found.at,
        angle: way,
        found,
        score,
        all,
      }
    }
  }
  return best
}

const tint = ([r, g, b]: ArrayLike<number> & Iterable<number>): [number, number] => {
  const size = light([r, g, b]) + 5
  return [(r - g) / size, ((r + g) / 2 - b) / size]
}

export function offTint(c: RGB, picked: RGB[]) {
  const [u, v] = tint(c)
  const own = picked.map(tint)
  if (Math.hypot(...own[0]) < settings.tinted) return false
  return own.every(([p, q]) => Math.hypot(u - p, v - q) > settings.offTint * Math.hypot(p, q))
}

function changedFrom(spots: Spot[], picked: RGB) {
  const count = spots.length
  const early = spots.slice(0, 12)
  const usual = [0, 1, 2].map(
    (k) => early.map((s) => s.colour[k]).sort((a, b) => a - b)[early.length >> 1],
  ) as RGB
  const off = (s: Spot) => offTint(s.colour, [picked, usual])
  if (count >= settings.changed && spots.slice(-settings.changed).every(off)) {
    let from = count - settings.changed
    while (from > 0 && off(spots[from - 1])) from--
    return from
  }
  const uneven = (s: Spot) => s.uneven > settings.uneven
  const run = settings.unevenRun
  if (count < 2 * run || !spots.slice(-run).every(uneven)) return null
  let from = count - run
  while (from > 0 && uneven(spots[from - 1])) from--
  const before = spots.slice(0, from)
  if (before.length < run || before.filter(uneven).length > 0.3 * before.length) return null
  const [a, b] = [spots[from], spots[count - 1]]
  const long = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const bent = spots
    .slice(from)
    .some((s) => Math.abs((s.x - a.x) * (b.y - a.y) - (s.y - a.y) * (b.x - a.x)) / long > 1.2)
  return bent ? null : from
}

export function strandsInside(
  image: Photograph,
  { x, y, angle, width }: Omit<Spot, 'colour' | 'uneven' | 'crisp' | 'shade' | 'contrast'>,
) {
  if (width < settings.twoWide) return 1
  const reach = Math.ceil(0.5 * width)
  const { rgb } = section(image, x, y, angle, reach, 7)
  const tone = Array.from({ length: 2 * reach + 1 }, (_, i) =>
    Math.sqrt((rgb[3 * i] ** 2 + rgb[3 * i + 1] ** 2 + rgb[3 * i + 2] ** 2) / 3),
  )
  const span = Math.max(...tone) - Math.min(...tone)
  const least = Math.max(5, 0.08 * span)
  let [peaks, low, high, rising] = [0, tone[0], tone[0], true]
  for (const t of tone) {
    if (rising) {
      high = Math.max(high, t)
      if (t < high - least) {
        if (high > low + least) peaks++
        rising = false
        low = t
      }
    } else {
      low = Math.min(low, t)
      if (t > low + least) {
        rising = true
        high = t
      }
    }
  }
  return peaks
}

const between = (a: number, b: number) => {
  const d = (((a - b) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI)
  return Math.abs(d - Math.PI)
}
const slant = (a: number, b: number) => Math.min(between(a, b), between(a, b + Math.PI))

function exitsAround(image: Photograph, x: number, y: number, radius: number, look: Look) {
  const count = Math.max(24, Math.ceil((2 * Math.PI * radius) / 1.2))
  const own = Array.from({ length: count }, (_, i) => {
    const a = (2 * Math.PI * i) / count
    const { rgb } = section(image, x + radius * Math.cos(a), y + radius * Math.sin(a), a, 0, 0.5 * look.width)
    return rgb[0] >= 0 && unlike(rgb, look.colour) < (look.clear ?? settings.like)
  })
  const exits: { angle: number; width: number }[] = []
  const first = own.indexOf(false)
  if (first < 0) return exits
  for (let i = 0, from = -1; i <= count; i++) {
    const on = i < count && own[(first + i) % count]
    if (on && from < 0) from = i
    if (!on && from >= 0) {
      const width = ((i - from) * 2 * Math.PI * radius) / count
      if (width > 0.45 * look.width)
        exits.push({ angle: (2 * Math.PI * (first + (from + i - 1) / 2)) / count, width })
      from = -1
    }
  }
  return exits
}

function othersAround(image: Photograph, x: number, y: number, back: number, out: number, look: Look) {
  let exits = exitsAround(image, x, y, 3.5 * look.width + 6, look).filter((e) => e.width < 2.4 * look.width)
  for (const way of [out, back]) {
    let own = -1
    for (const [i, { angle }] of exits.entries())
      if (
        between(angle, way) < 45 * radians &&
        (own < 0 || between(angle, way) < between(exits[own].angle, way))
      )
        own = i
    exits = exits.filter((_, i) => i !== own)
  }
  return exits
}

const alongside = ([a, b]: { angle: number }[], heading: number) => {
  const middle = Math.atan2(Math.sin(a.angle) + Math.sin(b.angle), Math.cos(a.angle) + Math.cos(b.angle))
  const off = between(middle, heading)
  return Math.abs(off - Math.PI / 2) < 30 * radians && between(a.angle, b.angle) > 70 * radians
}

const opposite = ([a, b]: { angle: number }[], heading: number) => {
  const steep = Math.min(slant(a.angle, heading), slant(b.angle, heading))
  return between(a.angle, b.angle + Math.PI) < 35 * radians && steep > 32 * radians
}

function leap(image: Photograph, x: number, y: number, angle: number, look: Look) {
  const most = Math.max(settings.leastJump, settings.jump * look.width)
  const landed: { x: number; y: number; angle: number; far: number; steps: Spot[]; score: number }[] = []
  for (let far = Math.max(4, look.width); far <= most; far += 2.5) {
    for (let turn = -20; turn <= 20; turn += 5) {
      const way = angle + turn * radians
      const start = stepFrom(image, x, y, way, look, far)
      if (!start || between(start.angle, angle) > settings.jumpTurn * radians) continue
      if (unlike(start.found.colour, look.colour) > 0.8) continue
      const steps: Spot[] = []
      let at = { x: start.x, y: start.y, angle: start.angle }
      let score = start.score
      for (let n = 0; n < settings.confirm; n++) {
        const next = stepFrom(image, at.x, at.y, at.angle, look, Math.max(3, 0.7 * look.width))
        if (!next) break
        at = next
        score += next.score
        steps.push(spotOf(next))
      }
      if (steps.length < settings.confirm) continue
      const end = steps[steps.length - 1]
      const course = Math.atan2(end.y - start.y, end.x - start.x)
      if (between(course, angle) > settings.jumpTurn * radians) continue
      if (landed.some((l) => Math.hypot(l.x - start.x, l.y - start.y) < 2 * look.width)) continue
      landed.push({ x: start.x, y: start.y, angle: course, far, steps, score })
    }
    if (landed.length) break
  }
  return landed
}

function partBetween(image: Photograph, a: { x: number; y: number }, b: Spot, look: Look, sides: [RGB, RGB]) {
  const long = Math.hypot(b.x - a.x, b.y - a.y)
  const most = look.clear ?? settings.like
  let [open, other, widestOpen, widestOther] = [0, 0, 0, 0]
  for (let k = 0; k <= long; k++) {
    const middle = toneAt(
      image,
      a.x + ((b.x - a.x) * k) / long,
      a.y + ((b.y - a.y) * k) / long,
      b.angle,
      b.width,
    )
    const like = sides.some((side) => apart(middle, side) < settings.open * apart(look.colour, side))
    open = like ? open + 1 : 0
    other = like || unlike(middle, look.colour, 4) > most ? other + 1 : 0
    widestOpen = Math.max(widestOpen, open)
    widestOther = Math.max(widestOther, other)
  }
  return widestOpen >= settings.gap ? 'open' : widestOther >= settings.gap - 1 ? 'doubtful' : 'whole'
}

function toneAt(image: Photograph, x: number, y: number, angle: number, width: number): RGB {
  const { rgb } = section(image, x, y, angle, Math.max(1, Math.round(0.2 * width)), 1)
  return [0, 1, 2].map((j) => {
    let sum = 0
    for (let i = j; i < rgb.length; i += 3) sum += rgb[i]
    return (3 * sum) / rgb.length
  }) as RGB
}

export function openAhead(
  image: Photograph,
  mark: Pick<Spot, 'x' | 'y' | 'angle' | 'width'>,
  look: Look,
  far: number,
) {
  const [dx, dy] = [Math.cos(mark.angle), Math.sin(mark.angle)]
  const beside = strandsNear(image, mark.x - 3 * dx, mark.y - 3 * dy, mark.angle, 4, look)[0]
  if (!beside) return null
  let [open, changed] = [0, 0]
  for (let k = 1; k <= far; k++) {
    const middle = toneAt(image, mark.x + k * dx, mark.y + k * dy, mark.angle, mark.width)
    if (beside.sides.some((side) => apart(middle, side) < settings.bare * apart(beside.colour, side))) {
      open++
      changed = 0
    } else if (++changed >= settings.gap && (open >= settings.gap || k > 2 * settings.gap))
      return open >= settings.gap ? open : 0
  }
  return null
}

function emptyBetween(image: Photograph, x: number, y: number, tx: number, ty: number, look: Look) {
  const long = Math.hypot(tx - x, ty - y)
  let empty = 0
  for (let k = 0; k <= long; k++) {
    const { rgb } = section(image, x + ((tx - x) * k) / long, y + ((ty - y) * k) / long, 0, 0, 1)
    if (unlike(rgb, look.colour) > (look.clear ?? settings.like)) empty++
  }
  return empty
}

function crossedBy(
  image: Photograph,
  x: number,
  y: number,
  angle: number,
  far: number,
  width: number,
  empty: number,
) {
  const over = pickStrand(image, x, y, far / 2 + 2, angle)
  if (!over || empty > (1.6 * over.found.width) / Math.sin(slant(over.angle, angle)) + 5) return false
  const look = { colour: over.found.colour, width: over.found.width }
  return [0, Math.PI].every((way) =>
    stepFrom(image, over.x, over.y, over.angle + way, look, 0.7 * (width + look.width) + 4),
  )
}

const spotOf = ({ x, y, angle, found }: { x: number; y: number; angle: number; found: Found }): Spot => ({
  x,
  y,
  angle,
  width: found.width,
  contrast: found.contrast,
  shade: found.shade,
  crisp: found.crisp,
  colour: found.colour,
  uneven: apart(...found.sides) / Math.max(1, found.contrast),
})

export function runAlong(
  image: Photograph,
  start: { x: number; y: number; angle: number },
  look: Look,
  most = settings.longest,
): Run {
  const spots: Spot[] = []
  const crossings: Crossing[] = []
  const colour: RGB = [...look.colour]
  let { width } = look
  let { x, y, angle } = start
  let sides: [RGB, RGB] | null = null
  let clear = settings.like
  let pixels = 0
  let meeting: {
    from: number
    at: number
    heading: number
    clean: boolean
    seen: number
    quiet: number
  } | null = null
  let touching: { seen: number; quiet: number } | null = null
  const pace = Math.min(6, Math.max(3, 0.8 * width))
  const course = (back: number) => {
    const [a, b] = [spots[Math.max(0, spots.length - 1 - back)], spots[spots.length - 1]]
    return a && a !== b ? Math.atan2(b.y - a.y, b.x - a.x) : angle
  }
  const picked = look.picked ?? look.colour
  const beside = () => {
    const end = spots[spots.length - 1] ?? start
    return crossings.some((c) => c.kind === 'beside' && Math.hypot(c.x - end.x, c.y - end.y) < 80 + c.pixels)
  }
  let rivals = 0
  const done = (stop: Stop): Run => ({ ...finish(stop), rivals })
  const finish = (stop: Stop): Omit<Run, 'rivals'> => {
    if (stop === 'look-alike' && beside()) return { spots, stop: 'together', crossings, ahead: null }
    if (stop === 'changed') return { spots, stop, crossings, ahead: null }
    if (meeting && meeting.seen > 2 && !meeting.clean) {
      spots.length = meeting.from
      return { spots, stop: beside() ? 'together' : 'look-alike', crossings, ahead: null }
    }
    const end = spots[spots.length - 1]
    const ahead = end ? openAhead(image, end, { colour, width, clear }, Math.max(40, 6 * width)) : null
    return { spots, stop, crossings, ahead }
  }
  while (pixels < most) {
    const now: Look = { colour, width, clear }
    const margin = width + pace + 2
    const inside = (px: number, py: number) =>
      px >= margin && py >= margin && px <= image.width - margin && py <= image.height - margin
    if (!inside(x, y)) return done('border')
    let next = stepFrom(image, x, y, angle, now, pace)
    if (next && meeting && between(next.angle, meeting.heading) > 24 * radians) next = null
    const part =
      next && spots.length ? partBetween(image, { x, y }, spotOf(next), now, next.found.sides) : 'whole'
    if (next && part === 'open') return done(next.found.contrast < settings.leastSure ? 'faded' : 'ended')
    if (next && part === 'doubtful') {
      const last = crossings[crossings.length - 1]
      if (last?.kind !== 'gap' || Math.hypot(last.x - x, last.y - y) > 12)
        crossings.push({ x, y, kind: 'gap', pixels: pace })
    }
    if (next && unlike(next.found.colour, look.colour, 1.1) < 1.15) {
      pixels += pace
      spots.push(spotOf(next))
      ;({ x, y } = next)
      angle = spots.length > 4 ? turned(next.angle, course(4), 0.4) : next.angle
      for (let k = 0; k < 3; k++) colour[k] += 0.08 * (next.found.colour[k] - colour[k])
      width += 0.08 * (next.found.width - width)
      sides = next.found.sides
      clear += (spots.length > 1 ? 0.2 : 1) * (clearOf(next.found, colour) - clear)
      if (looped(spots)) return done('too long')
      const from = changedFrom(spots, picked)
      if (from !== null) {
        spots.length = from
        const end = spots[from - 1] ?? start
        const kept = crossings.filter((c) =>
          [end, ...spots].some((s) => Math.hypot(s.x - c.x, s.y - c.y) < 2 * width + 4),
        )
        crossings.splice(0, crossings.length, ...kept)
        return done('changed')
      }
      const rival = next.all.some((s) => {
        const off = Math.abs(s.at - next.found.at)
        return off > 0.75 * width && off < 1.9 * width && unlike(s.colour, colour) < 0.6 && fits(s, now)
      })
      if (rival) {
        touching ??= { seen: 0, quiet: 0 }
        touching.quiet = 0
        const least = 0.5 * next.found.contrast
        const sure = next.all.some(
          (s) =>
            Math.abs(s.at - next.found.at) > 0.75 * width &&
            s.contrast > least &&
            unlike(s.colour, colour) < Math.min(0.5, clear),
        )
        if (sure) rivals++
        if (++touching.seen === 4) crossings.push({ x, y, kind: 'beside', pixels: pace })
      } else if (touching && ++touching.quiet > 3) {
        if (touching.seen > 3) {
          spots.length = Math.max(1, spots.length - touching.quiet)
          return done('together')
        }
        touching = null
      }
      const strong = quantile(spots.slice(-34, -4), 0.5)
      if (spots.length > 12 && spots.slice(-4).every((s) => s.contrast < 0.3 * strong)) {
        spots.length -= 4
        return done('faded')
      }
      const others = inside(x, y) ? othersAround(image, x, y, course(3) + Math.PI, angle, now) : []
      const near = others.length === 2 && !meeting && alongside(others, angle)
      if (near) {
        const last = crossings[crossings.length - 1]
        if (last?.kind === 'beside' && Math.hypot(last.x - x, last.y - y) < last.pixels + 60)
          last.pixels = Math.hypot(last.x - x, last.y - y)
        else crossings.push({ x, y, kind: 'beside', pixels: pace })
      } else if (others.length) {
        meeting ??= {
          from: Math.max(0, spots.length - 2),
          at: pixels,
          heading: course(8),
          clean: false,
          seen: 0,
          quiet: 0,
        }
        meeting.seen++
        meeting.quiet = 0
        if (others.length === 2 && opposite(others, angle)) meeting.clean = true
        if (pixels - meeting.at > 14 * width) {
          meeting.clean = false
          return done('look-alike')
        }
      } else if (meeting && ++meeting.quiet > 2) {
        if (meeting.seen > 2 && !meeting.clean) return done('look-alike')
        if (meeting.clean) crossings.push({ x, y, kind: 'look-alike', pixels: pixels - meeting.at })
        meeting = null
      }
      continue
    }
    const recent = spots.slice(-6)
    const contrast = recent.length ? recent.reduce((sum, s) => sum + s.contrast, 0) / recent.length : 0
    const weak = contrast < 24
    const landed = contrast < settings.leaps ? [] : leap(image, x, y, meeting?.heading ?? angle, now)
    if (landed.length > 1) return done('look-alike')
    const lately = crossings.filter(
      (c) => (c.kind === 'covered' || c.kind === 'faded') && Math.hypot(c.x - x, c.y - y) < settings.lately,
    )
    if (lately.length > 2) return done('faded')
    if (!landed.length) return done(weak ? 'faded' : 'ended')
    const [{ x: tx, y: ty, angle: out, far, steps }] = landed
    const [mx, my] = [(x + tx) / 2, (y + ty) / 2]
    const { rgb: middle } = section(image, mx, my, angle, 0, 1)
    const same = unlike(middle, colour) < Math.min(0.6, clear)
    const open = sides?.some((s) => apart(s, middle) < 14) ?? false
    if (open && !same && !weak) return done('ended')
    if (!same && !open) {
      const empty = emptyBetween(image, x, y, tx, ty, now)
      if (!crossedBy(image, mx, my, angle, far, width, empty)) return done('ended')
    }
    if (same) {
      const others = othersAround(image, mx, my, angle + Math.PI, out, now)
      if (others.length === 2 && opposite(others, angle)) {
        if (meeting) meeting.clean = true
      } else if (others.length) return done('look-alike')
    }
    if (!meeting)
      crossings.push({ x: mx, y: my, kind: same ? 'look-alike' : open ? 'faded' : 'covered', pixels: far })
    spots.push(...steps)
    const last = steps[steps.length - 1]
    pixels += far
    ;({ x, y } = last)
    angle = out
  }
  return done('too long')
}

function quantile(spots: Spot[], share: number) {
  const sorted = spots.map((s) => s.contrast).sort((a, b) => a - b)
  return sorted[Math.floor(share * (sorted.length - 1))] ?? 0
}

function turned(a: number, b: number, share: number) {
  const d = Math.atan2(Math.sin(b - a), Math.cos(b - a))
  return a + share * d
}

function looped(spots: Spot[]) {
  if (spots.length % 8 || spots.length < 40) return false
  const last = spots[spots.length - 1]
  return spots
    .slice(0, -24)
    .some((s) => Math.hypot(s.x - last.x, s.y - last.y) < 3 && between(s.angle, last.angle) < 0.35)
}
