import type { XYZ } from './capture.ts'
import {
  type Compared,
  brief,
  count,
  holds,
  probe,
  shiftsFor,
  type State,
  stateIn,
  type Tally,
} from './changes.ts'
import type { Flat } from './plan.ts'
import { move } from './places.ts'
import type { geometryOf } from './proposal.ts'
import type { Along } from './size.ts'
import { evenly } from './trace.ts'
import { centreOf } from './things.ts'

const settings = {
  upright: 0.025,
  under: 0.02,
  step: 0.05,
  inset: 0.02,
  unseen: 0.1,
  leastViews: 2,
  stray: 0.15,
  mostSamples: 12_000,
  beside: 0.08,
  rough: 0.15,
  loosest: 0.25,
  done: 0.03,
  profile: 0.3,
  window: 0.15,
  fine: 0.01,
  known: 0.6,
  fits: 0.8,
  top: 0.08,
  standoff: 0.025,
  share: 0.1,
  onto: 0.06,
  flat: 0.15,
  deep: 0.2,
  around: 0.08,
  beams: [-0.03, 0, 0.03],
  agree: 0.03,
  sizeError: [0.02, 0.05],
  againError: 0.05,
}

const words = ['still holds', 'check again', 'no longer holds'] as const
export type Verdict = (typeof words)[number]
export type Kind = 'name' | 'plan' | 'layout' | 'route' | 'size' | 'join' | 'home plan' | 'reading'
export type Standing = {
  kind: Kind
  what: string
  verdict: Verdict
  seenAgain?: 'all' | 'part' | 'none'
  why: string[]
  restsOn: string[]
  reference?: Record<string, unknown>
  places?: number
}
type Layout = ReturnType<typeof geometryOf>
export type Planned = {
  proposal: { id: string; name: string }
  alternative: { id: string; name: string }
  revision: number
  createdAt: string
  geometry: Layout
}
export type Correction = {
  recordingId: string
  was: string
  now: string
  at: string
  from: number[]
  to: number[] | null
}
export type Measured = {
  what: string
  metres: number
  plusMinus: number
  along: Along
  pairs: [XYZ, XYZ][]
  reference: Record<string, unknown>
}
export type Taken = {
  what: string
  thing?: string
  point?: XYZ
  mapping: string | null
  reference: Record<string, unknown>
}
export type Saved = { planned: Planned[]; sizes: Measured[]; taken: Taken[]; corrections: Correction[] }

type Reason = { verdict: Verdict; why: string }
const worst = (reasons: Reason[]) => reasons.reduce((n, r) => Math.max(n, words.indexOf(r.verdict)), 0)
const again = (why: string): Reason => ({ verdict: 'check again', why })
const broken = (why: string): Reason => ({ verdict: 'no longer holds', why })
const unvisited = 'Nobody looked at it again, so it is neither confirmed nor broken.'
const apart = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const capital = (text: string) => text.replace(/^./, (c) => c.toUpperCase())
const near = (p: XYZ) => p.map((v) => v.toFixed(1)).join(', ')

function thingReason({ before, changes }: Compared, k: number, role: string): Reason | null {
  const change = changes.find((c) => c.earlier.includes(k))
  const what = brief(before.inventory, k)
  if (!change) return again(`${role} ${what}, which was seen too poorly to compare.`)
  if (change.status === 'same' || change.stillThere) return null
  if (change.status === 'moved')
    return broken(`${role} ${what}, which moved ${(change.metres as number).toFixed(2)} m.`)
  if (change.status === 'gone') return broken(`${role} ${what}, which is gone from its place.`)
  if (change.status === 'unsure' && change.oldPlace === 'empty')
    return broken(`${role} ${what}, which no longer stands where it did.`)
  return again(
    `${role} ${what}, and ${change.status === 'not seen' ? 'the later recording did not see it' : 'Kumo cannot tell whether it changed'}.`,
  )
}

function topReason({ before, after, changes, relation }: Compared, k: number): Reason | null {
  const change = changes.find((c) => c.status === 'same' && c.earlier.includes(k))
  if (change?.later.length !== 1) return null
  const top = ({ base: [x, y, z], height }: { base: number[]; height: number }): XYZ => [x, y + height, z]
  const was = relation.toLater(top(before.inventory.things[k].box))[1]
  const off = top(after.inventory.things[change.later[0]].box)[1] - was
  if (Math.abs(off) <= settings.top) return null
  return again(
    `It stands on ${brief(before.inventory, k)}, whose top seems ${Math.round(100 * Math.abs(off))} cm ${off < 0 ? 'lower' : 'higher'} now.`,
  )
}

function touchedBy({ before }: Compared, p: XYZ, reach = 0.06) {
  const { things, cloud } = before.inventory
  const found: number[] = []
  for (const [k, { box, points }] of things.entries()) {
    if (!holds(box, p, reach)) continue
    const onTop = Math.abs(p[1] - box.base[1] - box.height) <= reach
    if (onTop || points.some((i) => apart(cloud.positions.subarray(3 * i, 3 * i + 3), p) <= reach))
      found.push(k)
  }
  return found
}

