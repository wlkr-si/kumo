import { relativePhotoSize, type Scan } from './capture.ts'
import { coordinates, groupPatches, type TextureSource } from './detailmap.ts'
import { foreground, type GapSearch } from './foreground.ts'
import { fuse, type Integrators } from './fusion.ts'
import type { Home } from './home.ts'
import { homeIndex } from './homeview.ts'
import { budgetTextures, labelPhotos, type PhotoFrame } from './modelphotos.ts'
import { type ModelStop, validateStops } from './modelstops.ts'
import { multiply } from './places.ts'
import { Refusal } from './recording.ts'
import { describeRefinement, refineGroup, sampleTrack, type TrackInput } from './refinement.ts'
import { reframe } from './reframe.ts'
import { fitShape, type ShapeWorkers } from './shape.ts'
import { surfaceFit } from './surfacepose.ts'
import { uprightTurn } from './upright.ts'
import { cameraPose, depthFrame, isPose, walkSelection } from './walkframes.ts'
import { type Readers, readings, witness } from './witness.ts'

type View = PhotoFrame & {
  highConfidence: Uint8Array
  recordingId: string
  time: number
  stride: number
}

export function spreadFrames(available: number[], limit: number) {
  const count = Math.min(limit, available.length)
  return Array.from(
    { length: count },
    (_, i) => available[Math.floor(((i + 0.5) * available.length) / count)],
  )
}

export const modelStride = (f: { width: number; height: number }) =>
  Math.ceil(Math.max(f.width, f.height) / 256)

export function modelFrames(scan: Scan) {
  const { indices, extra } = walkSelection(scan)
  const aligned = new Set([...indices, ...extra])
  const other = scan.frames.map((_, i) => i).filter((i) => !aligned.has(i) && isPose(scan.frames[i]))
  const reserved = spreadFrames(other, Math.min(320, Math.floor(other.length / 2)))
  const withheld = new Set(reserved)
  const primary = indices.length < 24 ? indices : indices.filter((_, i) => i % 4 !== 2)
  return { aligned, primary, reserved, more: other.filter((k) => !withheld.has(k)) }
}

function preference(scan: Scan, i: number) {
  const a = scan.frames[Math.max(0, i - 1)],
    b = scan.frames[Math.min(scan.frames.length - 1, i + 1)]
  const elapsed = Math.max(1 / 60, b.time - a.time)
  const turn = Math.hypot(...b.pose.slice(8, 11).map((q, k) => q - a.pose[8 + k])) / elapsed
  const speed = Math.hypot(...b.pose.slice(12, 15).map((q, k) => q - a.pose[12 + k])) / elapsed
  const relative = Math.min(1.1, Math.max(0.6, relativePhotoSize(scan, i)))
  const clarity = relative / (1 + Math.min(1, 0.32 * turn ** 2))
  return clarity * Math.max(0.25, Math.sqrt(clarity) / (1 + 0.3 * speed ** 2))
}

