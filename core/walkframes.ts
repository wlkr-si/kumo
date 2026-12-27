import { type Frame, observations, type Scan, transform, type XYZ } from './capture.ts'
import { rotationError } from './places.ts'
import { Refusal } from './recording.ts'

export type DepthFrame = {
  index: number
  pose: number[]
  lens: [number, number, number, number]
  width: number
  height: number
  depth: Float32Array
  held: boolean
}

export type WalkFrame = DepthFrame & { grey: Uint8Array }
export type ColourFrame = DepthFrame & { rgba: Uint8Array }

export type LandmarkFit = {
  transform: number[]
  matches: { a: XYZ; b: XYZ; from: number; to: number }[]
}

export type FlightFit = {
  transform: number[]
  treads: { a: XYZ; b: XYZ }[]
}

export function worldPoint({ lens, pose, width, depth }: DepthFrame, x: number, y: number): XYZ {
  const [fx, fy, cx, cy] = lens
  const d = depth[y * width + x]
  return transform(pose, ((x - cx) * d) / fx, ((cy - y) * d) / fy, -d)
}

export const isPose = (f: Pick<Frame, 'pose'>) => rotationError(f.pose) < 0.01
export const storeySeparation = 1.6

export function isWalk(scan: Scan) {
  if (scan.frames.length < 24) return false
  const at = sample(scan).map((i) => scan.frames[i].pose)
  if (at.length < 24) return false
  const trim = Math.floor(at.length * 0.025)
  const heights = at.map((p) => p[13]).sort((a, b) => a - b)
  if (heights[at.length - 1 - trim] - heights[trim] >= storeySeparation) return true
  let ends = 0
  for (const a of at) {
    let distant = 0
    for (const b of at) if ((a[12] - b[12]) ** 2 + (a[14] - b[14]) ** 2 >= 6 ** 2 && ++distant > trim) break
    if (distant > trim && ++ends > trim) return true
  }
  return false
}

function sample(scan: Scan) {
  const usable = scan.frames.map((_, i) => i).filter((i) => isPose(scan.frames[i]))
  const count = Math.min(240, usable.length)
  return Array.from(
    { length: count },
    (_, i) => usable[Math.round((i * (usable.length - 1)) / Math.max(1, count - 1))],
  )
}

export async function walkFrames(
  scan: Scan,
  choose: (frames: Pick<Frame, 'pose'>[]) => number[],
  roomColumns: number,
) {
  const indices = sample(scan)
  const chosen = choose(indices.map((i) => scan.frames[i]))
  const frames: WalkFrame[] = []
  const room: ColourFrame[] = []
  for (const [i, index] of indices.entries()) {
    const colour = await depthFrame(scan, index, i % 4 === 2)
    const { rgba, ...frame } = colour
    const grey = new Uint8Array(frame.held ? 0 : frame.width * frame.height)
    for (let k = 0; k < grey.length; k++)
      grey[k] = (rgba[4 * k] + 2 * rgba[4 * k + 1] + rgba[4 * k + 2]) >> 2
    frames.push({ ...frame, grey })
    while (chosen[room.length] === i) room.push(smaller(colour, roomColumns))
  }
  return { frames, room }
}

function smaller(frame: ColourFrame, columns: number): ColourFrame {
  const step = Math.max(1, Math.round(frame.width / columns))
  if (step === 1) return frame
  const width = Math.floor(frame.width / step),
    height = Math.floor(frame.height / step)
  const depth = new Float32Array(width * height)
  const rgba = new Uint8Array(4 * width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const source = y * step * frame.width + x * step
      const at = y * width + x
      depth[at] = frame.depth[source]
      for (let k = 0; k < 4; k++) rgba[4 * at + k] = frame.rgba[4 * source + k]
    }
  const lens = frame.lens.map((v) => v / step) as ColourFrame['lens']
  return { ...frame, lens, width, height, depth, rgba }
}

export async function depthFrame(
  scan: Scan,
  index: number,
  held: boolean,
  step?: number,
): Promise<ColourFrame> {
  const f = scan.frames[index]
  const stride = step ?? Math.ceil(Math.max(f.width, f.height) / 320)
  const width = Math.floor(f.width / stride)
  const height = Math.floor(f.height / stride)
  const depth = new Float32Array(width * height)
  const data = await observations(scan, f)
  const rgba = stride === 1 ? new Uint8Array(data.rgba) : new Uint8Array(4 * width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const source = y * stride * f.width + x * stride
      const at = y * width + x
      const d = data.depth.getFloat32(4 * source, true)
      const confidence = data.confidence[source]
      if (d >= 0.15 && d <= 5 && (confidence === 1 || confidence === 2)) depth[at] = d
      if (stride !== 1) for (let k = 0; k < 4; k++) rgba[4 * at + k] = data.rgba[4 * source + k]
    }
  const [fx, fy, cx, cy] = f.intrinsics
  const sx = f.width / f.imageWidth / stride
  const sy = f.height / f.imageHeight / stride
  const lens: WalkFrame['lens'] = [fx * sx, fy * sy, cx * sx, cy * sy]
  return { index, pose: f.pose, lens, width, height, depth, rgba, held }
}

export function splitWalk(recordingId: string, ofFrames: number, frames: WalkFrame[]) {
  let samples = 0
  for (const { depth } of frames) for (let i = 0; i < depth.length; i++) if (depth[i]) samples++
  if (samples < 200)
    throw new Refusal(
      'missing_depth',
      'Scan again with depth, one to three metres from the shared surfaces.',
      'unavailable',
      { recordingId },
    )
  return {
    recordingId,
    fit: frames.filter((f) => !f.held),
    held: frames.filter((f) => f.held),
    sampled: { recordingId, ofFrames, frames: frames.length, samples, limited: frames.length < ofFrames },
  }
}

export type Walk = ReturnType<typeof splitWalk>

export function repeatedDetail(): never {
  const nextView = 'Include a distinctive doorway or landing in both walks, with the approach to it visible.'
  throw new Refusal(
    'ambiguous_alignment',
    `Too many details repeat to check every plausible placement. ${nextView}`,
    'unavailable',
    { nextView },
  )
}
