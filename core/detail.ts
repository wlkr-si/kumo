import type { Scan, XYZ } from './capture.ts'
import { cameraPath, continuous } from './crossing.ts'
import { centreFrom, heldRegion } from './holdout.ts'
import { Refusal } from './recording.ts'
import { roomJoin } from './rejoin.ts'
import { matchRoom, type OtherWalk } from './roompair.ts'
import { type PickAt, pickEnd, picturePixel } from './size.ts'
import { reconstruct } from './volume.ts'
import { type ColourFrame, cameraPose, depthFrame, isPose, motionBreaks, worldPoint } from './walkframes.ts'

export const detailScopes = ['detail', 'room'] as const
export const trackingModes = ['checked', 'recorded'] as const
export const roomRadius = { usual: 3, maximum: 4.5 } as const
type Scope = (typeof detailScopes)[number]
type Tracking = (typeof trackingModes)[number]
export type DetailRequest = {
  pixel: PickAt
  radiusMetres: number
  scope?: Scope
  tracking?: Tracking
  holdOut?: boolean
}

export function detailRequest(
  pixel: PickAt,
  scope = 'detail',
  radius?: number,
  tracking?: string,
  holdOut?: boolean,
): DetailRequest {
  if (scope !== 'detail' && scope !== 'room')
    throw new Refusal(
      'bad_scope',
      'Choose detail for a close-up or room for the area around the camera.',
      'request',
    )
  if (tracking !== undefined && (scope !== 'room' || (tracking !== 'checked' && tracking !== 'recorded')))
    throw new Refusal(
      'bad_tracking',
      'For a room choose checked or recorded tracking. Omit tracking for a close-up.',
      'request',
    )
  if (holdOut && scope !== 'detail')
    throw new Refusal(
      'bad_scope',
      'Hold out the selected frame only for a close-up. Omit room scope.',
      'request',
    )
  return {
    pixel,
    scope,
    radiusMetres: radius ?? (scope === 'room' ? roomRadius.usual : 1.5),
    tracking,
    holdOut,
  }
}

export function connectedFrames(scan: Scan, at: number, seconds = Infinity) {
  const eyes = cameraPath(scan)
  const breaks = new Set(motionBreaks(scan.frames))
  const start = scan.frames[at].time
  const connects = (i: number) => continuous(eyes, i) && !breaks.has(i)
  let first = at,
    last = at
  while (first > 0 && start - scan.frames[first - 1].time <= seconds && connects(first)) first--
  while (last + 1 < eyes.length && scan.frames[last + 1].time - start <= seconds && connects(last + 1)) last++
  return { first, last }
}

function sampleRange(first: number, last: number, limit: number) {
  const length = Math.min(limit, last - first + 1)
  return Array.from({ length }, (_, i) => first + Math.floor((i * (last - first)) / Math.max(1, length - 1)))
}

export function detailWindow(scan: Scan, at: number, scope: Scope = 'detail') {
  const room = scope === 'room'
  let { first, last } = connectedFrames(scan, at, room ? 120 : 20)
  if (room) {
    const start = cameraPose(scan.frames[at].pose)
    const nearby = (i: number) => {
      const p = cameraPose(scan.frames[i].pose)
      return Math.hypot(p[12] - start[12], p[13] - start[13], p[14] - start[14]) <= 4.5
    }
    const limits = { first, last }
    first = last = at
    while (first > limits.first && nearby(first - 1)) first--
    while (last < limits.last && nearby(last + 1)) last++
  }
  const indices = new Set(sampleRange(first, last, room ? 448 : 224))
  indices.add(at)
  return [...indices].sort((a, b) => a - b)
}

function coverage(f: ColourFrame, centre: XYZ, radius: number) {
  const { width: w, height: h } = f
  let count = 0
  for (let y = 1; y < h; y += 4)
    for (let x = 1; x < w; x += 4) {
      if (!f.depth[y * w + x]) continue
      const [a, b, c] = worldPoint(f, x, y)
      if ((a - centre[0]) ** 2 + (b - centre[1]) ** 2 + (c - centre[2]) ** 2 < radius * radius) count++
    }
  return (count * 16) / (w * h)
}

