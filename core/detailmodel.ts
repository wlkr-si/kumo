import { placeAt } from './camera.ts'
import type { Scan, XYZ } from './capture.ts'
import { checkPatch, limits } from './depthcheck.ts'
import type { DetailSurface, DetailVertices } from './detail.ts'
import type { Patch, TextureSource } from './detailmap.ts'
import { roomContext } from './detailroom.ts'
import { photoKey } from './detailview.ts'
import { photoAsset } from './photoasset.ts'
import { Refusal, sha256 } from './recording.ts'
import { visibleTriangles } from './render.ts'
import { uprightTurn } from './upright.ts'
import { surfaceTolerance } from './volume.ts'
import { cameraPose } from './walkframes.ts'

export type DetailInfo = Awaited<ReturnType<typeof detailInfo>>

export function detailCamera(centre: XYZ, pose: number[], radius: number) {
  let x = pose[12] - centre[0],
    z = pose[14] - centre[2]
  if (Math.hypot(x, z) < 0.01) {
    x = pose[8]
    z = pose[10]
  }
  const scale = radius / Math.max(0.001, Math.hypot(x, z))
  const eye: XYZ = [
    centre[0] + scale * (1.87 * x + 0.28 * z),
    centre[1] + 0.55 * radius,
    centre[2] + scale * (1.87 * z - 0.28 * x),
  ]
  return { eye, target: centre, fov: 56 }
}

export function detailSelection(scan: Scan, { anchor, geometry, reference }: DetailSurface) {
  const {
    frame,
    time,
    depth,
    stored: [x, y],
  } = anchor
  const {
    pose,
    intrinsics: [fx, fy, cx, cy],
    imageWidth,
    imageHeight,
  } = scan.frames[frame]
  const photo = {
    frame,
    time,
    imageWidth,
    imageHeight,
    turn: uprightTurn(scan, frame),
    pose: cameraPose(pose),
    intrinsics: scan.frames[frame].intrinsics,
  }
  const toleranceMetres = reference ? limits.closeMetres : surfaceTolerance(geometry.step, depth)
  const result = visibleTriangles(
    reference?.camera ?? {
      kind: 'perspective',
      width: 1,
      height: 1,
      pose: photo.pose,
      near: 0.05,
      far: 10,
      intrinsics: [fx, fy, cx - x, cy - y],
    },
    geometry,
  )
  const patch = reference ? checkPatch(reference, result.depth, reference.column, reference.row) : undefined
  const found = result.depth[reference ? reference.row * reference.camera.width + reference.column : 0]
  if (!Number.isFinite(found))
    return {
      photo,
      patch,
      rendered: result.depth,
      check: { status: 'missing' as const, toleranceMetres, depthMetres: null, differenceMetres: null },
    }
  const differenceMetres = found - depth
  const gap = Math.abs(differenceMetres)
  const agrees = reference ? gap <= toleranceMetres : gap < toleranceMetres
  const status: 'agrees' | 'nearer' | 'farther' = agrees
    ? 'agrees'
    : differenceMetres < 0
      ? 'nearer'
      : 'farther'
  return {
    photo,
    patch,
    rendered: result.depth,
    check: { status, toleranceMetres, depthMetres: found, differenceMetres },
  }
}

