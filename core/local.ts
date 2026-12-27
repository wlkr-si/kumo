import { transform as apply, type XYZ } from './capture.ts'
import { gravityFit, type LocalGap, type Match } from './landmarks.ts'
import { apart, compare, levelTolerance, patches, rotate } from './overlap.ts'
import { invert, rigid } from './places.ts'
import type { Walk, WalkFrame } from './walkframes.ts'

type Tally = { agreedBefore: number; agreedAfter: number; freeBefore: number; freeAfter: number }
type Extension = Tally & {
  firstFrame: number
  lastFrame: number
  fittingFrames: number[]
  heldFrames: number[]
}
type Section = { firstFrame: number; lastFrame: number; frame: number; centre: XYZ }

type Side = Section &
  Tally & {
    heldFrames: number[]
    supportingFrames: number[]
    uprightSamples: number
    extensions: Extension[]
  }

export type LocalView = {
  id: string
  pictures: { from: number; to: number }[]
  transform: number[]
  radiusMetres: number
  narrowedFromMetres?: number
  landmarks: number
  crossCheck: { count: number; beforeMetres: number; afterMetres: number; p90Metres: number }
  from: Side
  to: Side
}

export type LocalComparison = {
  use: 'comparison-only'
  gapView: string | null
  motionBreaks: { from: number[]; to: number[] }
  views: LocalView[]
  declined: { from: number; to: number; reason: string }[]
}

export function reversedLocal(local: LocalComparison): LocalComparison {
  return {
    use: local.use,
    gapView: local.gapView,
    motionBreaks: { from: local.motionBreaks.to, to: local.motionBreaks.from },
    views: local.views.map(({ from, to, transform, pictures, ...rest }) => ({
      ...rest,
      from: to,
      to: from,
      transform: invert(transform),
      pictures: pictures.map(({ from, to }) => ({ from: to, to: from })),
    })),
    declined: local.declined.map(({ from, to, reason }) => ({ from: to, to: from, reason })),
  }
}

const round = (n: number) => Number(n.toFixed(4))
const distance = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const across = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[2] - b[2])
const error = (m: number[], p: Match) => distance(apply(m, ...p.a), p.b)
const quantile = (values: number[], q = 0.5) => values.sort((a, b) => a - b)[Math.floor(values.length * q)]
const mean = (points: XYZ[]) =>
  [0, 1, 2].map((k) => points.reduce((s, p) => s + p[k], 0) / points.length) as XYZ

const cosine = (x: WalkFrame, y: WalkFrame) =>
  x.pose[8] * y.pose[8] + x.pose[9] * y.pose[9] + x.pose[10] * y.pose[10]

function path({ fit, breaks }: Walk) {
  const stretches = new Map<number, number>()
  let current = 0
  const positions = new Map<number, number>()
  let length = 0
  for (const [i, f] of fit.entries()) {
    while (current < breaks.length && breaks[current] <= f.index) current++
    stretches.set(f.index, current)
    const a = f.pose,
      b = fit[Math.max(0, i - 1)].pose
    length += Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14])
    positions.set(f.index, length)
  }
  const at = (frame: number) => positions.get(frame) as number
  const linked = (i: number, j: number) => stretches.get(i) === stretches.get(j)
  const section = (indices: number[], frame: number, centre: XYZ): Section | null => {
    const seen = new Set(indices)
    const cameras = fit.filter((f) => seen.has(f.index))
    if (cameras.length < 4 || !cameras.some((a) => cameras.some((b) => apart(a, b)))) return null
    const edge = (camera: WalkFrame, step: number) => {
      const start = camera.index
      let last = start
      for (let i = fit.indexOf(camera) + step; i >= 0 && i < fit.length; i += step) {
        const f = fit[i]
        if (!linked(frame, f.index) || Math.abs(at(f.index) - at(start)) > 0.8 || cosine(camera, f) <= 0)
          break
        last = f.index
      }
      return last
    }
    return {
      firstFrame: edge(cameras[0], -1),
      lastFrame: edge(cameras[cameras.length - 1], 1),
      frame,
      centre,
    }
  }
  return { at, section, linked }
}

