import type { Scan } from './capture.ts'
import { modelFrames, modelStride, spreadFrames } from './model.ts'
import type { ModelInfo } from './modelasset.ts'
import { type ModelFrame, recordingCamera, resolveFrame } from './modelstops.ts'
import { multiply, rotationError } from './places.ts'
import { Refusal } from './recording.ts'
import { refine, sampleTrack } from './refinement.ts'
import { type CameraTrack, reframe } from './reframe.ts'
import { surfaceFit } from './surfacepose.ts'
import type { Pixel } from './upright.ts'
import { cameraPose, depthFrame } from './walkframes.ts'

export type CheckRequest = { at?: ModelFrame | string; all?: boolean; pixel?: Pixel }
export type ReservedView = ModelFrame & { pose: number[]; time: number }
type Source = ModelInfo['sources'][number]

function requireMatch(matches: unknown): asserts matches {
  if (!matches)
    throw new Refusal(
      'inconsistent_model',
      'The saved camera selection or placement could not be reproduced. Rebuild with the original recordings.',
      'invalid',
    )
}

function checkFrames(info: ModelInfo, scan: Scan, source: Source) {
  const { recordingId, transform, reserved } = source
  requireMatch(
    Array.isArray(transform) &&
      transform.length === 16 &&
      transform.every(Number.isFinite) &&
      rotationError(transform) < 0.01,
  )
  const plan = modelFrames(scan)
  requireMatch(
    Array.isArray(reserved) &&
      reserved.length === plan.reserved.length &&
      reserved.every((f, i) => f === plan.reserved[i]),
  )
  const used = info.cameras.filter((c) => c.recordingId === recordingId)
  const held = new Set(reserved)
  requireMatch(
    used.length === source.frames &&
      used.length > 0 &&
      used.every((c) => !held.has(c.frame) && scan.frames[c.frame]?.time === c.time),
  )
  return { scan, source, used, aligned: plan.aligned }
}

type Walk = ReturnType<typeof checkFrames>

async function trackFor({ scan, source, aligned }: Walk) {
  const track = sampleTrack(scan, source.recordingId, source.transform)
  for (const index of [...aligned].sort((a, b) => a - b)) {
    const step = modelStride(scan.frames[index])
    track.add(await depthFrame(scan, index, { held: false, colour: false, step }))
  }
  return track.walk
}

async function corrections(info: ModelInfo, walks: Walk[]) {
  requireMatch(typeof info.refinement?.applied === 'boolean')
  if (!info.refinement.applied) return []
  const pairs = info.refinement.comparisons
  const count = walks.length - 1
  requireMatch(Array.isArray(pairs) && pairs.length === 2 * count + walks.length)
  const links = pairs.slice(0, 2 * count).flatMap((pair, i) => {
    requireMatch(pair && typeof pair.from === 'string' && typeof pair.to === 'string')
    return i % 2 === 0 ? [{ from: pair.from, to: pair.to }] : []
  })
  const sampled = []
  for (const walk of walks) sampled.push(await trackFor(walk))
  const result = refine(1, sampled, links)
  requireMatch(result.applied)
  if (!info.refinement.surface?.applied) return result.tracks
  const fit = surfaceFit()
  for (const [i, { scan, source, used }] of walks.entries()) {
    const track = result.tracks[i]
    for (const { frame } of used) {
      const f = scan.frames[frame]
      const data = await depthFrame(scan, frame, { held: false, colour: false, step: modelStride(f) })
      const pose = multiply(source.transform, cameraPose(f.pose))
      data.pose = reframe(track, frame, f.time, pose)
      fit.add(track, data, f.time)
    }
  }
  const checked = fit.finish(result, sampled)
  requireMatch(checked.surface?.applied)
  return checked.tracks
}

function change(camera: ReservedView, view: ReservedView) {
  const a = camera.pose,
    b = view.pose
  let trace = 0
  for (const k of [0, 1, 2, 4, 5, 6, 8, 9, 10]) trace += a[k] * b[k]
  return {
    seconds: Math.abs(camera.time - view.time),
    metres: Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14]),
    degrees: (Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2))) * 180) / Math.PI,
  }
}

