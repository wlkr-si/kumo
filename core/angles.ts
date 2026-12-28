import { type Alignment, sameRecording } from './align.ts'
import {
  colourGap,
  exposure,
  type Exposure,
  lens,
  rgbAt,
  sampleAt,
  searchPhoto,
  swatch,
} from './anglepatch.ts'
import { placeAt, project } from './camera.ts'
import { relativePhotoSize, type Scan, transform, type XYZ } from './capture.ts'
import { connectedFrames, detailAnchor, detailWindow } from './detail.ts'
import { withinView } from './local.ts'
import { multiply } from './places.ts'
import { Refusal } from './recording.ts'
import { type PickAt, pickEnd } from './size.ts'
import { depthToStored, type Pixel, toUpright, uprightSize, uprightTurn } from './upright.ts'
import { isPose } from './walkframes.ts'

export type AngleSource = { scan: Scan; recordingId: string }
type Location = Awaited<ReturnType<typeof detailAnchor>>
const round = (v: number) => Number(v.toFixed(5))
const gap = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const eye = (m: number[]): XYZ => [m[12], m[13], m[14]]

async function startingRay(scan: Scan, pick: Location, from: Exposure) {
  const { depth, stored, frame } = pick
  const x = (stored[0] * from.width) / from.frame.imageWidth,
    y = (stored[1] * from.height) / from.frame.imageHeight
  const colour = rgbAt(from, x, y)
  const at = (offset: number) => placeAt(from, x, y, depth + offset)
  const step = 0.005
  const samples = Array.from({ length: 101 }, (_, i) => {
    const shift = (i - 50) * step
    return { point: at(shift), depth: depth + shift, weight: 0, frames: [] as number[] }
  })
  const measured = samples[50]
  for (const index of detailWindow(scan, frame)) {
    if (index === frame || !isPose(scan.frames[index])) continue
    const f = lens(scan.frames[index])
    if (!samples.some((s) => project(f, s.point)?.inside)) continue
    const view = await exposure(scan, index)
    for (const s of samples) {
      if (s.depth < 0.15 || s.depth > 5) continue
      const p = project(f, s.point)
      if (!p?.inside) continue
      const seen = sampleAt(view, p.x, p.y)
      if (!seen) continue
      const residual = Math.abs(seen.depth - p.depth) / (0.016 + 0.011 * p.depth)
      if (residual >= 1) continue
      const difference = colourGap(colour, rgbAt(view, p.x, p.y))
      const vote =
        (1 - residual ** 2) * (seen.level === 1 ? 0.85 : 1) * (0.17 + 0.83 / (1 + (difference / 28) ** 2))
      s.weight += vote
      if (vote > 0.4) s.frames.push(index)
    }
  }
  const peak = samples.reduce((a, b) =>
    a.weight > b.weight || (a.weight === b.weight && Math.abs(a.depth - depth) < Math.abs(b.depth - depth))
      ? a
      : b,
  )
  const usePeak =
    peak.weight > Math.max(3, measured.weight * 1.55) &&
    peak.frames.length >= 4 &&
    Math.abs(peak.depth - depth) > 0.02 &&
    scan.frames[peak.frames[peak.frames.length - 1]].time - scan.frames[peak.frames[0]].time >= 0.5
  const chosen = usePeak ? peak : measured
  return {
    point: chosen.point,
    patch: swatch(from, [x, y], chosen.depth, !usePeak || measured.frames.length >= 2),
    evidence: {
      recordedDepthMetres: depth,
      recordedSupport: measured.frames,
      searchDepthMetres: chosen.depth,
      searchSupport: chosen.frames,
      shifted: usePeak,
    },
  }
}

function direction(from: XYZ, at: XYZ): XYZ {
  const d = Math.max(0.001, gap(from, at))
  return [(from[0] - at[0]) / d, (from[1] - at[1]) / d, (from[2] - at[2]) / d]
}

function separation(a: XYZ, b: XYZ) {
  return (2 * Math.asin(Math.min(1, gap(a, b) / 2)) * 180) / Math.PI
}

function mapped(
  found: Alignment | undefined,
  from: number,
  to: number,
  origin: XYZ,
  point: XYZ,
  pose: number[],
) {
  if (!found) return { point, pose, radius: 0.085, method: 'recording', local: undefined }
  const local = found.walk?.local.views.find(
    (v) =>
      from >= v.from.firstFrame &&
      from <= v.from.lastFrame &&
      to >= v.to.firstFrame &&
      to <= v.to.lastFrame &&
      withinView(origin, v.from, v.radiusMetres) &&
      withinView(point, v.from, v.radiusMetres) &&
      withinView(transform(v.transform, ...point), v.to, v.radiusMetres),
  )
  const m = local?.transform ?? found.transform
  return {
    point: transform(m, ...point),
    pose: multiply(m, pose),
    radius: local ? 0.13 : 0.25,
    method: local ? 'local' : 'join',
    local,
  }
}

