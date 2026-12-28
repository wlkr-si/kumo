import { transform } from './capture.ts'
import { roomRadius } from './detail.ts'
import { bounds } from './geometry.ts'
import { depthUnits, type PointFrame, pointBytes } from './homepoints.ts'
import { floorIndex, type HomePage, type HomePoint, type HomeSelection } from './homeview.ts'
import { withinView } from './local.ts'
import { multiply } from './places.ts'
import { reframe } from './reframe.ts'
import { closeCrop, depthToStored, type Pixel, toUpright, uprightSize } from './upright.ts'
import type { RoomPoints } from './view.ts'

type Source = HomePage['sources'][number]
type Range = { recordingId: string; frame: PointFrame; start: number; end: number }

function address(id: string) {
  if (typeof id !== 'string') return null
  const match = /^([^/]+)\/depth\/(\d+)\/(\d+),(\d+)$/.exec(id)
  if (!match) return null
  const [, room, at, x, y] = match
  const values = [at, x, y].map(Number)
  if (values.some((v, i) => !Number.isSafeInteger(v) || String(v) !== match[i + 2])) return null
  return { room, at: values[0], x: values[1], y: values[2] }
}

export function roomAtPoint(page: HomePage, data: Map<string, Uint8Array>, id: string) {
  const key = address(id)
  if (!key) return null
  const source = page.sources.find((s) => s.recordingId === key.room)
  const bytes = data.get(key.room)
  if (!source || !bytes) return null
  let offset = 0
  for (const frame of source.frames) {
    const end = offset + frame.count * pointBytes
    if (frame.index === key.at) {
      const u = key.x / frame.step,
        v = key.y / frame.step
      for (let i = offset; i < end; i += pointBytes) {
        if (bytes[i] !== u || bytes[i + 1] !== v) continue
        const m = multiply(source.transform, frame.pose)
        const [fx, fy, cx, cy] = frame.lens
        const d = (bytes[i + 2] + bytes[i + 3] * 256) / depthUnits
        const target = transform(m, (d * (u - cx)) / fx, (d * (cy - v)) / fy, -d)
        const floors = page.groups[source.group - 1].floors
        const floor = floorIndex(floors, target[1])
        const selection: HomeSelection = {
          group: source.group,
          floor: floor + 1,
          cut: target[1] <= floors[floor].y + 2.1,
          sources: [source.recordingId],
          look: 'colour',
          view: null,
          placement: 'home',
        }
        const azimuth = (Math.atan2(m[12] - target[0], m[14] - target[2]) * 180) / Math.PI
        const horizontal = Math.hypot(m[12] - target[0], m[14] - target[2])
        const rise = m[13] - target[1]
        const elevation = (Math.atan2(rise, horizontal) * 180) / Math.PI
        const distance = Math.min(roomDistance, Math.max(0.08, Math.hypot(horizontal, rise)))
        return { selection, azimuth, elevation: Math.max(-89, Math.min(89, elevation)), distance }
      }
      return null
    }
    offset = end
  }
  return null
}

export const cutMargin = 0.001
export const markerTolerance = 0.06

type SurfaceHit = { index: number; gap: number } | null

export function markerState(hit: SurfaceHit) {
  if (!hit || hit.gap < -markerTolerance) return 'gap'
  return hit.gap > markerTolerance ? 'covered' : 'visible'
}

export function obstruction(
  hit: SurfaceHit,
  selected: HomePoint,
  observation: (index: number) => HomePoint | null,
) {
  if (!hit || hit.gap <= cutMargin) return null
  const point = observation(hit.index)
  if (!point || point.id === selected.id) return null
  const kind = hit.gap > markerTolerance ? 'covered' : 'overlap'
  return { point, kind, alongViewMetres: hit.gap }
}

