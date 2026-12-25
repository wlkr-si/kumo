import { type Frame, type Scan, transform, type XYZ } from './capture.ts'
import { Refusal } from './select.ts'
import {
  type Crossing,
  type Look,
  offTint,
  type Photograph,
  type Photographs,
  pickStrand,
  type RGB,
  type Run,
  runAlong,
  type Spot,
  type Stop,
  strandsInside,
  strandsNear,
  unlike,
} from './strand.ts'
import {
  depthPixel,
  type End,
  evenly,
  follow,
  gap,
  lengthOf,
  type Room,
  type Seen,
  seedAt,
  seenIn,
  shotOf,
  spaced,
  straightened,
  type Trace,
  verdict,
} from './trace.ts'
import { toStored, toUpright, uprightSize, uprightTurn } from './upright.ts'

const settings = {
  sharper: 1.5,
  photographs: 14,
  continued: 6,
  tries: 3,
  checked: 5,
  nearest: 0.3,
  shift: 14,
  slip: 6,
  node: 0.008,
  shortest: 0.06,
  thin: 0.0014,
  thick: 0.0108,
  second: 35,
  alike: 0.6,
  few: 28,
  short: 60,
  widest: 2.2,
  edge: 0.55,
  better: 1.6,
  looks: 4,
  straightLong: 180,
  straight: 0.0008,
  back: 0.12,
  near: 0.045,
  apart: 0.12,
  meets: 0.03,
  bare: [3, 0.0025],
  sideways: 0.8,
  close: 1.6,
  joins: 3,
  gaps: 3,
  hides: 0.035,
  surface: 0.02,
  least: 5,
}

type Node = {
  p: XYZ | null
  frame: number
  u: number
  v: number
  z: number | null
  width: number
  seen: Set<number>
  shown: Set<number>
  missed: Set<number>
  against: number
  lifted?: boolean
}
type Mark = { x: number; y: number; angle: number; width: number }
type Pick = { frame: number; x: number; y: number }
type Join = { shown: number; short: number; clear: boolean }
type Tip = { stop: Stop; frame: number; mark: Mark; at: XYZ | null; ahead: number | null }
export type Track = { frame: number; points: [number, number][] }
export type Followed = {
  tracks: Track[]
  stretches: { from: XYZ; to: XYZ; metres: number; photographs: number }[]
  errorMetres: number
  unplaced: number
  pixels: number
  together: boolean
  inPicture?: { reason: 'short' | 'wide' | 'unplaced'; note: string }
  better?: { frame: number; pixel: [number, number]; pixels: number }
  crossings: { at: XYZ | null; kind: Crossing['kind']; frame: number; pixel: [number, number] }[]
  agreed: boolean
}

const placed = (f: Frame, u: number, v: number, z: number) => {
  const [fx, fy, cx, cy] = f.intrinsics
  return transform(f.pose, ((u - cx) * z) / fx, ((cy - v) * z) / fy, -z)
}
const inPhotograph = (f: Frame, q: ArrayLike<number>) => {
  const at = depthPixel(f, q)
  return at && { x: (at.x * f.imageWidth) / f.width, y: (at.y * f.imageHeight) / f.height, z: at.z }
}
const middle = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]
const eyeOf = (f: Frame): XYZ => [f.pose[12], f.pose[13], f.pose[14]]

export async function traceFrom(scan: Scan, room: Room, read: Photographs, pick: Pick): Promise<Trace> {
  const attempt = (work: () => Promise<Trace>) =>
    work().catch((e): Refusal => {
      if (e instanceof Refusal) return e
      throw e
    })
  const byDepth = await attempt(async () => follow(scan, room, await seedAt(scan, pick)))
  const f = scan.frames[pick.frame]
  const sharper = !!f?.jpegBytes && f.imageWidth >= settings.sharper * f.width
  if (!sharper) {
    if (byDepth instanceof Refusal) throw byDepth
    return byDepth
  }
  const passes = !(byDepth instanceof Refusal) && passesBy(scan, byDepth.line, pick)
  if (passes && verdict(byDepth as Trace).status === 'verified') return byDepth as Trace
  const byPhotograph = await attempt(() => followPhotographs(scan, room, read, pick))
  if (!(byPhotograph instanceof Refusal))
    return passes && byPhotograph.followed?.inPicture?.reason === 'wide' ? (byDepth as Trace) : byPhotograph
  if (passes && byPhotograph.details.widest !== undefined) return byDepth as Trace
  const tangled = byDepth instanceof Refusal && byDepth.issue.code === 'cables_too_tangled'
  throw tangled ? byDepth : byPhotograph
}

function passesBy(scan: Scan, line: XYZ[], pick: Pick) {
  const f = scan.frames[pick.frame]
  const [x, y] = toStored(f, uprightTurn(scan, pick.frame), [pick.x, pick.y])
  const near = (1.5 * f.imageWidth) / f.width
  return spaced(line, 0.005).some((p) => {
    const q = inPhotograph(f, p)
    return q && Math.hypot(q.x - x, q.y - y) < near
  })
}

function depthBeside(f: Frame, seen: Seen, { x, y, angle }: Mark) {
  const [sx, sy] = [f.width / f.imageWidth, f.height / f.imageHeight]
  const [nx, ny] = [-Math.sin(angle), Math.cos(angle)]
  const depths: number[] = []
  for (let k = -3; k <= 3; k++) {
    const [gx, gy] = [Math.round(x * sx + nx * k), Math.round(y * sy + ny * k)]
    if (gx < 0 || gy < 0 || gx >= f.width || gy >= f.height) continue
    const i = gy * f.width + gx
    if (seen.z[i] && seen.level[i]) depths.push(seen.z[i])
  }
  if (depths.length < 5) return null
  const steps = depths.slice(1).map((z, i) => Math.abs(z - depths[i]))
  const usual = middle(steps)
  const here = middle(depths.slice(1, -1))
  if (Math.max(...steps) > settings.surface + 0.01 * here + 3 * usual) return null
  return here
}

