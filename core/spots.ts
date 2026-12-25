import type { Scan, XYZ } from './capture.ts'
import { move, turned } from './places.ts'
import { Refusal } from './select.ts'
import { type PickAt, pickEnd } from './size.ts'

export type Landmark = { earlier: PickAt; later: PickAt; name?: string }
export type SpotFit = {
  toEarlier: number[]
  yawDegrees: number
  uncertaintyMetres: number
  uncertaintyDegrees: number
  pivot: XYZ
  pairs: { pair: number; name?: string; offMetres: number }[]
  medianMetres: number
  worstMetres: number
}

export const spotLimits = {
  least: 3,
  most: 12,
  apart: 0.8,
  offLine: 0.25,
  agree: 0.1,
  pickShare: 0.01,
  trust: 6,
}

type Read = { p: XYZ; q: XYZ; sigma: number }

const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)

const apart = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const level = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[2] - b[2])
const mean = (points: XYZ[]) =>
  [0, 1, 2].map((k) => points.reduce((sum, p) => sum + p[k], 0) / points.length) as XYZ

const calledPair = ({ name }: Landmark, i: number) => `pair ${i + 1}${name ? ` (${name})` : ''}`

export function readLandmarks(value: unknown): Landmark[] {
  const bad = () =>
    refuse(
      'invalid_landmarks',
      `Give ${spotLimits.least} to ${spotLimits.most} landmarks, each as {"earlier": {"frame", "x", "y"}, "later": {"frame", "x", "y"}} in whole upright picture pixels.`,
    )
  if (!Array.isArray(value) || value.length > spotLimits.most) throw bad()
  const pick = (at: unknown): PickAt => {
    const { frame, x, y } = (at ?? {}) as Record<string, unknown>
    if (![frame, x, y].every((v) => Number.isInteger(v) && (v as number) >= 0)) throw bad()
    return { frame: frame as number, x: x as number, y: y as number }
  }
  const pairs = value.map((v) => {
    const { earlier, later, name } = (v ?? {}) as Record<string, unknown>
    if (name !== undefined && (typeof name !== 'string' || name.length > 80)) throw bad()
    return { earlier: pick(earlier), later: pick(later), ...(name ? { name: name as string } : {}) }
  })
  if (pairs.length < spotLimits.least)
    throw refuse(
      'too_few_landmarks',
      `Give at least ${spotLimits.least} landmarks. Four or more let Kumo name a wrong one.`,
    )
  return pairs
}

async function read(earlier: Scan, later: Scan, pairs: Landmark[]) {
  const out: Read[] = []
  for (const [i, pair] of pairs.entries()) {
    const name = calledPair(pair, i).replace(/^p/, 'P')
    const [a, b] = [
      await pickEnd(earlier, pair.earlier, `${name}, earlier recording`),
      await pickEnd(later, pair.later, `${name}, later recording`),
    ]
    const doubt = [
      { end: a, scan: earlier },
      { end: b, scan: later },
    ].map(({ end, scan }) => {
      const f = scan.frames[end.frame]
      const pick = (spotLimits.pickShare * f.imageWidth * end.depth) / f.intrinsics[0]
      return Math.hypot(pick, end.sigmaDepth)
    })
    out.push({ p: a.world, q: b.world, sigma: Math.hypot(...doubt) })
  }
  return out
}

function fit(pairs: Read[]) {
  const [p0, q0] = [mean(pairs.map(({ p }) => p)), mean(pairs.map(({ q }) => q))]
  let [across, along] = [0, 0]
  for (const { p, q } of pairs) {
    const [px, pz, qx, qz] = [p[0] - p0[0], p[2] - p0[2], q[0] - q0[0], q[2] - q0[2]]
    across += px * qz - pz * qx
    along += px * qx + pz * qz
  }
  const yaw = (Math.atan2(across, along) * 180) / Math.PI
  const at = move(turned(yaw, [0, 0, 0]), q0)
  const transform = turned(
    yaw,
    p0.map((v, k) => v - at[k]),
  )
  return { yaw, transform, pivot: p0 }
}

const offIn = (transform: number[], { p, q }: Read) => apart(p, move(transform, q) as XYZ)
const allowed = ({ sigma }: Read) => Math.min(2 * spotLimits.agree, Math.max(spotLimits.agree, 3 * sigma))

function agreeing(pairs: Read[]) {
  let best: { inside: number[]; off: number } = { inside: [], off: Infinity }
  for (let i = 0; i < pairs.length; i++)
    for (let j = i + 1; j < pairs.length; j++) {
      if (level(pairs[i].p, pairs[j].p) < 0.3 || level(pairs[i].q, pairs[j].q) < 0.3) continue
      let inside = [i, j]
      let transform = fit([pairs[i], pairs[j]]).transform
      for (let round = 0; round < 3; round++) {
        inside = pairs.flatMap((pair, n) => (offIn(transform, pair) <= allowed(pair) ? [n] : []))
        if (inside.length < 2) break
        transform = fit(inside.map((n) => pairs[n])).transform
      }
      const off = inside.reduce((sum, n) => sum + offIn(transform, pairs[n]), 0) / (inside.length || 1)
      if (inside.length > best.inside.length || (inside.length === best.inside.length && off < best.off))
        best = { inside, off }
    }
  return best.inside
}

