import { type Frame, type Scan, transform, view, type XYZ } from './capture.ts'
import { Refusal } from './select.ts'
import { type Pixel, toStored, toUpright, uprightSize, uprightTurn } from './upright.ts'

export const axes = ['line', 'up', 'level'] as const
export type Along = (typeof axes)[number]
export type PickAt = { frame: number; x: number; y: number }

export const limits = {
  windowCells: 1,
  surfaceGapMetres: 0.05,
  surfaceGapFraction: 0.03,
  depthSigmaMetres: 0.005,
  depthSigmaPerMetre: 0.004,
  confidenceFactor: [4, 2, 1],
  pickSigmaPerImageWidth: 1 / 480,
  floorSigmaMetres: 0.005,
  scaleSigmaFraction: 0.01,
  tiltSigmaRadians: 0.005,
  depthBiasSigmaMetres: 0.01,
  driftMetresPerSecond: 0.02,
  driftCapMetres: 0.03,
  coverageFactor: 2,
  farMetres: 4,
  viewMoveMetres: 0.25,
  viewTurnDegrees: 15,
  pickMagnificationCap: 4,
  disagreeMetres: 0.03,
  disagreeFraction: 0.03,
  otherViews: 6,
  levelHeightGapMetres: 0.08,
  otherViewSpreadMetres: 0.15,
}

type Sample = { depth: number; confidence: number; under: boolean }
type End = PickAt & {
  time: number
  stored: Pixel
  depth: number
  level: number
  samples: number
  spread: number
  edge: boolean
  weak: boolean
  behind?: number
  behindWorld?: XYZ
  world: XYZ
  ray: XYZ
  sigmaDepth: number
  sigmaPixel: number
}

const round = (v: number) => Math.round(v * 10000) / 10000
const length = (metres: number) => ({ metres: round(metres), inches: round(metres / 0.0254) })
const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const axis = (f: Frame, column: number): XYZ => [
  f.pose[4 * column],
  f.pose[4 * column + 1],
  f.pose[4 * column + 2],
]
const position = (f: Frame) => axis(f, 3)
const mean = (values: number[]) => values.reduce((n, v) => n + v, 0) / values.length
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const half = sorted.length >> 1
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

async function neighbourhood(scan: Scan, f: Frame, [sx, sy]: Pixel) {
  const gx = (sx * f.width) / f.imageWidth,
    gy = (sy * f.height) / f.imageHeight
  const cx = Math.min(f.width - 1, Math.max(0, Math.round(gx))),
    cy = Math.min(f.height - 1, Math.max(0, Math.round(gy)))
  const r = limits.windowCells
  const x0 = Math.max(0, cx - r),
    count = Math.min(f.width - 1, cx + r) - x0 + 1
  const samples: Sample[] = []
  for (let y = Math.max(0, cy - r); y <= Math.min(f.height - 1, cy + r); y++) {
    const at = y * f.width + x0
    const depth = view(await scan.source.bytes(f.offset + 4 * at, 4 * count))
    const confidence = await scan.source.bytes(f.offset + 4 * f.width * f.height + at, count)
    for (let i = 0; i < count; i++) {
      const d = depth.getFloat32(4 * i, true)
      if (Number.isFinite(d) && d > 0 && confidence[i] <= 2)
        samples.push({ depth: d, confidence: confidence[i], under: x0 + i === cx && y === cy })
    }
  }
  return samples
}

function surfaceGap(depth: number) {
  return Math.max(limits.surfaceGapMetres, limits.surfaceGapFraction * depth)
}

function surfaces(samples: Sample[]) {
  const sorted = [...samples].sort((a, b) => a.depth - b.depth)
  const groups: Sample[][] = []
  for (const sample of sorted) {
    const group = groups.at(-1)
    const last = group?.at(-1)?.depth ?? 0
    if (group && sample.depth - last <= surfaceGap(last)) group.push(sample)
    else groups.push([sample])
  }
  return groups
}

export function picturePixel(scan: Scan, at: PickAt, name: string) {
  const f = scan.frames[at.frame]
  if (!f)
    throw new Refusal(
      'frame_out_of_range',
      `${name}: there is no frame ${at.frame}. This scan has frames 0 to ${scan.frames.length - 1}.`,
      'request',
    )
  const turn = uprightTurn(scan, at.frame)
  const [width, height] = uprightSize(f, turn)
  if (at.x < 0 || at.y < 0 || at.x >= width || at.y >= height)
    throw new Refusal(
      'outside_image',
      `${name}: pixel ${at.x},${at.y} is outside the ${width}×${height} upright picture of frame ${at.frame}.`,
      'request',
      { pick: at, width, height },
    )
  const stored = toStored(f, turn, [at.x, at.y])
  return { f, stored }
}

