import type { Scan, XYZ } from './capture.ts'
import { damagedNote } from './geometry.ts'
import {
  along,
  bestSight,
  classesAt,
  type Collision,
  dot,
  inspect,
  minus,
  named,
  type Piece,
  type Reason,
  round,
  type RouteGeometry,
  routeLimits,
  type Sight,
  type Spent,
  size,
  type State,
  stepMetres,
  tidy,
  unit,
} from './obstruct.ts'
import { type Anchor, type Document, geometryOf, type Vertex, type Weakness } from './proposal.ts'
import { type OpenedScan, Refusal, sampleReference } from './recording.ts'
import { endVariance, limits as sizeLimits, pickEnd, sharedSigma } from './size.ts'
import { toUpright, uprightTurn } from './upright.ts'

export { routeGeometry, routeLimits } from './obstruct.ts'

export type Slack = { metres: number } | { percent: number }
export type RouteOptions = {
  radiusMetres?: number
  clearanceMetres?: number
  slack?: Slack
  soldMetres?: number[]
}
export type RouteWanted = { document: Document; path: string }
type PathLine = ReturnType<typeof geometryOf>['paths'][number]['vertices']
const bad = (message: string) => new Refusal('invalid_number', message, 'request')
function readOptions(options: RouteOptions) {
  const { slack, soldMetres } = options
  const most = routeLimits
  const radius = options.radiusMetres ?? most.radiusMetres
  const clearance = options.clearanceMetres ?? 0
  if (!(radius > 0 && radius <= most.mostRadiusMetres))
    throw bad(
      `Give the radius in metres, above 0 and at most ${most.mostRadiusMetres}. It is half the thickness.`,
    )
  if (!(clearance >= 0 && clearance <= most.mostClearanceMetres))
    throw bad(`Give the clearance in metres, from 0 to ${most.mostClearanceMetres}.`)
  if (slack) {
    const value = 'metres' in slack ? slack.metres : slack.percent
    if (!(Number.isFinite(value) && value >= 0 && value <= 1000))
      throw bad('Give the slack as metres or a percentage, from 0 to 1000.')
  }
  const sold = soldMetres ?? [...most.soldMetres]
  if (
    !sold.length ||
    sold.length > most.mostSold ||
    !sold.every((v) => Number.isFinite(v) && v > 0 && v <= 1e5)
  )
    throw bad(`Give the lengths sold as 1 to ${most.mostSold} numbers of metres above 0.`)
  return {
    radius,
    clearance,
    slack: slack ?? null,
    sold: [...new Set(sold)].sort((a, b) => a - b),
    given: {
      radius: options.radiusMetres !== undefined,
      clearance: options.clearanceMetres !== undefined,
      sold: soldMetres !== undefined,
    },
  }
}
type Options = ReturnType<typeof readOptions>

function sourceOf(document: Document, vertex: Vertex): { anchor: Anchor | null; name: string } {
  if ('point' in vertex)
    return {
      anchor: document.points.find((p) => p.id === vertex.point) ?? null,
      name: `point ${vertex.point}`,
    }
  if ('equipment' in vertex) {
    const e = document.equipment.find((item) => item.id === vertex.equipment)
    return {
      anchor: e && e.anchor === vertex.anchor ? e.position : null,
      name: `${vertex.anchor} of ${vertex.equipment}`,
    }
  }
  return { anchor: vertex, name: 'a place given by hand' }
}

type Doubt = 'assumed' | 'mesh_only' | Weakness

async function evidenceFor(scan: Scan, document: Document, vertices: Vertex[], line: PathLine) {
  return Promise.all(
    vertices.map(async (vertex, i) => {
      const { weakEvidence } = line[i]
      const { anchor, name } = sourceOf(document, vertex)
      const source = anchor?.status === 'observed' ? anchor.source : undefined
      if (!source || source.kind === 'mesh') {
        const because: Doubt[] = [source ? 'mesh_only' : 'assumed']
        return { name, source: source?.kind ?? null, end: null, off: null, because }
      }
      const pick = source.kind === 'pixel' ? source : source.reference[source.end][source.pair - 1]
      const end = await pickEnd(scan, { frame: pick.frame, x: pick.x, y: pick.y }, `Vertex ${i}`)
      const because: Doubt[] = weakEvidence
      return { name, source: source.kind, end, off: minus((anchor as Anchor).at, end.world), because }
    }),
  )
}