function nodesOf(f: Frame, frame: number, seen: Seen, marks: Mark[]): Node[] {
  const depths = marks.map((m) => depthBeside(f, seen, m))
  const nodes: Node[] = []
  let last: { x: number; y: number } | null = null
  for (const [i, m] of marks.entries()) {
    const near = depths.slice(Math.max(0, i - 6), i + 7).flatMap((z) => (z === null ? [] : [z]))
    const usual = near.length > 6 ? middle(near) : null
    const own = depths[i]
    const z = own !== null && usual !== null && Math.abs(own - usual) < 0.03 + 0.03 * usual ? usual : null
    const far = (usual ?? 1) / f.intrinsics[0]
    if (last && i < marks.length - 1 && Math.hypot(m.x - last.x, m.y - last.y) * far < settings.node) continue
    last = m
    const thick = (m.width * (z ?? 1)) / f.intrinsics[0]
    nodes.push({
      p: z === null ? null : placed(f, m.x, m.y, z - Math.min(0.005, thick / 2)),
      frame,
      u: m.x,
      v: m.y,
      z,
      width: m.width,
      seen: new Set([frame]),
      shown: new Set([frame]),
      missed: new Set(),
      against: 0,
    })
  }
  return nodes
}

type Match = { marks: (Mark | null)[]; share: number }

function matchIn(
  image: Photograph,
  f: Frame,
  seen: Seen,
  points: (XYZ | null)[],
  look: Look & { metres: number },
  within?: number,
): Match | null {
  const spots = points.map((p) => {
    const q = p && inPhotograph(f, p)
    if (!q || q.x < 12 || q.y < 12 || q.x > f.imageWidth - 13 || q.y > f.imageHeight - 13) return null
    const i =
      Math.min(f.height - 1, Math.round((q.y * f.height) / f.imageHeight)) * f.width +
      Math.min(f.width - 1, Math.round((q.x * f.width) / f.imageWidth))
    return seen.z[i] && seen.z[i] < q.z - settings.near - 0.02 * q.z ? null : q
  })
  const shown = spots.flatMap((s, i) => (s ? [i] : []))
  if (shown.length < settings.least) return null
  const found = shown.flatMap((i, n) => {
    const q = spots[i] as { x: number; y: number; z: number }
    const [a, b] = [spots[shown[Math.max(0, n - 2)]], spots[shown[Math.min(shown.length - 1, n + 2)]]]
    if (!a || !b) return []
    const long = Math.hypot(b.x - a.x, b.y - a.y)
    if (long < 4) return []
    const angle = Math.atan2(b.y - a.y, b.x - a.x)
    const scale = f.intrinsics[0] / q.z
    const reach = within ?? Math.round(Math.min(60, 8 + (0.012 + 0.006 * q.z) * scale))
    const width = Math.max(2.4, look.metres * scale)
    return strandsNear(image, q.x, q.y, angle, reach, { colour: look.colour, width }).map((s) => ({
      i,
      n,
      at: s.at,
      mark: {
        x: q.x - Math.sin(angle) * s.at,
        y: q.y + Math.cos(angle) * s.at,
        angle,
        width: s.width,
      },
      width,
    }))
  })
  let best: { at: number; own: typeof found } | null = null
  let second = 0
  const agreeing = (one: (typeof found)[number], tilt: number) => {
    const own = new Map<number, (typeof found)[number]>()
    for (const other of found) {
      const off = Math.abs(other.at - one.at - tilt * (other.n - one.n))
      const held = own.get(other.i)
      if (off < 3.5 && (!held || off < Math.abs(held.at - one.at - tilt * (held.n - one.n))))
        own.set(other.i, other)
    }
    return [...own.values()]
  }
  const tried = evenly(found, 40).flatMap((one) =>
    [-0.8, -0.4, 0, 0.4, 0.8].map((tilt) => ({ at: one.at, own: agreeing(one, tilt) })),
  )
  for (const one of tried) if (one.own.length > (best?.own.length ?? 0)) best = one
  if (!best || best.own.length < Math.max(settings.least, 0.6 * shown.length)) return null
  const chosen = new Set(best.own)
  for (const one of tried) {
    const others = one.own.filter((m) => !chosen.has(m))
    if (others.length > 0.8 * one.own.length) second = Math.max(second, others.length)
  }
  if (second > 0.6 * best.own.length) return null
  const marks: (Mark | null)[] = points.map(() => null)
  for (const { i, mark } of best.own) marks[i] = mark
  return { marks, share: best.own.length / shown.length }
}

function windowsOf(nodes: Node[], size = 14) {
  const out: [number, number][] = []
  for (let from = 0; from < nodes.length; from += size)
    out.push([from, nodes.length - from < 1.5 * size ? nodes.length : from + size])
  return out.filter(([from], i) => !i || from < out[i - 1][1] || out[i - 1][1] < nodes.length)
}

const sharpness = (scan: Scan, n: number) => {
  const around = scan.frames.slice(Math.max(0, n - 6), n + 7).map((f) => f.jpegBytes)
  return scan.frames[n].jpegBytes / (middle(around) || 1)
}

export async function pickIn(scan: Scan, read: Photographs, pick: Pick) {
  const f = scan.frames[pick.frame]
  if (!f?.jpegBytes || f.imageWidth < settings.sharper * f.width) return null
  const turn = uprightTurn(scan, pick.frame)
  const [width, height] = uprightSize(f, turn)
  if (!(pick.x >= 0 && pick.y >= 0 && pick.x < width && pick.y < height)) return null
  const [x, y] = toStored(f, turn, [pick.x, pick.y])
  const image = await read(f)
  return { image, x, y, found: pickStrand(image, x, y) }
}

type Start = { image: Photograph; found: NonNullable<ReturnType<typeof pickStrand>> }

export async function followPhotographs(
  scan: Scan,
  room: Room,
  read: Photographs,
  pick: Pick,
): Promise<Trace> {
  const start = await pickIn(scan, read, pick)
  if (!start?.found)
    throw new Refusal(
      'not_a_cable',
      `No strand with two clear edges was found within about 9 pixels of ${pick.x},${pick.y} in photograph ${pick.frame}. Zoom in with look_closer or ./kumo picture --grid, and pick the middle of the cable where it stands out from what is behind it.`,
      'request',
      { pick },
    )
  const { image, found } = start
  const attempt = (strand: typeof found) =>
    followStrand(scan, room, read, pick, { image, found: strand }).catch((e): Refusal => {
      if (e instanceof Refusal) return e
      throw e
    })
  const first = await attempt(found)
  const reason = first instanceof Refusal ? 'refused' : first.followed?.inPicture?.reason
  if (!(first instanceof Refusal) && (!reason || reason === 'unplaced' || first.followed?.together))
    return first
  const widest =
    reason === 'wide' ? 0.85 * found.found.width : first instanceof Refusal ? first.details.widest : 0
  const limit = typeof widest === 'number' && widest > 0 ? widest : undefined
  const other = pickStrand(image, start.x, start.y, 9, limit ? undefined : found.angle, limit)
  const clear = other && !other.found.shade && other.found.contrast >= settings.second
  if (
    clear &&
    (first instanceof Refusal || unlike(other.found.colour, found.found.colour) < settings.alike)
  ) {
    const second = await attempt(other)
    if (!(second instanceof Refusal) && !second.followed?.inPicture) return second
    if (!(second instanceof Refusal) && first instanceof Refusal && first.issue.code !== 'cable_too_short')
      return second
  }
  if (first instanceof Refusal) throw first
  return first
}