export async function pickEnd(scan: Scan, at: PickAt, name: string): Promise<End> {
  const { f, stored } = picturePixel(scan, at, name)
  const samples = await neighbourhood(scan, f, stored)
  if (!samples.length)
    throw new Refusal(
      'missing_depth',
      `${name}: there is no usable depth at pixel ${at.x},${at.y} of frame ${at.frame}. Pick a nearby point or another frame.`,
      'unavailable',
      { pick: at },
    )
  const trusted = samples.filter((s) => s.confidence > 0)
  const groups = surfaces(trusted.length ? trusted : samples)
  const near = groups[0]
  const depth = median(near.map((s) => s.depth))
  const level = Math.floor(median(near.map((s) => s.confidence)))
  const deepest = near[near.length - 1].depth
  const spread = deepest - near[0].depth
  const under = samples.find((s) => s.under)
  const behind = under && under.depth - deepest > surfaceGap(deepest) ? under.depth : undefined
  const [fx, fy, cx, cy] = f.intrinsics
  const worldAt = (d: number) =>
    transform(f.pose, ((stored[0] - cx) * d) / fx, ((cy - stored[1]) * d) / fy, -d)
  const world = worldAt(depth)
  const sensor =
    (limits.depthSigmaMetres + limits.depthSigmaPerMetre * depth) * limits.confidenceFactor[level]
  return {
    ...at,
    time: f.time,
    stored,
    depth,
    level,
    samples: near.length,
    spread,
    edge: groups.length > 1,
    weak: groups.length > 1 && near.length < 3,
    behind,
    behindWorld: behind === undefined ? undefined : worldAt(behind),
    world,
    ray: minus(world, position(f)).map((v) => v / depth) as XYZ,
    sigmaDepth: Math.hypot(sensor, spread / 4),
    sigmaPixel: Math.max(1, f.imageWidth * limits.pickSigmaPerImageWidth),
  }
}

function separation(a: XYZ, b: XYZ) {
  const delta = minus(b, a)
  return {
    line: Math.hypot(...delta),
    up: Math.abs(delta[1]),
    level: Math.hypot(delta[0], delta[2]),
  }
}

function direction(a: XYZ, b: XYZ, along: Along): XYZ {
  if (along === 'up') return [0, 1, 0]
  const delta = minus(b, a)
  if (along === 'level') delta[1] = 0
  const size = Math.hypot(...delta)
  return size > 1e-6 ? (delta.map((v) => v / size) as XYZ) : [0, 1, 0]
}

export function endVariance(scan: Scan, end: End, n: XYZ) {
  const f = scan.frames[end.frame]
  const [fx, fy] = f.intrinsics
  const right = axis(f, 0),
    up = axis(f, 1),
    forward = -dot(axis(f, 2), n)
  const speed = Math.hypot(
    fx * (dot(right, n) - dot(right, end.ray) * forward),
    fy * (dot(up, n) - dot(up, end.ray) * forward),
  )
  const slowest = fx / limits.pickMagnificationCap
  const metresPerPixel = end.depth / Math.max(speed, slowest)
  return {
    endOn: speed < slowest,
    depth: (end.sigmaDepth * dot(end.ray, n)) ** 2,
    pick: (end.sigmaPixel * metresPerPixel) ** 2,
  }
}

function otherLengths(a: End, b: End, along: Along) {
  const [, ...others] = [a.world, a.behindWorld].flatMap((first) =>
    [b.world, b.behindWorld].flatMap((second) => (first && second ? [separation(first, second)[along]] : [])),
  )
  return others
}

export function sharedSigma(a: End, b: End, along: Along) {
  const distances = separation(a.world, b.world)
  const n = direction(a.world, b.world, along)
  const tilted = along === 'up' ? distances.level : along === 'level' ? distances.up : 0
  return {
    floor: limits.floorSigmaMetres,
    scale: limits.scaleSigmaFraction * distances[along],
    tilt: limits.tiltSigmaRadians * tilted,
    depthBias: limits.depthBiasSigmaMetres * Math.abs(dot(minus(b.ray, a.ray), n)),
    drift:
      a.frame === b.frame
        ? 0
        : Math.min(limits.driftCapMetres, limits.driftMetresPerSecond * Math.abs(b.time - a.time)),
  }
}

function sameView(a: Frame, b: Frame) {
  const turned = Math.acos(Math.min(1, Math.max(-1, dot(axis(a, 2), axis(b, 2)))))
  return (
    Math.hypot(...minus(position(a), position(b))) < limits.viewMoveMetres &&
    turned < (limits.viewTurnDegrees * Math.PI) / 180
  )
}

function viewCount(scan: Scan, ends: PickAt[]) {
  const views: Frame[] = []
  for (const index of ends.map((e) => e.frame).sort((a, b) => a - b)) {
    const f = scan.frames[index]
    if (!views.some((other) => sameView(other, f))) views.push(f)
  }
  return views.length
}

