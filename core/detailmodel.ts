import type { Scan, XYZ } from './capture.ts'
import { roomContext } from './detailroom.ts'
import type { DetailSurface, DetailVertices } from './detail.ts'
import type { Patch, TextureSource } from './detailmap.ts'
import { photoKey } from './detailview.ts'
import { bounds } from './geometry.ts'
import { binaryScene } from './gltf.ts'
import { visibleTriangles } from './render.ts'
import { uprightTurn } from './upright.ts'
import { surfaceTolerance } from './volume.ts'
import { Refusal, sha256 } from './recording.ts'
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

function atSelection(scan: Scan, { anchor, geometry }: DetailSurface) {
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
  const toleranceMetres = surfaceTolerance(geometry.step, depth)
  const result = visibleTriangles(
    {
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
  const found = result.depth[0]
  if (!Number.isFinite(found))
    return {
      photo,
      check: { status: 'missing' as const, toleranceMetres, depthMetres: null, differenceMetres: null },
    }
  const differenceMetres = found - depth
  const status: 'agrees' | 'nearer' | 'farther' =
    Math.abs(differenceMetres) < toleranceMetres ? 'agrees' : differenceMetres < 0 ? 'nearer' : 'farther'
  return { photo, check: { status, toleranceMetres, depthMetres: found, differenceMetres } }
}

export async function detailInfo(scan: Scan, recordingId: string, model: DetailSurface, groups: Patch[]) {
  const { anchor, centre, radius, geometry, frames, conflicts, companion } = model
  const { frame, x, y, time, depth, level, edge, weak } = anchor
  const pixel = { frame, x, y }
  const room = model.scope === 'room'
  const key = {
    kind: 'detail' as const,
    version: companion ? 8 : room ? 6 : 7,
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
  const { photo, check } = atSelection(scan, model)
  const notes = [
    'Surfaces are reconstructed. A line in a photo may have no separate depth. Use the recording to measure.',
    'Photo colours are adjusted near seams. Dark gaps have no surface. Grey surfaces lack a matching picture.',
  ]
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
      ...(room ? { position: anchor.world } : {}),
    },
    units: 'metres',
    coordinates: 'recording',
    up: 'Y',
    frames: frames.map((f) => f.index),
    ...(companion ? { companion: companion.info } : {}),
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
      : { camera: detailCamera(centre, cameraPose(scan.frames[frame].pose), radius) }),
    notes,
  }
}