async function followStrand(
  scan: Scan,
  room: Room,
  read: Photographs,
  pick: Pick,
  start: Start,
): Promise<Trace> {
  const refuse = (code: string, message: string, more: Record<string, unknown> = {}) =>
    new Refusal(code, message, 'request', { pick, ...more })
  const images = new Map<number, Photograph>([[pick.frame, start.image]])
  const seenBy = new Map<number, Seen>()
  const see = async (n: number) => {
    const seen = seenBy.get(n) ?? (await seenIn(scan, scan.frames[n]))
    seenBy.set(n, seen)
    return seen
  }
  const open = async (n: number) => {
    const image = images.get(n) ?? (await read(scan.frames[n]))
    images.set(n, image)
    return image
  }
  const { found, angle, x, y } = start.found
  const look: Look = { colour: found.colour, width: found.width }
  const runs = [Math.PI, 0].map((turn) => runAlong(start.image, { x, y, angle: angle + turn }, look))
  const marks: Mark[] = [
    ...[...runs[0].spots].reverse().map((s) => ({ ...s, angle: s.angle + Math.PI })),
    { x, y, angle, width: found.width },
    ...runs[1].spots,
  ]
  const first = scan.frames[pick.frame]
  let nodes = nodesOf(first, pick.frame, await see(pick.frame), marks)
  const tracks: Track[] = [{ frame: pick.frame, points: marks.map((m) => [m.x, m.y]) }]
  const known = () => nodes.flatMap(({ p }) => (p ? [p] : []))
  const pixels = marks.slice(1).reduce((sum, m, i) => sum + Math.hypot(m.x - marks[i].x, m.y - marks[i].y), 0)
  const spots = [...runs[0].spots, ...runs[1].spots]
  const rivals = runs[0].rivals + runs[1].rivals
  const together =
    (rivals > 3 && rivals > 0.4 * spots.length) ||
    severalIn(start.image, marks) ||
    strandsNear(start.image, x, y, angle, 1.8 * look.width, look).filter(
      (s) => s.contrast > 0.5 * found.contrast && unlike(s.colour, found.colour) < settings.alike / 2,
    ).length > 1
  const met = runs.some((r) => r.stop === 'together')
  if (pixels < settings.few && !together && !met)
    throw refuse(
      'cable_too_short',
      `Only ${Math.round(pixels)} pixels of a strand show here in photograph ${pick.frame}. ${stopWords(runs[0].stop)} ${stopWords(runs[1].stop)} Pick another place on it, or another photograph.`,
    )
  const scales = nodes.flatMap(({ p, width }) =>
    p ? [(width * (inPhotograph(first, p)?.z ?? 0)) / first.intrinsics[0]] : [],
  )
  const crisp = spots.length ? Math.max(0.35, middle(spots.map((s) => s.crisp / s.width))) : 1
  const metres = scales.length ? middle(scales) * crisp : 0.005
  const shade = spots.filter((s) => s.shade).length / (spots.length || 1)
  const uneven = spots.length ? middle(spots.map((s) => s.uneven)) : 0
  const bend = bendOf(marks)
  const placedWell = scales.length > 4
  const tooWide = placedWell && metres > settings.thick
  if (
    placedWell &&
    (metres < settings.thin ||
      metres > (together ? 2 : 1) * settings.widest * settings.thick ||
      (tooWide && !together && uneven > settings.edge))
  )
    throw refuse(
      'not_a_cable',
      `What was picked is about ${(1000 * metres).toFixed(1)} mm wide, so it was not followed as a cable. Pick the middle of the cable.`,
      { widest: (settings.thick * middle(spots.map((s) => s.width))) / metres },
    )
  if (
    pixels > settings.short &&
    ((pixels > settings.straightLong && bend < 0.8 + settings.straight * pixels) ||
      ((shade > 0.7 || uneven > settings.edge) && bend < 2.5 + 0.004 * pixels))
  )
    throw refuse(
      'not_a_cable',
      'What was picked is as straight as a ruler. It looks like an edge, a groove or a shadow, so it was not followed as a cable. Pick the middle of the cable, or a place where it bends.',
    )
  const own = {
    colour: found.colour as RGB,
    picked: found.colour as RGB,
    width: look.width,
    metres: metres / Math.sqrt(crisp),
  }
  const crossed = (some: Node[], c: Crossing, frame: number): Followed['crossings'][number] => ({
    at: nearestNode(some, c),
    kind: c.kind,
    frame,
    pixel: toUpright(scan.frames[frame], uprightTurn(scan, frame), [c.x, c.y]).map(Math.round) as [
      number,
      number,
    ],
  })
  const crossings: Followed['crossings'] = runs.flatMap((r) =>
    r.crossings.map((c) => crossed(nodes, c, pick.frame)),
  )
  const tipOf = (side: 0 | 1, { stop, ahead }: Run, frame: number, mark: Mark): Tip => ({
    stop,
    ahead,
    frame,
    mark,
    at: (side ? [...nodes].reverse() : nodes).find(({ p }) => p)?.p ?? null,
  })
  const tips: [Tip, Tip] = [
    tipOf(0, runs[0], pick.frame, { ...marks[0], angle: marks[0].angle + Math.PI }),
    tipOf(1, runs[1], pick.frame, marks[marks.length - 1]),
  ]
  const inPicture = async (reason: 'short' | 'wide' | 'unplaced'): Promise<Trace> => {
    if (uneven > settings.edge && bend < 7 + 0.02 * pixels)
      throw refuse(
        'not_a_cable',
        'One side of what was picked is unlike the other, so it looks like the edge of something and was not followed as a cable. If it is a cable, pick a place where the same background shows on both sides of it.',
      )
    const long = Math.round(pixels)
    const note = {
      short: `It was followed for only ${long} pixels.`,
      wide: `If it lies on what is behind it, it is about ${(1000 * metres).toFixed(0)} mm wide. So it is a thick cable, several side by side, or one that hangs well in front.`,
      unplaced:
        'It is known only in the photograph. The depth beside it jumps or is missing, or it hangs in front of what is behind it, so nothing shows how far away it is.',
    }[reason]
    const better = await betterView(scan, read, see, images, pick, {
      ...own,
      mark: start.found,
      nodes,
      pixels,
    })
    const kept = tracks[0].points.length > 1 ? tracks[0] : { ...tracks[0], points: dash(start.found) }
    return {
      colour: found.colour,
      line: [],
      metres: 0,
      frames: 1,
      ends: [await endInPicture(scan, room, see, tips[0]), await endInPicture(scan, room, see, tips[1])],
      branches: [],
      breaks: [],
      bridges: [],
      others: [],
      followed: {
        tracks: [kept],
        stretches: [],
        errorMetres: 0,
        unplaced: 1,
        pixels: long,
        together,
        inPicture: { reason, note },
        ...(better ? { better } : {}),
        crossings: crossings.filter((c) => c.frame === pick.frame),
        agreed: false,
      },
    }
  }
  if (tooWide) return inPicture('wide')
  if (pixels < settings.short) return inPicture('short')
  const tail = (side: 0 | 1, far = settings.back) => {
    const from = side ? [...nodes].reverse() : nodes
    const out: Node[] = []
    let long = 0
    for (const node of from) {
      if (!node.p) {
        if (out.length) break
        continue
      }
      if (out.length) long += gap(node.p, out[out.length - 1].p as XYZ)
      if (long > far) break
      out.push(node)
    }
    return out
  }
  const confirm = async (frame: number) => {
    const f = scan.frames[frame]
    const [image, seen] = [await open(frame), await see(frame)]
    for (const [from, to] of windowsOf(nodes)) {
      const some = nodes.slice(from, to)
      const match = matchIn(
        image,
        f,
        seen,
        some.map(({ p }) => p),
        own,
      )
      for (const node of some)
        if (!node.seen.has(frame) && node.p && inSight(f, seen, node.p)) node.missed.add(frame)
      if (!match) continue
      for (const [i, node] of some.entries()) {
        const near = match.marks.slice(Math.max(0, i - 1), i + 2)
        if (near.filter(Boolean).length < Math.min(2, near.length) || !node.p) continue
        const mark = near.find(Boolean) as Mark
        const own = inPhotograph(scan.frames[node.frame], node.p)
        const z =
          own && node.frame !== frame
            ? depthFrom(scan.frames[node.frame], node.u, node.v, f, match.marks[i] ?? mark)
            : null
        if (own && z !== null && Math.abs(z - own.z) > 0.04 + 0.03 * own.z) {
          node.against++
          continue
        }
        node.shown.add(frame)
        node.missed.delete(frame)
        if (z !== null) node.seen.add(frame)
      }
    }
  }
  const check = async (most: number) => {
    for (const frame of images.keys()) await confirm(frame)
    while (images.size < most) {
      const thin = nodes.filter(({ p, seen, lifted }) => p && !lifted && !apartViews(scan, seen))
      if (thin.length < settings.least) break
      const some = evenly(thin, 40).map(({ p }) => p as XYZ)
      const [frame] = await choose(scan, see, some, [], images, thin[0].frame, 0.35)
      if (frame === undefined) break
      await confirm(frame)
    }
    await lift(scan, nodes, images, see, own)
  }
  await check(settings.checked)
  const joinOf = async (side: 0 | 1): Promise<Join> => {
    const { frame: first, at, ahead, stop } = tips[side]
    const join: Join = { shown: 1, short: 0, clear: false }
    const back = tail(side)
    if (!at || back.length < settings.least || (stop !== 'ended' && stop !== 'faded')) return join
    const points = back.map(({ p }) => p).reverse()
    const start = back[Math.min(back.length - 1, 4)].p as XYZ
    const long = gap(at, start) || 1
    const way = at.map((v, k) => (v - start[k]) / long)
    const across = (f: Frame) => {
      const view = eyeOf(f).map((v, k) => v - at[k])
      const far = Math.hypot(...view)
      const along = view.reduce((sum, v, k) => sum + (v / far) * way[k], 0)
      return Math.sqrt(1 - Math.min(1, along * along))
    }
    const judge = (f: Frame, px: number | null, z: number) => {
      if (px === null) return
      const metres = (px * z) / f.intrinsics[0]
      if (px >= settings.bare[0] && metres >= settings.bare[1]) join.short = Math.max(join.short, metres)
      else if (across(f) > settings.sideways && z < settings.close) join.clear = true
    }
    const f = scan.frames[first]
    judge(f, ahead, inPhotograph(f, at)?.z ?? 1)
    const views = scan.frames.flatMap((g, n) => {
      const q = inPhotograph(g, at)
      const inside = q && q.x > 60 && q.y > 60 && q.x < g.imageWidth - 60 && q.y < g.imageHeight - 60
      if (!inside || images.has(n) || !g.jpegBytes || q.z > settings.close || across(g) < settings.sideways)
        return []
      return [{ n, score: (across(g) * Math.min(1.2, sharpness(scan, n)) ** 2) / q.z }]
    })
    views.sort((a, b) => b.score - a.score)
    let added = 0
    for (const { n } of views.slice(0, 12)) {
      if (added >= settings.joins) break
      if (!inSight(scan.frames[n], await see(n), at)) continue
      await open(n)
      added++
    }
    for (const [n, image] of images) {
      if (n === first) continue
      const g = scan.frames[n]
      const q = inPhotograph(g, at)
      if (!q || q.z > 2) continue
      const match = matchIn(image, g, await see(n), points, own)
      const from = match?.marks.find((m, i) => m && i >= points.length - 6)
      if (!match || !from) continue
      const near = points[Math.max(0, points.length - 6)] ?? at
      const run = runAlong(image, from, lookAt(image, from, own, g, near))
      const last = run.spots[run.spots.length - 1]
      if (!last || (run.stop !== 'ended' && run.stop !== 'faded')) continue
      if (Math.hypot(last.x - q.x, last.y - q.y) > 10 + (0.02 * g.intrinsics[0]) / q.z) continue
      join.shown++
      judge(g, run.ahead, q.z)
    }
    return join
  }
  const budget = () => images.size < settings.photographs
  for (const side of [0, 1] as const) {
    for (let n = 0; n < settings.continued && budget(); n++) {
      const back = tail(side)
      if (back.length < settings.least) break
      const end = back[0].p as XYZ
      const start = back[back.length - 1].p as XYZ
      const long = gap(end, start) || 1
      const ahead = end.map((v, k) => v + ((v - start[k]) * 0.06) / long) as XYZ
      const next = await choose(
        scan,
        see,
        [...back.map(({ p }) => p as XYZ)],
        [end, ahead],
        images,
        tips[side].frame,
      )
      let grew = false
      for (const frame of next.slice(0, settings.tries)) {
        if (!budget()) break
        const f = scan.frames[frame]
        const image = await open(frame)
        const seen = await see(frame)
        const points = back.map(({ p }) => p).reverse()
        const match = matchIn(image, f, seen, points, own)
        const last = match?.marks
          .map((m, i) => ({ m, i }))
          .filter(({ m }) => m)
          .at(-1)
        if (!match || !last?.m || last.i < points.length - 5) continue
        const early = match.marks.findIndex((m, i) => m && i >= last.i - 5)
        const from = match.marks[early] as Mark
        const here = lookAt(image, from, own, f, points[early] as XYZ)
        const run = runAlong(image, from, here)
        const beyond = run.spots.filter((s) => pastEnd(f, end, ahead, s))
        if (run.stop === 'border' || beyond.length < 4) {
          if (beyond.length < 4) continue
        }
        const added = nodesOf(f, frame, seen, beyond)
        const older = nodes.flatMap(({ p }) => (p && gap(p, end) > 0.04 ? [p] : []))
        const again = added.filter(({ p }) => p && older.some((q) => gap(p, q) < 0.02)).length
        if (again > 0.3 * added.length) continue
        const joined = added.find(({ p }) => p)
        if (!joined?.p || gap(joined.p, end) > settings.near + 0.02) continue
        nodes = side ? [...nodes, ...added] : [...[...added].reverse(), ...nodes]
        tracks.push({ frame, points: [from, ...run.spots].map((m) => [m.x, m.y]) })
        crossings.push(...run.crossings.map((c) => crossed(added, c, frame)))
        tips[side] = tipOf(side, run, frame, run.spots[run.spots.length - 1])
        grew = true
        break
      }
      if (!grew) break
    }
  }
  await check(settings.photographs)
  for (const node of nodes)
    if (!node.lifted && node.seen.size === 1 && (node.against || node.missed.size > 1)) node.p = null
  const unplaced = nodes.filter(({ p }) => !p).length / nodes.length
  const points = known()
  if (points.length < 3 || lengthOf(points) < settings.shortest) return inPicture('unplaced')
  const course = smoothed(points)
  const line = straightened(course, 0.006)
  const error = Number((0.015 + 0.01 * middle(points.map((p) => gap(p, eyeOf(first))))).toFixed(3))
  const joins = [await joinOf(0), await joinOf(1)]
  const ends = (await Promise.all(
    ([0, 1] as const).map((side) =>
      endAt(scan, room, see, tips[side], side ? course : [...course].reverse(), joins[side]),
    ),
  )) as [End, End]
  const stretches = stretchesOf(nodes)
  const gaps = crossings.filter((c) => c.kind === 'gap')
  const kept = crossings.filter((c) => c.kind !== 'gap')
  if (gaps.length > settings.gaps) kept.push({ ...gaps[0], kind: 'faded' })
  else kept.push(...gaps)
  return {
    colour: found.colour,
    line,
    metres: lengthOf(line),
    frames: new Set(nodes.flatMap(({ shown }) => [...shown])).size,
    ends,
    branches: [],
    breaks: [],
    bridges: [],
    others: [],
    followed: {
      tracks,
      stretches,
      errorMetres: error,
      unplaced: Number(unplaced.toFixed(2)),
      pixels: Math.round(pixels),
      together,
      crossings: kept,
      agreed: !unplaced && !together && nodes.every(({ p, seen }) => p && apartViews(scan, seen)),
    },
  }
}

