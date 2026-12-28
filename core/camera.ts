import type { XYZ } from './capture.ts'
import type { Box } from './geometry.ts'
import { Refusal } from './select.ts'

export type PerspectiveCamera = {
  kind: 'perspective'
  width: number
  height: number
  intrinsics: [number, number, number, number]
  pose: number[]
  near: number
  far: number
}
export type PlanCamera = {
  kind: 'plan'
  width: number
  height: number
  origin: [number, number]
  pixelsPerMetre: number
  low: number
  high: number
}
export type Camera = PerspectiveCamera | PlanCamera
export type Projected = { x: number; y: number; depth: number; inside: boolean }

type DepthCamera = {
  pose: ArrayLike<number>
  width: number
  height: number
  lens: [number, number, number, number]
}

export function camerasAt<T extends DepthCamera>(views: T[], nearest: number, farthest = Infinity) {
  const spans = views.map(({ pose, width, height, lens }) => {
    const edge = (k: number) =>
      0.25 * (Math.abs(pose[k]) + Math.abs(pose[k + 1]) + Math.abs(pose[k + 2])) + 1e-7
    return {
      rx: edge(0),
      ry: edge(4),
      rz: edge(8),
      u: (Math.max(Math.abs(lens[2]), Math.abs(width - lens[2])) + 0.5) / Math.abs(lens[0]),
      v: (Math.max(Math.abs(lens[3]), Math.abs(height - lens[3])) + 0.5) / Math.abs(lens[1]),
    }
  })
  const seen = new Map<number, T[]>()
  return (x: number, y: number, z: number) => {
    const a = Math.floor(2 * x),
      b = Math.floor(2 * y),
      c = Math.floor(2 * z)
    const extent = Math.max(Math.abs(a), Math.abs(b), Math.abs(c))
    if (!Number.isFinite(extent) || extent >= 32768) return views
    const key = (a * 65536 + b) * 65536 + c
    let possible = seen.get(key)
    if (!possible) {
      if (seen.size >= 16384) return views
      possible = views.filter(({ pose: m }, i) => {
        const dx = a / 2 + 0.25 - m[12],
          dy = b / 2 + 0.25 - m[13],
          dz = c / 2 + 0.25 - m[14]
        const { rx, ry, rz, u, v } = spans[i]
        if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) > 65536) return true
        const depth = -(m[8] * dx + m[9] * dy + m[10] * dz)
        if (depth + rz < nearest || depth - rz > farthest) return false
        if (Math.abs(m[0] * dx + m[1] * dy + m[2] * dz) > rx + u * (depth + rz)) return false
        if (Math.abs(m[4] * dx + m[5] * dy + m[6] * dz) > ry + v * (depth + rz)) return false
        return true
      })
      seen.set(key, possible)
    }
    return possible
  }
}

export function project(camera: Camera, [x, y, z]: XYZ): Projected | null {
  const { width, height } = camera
  const within = (u: number, v: number) => u >= -0.5 && v >= -0.5 && u < width - 0.5 && v < height - 0.5
  if (camera.kind === 'plan') {
    const u = (x - camera.origin[0]) * camera.pixelsPerMetre,
      v = (z - camera.origin[1]) * camera.pixelsPerMetre
    return { x: u, y: v, depth: camera.high - y, inside: within(u, v) && y >= camera.low && y <= camera.high }
  }
  const m = camera.pose
  const dx = x - m[12],
    dy = y - m[13],
    dz = z - m[14]
  const depth = -(m[8] * dx + m[9] * dy + m[10] * dz)
  if (!(depth > 0)) return null
  const [fx, fy, cx, cy] = camera.intrinsics
  const u = cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / depth,
    v = cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / depth
  return { x: u, y: v, depth, inside: within(u, v) && depth >= camera.near && depth <= camera.far }
}

export type Lens = { fov: number; width: number; height: number; near?: number; far?: number }

export const cameraLimits = {
  fov: [5, 140],
  reach: 10000,
  focal: 1e6,
  far: 1e8,
  side: [64, 4096],
  pixels: 4_200_000,
} as const