function place(scan: Scan, recordingId: string, pixel: PickAt, depth: number) {
  const { frame, x, y } = pixel
  const f = scan.frames[frame],
    turn = uprightTurn(scan, frame),
    size = uprightSize(f, turn)
  const pixelsPerMetre = Math.sqrt(f.intrinsics[0] * f.intrinsics[1]) / depth
  const side = Math.min(...size, Math.max(260, Math.round(pixelsPerMetre * 0.32)))
  const left = Math.max(0, Math.min(size[0] - side, x - Math.floor(side / 2)))
  const top = Math.max(0, Math.min(size[1] - side, y - Math.floor(side / 2)))
  const zoom = [left, top, left + side - 1, top + side - 1]
  return {
    recordingId,
    sampleId: `${recordingId}/image/${frame}`,
    pixel,
    time: f.time,
    turn,
    size,
    depthMetres: depth,
    pixelsPerMetre: Math.round(pixelsPerMetre),
    lookCloser: { room: recordingId, frame, zoom },
  }
}

type PhotoPlace = ReturnType<typeof place>
type Candidate = NonNullable<Awaited<ReturnType<typeof inspect>>>
async function inspect(
  target: AngleSource,
  frame: number,
  reference: ReturnType<typeof mapped>,
  ray: Awaited<ReturnType<typeof startingRay>>,
  at: XYZ,
  angle: number,
) {
  const f = await exposure(target.scan, frame)
  const match = searchPhoto(ray.patch, reference.pose, f, reference.point, reference.radius)
  if (
    !match ||
    match.score < 0.43 ||
    match.corr < 0.5 ||
    match.contrast < 9 ||
    match.colour > 75 ||
    (match.separation !== null && match.separation < -0.04)
  )
    return null
  const stored = depthToStored(f.frame, [match.x, match.y]).map(Math.round) as Pixel
  if (stored[0] < 0 || stored[1] < 0 || stored[0] >= f.frame.imageWidth || stored[1] >= f.frame.imageHeight)
    return null
  const [x, y] = toUpright(f.frame, uprightTurn(target.scan, frame), stored)
  const pixel = { frame, x, y }
  const pick = await pickEnd(target.scan, pixel, 'Other view').catch((e) => {
    if (e instanceof Refusal && e.issue.code === 'missing_depth') return null
    throw e
  })
  if (
    !pick?.level ||
    pick.weak ||
    pick.depth < 0.15 ||
    pick.depth > 5 ||
    Math.abs(pick.depth - match.seen.depth) > 0.035 + 0.014 * pick.depth
  )
    return null
  const { local } = reference
  if (local && !withinView(pick.world, local.to, local.radiusMetres)) return null
  const offsetMetres = gap(pick.world, reference.point)
  if (offsetMetres > reference.radius) return null
  const location = place(target.scan, target.recordingId, pixel, pick.depth)
  const [w, h] = location.size
  const edge = Math.min(x, y, w - 1 - x, h - 1 - y) / Math.min(w, h)
  if (edge < 0.035) return null
  const quality =
    match.score +
    0.11 * Math.min(1, Math.max(0, (match.separation ?? 0) / 0.14)) +
    0.1 * (pick.level - 1) +
    0.14 * Math.min(1, edge / 0.2) +
    0.16 * Math.log2(location.pixelsPerMetre / 900) -
    0.05 * Number(pick.edge)
  return {
    quality,
    offsetMetres,
    at,
    angle,
    location,
    pick,
    match,
    method: reference.method,
    view: local?.id ?? null,
    point: pick.world,
  }
}

