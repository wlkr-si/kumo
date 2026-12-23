import {
  checkPoint,
  describeCamera,
  lookAt,
  overview,
  type PerspectiveCamera,
  placeAt,
  project,
  readPerspective,
  resized,
} from './camera.ts'
import { classes, type Scan, type XYZ } from './capture.ts'
import { type Box, type Surface, surface } from './geometry.ts'
import type { OpenedScan } from './recording.ts'
import { Refusal } from './select.ts'
import { meshView, roomCloud, type RoomCloud, type RoomView, roomView } from './view.ts'

export const looks = ['colour', 'surface'] as const
export type Look = (typeof looks)[number]
export const presets = ['overview', 'top', 'inside'] as const
export type Preset = (typeof presets)[number]
export type Geometry = { look: 'colour'; cloud: RoomCloud } | { look: 'surface'; mesh: Surface }
export type Render = {
  width: number
  height: number
  rgba: Uint8Array
  depth: Float32Array
  source: Int32Array
  emptyFraction: number
}
export type ViewRequest = {
  preset?: Preset
  eye?: XYZ
  target?: XYZ
  fov?: number
  look?: Look
  cut?: number | null
  width?: number
  height?: number
  points?: XYZ[]
}
export type SavedView = { saved: unknown; look?: Look; points?: XYZ[] }
export type ViewReference = {
  kind: 'view'
  version: 1
  recordingId: string
  samples: { frames: number; meshes: number }
  look: Look
  cutY: number | null
  target: XYZ | null
  camera: PerspectiveCamera
}

const settings = {
  detail: 2,
  hiddenFacing: 0.15,
  size: [960, 720],
  fov: { overview: 32, top: 32, inside: 65, eye: 60 },
  points: 100,
  toleranceMetres: 0.03,
  tolerancePixels: 3,
  meshMargin: 0.25,
}
const classColors = [
  [225, 218, 204],
  [143, 171, 170],
  [184, 161, 136],
  [201, 207, 202],
  [225, 152, 87],
  [92, 189, 172],
  [143, 203, 223],
  [174, 140, 112],
]
const sun = [0.33, 0.8, 0.5]
const radians = Math.PI / 180
const round = (v: number) => Math.round(v * 10000) / 10000 + 0

function faceNormals({ positions: p, indices }: Surface) {
  const normals = new Float32Array(indices.length)
  for (let i = 0; i < indices.length; i += 3) {
    const a = 3 * indices[i],
      b = 3 * indices[i + 1],
      c = 3 * indices[i + 2]
    const ux = p[b] - p[a],
      uy = p[b + 1] - p[a + 1],
      uz = p[b + 2] - p[a + 2],
      vx = p[c] - p[a],
      vy = p[c + 1] - p[a + 1],
      vz = p[c + 2] - p[a + 2]
    const x = uy * vz - uz * vy,
      y = uz * vx - ux * vz,
      z = ux * vy - uy * vx
    const size = Math.sqrt(x * x + y * y + z * z)
    if (!size) continue
    normals[i] = x / size
    normals[i + 1] = y / size
    normals[i + 2] = z / size
  }
  return normals
}

type Target = { camera: PerspectiveCamera; cut: number; depth: Float32Array; source: Int32Array }