function coherent(group: Match[], global: number[]) {
  if (group.length < 3) return []
  const delta = group.map(({ a, b }) => {
    const [x, y, z] = apply(global, ...a)
    return [b[0] - x, b[1] - y, b[2] - z] as XYZ
  })
  const shift = mean(delta)
  if (Math.hypot(...shift) > 0.5) return []
  const kept = group.filter((_, i) => distance(delta[i], shift) < 0.11)
  return kept.length >= Math.max(3, group.length * 0.6) ? kept : []
}

function fitLocal(matches: Match[]) {
  if (matches.length < 6) return null
  let m = gravityFit(matches)
  for (const radius of [0.16, 0.1]) {
    const kept = matches.filter((p) => error(m, p) < radius)
    if (kept.length < Math.max(6, matches.length * 0.6)) return null
    m = gravityFit(kept)
  }
  return m
}

function crossCheck(matches: Match[], global: number[]) {
  const before: number[] = []
  const after: number[] = []
  const others = new Map<string, number[] | null>()
  for (const p of matches) {
    const key = `${p.from}/${p.to}`
    if (!others.has(key)) others.set(key, fitLocal(matches.filter((q) => q.from !== p.from && q.to !== p.to)))
    const m = others.get(key)
    if (!m) continue
    before.push(error(global, p))
    after.push(error(m, p))
  }
  if (after.length < matches.length * 0.85) return null
  const a = quantile(before),
    b = quantile(after),
    p90 = quantile(after, 0.9)
  if (a - b < 0.018 || b > 0.75 * a || b > 0.07 || p90 > 0.14 || p90 > quantile(before, 0.9) + 0.02)
    return null
  return { count: after.length, beforeMetres: round(a), afterMetres: round(b), p90Metres: round(p90) }
}

type Proposal = Pick<LocalView, 'transform' | 'crossCheck' | 'radiusMetres'> & {
  matches: Set<Match>
  score: number
  from: Section
  to: Section
}

type Path = ReturnType<typeof path>

const maxViews = 6
const maxLinks = 128

function remaining(groups: Match[][], chosen: Proposal[], global: number[]) {
  const links: Match[][] = []
  for (const group of groups) {
    if (group.length < 2) continue
    const { from, to } = group[0]
    if (chosen.some((p) => includesFrame(p.from, from) && includesFrame(p.to, to))) continue
    const nearby = group.filter(
      (p) => Math.abs(p.b[1] - p.a[1] - global[13]) <= levelTolerance && error(global, p) <= 0.5,
    )
    if (nearby.length >= 2) links.push(nearby)
  }
  return links.sort((a, b) => b.length - a.length).slice(0, maxLinks)
}

function sections(
  matches: Match[],
  global: number[],
  m: number[],
  centre: XYZ,
  radius: number,
  a: Path,
  b: Path,
) {
  const origin = apply(invert(m), ...centre)
  const inside = (p: Match) =>
    withinView(p.a, { centre: origin }, radius) && withinView(p.b, { centre }, radius)
  const tolerance = 0.1
  const support = matches.filter((p) => {
    const before = error(global, p)
    const after = error(m, p)
    if (after > tolerance || after > before + 0.02) return false
    return inside(p) || before - after > tolerance
  })
  const anchors = support.filter(inside)
  if (anchors.length < 8) return null
  const anchor = anchors.reduce((best, p) => (error(m, p) < error(m, best) ? p : best))
  const from = a.section(
    support.map((p) => p.from),
    anchor.from,
    origin,
  )
  const to = b.section(
    support.map((p) => p.to),
    anchor.to,
    centre,
  )
  return from && to ? { from, to } : null
}