export function detailGLB(
  info: DetailInfo,
  geometry: DetailVertices,
  groups: Patch[],
  photos: Map<string, Uint8Array>,
) {
  const chunks: Uint8Array[] = [],
    bufferViews: object[] = [],
    accessors: object[] = [],
    materials: object[] = [],
    primitives: object[] = [],
    surroundings: object[] = []
  const textures: object[] = [],
    images: object[] = []
  let length = 0
  function data(array: Float32Array | Uint32Array | Uint16Array | Uint8Array, target?: number) {
    const id = bufferViews.push({ buffer: 0, byteOffset: length, byteLength: array.byteLength, target }) - 1
    chunks.push(new Uint8Array(array.buffer, array.byteOffset, array.byteLength))
    length += array.byteLength
    const pad = (4 - (length % 4)) % 4
    if (pad) {
      chunks.push(new Uint8Array(pad))
      length += pad
    }
    return id
  }
  function add(array: Float32Array | Uint32Array | Uint16Array, lanes: 1 | 2 | 3 | 4) {
    const box = lanes === 3 ? bounds(array) : null
    return (
      accessors.push({
        bufferView: data(array, lanes === 1 ? 34963 : 34962),
        componentType: lanes === 1 ? 5125 : array instanceof Uint16Array ? 5123 : 5126,
        count: array.length / lanes,
        type: lanes === 1 ? 'SCALAR' : `VEC${lanes}`,
        ...(box ? { min: box.slice(0, 3), max: box.slice(3) } : {}),
      }) - 1
    )
  }
  const { positions, support, conflicts, adjusted, companion, examples } = geometry
  for (const { vertices, indices, texture, nearbyIndices } of groups) {
    const p = new Float32Array(vertices.length * 3),
      counts = new Float32Array(vertices.length * 2)
    for (let i = 0; i < vertices.length; i++) {
      const v = vertices[i]
      for (let k = 0; k < 3; k++) p[3 * i + k] = positions[3 * v + k]
      counts[2 * i] = support[v]
      counts[2 * i + 1] = conflicts[v]
    }
    const attributes: Record<string, number> = { POSITION: add(p, 3), _KUMO_VIEWS: add(counts, 2) }
    function evidence(data: Uint8Array | Uint16Array, lanes: 2 | 4) {
      const part = new Uint16Array(vertices.length * lanes)
      for (let i = 0; i < vertices.length; i++) {
        const j = vertices[i] * lanes
        for (let k = 0; k < lanes; k++) part[i * lanes + k] = data[j + k]
      }
      return add(part, lanes)
    }
    if (adjusted) attributes._KUMO_ADJUSTED = evidence(adjusted, 2)
    if (companion) attributes._KUMO_OTHER = evidence(companion, 2)
    if (examples) attributes._KUMO_EXAMPLES = evidence(examples, 4)
    const pbr: Record<string, unknown> = { metallicFactor: 0, roughnessFactor: 1 }
    const name = texture ? `frame-${photoKey(info.recordingId, texture.source)}` : 'unpainted'
    if (texture) {
      const { xy, source } = texture
      const uv = new Float32Array(xy.length)
      const { width, height } = source.reduced ?? source
      const step = source.reduced?.step ?? 1
      for (let i = 0; i < xy.length; i += 2) {
        uv[i] = (xy[i] - source.left + 0.5) / (width * step)
        uv[i + 1] = (xy[i + 1] - source.top + 0.5) / (height * step)
      }
      attributes.TEXCOORD_0 = add(uv, 2)
      const jpeg = photos.get(photoKey(info.recordingId, source))
      if (!jpeg) throw new Error(`Missing photo for ${name}`)
      const image = images.push({ name, bufferView: data(jpeg), mimeType: 'image/jpeg' }) - 1
      pbr.baseColorTexture = { index: textures.push({ source: image, sampler: 0 }) - 1 }
    } else pbr.baseColorFactor = [0.21, 0.23, 0.23, 1]
    const material =
      materials.push({
        name,
        pbrMetallicRoughness: pbr,
        extensions: { KHR_materials_unlit: {} },
        extras: texture?.source,
      }) - 1
    if (nearbyIndices)
      primitives.push({ attributes, indices: add(indices.subarray(0, nearbyIndices), 1), material })
    if (nearbyIndices < indices.length)
      surroundings.push({ attributes, indices: add(indices.subarray(nearbyIndices), 1), material })
  }
  const nodes = surroundings.length
    ? [
        { name: 'Nearby', mesh: 0, extras: { surfaces: 'nearby' } },
        { name: 'Surroundings', mesh: 1, extras: { surfaces: 'surroundings' } },
      ]
    : [{ name: info.id, mesh: 0 }]
  const meshes = [{ primitives }]
  if (surroundings.length) meshes.push({ primitives: surroundings })
  return binaryScene(
    {
      asset: { version: '2.0', generator: 'kumo' },
      extensionsUsed: ['KHR_materials_unlit'],
      scene: 0,
      scenes: [{ nodes: nodes.map((node) => node.mesh) }],
      nodes,
      meshes,
      materials,
      textures,
      images,
      samplers: [{ wrapS: 33071, wrapT: 33071 }],
      buffers: [{ byteLength: length }],
      bufferViews,
      accessors,
      extras: { kumo: info },
    },
    chunks,
    length,
  )
}