function drawMesh({ camera, cut, depth, source }: Target, mesh: Surface, normals: Float32Array) {
  const { width, height, pose: m, near, far } = camera
  const [fx, fy, cx, cy] = camera.intrinsics
  const { positions: p, indices } = mesh
  const ring = new Float64Array(12)
  const corner = new Float64Array(9)
  for (let i = 0; i < indices.length; i += 3) {
    const first = 3 * indices[i]
    const facing =
      normals[i] * (m[12] - p[first]) +
      normals[i + 1] * (m[13] - p[first + 1]) +
      normals[i + 2] * (m[14] - p[first + 2])
    if (!(facing > 0)) continue
    let lowest = Infinity,
      highest = -Infinity,
      behind = 0
    for (let k = 0; k < 3; k++) {
      const at = 3 * indices[i + k]
      const dx = p[at] - m[12],
        dy = p[at + 1] - m[13],
        dz = p[at + 2] - m[14]
      corner[3 * k] = m[0] * dx + m[1] * dy + m[2] * dz
      corner[3 * k + 1] = m[4] * dx + m[5] * dy + m[6] * dz
      corner[3 * k + 2] = -(m[8] * dx + m[9] * dy + m[10] * dz)
      if (corner[3 * k + 2] < near) behind++
      lowest = Math.min(lowest, p[at + 1])
      highest = Math.max(highest, p[at + 1])
    }
    if (behind === 3 || lowest > cut) continue
    let count = 0
    for (let k = 0; k < 3; k++) {
      const a = 3 * k,
        b = 3 * ((k + 1) % 3)
      const da = corner[a + 2],
        db = corner[b + 2]
      if (da >= near) {
        ring[3 * count] = cx + (fx * corner[a]) / da
        ring[3 * count + 1] = cy - (fy * corner[a + 1]) / da
        ring[3 * count++ + 2] = 1 / da
      }
      if (da >= near !== db >= near) {
        const t = (near - da) / (db - da)
        ring[3 * count] = cx + (fx * (corner[a] + (corner[b] - corner[a]) * t)) / near
        ring[3 * count + 1] = cy - (fy * (corner[a + 1] + (corner[b + 1] - corner[a + 1]) * t)) / near
        ring[3 * count++ + 2] = 1 / near
      }
    }
    const crossing = highest > cut
    for (let k = 2; k < count; k++) {
      const ax = ring[0],
        ay = ring[1],
        bx = ring[3 * k - 3],
        by = ring[3 * k - 2],
        qx = ring[3 * k],
        qy = ring[3 * k + 1]
      const area = (bx - ax) * (qy - ay) - (by - ay) * (qx - ax)
      if (!area) continue
      const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, qx))),
        x1 = Math.min(width - 1, Math.floor(Math.max(ax, bx, qx))),
        y0 = Math.max(0, Math.ceil(Math.min(ay, by, qy))),
        y1 = Math.min(height - 1, Math.floor(Math.max(ay, by, qy)))
      const ia = ring[2],
        ib = ring[3 * k - 1] - ia,
        iq = ring[3 * k + 2] - ia
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++) {
          const s = ((x - ax) * (qy - ay) - (y - ay) * (qx - ax)) / area,
            t = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area
          if (s < 0 || t < 0 || s + t > 1) continue
          const d = 1 / (ia + s * ib + t * iq)
          const at = y * width + x
          if (!(d < depth[at]) || d > far) continue
          if (crossing && m[13] + d * ((m[1] * (x - cx)) / fx + (m[5] * (cy - y)) / fy - m[9]) > cut) continue
          depth[at] = d
          source[at] = i / 3
        }
    }
  }
}

function drawCloud({ camera, cut, depth, source }: Target, cloud: RoomCloud) {
  const { width, height, pose: m, near, far } = camera
  const [fx, fy, cx, cy] = camera.intrinsics
  const { positions: p, normals: n, radii } = cloud
  for (let i = 0; i < radii.length; i++) {
    const at = 3 * i
    if (p[at + 1] > cut) continue
    const dx = p[at] - m[12],
      dy = p[at + 1] - m[13],
      dz = p[at + 2] - m[14]
    const d = -(m[8] * dx + m[9] * dy + m[10] * dz)
    if (d < near || d > far) continue
    const size = Math.sqrt(n[at] ** 2 + n[at + 1] ** 2 + n[at + 2] ** 2)
    const facing = -(n[at] * dx + n[at + 1] * dy + n[at + 2] * dz)
    if (facing < settings.hiddenFacing * size * Math.sqrt(dx * dx + dy * dy + dz * dz)) continue
    const u = cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / d,
      v = cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / d
    const radius = Math.max(radii[i], (0.8 * d) / fy)
    const rx = (radius * fx) / d,
      ry = (radius * fy) / d
    const x0 = Math.max(0, Math.ceil(u - rx)),
      x1 = Math.min(width - 1, Math.floor(u + rx)),
      y0 = Math.max(0, Math.ceil(v - ry)),
      y1 = Math.min(height - 1, Math.floor(v + ry))
    if (x0 > x1 || y0 > y1) continue
    const nx = m[0] * n[at] + m[1] * n[at + 1] + m[2] * n[at + 2],
      ny = m[4] * n[at] + m[5] * n[at + 1] + m[6] * n[at + 2],
      nz = Math.max(m[8] * n[at] + m[9] * n[at + 1] + m[10] * n[at + 2], 0.3 * size)
    const limit = radius * radius
    for (let y = y0; y <= y1; y++) {
      const oy = ((v - y) * d) / fy
      for (let x = x0; x <= x1; x++) {
        const ox = ((x - u) * d) / fx
        const rise = -(nx * ox + ny * oy) / nz
        const spread = ox * ox + oy * oy + rise * rise
        if (spread > limit) continue
        const z = d - rise + (0.5 * spread) / radius
        const to = y * width + x
        if (!(z < depth[to]) || z < near) continue
        depth[to] = z
        source[to] = i
      }
    }
  }
}