function propose(links: Match[][], source: Walk, target: Walk, global: number[], a: Path, b: Path) {
  const results: Proposal[] = []
  const tried = new Set<string>()
  for (const reach of [4, 8, 12])
    for (const [start] of links) {
      const near = links.filter(
        ([p]) =>
          a.linked(start.from, p.from) &&
          b.linked(start.to, p.to) &&
          Math.abs(a.at(start.from) - a.at(p.from)) <= reach &&
          Math.abs(b.at(start.to) - b.at(p.to)) <= reach,
      )
      const key = near.map(([p]) => `${p.from}/${p.to}`).join(' ')
      if (tried.has(key)) continue
      tried.add(key)
      const matches: Match[] = []
      for (const g of near) {
        for (const p of g) {
          if (matches.length >= 96) break
          if (matches.every((q) => distance(q.a, p.a) >= 0.16 && distance(q.b, p.b) >= 0.16)) matches.push(p)
        }
      }
      if (matches.length < 12) continue
      const centre = mean(matches.map((p) => p.b))
      const heights = matches.map((p) => p.b[1])
      if (
        Math.max(...heights) - Math.min(...heights) < 0.6 ||
        !matches.some((p) => matches.some((q) => across(p.b, q.b) >= 1.5))
      )
        continue
      const m = fitLocal(matches)
      if (
        !m ||
        m.some((v) => !Number.isFinite(v) || Math.abs(v) >= 1e7) ||
        Math.abs(m[13] - global[13]) > 0.05 ||
        Math.hypot(m[0] - global[0], m[8] - global[8]) > 0.0524
      )
        continue
      const before = quantile(matches.map((p) => error(global, p)))
      const after = quantile(matches.map((p) => error(m, p)))
      if (before < 0.055 || before - after < 0.018 || after > 0.06) continue
      const radiusMetres = Math.min(
        4,
        round(
          quantile(
            matches.map((p) => across(p.b, centre)),
            0.95,
          ) + 0.9,
        ),
      )
      const bounds = sections(matches, global, m, centre, radiusMetres, a, b)
      if (
        !bounds ||
        source.held.filter((f) => inSection(f, bounds.from)).length < 3 ||
        target.held.filter((f) => inSection(f, bounds.to)).length < 3
      )
        continue
      const check = crossCheck(matches, global)
      if (!check) continue
      const score = (check.beforeMetres - check.afterMetres) * Math.sqrt(check.count)
      results.push({
        matches: new Set(matches),
        ...bounds,
        score,
        transform: rigid(m),
        radiusMetres,
        crossCheck: check,
      })
    }
  const selected: Proposal[] = []
  for (const p of results.sort((a, b) => b.score - a.score)) {
    if (
      selected.some(
        (q) =>
          [...p.matches].filter((link) => q.matches.has(link)).length >
          Math.min(q.matches.size, p.matches.size) * 0.25,
      )
    )
      continue
    selected.push(p)
    if (selected.length === maxViews) break
  }
  return selected
}

function includesFrame(section: Section, frame: number) {
  return frame >= section.firstFrame && frame <= section.lastFrame
}

function inSection(f: WalkFrame, section: Section) {
  return includesFrame(section, f.index)
}

export function withinView(point: XYZ, section: Pick<Section, 'centre'>, radius: number) {
  return Math.abs(point[1] - section.centre[1]) <= 2 && across(point, section.centre) <= radius
}

const tally = (): Tally => ({ agreedBefore: 0, agreedAfter: 0, freeBefore: 0, freeAfter: 0 })

function agrees(hit: ReturnType<typeof compare>) {
  return hit.met > 0 && hit.met >= hit.past && hit.error <= 0.045
}

function improvement(
  frame: WalkFrame,
  target: WalkFrame[],
  section: Section,
  radius: number,
  global: number[],
  local: number[],
) {
  const score = tally()
  const free = new Set<WalkFrame>()
  for (const { point, n } of patches(frame, 32)) {
    if (Math.abs(n[1]) > 0.25 || !withinView(point, section, radius)) continue
    const a = compare(target, apply(global, ...point), rotate(global, n), free)
    const b = compare(target, apply(local, ...point), rotate(local, n), free)
    if (agrees(a)) score.agreedBefore++
    if (agrees(b)) score.agreedAfter++
    if (a.past) score.freeBefore++
    if (b.past) score.freeAfter++
  }
  return score
}

function through({ freeBefore, freeAfter, agreedAfter }: Tally) {
  return freeAfter > freeBefore + Math.max(4, 0.05 * agreedAfter)
}

