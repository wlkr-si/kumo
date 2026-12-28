import {
  checkPoint,
  checkProbe,
  describeCamera,
  lookAt,
  overview,
  type PerspectiveCamera,
  project,
  readPerspective,
  resized,
} from './camera.ts'
import { classes, type Scan, type XYZ } from './capture.ts'
import { type Box, damagedNote, damagedSections, faceNormals, roomSurface, type Surface } from './geometry.ts'
import type { OpenedScan } from './recording.ts'
import { Refusal } from './select.ts'
import { meshView, roomCloud, type RoomCloud, type RoomView, roomView } from './view.ts'

export const looks = ['colour', 'surface'] as const
export type Look = (typeof looks)[number]
export const presets = ['overview', 'top', 'inside'] as const
export type Preset = (typeof presets)[number]
export type Geometry =
  | { look: 'colour'; cloud: RoomCloud }
  | { look: 'surface'; mesh: Surface; normals: Float32Array; winding: Winding }
export type Winding = { facing: 'kept' | 'reversed' | 'mixed' | 'unchecked'; agreement: number | null }
export type Render = {
  width: number
  height: number
  rgba: Uint8Array
  depth: Float32Array
  source: Int32Array
  leftOut: Uint8Array
  emptyFraction: number
  leftOutFraction: number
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
  grazeMetres: 0.3,
  leastNear: 0.01,
  facing: { views: 6, viewWidth: 160, votes: 500, clear: 0.65 },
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
const tile = 3
const round = (v: number) => Math.round(v * 10000) / 10000 + 0

type Triangles = Pick<Surface, 'positions' | 'indices'>

type Target = {
  camera: PerspectiveCamera
  cut: number
  depth: Float32Array
  source: Int32Array
  flags: Uint8Array
}
type Pass = 'front' | 'both' | 'left out' | 'nearest'

function targetFor(camera: PerspectiveCamera, cut: number): Target {
  const total = camera.width * camera.height
  return {
    camera,
    cut,
    depth: new Float32Array(total).fill(Infinity),
    source: new Int32Array(total).fill(-1),
    flags: new Uint8Array(total),
  }
}

export type ProjectedBlock = {
  start: number
  end: number
  nearest: number
  left: number
  right: number
  top: number
  bottom: number
}

function covered({ depth, camera }: Target, block: ProjectedBlock) {
  const nearest = Math.fround(block.nearest)
  if (nearest < camera.near) return false
  for (let y = block.top; y <= block.bottom; y++) {
    const last = y * camera.width + block.right
    for (let i = y * camera.width + block.left; i <= last; i++) if (depth[i] >= nearest) return false
  }
  return true
}

function recordNearest(target: Target, at: number, d: number, face: number) {
  const { depth, source, flags } = target
  const rounded = Math.fround(d)
  if (rounded > depth[at]) return
  const roundedUp = Number(d < rounded)
  if (rounded === depth[at]) {
    if (roundedUp !== flags[at]) {
      if (!roundedUp) return
    } else if (roundedUp ? face <= source[at] : face >= source[at]) return
  }
  flags[at] = roundedUp
  depth[at] = rounded
  source[at] = face
}

export function visibleTriangles(
  camera: PerspectiveCamera,
  mesh: Triangles,
  normals: Float32Array = faceNormals(mesh),
  blocks?: ProjectedBlock[],
  order?: Uint32Array,
) {
  const result = targetFor(camera, Infinity)
  if (blocks) {
    blocks.sort((a, b) => a.nearest - b.nearest)
    for (const block of blocks) {
      if (covered(result, block)) continue
      drawMesh(result, mesh, normals, 'nearest', block.start, block.end, order)
    }
  } else drawMesh(result, mesh, normals, 'front')
  return { depth: result.depth, source: result.source }
}

export function triangleAt<T extends Triangles>(
  camera: PerspectiveCamera,
  layers: T[],
  x: number,
  y: number,
) {
  checkProbe(camera, x, y)
  const target = targetFor({ ...camera, width: x + 1, height: y + 1 }, Infinity)
  const at = target.source.length - 1
  let hit: { layer: T; face: number; depth: number } | null = null
  for (const layer of layers) {
    target.source[at] = -1
    drawMesh(target, layer, faceNormals(layer), 'front', 0, layer.indices.length, undefined, x, y)
    if (target.source[at] >= 0) hit = { layer, face: target.source[at], depth: target.depth[at] }
  }
  return hit
}

function clippedTriangle(camera: PerspectiveCamera, near: number, corner: number[]) {
  const [fx, fy, cx, cy] = camera.intrinsics
  const ring: number[] = []
  for (let a = 0; a < 9; a += 3) {
    const b = (a + 3) % 9
    const da = corner[a + 2],
      db = corner[b + 2]
    if (da >= near) ring.push(cx + (fx * corner[a]) / da, cy - (fy * corner[a + 1]) / da, 1 / da)
    if (da >= near !== db >= near) {
      const t = (near - da) / (db - da)
      const x = corner[a] + (corner[b] - corner[a]) * t,
        y = corner[a + 1] + (corner[b + 1] - corner[a + 1]) * t
      ring.push(cx + (fx * x) / near, cy - (fy * y) / near, 1 / near)
    }
  }
  return ring
}

function drawMesh(
  target: Target,
  mesh: Triangles,
  normals: Float32Array,
  pass: Pass,
  start = 0,
  end = mesh.indices.length,
  order?: Uint32Array,
  left = 0,
  top = 0,
) {
  const { camera, cut, depth, source, flags: leftOut } = target
  const { pose: m, width, height, far } = camera
  const rest = pass === 'left out'
  const near = rest ? settings.leastNear : camera.near
  const [fx, fy, cx, cy] = camera.intrinsics
  const { positions: p, indices } = mesh
  for (let i = start; i < end; i += 3) {
    const a = 3 * indices[i]
    const dxA = p[a] - m[12],
      dyA = p[a + 1] - m[13],
      dzA = p[a + 2] - m[14]
    const facing = -(normals[i] * dxA + normals[i + 1] * dyA + normals[i + 2] * dzA)
    if ((pass === 'front' || pass === 'nearest') && !(facing > 0)) continue
    const b = 3 * indices[i + 1],
      c = 3 * indices[i + 2]
    const dxB = p[b] - m[12],
      dyB = p[b + 1] - m[13],
      dzB = p[b + 2] - m[14]
    const dxC = p[c] - m[12],
      dyC = p[c + 1] - m[13],
      dzC = p[c + 2] - m[14]
    const ad = -(m[8] * dxA + m[9] * dyA + m[10] * dzA)
    const bd = -(m[8] * dxB + m[9] * dyB + m[10] * dzB)
    const qd = -(m[8] * dxC + m[9] * dyC + m[10] * dzC)
    if (ad < near && bd < near && qd < near) continue
    const crossing = cut < Infinity && Math.max(p[a + 1], p[b + 1], p[c + 1]) > cut
    if (crossing && !rest && Math.min(p[a + 1], p[b + 1], p[c + 1]) > cut) continue
    if (rest && facing > 0 && !crossing && Math.min(ad, bd, qd) >= camera.near) continue
    const au = m[0] * dxA + m[1] * dyA + m[2] * dzA,
      av = m[4] * dxA + m[5] * dyA + m[6] * dzA
    const bu = m[0] * dxB + m[1] * dyB + m[2] * dzB,
      bv = m[4] * dxB + m[5] * dyB + m[6] * dzB
    const qu = m[0] * dxC + m[1] * dyC + m[2] * dzC,
      qv = m[4] * dxC + m[5] * dyC + m[6] * dzC
    const clipped =
      ad < near || bd < near || qd < near
        ? clippedTriangle(camera, near, [au, av, ad, bu, bv, bd, qu, qv, qd])
        : null
    const last = clipped?.length ?? 9
    for (let j = 6; j < last; j += 3) {
      const ax = clipped ? clipped[0] : cx + (fx * au) / ad,
        bx = clipped ? clipped[j - 3] : cx + (fx * bu) / bd,
        qx = clipped ? clipped[j] : cx + (fx * qu) / qd
      const x0 = Math.max(left, Math.ceil(Math.min(ax, bx, qx))),
        x1 = Math.min(width - 1, Math.floor(Math.max(ax, bx, qx)))
      if (x0 > x1) continue
      const ay = clipped ? clipped[1] : cy - (fy * av) / ad,
        by = clipped ? clipped[j - 2] : cy - (fy * bv) / bd,
        qy = clipped ? clipped[j + 1] : cy - (fy * qv) / qd
      const y0 = Math.max(top, Math.ceil(Math.min(ay, by, qy))),
        y1 = Math.min(height - 1, Math.floor(Math.max(ay, by, qy)))
      if (y0 > y1) continue
      const area = (bx - ax) * (qy - ay) - (by - ay) * (qx - ax)
      if (!area) continue
      const face = order ? order[i / 3] : i / 3
      const ia = clipped ? clipped[2] : 1 / ad,
        ib = (clipped ? clipped[j - 1] : 1 / bd) - ia,
        iq = (clipped ? clipped[j + 2] : 1 / qd) - ia
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++) {
          const at = y * width + x
          if (rest && (source[at] >= 0 || leftOut[at])) continue
          const s = ((x - ax) * (qy - ay) - (y - ay) * (qx - ax)) / area,
            t = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area
          if (s < 0 || t < 0 || s + t > 1) continue
          if (rest) {
            leftOut[at] = 1
            continue
          }
          const d = 1 / (ia + s * ib + t * iq)
          if (pass === 'nearest') {
            if (d <= far) recordNearest(target, at, d, face)
            continue
          }
          if (!(d < depth[at]) || d > far) continue
          if (crossing && m[13] + d * ((m[1] * (x - cx)) / fx + (m[5] * (cy - y)) / fy - m[9]) > cut) continue
          depth[at] = d
          source[at] = face
        }
    }
  }
}