function withoutRepeats(document: Document, vertices: Vertex[], placed: PathLine) {
  const groups: number[][] = []
  for (const [i, v] of placed.entries()) {
    const last = groups.at(-1)
    if (last && size(minus(placed[last[0]].at, v.at)) < 1e-6) last.push(i)
    else groups.push([i])
  }
  const firm = (i: number) => {
    const { anchor } = sourceOf(document, vertices[i])
    if (anchor?.status !== 'observed') return 3
    return anchor.source?.kind === 'mesh' ? 2 : placed[i].weakEvidence.length ? 1 : 0
  }
  return groups.map((group) => ({
    first: group[0],
    index: group.reduce((best, i) => (firm(i) < firm(best) ? i : best)),
    joined: group.find((i) => placed[i].equipment || placed[i].point) ?? group[0],
  }))
}

async function measured(
  scan: Scan,
  document: Document,
  vertices: Vertex[],
  placed: PathLine,
  indexes: number[],
) {
  const evidence = await evidenceFor(scan, document, vertices, placed)
  const line = placed.map((v) => v.at)
  const doubts = (among: number[]) =>
    among.flatMap((vertex) => {
      const { because } = evidence[vertex]
      return because.length ? [{ vertex: indexes[vertex], because }] : []
    })
  const variance = (i: number, pull: XYZ) => {
    const { end, off, because } = evidence[i]
    const strength = size(pull)
    if (!end || !off || because.length) return null
    if (!strength) return 0
    const { depth, pick } = endVariance(scan, end, unit(pull))
    return (depth + pick) * strength ** 2 + dot(off, pull) ** 2
  }
  const directions = line.slice(1).map((p, i) => unit(minus(p, line[i])))
  const common = (i: number) => {
    const [a, b] = [evidence[i].end, evidence[i + 1].end]
    return a && b ? Math.hypot(...Object.values(sharedSigma(a, b, 'line'))) : null
  }
  const covered = (parts: (number | null)[], shared: (number | null)[]) => {
    if ([...parts, ...shared].includes(null)) return null
    const ends = (parts as number[]).reduce((n, v) => n + v, 0)
    const both = (shared as number[]).reduce((n, v) => n + v, 0)
    return round(sizeLimits.coverageFactor * Math.sqrt(ends + both ** 2))
  }
  const pulls = new Map<string, { vertex: number; pull: XYZ }>()
  for (const [i, { end }] of evidence.entries()) {
    const key = end ? `${end.frame} ${end.x} ${end.y}` : `${i}`
    const zero: XYZ = [0, 0, 0]
    const pull = minus(directions[i - 1] ?? zero, directions[i] ?? zero)
    const known = pulls.get(key)
    if (known) known.pull = along(known.pull, pull, 1)
    else pulls.set(key, { vertex: i, pull })
  }
  return {
    segments: directions.map((u, i) => ({
      plusMinusMetres: covered([variance(i, u), variance(i + 1, u)], [common(i)]),
      unknownFrom: doubts([i, i + 1]),
    })),
    total: {
      plusMinusMetres: covered(
        [...pulls.values()].map(({ vertex, pull }) => variance(vertex, pull)),
        directions.map((_, i) => common(i)),
      ),
      unknownFrom: doubts([...evidence.keys()]),
    },
    vertices: evidence.map(({ name, source, end }) => ({
      name,
      source,
      ...(end
        ? {
            frame: end.frame,
            time: round(end.time),
            depthMetres: round(end.depth),
            depthPlusMinusMetres: round(sizeLimits.coverageFactor * end.sigmaDepth),
          }
        : {}),
    })),
  }
}

function buying(length: number, { slack, sold, given }: Options) {
  const extra = !slack ? 0 : 'metres' in slack ? slack.metres : (length * slack.percent) / 100
  const needed = round(round(length) + round(extra))
  const chosen = sold.find((v) => v >= needed) ?? null
  const reason = !slack ? 'slack (none chosen)' : 'metres' in slack ? 'slack' : `slack, ${slack.percent}%`
  const sum = `${round(length)} m path + ${round(extra)} m ${reason} = ${needed} m`
  return {
    slack: {
      metres: round(extra),
      ...(slack && 'percent' in slack ? { percent: slack.percent } : {}),
      chosen: !!slack,
    },
    neededMetres: needed,
    purchaseMetres: chosen,
    spareMetres: chosen === null ? null : round(chosen - needed),
    sold: { metres: sold, from: given.sold ? 'given' : 'default' },
    rounding: 'Up to the next length sold, never down.',
    arithmetic:
      chosen === null
        ? `${sum}, longer than the longest length sold, ${sold[sold.length - 1]} m. Give longer lengths, or plan a join.`
        : `${sum}, bought as ${chosen} m`,
  }
}