function paintMesh(
  tint: Uint8Array,
  { camera, depth, source }: Target,
  mesh: Surface,
  normals: Float32Array,
) {
  const { width, height } = camera
  const steps = [1, width]
  for (let y = 0, at = 0; y < height; y++)
    for (let x = 0; x < width; x++, at++) {
      const face = source[at]
      if (face < 0) continue
      const n = 3 * face
      let light = 0.74 + 0.36 * (normals[n] * sun[0] + normals[n + 1] * sun[1] + normals[n + 2] * sun[2])
      if (x > 0 && y > 0 && x < width - 1 && y < height - 1)
        for (const step of steps) {
          const after = source[at + step]
          const bend = Math.abs((1 / depth[at - step] + 1 / depth[at + step]) * depth[at] - 2)
          const crease =
            after >= 0 &&
            after !== face &&
            normals[n] * normals[3 * after] +
              normals[n + 1] * normals[3 * after + 1] +
              normals[n + 2] * normals[3 * after + 2] <
              0.75
          if (crease || bend > 0.02) {
            light *= 0.45
            break
          }
        }
      const base = classColors[mesh.categories[face]] ?? classColors[0]
      for (let k = 0; k < 3; k++) tint[3 * at + k] = Math.min(255, base[k] * light)
    }
}

export function render(camera: PerspectiveCamera, geometry: Geometry, cutY: number | null = null): Render {
  const { width, height } = camera
  const detail = settings.detail
  const wide = width * detail,
    total = wide * height * detail
  try {
    const target: Target = {
      camera: resized(camera, wide, height * detail),
      cut: cutY ?? Infinity,
      depth: new Float32Array(total).fill(Infinity),
      source: new Int32Array(total).fill(-1),
    }
    const tint = new Uint8Array(total * 3)
    if (geometry.look === 'surface') {
      const normals = faceNormals(geometry.mesh)
      drawMesh(target, geometry.mesh, normals)
      paintMesh(tint, target, geometry.mesh, normals)
    } else {
      drawCloud(target, geometry.cloud)
      const { colors } = geometry.cloud
      for (let i = 0; i < total; i++)
        if (target.source[i] >= 0)
          for (let k = 0; k < 3; k++) tint[3 * i + k] = colors[3 * target.source[i] + k]
    }
    const rgba = new Uint8Array(width * height * 4),
      depth = new Float32Array(width * height).fill(Infinity),
      source = new Int32Array(width * height).fill(-1)
    let empty = 0
    for (let y = 0, at = 0; y < height; y++)
      for (let x = 0; x < width; x++, at++) {
        const nothing = (x + y) % 12 < 1 ? 196 : 238
        let r = 0,
          g = 0,
          b = 0
        for (let k = 0; k < detail * detail; k++) {
          const from = (y * detail + Math.floor(k / detail)) * wide + x * detail + (k % detail)
          if (target.source[from] < 0) {
            r += nothing
            g += nothing
            b += nothing
            continue
          }
          r += tint[3 * from]
          g += tint[3 * from + 1]
          b += tint[3 * from + 2]
          if (target.depth[from] < depth[at]) {
            depth[at] = target.depth[from]
            source[at] = target.source[from]
          }
        }
        if (source[at] < 0) empty++
        rgba[4 * at] = Math.round(r / detail ** 2)
        rgba[4 * at + 1] = Math.round(g / detail ** 2)
        rgba[4 * at + 2] = Math.round(b / detail ** 2)
        rgba[4 * at + 3] = 255
      }
    return { width, height, rgba, depth, source, emptyFraction: empty / (width * height) }
  } catch (e) {
    if (!(e instanceof RangeError)) throw e
    throw new Refusal(
      'renderer_unavailable',
      'There is not enough memory to render this view. Ask for a smaller size or close other work, then try again.',
      'unavailable',
      { width, height },
    )
  }
}

function describeSource(geometry: Geometry, source: number) {
  return geometry.look === 'surface'
    ? { from: 'mesh', class: classes[geometry.mesh.categories[source]] ?? 'unknown' }
    : { from: 'depth', confidence: geometry.cloud.confidence[source] }
}