function drawCloud(
  { camera, cut, depth, source, flags: leftOut }: Target,
  cloud: RoomCloud,
  rest: boolean,
  only?: Uint8Array,
) {
  const { width, height, pose: m, far } = camera
  const near = rest ? settings.leastNear : camera.near
  const [fx, fy, cx, cy] = camera.intrinsics
  const { positions: p, normals: n, radii } = cloud
  const reaches = only && tilesOf(only, width, height)
  for (let i = 0; i < radii.length; i++) {
    const at = 3 * i
    const dx = p[at] - m[12],
      dy = p[at + 1] - m[13],
      dz = p[at + 2] - m[14]
    const d = -(m[8] * dx + m[9] * dy + m[10] * dz)
    if (d < near) continue
    const size = Math.sqrt(n[at] ** 2 + n[at + 1] ** 2 + n[at + 2] ** 2)
    const facing = -(n[at] * dx + n[at + 1] * dy + n[at + 2] * dz)
    const drawn =
      d >= camera.near &&
      d <= far &&
      p[at + 1] <= cut &&
      facing >= settings.hiddenFacing * size * Math.sqrt(dx * dx + dy * dy + dz * dz)
    if (drawn === rest) continue
    const u = cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / d,
      v = cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / d
    const radius = Math.max(radii[i], (0.8 * d) / fy)
    const rx = (radius * fx) / d,
      ry = (radius * fy) / d
    const x0 = Math.max(0, Math.ceil(u - rx)),
      x1 = Math.min(width - 1, Math.floor(u + rx)),
      y0 = Math.max(0, Math.ceil(v - ry)),
      y1 = Math.min(height - 1, Math.floor(v + ry))
    if (x0 > x1 || y0 > y1 || (reaches && !reaches(x0, x1, y0, y1))) continue
    const nx = m[0] * n[at] + m[1] * n[at + 1] + m[2] * n[at + 2],
      ny = m[4] * n[at] + m[5] * n[at + 1] + m[6] * n[at + 2],
      nz = m[8] * n[at] + m[9] * n[at + 1] + m[10] * n[at + 2]
    const tilt = rest && nz < 0 ? Math.min(nz, -0.3 * size) : Math.max(nz, 0.3 * size)
    const limit = radius * radius
    const clip = x1 - x0 >= 11 && tilt !== 0
    const slopeX = clip ? nx / tilt : 0,
      slopeY = clip ? ny / tilt : 0
    const scale = 1 / (1 + slopeX * slopeX)
    const stretch = 1 + slopeY * slopeY * scale
    const skew = slopeX * slopeY * scale
    for (let y = y0; y <= y1; y++) {
      const oy = ((v - y) * d) / fy
      let start = x0,
        end = x1
      if (clip) {
        const span = (limit * 1.0000001 - oy * oy * stretch) * scale
        if (span < 0) continue
        const half = (Math.sqrt(span) * fx) / d + 1e-7
        const middle = u - (skew * oy * fx) / d
        start = Math.max(x0, Math.ceil(middle - half))
        end = Math.min(x1, Math.floor(middle + half))
      }
      for (let x = start; x <= end; x++) {
        const to = y * width + x
        if (only && !only[to]) continue
        if (rest && (source[to] >= 0 || leftOut[to])) continue
        const ox = ((x - u) * d) / fx
        const rise = -(nx * ox + ny * oy) / tilt
        const spread = ox * ox + oy * oy + rise * rise
        if (spread > limit) continue
        if (rest) {
          leftOut[to] = 1
          continue
        }
        const z = d - rise + (0.5 * spread) / radius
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

function backdrop(x: number, y: number, leftOut: number): readonly number[] {
  if (leftOut) return x % 8 < 2 && y % 8 < 2 ? [120, 132, 168] : [214, 220, 236]
  return (x + y) % 12 < 1 ? [196, 196, 196] : [238, 238, 238]
}

export type Gaps = { wider: RoomCloud; close: (seen: Uint8Array, width: number, height: number) => Uint8Array }

function closeGaps(target: Target, small: PerspectiveCamera, cloud: RoomCloud, { wider, close }: Gaps) {
  const { camera, cut, source, depth, flags: leftOut } = target
  const { detail } = settings
  const seen = new Uint8Array(source.length)
  for (let k = 0; k < source.length; k++) if (source[k] >= 0) seen[k] = 1
  const near = close(seen, camera.width, camera.height)
  const under = targetFor(small, cut)
  const wanted = new Uint8Array(under.source.length)
  const each = (use: (k: number, from: number) => void) => {
    for (let y = 0, k = 0; y < camera.height; y++) {
      const row = (y >> (detail - 1)) * small.width
      for (let x = 0; x < camera.width; x++, k++) if (!seen[k]) use(k, row + (x >> (detail - 1)))
    }
  }
  each((k, from) => {
    if (near[k]) wanted[from] = 1
  })
  drawCloud(under, wider, false, wanted)
  each((k, from) => {
    if (!near[k] || under.source[from] < 0) return
    source[k] = under.source[from]
    depth[k] = under.depth[from]
    seen[k] = 1
  })
  const rest = targetFor(small, cut)
  wanted.fill(0)
  each((_, from) => {
    wanted[from] = 1
  })
  drawCloud(rest, cloud, true, wanted)
  each((k, from) => {
    leftOut[k] = rest.flags[from]
  })
}

function tilesOf(mask: Uint8Array, width: number, height: number) {
  const across = (width >> tile) + 1
  const tiles = new Uint8Array(across * ((height >> tile) + 1))
  for (let y = 0, k = 0; y < height; y++)
    for (let x = 0; x < width; x++, k++) if (mask[k]) tiles[(y >> tile) * across + (x >> tile)] = 1
  return (x0: number, x1: number, y0: number, y1: number) => {
    for (let y = y0 >> tile; y <= y1 >> tile; y++)
      for (let x = x0 >> tile; x <= x1 >> tile; x++) if (tiles[y * across + x]) return true
    return false
  }
}

export function render(
  camera: PerspectiveCamera,
  geometry: Geometry,
  cutY: number | null = null,
  gaps?: Gaps,
): Render {
  const { width, height } = camera
  const detail = settings.detail
  const wide = width * detail
  try {
    const target = targetFor(resized(camera, wide, height * detail), cutY ?? Infinity)
    const total = target.source.length
    const tint = new Uint8Array(total * 3)
    if (geometry.look === 'surface') {
      const { mesh, normals } = geometry
      drawMesh(target, mesh, normals, 'front')
      paintMesh(tint, target, mesh, normals)
      drawMesh(target, mesh, normals, 'left out')
    } else {
      drawCloud(target, geometry.cloud, false)
      if (gaps) closeGaps(target, camera, geometry.cloud, gaps)
      else drawCloud(target, geometry.cloud, true)
      const { colors } = geometry.cloud
      for (let i = 0; i < total; i++)
        if (target.source[i] >= 0)
          for (let k = 0; k < 3; k++) tint[3 * i + k] = colors[3 * target.source[i] + k]
    }
    const rgba = new Uint8Array(width * height * 4),
      depth = new Float32Array(width * height).fill(Infinity),
      source = new Int32Array(width * height).fill(-1),
      leftOut = new Uint8Array(width * height)
    let empty = 0,
      hidden = 0
    for (let y = 0, at = 0; y < height; y++)
      for (let x = 0; x < width; x++, at++) {
        let r = 0,
          g = 0,
          b = 0
        for (let k = 0; k < detail * detail; k++) {
          const from = (y * detail + Math.floor(k / detail)) * wide + x * detail + (k % detail)
          if (target.source[from] < 0) {
            const nothing = backdrop(x, y, target.flags[from])
            r += nothing[0]
            g += nothing[1]
            b += nothing[2]
            if (target.flags[from]) leftOut[at] = 1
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
        if (source[at] >= 0) leftOut[at] = 0
        else if (leftOut[at]) hidden++
        else empty++
        rgba[4 * at] = Math.round(r / detail ** 2)
        rgba[4 * at + 1] = Math.round(g / detail ** 2)
        rgba[4 * at + 2] = Math.round(b / detail ** 2)
        rgba[4 * at + 3] = 255
      }
    const all = width * height
    return {
      width,
      height,
      rgba,
      depth,
      source,
      leftOut,
      emptyFraction: empty / all,
      leftOutFraction: hidden / all,
    }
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

export type DepthMap = { depth: Float32Array; source: Int32Array }

export function depthMap(
  camera: PerspectiveCamera,
  geometry: Geometry,
  cutY: number | null,
  bothSides = false,
): DepthMap {
  const target = targetFor(camera, cutY ?? Infinity)
  if (geometry.look === 'surface')
    drawMesh(target, geometry.mesh, geometry.normals, bothSides ? 'both' : 'front')
  else drawCloud(target, geometry.cloud, false)
  return target
}

const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const along = (a: XYZ, b: XYZ, t: number): XYZ => [a[0] + b[0] * t, a[1] + b[1] * t, a[2] + b[2] * t]

function onSegment(p: XYZ, a: XYZ, b: XYZ) {
  const edge = minus(b, a)
  const size = dot(edge, edge)
  return along(a, edge, size ? Math.min(1, Math.max(0, dot(minus(p, a), edge) / size)) : 0)
}

export function within([a, b, c]: XYZ[], p: XYZ) {
  const u = minus(b, a),
    v = minus(c, a),
    w = minus(p, a)
  const uu = dot(u, u),
    uv = dot(u, v),
    vv = dot(v, v),
    wu = dot(w, u),
    wv = dot(w, v)
  const area = uu * vv - uv * uv
  const s = (vv * wu - uv * wv) / area,
    t = (uu * wv - uv * wu) / area
  return s >= -1e-9 && t >= -1e-9 && s + t <= 1 + 1e-9
}

export function onTriangle(corners: XYZ[], normal: XYZ, p: XYZ) {
  const flat = along(p, normal, -dot(minus(p, corners[0]), normal))
  if (within(corners, flat)) return flat
  const far = (q: XYZ) => Math.hypot(...minus(p, q))
  return [0, 1, 2]
    .map((k) => onSegment(p, corners[k], corners[(k + 1) % 3]))
    .reduce((best, q) => (far(q) < far(best) ? q : best))
}

type Hit = { reach: number; world: XYZ; source: number }

const batchSize = 64
const nearOrigin = (v: number) => Math.abs(v) < 10000

function triangleRadius(p: Float32Array, indices: Uint32Array, i: number) {
  const a = 3 * indices[i],
    b = 3 * indices[i + 1],
    c = 3 * indices[i + 2]
  return Math.sqrt(
    Math.max(
      (p[a] - p[b]) ** 2 + (p[a + 1] - p[b + 1]) ** 2 + (p[a + 2] - p[b + 2]) ** 2,
      (p[a] - p[c]) ** 2 + (p[a + 1] - p[c + 1]) ** 2 + (p[a + 2] - p[c + 2]) ** 2,
    ),
  )
}

function rayBounds(shape: Surface | RoomCloud) {
  const p = shape.positions
  const count = 'radii' in shape ? shape.radii.length : shape.indices.length / 3
  const bounds = new Float64Array(4 * Math.ceil(count / batchSize))
  for (let start = 0, k = 0; start < count; start += batchSize, k += 4) {
    const end = Math.min(count, start + batchSize)
    let x0 = Infinity,
      y0 = Infinity,
      z0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity,
      z1 = -Infinity,
      radius = 0
    for (let i = start; i < end; i++) {
      const a = 'radii' in shape ? 3 * i : 3 * shape.indices[3 * i]
      x0 = Math.min(x0, p[a])
      x1 = Math.max(x1, p[a])
      y0 = Math.min(y0, p[a + 1])
      y1 = Math.max(y1, p[a + 1])
      z0 = Math.min(z0, p[a + 2])
      z1 = Math.max(z1, p[a + 2])
      radius = Math.max(radius, 'radii' in shape ? shape.radii[i] : triangleRadius(p, shape.indices, 3 * i))
    }
    bounds[k] = (x0 + x1) / 2
    bounds[k + 1] = (y0 + y1) / 2
    bounds[k + 2] = (z0 + z1) / 2
    bounds[k + 3] = radius + Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + 0.001
  }
  return bounds
}

function castRay(
  camera: PerspectiveCamera,
  geometry: Geometry,
  cut: number,
  point: XYZ,
  bounds?: Float64Array,
) {
  const m = camera.pose
  const eye: XYZ = [m[12], m[13], m[14]]
  const sight = minus(point, eye)
  const distance = Math.hypot(...sight)
  const ray = along([0, 0, 0], sight, 1 / distance)
  const axial = -(m[8] * ray[0] + m[9] * ray[1] + m[10] * ray[2])
  const { toleranceMetres: tolerance, grazeMetres } = settings
  const nearest: Hit = { reach: Infinity, world: eye, source: -1 },
    touching: Hit = { ...nearest },
    beyond: Hit = { ...nearest }
  let touchesLeftOut = false,
    pastLeftOut = false
  const visit = (
    source: number,
    normal: XYZ,
    from: XYZ,
    faces: boolean,
    covers: (at: XYZ) => boolean,
    closest: () => XYZ,
  ) => {
    const away = Math.abs(dot(minus(point, from), normal))
    if (away <= tolerance) {
      const world = closest()
      const gap = Math.hypot(...minus(point, world))
      if (gap <= tolerance) {
        if (!faces || world[1] > cut) touchesLeftOut = true
        else if (gap < touching.reach) Object.assign(touching, { reach: gap, world, source })
      }
    }
    const slope = dot(ray, normal)
    if (!slope) return
    const reach = dot(minus(from, eye), normal) / slope
    if (!(reach > 0)) return
    const before = distance - reach
    const same = away <= tolerance && Math.abs(before) <= grazeMetres
    if (before > 0 && same) return
    if (reach >= (before > 0 ? nearest : beyond).reach && faces) return
    const world = along(eye, ray, reach)
    if (!covers(world)) return
    if (!faces || world[1] > cut || reach * axial < camera.near) {
      if (before > 0) pastLeftOut = true
      return
    }
    Object.assign(before > 0 ? nearest : beyond, { reach, world, source })
  }
  const misses = (x: number, y: number, z: number, size: number) => {
    const dx = x - eye[0],
      dy = y - eye[1],
      dz = z - eye[2]
    const forward = dx * ray[0] + dy * ray[1] + dz * ray[2]
    const reach = size + tolerance
    return dx * dx + dy * dy + dz * dz - forward * forward > reach * reach * 1.001 + 1e-6
  }
  if (geometry.look === 'surface') {
    const { mesh, normals } = geometry
    const { positions: p, indices } = mesh
    for (let start = 0, b = 0; start < indices.length; start += 3 * batchSize, b += 4) {
      if (bounds && misses(bounds[b], bounds[b + 1], bounds[b + 2], bounds[b + 3])) continue
      const end = Math.min(indices.length, start + 3 * batchSize)
      for (let i = start; i < end; i += 3) {
        const a = 3 * indices[i]
        const size = triangleRadius(p, indices, i)
        if (misses(p[a], p[a + 1], p[a + 2], size)) continue
        const normal: XYZ = [normals[i], normals[i + 1], normals[i + 2]]
        const from: XYZ = [p[a], p[a + 1], p[a + 2]]
        if (!normal[0] && !normal[1] && !normal[2]) continue
        const corners = () =>
          [0, 1, 2].map((k): XYZ => {
            const at = 3 * indices[i + k]
            return [p[at], p[at + 1], p[at + 2]]
          })
        visit(
          i / 3,
          normal,
          from,
          dot(normal, minus(eye, from)) > 0,
          (at) => within(corners(), at),
          () => onTriangle(corners(), normal, point),
        )
      }
    }
  } else {
    const { positions: p, normals: n, radii } = geometry.cloud
    for (let start = 0, b = 0; start < radii.length; start += batchSize, b += 4) {
      if (bounds && misses(bounds[b], bounds[b + 1], bounds[b + 2], bounds[b + 3])) continue
      const end = Math.min(radii.length, start + batchSize)
      for (let i = start; i < end; i++) {
        const at = 3 * i
        if (misses(p[at], p[at + 1], p[at + 2], radii[i])) continue
        const size = Math.hypot(n[at], n[at + 1], n[at + 2])
        if (!size) continue
        const normal: XYZ = [n[at] / size, n[at + 1] / size, n[at + 2] / size]
        const from: XYZ = [p[at], p[at + 1], p[at + 2]]
        const back = minus(eye, from)
        visit(
          i,
          normal,
          from,
          dot(normal, back) >= settings.hiddenFacing * Math.hypot(...back),
          (world) => Math.hypot(...minus(world, from)) <= radii[i],
          () => {
            const flat = along(point, normal, -dot(minus(point, from), normal))
            const off = minus(flat, from)
            return along(from, off, Math.min(1, radii[i] / (Math.hypot(...off) || 1)))
          },
        )
      }
    }
  }
  const state =
    nearest.source >= 0 ? 'hidden' : touching.source >= 0 ? 'visible' : touchesLeftOut ? 'left_out' : 'open'
  const shown = state === 'hidden' ? nearest : state === 'visible' ? touching : beyond
  return { state: state as 'hidden' | 'visible' | 'left_out' | 'open', shown, pastLeftOut }
}

function describeSource(geometry: Geometry, source: number) {
  return geometry.look === 'surface'
    ? { from: 'mesh', class: classes[geometry.mesh.categories[source]] ?? 'unknown' }
    : { from: 'depth', confidence: geometry.cloud.confidence[source] }
}

export function locate(
  camera: PerspectiveCamera,
  geometry: Geometry,
  cutY: number | null,
  point: XYZ,
  bounds?: Float64Array,
) {
  const at = project({ ...camera, near: 0, far: Infinity }, point)
  if (!at) return { point, x: null, y: null, inside: false, state: 'behind_camera' as const }
  const place = { point, x: round(at.x), y: round(at.y), depthMetres: round(at.depth), inside: at.inside }
  if (!at.inside) return { ...place, state: 'outside' as const }
  if (cutY !== null && point[1] > cutY) return { ...place, state: 'cut_away' as const }
  const { state, shown, pastLeftOut } = castRay(camera, geometry, cutY ?? Infinity, point, bounds)
  const drawn =
    shown.source < 0
      ? null
      : {
          depthMetres: round(project({ ...camera, near: 0, far: Infinity }, shown.world)?.depth ?? 0),
          world: shown.world.map(round),
          ...describeSource(geometry, shown.source),
        }
  return { ...place, state, toleranceMetres: settings.toleranceMetres, drawn, pastLeftOut }
}

function meshFacing(scan: Scan, mesh: Surface, normals: Float32Array) {
  const { views, viewWidth, votes, clear } = settings.facing
  const every = Math.max(1, scan.frames.length / views)
  let toward = 0,
    total = 0
  for (let k = 0; k < scan.frames.length; k += every) {
    const f = scan.frames[Math.floor(k)]
    const stored: PerspectiveCamera = {
      kind: 'perspective',
      width: f.imageWidth,
      height: f.imageHeight,
      intrinsics: f.intrinsics as PerspectiveCamera['intrinsics'],
      pose: f.pose,
      near: 0.05,
      far: Infinity,
    }
    const height = Math.max(1, Math.round((viewWidth * f.imageHeight) / f.imageWidth))
    const target = targetFor(resized(stored, viewWidth, height), Infinity)
    drawMesh(target, mesh, normals, 'both')
    for (const face of target.source) {
      if (face < 0) continue
      const n = 3 * face,
        at = 3 * mesh.indices[n]
      total++
      if (
        normals[n] * (f.pose[12] - mesh.positions[at]) +
          normals[n + 1] * (f.pose[13] - mesh.positions[at + 1]) +
          normals[n + 2] * (f.pose[14] - mesh.positions[at + 2]) >
        0
      )
        toward++
    }
  }
  if (total < votes) return { facing: 'unchecked' as const, agreement: null }
  const agreement = round(toward / total)
  return {
    facing:
      agreement >= clear
        ? ('kept' as const)
        : agreement <= 1 - clear
          ? ('reversed' as const)
          : ('mixed' as const),
    agreement,
  }
}

export function readyMesh(scan: Scan, stored: Surface) {
  const normals = faceNormals(stored)
  const winding = meshFacing(scan, stored, normals)
  if (winding.facing !== 'reversed') return { mesh: stored, normals, winding }
  const indices = stored.indices.slice()
  for (let i = 0; i < indices.length; i += 3) {
    indices[i + 1] = stored.indices[i + 2]
    indices[i + 2] = stored.indices[i + 1]
  }
  return { mesh: { ...stored, indices }, normals: normals.map((v) => -v), winding }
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

const prepared = new WeakMap<Scan, Promise<ReturnType<typeof readyMesh> | null>>()
const framing = new WeakMap<Scan, RoomView>()

function modelFor(scan: Scan) {
  let model = prepared.get(scan)
  if (!model) {
    model = roomSurface(scan).then((stored) => (stored.indices.length ? readyMesh(scan, stored) : null))
    prepared.set(scan, model)
    model.catch(() => prepared.delete(scan))
  }
  return model
}

export async function load(scan: Scan, look: Look | undefined, whole: boolean, pointsFor = roomCloud) {
  const cloud = (whole || look !== 'surface') && scan.frames.length ? await pointsFor(scan) : null
  const points = cloud?.radii.length ? cloud : null
  const wantsMesh = (whole || look !== 'colour') && scan.meshes.length > 0
  const surfaces = wantsMesh ? await modelFor(scan) : null
  const mesh = surfaces?.mesh ?? null
  const chosen = look ?? (points ? 'colour' : 'surface')
  if (chosen === 'colour' && points)
    return { points, mesh, geometry: { look: chosen, cloud: points } as Geometry }
  if (chosen === 'surface' && surfaces)
    return { points, mesh, geometry: { look: chosen, ...surfaces } as Geometry }
  const damaged = wantsMesh && !surfaces ? await damagedSections(scan) : 0
  if (damaged)
    throw new Refusal(
      'damaged_mesh',
      `${damagedNote(damaged)} ${look === 'surface' && scan.frames.length ? 'Use the colour look, which draws its depth points.' : 'It has no usable depth either, so there is no room to draw. Scan the room again.'}`,
      'unavailable',
    )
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

function sampledFaces({ positions: p, indices }: Surface) {
  const every = 3 * Math.max(1, Math.floor(indices.length / 3 / 2000))
  const picked = indices.filter((_, i) => i % every < 3)
  const normals = faceNormals({ positions: p, indices: picked } as Surface)
  const places: XYZ[] = [],
    facing: XYZ[] = []
  for (const [i, index] of picked.entries()) {
    const n = i - (i % 3)
    places.push([p[3 * index], p[3 * index + 1], p[3 * index + 2]])
    facing.push([normals[n], normals[n + 1], normals[n + 2]])
  }
  return { places, facing }
}

function standing(
  scan: Scan,
  points: RoomCloud | null,
  mesh: Surface | null,
  view: RoomView,
  lens: Parameters<typeof lookAt>[2],
) {
  const { places, facing } = points
    ? sampled(points.positions, points.normals, view.box)
    : sampledFaces(mesh as Surface)
  const every = Math.max(1, Math.ceil(scan.frames.length / 90))
  let best: { eye: XYZ; target: XYZ; frame: number } | null = null
  let most = 0,
    levels = 0
  for (let frame = 0; frame < scan.frames.length; frame += every) {
    const m = scan.frames[frame].pose
    const level = Math.hypot(m[8], m[10])
    if (level < 0.2) continue
    levels++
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
      `${
        !scan.frames.length
          ? 'This scan has no recorded phone positions.'
          : !levels
            ? 'Every recorded phone position looks straight up or down.'
            : 'No recorded phone position faces a scanned surface.'
      } Use the overview, or give an eye and a target.`,
      'unavailable',
    )
  return best
}

function farEdge(eye: XYZ, boxes: Box[]) {
  const reach = boxes.map((box) =>
    Math.hypot(...[0, 1, 2].map((k) => Math.max(Math.abs(eye[k] - box[k]), Math.abs(eye[k] - box[k + 3])))),
  )
  return Math.ceil(Math.max(...reach)) + 1
}

async function plan(opened: OpenedScan, scan: Scan, request: ViewRequest, pointsFor: typeof roomCloud) {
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
  const { points, mesh, geometry } = await load(scan, request.look, true, pointsFor)
  let view = framing.get(scan)
  if (!view) {
    view = points ? roomView(points, mesh) : meshView(mesh as Surface)
    framing.set(scan, view)
  }
  let from: { eye: XYZ; target: XYZ }
  let chosen: Record<string, unknown> = {}
  if (eye && target) from = { eye, target }
  else if (name === 'inside') {
    const { frame, ...stand } = standing(scan, points, mesh, view, lens)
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
  const bounds = [points, mesh].flatMap((g) => (g ? [g.bounds] : []))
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

export async function openView(
  opened: OpenedScan,
  scan: Scan,
  request: ViewRequest | SavedView,
  ready?: Geometry,
  pointsFor = roomCloud,
) {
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
    geometry = ready?.look === view.look ? ready : (await load(scan, view.look, false, pointsFor)).geometry
  } else {
    planned = await plan(opened, scan, request, pointsFor)
    view = planned.reference
    geometry = planned.geometry
  }
  const damaged = await damagedSections(scan)
  const shape = geometry.look === 'surface' ? geometry.mesh : geometry.cloud
  const bounds =
    points.length > 3 && shape.bounds.every(nearOrigin) && view.camera.pose.slice(12, 15).every(nearOrigin)
      ? rayBounds(shape)
      : undefined
  return {
    view,
    geometry,
    draw(width = view.camera.width, height = view.camera.height) {
      const same = width === view.camera.width && height === view.camera.height
      const camera = same ? view.camera : resized(view.camera, width, height)
      const picture = render(camera, geometry, view.cutY)
      const winding = geometry.look === 'surface' ? geometry.winding : null
      const notes: string[] = []
      if (picture.emptyFraction === 1)
        notes.push(
          geometry.look === 'colour'
            ? 'No depth points are in this view. Turn the camera toward the room, use the overview, or try the surface look.'
            : 'Nothing in the scanned mesh is in this view. Turn the camera toward the room, or use the overview.',
        )
      else if (picture.source.every((source) => source < 0))
        notes.push(
          'Everything scanned in this view is left out, because it faces away or is above the cut. Look from the other side, or change the cut.',
        )
      if (opened.status === 'partial')
        notes.push(
          'This recording is partial. It ended early, so parts of the room may be missing from the file rather than never scanned.',
        )
      if (winding?.facing === 'reversed')
        notes.push(
          'The mesh in this scan faces the opposite way from what its cameras saw, so Kumo turned it round.',
        )
      if (winding?.facing === 'mixed')
        notes.push(
          'The mesh in this scan does not agree on which side faces the cameras, so some surfaces may be left out or show their far side.',
        )
      if (winding?.facing === 'unchecked')
        notes.push(
          'No recorded camera could confirm which side of the mesh faces the room, so it is drawn as stored.',
        )
      if (damaged) notes.push(damagedNote(damaged))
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
          ...(winding ? { meshFacing: winding } : {}),
          recordingStatus: opened.status,
          surfaces: { drawn: 'observed' as const, leftOut: 'observed' as const, empty: 'unseen' as const },
          emptyFraction: round(picture.emptyFraction),
          leftOutFraction: round(picture.leftOutFraction),
          points: points.map((point) => locate(camera, geometry, view.cutY, point, bounds)),
          notes,
          reference: { ...view, camera },
        },
      }
    },
  }
}