function loses({ agreedBefore, agreedAfter }: Tally) {
  return agreedBefore - agreedAfter > Math.max(5, 0.1 * agreedBefore)
}

function clearer({ freeBefore, freeAfter, agreedAfter }: Tally) {
  return freeAfter <= 0.25 * agreedAfter && freeAfter <= freeBefore + Math.max(3, 0.015 * agreedAfter)
}

function confirm(extra: WalkFrame[], score: (f: WalkFrame) => Tally) {
  if (!extra.length) return null
  const total = tally()
  let wins = 0,
    losses = 0
  for (const frame of extra) {
    const check = score(frame)
    if (through(check)) return null
    if (loses(check)) losses++
    if (check.agreedAfter - check.agreedBefore >= Math.max(5, 0.1 * check.agreedBefore)) wins++
    total.agreedBefore += check.agreedBefore
    total.agreedAfter += check.agreedAfter
    total.freeBefore += check.freeBefore
    total.freeAfter += check.freeAfter
  }
  const gained = total.agreedAfter - total.agreedBefore
  if (wins < 2 * losses || gained < Math.max(6, 0.1 * total.agreedBefore) || !clearer(total)) return null
  return total
}

function extend(
  path: Path,
  source: Walk,
  target: Walk,
  section: Section,
  other: Section,
  radius: number,
  global: number[],
  local: number[],
) {
  const opposite = target.fit.filter((f) => inSection(f, other))
  const fit =
    opposite.length > 18
      ? Array.from({ length: 18 }, (_, i) => opposite[Math.round((i * (opposite.length - 1)) / 17)])
      : opposite
  const check = target.held.filter((f) => inSection(f, other))
  const out = { ...section, extensions: [] as Extension[] }
  for (const key of ['firstFrame', 'lastFrame'] as const) {
    const step = key === 'firstFrame' ? -1 : 1
    const origin = section[key]
    const distance = (index: number) => step * (path.at(index) - path.at(origin))
    const adjacent = source.fit.filter(
      (f) =>
        path.linked(origin, f.index) &&
        step * (f.index - origin) > 0 &&
        distance(f.index) <= Math.min(4.5, radius * 1.5),
    )
    if (step < 0) adjacent.reverse()
    const fittingFrames: number[] = []
    let end = origin,
      misses = 0
    for (const frame of adjacent.slice(0, 16)) {
      if (distance(frame.index) - distance(end) > 1.8) break
      const votes = improvement(frame, fit, section, radius, global, local)
      if (loses(votes) || through(votes)) break
      if (
        votes.agreedAfter - votes.agreedBefore >= Math.max(5, 0.08 * votes.agreedBefore) &&
        votes.freeAfter <= 0.25 * votes.agreedAfter
      ) {
        fittingFrames.push(frame.index)
        end = frame.index
        misses = 0
      } else if (++misses > 1) break
    }
    if (end === origin) continue
    const firstFrame = Math.min(origin, end),
      lastFrame = Math.max(origin, end)
    const extra = source.held.filter((f) => f.index > firstFrame && f.index < lastFrame)
    const score = confirm(extra, (f) => improvement(f, check, section, radius, global, local))
    if (!score) continue
    out[key] = end
    out.extensions.push({
      firstFrame,
      lastFrame,
      fittingFrames,
      heldFrames: extra.map((f) => f.index),
      ...score,
    })
  }
  return out
}