function wallAt({ before, walls }: Compared, p: XYZ) {
  const off = ([x0, z0]: Flat, [x1, z1]: Flat) => {
    const long = (x1 - x0) ** 2 + (z1 - z0) ** 2
    const t = long ? Math.min(1, Math.max(0, ((p[0] - x0) * (x1 - x0) + (p[2] - z0) * (z1 - z0)) / long)) : 0
    return Math.hypot(p[0] - x0 - t * (x1 - x0), p[2] - z0 - t * (z1 - z0))
  }
  const wall = before.inventory.plan.walls.find((w) => off(w.from.at, w.to.at) < 0.08)
  if (!wall) return null
  const gone = walls.find((w) => w.status === 'gone' && off(w.from, w.to) < 0.08)
  return { id: wall.id, gone }
}

function closedAt({ walls }: Compared, p: XYZ): Reason[] {
  const shut = walls.find((w) => {
    if (w.is !== 'closed now') return false
    const [u, v] = [w.to[0] - w.from[0], w.to[1] - w.from[1]]
    const t = Math.min(
      1,
      Math.max(0, ((p[0] - w.from[0]) * u + (p[2] - w.from[1]) * v) / (u * u + v * v || 1)),
    )
    return Math.hypot(p[0] - w.from[0] - t * u, p[2] - w.from[1] - t * v) < 0.12
  })
  return shut ? [broken(`It is in ${shut.opening ?? shut.wall}, which is closed now.`)] : []
}

const lifts: XYZ[] = [
  [0, 0, 0],
  [0, settings.upright, 0],
  [0, -settings.upright, 0],
]
type Spot = { at: XYZ; was: State; is: State; fresh: boolean; on: boolean; known: boolean; lost: boolean }

function surelyIn(tally: Tally, k: number, s: number): State {
  const at = 3 * (k * tally.shifts + s)
  const [clear, surface, hidden] = [tally.counts[at], tally.counts[at + 1], tally.counts[at + 2]]
  const told = clear + surface
  if (told && told < Math.max(settings.leastViews, settings.stray * hidden))
    return hidden ? 'hidden' : 'unseen'
  return stateIn(tally, k, s)
}

async function revisit({ before, after, relation }: Compared, groups: XYZ[][]): Promise<Spot[][]> {
  const was = await probe(
    before,
    groups.map((points) => ({ points, shifts: lifts })),
  )
  const is = await probe(
    after,
    groups.map((points) => ({ points: points.map(relation.toLater), shifts: lifts })),
  )
  const any = (tally: Tally, k: number): State => {
    const states = lifts.map((_, s) => surelyIn(tally, k, s))
    return (['empty', 'filled', 'hidden', 'unseen'] as const).find((s) => states.includes(s)) as State
  }
  return groups.map((points, g) =>
    points.map((at, k) => ({
      at,
      was: any(was[g], k),
      is: any(is[g], k),
      on: surelyIn(was[g], k, 0) === 'filled',
      known: reached(surelyIn(was[g], k, 0)),
      lost: surelyIn(is[g], k, 0) !== 'filled',
      fresh:
        lifts.every((_, s) => stateIn(was[g], k, s) === 'empty') &&
        lifts.every((_, s) => ['filled', 'hidden'].includes(stateIn(is[g], k, s))),
    })),
  )
}

async function lostUnder({ before, after, relation }: Compared, groups: XYZ[][]) {
  const was = await probe(
    before,
    groups.map((points) => ({ points, shifts: [[0, 0, 0]] })),
  )
  const is = await probe(
    after,
    groups.map((points) => {
      const placed = points.map(relation.toLater)
      const within = placed.length ? relation.within(placed[0]) : 0
      return { points: placed, shifts: shiftsFor(Math.min(settings.loosest, within)) }
    }),
  )
  return groups.map((points, g) => {
    const solid = points.flatMap((_, k) => (['filled', 'hidden'].includes(stateIn(was[g], k, 0)) ? [k] : []))
    const through = (k: number) =>
      Array.from({ length: is[g].shifts }, (_, s) => s).every((s) => stateIn(is[g], k, s) === 'empty')
    return { solid: solid.length, lost: solid.filter(through).length }
  })
}

const reached = (s: State) => s === 'empty' || s === 'filled'
type Lines = { step: number; lines: number[][] }
type Stretch = { from: number; to: number; metres: number }

function runsOf(line: number[], step: number, on: (k: number) => boolean): Stretch[] {
  const out: Stretch[] = []
  for (let i = 0; i < line.length; i++) {
    if (!on(line[i])) continue
    let last = i
    while (last + 1 < line.length && on(line[last + 1])) last++
    out.push({ from: i, to: last, metres: (last - i + 1) * step })
    i = last
  }
  return out.filter((r) => r.metres > settings.unseen - 1e-6)
}

