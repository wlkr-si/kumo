import type { Scan, XYZ } from './capture.ts'
import { cameraPath, continuous } from './crossing.ts'
import { Refusal } from './recording.ts'
import { pickEnd, type PickAt } from './size.ts'
import { cameraPose, type ColourFrame, depthFrame, isPose, motionBreaks, worldPoint } from './walkframes.ts'
import { reconstruct } from './volume.ts'

export type DetailRequest = { pixel: PickAt; radiusMetres: number }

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

export function detailWindow(scan: Scan, at: number) {
  const { first, last } = connectedFrames(scan, at, 20)
  const count = Math.min(224, last - first + 1)
  const indices = new Set([at])
  for (let i = 0; i < count; i++)
    indices.add(first + Math.floor((i * (last - first)) / Math.max(1, count - 1)))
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

export async function detailAnchor(scan: Scan, pixel: PickAt) {
  const at = pixel.frame
  if (![at, pixel.x, pixel.y].every(Number.isSafeInteger))
    throw new Refusal('bad_pixel', 'Give a frame and whole upright picture coordinates.', 'request')
  const anchor = await pickEnd(scan, pixel, 'Centre')
  const f = scan.frames[at]
  if (!isPose(f))
    throw new Refusal('missing_pose', 'Choose a frame with a measured camera position.', 'unavailable')
  if (!anchor.level || anchor.depth < 0.15 || anchor.depth > 5)
    throw new Refusal('weak_depth', 'Pick a nearby surface with a stronger depth reading.', 'unavailable')
  return anchor
}

async function detailFrames(scan: Scan, { pixel, radiusMetres: radius }: DetailRequest) {
  if (!(radius >= 0.2 && radius <= 3))
    throw new Refusal('bad_radius', 'Choose a radius from 0.2 to 3 metres.', 'request')
  const anchor = await detailAnchor(scan, pixel)
  const at = pixel.frame
  const f = scan.frames[at]
  const centre = anchor.world
  const projected =
    (radius / anchor.depth) ** 2 * (f.intrinsics[0] / f.imageWidth) * (f.intrinsics[1] / f.imageHeight)
  const minimum = Math.max(0.001, Math.min(0.04, 0.5 * projected))
  const offered: ColourFrame[] = []
  for (const index of detailWindow(scan, at)) {
    const frame = await depthFrame(scan, index, { held: false, colour: false, retainWeak: true })
    frame.pose = cameraPose(frame.pose)
    if (index === at || coverage(frame, centre, radius) > minimum) offered.push(frame)
  }
  const { usable: frames, conflicts } = consistent(offered, at, centre, radius)
  if (frames.length < 3)
    throw new Refusal(
      'few_views',
      'The selection needs depth from more nearby frames. Try another part of this recording.',
      'unavailable',
    )
  const chosen =
    frames.length <= 112
      ? frames
      : frames.filter(
          (r, i) =>
            r.index === at ||
            Math.floor(((i + 1) * 111) / frames.length) > Math.floor((i * 111) / frames.length),
        )
  return { anchor, centre, radius, frames: chosen, conflicts, otherVisits: otherVisits(scan, chosen, at) }
}

export type DetailSurface = Awaited<ReturnType<typeof detailSurface>>

export async function detailSurface(scan: Scan, request: DetailRequest) {
  const region = await detailFrames(scan, request)
  const geometry = reconstruct(region.centre, region.radius, region.frames, region.otherVisits)
  if (geometry.indices.length < 90)
    throw new Refusal(
      'missing_surface',
      'Too little repeated depth here. Move the centre or try a larger radius.',
      'unavailable',
    )
  return { ...region, geometry }
}