export function locate(
  camera: PerspectiveCamera,
  picture: Render,
  geometry: Geometry,
  cutY: number | null,
  point: XYZ,
) {
  const at = project(camera, point)
  if (!at) return { point, x: null, y: null, inside: false, state: 'behind_camera' as const }
  const place = { point, x: round(at.x), y: round(at.y), depthMetres: round(at.depth), inside: at.inside }
  if (!at.inside) return { ...place, state: 'outside' as const }
  if (cutY !== null && point[1] > cutY) return { ...place, state: 'cut_away' as const }
  const { width, height, depth, source } = picture
  const tolerance = Math.max(
    settings.toleranceMetres,
    (settings.tolerancePixels * at.depth) / camera.intrinsics[1],
  )
  const x = Math.min(width - 1, Math.max(0, Math.round(at.x))),
    y = Math.min(height - 1, Math.max(0, Math.round(at.y)))
  const centre = y * width + x
  let match = -1
  for (let v = Math.max(0, y - 1); v <= Math.min(height - 1, y + 1); v++)
    for (let u = Math.max(0, x - 1); u <= Math.min(width - 1, x + 1); u++) {
      const near = v * width + u
      const off = Math.abs(depth[near] - at.depth)
      if (off <= tolerance && (match < 0 || off < Math.abs(depth[match] - at.depth))) match = near
    }
  const shown = match < 0 ? centre : match
  const drawn =
    source[shown] < 0
      ? null
      : {
          depthMetres: round(depth[shown]),
          world: placeAt(camera, shown % width, Math.floor(shown / width), depth[shown]).map(round),
          ...describeSource(geometry, source[shown]),
        }
  const state = match >= 0 ? 'visible' : depth[centre] < at.depth ? 'hidden' : 'open'
  return { ...place, state: state as 'visible' | 'hidden' | 'open', toleranceMetres: round(tolerance), drawn }
}

function unusable(look: Look | undefined, scan: Scan): never {
  if (look === 'colour')
    throw new Refusal(
      'missing_depth',
      scan.meshes.length
        ? 'This scan has no usable depth for a colour view. Use the surface look, which draws its mesh.'
        : 'This scan has no usable depth and no mesh, so there is no room to draw. Look at its pictures with ./kumo sheet.',
      'unavailable',
    )
  if (look === 'surface')
    throw new Refusal(
      'missing_mesh',
      scan.frames.length
        ? 'This scan has no mesh for a surface view. Use the colour look, which draws its depth points.'
        : 'This scan has no mesh and no depth, so there is no room to draw. Scan the room again.',
      'unavailable',
    )
  throw new Refusal(
    'missing_geometry',
    'This scan has no usable depth and no mesh, so there is no room to draw. Look at its pictures with ./kumo sheet, or scan the room again.',
    'unavailable',
  )
}

async function load(scan: Scan, look: Look | undefined, whole: boolean) {
  const cloud = (whole || look !== 'surface') && scan.frames.length ? await roomCloud(scan) : null
  const points = cloud?.radii.length ? cloud : null
  const model = (whole || look !== 'colour') && scan.meshes.length ? await surface(scan) : null
  const mesh = model?.indices.length ? model : null
  const chosen = look ?? (points ? 'colour' : 'surface')
  if (chosen === 'colour' && points)
    return { points, mesh, geometry: { look: chosen, cloud: points } as Geometry }
  if (chosen === 'surface' && mesh) return { points, mesh, geometry: { look: chosen, mesh } as Geometry }
  return unusable(whole && !points && !mesh ? undefined : look, scan)
}

function sampled(positions: Float32Array, normals: Int8Array | null, [x0, y0, z0, x1, y1, z1]: Box) {
  const every = 3 * Math.max(1, Math.floor(positions.length / 3 / 6000))
  const places: XYZ[] = [],
    facing: XYZ[] = []
  for (let i = 0; i < positions.length; i += every) {
    const [x, y, z] = [positions[i], positions[i + 1], positions[i + 2]]
    if (x < x0 || x > x1 || y < y0 || y > y1 || z < z0 || z > z1) continue
    places.push([x, y, z])
    if (normals) facing.push([normals[i], normals[i + 1], normals[i + 2]])
  }
  return { places, facing }
}