function inTheWay({ after, changes, relation }: Compared, visit: Spot[]): Reason[] {
  const out: Reason[] = []
  const { things, cloud } = after.inventory
  for (const { status, later, stillThere, notSeenIn } of changes) {
    if (status === 'same' || status === 'gone' || stillThere) continue
    const certain = status === 'new' || status === 'moved'
    for (const n of later) {
      const { box, points } = things[n]
      const beside = visit.filter(({ at }) => holds(box, relation.toLater(at), settings.beside))
      if (!beside.length) continue
      const inside = beside.some(({ at, is }) => {
        const p = relation.toLater(at)
        if (!holds(box, p, 0.03)) return false
        return (
          is !== 'empty' || points.some((i) => apart(cloud.positions.subarray(3 * i, 3 * i + 3), p) < 0.05)
        )
      })
      const what = capital(brief(after.inventory, n, true))
      const rough = relation.within(centreOf(box)) > settings.rough
      if (inside && certain && !rough) out.push(broken(`${what} stands in its place now.`))
      else if (inside)
        out.push(
          again(
            notSeenIn
              ? `${what} stands in its place, where the earlier recording did not see.`
              : `${what} seems to stand in its place now.`,
          ),
        )
      else out.push(again(`${what} stands within ${Math.round(100 * settings.beside)} cm of it now.`))
    }
  }
  return out
}

function visitReasons(compared: Compared, visit: Spot[], { step, lines }: Lines, metres?: number) {
  const reasons = inTheWay(compared, visit)
  const { relation } = compared
  const seen = visit.filter(({ is }) => reached(is)).length
  const blind = lines
    .flatMap((line) => runsOf(line, step, (k) => !reached(visit[k].is)).map((run) => ({ ...run, line })))
    .sort((a, b) => b.metres - a.metres)
  const seenAgain: Standing['seenAgain'] =
    seen === 0 ? 'none' : blind.length || seen < visit.length / 2 ? 'part' : 'all'
  const fresh = lines.some((line) =>
    runsOf(line, step, (k) => visit[k].fresh).some(({ from, to }) =>
      line.slice(from, to + 1).some((k) => visit[k].is === 'filled'),
    ),
  )
  if (fresh) reasons.push(again('Something that Kumo did not list stands where it was free before.'))
  if (seenAgain === 'none') reasons.push(again(unvisited))
  if (seenAgain === 'part') {
    const [longest] = blind
    const at = longest && visit[longest.line[(longest.from + longest.to) >> 1]].at
    const rest = 'was not looked at again, so that part is neither confirmed nor broken'
    if (!longest) reasons.push(again(`Most of its place ${rest}.`))
    else if (metres === undefined)
      reasons.push(
        again(`Part of its place, about ${longest.metres.toFixed(2)} m across near ${near(at)}, ${rest}.`),
      )
    else {
      const total = blind.reduce((sum, r) => sum + r.metres, 0)
      const from = longest.from * step
      reasons.push(
        again(
          blind.length === 1
            ? `${longest.metres.toFixed(1)} m of its ${metres.toFixed(1)} m, from ${from.toFixed(1)} m along it, near ${near(at)}, ${rest}.`
            : `${total.toFixed(1)} m of its ${metres.toFixed(1)} m, in ${blind.length} stretches, ${rest}. The longest is ${longest.metres.toFixed(1)} m, from ${from.toFixed(1)} m along it, near ${near(at)}.`,
        ),
      )
    }
  }
  const worstOff = Math.max(...visit.map(({ at }) => relation.within(relation.toLater(at))))
  if (worstOff > settings.rough)
    reasons.push(
      again(
        `The join may be off by ${worstOff.toFixed(2)} m there, which is too rough to confirm its place.`,
      ),
    )
  return { reasons, seenAgain }
}

const onFloor = ({ inventory }: Compared['before'], p: XYZ) =>
  inventory.plan.floors.some((f) => Math.abs(p[1] - f.height) < 0.08)

function pointsNear({ before }: Compared, p: XYZ, within: number) {
  const { positions } = before.inventory.cloud
  const found: XYZ[] = []
  for (let i = 0; i < positions.length; i += 3) {
    if (Math.abs(positions[i] - p[0]) > within || Math.abs(positions[i + 2] - p[2]) > within) continue
    const q: XYZ = [positions[i], positions[i + 1], positions[i + 2]]
    if (apart(q, p) < within) found.push(q)
  }
  return found
}

function onSomethingFlat(compared: Compared, p: XYZ) {
  const { before } = compared
  const { cloud, plan, things } = before.inventory
  const touched = touchedBy(compared, p)
  if (onFloor(before, p)) return false
  for (const { from, to, facing } of plan.walls) {
    const [a, b] = [from.at, to.at]
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    const off = (x: number, z: number) => (x - a[0]) * facing[0] + (z - a[1]) * facing[1]
    const along = ((p[0] - a[0]) * (b[0] - a[0]) + (p[2] - a[1]) * (b[1] - a[1])) / long
    if (Math.abs(off(p[0], p[2])) > settings.flat || along < -0.05 || along > long + 0.05) continue
    const offs = pointsNear(compared, p, settings.around).map(([x, , z]) => off(x, z))
    const out = offs.filter((v) => v > settings.standoff).length
    if (offs.length >= 3 && out < Math.max(2, settings.share * offs.length)) continue
    const deep = ({ points }: (typeof things)[number]) => {
      const some = evenly(points, 200)
      const far = some.filter((i) => off(cloud.positions[3 * i], cloud.positions[3 * i + 2]) > settings.deep)
      return far.length > 0.2 * some.length
    }
    if (offs.every((v) => v < settings.flat) && touched.every((k) => deep(things[k]))) return true
  }
  return false
}