function bendOf(marks: Mark[]) {
  const [a, b] = [marks[Math.floor(0.04 * marks.length)], marks[Math.floor(0.96 * (marks.length - 1))]]
  const long = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const off = marks.map((m) => Math.abs((m.x - a.x) * (b.y - a.y) - (m.y - a.y) * (b.x - a.x)) / long)
  return off.sort((m, n) => m - n)[Math.floor(0.9 * (off.length - 1))]
}

function lookAt(image: Photograph, mark: Mark, own: Look & { metres: number }, f: Frame, p: XYZ): Look {
  const z = inPhotograph(f, p)?.z ?? 1
  const width = Math.max(2.4, (own.metres * f.intrinsics[0]) / z)
  const [here] = strandsNear(image, mark.x, mark.y, mark.angle, 4, { colour: own.colour, width })
  const { colour, picked = own.colour } = own
  return here && !offTint(here.colour, [picked])
    ? { colour: here.colour, width: here.width, picked }
    : { colour, width, picked }
}

const dash = ({ x, y, angle }: { x: number; y: number; angle: number }): [number, number][] =>
  [-8, 8].map((far) => [x + far * Math.cos(angle), y + far * Math.sin(angle)])

function severalIn(image: Photograph, marks: Mark[]) {
  const some = evenly(marks, 24)
  return some.filter((m) => strandsInside(image, m) > 1).length > Math.max(2, 0.25 * some.length)
}

