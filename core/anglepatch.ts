import { type PerspectiveCamera, placeAt, project } from './camera.ts'
import { type Frame, observations, type Scan, type XYZ } from './capture.ts'
import type { Pixel } from './upright.ts'
import { cameraPose } from './walkframes.ts'

export type Exposure = Awaited<ReturnType<typeof exposure>>
export type Swatch = ReturnType<typeof swatch>
type RGB = [number, number, number]

export function lens(f: Frame): PerspectiveCamera {
  const { width, height, imageWidth, imageHeight } = f
  const [fx, fy, cx, cy] = f.intrinsics,
    x = width / imageWidth,
    y = height / imageHeight
  return {
    kind: 'perspective',
    pose: cameraPose(f.pose),
    width,
    height,
    near: 0.15,
    far: 5,
    intrinsics: [fx * x, fy * y, cx * x, cy * y],
  }
}

export async function exposure(scan: Scan, at: number) {
  const frame = scan.frames[at]
  return { ...lens(frame), at, frame, ...(await observations(scan, frame)) }
}

export function sampleAt(f: Exposure, x: number, y: number) {
  const i = Math.round(x),
    j = Math.round(y)
  if (i < 0 || i >= f.width || j < 0 || j >= f.height) return null
  const k = j * f.width + i
  const level = f.confidence[k],
    depth = f.depth.getFloat32(k * 4, true)
  if ((level !== 1 && level !== 2) || !(depth >= 0.15 && depth <= 5)) return null
  return { level, depth }
}

export function rgbAt(f: Exposure, x: number, y: number): RGB {
  const i = Math.min(f.width - 1, Math.max(0, Math.round(x)))
  const j = Math.min(f.height - 1, Math.max(0, Math.round(y)))
  const k = 4 * (j * f.width + i)
  return [f.rgba[k], f.rgba[k + 1], f.rgba[k + 2]]
}