const tooFlat = again(
  'It is on something too flat to list apart from the wall behind it, so Kumo cannot tell whether that is still there.',
)

function markedOn(compared: Compared, spots: Spot[]): Reason[] {
  return spots.flatMap(({ at, on, known, is, lost }) => {
    if (!reached(is) || onFloor(compared.before, at)) return []
    if (!on && !known)
      return [again('The earlier recording did not see that place well enough to compare it.')]
    if (!on && !pointsNear(compared, at, settings.onto).length) return []
    if (lost)
      return [
        again('The surface it was on was not seen again at the same place, so what it is on may be gone.'),
      ]
    return onSomethingFlat(compared, at) ? [tooFlat] : []
  })
}

function standsOn(compared: Compared, places: XYZ[], role: string, wallOnly = false) {
  const reasons: Reason[] = []
  const restsOn = new Set<string>()
  for (const p of places) {
    const things = wallOnly ? [] : touchedBy(compared, p)
    for (const k of things) {
      const { id } = compared.before.inventory.things[k]
      if (restsOn.has(id)) continue
      restsOn.add(id)
      const reason = thingReason(compared, k, role)
      if (reason) reasons.push(reason)
    }
    const wall = things.length ? null : wallAt(compared, p)
    if (!wall || (restsOn.has(wall.id) && !wall.gone)) continue
    restsOn.add(wall.id)
    if (wall.gone) reasons.push(broken(`${role} ${wall.id}, which is open there now.`))
  }
  return { reasons, restsOn: [...restsOn] }
}

const crosses = (a: Flat, b: Flat, c: Flat, d: Flat) => {
  const turn = (p: Flat, q: Flat, r: Flat) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  return turn(a, b, c) * turn(a, b, d) < 0 && turn(c, d, a) * turn(c, d, b) < 0
}

const unconfirmed = again(
  'Too little that both recordings saw agrees with how they were joined, so nothing here is confirmed or broken.',
)

function verdictOf(reasons: Reason[], fine: string, notes: string[] = []) {
  if (reasons.includes(unconfirmed)) return { verdict: unconfirmed.verdict, why: [unconfirmed.why, ...notes] }
  const verdict = words[worst(reasons)]
  const why = reasons.filter((r) => r.verdict === verdict).map((r) => r.why)
  return { verdict, why: [...(verdict === 'still holds' ? [fine] : new Set(why)), ...notes] }
}

const last = (corrections: Correction[], recordingId: string) =>
  corrections.filter((c) => c.recordingId === recordingId).sort((a, b) => b.at.localeCompare(a.at))[0]

function shiftedBy(corrections: Correction[], recordingId: string, madeAt: string, at: XYZ) {
  const first = corrections
    .filter((c) => c.recordingId === recordingId && c.at > madeAt)
    .sort((a, b) => a.at.localeCompare(b.at))[0]
  if (!first) return []
  const now = last(corrections, recordingId)
  if (!now.to)
    return [
      `It was made when its recording was placed by ${first.was}, which was withdrawn since. Inside its own recording nothing about that changed.`,
    ]
  const off = apart(move(first.from, at), move(now.to, at))
  if (off < 0.01) return []
  return [
    `In the home it is ${off.toFixed(2)} m from where it was when it was made, because ${first.was} was corrected to ${now.now}. Inside its own recording nothing about that changed.`,
  ]
}

type Box = Layout['boxes'][number]

function boxSamples({ pose, width, height, depth }: Box): { points: XYZ[]; step: number; lines: number[][] } {
  const sides = [width, height, depth].map((size) => size - 2 * Math.min(settings.inset, 0.15 * size))
  let step = settings.step
  const counts = () => sides.map((side) => Math.max(1, Math.ceil(side / step)) + 1)
  while (counts().reduce((a, b) => a * b) > settings.mostSamples) step *= 1.25
  const [nx, ny, nz] = counts()
  const at = (i: number, n: number, side: number) => (i / (n - 1) - 0.5) * side
  const points: XYZ[] = []
  for (let i = 0; i < nx; i++)
    for (let j = 0; j < ny; j++)
      for (let k = 0; k < nz; k++)
        points.push(move(pose, [at(i, nx, sides[0]), at(j, ny, sides[1]), at(k, nz, sides[2])]) as XYZ)
  const index = (i: number, j: number, k: number) => (i * ny + j) * nz + k
  const range = (n: number) => Array.from({ length: n }, (_, i) => i)
  const lines = [
    ...range(ny).flatMap((j) => range(nz).map((k) => range(nx).map((i) => index(i, j, k)))),
    ...range(nx).flatMap((i) => range(nz).map((k) => range(ny).map((j) => index(i, j, k)))),
    ...range(nx).flatMap((i) => range(ny).map((j) => range(nz).map((k) => index(i, j, k)))),
  ]
  return { points, step, lines }
}