function checkSide(
  source: WalkFrame[],
  target: WalkFrame[],
  section: Section & { extensions: Extension[] },
  radius: number,
  global: number[],
  local: number[],
) {
  const free = new Set<WalkFrame>()
  const cameras: WalkFrame[] = []
  const shared = new Map<number, Map<number, number>>()
  let uprightSamples = 0,
    agreedBefore = 0,
    agreedAfter = 0,
    freeBefore = 0,
    freeAfter = 0
  let cos = 0,
    sin = 0
  const gained: XYZ[] = []
  for (const f of source) {
    const initial = agreedAfter
    for (const { point, n } of patches(f, source.length)) {
      if (Math.abs(n[1]) > 0.25 || !withinView(point, section, radius)) continue
      uprightSamples++
      const a = compare(target, apply(global, ...point), rotate(global, n), free)
      const b = compare(target, apply(local, ...point), rotate(local, n), free)
      if (a.past) freeBefore++
      if (b.past) freeAfter++
      const before = agrees(a)
      if (before) agreedBefore++
      if (!agrees(b)) continue
      agreedAfter++
      if (b.offset && Math.abs(b.offset.gap) <= 0.045) {
        const votes = shared.get(f.index) ?? new Map<number, number>()
        const id = b.offset.view.index
        votes.set(id, (votes.get(id) ?? 0) + 1)
        shared.set(f.index, votes)
      }
      if (!before) gained.push(point)
      const [x, , z] = n
      cos += (x * x - z * z) / (x * x + z * z)
      sin += (2 * x * z) / (x * x + z * z)
    }
    if (agreedAfter - initial >= 5) cameras.push(f)
  }
  const side: Side = {
    ...section,
    heldFrames: source.map((f) => f.index),
    supportingFrames: cameras.map((f) => f.index),
    uprightSamples,
    agreedBefore,
    agreedAfter,
    freeBefore,
    freeAfter,
  }
  const heights = gained.map((p) => p[1])
  const constrained = (1 - Math.hypot(cos, sin) / Math.max(1, agreedAfter)) / 2
  const enough =
    cameras.length >= 3 &&
    cameras.some((a) => cameras.some((b) => apart(a, b))) &&
    agreedAfter >= 40 &&
    constrained >= 0.08 &&
    Math.max(...heights) - Math.min(...heights) >= 0.8 &&
    gained.some((p) => across(gained[0], p) >= 1.2)
  const better = agreedAfter >= agreedBefore + Math.max(12, 0.1 * agreedBefore)
  const clear = clearer(side)
  return { side, enough, better, clear, shared }
}

function picturesFor(
  first: ReturnType<typeof checkSide>,
  second: ReturnType<typeof checkSide>,
  a: WalkFrame[],
  b: WalkFrame[],
) {
  const pairs = []
  for (const from of a) {
    if (!first.side.supportingFrames.includes(from.index)) continue
    for (const to of b) {
      if (!second.side.supportingFrames.includes(to.index)) continue
      const direct = first.shared.get(from.index)?.get(to.index) ?? 0
      const reverse = second.shared.get(to.index)?.get(from.index) ?? 0
      if (direct + reverse < 12) continue
      pairs.push({ from, to, score: Math.sqrt(direct * reverse) + (direct + reverse) / 8 })
    }
  }
  const [best, ...others] = pairs.sort((p, q) => q.score - p.score)
  if (!best) return []
  const pictures = [{ from: best.from.index, to: best.to.index }]
  let top = 0
  for (const { from, to, score } of others) {
    if (score < best.score * 0.12) break
    if (from === best.from || to === best.to) continue
    const sameDirection = Math.max(cosine(best.from, from), cosine(best.to, to))
    const rank = score * (1.5 - 0.5 * sameDirection)
    if (rank > top) {
      top = rank
      pictures[1] = { from: from.index, to: to.index }
    }
  }
  return pictures
}

function covers(view: LocalView, gap: LocalGap) {
  return (['from', 'to'] as const).every((key) => {
    const { frame, at } = gap[key]
    const side = view[key]
    return side.firstFrame <= frame && frame <= side.lastFrame && withinView(at, side, view.radiusMetres)
  })
}

function disagree(a: LocalView, b: LocalView) {
  if (a === b) return false
  for (const side of ['from', 'to'] as const) {
    const first = a[side].supportingFrames,
      second = b[side].supportingFrames
    if (first.filter((f) => second.includes(f)).length * 2 < Math.min(first.length, second.length))
      return false
    if (!withinView(a[side].centre, b[side], Math.max(a.radiusMetres, b.radiusMetres))) return false
  }
  return [a.from.centre, b.from.centre].some(
    (p) => distance(apply(a.transform, ...p), apply(b.transform, ...p)) > 0.12,
  )
}