async function betterView(
  scan: Scan,
  read: Photographs,
  see: (n: number) => Promise<Seen>,
  images: Map<number, Photograph>,
  pick: Pick,
  own: Look & { metres: number; mark: { x: number; y: number }; nodes: Node[]; pixels: number },
): Promise<Followed['better']> {
  const { x, y } = own.mark
  const f = scan.frames[pick.frame]
  const seen = await see(pick.frame)
  const [cx, cy] = [Math.round((x * f.width) / f.imageWidth), Math.round((y * f.height) / f.imageHeight)]
  const depths: number[] = []
  for (let v = cy - 4; v <= cy + 4; v++)
    for (let u = cx - 4; u <= cx + 4; u++)
      if (u >= 0 && v >= 0 && u < f.width && v < f.height && seen.z[v * f.width + u])
        depths.push(seen.z[v * f.width + u])
  const at = nearestNode(own.nodes, own.mark) ?? (depths.length > 5 ? placed(f, x, y, middle(depths)) : null)
  if (!at) return undefined
  const clear = (n: number, z: number) => Math.min(1.3, sharpness(scan, n)) ** 2 / z
  const least = clear(pick.frame, inPhotograph(f, at)?.z ?? 1)
  const views = scan.frames.flatMap((g, n) => {
    const q = inPhotograph(g, at)
    if (!q || n === pick.frame || !g.jpegBytes || g.imageWidth < settings.sharper * g.width) return []
    if (q.x < 150 || q.y < 150 || q.x > g.imageWidth - 150 || q.y > g.imageHeight - 150) return []
    const score = clear(n, q.z)
    return score > 0.8 * least ? [{ n, q, score }] : []
  })
  views.sort((a, b) => b.score - a.score || a.n - b.n)
  let looked = 0
  for (const { n, q } of views.slice(0, 16)) {
    if (looked >= settings.looks) break
    const g = scan.frames[n]
    if (!inSight(g, await see(n), at)) continue
    looked++
    const image = images.get(n) ?? (await read(g))
    const strand = pickStrand(image, q.x, q.y, 25)
    if (!strand || unlike(strand.found.colour, own.colour, 0.8) > settings.alike) continue
    if (offTint(strand.found.colour, [own.picked ?? own.colour])) continue
    const look = { colour: strand.found.colour, width: strand.found.width, picked: own.picked }
    const runs = [Math.PI, 0].map((turn) => runAlong(image, { ...strand, angle: strand.angle + turn }, look))
    const spots = [...[...runs[0].spots].reverse(), ...runs[1].spots]
    const long = spots.slice(1).reduce((sum, s, i) => sum + Math.hypot(s.x - spots[i].x, s.y - spots[i].y), 0)
    if (long < Math.max(100, settings.better * own.pixels)) continue
    if (bendOf(spots) < 0.8 + settings.straight * long) continue
    const pixel = toUpright(g, uprightTurn(scan, n), [strand.x, strand.y]).map(Math.round)
    return { frame: n, pixel: pixel as [number, number], pixels: Math.round(long) }
  }
  return undefined
}