const footOf = ({ pose, width, height, depth }: Box): XYZ[] =>
  [-0.35, 0, 0.35].flatMap((x) =>
    [-0.35, 0, 0.35].map((z): XYZ => {
      const [a, b, c] = move(pose, [x * width, -height / 2, z * depth])
      return [a, b - settings.under, c]
    }),
  )

function along(line: XYZ[], step: number) {
  const out: XYZ[] = []
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]]
    const count = Math.max(1, Math.ceil(apart(a, b) / step))
    for (let n = i > 1 ? 1 : 0; n <= count; n++)
      out.push(a.map((v, k) => v + ((b[k] - v) * n) / count) as XYZ)
  }
  return out
}

function directionOf([a, b]: [XYZ, XYZ], along: Along): XYZ {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
  if (along === 'up') return [0, d[1] < 0 ? -1 : 1, 0]
  if (along === 'level') d[1] = 0
  const long = Math.hypot(...d) || 1
  return [d[0] / long, d[1] / long, d[2] / long]
}

type Shifted = { shift: number } | { lost: 'unseen' | 'plain' | 'edge' }

function shiftOf(was: State[], is: State[]): Shifted {
  const middle = (was.length - 1) / 2
  const half = Math.round(settings.window / settings.fine)
  const window = Array.from({ length: 2 * half + 1 }, (_, i) => middle - half + i)
  const told = window.filter((i) => was[i] !== 'unseen')
  const kinds = ['empty', 'filled', 'hidden'].map((s) => told.filter((i) => was[i] === s).length)
  if (told.length < settings.known * window.length) return { lost: 'plain' }
  if (kinds.filter((n) => n >= 3).length < 2) return { lost: 'plain' }
  if (window.filter((i) => is[i] !== 'unseen').length < settings.known * window.length)
    return { lost: 'unseen' }
  const furthest = middle - half
  const scores = Array.from({ length: 2 * furthest + 1 }, (_, i) => {
    const shift = i - furthest
    const pairs = told.flatMap((n) => {
      const pair = [was[n], is[n + shift]]
      const vague = pair[1] === 'unseen' || (pair.includes('hidden') && pair.includes('empty'))
      return vague ? [] : [pair[0] === pair[1]]
    })
    const share =
      pairs.length < settings.known * told.length ? 0 : pairs.filter(Boolean).length / pairs.length
    return { shift, share }
  })
  const best = Math.max(...scores.map((s) => s.share))
  if (best < settings.fits) return { lost: 'edge' }
  const tops = scores.filter((s) => s.share >= best - 1e-9).map((s) => s.shift)
  return { shift: (settings.fine * (tops[0] + tops[tops.length - 1])) / 2 }
}

function agreed(all: Shifted[]): Shifted {
  const shifts = all.flatMap((s) => ('shift' in s ? [s.shift] : [])).sort((a, b) => a - b)
  if (shifts.length < 2) return all.find((s) => 'lost' in s) as Shifted
  if (shifts[shifts.length - 1] - shifts[0] > settings.agree) return { lost: 'edge' }
  return { shift: shifts[shifts.length >> 1] }
}

async function remeasured({ before, after, relation }: Compared, { pairs, along }: Measured) {
  const far = Math.round(settings.profile / settings.fine)
  const ends = pairs.flatMap((pair) => {
    const n = directionOf(pair, along)
    const flat = Math.hypot(n[0], n[2])
    const across = flat > 0.1 ? [-n[2] / flat, 0, n[0] / flat] : [1, 0, 0]
    return pair.flatMap((p) =>
      settings.beams.map((beam) =>
        Array.from({ length: 2 * far + 1 }, (_, i): XYZ => {
          const t = (i - far) * settings.fine
          return [0, 1, 2].map((k) => p[k] + t * n[k] + beam * across[k]) as XYZ
        }),
      ),
    )
  })
  const still: XYZ[] = [[0, 0, 0]]
  const was = await probe(
    before,
    ends.map((points) => ({ points, shifts: still })),
  )
  const is = await probe(
    after,
    ends.map((points) => ({ points: points.map(relation.toLater), shifts: still })),
  )
  const states = (tally: Tally) => tally.points.map((_, k) => surelyIn(tally, k, 0))
  const found = ends.map((_, e) => shiftOf(states(was[e]), states(is[e])))
  const wide = settings.beams.length
  const end = (n: number) => agreed(found.slice(n * wide, (n + 1) * wide))
  return pairs.map((_, i) => [end(2 * i), end(2 * i + 1)] as [Shifted, Shifted])
}

const lostWords = {
  unseen: 'One of its ends was not looked at again well enough to measure it again.',
  plain:
    'One of its ends lies on a plain surface, where a shift would not show, so it could not be measured again.',
  edge: 'One of its ends does not look the same any more, so it could not be measured again.',
}

