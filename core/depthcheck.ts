import type { PerspectiveCamera } from './camera.ts'
import type { Frame, Scan } from './capture.ts'
import type { Pixel } from './upright.ts'
import { cameraPose, depthFrame } from './walkframes.ts'

export const limits = { closeMetres: 0.03, largeMetres: 0.08, edgeMetres: 0.09 }
export const groups = [
  'noDepth',
  'missing',
  'nearerOver8cm',
  'between3and8cm',
  'within3cm',
  'fartherOver8cm',
] as const
export const empty = () => ({
  checked: 0,
  noDepth: 0,
  missing: 0,
  nearerOver8cm: 0,
  between3and8cm: 0,
  within3cm: 0,
  fartherOver8cm: 0,
})
export type DepthCounts = ReturnType<typeof empty>

export function difference(observed: number, rendered: number) {
  if (!(observed > 0)) return 0
  if (!Number.isFinite(rendered)) return 1
  const d = rendered - observed
  if (d < -limits.largeMetres) return 2
  if (d > limits.largeMetres) return 5
  return Math.abs(d) <= limits.closeMetres ? 4 : 3
}

export function jump(a: number, b: number) {
  return a > 0 && b > 0 && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > limits.edgeMetres
}

export function depthCell(raw: Frame, camera: PerspectiveCamera, step: number, [x, y]: Pixel): Pixel {
  return [
    Math.min(camera.width - 1, Math.round((x * raw.width) / (raw.imageWidth * step))),
    Math.min(camera.height - 1, Math.round((y * raw.height) / (raw.imageHeight * step))),
  ]
}

export const checkStride = (f: Frame) => Math.ceil(Math.max(f.width, f.height) / 320)

export function sensorConfidence(level: number) {
  return level === 2 ? ('high' as const) : level === 1 ? ('medium' as const) : null
}

export function byConfidence() {
  return { medium: empty(), high: empty() }
}

export async function ratedDepth(scan: Scan, frame: number, held: boolean) {
  const input = scan.frames[frame]
  const step = checkStride(input)
  const levels = new Uint8Array(Math.floor(input.width / step) * Math.floor(input.height / step))
  const view = await depthFrame(scan, frame, { held, step, colour: false, retainWeak: !held, levels })
  return { view, step, levels }
}

export async function checkFrameDepth(scan: Scan, frame: number, pose = cameraPose(scan.frames[frame].pose)) {
  const {
    view: { width, height, depth, lens },
    step,
    levels,
  } = await ratedDepth(scan, frame, true)
  const camera: PerspectiveCamera = {
    kind: 'perspective',
    width,
    height,
    pose,
    intrinsics: lens,
    near: 0.02,
    far: 100,
  }
  return { camera, step, depth, levels }
}

type SensorGrid = Awaited<ReturnType<typeof checkFrameDepth>>

export function patchConfidence(
  { camera, depth, levels }: SensorGrid,
  rendered: Float32Array,
  { left, top, width, height }: ReturnType<typeof checkPatch>,
) {
  const bins = byConfidence()
  for (let y = top; y < top + height; y++)
    for (let x = left; x < left + width; x++) {
      const k = y * camera.width + x
      if (!depth[k]) continue
      const c = levels[k] === 2 ? bins.high : bins.medium
      c[groups[difference(depth[k], rendered[k])]]++
      c.checked++
    }
  return bins
}

export function checkPatch(
  { camera, depth, step }: SensorGrid,
  rendered: Float32Array,
  column: number,
  row: number,
) {
  const left = Math.max(0, column - 16)
  const top = Math.max(0, row - 16)
  const right = Math.min(camera.width, column + 17)
  const bottom = Math.min(camera.height, row + 17)
  const counts = empty()
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = y * camera.width + x
      const bin = difference(depth[i], rendered[i])
      counts[groups[bin]]++
      if (bin) counts.checked++
    }
  }
  return { column, row, step, left, top, width: right - left, height: bottom - top, counts }
}