function nearestNode(nodes: Node[], { x, y }: { x: number; y: number }): XYZ | null {
  let best: { p: XYZ; away: number } | null = null
  for (const { p, u, v } of nodes) {
    const away = Math.hypot(u - x, v - y)
    if (p && away < (best?.away ?? Infinity)) best = { p, away }
  }
  return best?.p ?? null
}

function pastEnd(f: Frame, end: XYZ, ahead: XYZ, s: Spot) {
  const [a, b] = [inPhotograph(f, end), inPhotograph(f, ahead)]
  if (!a || !b) return false
  const long = Math.hypot(b.x - a.x, b.y - a.y) || 1
  return (
    ((s.x - a.x) * (b.x - a.x) + (s.y - a.y) * (b.y - a.y)) / long > 2 ||
    Math.hypot(s.x - a.x, s.y - a.y) > 60
  )
}

function apartViews(scan: Scan, seen: Set<number>) {
  const eyes = [...seen].map((n) => eyeOf(scan.frames[n]))
  return eyes.some((a, i) => eyes.slice(i + 1).some((b) => gap(a, b) > settings.apart))
}

function inSight(f: Frame, seen: Seen, p: XYZ) {
  const q = depthPixel(f, p)
  if (!q) return false
  const [x, y] = [Math.round(q.x), Math.round(q.y)]
  if (x < 2 || y < 2 || x >= f.width - 2 || y >= f.height - 2) return false
  const z = seen.z[y * f.width + x]
  return z > 0 && Math.abs(z - q.z) < settings.near + 0.02 * q.z
}

function depthFrom(a: Frame, u: number, v: number, b: Frame, m: Mark) {
  const [from, to] = [eyeOf(a), eyeOf(b)]
  const ray = placed(a, u, v, 1).map((q, k) => q - from[k])
  const [nx, ny] = [-Math.sin(m.angle), Math.cos(m.angle)]
  const at = (off: number) => {
    const p = placed(b, m.x + off * nx, m.y + off * ny, 1)
    const q = placed(b, m.x + off * nx + 40 * Math.cos(m.angle), m.y + off * ny + 40 * Math.sin(m.angle), 1)
    const [d, e] = [p.map((c, k) => c - to[k]), q.map((c, k) => c - to[k])]
    const n = [d[1] * e[2] - d[2] * e[1], d[2] * e[0] - d[0] * e[2], d[0] * e[1] - d[1] * e[0]]
    const along = n[0] * ray[0] + n[1] * ray[1] + n[2] * ray[2]
    return (n[0] * (to[0] - from[0]) + n[1] * (to[1] - from[1]) + n[2] * (to[2] - from[2])) / along
  }
  const [z, near, far] = [at(0), at(-settings.slip), at(settings.slip)]
  if (!(z > 0.15 && near > 0 && far > 0) || Math.abs(near - far) > 0.12 * z) return null
  return z
}