async function sizeStanding(compared: Compared, size: Measured, unsure: Reason[]): Promise<Standing> {
  const { before, changes, relation } = compared
  const { things } = before.inventory
  const { what, metres, plusMinus, pairs, reference } = size
  const all = pairs.flat()
  const held = standsOn(compared, all, 'It is measured to')
  const base = { kind: 'size' as const, what, reference, restsOn: held.restsOn }
  const [k, n] = pairs[0].map((p) => touchedBy(compared, p)[0])
  const change = k === undefined ? undefined : changes.find((c) => c.earlier.includes(k))
  if (k !== undefined && k === n && change && (change.status === 'moved' || change.oldPlace === 'empty')) {
    const whose = brief(before.inventory, k)
    const why =
      change.status === 'moved'
        ? `Both of its ends are on ${whose}, which moved ${(change.metres as number).toFixed(2)} m, unless another one like it took its place. Nobody measured it again.`
        : `Both of its ends are on ${whose}, which is gone from its place. Nobody measured it again.`
    return { ...base, ...verdictOf([again(why), ...unsure], ''), restsOn: [things[k].id] }
  }
  const allowed = Math.min(settings.sizeError[1], Math.max(settings.sizeError[0], plusMinus))
  const found = await remeasured(compared, size)
  const reasons = [...held.reasons, ...unsure]
  const levels = before.inventory.plan.floors.map((f) => f.height)
  const adrift = all.some(
    (p) =>
      !touchedBy(compared, p).length &&
      !wallAt(compared, p) &&
      !levels.some((y) => Math.abs(p[1] - y) < 0.08),
  )
  if (adrift)
    reasons.push(
      again('Kumo did not list what one of its ends is on, so it cannot tell whether that changed.'),
    )
  if (all.some((p) => onSomethingFlat(compared, p))) reasons.push(tooFlat)
  const offs: number[] = []
  for (const [i, pair] of found.entries()) {
    const [a, b] = pair
    const lost = pair.flatMap((end) => ('lost' in end ? [end.lost] : []))
    if (lost.length) reasons.push(...lost.map((l) => again(lostWords[l])))
    if (!('shift' in a) || !('shift' in b)) continue
    offs.push(b.shift - a.shift)
    const both = Math.min(Math.abs(a.shift), Math.abs(b.shift))
    const doubt = Math.max(...pairs[i].map((p) => relation.error(relation.toLater(p))))
    if (both > allowed + doubt)
      reasons.push(again(`Both of its ends seem to have shifted by about ${both.toFixed(2)} m.`))
  }
  const sorted = [...offs].sort((x, y) => Math.abs(y) - Math.abs(x))
  const now = metres + (sorted[0] ?? 0)
  if (sorted.length && Math.abs(sorted[0]) > allowed) {
    const why = `Measured again from the same places it is about ${now.toFixed(2)} m now`
    reasons.push(
      Math.abs(sorted[0]) > allowed + settings.againError
        ? broken(`${why}.`)
        : again(`${why}, which is too close to tell from the error of measuring.`),
    )
  }
  return {
    ...base,
    ...verdictOf(
      reasons,
      `Measured again from the same places it is ${now.toFixed(2)} m. A shift under ${Math.ceil(100 * allowed - 1e-6)} cm would not show.`,
    ),
  }
}

async function takenStandings(
  compared: Compared,
  taken: Taken[],
  corrections: Correction[],
  unsure: Reason[],
): Promise<Standing[]> {
  const { things } = compared.before.inventory
  const { recordingId } = compared.before.opened
  const spots = taken.map(({ thing, point }) => {
    const k = thing === undefined ? -1 : things.findIndex((t) => t.id === thing || t.from.includes(thing))
    return { k, points: k < 0 && point ? [point] : [] }
  })
  const visits = await revisit(
    compared,
    spots.map(({ points }) => points),
  )
  const found = new Map<string, { standing: Standing; places: number }>()
  for (const [i, { what, point, mapping, reference }] of taken.entries()) {
    const { k, points } = spots[i]
    if (k < 0 && !points.length) continue
    const corrected = corrections.find((c) => c.was === mapping)
    const reasons = [...unsure]
    if (corrected && point && shiftedBy(corrections, recordingId, '', point).length)
      reasons.push(
        again(
          `It was placed by ${mapping}, which has been corrected since. The reading itself is unchanged.`,
        ),
      )
    const restsOn: string[] = []
    if (k >= 0) {
      const reason = thingReason(compared, k, 'It was taken at')
      if (reason) reasons.push(reason)
      restsOn.push(things[k].id)
    } else {
      const held = standsOn(compared, points, 'It was taken at')
      restsOn.push(...held.restsOn)
      reasons.push(...held.reasons, ...closedAt(compared, points[0]))
      reasons.push(...visitReasons(compared, visits[i], { step: 1, lines: [[0]] }).reasons)
      reasons.push(...markedOn(compared, visits[i]))
    }
    const verdict = verdictOf(reasons, 'The place where it was taken was seen again and has not changed.')
    const key = JSON.stringify([reference, verdict])
    const same = found.get(key)
    if (!same) {
      found.set(key, { standing: { kind: 'reading', what, ...verdict, restsOn, reference }, places: 1 })
      continue
    }
    same.places++
    same.standing.restsOn = [...new Set([...same.standing.restsOn, ...restsOn])]
  }
  return [...found.values()].map(({ standing, places }) =>
    places === 1
      ? standing
      : {
          ...standing,
          what: `${places} of the places where ${(standing.reference as { source?: string }).source ?? 'it'} was read`,
          places,
        },
  )
}