function requireSpread(points: XYZ[]) {
  let far: [XYZ, XYZ] = [points[0], points[0]]
  let widest = 0
  for (const a of points)
    for (const b of points) {
      widest = Math.max(widest, level(a, b))
      if (apart(a, b) > apart(...far)) far = [a, b]
    }
  if (widest < spotLimits.apart)
    throw refuse(
      'landmarks_too_close',
      `The landmarks lie within ${widest.toFixed(2)} m of each other seen from above, so a small slip would turn the whole room. Choose places at least ${spotLimits.apart} m apart, better on two walls.`,
      { widestMetres: Number(widest.toFixed(2)) },
    )
  const [a, b] = far
  const long = apart(a, b)
  const off = Math.max(
    ...points.map((p) => {
      const t = [0, 1, 2].reduce((sum, k) => sum + ((p[k] - a[k]) * (b[k] - a[k])) / long, 0)
      return Math.sqrt(Math.max(0, apart(p, a) ** 2 - t ** 2))
    }),
  )
  if (off < spotLimits.offLine)
    throw refuse(
      'landmarks_in_line',
      `The landmarks lie on one line to within ${off.toFixed(2)} m. Add one well above, below or beside it.`,
      { offLineMetres: Number(off.toFixed(2)) },
    )
}

function disagree(pairs: Read[], landmarks: Landmark[], inside: number[]) {
  const details = (n: number) => ({ pair: n + 1, ...(landmarks[n].name ? { name: landmarks[n].name } : {}) })
  const outside = pairs.flatMap((_, n) => (inside.includes(n) ? [] : [n]))
  const advice = 'Look closely at both photographs again and correct or replace it.'
  if (inside.length >= 3 && inside.length > outside.length) {
    const { transform } = fit(inside.map((n) => pairs[n]))
    const wrong = outside.map((n) => ({
      ...details(n),
      offMetres: Number(offIn(transform, pairs[n]).toFixed(2)),
    }))
    const names = outside.map(
      (n, i) => `${calledPair(landmarks[n], n)}, ${wrong[i].offMetres.toFixed(2)} m off`,
    )
    return refuse(
      'landmarks_disagree',
      `The other landmarks agree, but not ${names.join(', and ')}. It is another place in one of the recordings, or the pixel fell on something in front. ${advice}`,
      { wrong },
    )
  }
  const gaps = pairs.flatMap((a, i) =>
    pairs.slice(i + 1).map((b, k) => ({
      i,
      j: i + 1 + k,
      metres: [apart(a.p, b.p), apart(a.q, b.q)],
    })),
  )
  const by = pairs.map((_, n) =>
    gaps
      .filter(({ i, j }) => i === n || j === n)
      .reduce((sum, { metres }) => sum + Math.abs(metres[0] - metres[1]), 0),
  )
  const worst = by.indexOf(Math.max(...by))
  const gap = gaps.sort(
    (a, b) => Math.abs(b.metres[0] - b.metres[1]) - Math.abs(a.metres[0] - a.metres[1]),
  )[0]
  return refuse(
    'landmarks_disagree',
    `The landmarks do not agree. ${calledPair(landmarks[gap.i], gap.i).replace(/^p/, 'P')} and ${calledPair(landmarks[gap.j], gap.j)} are ${gap.metres[0].toFixed(2)} m apart in the earlier recording and ${gap.metres[1].toFixed(2)} m in the later one. ${calledPair(landmarks[worst], worst).replace(/^p/, 'P')} fits worst. ${advice} If nothing agrees, these may be two different places.`,
    { wrong: [details(worst)] },
  )
}

export async function fitSpots(earlier: Scan, later: Scan, landmarks: Landmark[]): Promise<SpotFit> {
  const pairs = await read(earlier, later, landmarks)
  const all = fit(pairs)
  const fine = pairs.every((pair) => offIn(all.transform, pair) <= allowed(pair))
  const inside = fine ? pairs.map((_, n) => n) : agreeing(pairs)
  if (inside.length < pairs.length) throw disagree(pairs, landmarks, inside)
  requireSpread(pairs.map(({ p }) => p))
  requireSpread(pairs.map(({ q }) => q))
  const { yaw, transform, pivot } = fit(pairs)
  const offs = pairs.map((pair) => offIn(transform, pair))
  const expected = pairs.reduce((sum, pair) => sum + pair.sigma ** 2, 0) / pairs.length
  const seen = offs.reduce((sum, off) => sum + off * off, 0)
  const sigma = Math.sqrt((spotLimits.trust * expected + seen) / (spotLimits.trust + 3 * pairs.length - 4))
  const lever = Math.sqrt(pairs.reduce((sum, { p }) => sum + level(p, pivot) ** 2, 0))
  const sorted = [...offs].sort((a, b) => a - b)
  const tidy = (v: number) => Number(v.toFixed(3))
  return {
    toEarlier: transform,
    yawDegrees: tidy(yaw),
    uncertaintyMetres: tidy((2.8 * sigma) / Math.sqrt(pairs.length)),
    uncertaintyDegrees: tidy((((2 * sigma) / lever) * 180) / Math.PI),
    pivot,
    pairs: offs.map((off, n) => ({
      pair: n + 1,
      ...(landmarks[n].name ? { name: landmarks[n].name } : {}),
      offMetres: tidy(off),
    })),
    medianMetres: tidy(sorted[sorted.length >> 1]),
    worstMetres: tidy(sorted[sorted.length - 1]),
  }
}

export function sayLandmarks(landmarks: Landmark[], { medianMetres, worstMetres }: SpotFit) {
  const at = ({ frame, x, y }: PickAt) => [frame, x, y].join(',')
  const listed = landmarks.map(({ earlier, later }) => `${at(earlier)}/${at(later)}`).join(' ')
  return `${landmarks.length} landmarks marked in both recordings, median ${medianMetres} m and worst ${worstMetres} m off. Frame and pixel there, then here: ${listed}`.slice(
    0,
    500,
  )
}