function outline(points: RoomCloud | null, mesh: Surface | null, { box, cut }: RoomView) {
  const margin = settings.meshMargin
  const around = box.map((v, k) => (k === 4 && cut !== null ? v : k < 3 ? v - margin : v + margin)) as Box
  return [
    ...(points ? sampled(points.positions, null, box).places : []),
    ...(mesh ? sampled(mesh.positions, null, around).places : []),
  ]
}

function standing(scan: Scan, points: RoomCloud | null, view: RoomView, lens: Parameters<typeof lookAt>[2]) {
  const { places, facing } = points
    ? sampled(points.positions, points.normals, view.box)
    : { places: [], facing: [] }
  const every = Math.max(1, Math.ceil(scan.frames.length / 90))
  let best: { eye: XYZ; target: XYZ; frame: number } | null = null
  let most = 0
  for (let frame = 0; frame < scan.frames.length; frame += every) {
    const m = scan.frames[frame].pose
    const level = Math.hypot(m[8], m[10])
    if (level < 0.2) continue
    const pitch = Math.min(5, Math.max(-30, Math.atan2(-m[9], level) / radians)) * radians
    const eye: XYZ = [round(m[12]), round(m[13]), round(m[14])]
    const target: XYZ = [
      round(eye[0] - (m[8] / level) * 2 * Math.cos(pitch)),
      round(eye[1] + 2 * Math.sin(pitch)),
      round(eye[2] - (m[10] / level) * 2 * Math.cos(pitch)),
    ]
    const camera = lookAt(eye, target, lens)
    let seen = 0
    for (const [i, place] of places.entries()) {
      const n = facing[i]
      const toward = n[0] * (eye[0] - place[0]) + n[1] * (eye[1] - place[1]) + n[2] * (eye[2] - place[2])
      if (toward > 0 && project(camera, place)?.inside) seen++
    }
    if (seen <= most) continue
    most = seen
    best = { eye, target, frame }
  }
  if (!best)
    throw new Refusal(
      'missing_path',
      'No recorded camera position gives a level view of this room. Use the overview, or give an eye and a target.',
      'unavailable',
    )
  return best
}

function farEdge(eye: XYZ, box: Box) {
  const reach = [0, 1, 2].map((k) => Math.max(Math.abs(eye[k] - box[k]), Math.abs(eye[k] - box[k + 3])))
  return Math.ceil(Math.hypot(...reach)) + 1
}

async function plan(opened: OpenedScan, scan: Scan, request: ViewRequest) {
  const { eye, target, preset, cut } = request
  if ((eye === undefined) !== (target === undefined))
    throw new Refusal('invalid_camera', 'Give both an eye and a target, or a preset.', 'request')
  if (eye && preset)
    throw new Refusal('invalid_camera', 'Give either a preset or an eye and a target, not both.', 'request')
  if (cut !== undefined && cut !== null && !(Number.isFinite(cut) && cut > 0))
    throw new Refusal(
      'invalid_cut',
      'Give the cut as metres above the floor, more than 0, or none to keep everything.',
      'request',
    )
  const name = eye ? 'eye' : (preset ?? 'overview')
  const [width, height] = [request.width ?? settings.size[0], request.height ?? settings.size[1]]
  const lens = { fov: request.fov ?? settings.fov[name], width, height }
  lookAt(eye ?? [0, 0, 0], target ?? [0, 0, -1], lens)
  const { points, mesh, geometry } = await load(scan, request.look, true)
  const view = points ? roomView(points, mesh) : meshView(mesh as Surface)
  let from: { eye: XYZ; target: XYZ }
  let chosen: Record<string, unknown> = {}
  if (eye && target) from = { eye, target }
  else if (name === 'inside') {
    const { frame, ...stand } = standing(scan, points, view, lens)
    from = stand
    chosen = {
      frame,
      time: scan.frames[frame].time,
      note: 'The recorded phone position that takes in the most of the room, facing the way the phone faced. Kumo does not know whether it is a doorway.',
    }
  } else {
    const places = outline(points, mesh, view)
    const framed =
      name === 'top'
        ? overview(view.box, places, lens, 0, 90)
        : overview(view.box, places, lens, view.azimuth)
    from = { eye: framed.eye.map(round) as XYZ, target: framed.target.map(round) as XYZ }
    chosen = { azimuth: framed.azimuth, elevation: framed.elevation }
  }
  const above = view.cut !== null && from.eye[1] > view.cut
  const cutY = cut === undefined ? (above ? view.cut : null) : cut === null ? null : view.floor + cut
  const bounds = geometry.look === 'colour' ? geometry.cloud.bounds : geometry.mesh.bounds
  const camera = lookAt(from.eye, from.target, { ...lens, far: farEdge(from.eye, bounds) })
  const reference: ViewReference = {
    kind: 'view',
    version: 1,
    recordingId: opened.recordingId,
    samples: { frames: scan.frames.length, meshes: scan.meshes.length },
    look: geometry.look,
    cutY: cutY === null ? null : round(cutY),
    target: from.target,
    camera,
  }
  return {
    geometry,
    reference,
    chosen: { preset: eye ? null : name, ...chosen },
    room: { floorY: round(view.floor), ceiling: view.ceiling, box: view.box.map(round) },
  }
}

