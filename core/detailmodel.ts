import type { Scan, XYZ } from './capture.ts'
import { lookAt, overview, project } from './camera.ts'
import type { DetailSurface } from './detail.ts'
import type { Patch, TextureSource } from './detailmap.ts'
import { bounds, type Box } from './geometry.ts'
import { binaryScene } from './gltf.ts'
import { visibleTriangles } from './render.ts'
import { uprightTurn } from './upright.ts'
import { surfaceTolerance } from './volume.ts'
import { sha256 } from './recording.ts'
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

function roomContext(scan: Scan, { centre, anchor, frames, geometry }: DetailSurface, kept: Uint8Array) {
  const { positions: p, support, indices, step } = geometry
  const box: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  const outline: XYZ[] = []
  const stride = Math.max(1, Math.ceil(kept.length / 4096))
  let count = 0
  for (let i = 0; i < kept.length; i++) {
    if (!kept[i]) continue
    for (let j = 0; j < 3; j++) {
      box[j] = Math.min(box[j], p[3 * i + j])
      box[j + 3] = Math.max(box[j + 3], p[3 * i + j])
    }
    if (count++ % stride === 0) outline.push([p[3 * i], p[3 * i + 1], p[3 * i + 2]])
  }
  const focus = { eye: centre, target: anchor.world, fov: 55 }
  const context = {
    bounds: box,
    firstTime: scan.frames[frames[0].index].time,
    lastTime: scan.frames[frames[frames.length - 1].index].time,
    focus,
  }
  const lens = { width: 160, height: 128, fov: 45 }
  const azimuth = (Math.atan2(centre[0] - anchor.world[0], centre[2] - anchor.world[2]) * 180) / Math.PI
  let best = 0
  let camera = focus
  for (const [turn, elevation] of [
    [0, 38],
    [35, 36],
    [-35, 36],
    [20, 54],
    [-20, 54],
  ]) {
    const { eye, target } = overview(box, outline, lens, azimuth + turn, elevation)
    const view = lookAt(eye, target, lens)
    const { depth, source } = visibleTriangles(view, geometry)
    const selected = project(view, anchor.world)
    let score = 0
    for (const face of source) if (face >= 0) score += support[indices[3 * face]] >= 2 ? 1 : 0.5
    if (selected?.inside) {
      const i = Math.round(selected.x) + Math.round(selected.y) * lens.width
      if (Math.abs(depth[i] - selected.depth) < Math.max(0.06, step * 3)) score *= 1.5
    }
    if (score > best) {
      best = score
      camera = { eye, target, fov: lens.fov }
    }
  }
  return { camera, context }
}

export async function detailInfo(scan: Scan, recordingId: string, model: DetailSurface, groups: Patch[]) {
  const { anchor, centre, radius, geometry, frames, conflicts } = model
  const { frame, x, y, time, depth, level, edge, weak } = anchor
  const pixel = { frame, x, y }
  const room = model.scope === 'room'
  const key = {
    kind: 'detail' as const,
    version: room ? 3 : 2,
    recordingId,
    pixel,
    radiusMetres: radius,
    ...(room ? { scope: 'room' as const } : {}),
  }
  const id = `detail-${(await sha256(JSON.stringify(key))).slice(0, 24)}`
  const sources: (TextureSource & { triangles: number })[] = []
  const repeat = new Uint8Array(geometry.support.length)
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
      if (geometry.support[v] >= 2) repeated++
      if (geometry.conflicts[v]) disputed++
    }
  }
  const { photo, check } = atSelection(scan, model)
  const notes = [
    'Surfaces are reconstructed. A line in a photo may have no separate depth. Use the recording to measure.',
    'Photo colours are adjusted near seams. Dark gaps have no surface. Grey surfaces lack a matching picture.',
  ]
  if (room)
    notes.push(
      'This is a partial view around the camera. The radius includes any visible parts of adjoining spaces. Gaps do not establish clearance.',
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
    stoppedAt: conflicts,
    otherVisits: [...model.otherVisits].map(([frame, weight]) => ({ frame, weight })),
    surface: {
      vertices: count,
      triangles: geometry.indices.length / 3,
      cellMetres: geometry.step,
      unpainted,
      repeatedVertices: repeated,
      verticesWithConflict: disputed,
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
  model: DetailSurface,
  groups: Patch[],
  photos: Map<number, Uint8Array>,
) {
  const chunks: Uint8Array[] = [],
    bufferViews: object[] = [],
    accessors: object[] = [],
    materials: object[] = [],
    primitives: object[] = []
  const textures: object[] = [],
    images: object[] = []
  let length = 0
  function data(array: Float32Array | Uint32Array | Uint8Array, target?: number) {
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
  function add(array: Float32Array | Uint32Array, lanes: 1 | 2 | 3) {
    const box = lanes === 3 ? bounds(array) : null
    return (
      accessors.push({
        bufferView: data(array, lanes === 1 ? 34963 : 34962),
        componentType: lanes === 1 ? 5125 : 5126,
        count: array.length / lanes,
        type: lanes === 1 ? 'SCALAR' : lanes === 2 ? 'VEC2' : 'VEC3',
        ...(box ? { min: box.slice(0, 3), max: box.slice(3) } : {}),
      }) - 1
    )
  }
  const { positions, support, conflicts } = model.geometry
  for (const { vertices, indices, texture } of groups) {
    const p = new Float32Array(vertices.length * 3),
      counts = new Float32Array(vertices.length * 2)
    for (let i = 0; i < vertices.length; i++) {
      const v = vertices[i]
      for (let k = 0; k < 3; k++) p[3 * i + k] = positions[3 * v + k]
      counts[2 * i] = support[v]
      counts[2 * i + 1] = conflicts[v]
    }
    const attributes: Record<string, number> = { POSITION: add(p, 3), _KUMO_VIEWS: add(counts, 2) }
    const pbr: Record<string, unknown> = { metallicFactor: 0, roughnessFactor: 1 }
    const name = texture ? `frame-${texture.source.frame}` : 'unpainted'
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
      const jpeg = photos.get(source.frame)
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
    primitives.push({ attributes, indices: add(indices, 1), material })
  }
  return binaryScene(
    {
      asset: { version: '2.0', generator: 'kumo' },
      extensionsUsed: ['KHR_materials_unlit'],
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: info.id, mesh: 0 }],
      meshes: [{ primitives }],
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