async function lift(
  scan: Scan,
  nodes: Node[],
  images: Map<number, Photograph>,
  see: (n: number) => Promise<Seen>,
  own: Look & { metres: number },
) {
  for (const [from, to] of windowsOf(nodes)) {
    const some = nodes.slice(from, to)
    const loose = some.filter((n) => n.z !== null && !n.lifted && n.seen.size === 1 && n.missed.size > 0)
    if (loose.length < Math.max(settings.least, 0.6 * some.length)) continue
    const { frame } = loose[0]
    const a = scan.frames[frame]
    const held = loose.filter((n) => n.frame === frame)
    if (held.length < settings.least) continue
    const deep = middle(held.map((n) => n.z as number))
    const others = [...images.keys()]
      .filter((n) => {
        const far = gap(eyeOf(scan.frames[n]), eyeOf(a))
        return n !== frame && far > 0.08 && far < 0.8
      })
      .slice(0, 6)
    const tested: { share: number; votes: Set<number>; at: XYZ[] }[] = []
    for (const n of others) {
      const b = scan.frames[n]
      const image = images.get(n) as Photograph
      const seen = await see(n)
      const base = gap(eyeOf(b), eyeOf(a))
      const step = (settings.shift * deep) / (a.intrinsics[0] * base)
      for (let inverse = 1; inverse < 1 / settings.nearest; inverse += step) {
        const guess = held.map((q) => placed(a, q.u, q.v, (q.z as number) / inverse))
        const match = matchIn(image, b, seen, guess, own, settings.shift)
        if (!match || match.share < 0.75) continue
        const at = match.marks.flatMap((m, i) => {
          const z = m && depthFrom(a, held[i].u, held[i].v, b, m)
          return z ? [placed(a, held[i].u, held[i].v, z)] : []
        })
        if (at.length < settings.least) continue
        const depths = at.map((p) => inPhotograph(a, p)?.z ?? 0)
        const usual = middle(depths)
        if (
          usual > deep * 1.03 ||
          depths.filter((z) => Math.abs(z - usual) < 0.12 * usual).length < 0.7 * depths.length
        )
          continue
        const same = tested.find(
          (t) => Math.abs((inPhotograph(a, t.at[0])?.z ?? 0) - usual) < 0.04 * usual + 0.015,
        )
        if (same) {
          same.votes.add(n)
          if (match.share > same.share) Object.assign(same, { share: match.share, at })
        } else tested.push({ share: match.share, votes: new Set([n]), at })
      }
    }
    tested.sort((x, y) => y.votes.size - x.votes.size || y.share - x.share)
    const [best, second] = tested
    if (!best || best.votes.size < 2 || (second && second.votes.size === best.votes.size)) continue
    const depth = middle(best.at.map((p) => inPhotograph(a, p)?.z ?? 0))
    for (const q of held) {
      const near = best.at
        .map((p) => inPhotograph(a, p))
        .flatMap((p) => (p ? [{ z: p.z, away: Math.hypot(p.x - q.u, p.y - q.v) }] : []))
        .sort((x, y) => x.away - y.away)
        .slice(0, 5)
      q.p = placed(a, q.u, q.v, near.length ? middle(near.map((n) => n.z)) : depth)
      q.lifted = true
      for (const n of best.votes) {
        q.seen.add(n)
        q.shown.add(n)
      }
      q.missed.clear()
    }
  }
}

async function choose(
  scan: Scan,
  see: (n: number) => Promise<Seen>,
  points: XYZ[],
  must: XYZ[],
  taken: Map<number, Photograph>,
  from: number,
  least = 0.75,
) {
  const eye = eyeOf(scan.frames[from])
  const views = scan.frames.flatMap((f, n) => {
    if (taken.has(n) || !f.jpegBytes || f.imageWidth < settings.sharper * f.width) return []
    const inside = (p: XYZ, margin: number) => {
      const q = inPhotograph(f, p)
      const ok =
        q &&
        q.x > margin &&
        q.y > margin &&
        q.x < f.imageWidth - margin &&
        q.y < f.imageHeight - margin &&
        q.z < 3
      return ok ? q : null
    }
    if (must.some((p) => !inside(p, 40))) return []
    const shown = points.flatMap((p) => inside(p, 20) ?? [])
    if (shown.length < least * points.length || shown.length < settings.least) return []
    const away = middle(shown.map((q) => q.z))
    const moved = Math.min(1, gap(eyeOf(f), eye) / 0.25)
    const score =
      (shown.length / points.length) *
      (0.4 + 0.6 * moved) *
      Math.min(1.3, 1 / away) *
      Math.min(1.2, sharpness(scan, n)) ** 2
    return [{ n, score }]
  })
  views.sort((a, b) => b.score - a.score || a.n - b.n)
  const kept: number[] = []
  for (const { n } of views.slice(0, 14)) {
    const f = scan.frames[n]
    const seen = await see(n)
    const clear = points.filter((p) => {
      const q = depthPixel(f, p)
      if (!q) return false
      const [x, y] = [Math.round(q.x), Math.round(q.y)]
      if (x < 0 || y < 0 || x >= f.width || y >= f.height) return false
      const z = seen.z[y * f.width + x]
      return z > 0 && Math.abs(z - q.z) < settings.near + 0.02 * q.z
    })
    if (clear.length >= least * 0.8 * points.length && clear.length >= settings.least) kept.push(n)
    if (kept.length >= settings.tries) break
  }
  return kept
}

function smoothed(points: XYZ[]) {
  const wide = 4
  const mean = points.map((_, i) => {
    const reach = Math.min(wide, i, points.length - 1 - i)
    const some = points.slice(i - reach, i + reach + 1)
    return [0, 1, 2].map((k) => some.reduce((sum, p) => sum + p[k], 0) / some.length) as XYZ
  })
  return mean
}

function stretchesOf(nodes: Node[]): Followed['stretches'] {
  const out: Followed['stretches'] = []
  let last: XYZ | null = null
  const rank = (n: number) => Math.min(3, n)
  for (const { p, shown } of nodes) {
    if (!p) continue
    const open = out[out.length - 1]
    if (open && last) {
      open.metres += gap(last, p)
      open.to = p
    }
    if (!open || (rank(open.photographs) !== rank(shown.size) && open.metres > 0.08))
      out.push({ from: p, to: p, metres: 0, photographs: shown.size })
    else open.photographs = Math.min(open.photographs, shown.size)
    last = p
  }
  return out.filter((s) => s.metres > 0.01)
}

export const stopWords = (stop: Stop) =>
  ({
    border: 'It leaves the edge of the photograph.',
    ended: 'It stops in plain view. It may be a loose end or a plug, or go into something.',
    faded: 'It gets too faint, too blurred or too much like what is behind it to follow further.',
    'look-alike':
      'Another strand that looks the same meets it or runs against it, so which way it goes is not clear.',
    together:
      'Something that looks the same runs against it here, another cable or an edge, so which one it is from here on is not clear.',
    changed:
      'Its colour or what is beside it changes here. What goes on from here looks like an edge and not this cable, so this is where the cable was last seen.',
    'too long': 'It turns back on itself, so Kumo stopped there.',
  })[stop]