export function peekRequest(active: unknown, selected: boolean, covered: boolean) {
  if (typeof active !== 'boolean')
    return {
      ok: false as const,
      code: 'invalid_peek',
      message: 'Use true to open the cut or false to close it.',
    }
  if (active && !selected)
    return { ok: false as const, code: 'no_sample', message: 'Choose a depth point first.' }
  if (active && !covered)
    return {
      ok: false as const,
      code: 'no_obstruction',
      message: 'Wait for the marker to settle at a point with another sample in front.',
    }
  return { ok: true as const, active }
}

export const roomDistance = 7

type RoomAngle = { azimuth: number; elevation: number; distance: number }

export function roomCamera(
  room: RoomAngle,
  selected: number,
  hit: (view: RoomAngle, margin?: number) => SurfaceHit,
  peek = false,
) {
  let best = { azimuth: room.azimuth, elevation: 56, distance: roomDistance }
  let closest = Infinity
  let through: RoomAngle | undefined
  let cutGap = Infinity
  function check(view: RoomAngle) {
    const original = hit(view)
    if (!original) return false
    if (original.index === selected) return true
    const gap = original.gap
    function prefer(error: number, current: number) {
      if (error >= current || current <= markerTolerance) return false
      return current === Infinity || error <= markerTolerance || view.distance === roomDistance
    }
    if (prefer(Math.abs(gap), closest)) {
      closest = Math.abs(gap)
      best = view
    }
    if (gap > cutMargin && prefer(gap, cutGap) && hit(view, cutMargin)?.index === selected) {
      through = view
      cutGap = gap
    }
    return false
  }
  const turns = [0, -32, 32, -67, 67]
  for (const elevation of [56, 43, 67, 30, 77, 18]) {
    for (const turn of turns) {
      const view = { azimuth: room.azimuth + turn, elevation, distance: roomDistance }
      if (check(view)) return view
    }
  }
  for (const tilt of [0, -15, 15, -30, 30, -45, 45]) {
    const elevation = room.elevation + tilt
    if (Math.abs(elevation) > 89) continue
    for (const turn of turns) {
      const view = { azimuth: room.azimuth + turn, elevation, distance: room.distance }
      if (check(view)) return view
    }
  }
  return through && (peek || cutGap <= markerTolerance) ? through : best
}

export function sameHomeView(a: HomeSelection, b: HomeSelection) {
  return (
    a.group === b.group &&
    a.floor === b.floor &&
    a.cut === b.cut &&
    a.look === b.look &&
    a.view === b.view &&
    a.placement === b.placement &&
    a.sources.length === b.sources.length &&
    a.sources.every((id, i) => id === b.sources[i])
  )
}