function select(views: ReservedView[], info: ModelInfo, at: ModelFrame | string) {
  const id = resolveFrame(info.stops, at)
  const same = views.filter((v) => v.recordingId === id.recordingId)
  if (typeof at !== 'string') {
    const exact = same.find((v) => v.frame === at.frame)
    if (exact) return { views: [exact] }
    throw new Refusal(
      'not_reserved',
      'Choose a reserved frame from a model check or give a saved label to check a nearby view.',
      'request',
      {
        nearby: same
          .sort((a, b) => Math.abs(a.frame - id.frame) - Math.abs(b.frame - id.frame))
          .slice(0, 4)
          .map(({ recordingId, frame }) => ({ recordingId, frame })),
      },
    )
  }
  const camera = recordingCamera(info.cameras, id)
  const candidates = same.flatMap((view) => {
    const d = change(camera, view)
    if (d.seconds > 2 || d.metres > 0.5 || d.degrees > 25) return []
    return [{ view, d, score: d.metres / 0.5 + d.degrees / 25 + d.seconds / 2 }]
  })
  const best = candidates.sort((a, b) => a.score - b.score)[0]
  if (!best)
    throw new Refusal(
      'no_nearby_view',
      'No reserved camera is close enough to this viewpoint. Choose another label or check the recording as a whole.',
      'unavailable',
      { ...id, label: at },
    )
  return { views: [best.view], near: { label: at, ...id, offset: best.d } }
}

export async function reservedViews(
  info: ModelInfo,
  scans: Map<string, Scan>,
  request: CheckRequest,
  saved?: CameraTrack[],
) {
  if (request.pixel && request.at === undefined)
    throw new Refusal(
      'invalid_argument',
      'Choose one view with at before specifying a photo pixel.',
      'request',
    )
  if (request.at !== undefined && request.all)
    throw new Refusal('invalid_argument', 'Choose one viewpoint or all reserved frames.', 'request')
  const walks = info.sources.map((source) => {
    const scan = scans.get(source.recordingId)
    if (!scan)
      throw new Refusal('missing_recording', 'Include every recording used to build the model.', 'missing', {
        recordingId: source.recordingId,
      })
    return checkFrames(info, scan, source)
  })
  const available = walks.reduce((n, w) => n + w.source.reserved.length, 0)
  if (!available)
    throw new Refusal(
      'no_reserved_views',
      'No independent views were set aside in this model. Use a longer walk with more than 241 tracked frames.',
      'unavailable',
    )
  const replay = (tracks: CameraTrack[]) =>
    walks.flatMap(({ scan, source, used }) => {
      const { recordingId, transform, reserved } = source
      const track = tracks.find((t) => t.recordingId === recordingId)
      const poseAt = (i: number) => {
        const frame = scan.frames[i]
        const pose = multiply(transform, cameraPose(frame.pose))
        return track ? reframe(track, i, frame.time, pose) : pose
      }
      for (const c of used) {
        const pose = poseAt(c.frame)
        requireMatch(pose.every((x, i) => Math.abs(x - c.pose[i]) <= 1e-6))
      }
      const chosen = request.all || request.at !== undefined ? reserved : spreadFrames(reserved, 12)
      return chosen.map((frame) => ({
        recordingId,
        frame,
        time: scan.frames[frame].time,
        pose: poseAt(frame),
      }))
    })
  let views: ReservedView[] | undefined
  let tracks = saved
  if (
    tracks &&
    info.refinement?.applied &&
    tracks.length === walks.length &&
    tracks.every((t, i) => t?.recordingId === walks[i].source.recordingId)
  ) {
    try {
      views = replay(tracks)
    } catch {}
  }
  if (!views || !tracks) {
    tracks = await corrections(info, walks)
    views = replay(tracks)
  }
  if (request.at !== undefined) return { available, tracks, ...select(views, info, request.at) }
  return { available, tracks, views, near: undefined }
}
