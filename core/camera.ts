import type { XYZ } from './capture.ts'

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