const radians = Math.PI / 180
const tidy = (v: number) => Math.round(v * 1e6) / 1e6 + 0
const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: XYZ, b: XYZ): XYZ => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const unit = (a: XYZ): XYZ => {
  const size = Math.hypot(...a)
  return [a[0] / size, a[1] / size, a[2] / size]
}
const finite = (value: unknown, count: number, most: number = cameraLimits.reach): value is number[] =>
  Array.isArray(value) &&
  value.length === count &&
  value.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= most)

export function checkPoint(value: unknown, name: string): asserts value is XYZ {
  if (!finite(value, 3))
    throw new Refusal(
      'invalid_point',
      `Give ${name} as three finite numbers x,y,z in metres, in the scan's own coordinates with Y up.`,
      'request',
    )
}

export function checkProbe(
  { width, height }: Pick<PerspectiveCamera, 'width' | 'height'>,
  x: number,
  y: number,
) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height)
    throw new Refusal(
      'outside_image',
      `Probe the rendered picture from 0,0 to ${width - 1},${height - 1}.`,
      'request',
    )
}

export function checkSize(width: number, height: number, least: number = cameraLimits.side[0]) {
  const most = cameraLimits.side[1]
  if (![width, height].every((v) => Number.isInteger(v) && v >= least))
    throw new Refusal(
      'invalid_size',
      `Give the picture size as whole pixels, at least ${least} on each side, such as 960x720.`,
      'request',
    )
  if (width > most || height > most || width * height > cameraLimits.pixels)
    throw new Refusal(
      'oversize_view',
      `${width}x${height} is too large to render. Use at most ${most} pixels on a side and ${cameraLimits.pixels} in total, such as 2048x1536.`,
      'request',
      { width, height },
    )
}

export function lookAt(
  eye: XYZ,
  target: XYZ,
  { fov, width, height, near = 0.05, far = 100 }: Lens,
): PerspectiveCamera {
  checkPoint(eye, 'the eye')
  checkPoint(target, 'the target')
  checkSize(width, height)
  const [least, most] = cameraLimits.fov
  if (!(fov >= least && fov <= most))
    throw new Refusal(
      'fov_out_of_range',
      `Give a vertical field of view from ${least} to ${most} degrees. 60 suits a view inside a room.`,
      'request',
    )
  const gaze: XYZ = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]
  if (Math.hypot(...gaze) < 0.001)
    throw new Refusal(
      'eye_is_target',
      'The eye and the target are the same place, so there is no direction to look. Move one of them.',
      'request',
    )
  const forward = unit(gaze)
  const upright = Math.hypot(forward[0], forward[2]) > 0.001
  const right = unit(cross(forward, upright ? [0, 1, 0] : [0, 0, Math.sign(forward[1])]))
  const up = cross(right, forward)
  const focal = height / (2 * Math.tan((fov / 2) * radians))
  return {
    kind: 'perspective',
    width,
    height,
    intrinsics: [tidy(focal), tidy(focal), (width - 1) / 2, (height - 1) / 2],
    pose: [...right, 0, ...up, 0, -forward[0], -forward[1], -forward[2], 0, ...eye, 1].map(tidy),
    near,
    far,
  }
}

export function resized(camera: PerspectiveCamera, width: number, height: number): PerspectiveCamera {
  const sx = width / camera.width,
    sy = height / camera.height
  const [fx, fy, cx, cy] = camera.intrinsics
  return {
    ...camera,
    width,
    height,
    intrinsics: [fx * sx, fy * sy, (cx + 0.5) * sx - 0.5, (cy + 0.5) * sy - 0.5],
  }
}

export function placeAt(camera: PerspectiveCamera, x: number, y: number, depth: number): XYZ {
  const m = camera.pose
  const [fx, fy, cx, cy] = camera.intrinsics
  const u = ((x - cx) * depth) / fx,
    v = ((cy - y) * depth) / fy
  return [
    m[12] + m[0] * u + m[4] * v - m[8] * depth,
    m[13] + m[1] * u + m[5] * v - m[9] * depth,
    m[14] + m[2] * u + m[6] * v - m[10] * depth,
  ]
}