export function homeFrame(page: HomePage, data: Map<string, Uint8Array>, choice: HomeSelection) {
  const group = page.groups[choice.group - 1]
  const area = page.views.find((v) => v.id === choice.view)
  const sources = page.sources.filter(
    (s) =>
      s.group === choice.group &&
      (!area || area.from.recordingId === s.recordingId || area.to.recordingId === s.recordingId),
  )
  const selected = new Set(choice.sources)
  const capacity = sources.reduce((n, s) => n + (selected.has(s.recordingId) ? s.count : 0), 0)
  const positions = new Float32Array(3 * capacity)
  const normals = new Int8Array(3 * capacity)
  const colors = new Uint8Array(3 * capacity)
  const radii = new Float32Array(capacity)
  const samples = new Uint32Array(capacity)
  const frames: Range[] = []
  const available: Record<string, number> = {}
  let count = 0
  for (const source of sources) {
    const { recordingId } = source
    const side = area && (recordingId === area.from.recordingId ? area.from : area.to)
    const placement =
      area && choice.placement === 'local' && side === area.from ? area.intoGroup : source.transform
    const track =
      choice.placement === 'refined'
        ? page.refinements
            ?.find((r) => r.group === choice.group)
            ?.tracks.find((t) => t.recordingId === recordingId)
        : undefined
    const on = selected.has(recordingId)
    const b = data.get(recordingId)
    if (!b || b.length !== pointBytes * source.count)
      throw new Error('Missing points. Export the home page again.')
    const tint = [1, 3, 5].map((n) => Number.parseInt(source.tint.slice(n, n + 2), 16))
    let first = 0,
      visible = 0
    for (const frame of source.frames) {
      const start = first
      first += frame.count * pointBytes
      if (side && (frame.index < side.firstFrame || frame.index > side.lastFrame)) continue
      const global = multiply(source.transform, frame.pose)
      const m = track
        ? reframe(track, frame.index, frame.time, global)
        : placement === source.transform
          ? global
          : multiply(placement, frame.pose)
      const [fx, fy, cx, cy] = frame.lens
      const begin = count
      for (let i = start; i < first; i += pointBytes) {
        const d = (b[i + 2] + 256 * b[i + 3]) / depthUnits
        const x = (d * (b[i] - cx)) / fx,
          y = (d * (cy - b[i + 1])) / fy
        if (side && area && !withinView(transform(frame.pose, x, y, -d), side, area.radiusMetres)) continue
        const height = global[1] * x + global[5] * y - global[9] * d + global[13]
        const floor = floorIndex(group.floors, height)
        if (choice.floor !== null && choice.floor !== floor + 1) continue
        if (choice.cut && height > group.floors[floor].y + 2.1) continue
        visible++
        if (!on) continue
        const p = count * 3
        const a = b[i + 7] - 127,
          u = b[i + 8] - 127,
          v = b[i + 9] - 127
        const brightness = 0.28 + (0.72 * (b[i + 4] + 2 * b[i + 5] + b[i + 6])) / 1020
        for (let k = 0; k < 3; k++) {
          positions[p + k] = m[k] * x + m[4 + k] * y - m[8 + k] * d + m[12 + k]
          normals[p + k] = Math.max(-127, Math.min(127, Math.round(m[k] * a + m[4 + k] * u + m[8 + k] * v)))
          colors[p + k] = choice.look === 'source' ? tint[k] * brightness : b[i + 4 + k]
        }
        radii[count] = Math.max(1.45 * source.spacing, (1.7 * d) / fx)
        samples[count++] = i
      }
      if (count > begin) frames.push({ recordingId, frame, start: begin, end: count })
    }
    available[recordingId] = visible
  }
  if (!count || (area && (!available[area.from.recordingId] || !available[area.to.recordingId])))
    return {
      ok: false as const,
      code: 'no_samples',
      message: 'No observations here. Choose another recording or show all heights.',
    }
  const cloud: RoomPoints = {
    positions: positions.subarray(0, count * 3),
    normals: normals.subarray(0, count * 3),
    colors: colors.subarray(0, count * 3),
    radii: radii.subarray(0, count),
    bounds: bounds(positions, count * 3),
  }
  function observation(index: number): HomePoint | null {
    if (!Number.isInteger(index) || index < 0 || index >= count) return null
    const range = frames.find((f) => index >= f.start && index < f.end)
    if (!range) return null
    const { recordingId, frame } = range
    const bytes = data.get(recordingId) as Uint8Array
    const i = samples[index]
    const u = bytes[i],
      v = bytes[i + 1]
    const depthMetres = (bytes[i + 2] + bytes[i + 3] * 256) / depthUnits
    const other = area && (area.from.recordingId === recordingId ? area.to : area.from)

    return depthObservation(
      recordingId,
      frame,
      u,
      v,
      depthMetres,
      [positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2]],
      choice,
      other,
    )
  }
  function locate(id: string) {
    const key = address(id)
    if (!key) return null
    const range = frames.find((f) => f.recordingId === key.room && f.frame.index === key.at)
    const bytes = data.get(key.room)
    if (!range || !bytes) return null
    const u = key.x / range.frame.step,
      v = key.y / range.frame.step
    for (let i = range.start; i < range.end; i++)
      if (bytes[samples[i]] === u && bytes[samples[i] + 1] === v) return i
    return null
  }
  return { ok: true as const, cloud, count, available, observation, locate }
}