export async function checkRoute(
  opened: OpenedScan,
  scan: Scan,
  geometry: RouteGeometry,
  { document, path: id }: RouteWanted,
  given: RouteOptions = {},
  spent: Spent = { pairs: 0, readings: 0 },
) {
  const options = readOptions(given)
  const { radius, clearance } = options
  const { paths } = geometryOf(document)
  const path = paths.find((p) => p.id === id)
  const stored = document.paths.find((p) => p.id === id)
  if (!path || !stored)
    throw new Refusal(
      'path_not_found',
      paths.length
        ? `There is no path "${id}" here. Choose one of ${paths
            .slice(0, 20)
            .map((p) => p.id)
            .join(', ')}.`
        : `There is no path "${id}" here, and no other path. Add one with ./kumo proposal revise.`,
      'request',
      { paths: paths.slice(0, 20).map((p) => ({ id: p.id, name: p.name })) },
    )
  const kept = withoutRepeats(document, stored.vertices, path.vertices)
  const placed: PathLine = kept.map(({ index }) => path.vertices[index])
  const line = placed.map((v) => v.at)
  const lengths = line.slice(1).map((p, i) => size(minus(p, line[i])))
  const length = lengths.reduce((n, v) => n + v, 0)
  if (!(length > 1e-4))
    throw new Refusal(
      'empty_path',
      `Path "${id}" has no length: every vertex is the same place. Move one.`,
      'request',
    )
  if (length > routeLimits.mostPathMetres)
    throw new Refusal(
      'path_too_long',
      `Path "${id}" is ${round(length)} m. Kumo checks up to ${routeLimits.mostPathMetres} m at a time, so split it.`,
      'request',
    )
  const nodes: XYZ[] = [line[0]]
  const pieces: Piece[] = []
  for (const [segment, long] of lengths.entries()) {
    const count = Math.ceil(long / stepMetres - 1e-9)
    for (let k = 1; k <= count; k++) {
      nodes.push(
        k === count
          ? line[segment + 1]
          : along(line[segment], minus(line[segment + 1], line[segment]), k / count),
      )
      pieces.push({
        segment,
        a: nodes.length - 2,
        b: nodes.length - 1,
        span: 0,
        state: 'unknown',
        reason: null,
        collision: null,
        end: false,
        contact: false,
        near: null,
        gap: Infinity,
        leaving: false,
        views: 0,
      })
    }
  }
  const arc = new Float64Array(nodes.length)
  for (let i = 1; i < nodes.length; i++) arc[i] = arc[i - 1] + size(minus(nodes[i], nodes[i - 1]))

  const { ready, damaged } = geometry
  const { spans, depth } = await inspect(scan, geometry, nodes, arc, pieces, options, spent)

  const seenIn = (sight: Sight | undefined) => {
    if (!sight) return null
    const f = scan.frames[sight.frame]
    const [x, y] = toUpright(f, uprightTurn(scan, sight.frame), [Math.round(sight.x), Math.round(sight.y)])
    const { sampleId } = sampleReference(opened, 'image', sight.frame)
    return { frame: sight.frame, time: round(f.time), sampleId, x, y }
  }
  const totals: Record<State, number> = { clear: 0, touching: 0, blocked: 0, unknown: 0 }
  const reasons: Partial<Record<Reason, number>> = {}
  const uncertainty = await measured(
    scan,
    document,
    kept.map(({ index }) => stored.vertices[index]),
    placed,
    kept.map(({ index }) => index),
  )
  const later: { hidden: Sight; metres: number; target: Record<string, unknown> }[] = []
  const wanted: { collision: Collision; target: Record<string, unknown> }[] = []
  const segments = lengths.map((long, segment) => {
    const own = pieces.filter((p) => p.segment === segment)
    const base = own.length ? arc[own[0].a] : 0
    const groups: Piece[][] = []
    for (const piece of own) {
      const last = groups.at(-1)
      if (last?.[0].state === piece.state && last[0].reason === piece.reason) last.push(piece)
      else groups.push([piece])
    }
    const stretches = groups.map((group) => {
      const [first, last] = [group[0], group[group.length - 1]]
      const { state, reason } = first
      const stretch = arc[last.b] - arc[first.a]
      totals[state] += stretch
      if (reason && state === 'unknown') reasons[reason] = (reasons[reason] ?? 0) + stretch
      const place = {
        state,
        fromMetres: round(arc[first.a] - base),
        toMetres: round(arc[last.b] - base),
        lengthMetres: round(stretch),
        from: tidy(nodes[first.a]),
        to: tidy(nodes[last.b]),
      }
      if (state === 'clear') return { ...place, fewestViews: Math.min(...group.map((p) => p.views)) }
      if (state === 'touching') {
        const found = new Map(
          group.flatMap(({ near }) => {
            const surface = near && (near.from === 'mesh' ? named(near) : { from: 'depth' })
            return surface ? [[JSON.stringify(surface), surface]] : []
          }),
        )
        return {
          ...place,
          surfaces: [...found.values()],
          ...(group.some((p) => p.end) ? { endContact: true } : {}),
          fewestViews: Math.min(...group.map((p) => p.views)),
        }
      }
      if (state === 'blocked') {
        const found = new Map<string, Record<string, unknown>>()
        for (const { collision } of group) {
          if (!collision) continue
          const surface = named(collision.element)
          const key = `${collision.kind} ${JSON.stringify(surface)}`
          if (found.has(key)) continue
          const target = {
            kind: collision.kind,
            ...surface,
            point: tidy(collision.point),
            ...(collision.kind === 'within_clearance'
              ? { gapMetres: round(Math.max(0, collision.gap - radius)) }
              : {}),
            ...(collision.endFace ? { endFace: collision.endFace } : {}),
            seenIn: null,
          }
          found.set(key, target)
          wanted.push({ collision, target })
        }
        return { ...place, hits: [...found.values()] }
      }
      const middle = group[group.length >> 1]
      const { hidden } = spans[middle.span]
      const unseen = { ...place, reason: reason ?? 'uncertain' }
      if (reason === 'hidden' && hidden) later.push({ hidden, metres: stretch, target: unseen })
      return unseen
    })
    const delta = minus(line[segment + 1], line[segment])
    return {
      index: kept[segment + 1].first - 1,
      from: line[segment],
      to: line[segment + 1],
      lengthMetres: round(long),
      riseMetres: round(delta[1]),
      levelMetres: round(Math.hypot(delta[0], delta[2])),
      ...uncertainty.segments[segment],
      stretches,
    }
  })
  for (const { collision, target } of wanted.slice(0, 40))
    target.seenIn = seenIn((await bestSight(scan, collision)) ?? undefined)
  const covers = later.sort((a, b) => b.metres - a.metres).slice(0, 8)
  const labels = ready
    ? classesAt(
        ready.mesh,
        ready.normals,
        covers.map(({ hidden }) => hidden.world),
      )
    : []
  for (const [i, { hidden, target }] of covers.entries())
    target.hiddenBy = {
      from: 'depth',
      ...(labels[i] ? { class: labels[i] } : {}),
      point: tidy(hidden.world),
      seenIn: seenIn(hidden),
    }
  const vertices = placed.map((v, i) => ({
    index: kept[i].index,
    ...v,
    evidence: uncertainty.vertices[i],
  }))
  const joints = [kept[0], kept[kept.length - 1]].map(({ joined }) => path.vertices[joined])
  const ends = [vertices[0], vertices[vertices.length - 1]].map((v, k) => ({
    end: k ? 'finish' : 'start',
    at: v.at,
    status: v.status,
    weakEvidence: v.weakEvidence,
    connectsTo: joints[k].equipment
      ? { equipment: joints[k].equipment, anchor: joints[k].anchor }
      : joints[k].point
        ? { point: joints[k].point }
        : null,
  }))
  const blocked = segments.flatMap((s) =>
    s.stretches.flatMap((t) =>
      'hits' in t ? [{ segment: s.index, fromMetres: t.fromMetres, toMetres: t.toMetres, hits: t.hits }] : [],
    ),
  )
  const words: Record<Reason, string> = {
    outside_view: 'no camera looked there',
    no_depth: 'cameras looked there but recorded no usable depth',
    hidden: 'something stood in front of it in every view',
    too_close:
      'it runs nearer to a surface than the scan can tell apart, so it may pass through. Move it out by 0.02 m',
    leaving:
      'it meets or leaves a surface it lies on, which is nearer there than the clearance. If that is expected, ask for less clearance',
    sampled:
      'only some of the pictures that show it were checked, because there are so many. Check a shorter part',
    uncertain: 'the depth readings there were too few or disagreed, or it runs just behind a surface',
  }
  const doubtWords: Record<Doubt, string> = {
    assumed: 'assumed',
    mesh_only: 'from the mesh, which records no error',
    edge: 'picked on an edge between two surfaces',
    low_confidence: 'low depth confidence',
  }
  const purchase = buying(length, options)
  const attention = [
    ...(damaged
      ? [
          {
            code: 'damaged_sections_left_out',
            message: `${damagedNote(damaged)} Something there may be missed.`,
          },
        ]
      : []),
    ...blocked.map(({ segment, fromMetres, toMetres, hits }) => {
      const face = hits.every((h) => h.endFace) ? hits[0]?.endFace : undefined
      return {
        code: 'blocked',
        message: `Segment ${segment} is blocked from ${fromMetres} to ${toMetres} m along it. ${
          face
            ? `The ${face} sits on the surface that is nearer than the clearance. If that is expected, ask for less clearance.`
            : 'Move the path there.'
        }`,
      }
    }),
    ...Object.entries(reasons).map(([reason, metres]) => ({
      code: 'unknown',
      reason,
      metres: round(metres),
      message: `${round(metres)} m is unknown: ${words[reason as Reason]}. Look at it on site.`,
    })),
    ...(clearance > 0 && reasons.uncertain
      ? [
          {
            code: 'clearance_near_surface',
            message: `You asked for ${clearance} m of free space all round. That can turn a run within about 0.1 m of a surface unknown. If it is meant to run along that surface, check it again without clearance to see how much stays unknown.`,
          },
        ]
      : []),
    ...ends.flatMap(({ end, status, weakEvidence, connectsTo }) => [
      ...(status === 'assumed'
        ? [{ code: 'assumed_end', message: `The ${end} is an assumed place, not one seen in the scan.` }]
        : []),
      ...(weakEvidence.length
        ? [
            {
              code: 'weak_end',
              message: `The ${end} was seen, but not firmly: ${weakEvidence.map((w) => doubtWords[w]).join(' and ')}. Pick it again in a clearer view.`,
            },
          ]
        : []),
      ...(connectsTo
        ? []
        : [{ code: 'loose_end', message: `The ${end} is not joined to any equipment or named point.` }]),
    ]),
    ...(uncertainty.total.plusMinusMetres === null
      ? [
          {
            code: 'unknown_error',
            message: `The length is exact for this proposal, but its error in the real room is unknown, because these vertices have no firm depth reading: ${uncertainty.total.unknownFrom.map((u) => `${u.vertex} (${u.because.map((b) => doubtWords[b]).join(', ')})`).join(', ')}.`,
          },
        ]
      : []),
    ...(purchase.purchaseMetres === null
      ? [{ code: 'longer_than_sold', message: 'No length sold is long enough.' }]
      : []),
  ]
  const only =
    'Only scanned surfaces and recorded depth were checked. Glass, shiny and thin things can be missing from a scan, and proposed equipment is not checked. This does not say the run can be installed.'
  return {
    path: { id: path.id, name: path.name, kind: path.kind },
    units: 'metres' as const,
    length: {
      totalMetres: round(length),
      riseMetres: round(segments.reduce((n, s) => n + Math.max(0, s.riseMetres), 0)),
      fallMetres: round(segments.reduce((n, s) => n + Math.max(0, -s.riseMetres), 0)),
      levelMetres: round(segments.reduce((n, s) => n + s.levelMetres, 0)),
      ...uncertainty.total,
      coverage: uncertainty.total.plusMinusMetres === null ? null : 0.95,
    },
    purchase,
    summary: {
      result: blocked.length ? 'blocked' : totals.unknown > 1e-6 ? 'partly_unknown' : 'no_obstruction_found',
      blockedPlaces: blocked.length,
      metres: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round(v)])) as Record<
        State,
        number
      >,
      unknownBecause: Object.fromEntries(Object.entries(reasons).map(([k, v]) => [k, round(v)])),
      attention,
      checked: only,
    },
    ends,
    vertices,
    segments,
    assumptions: {
      radiusMetres: radius,
      radiusFrom: options.given.radius ? 'given' : 'default',
      clearanceMetres: clearance,
      clearanceFrom: options.given.clearance ? 'given' : 'default',
      surfaceToleranceMetres: routeLimits.surfaceMetres,
      endToleranceMetres: round(Math.min(routeLimits.endMetres, routeLimits.endShare * length)),
      checkedAgainst: { mesh: !!ready, depth, frames: scan.frames.length },
      ...(ready ? { meshFacing: ready.winding } : {}),
      recordingStatus: opened.status,
    },
  }
}
export type Route = Awaited<ReturnType<typeof checkRoute>>