export function describeCamera({ pose, height, width, intrinsics }: PerspectiveCamera) {
  const angle = (size: number, focal: number) => +((2 * Math.atan(size / (2 * focal))) / radians).toFixed(3)
  return {
    eye: [pose[12], pose[13], pose[14]] as XYZ,
    forward: [-pose[8] + 0, -pose[9] + 0, -pose[10] + 0] as XYZ,
    fov: { vertical: angle(height, intrinsics[1]), horizontal: angle(width, intrinsics[0]) },
  }
}

export function readPerspective(value: unknown, grid: 'picture' | 'depth' = 'picture'): PerspectiveCamera {
  const refuse = (what: string): never => {
    throw new Refusal(
      'invalid_camera',
      `${what} Pass the camera exactly as a view returned it, or give an eye, a target and a field of view.`,
      'request',
    )
  }
  const c = (typeof value === 'object' && value !== null ? value : {}) as PerspectiveCamera
  if (c.kind !== 'perspective') refuse('This is not a perspective camera.')
  checkSize(c.width, c.height, grid === 'depth' ? 1 : cameraLimits.side[0])
  if (!finite(c.pose, 16) || !finite([c.near, c.far], 2, cameraLimits.far))
    refuse('The camera has missing or non-finite numbers.')
  if (!finite(c.intrinsics, 4, cameraLimits.focal) || c.intrinsics[0] < 1 || c.intrinsics[1] < 1)
    refuse('The camera intrinsics need focal lengths from 1 to 1000000 pixels.')
  if (!(c.near > 0 && c.far > c.near)) refuse('The near distance must be above zero and below the far one.')
  const { width, height, intrinsics, pose, near, far } = c
  const [x, y, z] = [0, 4, 8].map((k) => pose.slice(k, k + 3) as XYZ)
  const skew = Math.max(
    ...[dot(x, x) - 1, dot(y, y) - 1, dot(z, z) - 1, dot(x, y), dot(y, z), dot(z, x)].map(Math.abs),
  )
  if (skew > 1e-3 || dot(cross(x, y), z) < 0 || [3, 7, 11].some((k) => pose[k] !== 0) || pose[15] !== 1)
    refuse('The camera pose is not a rotation and a position.')
  return { kind: 'perspective', width, height, intrinsics: [...intrinsics], pose: [...pose], near, far }
}

export function overview(
  box: Box,
  outline: XYZ[],
  lens: Lens,
  azimuth: number,
  elevation = lens.width / lens.height < 0.8 ? 52 : 42,
) {
  const target: XYZ = [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2]
  const flat = elevation === 90 ? 0 : Math.cos(elevation * radians)
  const back: XYZ = [
    flat * Math.sin(azimuth * radians),
    Math.sin(elevation * radians),
    flat * Math.cos(azimuth * radians),
  ]
  const right: XYZ = [Math.cos(azimuth * radians), 0, -Math.sin(azimuth * radians)]
  const up = cross(back, right)
  const tall = Math.tan((lens.fov / 2) * radians) / 1.12,
    wide = (tall * lens.width) / lens.height
  const corners =
    outline.length > 50
      ? outline
      : Array.from({ length: 8 }, (_, i): XYZ => [box[i & 1 ? 3 : 0], box[i & 2 ? 4 : 1], box[i & 4 ? 5 : 2]])
  let distance = 0.1
  for (let round = 0; round < 4; round++) {
    distance = 0.1
    const seen = corners.map((c) => {
      const d: XYZ = [c[0] - target[0], c[1] - target[1], c[2] - target[2]]
      const at = { x: dot(d, right), y: dot(d, up), z: dot(d, back) }
      distance = Math.max(distance, at.z + Math.max(Math.abs(at.x) / wide, Math.abs(at.y) / tall))
      return at
    })
    const middle = (axis: 'x' | 'y') => {
      let low = Infinity,
        high = -Infinity
      for (const at of seen) {
        const v = at[axis] / (distance - at.z)
        low = Math.min(low, v)
        high = Math.max(high, v)
      }
      return (distance * (low + high)) / 2
    }
    const across = middle('x'),
      along = middle('y')
    for (let k = 0; k < 3; k++) target[k] += across * right[k] + along * up[k]
  }
  const eye = target.map((v, k) => v + distance * back[k]) as XYZ
  return { eye, target, azimuth, elevation }
}