export function colourGap(a: RGB, b: RGB) {
  return Math.sqrt(((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2) / 3)
}

function light(f: Exposure, x: number, y: number) {
  const left = Math.floor(x),
    top = Math.floor(y)
  if (left < 0 || top < 0 || left + 1 >= f.width || top + 1 >= f.height) return NaN
  const u = x - left,
    v = y - top,
    p = (top * f.width + left) * 4,
    b = p + 4 * f.width
  const luma = (i: number) => (f.rgba[i] + 2 * f.rgba[i + 1] + f.rgba[i + 2]) / 4
  return (1 - v) * ((1 - u) * luma(p) + u * luma(p + 4)) + v * ((1 - u) * luma(b) + u * luma(b + 4))
}

export function swatch(f: Exposure, [x, y]: Pixel, depth: number, useDepth = true) {
  const pitch = Math.max(0.014, depth / Math.min(f.intrinsics[0], f.intrinsics[1]))
  const samples = []
  for (const span of [1, 2.8])
    for (let j = -8; j <= 8; j++)
      for (let i = -8; i <= 8; i++) {
        if (i * i + j * j > 69) continue
        const u = x + (i * span * pitch * f.intrinsics[0]) / depth
        const v = y + (j * span * pitch * f.intrinsics[1]) / depth
        const grey = light(f, u, v)
        if (!Number.isFinite(grey)) continue
        const seen = useDepth ? sampleAt(f, u, v) : null
        const d = seen && Math.abs(seen.depth - depth) < 0.1 ? seen.depth : depth
        samples.push({ i: i * span, j: j * span, u, v, d, grey, near: i * i + j * j <= 20, broad: span > 1 })
      }
  return { colour: rgbAt(f, x, y), samples, pitch, camera: useDepth ? lens(f.frame) : null }
}

export function searchPhoto(source: Swatch, pose: number[], f: Exposure, point: XYZ, radius: number) {
  const projection = project(f, point)
  if (!projection?.inside) return null
  const { x: u, y: v, depth: z } = projection
  const [fx, fy] = f.intrinsics
  const projected: { dx: number; dy: number; grey: number; near: boolean; broad: boolean }[] = []
  if (source.camera) {
    const camera = { ...source.camera, pose }
    for (const sample of source.samples) {
      const p = project(f, placeAt(camera, sample.u, sample.v, sample.d))
      if (p && p.depth >= f.near)
        projected.push({
          dx: p.x - u,
          dy: p.y - v,
          grey: sample.grey,
          near: sample.near,
          broad: sample.broad,
        })
    }
  } else {
    const dot = (a: number, b: number) =>
      pose[a] * f.pose[b] + pose[a + 1] * f.pose[b + 1] + pose[a + 2] * f.pose[b + 2]
    const roll = Math.atan2(dot(4, 0) - dot(0, 4), dot(0, 0) + dot(4, 4))
    const c = (Math.cos(roll) * source.pitch) / z,
      s = (Math.sin(roll) * source.pitch) / z
    for (const { i, j, grey, near, broad } of source.samples)
      projected.push({ dx: fx * (c * i - s * j), dy: fy * (s * i + c * j), grey, near, broad })
  }
  if (projected.length < 0.65 * source.samples.length) return null
  let offsets = projected.filter((p) => !p.broad)
  const examine = (x: number, y: number) => {
    const seen = sampleAt(f, x, y)
    if (!seen) return null
    const lateral = Math.hypot(((x - u) * z) / fx, ((y - v) * z) / fy),
      axial = seen.depth - z
    const distance = Math.hypot(axial, lateral)
    if (distance > radius) return null
    const colour = colourGap(source.colour, rgbAt(f, x, y))
    if (colour > 135) return null
    let a = 0,
      b = 0,
      ab = 0,
      aa = 0,
      bb = 0,
      n = 0
    for (const { dx, dy, grey: h } of offsets) {
      const k = light(f, x + dx, y + dy)
      if (!Number.isFinite(k)) continue
      a += h
      b += k
      aa += h * h
      bb += k * k
      ab += h * k
      n++
    }
    if (n < 0.7 * offsets.length || n < 25) return null
    const contrast = Math.sqrt(Math.max(0, bb / n - (b / n) ** 2))
    const corr = (ab - (a * b) / n) / Math.sqrt((aa - (a * a) / n + 25 * n) * (bb - (b * b) / n + 25 * n))
    const score = corr - 0.56 * (distance / radius) ** 2 - 0.05 * (colour / 54) ** 2
    return { x, y, score, contrast, corr, colour, axial, lateral, distance, seen }
  }
  const options = []
  const span = Math.ceil((radius * Math.max(fx, fy)) / z)
  const stride = Math.max(1, Math.ceil(span / 10))
  const steps = Math.min(10, Math.ceil(span / stride))
  for (let i = -steps; i <= steps; i++)
    for (let j = -steps; j <= steps; j++) {
      const match = examine(u + i * stride, v + j * stride)
      if (match) options.push(match)
    }
  if (!options.length) return null
  let best = options.reduce((a, b) => (a.score >= b.score ? a : b))
  function refine(start: typeof best, step: number, motion: number) {
    let peak = start
    let score = peak.score
    while (step > 0.26) {
      const { x, y } = peak
      for (let i = -2; i <= 2; i++)
        for (let j = -2; j <= 2; j++) {
          if (!i && !j) continue
          const a = x + i * step,
            b = y + j * step
          const movement = Math.hypot(((a - start.x) * z) / fx, ((b - start.y) * z) / fy)
          if (movement > motion) continue
          const match = examine(a, b)
          if (!match) continue
          const value = match.score - 0.12 * (movement / motion) ** 2
          if (value > score) {
            score = value
            peak = match
          }
        }
      step /= 2
    }
    return peak
  }
  best = refine(best, stride / 2, Infinity)
  let alternative = -Infinity
  for (const m of options) {
    const shift = Math.hypot(((best.x - m.x) * z) / fx, ((best.y - m.y) * z) / fy)
    if (shift > 0.045) alternative = Math.max(alternative, m.corr)
  }
  const separation = Number.isFinite(alternative) ? best.corr - alternative : null
  offsets = offsets.filter((p) => p.near)
  const small = examine(best.x, best.y)
  if (small) {
    const peak = refine(small, Math.max(1, ((fx + fy) * 0.009) / z), 0.033)
    if (peak.score >= best.score - 0.3)
      best = { ...peak, score: 0.5 * best.score + 0.5 * peak.score, corr: 0.5 * best.corr + 0.5 * peak.corr }
  }
  offsets = projected.filter((p) => p.broad)
  const context = examine(best.x, best.y)?.corr ?? null
  return { ...best, separation, context }
}