async function sighting(scan: Scan, index: number, point: XYZ) {
  const f = scan.frames[index]
  const delta = minus(point, position(f))
  const z = -dot(delta, axis(f, 2))
  if (z <= 0.2) return null
  const [fx, fy, cx, cy] = f.intrinsics
  const sx = Math.round(cx + (dot(delta, axis(f, 0)) * fx) / z),
    sy = Math.round(cy - (dot(delta, axis(f, 1)) * fy) / z)
  const mx = f.imageWidth * 0.02,
    my = f.imageHeight * 0.02
  if (sx < mx || sy < my || sx > f.imageWidth - 1 - mx || sy > f.imageHeight - 1 - my) return null
  const tolerance = surfaceGap(z)
  const samples = await neighbourhood(scan, f, [sx, sy])
  const agrees = samples.some((s) => s.under && s.confidence > 0 && Math.abs(s.depth - z) <= tolerance)
  if (!agrees || samples.some((s) => z - s.depth > tolerance)) return null
  const [x, y] = toUpright(f, uprightTurn(scan, index), [sx, sy])
  return { x, y }
}

async function otherViews(scan: Scan, points: [XYZ, XYZ], pairs: [End, End][], views: number) {
  const used = [...new Set(pairs.flat().map((e) => e.frame))]
  const first = pairs.map(([a]) => a)
  const second = pairs.map(([, b]) => b)
  const candidates = []
  for (let frame = 0; frame < scan.frames.length; frame++) {
    if (used.includes(frame)) continue
    const a = await sighting(scan, frame, points[0]),
      b = await sighting(scan, frame, points[1])
    if (!a && !b) continue
    const addsView =
      !!a &&
      !!b &&
      Math.min(viewCount(scan, [...first, { frame, ...a }]), viewCount(scan, [...second, { frame, ...b }])) >
        views
    candidates.push({
      frame,
      time: round(scan.frames[frame].time),
      shows: a && b ? 'both' : a ? 'a' : 'b',
      addsView,
      a,
      b,
    })
  }
  const taken = used.map((i) => scan.frames[i])
  const covered = [0, 0]
  const chosen: typeof candidates = []
  while (chosen.length < limits.otherViews) {
    let best: (typeof candidates)[number] | null = null,
      score = 0
    for (const c of candidates) {
      const f = scan.frames[c.frame]
      const spread = Math.min(
        ...taken.map(
          (other) =>
            Math.hypot(...minus(position(f), position(other))) +
            Math.hypot(...minus(axis(f, 2), axis(other, 2))),
        ),
      )
      if (spread < limits.otherViewSpreadMetres) continue
      const seen = (c.a ? 1 / (1 + covered[0]) : 0) + (c.b ? 1 / (1 + covered[1]) : 0)
      const value = (c.addsView ? 4 : c.a && c.b ? 2 : 0) + seen * Math.min(1.5, spread)
      if (value > score) {
        best = c
        score = value
      }
    }
    if (!best) break
    chosen.push(best)
    taken.push(scan.frames[best.frame])
    if (best.a) covered[0]++
    if (best.b) covered[1]++
  }
  return chosen
}

function describeEnd(end: End) {
  return {
    frame: end.frame,
    time: round(end.time),
    x: end.x,
    y: end.y,
    stored: end.stored,
    depthMetres: round(end.depth),
    confidence: end.level,
    samples: end.samples,
    spreadMetres: round(end.spread),
    edge: end.edge,
    ...(end.edge ? { edgeReason: 'Multiple depths nearby. The nearer surface was used.' } : {}),
    ...(end.behind === undefined ? {} : { behindMetres: round(end.behind) }),
    world: end.world.map(round),
  }
}

export function samePick(a: PickAt, b: PickAt) {
  return a.frame === b.frame && a.x === b.x && a.y === b.y
}

function fits(low: number, high: number, metres: number) {
  return low > metres ? 'yes' : high < metres ? 'no' : 'too_close'
}