function readView(opened: OpenedScan, scan: Scan, saved: unknown): ViewReference {
  const outer = (typeof saved === 'object' && saved !== null ? saved : {}) as Record<string, unknown>
  const ref = (outer.reference ?? outer) as ViewReference
  const cut = ref.cutY
  if (
    ref.kind !== 'view' ||
    ref.version !== 1 ||
    !looks.includes(ref.look) ||
    !(cut === null || (typeof cut === 'number' && Number.isFinite(cut)))
  )
    throw new Refusal(
      'invalid_reference',
      'This is not a view reference this version of Kumo can draw. Pass the reference a view returned.',
      'request',
    )
  if (ref.recordingId !== opened.recordingId)
    throw new Refusal(
      'wrong_recording',
      'This reference belongs to another recording. Open its original scan.',
      'request',
    )
  const samples = { frames: scan.frames.length, meshes: scan.meshes.length }
  if (ref.samples?.frames !== samples.frames || ref.samples?.meshes !== samples.meshes)
    throw new Refusal(
      'changed_recording',
      'This copy of the recording holds different samples from the one that was drawn, so the picture would differ. Use the same copy, or ask for a new view.',
      'request',
      { samples },
    )
  if (ref.target !== null) checkPoint(ref.target, 'the reference target')
  return {
    kind: 'view',
    version: 1,
    recordingId: opened.recordingId,
    samples,
    look: ref.look,
    cutY: cut,
    target: ref.target,
    camera: readPerspective(ref.camera),
  }
}

export async function openView(opened: OpenedScan, scan: Scan, request: ViewRequest | SavedView) {
  const points = request.points ?? []
  if (points.length > settings.points)
    throw new Refusal('too_many_points', `Give at most ${settings.points} points at a time.`, 'request')
  for (const [i, point] of points.entries()) checkPoint(point, `point ${i + 1}`)
  let planned: Awaited<ReturnType<typeof plan>> | null = null
  let view: ViewReference
  let geometry: Geometry
  if ('saved' in request) {
    view = readView(opened, scan, request.saved)
    view.look = request.look ?? view.look
    geometry = (await load(scan, view.look, false)).geometry
  } else {
    planned = await plan(opened, scan, request)
    view = planned.reference
    geometry = planned.geometry
  }
  return {
    draw(width = view.camera.width, height = view.camera.height) {
      const same = width === view.camera.width && height === view.camera.height
      const camera = same ? view.camera : resized(view.camera, width, height)
      const picture = render(camera, geometry, view.cutY)
      const notes: string[] = []
      if (picture.emptyFraction === 1)
        notes.push('Nothing scanned is in this view. Turn the camera toward the room, or use the overview.')
      if (geometry.look === 'colour' && geometry.cloud.stats.minConfidence === 0)
        notes.push('This scan has only low confidence depth, so shapes may be wrong.')
      return {
        picture,
        result: {
          kind: 'rendered' as const,
          recordingId: opened.recordingId,
          units: 'metres' as const,
          look: view.look,
          ...(planned ? { view: planned.chosen, room: planned.room } : {}),
          width,
          height,
          camera,
          ...describeCamera(camera),
          target: view.target,
          clipping: {
            nearMetres: camera.near,
            farMetres: camera.far,
            cutY: view.cutY,
            facingAway: 'left out' as const,
          },
          surfaces: { drawn: 'observed' as const, empty: 'unseen' as const },
          emptyFraction: round(picture.emptyFraction),
          points: points.map((point) => locate(camera, picture, geometry, view.cutY, point)),
          notes,
          reference: { ...view, camera },
        },
      }
    },
  }
}