async function endInPicture(
  scan: Scan,
  room: Room,
  see: (n: number) => Promise<Seen>,
  { stop, frame, mark }: Tip,
): Promise<End> {
  const f = scan.frames[frame]
  const seen = await see(frame)
  const [gx, gy] = [(mark.x * f.width) / f.imageWidth, (mark.y * f.height) / f.imageHeight]
  const views = { contact: 0, hidden: 0, open: 1, edge: 0 }
  const base = { at: null, thing: null, hiddenBy: null, photograph: shotOf(scan, frame, gx, gy), views }
  if (stop === 'border')
    return { ...base, state: 'lost', views: { ...views, open: 0, edge: 1 }, why: stopWords(stop) }
  const lost: End = { ...base, state: 'lost', why: stopWords(stop) }
  if (stop !== 'ended' && stop !== 'faded' && stop !== 'changed') return lost
  const [dx, dy] = [Math.cos(mark.angle), Math.sin(mark.angle)]
  const cellAt = (along: number, side: number) => {
    const [u, v] = [Math.round(gx + along * dx - side * dy), Math.round(gy + along * dy + side * dx)]
    const z = u < 0 || v < 0 || u >= f.width || v >= f.height ? 0 : seen.z[v * f.width + u]
    if (!z) return []
    return [
      { z, owner: room.whose(placed(f, (u * f.imageWidth) / f.width, (v * f.imageHeight) / f.height, z)) },
    ]
  }
  const beside = [-2, -3].flatMap((along) => [-3, -2, 2, 3].flatMap((side) => cellAt(along, side)))
  const ahead = [1, 2, 3, 4].flatMap((along) => cellAt(along, 0))
  const behind = beside.length > 3 ? middle(beside.map((c) => c.z)) : null
  const nearer = ahead.filter((c) => behind !== null && c.z < behind - settings.hides - 0.02 * behind)
  const fresh = ahead.filter((c) => c.owner >= 0 && !beside.some((b) => b.owner === c.owner))
  const by = nearer.length > 1 ? nearer[0].owner : fresh.length > 1 ? fresh[0].owner : -1
  if (nearer.length < 2 && by < 0) return lost
  const begins = room.name(by)
  const what = begins ?? 'something Kumo did not list'
  return {
    ...base,
    state: nearer.length > 1 ? 'disappears' : 'lost',
    hiddenBy: nearer.length > 1 ? begins : null,
    begins: what,
    why: `In the photograph it stops where ${what} begins. It may go behind it, end at it or only pass near it: without its own distance Kumo cannot tell.`,
  }
}

async function endAt(
  scan: Scan,
  room: Room,
  see: (n: number) => Promise<Seen>,
  tip: Tip,
  course: XYZ[],
  { shown, short, clear }: Join,
): Promise<End> {
  const { stop, frame, mark } = tip
  const f = scan.frames[frame]
  const seen = await see(frame)
  const end = course[course.length - 1]
  const back = course[Math.max(0, course.length - 6)]
  const long = gap(end, back) || 1
  const way = end.map((v, k) => (v - back[k]) / long) as XYZ
  const shot = shotOf(scan, frame, (mark.x * f.width) / f.imageWidth, (mark.y * f.height) / f.imageHeight)
  const views = { contact: 0, hidden: 0, open: 0, edge: 0 }
  const base = { at: end, thing: null, hiddenBy: null, photograph: shot, views }
  const near = room.name(room.near(end))
  const lost = (why: string): End => ({ ...base, state: 'lost', why, ...(near ? { near } : {}) })
  if (stop === 'border') {
    views.edge = 1
    return lost(`${stopWords(stop)} No other photograph Kumo tried carries it on.`)
  }
  views.open = 1
  if (stop !== 'ended' && stop !== 'faded' && stop !== 'changed') return lost(stopWords(stop))
  const own = depthPixel(f, end)?.z ?? 0
  const cells = [1, 2, 3, 4].map((k) => {
    const [gx, gy] = [
      Math.round((mark.x * f.width) / f.imageWidth + k * Math.cos(mark.angle)),
      Math.round((mark.y * f.height) / f.imageHeight + k * Math.sin(mark.angle)),
    ]
    if (gx < 0 || gy < 0 || gx >= f.width || gy >= f.height) return null
    const z = seen.z[gy * f.width + gx]
    if (!z) return null
    const at = placed(f, (gx * f.imageWidth) / f.width, (gy * f.imageHeight) / f.height, z)
    return { z, owner: room.whose(at) }
  })
  const before = spaced(course, 0.02)
    .filter((q) => gap(q, end) > 0.05)
    .slice(-6)
  const lies = (k: number) => before.filter((q) => room.touches(k, q)).length >= 3
  const reach = settings.meets + 0.008 * own
  const owners = [...new Set(cells.flatMap((c) => (c && c.owner >= 0 ? [c.owner] : [])))]
  const touching = owners.find((k) => {
    const to = room.furniture(k) ? null : room.nearest(k, end)
    return to && gap(to, end) <= reach
  })
  const hiding = cells.filter((c) => c && c.z < own - settings.hides - 0.01 * own)
  if (touching === undefined && hiding.length >= 2) {
    views.hidden = 1
    views.open = 0
    const by = room.name(hiding[0]?.owner ?? -1)
    return {
      ...base,
      state: 'disappears',
      hiddenBy: by,
      why: `In photograph ${frame} it goes out of sight behind ${by ?? 'something Kumo did not list'}. Another photograph may show where it goes from there.`,
    }
  }
  if (touching === undefined) return lost(stopWords(stop))
  const thing = touching
  if (short)
    return lost(
      `It stops about ${Math.max(3, Math.round(1000 * short))} mm short of ${room.name(thing)}: a photograph shows what is behind them between the two. It may be a loose end.`,
    )
  views.contact = shown
  views.open = 0
  const whose = room.name(thing)
  const join = lies(thing)
    ? 'lies on it'
    : room.meets(thing, end, way) && shown > 1 && clear
      ? 'ends at its side'
      : 'unclear'
  return {
    ...base,
    state: 'contact seen',
    join,
    thing: whose,
    why:
      join === 'ends at its side'
        ? `${shown} photographs show it end at the side of ${whose}, with nothing in front of the join.`
        : join === 'lies on it'
          ? `It lies on ${whose} and stops there. That is touching, not being plugged in.`
          : clear
            ? `It touches ${whose}, but Kumo cannot see that it ends at its side, so it may only lie against it.`
            : `It seems to end at ${whose}, but no photograph shows the join from the side, so it may stop just short of it.`,
  }
}