function check(from: ColourFrame, to: ColourFrame, centre: XYZ, radius: number) {
  const { width: w, height: h } = from
  const { width, height, pose: r, lens } = to
  const stride = Math.max(1, Math.floor(Math.sqrt((w * h) / 3200)))
  let compared = 0,
    conflicts = 0
  for (let y = 1; y < h; y += stride)
    for (let x = 1; x < w; x += stride) {
      if (!from.depth[y * w + x]) continue
      const [px, py, pz] = worldPoint(from, x, y)
      if ((px - centre[0]) ** 2 + (py - centre[1]) ** 2 + (pz - centre[2]) ** 2 > radius * radius) continue
      const dx = px - r[12],
        dy = py - r[13],
        dz = pz - r[14]
      const depth = -(r[8] * dx + r[9] * dy + r[10] * dz)
      if (depth < 0.15) continue
      const u = Math.round(lens[2] + (lens[0] * (r[0] * dx + r[1] * dy + r[2] * dz)) / depth)
      const v = Math.round(lens[3] - (lens[1] * (r[4] * dx + r[5] * dy + r[6] * dz)) / depth)
      if (u < 0 || u >= width || v < 0 || v >= height) continue
      const sample = to.depth[v * width + u]
      if (!sample) continue
      compared++
      if (sample - depth > 0.036 + 0.021 * depth) conflicts++
    }
  const scale = (stride * stride) / (w * h)
  return { compared: compared * scale, conflicts: conflicts * scale }
}

function consistent(frames: ColourFrame[], at: number, centre: XYZ, radius: number) {
  const origin = frames.findIndex((f) => f.index === at)
  const anchor = frames[origin]
  const limits: number[] = []
  for (const step of [-1, 1]) {
    let i = origin + step
    for (; i >= 0 && i < frames.length; i += step) {
      const a = check(anchor, frames[i], centre, radius),
        b = check(frames[i], anchor, centre, radius)
      const shared = a.compared + b.compared
      if (a.conflicts + b.conflicts > Math.max(0.12, shared * 0.16)) break
    }
    limits.push(i)
  }
  return {
    usable: frames.slice(limits[0] + 1, limits[1]),
    conflicts: limits.filter((i) => frames[i]).map((i) => frames[i].index),
  }
}

function otherVisits(scan: Scan, frames: ColourFrame[], at: number) {
  const origin = frames.findIndex((f) => f.index === at)
  const weights = new Map<number, number>()
  const gap = Math.max(2, 3 / scan.info.hz)
  for (const direction of [-1, 1]) {
    let previous = at,
      travel = 0,
      away = false
    for (let i = origin + direction; i >= 0 && i < frames.length; i += direction) {
      const { index } = frames[i]
      if (Math.abs(scan.frames[index].time - scan.frames[previous].time) > gap) away = true
      for (let j = previous; j !== index; j += direction) {
        const a = cameraPose(scan.frames[j].pose),
          b = cameraPose(scan.frames[j + direction].pose)
        travel += Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14])
      }
      if (away) weights.set(index, 1 / (1 + (travel / 2) ** 2))
      previous = index
    }
  }
  return weights
}

function requirePixel(pixel: PickAt) {
  if (![pixel.frame, pixel.x, pixel.y].every(Number.isSafeInteger))
    throw new Refusal('bad_pixel', 'Give a frame and whole upright picture coordinates.', 'request')
}

export async function detailAnchor(scan: Scan, pixel: PickAt) {
  requirePixel(pixel)
  const at = pixel.frame
  const anchor = await pickEnd(scan, pixel, 'Centre')
  const f = scan.frames[at]
  if (!isPose(f))
    throw new Refusal('missing_pose', 'Choose a frame with a measured camera position.', 'unavailable')
  if (!anchor.level || anchor.depth < 0.15 || anchor.depth > 5)
    throw new Refusal('weak_depth', 'Pick a nearby surface with a stronger depth reading.', 'unavailable')
  return anchor
}

function choose(frames: ColourFrame[], limit: number, keep?: number) {
  if (frames.length <= limit) return frames
  const count = keep === undefined ? limit : limit - 1
  return frames.filter(
    (r, i) =>
      r.index === keep ||
      Math.floor(((i + 1) * count) / frames.length) > Math.floor((i * count) / frames.length),
  )
}