export function homeAngles(
  cloud: Pick<RoomPoints, 'positions'>,
  stacked: boolean,
  source?: Source,
  picture?: number,
) {
  const p = cloud.positions
  let x = 0,
    z = 0,
    xx = 0,
    zz = 0,
    xz = 0,
    n = 0
  for (let i = 0; i < p.length; i += 3 * Math.max(1, Math.floor(p.length / 30000))) {
    x += p[i]
    z += p[i + 2]
    xx += p[i] * p[i]
    zz += p[i + 2] * p[i + 2]
    xz += p[i] * p[i + 2]
    n++
  }
  const top = (-Math.atan2(2 * (xz * n - x * z), (xx - zz) * n - x * x + z * z) * 90) / Math.PI
  const frame = source?.frames.find((f) => f.index === picture)
  if (source && frame) {
    const m = multiply(source.transform, frame.pose)
    if (Math.hypot(m[8], m[10]) > 0.15)
      return { top, azimuth: (Math.atan2(m[8], m[10]) * 180) / Math.PI, elevation: 38 }
  }
  return stacked ? { top, azimuth: top - 19, elevation: 23 } : { top, azimuth: top - 29, elevation: 55 }
}

export function depthPhoto(
  recordingId: string,
  frame: Pick<PointFrame, 'index' | 'turn' | 'width' | 'height' | 'imageWidth' | 'imageHeight'>,
  pixel: Pixel,
  pixelsPerMetre: number,
) {
  const { turn, index: at } = frame
  const size = uprightSize(frame, turn)
  const stored = depthToStored(frame, pixel)
  const original = toUpright(frame, turn, [
    Math.min(frame.imageWidth - 1, Math.round(stored[0])),
    Math.min(frame.imageHeight - 1, Math.round(stored[1])),
  ])
  const zoom = closeCrop(size, original, pixelsPerMetre)
  return {
    photo: { sampleId: `${recordingId}/image/${at}`, pixel: original, size, turn },
    lookCloser: { room: recordingId, frame: at, zoom },
  }
}

export function depthObservation(
  recordingId: string,
  frame: Omit<PointFrame, 'count'>,
  u: number,
  v: number,
  depthMetres: number,
  position: HomePoint['position'],
  choice: Pick<HomeSelection, 'group' | 'placement' | 'view'>,
  other?: { recordingId: string } | null,
): HomePoint {
  const pixel: Pixel = [u * frame.step, v * frame.step]
  const [fx, fy, cx, cy] = frame.lens
  const recordingPosition = transform(
    frame.pose,
    (depthMetres * (u - cx)) / fx,
    (depthMetres * (cy - v)) / fy,
    -depthMetres,
  )
  const at = frame.index
  const focal =
    frame.step * Math.sqrt((fx * fy * frame.imageWidth * frame.imageHeight) / (frame.width * frame.height))
  const { photo, lookCloser } = depthPhoto(recordingId, frame, pixel, focal / depthMetres)
  const original = photo.pixel
  const sampleId = `${recordingId}/depth/${at}`
  const subject = { room: recordingId, pixel: { frame: at, x: original[0], y: original[1] } }
  const distance = depthMetres * Math.hypot(1, (u - cx) / fx, (cy - v) / fy)
  return {
    id: `${sampleId}/${pixel.join(',')}`,
    sampleId,
    group: choice.group,
    placement: choice.placement,
    view: choice.view,
    recordingId,
    frame: at,
    time: frame.time,
    pixel,
    depthMetres,
    recordingPosition,
    photo,
    lookCloser,
    findAngles: other ? { ...subject, inRoom: other.recordingId } : subject,
    buildDetail: { ...subject, page: true },
    buildRoom:
      distance <= roomRadius.maximum
        ? {
            ...subject,
            page: true,
            scope: 'room',
            ...(distance > roomRadius.usual ? { radiusMetres: roomRadius.maximum } : {}),
          }
        : null,

    position,
  }
}