export function compareRoutes(from: Route, to: Route) {
  const side = (r: Route) => ({
    lengthMetres: r.length.totalMetres,
    plusMinusMetres: r.length.plusMinusMetres,
    neededMetres: r.purchase.neededMetres,
    purchaseMetres: r.purchase.purchaseMetres,
    result: r.summary.result,
    blockedPlaces: r.summary.blockedPlaces,
    blockedMetres: r.summary.metres.blocked,
    unknownMetres: r.summary.metres.unknown,
    touchingMetres: r.summary.metres.touching,
    clearMetres: r.summary.metres.clear,
  })
  const [a, b] = [side(from), side(to)]
  const change = Object.fromEntries(
    Object.entries(a).flatMap(([key, before]) => {
      const after = b[key as keyof typeof b]
      if (key === 'result' || key === 'plusMinusMetres') return []
      return [[key, typeof before === 'number' && typeof after === 'number' ? round(after - before) : null]]
    }),
  )
  return { from: a, to: b, change }
}

export function briefRoute(route: Route) {
  const { length, purchase, summary, segments } = route
  const { metres, blockedPlaces, result } = summary
  const damaged = summary.attention.find((a) => a.code === 'damaged_sections_left_out')
  const error =
    length.plusMinusMetres === null
      ? 'How far that is out in the real room is unknown'
      : `In the real room it may differ by ${length.plusMinusMetres} m`
  const stretches = segments.flatMap(({ index, stretches }) =>
    stretches.map((stretch) => ({ segment: index, ...stretch })),
  )
  const place = ({ segment, fromMetres, toMetres }: (typeof stretches)[number]) => ({
    segment,
    fromMetres,
    toMetres,
  })
  const longest = (a: { lengthMetres: number }, b: { lengthMetres: number }) =>
    b.lengthMetres - a.lengthMetres
  return {
    result,
    say: [
      `The path is ${length.totalMetres} m long, with ${length.riseMetres} m up and ${length.fallMetres} m down. ${error}.`,
      purchase.purchaseMetres === null
        ? `No length sold is long enough: ${purchase.arithmetic}`
        : `Buy ${purchase.purchaseMetres} m: ${purchase.arithmetic}.`,
      ...(blockedPlaces
        ? [
            `It is blocked in ${blockedPlaces} place${blockedPlaces > 1 ? 's' : ''}, ${metres.blocked} m in all.`,
          ]
        : []),
      ...(metres.unknown ? [`${metres.unknown} m of it is unknown, so it needs a look on site.`] : []),
      ...(result === 'no_obstruction_found'
        ? [
            damaged
              ? 'Nothing in the part of the scan that could be read is in the way.'
              : 'Nothing in the scan is in the way.',
          ]
        : []),
      ...(damaged ? [damaged.message] : []),
      summary.checked,
    ],
    lengthMetres: length.totalMetres,
    plusMinusMetres: length.plusMinusMetres,
    purchaseMetres: purchase.purchaseMetres,
    metres,
    blocked: stretches
      .flatMap((s) =>
        'hits' in s && s.hits ? [{ ...place(s), lengthMetres: s.lengthMetres, hits: s.hits }] : [],
      )
      .sort(longest)
      .slice(0, 6)
      .map(({ lengthMetres: _, hits, ...where }) => ({ ...where, by: hits.slice(0, 2) })),
    unknown: stretches
      .filter((s) => s.state === 'unknown')
      .sort(longest)
      .slice(0, 6)
      .map((s) => ({ ...place(s), reason: 'reason' in s ? s.reason : 'uncertain' })),
    attention: summary.attention.map((a) => a.message).slice(0, 12),
  }
}