type Plan = NonNullable<Awaited<ReturnType<typeof roomJoin>>>
type Correction =
  | Extract<Plan, { status: 'unconfirmed' }>
  | (Extract<Plan, { status: 'ready' }>['correction'] & { frames: number[]; weight: number })

async function detailFrames(
  scan: Scan,
  { pixel, radiusMetres: radius, scope = 'detail', tracking, holdOut }: DetailRequest,
) {
  const maximum = scope === 'room' ? roomRadius.maximum : 3
  if (!(radius >= 0.2 && radius <= maximum))
    throw new Refusal('bad_radius', `Choose a radius from 0.2 to ${maximum} metres.`, 'request')
  const at = pixel.frame
  if (holdOut) {
    requirePixel(pixel)
    const { f, stored } = picturePixel(scan, pixel, 'Check')
    if (!isPose(f))
      throw new Refusal('missing_pose', 'Choose a frame with a measured camera position.', 'unavailable')
    const held = await heldRegion(scan, pixel, stored, connectedFrames(scan, at, 2))
    const { usable, conflicts } = consistent(held.frames, held.reference.rays[0].frame, held.centre, radius)
    const timeWeights = new Map(
      usable.map(({ index }) => {
        const elapsed = scan.frames[index].time - held.anchor.time
        return [index, Math.max(0.25, 1 / (1 + 4 * elapsed ** 2))] as const
      }),
    )
    const reference = { ...held.reference, rays: held.reference.rays.filter((r) => timeWeights.has(r.frame)) }
    return {
      anchor: held.anchor,
      reference,
      timeWeights,
      centre: centreFrom(reference),
      radius,
      scope,
      tracking: undefined,
      correction: null,
      frames: usable,
      conflicts,
      otherVisits: new Map<number, number>(),
    }
  }
  const anchor = await detailAnchor(scan, pixel)
  const f = scan.frames[at]
  const centre = scope === 'room' ? (cameraPose(f.pose).slice(12, 15) as XYZ) : anchor.world
  const distance = Math.hypot(...anchor.world.map((v, i) => v - centre[i]))
  if (distance > radius)
    throw new Refusal(
      'outside_room',
      distance <= maximum
        ? `The selected point is ${Math.ceil(distance * 100) / 100} m from the camera. Increase the radius up to ${maximum} m or choose detail scope.`
        : 'The selected point is beyond the widest room view. Choose a closer point or use detail scope.',
      'request',
    )
  const projected =
    (radius / anchor.depth) ** 2 * (f.intrinsics[0] / f.imageWidth) * (f.intrinsics[1] / f.imageHeight)
  const minimum = Math.max(0.001, Math.min(0.04, 0.5 * projected))
  async function collect(source: Scan, indices: number[]) {
    const offered: ColourFrame[] = []
    for (const index of indices) {
      const frame = await depthFrame(source, index, { held: false, colour: false, retainWeak: true })
      frame.pose = cameraPose(frame.pose)
      if (index === at || coverage(frame, centre, radius) > minimum) offered.push(frame)
    }
    return offered
  }
  const window = detailWindow(scan, at, scope)
  const initial = consistent(await collect(scan, window), at, centre, radius)
  const join =
    scope === 'room' && tracking !== 'recorded' ? await roomJoin(scan, at, window, initial.conflicts) : null
  const conflicts = initial.conflicts
  let chosen = choose(initial.usable, scope === 'room' ? 224 : 112, at)
  let poses = scan
  let correction: Correction | null = join?.status === 'unconfirmed' ? join : null
  if (join?.status === 'ready') {
    const { from, to, adjusted } = join.correction
    const sample = sampleRange(join.first, join.last, 448)
    const added = await collect(join.scan, sample)
    const start = initial.usable.find((r) => r.index === at)
    if (!start) throw new Error('Missing starting view')
    const combined = adjusted === 'earlier' ? [...added, start] : [start, ...added]
    const result = consistent(combined, at, centre, radius)
    const extra = choose(
      result.usable.filter((r) => r.index !== at),
      112,
    )
    if (extra.length >= 3) {
      chosen = adjusted === 'earlier' ? [...extra, ...chosen] : [...chosen, ...extra]
      conflicts.push(...result.conflicts)
      conflicts.sort((a, b) => a - b)
      poses = join.scan
      correction = { ...join.correction, frames: extra.map((r) => r.index), weight: 0.2 }
    } else {
      correction = {
        status: 'unconfirmed',
        from,
        to,
        reason: result.conflicts.length ? 'conflicting_views' : 'few_views',
      }
    }
  }
  if (chosen.length < 3)
    throw new Refusal(
      'few_views',
      'The selection needs depth from more nearby frames. Try another part of this recording.',
      'unavailable',
    )
  return {
    anchor,
    centre,
    radius,
    scope,
    tracking: scope === 'room' ? (tracking ?? 'checked') : undefined,
    correction,
    frames: chosen,
    conflicts,
    otherVisits: otherVisits(poses, chosen, at),
    reference: undefined,
    timeWeights: undefined,
  }
}