export async function detailInfo(
  scan: Scan,
  recordingId: string,
  model: DetailSurface,
  groups: Patch[],
  selection = detailSelection(scan, model),
) {
  const { anchor, centre, radius, geometry, frames, conflicts, companion, reference } = model
  const { frame, x, y, time, depth, level, edge, weak } = anchor
  const pixel = { frame, x, y }
  const room = model.scope === 'room'
  const key = {
    kind: 'detail' as const,
    version: reference ? 9 : companion ? 8 : room ? 6 : 7,
    ...(reference ? { holdOut: true as const } : {}),
    recordingId,
    ...(companion ? { companionId: companion.info.recordingId } : {}),
    pixel,
    radiusMetres: radius,
    ...(room ? { scope: 'room' as const, tracking: model.tracking } : {}),
  }
  const id = `detail-${(await sha256(JSON.stringify(key))).slice(0, 24)}`
  const sources: (TextureSource & { triangles: number })[] = []
  const repeat = new Uint8Array(geometry.support.length)
  const support = geometry.adjusted ? { recordedOnly: 0, both: 0, adjustedOnly: 0 } : null
  const byRecording = companion ? { primaryOnly: 0, both: 0, companionOnly: 0, conflicting: 0 } : null
  let count = 0,
    repeated = 0,
    disputed = 0,
    unpainted = 0
  for (const group of groups) {
    if (group.texture) sources.push({ ...group.texture.source, triangles: group.indices.length / 3 })
    else unpainted += group.indices.length / 3
    for (const v of group.vertices) {
      if (repeat[v]) continue
      repeat[v] = 1
      count++
      const other = geometry.companion?.[2 * v] ?? 0
      const primary = geometry.support[v] - other
      if (byRecording && geometry.companion) {
        if (!other) byRecording.primaryOnly++
        else if (!primary) byRecording.companionOnly++
        else byRecording.both++
        const through = geometry.companion[2 * v + 1]
        if ((other && geometry.conflicts[v] > through) || (primary && through)) byRecording.conflicting++
      }
      if (support && geometry.adjusted && primary) {
        const moved = geometry.adjusted[2 * v]
        if (!moved) support.recordedOnly++
        else if (moved === primary) support.adjustedOnly++
        else support.both++
      }
      if (geometry.support[v] >= 2) repeated++
      if (geometry.conflicts[v]) disputed++
    }
  }
  if (byRecording && byRecording.both < 30)
    throw new Refusal(
      'unconfirmed_room',
      'Too little of the reconstructed surface is visible in both walks. Try a point closer to the overlap or omit the second recording.',
      'unavailable',
      { recordingId: companion?.info.recordingId, byRecording },
    )
  const { photo, check, patch } = selection
  const notes = [
    'Surfaces are reconstructed. A line in a photo may have no separate depth. Use the recording to measure.',
    'Photo colours are adjusted near seams. Dark gaps have no surface. Grey surfaces lack a matching picture.',
  ]
  if (reference)
    notes.push(
      'The selected frame and all home check views were excluded from the shape and colour. Nearby views placed the centre along the selected ray. Compare the same patch, counting gaps. Verify clearance independently.',
    )
  if (room)
    notes.push(
      'This is a partial view around the camera. The radius includes any visible parts of adjoining spaces. Gaps do not establish clearance.',
    )
  if (companion) {
    notes.push(
      'Positions use the first recording. The second walk is placed locally for this model only. Its photos and depths can show a different time. Check the source before measuring.',
    )
    if (companion.info.partial)
      notes.push('The second recording ended early. Only complete frames were used.')
  }
  const change = model.correction
  if (change?.status === 'applied')
    notes.push(
      `An inferred correction between frames ${change.from} and ${change.to} moves the ${change.adjusted} views in this model only. Use recorded tracking to stop at the break.`,
    )
  if (change?.status === 'unconfirmed')
    notes.push(
      `The model stops at a tracking break between frames ${change.from} and ${change.to}. A correction could not be confirmed for this area.`,
    )
  if (model.nearby)
    notes.push(
      'The nearby view hides some surfaces. Use all surfaces to see the full reconstruction. Both parts are in the GLB.',
    )
  if (sources.some((source) => source.reduced))
    notes.push(
      'Some photo patches use half resolution. The source pixels still refer to the original pictures.',
    )
  if (conflicts.length)
    notes.push('Nearby views disagree about what was in the way. The model stops before those frames.')
  if (check.status === 'missing')
    notes.push(
      'The model has no surface at the selected pixel. Check the original picture and try another frame.',
    )
  else if (check.status !== 'agrees')
    notes.push(
      `The first surface at the selected pixel is ${Math.round(100 * Math.abs(check.differenceMetres))} cm ${check.status} than the recorded depth. Check the original and choose a different view.`,
    )
  if (weak || edge)
    notes.push(
      room
        ? 'The selection is near a depth change. Check the source picture.'
        : 'The centre is near a depth change. Check the source picture.',
    )
  if (!scan.end || scan.tailIssue) notes.push('Only complete frames before the interruption were available.')
  return {
    ...key,
    id,
    time,
    centre,
    synthetic: scan.info.source === 'synthetic',
    anchor: {
      photo,
      depthMetres: depth,
      level,
      edge,
      weak,
      check,
      ...(reference && patch
        ? {
            patch,
            depthId: `${recordingId}/depth/${frame}/${patch.column * patch.step},${patch.row * patch.step}`,
            modelPosition:
              check.depthMetres === null
                ? null
                : placeAt(reference.camera, reference.column, reference.row, check.depthMetres),
            centreFrom: reference.rays.map((r) => ({
              ...r,
              id: `${recordingId}/depth/${r.frame}/${r.pixel.join(',')}`,
            })),
          }
        : {}),
      ...(room ? { position: anchor.world } : {}),
    },
    units: 'metres',
    coordinates: 'recording',
    up: 'Y',
    frames: frames.map((f) => f.index),
    ...(companion ? { companion: companion.info } : {}),
    ...(model.timeWeights
      ? { timeWeights: [...model.timeWeights].map(([frame, weight]) => ({ frame, weight })) }
      : {}),
    stoppedAt: conflicts,
    otherVisits: [...model.otherVisits].map(([frame, weight]) => ({ frame, weight })),
    surface: {
      vertices: count,
      triangles: geometry.indices.length / 3,
      cellMetres: geometry.step,
      unpainted,
      repeatedVertices: repeated,
      verticesWithConflict: disputed,
      ...(support ? { byPose: support } : {}),
      ...(byRecording ? { byRecording } : {}),
      discardedTriangles: geometry.removed,
    },
    sources,
    ...(room
      ? roomContext(scan, model, repeat)
      : {
          camera: reference
            ? { eye: reference.camera.pose.slice(12, 15) as XYZ, target: centre, fov: 48 }
            : detailCamera(centre, cameraPose(scan.frames[frame].pose), radius),
        }),
    notes,
  }
}

export function detailGLB(
  info: DetailInfo,
  geometry: DetailVertices,
  groups: Patch[],
  photos: Map<string, Uint8Array>,
) {
  const layers = groups.some((p) => p.nearbyIndices < p.indices.length)
    ? [
        { name: 'Nearby', extras: { surfaces: 'nearby' } },
        { name: 'Surroundings', extras: { surfaces: 'surroundings' } },
      ]
    : [{ name: info.id }]
  return photoAsset(
    info,
    geometry,
    groups,
    layers,
    ({ indices, nearbyIndices }) => [indices.subarray(0, nearbyIndices), indices.subarray(nearbyIndices)],
    [
      { name: '_KUMO_ADJUSTED', data: geometry.adjusted, lanes: 2 },
      { name: '_KUMO_OTHER', data: geometry.companion, lanes: 2 },
      { name: '_KUMO_EXAMPLES', data: geometry.examples, lanes: 4 },
    ],
    (source) => photoKey(info.recordingId, source),
    photos,
  )
}