function narrow(p: Proposal, global: number[], a: Path, b: Path) {
  const details = [...p.matches].filter(
    (m) => withinView(m.b, p.to, p.radiusMetres) && withinView(m.a, p.from, p.radiusMetres),
  )
  const worse = details.filter((m) => error(p.transform, m) > error(global, m))
  if (
    worse.length < 3 ||
    new Set(worse.map((m) => m.from)).size < 2 ||
    new Set(worse.map((m) => m.to)).size < 2
  )
    return null
  const radius = round(Math.min(...worse.map((m) => across(p.to.centre, m.b))) - 0.5)
  const inner = details.filter((m) => withinView(m.b, p.to, radius) && withinView(m.a, p.from, radius))
  if (
    inner.length < Math.max(12, details.length / 2) ||
    quantile(inner.map((m) => error(global, m) - error(p.transform, m))) < 0.018
  )
    return null
  const bounds = sections(inner, global, p.transform, p.to.centre, radius, a, b)
  return bounds ? { ...p, ...bounds, radiusMetres: radius } : null
}

export function compareLocally(
  seeds: Match[][],
  groups: Match[][],
  source: Walk,
  target: Walk,
  global: number[],
  gap: LocalGap | null,
) {
  const local: LocalComparison = {
    use: 'comparison-only',
    gapView: null,
    motionBreaks: { from: source.breaks, to: target.breaks },
    views: [],
    declined: [],
  }
  const x = path(source),
    y = path(target)
  const links = seeds
    .slice(0, maxLinks)
    .map((g) => coherent(g, global))
    .filter((g) => g.length)
  const candidates = propose(links, source, target, global, x, y)
  if (candidates.length < maxViews) {
    const spare = remaining(groups, candidates, global)
    const extra = propose(spare, source, target, global, x, y)
    candidates.push(...extra.slice(0, maxViews - candidates.length))
  }
  const check = (basis: Proposal, narrowedFromMetres?: number): string | LocalView => {
    const from = extend(x, source, target, basis.from, basis.to, basis.radiusMetres, global, basis.transform)
    const to = extend(
      y,
      target,
      source,
      basis.to,
      basis.from,
      basis.radiusMetres,
      invert(global),
      invert(basis.transform),
    )
    const p = { ...basis, from, to }
    const a = source.held.filter((f) => inSection(f, p.from))
    const b = target.held.filter((f) => inSection(f, p.to))
    const left = checkSide(a, b, p.from, p.radiusMetres, global, p.transform)
    const right = checkSide(b, a, p.to, p.radiusMetres, invert(global), invert(p.transform))
    const reason =
      !left.clear || !right.clear
        ? 'conflicting_depth'
        : !left.enough || !right.enough
          ? 'limited_views'
          : !left.better || !right.better
            ? 'weak_improvement'
            : null
    if (reason) return reason
    const pictures = picturesFor(left, right, a, b)
    if (!pictures.length) return 'limited_views'
    return {
      ...(narrowedFromMetres === undefined ? {} : { narrowedFromMetres }),
      id: `local-${local.views.length + 1}`,
      pictures,
      from: left.side,
      to: right.side,
      transform: p.transform,
      radiusMetres: p.radiusMetres,
      landmarks: p.matches.size,
      crossCheck: p.crossCheck,
    }
  }
  const narrower: Proposal[] = []
  for (const p of candidates) {
    const result = check(p)
    if (typeof result !== 'string') local.views.push(result)
    else if (result === 'weak_improvement') narrower.push(p)
    else local.declined.push({ from: p.from.frame, to: p.to.frame, reason: result })
  }
  for (const p of narrower) {
    const crop = narrow(p, global, x, y)
    const result = crop ? check(crop, p.radiusMetres) : 'weak_improvement'
    if (typeof result !== 'string') local.views.push(result)
    else local.declined.push({ from: p.from.frame, to: p.to.frame, reason: result })
  }
  local.views = local.views.filter((view) => {
    if (!local.views.some((other) => disagree(view, other))) return true
    local.declined.push({ from: view.from.frame, to: view.to.frame, reason: 'competing_views' })
    return false
  })
  if (gap) local.gapView = local.views.find((view) => covers(view, gap))?.id ?? null
  return local
}