export async function measureSize(
  scan: Scan,
  { a, b, along, fit }: { a: PickAt[]; b: PickAt[]; along: Along; fit?: number },
) {
  const pairs: [End, End][] = []
  for (const [i, first] of a.entries()) {
    const second = b[i]
    if (samePick(first, second))
      throw new Refusal(
        'identical_ends',
        `Pair ${i + 1}: both ends are the same pixel. Pick the two opposite ends of the object.`,
        'request',
        { pick: first },
      )
    const repeated = a
      .slice(0, i)
      .findIndex(
        (other, j) =>
          (samePick(other, first) && samePick(b[j], second)) ||
          (samePick(other, second) && samePick(b[j], first)),
      )
    if (repeated >= 0)
      throw new Refusal(
        'duplicate_pick',
        `Pair ${i + 1} repeats pair ${repeated + 1}. A repeated pick adds no evidence, so give each pair once.`,
        'request',
        { pair: i + 1, repeats: repeated + 1 },
      )
    pairs.push([await pickEnd(scan, first, `--a ${i + 1}`), await pickEnd(scan, second, `--b ${i + 1}`)])
  }
  const distances = pairs.map(([p, q]) => separation(p.world, q.world))
  const values = distances.map((d) => d[along])
  const value = median(values)
  const views = Math.min(
    viewCount(
      scan,
      pairs.map((p) => p[0]),
    ),
    viewCount(
      scan,
      pairs.map((p) => p[1]),
    ),
  )
  const shared = pairs.map(([p, q]) => sharedSigma(p, q, along))
  const sharedVariance = mean(shared.map((s) => Object.values(s).reduce((n, v) => n + v * v, 0)))
  const perPair = pairs.map(([p, q]) => {
    const n = direction(p.world, q.world, along)
    const first = endVariance(scan, p, n),
      second = endVariance(scan, q, n)
    return {
      depth: first.depth + second.depth,
      pick: first.pick + second.pick,
      endOn: first.endOn || second.endOn,
    }
  })
  const endsVariance = mean(perPair.map((v) => v.depth)) / views + mean(perPair.map((v) => v.pick))
  const centre = mean(values)
  const picksVariance =
    values.length > 1 ? values.reduce((n, v) => n + (v - centre) ** 2, 0) / (values.length - 1) : 0
  const plusMinus = limits.coverageFactor * Math.sqrt(sharedVariance + endsVariance + picksVariance)
  const others = pairs.flatMap(([p, q]) => otherLengths(p, q, along))
  const low = Math.max(0, Math.min(value, ...others) - plusMinus),
    high = Math.max(value, ...others) + plusMinus
  const widened = others.some((other) => round(other) !== round(value))
  const ends = pairs.flat()
  const reasons: string[] = []
  if (views < 2) reasons.push('single view')
  if (along === 'level') {
    for (const [i, distance] of distances.entries()) {
      if (distance.up > limits.levelHeightGapMetres)
        reasons.push(
          `Pair ${i + 1}: ends differ in height by ${round(distance.up)} m. Check both marks are on the same level surface.`,
        )
    }
  }
  if (ends.some((e) => e.level === 0)) reasons.push('low depth confidence')
  if (
    Math.max(...values) - Math.min(...values) >
    Math.max(limits.disagreeMetres, limits.disagreeFraction * value)
  )
    reasons.push('picks disagree')
  if (ends.some((e) => e.weak)) reasons.push('edge depth ambiguous')
  const onEdge = pairs.flatMap(([p, q], i) => [
    ...(p.behind === undefined ? [] : [`--a ${i + 1}`]),
    ...(q.behind === undefined ? [] : [`--b ${i + 1}`]),
  ])
  if (onEdge.length)
    reasons.push(
      `${onEdge.join(' and ')} on an edge between two surfaces: step just inside the object, no further than needed`,
    )
  if (perPair.some((v) => v.endOn)) reasons.push('seen nearly end-on, so use a picture that faces the object')
  if (ends.some((e) => e.depth > limits.farMetres)) reasons.push('far from the camera')
  const centreOf = (side: 0 | 1) => [0, 1, 2].map((i) => mean(pairs.map((p) => p[side].world[i]))) as XYZ
  return {
    along,
    ...length(value),
    range: {
      low: round(low),
      high: round(high),
      ...(widened ? {} : { plusMinus: round(plusMinus) }),
      inches: {
        low: length(low).inches,
        high: length(high).inches,
        ...(widened ? {} : { plusMinus: length(plusMinus).inches }),
      },
      coverage: 0.95,
    },
    distances: Object.fromEntries(axes.map((name) => [name, length(median(distances.map((d) => d[name])))])),
    ...(fit === undefined
      ? {}
      : {
          fit: {
            ...length(fit),
            answer: fits(low, high, fit),
            clearance: {
              ...length(value - fit),
              low: round(low - fit),
              high: round(high - fit),
            },
          },
        }),
    confidence: reasons.length ? 'low' : 'good',
    reasons,
    views,
    uncertainty: {
      sharedSigmaMetres: round(Math.sqrt(sharedVariance)),
      endsSigmaMetres: round(Math.sqrt(endsVariance)),
      picksSigmaMetres: round(Math.sqrt(picksVariance)),
    },
    picks: pairs.map(([p, q], i) => ({
      a: describeEnd(p),
      b: describeEnd(q),
      line: round(distances[i].line),
      up: round(distances[i].up),
      level: round(distances[i].level),
    })),
    otherViews: await otherViews(scan, [centreOf(0), centreOf(1)], pairs, views),
  }
}
