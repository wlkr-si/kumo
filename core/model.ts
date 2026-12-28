import { relativePhotoSize, type Scan } from './capture.ts'
import { coordinates, groupPatches, type Patch } from './detailmap.ts'
import { fuse } from './fusion.ts'
import type { Home } from './home.ts'
import { homeIndex } from './homeview.ts'
import { multiply } from './places.ts'
import { Refusal } from './recording.ts'
import { describeRefinement, refineGroup, sampleTrack, type TrackInput } from './refinement.ts'
import { reframe } from './reframe.ts'
import { uprightTurn } from './upright.ts'
import { cameraPose, type DepthFrame, depthFrame, isPose, walkSelection } from './walkframes.ts'
import { labelPhotos, witness } from './witness.ts'

type View = DepthFrame & {
  recordingId: string
  time: number
  stride: number
  priority: number
  weak?: Float32Array
}

export function spreadFrames(available: number[], limit: number) {
  const count = Math.min(limit, available.length)
  return Array.from(
    { length: count },
    (_, i) => available[Math.floor(((i + 0.5) * available.length) / count)],
  )
}

export const modelStride = (f: { width: number; height: number }) => Math.ceil(Math.max(f.width, f.height) / 256)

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
  const speed = Math.hypot(...b.pose.slice(8, 11).map((q, k) => q - a.pose[8 + k])) / (b.time - a.time || 1)
  const relative = Math.min(1.1, Math.max(0.6, relativePhotoSize(scan, i)))
  return relative / (1 + Math.min(1, 0.32 * speed ** 2))
}

async function prepare(home: Home, scans: Map<string, Scan>) {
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
      const data = await depthFrame(scan, index, { held: false, colour: false, step: stride })
      if (aligned.has(index)) track.add(data)
      if (chosen.has(index) && data.depth.some(Boolean)) {
        const pose = multiply(transform, cameraPose(f.pose))
        frames.push({ ...data, pose, recordingId, time: f.time, stride, priority: preference(scan, index) })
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
  const tracks = new Map(correction.tracks.map((t) => [t.recordingId, t]))
  for (const frame of frames) {
    const track = tracks.get(frame.recordingId)
    if (track) frame.pose = reframe(track, frame.index, frame.time, frame.pose)
  }
  return { recordings, floors: groups[0].floors, refinement: describeRefinement(correction), frames }
}

function budgetTextures(groups: Patch[], pixels: number) {
  const budget = 96_000_000
  while (pixels > budget) {
    let cost = Infinity
    let lower: (() => void) | undefined
    for (const { indices, texture } of groups) {
      if (!texture) continue
      const s = texture.source
      const before = s.reduced ?? s
      const step = (s.reduced?.step ?? 1) + 1
      const width = Math.ceil(s.width / step),
        height = Math.ceil(s.height / step)
      const saved = before.width * before.height - width * height
      const penalty = (indices.length * Math.log(step / (step - 1))) / saved
      if (penalty < cost) {
        cost = penalty
        lower = () => {
          s.reduced = { width, height, step }
          pixels -= saved
        }
      }
    }
    if (!lower)
      throw new Refusal(
        'large_textures',
        'The pictures are too large. Choose fewer recordings.',
        'unavailable',
      )
    lower()
  }
  return pixels
}

export async function modelSurface(home: Home, scans: Map<string, Scan>) {
  const { frames, ...placement } = await prepare(home, scans)
  const geometry = witness(fuse(frames), frames)
  const scanFor = (id: string) => scans.get(id) as Scan
  const selected = geometry.images.map((i) => frames[i])
  for (const f of selected) {
    const data = await depthFrame(scanFor(f.recordingId), f.index, {
      held: false,
      colour: false,
      step: f.stride,
      retainWeak: true,
    })
    f.weak = data.weak
  }
  const labels = labelPhotos(geometry, frames)
  const { groups, pixels } = groupPatches(geometry, labels, selected.length, (ids, i) => {
    const f = selected[i]
    return coordinates(scanFor(f.recordingId), geometry.positions, ids, f.index, f.pose, f.recordingId)
  })
  const texels = budgetTextures(groups, pixels)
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
  return { ...placement, cameras, geometry, groups, texels }
}

export type ModelSurface = Awaited<ReturnType<typeof modelSurface>>