async function prepare(home: Home, scans: Map<string, Scan>, shared: boolean) {
  const { groups, sources } = homeIndex(home)
  if (groups.length !== 1)
    throw new Refusal(
      'separate_spaces',
      'These recordings are in different coordinate systems. Use home to see the groups, then choose one connected group.',
      'unavailable',
      {
        groups: groups.map(({ group }) => sources.filter((s) => s.group === group).map((s) => s.recordingId)),
      },
    )
  const plans = sources.map((s) => {
    const scan = scans.get(s.recordingId)
    if (!scan)
      throw new Refusal(
        'missing_recording',
        'A recording in the home is missing. Open the home again.',
        'missing',
      )
    return { ...modelFrames(scan), ...s, scan }
  })
  if (new Set(plans.map((p) => p.scan.info.source)).size > 1)
    throw new Refusal(
      'mixed_sources',
      'Choose camera recordings or generated examples of the same kind.',
      'request',
    )
  const budget = 4096 - plans.reduce((n, p) => n + p.primary.length, 0)
  const wanted = plans.reduce((n, p) => n + p.more.length, 0)
  const frames: View[] = []
  const walks: TrackInput[] = []
  const recordings = []
  for (const { scan, recordingId, aligned, primary, more, reserved, transform, worstMetres, join } of plans) {
    const track = sampleTrack(scan, recordingId, transform)
    const chosen = new Set([
      ...primary,
      ...spreadFrames(more, Math.floor((more.length * budget) / Math.max(1, wanted))),
    ])
    const selected = [...new Set([...aligned, ...chosen])].sort((a, b) => a - b)
    const start = frames.length
    for (const index of selected) {
      const f = scan.frames[index]
      const stride = modelStride(f)
      const bytes = Math.ceil((Math.floor(f.width / stride) * Math.floor(f.height / stride)) / 8)
      const highConfidence =
        shared && chosen.has(index) ? new Uint8Array(new SharedArrayBuffer(bytes)) : new Uint8Array(bytes)
      const data = await depthFrame(scan, index, {
        highConfidence,
        held: false,
        colour: false,
        step: stride,
        shared: shared && chosen.has(index),
      })
      if (aligned.has(index)) track.add(data)
      if (chosen.has(index) && data.depth.some(Boolean)) {
        const pose = multiply(transform, cameraPose(f.pose))
        frames.push({
          ...data,
          highConfidence,
          pose,
          recordingId,
          time: f.time,
          stride,
          priority: preference(scan, index),
        })
      }
    }
    if (frames.length - start < 2)
      throw new Refusal(
        'no_depth',
        'Each recording needs multiple frames with reliable depth and camera poses. Choose another walk.',
        'unavailable',
        { recordingId },
      )
    walks.push(track.walk)
    recordings.push({
      recordingId,
      transform,
      join,
      worstMetres,
      synthetic: scan.info.source === 'synthetic',
      partial: !scan.end,
      frames: frames.length - start,
      reserved,
    })
  }
  const correction = refineGroup(home, 1, walks)
  const original = new Map(correction.tracks.map((t) => [t.recordingId, t]))
  const fit = surfaceFit()
  for (const frame of frames) {
    const track = original.get(frame.recordingId)
    if (!track) continue
    frame.pose = reframe(track, frame.index, frame.time, frame.pose)
    fit.add(track, frame, frame.time)
  }
  const { tracks, surface, poses } = fit.finish(correction, walks)
  if (poses) for (let i = 0; i < frames.length; i++) frames[i].pose = poses[i]
  return {
    recordings,
    floors: groups[0].floors,
    refinement: { ...describeRefinement(correction), surface },
    frames,
    tracks,
  }
}

export type SurfaceWorkers = Readers & Integrators & GapSearch & ShapeWorkers

export async function modelSurface(
  home: Home,
  scans: Map<string, Scan>,
  workers?: SurfaceWorkers,
  stops: ModelStop[] = [],
) {
  const shared = !!workers && [...scans.values()].reduce((n, s) => n + s.frames.length, 0) >= 800
  const { frames, ...placement } = await prepare(home, scans, shared)
  if (stops.length) {
    const named = validateStops(
      stops,
      frames.map(({ recordingId, index: frame }) => ({ recordingId, frame })),
    )
    for (const view of frames)
      if (named.has(`${view.recordingId}/${view.index}`)) {
        view.named = true
        view.priority *= 2.5
      }
  }
  const team = shared && frames.length >= 600 ? workers : undefined
  const mesh = await fitShape(await fuse(frames, team), frames, team)
  const surface = witness(mesh, frames, await readings(mesh, frames, team))
  const geometry = await foreground(surface, frames, team)
  const scanFor = (id: string) => scans.get(id) as Scan
  const { labels, primary } = await labelPhotos(geometry, frames, async (i) => {
    const f = frames[i]
    const data = await depthFrame(scanFor(f.recordingId), f.index, {
      held: false,
      step: f.stride,
      retainWeak: true,
    })
    f.weak = data.weak
    f.rgba = data.rgba
  })
  const photos = new Map<TextureSource, PhotoFrame>()
  const colours = new Map<TextureSource, Uint8Array>()
  const { groups, pixels } = groupPatches(geometry, labels, geometry.images.length, (ids, i) => {
    const f = frames[geometry.images[i]]
    const texture = coordinates(
      scanFor(f.recordingId),
      geometry.positions,
      ids,
      f.index,
      f.pose,
      f.recordingId,
    )
    const source: TextureSource = texture.source
    if (i >= primary) source.supplemental = true
    photos.set(source, f)
    if (f.stride === 1) colours.set(source, f.rgba)
    return texture
  })
  const texels = budgetTextures(groups, pixels, photos)
  const cameras = frames.map(({ recordingId, index: frame, time, stride, pose, lens, width, height }) => {
    const scan = scanFor(recordingId),
      f = scan.frames[frame]
    return {
      recordingId,
      frame,
      time,
      stride,
      pose,
      lens,
      width,
      height,
      recordedPose: cameraPose(f.pose),
      turn: uprightTurn(scan, frame),
      imageWidth: f.imageWidth,
      imageHeight: f.imageHeight,
      depthWidth: f.width,
      depthHeight: f.height,
    }
  })
  return { ...placement, cameras, geometry, groups, texels, colours, stops, shapeFit: mesh.fit }
}

export type ModelSurface = Awaited<ReturnType<typeof modelSurface>>