function choose(target: AngleSource, options: Candidate[], original: PhotoPlace) {
  const ranked = options
    .map((o) => {
      const support = options
        .filter(
          (p) =>
            p.view === o.view &&
            gap(p.at, o.at) > 0.06 &&
            gap(p.point, o.point) < 0.03 + 0.015 * o.pick.depth,
        )
        .map((p) => p.pick.frame)
        .sort((a, b) => a - b)
      const size = relativePhotoSize(target.scan, o.pick.frame)
      const cautions: string[] = []
      if (o.match.context === null || o.match.context < 0.2) cautions.push('unclear_surroundings')
      if (o.match.score < 0.6) cautions.push('weak_pattern')
      if (o.match.separation === null || o.match.separation < 0.05) cautions.push('ambiguous_pattern')
      if (support.length < 2) cautions.push('few_views')
      if (o.pick.edge) cautions.push('depth_edge')
      const tentative = cautions.length > 0
      const score =
        o.quality +
        0.18 * Math.min(1, support.length / 5) +
        0.34 * Math.min(1.22, size) +
        0.3 * (o.match.context ?? 0) +
        (o.view ? 0.16 : 0) -
        (tentative ? 0.24 : 0)
      return { ...o, score, support, tentative, cautions }
    })
    .sort((a, b) => b.score - a.score || a.pick.frame - b.pick.frame)
  const chosen: typeof ranked = []
  for (const cand of ranked) {
    if (chosen.some((t) => gap(t.at, cand.at) < 0.16 && Math.abs(t.pick.time - cand.pick.time) < 3)) continue
    chosen.push(cand)
    if (chosen.length === 3) break
  }
  return chosen.map(
    ({ location, pick, point, match, support, offsetMetres, method, view, cautions, angle }, index) => {
      const disagreement = chosen.some((o, i) => (i < index || !o.tentative) && gap(o.point, point) > 0.12)
      const tentative = disagreement || cautions.length > 0
      const { pixel, recordingId } = location
      return {
        ...location,
        id: `${location.sampleId}/${pixel.x},${pixel.y}`,
        method,
        view,
        angleDegrees: round(angle),
        scale: round(location.pixelsPerMetre / original.pixelsPerMetre),
        match: {
          correlation: round(match.corr),
          surroundingCorrelation: match.context === null ? null : round(match.context),
          otherPeakGap: match.separation === null ? null : round(match.separation),
          offsetMetres: round(offsetMetres),
          depthLevel: pick.level,
          edge: pick.edge,
          support,
        },
        tentative,
        cautions: disagreement ? [...cautions, 'different_locations'] : cautions,
        buildDetail: tentative ? null : { room: recordingId, pixel, radiusMetres: 0.6, page: true },
      }
    },
  )
}

export async function findAngles(
  source: AngleSource,
  pixel: PickAt,
  other?: { target: AngleSource; found: Alignment },
) {
  const target = other?.target ?? source
  const { scan } = target
  if (other) {
    if (source.recordingId === target.recordingId) throw sameRecording()
    if (other.found.from !== source.recordingId || other.found.to !== target.recordingId)
      throw new Refusal(
        'wrong_alignment',
        'The join does not match these recordings in this order. Align them again.',
        'request',
      )
  }
  const pick = await detailAnchor(source.scan, pixel)
  const from = await exposure(source.scan, pixel.frame)
  const ray = await startingRay(source.scan, pick, from)
  const original = place(source.scan, source.recordingId, pixel, pick.depth)
  const bounds = other ? { first: 0, last: scan.frames.length - 1 } : connectedFrames(scan, pixel.frame)
  const projected = []
  for (let frame = bounds.first; frame <= bounds.last; frame++) {
    const f = scan.frames[frame]
    if (!isPose(f) || (!other && frame === pixel.frame)) continue
    const ref = mapped(other?.found, pixel.frame, frame, pick.world, ray.point, from.pose)
    const camera = lens(f)
    const p = project(camera, ref.point)
    if (!p?.inside) continue
    const start = eye(ref.pose),
      at = eye(camera.pose)
    const angle = separation(direction(start, ref.point), direction(at, ref.point))
    if (angle > 82 || (!other && gap(at, start) < 0.05 && angle < 4)) continue
    projected.push({ frame, ref, at, angle, range: p.depth })
  }
  const options = []
  const sampled = projected.sort((a, b) => a.range - b.range).slice(0, 160)
  for (const { frame, ref, at, angle } of sampled) {
    const found = await inspect(target, frame, ref, ray, at, angle)
    if (found) options.push(found)
  }
  const views = choose(target, options, original)
  const notes = [
    'Compare the original photos. These are possible views of the selected region. They do not prove identity, a connection or a measurement.',
  ]
  if (ray.evidence.shifted)
    notes.push(
      'Other frames favour a different depth along the starting ray. Kumo used it only to search for photos.',
    )
  if (other)
    notes.push(
      'The join guides the search. A local comparison is used only inside its checked area. Saved positions are unchanged.',
    )
  if (views.some((v) => v.cautions.includes('different_locations')))
    notes.push(
      'Some possible views land more than 12 cm apart. The subject or camera tracking may have changed.',
    )
  if (views.some((v) => v.tentative))
    notes.push(
      'Tentative views need a closer look. Compare the surrounding features, depth edges and supporting photos before choosing a pixel.',
    )
  if (!views.length)
    notes.push(
      'No distinct view has enough matching colour, pattern and depth. Try a nearby corner or a less obstructed frame.',
    )
  return {
    kind: 'angles',
    use: 'inspection-only',
    recordingId: source.recordingId,
    searchRecordingId: target.recordingId,
    original,
    ray: ray.evidence,
    search: { ...bounds, projected: projected.length, inspected: sampled.length, matched: options.length },
    views,
    status: views.length ? 'candidates' : 'no_other_view',
    notes,
  } as const
}

export type Angles = Awaited<ReturnType<typeof findAngles>>