function nearbySurfaces(geometry: ReturnType<typeof reconstruct>, centre: XYZ, target: XYZ) {
  const { positions, indices, local, step } = geometry
  if (!local || local.frames.length < 3) return null
  const { vertices, frames } = local
  const x = target[0] - centre[0],
    y = target[1] - centre[1],
    z = target[2] - centre[2]
  const lengthSquared = x * x + y * y + z * z
  for (let v = 0; v < vertices.length; v++) {
    if (vertices[v]) continue
    const dx = positions[3 * v] - centre[0],
      dy = positions[3 * v + 1] - centre[1],
      dz = positions[3 * v + 2] - centre[2]
    const t = (dx * x + dy * y + dz * z) / lengthSquared
    if (
      (dx - x) ** 2 + (dy - y) ** 2 + (dz - z) ** 2 < 0.18 ** 2 ||
      (t >= 0 && (dx - t * x) ** 2 + (dy - t * y) ** 2 + (dz - t * z) ** 2 < (2 * step) ** 2)
    )
      vertices[v] = 1
  }
  const faces = new Uint8Array(indices.length / 3)
  let count = 0
  for (let i = 0; i < indices.length; i += 3) {
    if (!(vertices[indices[i]] || vertices[indices[i + 1]] || vertices[indices[i + 2]])) continue
    faces[i / 3] = 1
    count++
  }
  if (count < 30 || count > faces.length * 0.95) return null
  return { frames, faces, count }
}

export type DetailSurface = Awaited<ReturnType<typeof detailSurface>>
export type DetailVertices = Pick<
  DetailSurface['geometry'],
  'positions' | 'support' | 'conflicts' | 'adjusted' | 'companion' | 'examples'
>

export function checkRoomPair(request: DetailRequest, scan?: Scan, other?: Scan) {
  if (request.scope !== 'room')
    throw new Refusal('bad_scope', 'Choose room scope to use a second recording.', 'request')
  if (other && scan && other.info.source !== scan.info.source)
    throw new Refusal('mixed_sources', 'Choose two camera recordings or two generated examples.', 'request')
}

export async function detailSurface(scan: Scan, request: DetailRequest, other?: OtherWalk) {
  if (other) checkRoomPair(request, scan, other.scan)
  const region = await detailFrames(scan, request)
  const pair = other
    ? await matchRoom(region.frames, region.anchor.frame, region.centre, region.radius, other)
    : null
  const start = scan.frames.length
  const extra = pair?.frames.map((f) => ({ ...f, index: start + f.index }))
  const geometry = reconstruct(
    region.centre,
    region.radius,
    extra ? region.frames.concat(extra) : region.frames,
    {
      otherVisits: region.otherVisits,
      roomFrame: region.scope === 'room' ? region.anchor.frame : undefined,
      correction: region.correction?.status === 'applied' ? region.correction : undefined,
      companion: pair ? { start, weight: pair.info.weight } : undefined,
      timeWeights: region.timeWeights,
    },
  )
  if (geometry.indices.length < 90)
    throw new Refusal(
      'missing_surface',
      'Too little repeated depth here. Move the centre or try a larger radius.',
      'unavailable',
    )
  const nearby = nearbySurfaces(geometry, region.centre, region.anchor.world)
  const view = ({ index, pose }: ColourFrame) => ({ index, pose })
  const companion = pair && extra ? { info: pair.info, frames: extra.map(view) } : null
  return { ...region, frames: region.frames.map(view), geometry, nearby, companion }
}