export async function standings(
  compared: Compared,
  { planned, sizes, taken, corrections }: Saved,
): Promise<Standing[]> {
  const { before, after, changes, walls, join, relation } = compared
  const { things, names } = before.inventory
  const { recordingId } = before.opened
  const out: Standing[] = []
  const unsure = relation.confirmed ? [] : [unconfirmed]
  for (const [k, { id }] of things.entries()) {
    const naming = names.get(id)
    if (!naming) continue
    const change = changes.find((c) => c.earlier.includes(k))
    const reason =
      change?.status === 'moved'
        ? null
        : change?.maybe && change.status === 'gone'
          ? again(
              `It names ${brief(before.inventory, k)}, which is gone from its place. The new ${change.maybe} may be it.`,
            )
          : thingReason(compared, k, 'It names')
    const now = change?.later.length === 1 ? after.inventory.things[change.later[0]].id : null
    out.push({
      kind: 'name',
      what: `${naming.name}, the name of ${id}`,
      ...verdictOf(
        [...(reason ? [reason] : []), ...unsure],
        change?.status === 'moved'
          ? `It names a thing that moved ${(change.metres as number).toFixed(2)} m. It is ${now} in the later recording.`
          : `It was seen again at its place.${now ? ` It is ${now} in the later recording.` : ''}`,
      ),
      restsOn: [id],
      reference: { recordingId, thing: id },
    })
  }
  const pieces = planned.flatMap((p) => [
    ...p.geometry.boxes.map((box) => ({ p, box, ...boxSamples(box) })),
    ...p.geometry.points.map((point) => ({ p, point, points: [point.at], step: 1, lines: [[0]] })),
    ...p.geometry.paths.map((path) => {
      const points = along(
        path.vertices.map((v) => v.at),
        settings.step,
      )
      return { p, path, points, step: settings.step, lines: [points.map((_, i) => i)] }
    }),
  ])
  const visits = await revisit(
    compared,
    pieces.map(({ points }) => points),
  )
  const footings = await lostUnder(
    compared,
    pieces.map((piece) => {
      if ('box' in piece && piece.box) return footOf(piece.box)
      if (!('path' in piece)) return []
      return piece.points.flatMap((p, n): XYZ[] => {
        const next = piece.points[n + 1] ?? piece.points[n - 1]
        if (!next || Math.abs(next[1] - p[1]) > 0.02 || wallAt(compared, p)) return []
        return [[p[0], p[1] - settings.under, p[2]]]
      })
    }),
  )
  for (const [i, piece] of pieces.entries()) {
    const { p, points } = piece
    const title = `${p.proposal.name}, ${p.alternative.name} revision ${p.revision}`
    const reference = {
      recordingId,
      proposal: p.proposal.id,
      alternative: p.alternative.id,
      revision: p.revision,
    }
    const middle = points[points.length >> 1]
    const moved = shiftedBy(corrections, recordingId, p.createdAt, middle)
    if ('path' in piece && piece.path) {
      const { path } = piece
      const { reasons, seenAgain } = visitReasons(compared, visits[i], piece, path.lengthMetres)
      const ends = [visits[i][0], visits[i][visits[i].length - 1]]
      const held = standsOn(
        compared,
        [...path.vertices.map((v) => v.at), ...points],
        'It runs along or ends at',
      )
      const line = path.vertices.map((v): Flat => [v.at[0], v.at[2]])
      for (const w of walls)
        if (w.status === 'new' && line.slice(1).some((q, n) => crosses(line[n], q, w.from, w.to)))
          reasons.push(broken(`It crosses ${w.opening ?? w.wall}, which is closed now.`))
      if (footings[i].lost >= 2) reasons.push(again('Part of what was under it is not there any more.'))
      out.push({
        kind: 'route',
        what: `${path.name} in ${title}`,
        ...verdictOf(
          [...held.reasons, ...reasons, ...markedOn(compared, ends), ...unsure],
          'All of it was seen again, and nothing new is in its way.',
          moved,
        ),
        seenAgain,
        restsOn: held.restsOn,
        reference: { ...reference, path: path.id },
      })
      continue
    }
    if ('point' in piece && piece.point) {
      const held = standsOn(compared, points, 'It marks a place on')
      const { reasons, seenAgain } = visitReasons(compared, visits[i], piece)
      out.push({
        kind: 'plan',
        what: `${piece.point.label} in ${title}`,
        ...verdictOf(
          [
            ...held.reasons,
            ...closedAt(compared, piece.point.at),
            ...reasons,
            ...markedOn(compared, visits[i]),
            ...unsure,
          ],
          'Its place was seen again and has not changed.',
          moved,
        ),
        seenAgain,
        restsOn: held.restsOn,
        reference: { ...reference, item: piece.point.id },
      })
      continue
    }
    if (!('box' in piece) || !piece.box) continue
    const { box } = piece
    const under = move(box.pose, [0, -box.height / 2, 0]) as XYZ
    const back = move(box.pose, [0, 0, -box.depth / 2]) as XYZ
    const lower: XYZ = [under[0], under[1] - 0.04, under[2]]
    const onto = !touchedBy(compared, under).length && touchedBy(compared, lower).length ? lower : under
    const level = standsOn(compared, [onto], 'It stands on')
    const behind = level.restsOn.length
      ? null
      : standsOn(compared, [back], 'It hangs on or stands against', true)
    const held = behind ?? level
    const { reasons, seenAgain } = visitReasons(compared, visits[i], piece)
    const all = [...held.reasons, ...closedAt(compared, box.centre), ...reasons, ...unsure]
    const levels = before.inventory.plan.floors.map((f) => f.height)
    for (const id of level.restsOn) {
      const k = things.findIndex((t) => t.id === id)
      const reason = k < 0 ? null : topReason(compared, k)
      if (reason) all.push(reason)
    }
    const { solid, lost } = footings[i]
    if (lost >= 3 && lost >= 0.4 * solid && !held.reasons.some((r) => r.verdict === 'no longer holds')) {
      const why = 'What was under it is not there any more. The later recording looked straight through.'
      all.push(level.restsOn.length ? broken(why) : again(why))
    }
    if (held.restsOn.length && onSomethingFlat(compared, lower)) all.push(tooFlat)
    if (!held.restsOn.length && !levels.some((y) => Math.abs(under[1] - y) < 0.08))
      all.push(
        again('Kumo does not know what it stands on or hangs from, so it cannot tell whether that changed.'),
      )
    const object = box.moves?.object
    const k = object === undefined ? -1 : things.findIndex((t) => t.id === object || t.plan === object)
    let fine = `Its place was seen again and is still free${held.restsOn.length ? ', and what it stands on has not changed' : ''}.`
    if (object !== undefined) {
      const change = k < 0 ? undefined : changes.find((c) => c.earlier.includes(k))
      const now = change?.status === 'moved' ? after.inventory.things[change.later[0]] : undefined
      if (now) {
        const at = centreOf(now.box)
        const off = apart(relation.toEarlier(at), box.centre)
        const whole = apart(centreOf(things[k].box), box.centre)
        const went = (change?.metres ?? 0).toFixed(2)
        const mover = brief(before.inventory, k)
        all.splice(0, all.length, ...unsure)
        if (off <= relation.error(at) + settings.done)
          fine = `It seems to be done: ${mover} now stands ${off.toFixed(2)} m from where the plan puts it.`
        else if (off < whole)
          all.push(
            again(
              `Moved part of the way: ${mover} went ${went} m and is still ${off.toFixed(2)} m from where the plan puts it.`,
            ),
          )
        else
          all.push(
            broken(
              `${capital(mover)} moved ${went} m, but not there. It is ${off.toFixed(2)} m from where the plan puts it.`,
            ),
          )
      } else {
        const reason =
          k < 0 ? again(`It moves ${object}, which was not compared.`) : thingReason(compared, k, 'It moves')
        if (reason) all.push(reason)
      }
    }
    out.push({
      kind: object === undefined ? 'plan' : 'layout',
      what: `${box.name} in ${title}`,
      ...verdictOf(all, fine, moved),
      seenAgain,
      restsOn: [...new Set([...held.restsOn, ...(object === undefined ? [] : [object])])],
      reference: { ...reference, item: box.id },
    })
  }
  for (const size of sizes) out.push(await sizeStanding(compared, size, unsure))
  out.push(...(await takenStandings(compared, taken, corrections, unsure)))
  if (join.how === 'saved') {
    const off = changes
      .flatMap((c) => (c.status === 'same' && c.metres !== undefined ? [c.metres] : []))
      .sort((a, b) => a - b)
    const middle = off[off.length >> 1]
    const enough =
      off.length >= 3 &&
      middle <= Math.max(0.05, (join.within([0, 0, 0]) ?? 0.05) + 0.03) &&
      relation.left < 0.08
    out.push({
      kind: 'join',
      what: `How ${after.name} fits ${before.name}`,
      verdict: enough ? 'still holds' : 'check again',
      why: [
        off.length < 3
          ? 'Fewer than three things were recognised at their old places, so nothing checks it.'
          : `${count(off.length, 'thing')} stand at the same places in both, half of them within ${Math.max(0.01, middle).toFixed(2)} m.${relation.left < 0.08 ? '' : ` Walls and things that did not change are still up to ${relation.left.toFixed(2)} m apart, so correct the join.`}`,
      ],
      restsOn: join.mappings,
    })
  }
  const known = new Map([before, after].map((s) => [s.opened.recordingId, s.name]))
  for (const c of corrections) {
    const now = last(corrections, c.recordingId)
    if (now.to?.every((v, i) => Math.abs(v - c.from[i]) < 1e-6)) continue
    out.push({
      kind: 'home plan',
      what: `Home plans, routes and distances across recordings, worked out before ${c.at}`,
      verdict: 'no longer holds',
      why: [
        `They placed ${known.get(c.recordingId) ?? c.recordingId.slice(0, 14)} by ${c.was}, which was ${c.to ? `corrected to ${c.now}` : 'withdrawn'}. Draw them again. The old mapping can still be read.`,
      ],
      restsOn: [c.was],
    })
  }
  return out
}
