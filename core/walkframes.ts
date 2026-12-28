import { type Frame, observations, type Scan, transform, type XYZ } from './capture.ts'
import { rotationError } from './places.ts'
import { Refusal } from './recording.ts'

export type DepthFrame = {
  index: number
  pose: number[]
  lens: [number, number, number, number]
  width: number
  height: number
  depth: ArrayLike<number>
  held: boolean
}

export type WalkFrame = DepthFrame & { grey: Uint8Array }
export type ColourFrame = DepthFrame & { depth: Float32Array; rgba: Uint8Array; weak?: Float32Array }

export type LandmarkFit = {
  guided?: number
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

export function walkAxes(pose?: number[]) {
  if (!pose) return (x: number, y: number, z: number): XYZ => [x, y, z]
  const axis = Math.abs(pose[1]) <= Math.abs(pose[5]) ? 0 : 4
  const length = Math.hypot(pose[axis], pose[axis + 2])
  const c = pose[axis] / length
  const s = pose[axis + 2] / length
  return (x: number, y: number, z: number): XYZ => {
    const dx = x - pose[12],
      dz = z - pose[14]
    return [dx * c + dz * s, y - pose[13], dz * c - dx * s]
  }
}

export const isPose = (f: Pick<Frame, 'pose'>) => rotationError(f.pose) < 0.01
export const storeySeparation = 1.6

export function cameraPose(matrix: number[]) {
  const w = matrix[15]
  if (w === 1) return matrix
  const pose = matrix.slice()
  for (let i = 12; i < 15; i++) pose[i] /= w
  pose[15] = 1
  return pose
}

function crossesLevels(poses: number[][]) {
  const trim = Math.floor(poses.length * 0.025)
  const heights = poses.map((p) => p[13]).sort((a, b) => a - b)
  return heights[heights.length - 1 - trim] - heights[trim] >= storeySeparation
}

export function isWalk(scan: Scan) {
  if (scan.frames.length < 24) return false
  const at = sample(scan).map((i) => cameraPose(scan.frames[i].pose))
  if (at.length < 24) return false
  if (crossesLevels(at)) return true
  const trim = Math.floor(at.length * 0.025)
  let ends = 0
  for (const a of at) {
    let distant = 0
    for (const b of at) if ((a[12] - b[12]) ** 2 + (a[14] - b[14]) ** 2 >= 6 ** 2 && ++distant > trim) break
    if (distant > trim && ++ends > trim) return true
  }
  return false
}

function sample(scan: Scan) {
  return even(
    scan.frames.map((_, i) => i).filter((i) => isPose(scan.frames[i])),
    240,
  )
}

function even(usable: number[], limit: number) {
  const count = Math.min(limit, usable.length)
  return Array.from(
    { length: count },
    (_, i) => usable[Math.round((i * (usable.length - 1)) / Math.max(1, count - 1))],
  )
}

function extraViews(scan: Scan, indices: number[]) {
  if (indices.length < 240 || !crossesLevels(indices.map((i) => cameraPose(scan.frames[i].pose)))) return []
  const selected = new Set(indices)
  const others = scan.frames.map((_, i) => i).filter((i) => !selected.has(i) && isPose(scan.frames[i]))
  const pool = even(others, 2048)
  const poses = pool.map((i) => cameraPose(scan.frames[i].pose))
  const gap = new Float64Array(pool.length).fill(Infinity)
  const add = (index: number) => {
    const a = cameraPose(scan.frames[index].pose)
    for (let i = 0; i < pool.length; i++) {
      const b = poses[i]
      const location = Math.hypot(a[12] - b[12], 2 * (a[13] - b[13]), a[14] - b[14])
      const direction = Math.hypot(a[8] - b[8], a[9] - b[9], a[10] - b[10])
      gap[i] = Math.min(gap[i], location + direction)
    }
  }
  for (let i = 2; i < indices.length; i += 4) add(indices[i])
  const extra: number[] = []
  while (extra.length < 48 && extra.length < pool.length) {
    let at = 0
    for (let i = 1; i < gap.length; i++) if (gap[i] > gap[at]) at = i
    if (gap[at] <= 0) break
    extra.push(pool[at])
    add(pool[at])
  }
  return extra.sort((a, b) => a - b)
}

const HalfDepth = (globalThis as { Float16Array?: new (source: Float32Array) => ArrayLike<number> })
  .Float16Array

function exactDepth(depth: Float32Array) {
  if (!HalfDepth) return depth
  const smaller = new HalfDepth(depth)
  for (let i = 0; i < depth.length; i++) if (smaller[i] !== depth[i]) return depth
  return smaller
}

export function greyscale({ width, height, rgba }: ColourFrame) {
  const grey = new Uint8Array(width * height)
  for (let i = 0; i < grey.length; i++) grey[i] = (rgba[4 * i] + 2 * rgba[4 * i + 1] + rgba[4 * i + 2]) >> 2
  return grey
}

export function walkSelection(scan: Scan) {
  const indices = sample(scan)
  return { indices, extra: extraViews(scan, indices) }
}

export async function walkFrames(
  scan: Scan,
  fallback?: { choose: (frames: Pick<Frame, 'pose'>[]) => number[]; columns: number; pass?: number[] },
) {
  const { indices, extra } = fallback?.pass ? { indices: fallback.pass, extra: [] } : walkSelection(scan)
  const chosen = fallback?.choose(indices.map((i) => scan.frames[i])) ?? []
  const frames: WalkFrame[] = []
  const room: ColourFrame[] = []
  for (const [i, index] of indices.entries()) {
    const held = i % 4 === 2
    const colour = await depthFrame(scan, index, { held, colour: !held || !!fallback })
    const { rgba: _, ...frame } = colour
    const grey = colour.rgba.length ? greyscale(colour) : new Uint8Array()
    frames.push({ ...frame, depth: exactDepth(frame.depth), grey })
    if (fallback)
      while (chosen[room.length] === i) {
        const source = scan.frames[index]
        if (fallback.pass && colour.width !== source.width) {
          const step = Math.max(1, Math.round(source.width / fallback.columns))
          room.push(await depthFrame(scan, index, { held: false, step }))
        } else room.push(smaller(colour, fallback.columns))
      }
  }
  for (const index of extra) {
    const { rgba: _, ...frame } = await depthFrame(scan, index, { held: true })
    frames.push({ ...frame, depth: exactDepth(frame.depth), grey: new Uint8Array() })
  }
  if (extra.length) frames.sort((a, b) => a.index - b.index)
  return { frames, room, extra: extra.length }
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
  {
    held,
    step,
    colour = !held,
    retainWeak,
    shared,
    levels,
    highConfidence,
  }: {
    held: boolean
    step?: number
    colour?: boolean
    retainWeak?: boolean
    shared?: boolean
    levels?: Uint8Array
    highConfidence?: Uint8Array
  },
): Promise<ColourFrame> {
  const f = scan.frames[index]
  const stride = step ?? Math.ceil(Math.max(f.width, f.height) / 320)
  const width = Math.floor(f.width / stride)
  const height = Math.floor(f.height / stride)
  const depth = shared
    ? new Float32Array(new SharedArrayBuffer(4 * width * height))
    : new Float32Array(width * height)
  const data = await observations(scan, f, colour)
  const weak = retainWeak ? new Float32Array(depth.length) : undefined
  const rgba = !colour
    ? new Uint8Array()
    : stride === 1
      ? new Uint8Array(data.rgba)
      : new Uint8Array(4 * width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const source = y * stride * f.width + x * stride
      const at = y * width + x
      const d = data.depth.getFloat32(4 * source, true)
      const confidence = data.confidence[source]
      if (levels) levels[at] = confidence
      if (highConfidence && confidence === 2) highConfidence[at >> 3] |= 1 << (at & 7)
      if (d >= 0.15 && d <= 5 && (confidence === 1 || confidence === 2)) depth[at] = d
      else if (weak && confidence === 0 && d >= 0.15 && d <= 5) weak[at] = d
      if (colour && stride !== 1) for (let k = 0; k < 4; k++) rgba[4 * at + k] = data.rgba[4 * source + k]
    }
  const [fx, fy, cx, cy] = f.intrinsics
  const sx = f.width / f.imageWidth / stride
  const sy = f.height / f.imageHeight / stride
  const lens: WalkFrame['lens'] = [fx * sx, fy * sy, cx * sx, cy * sy]
  return { index, pose: f.pose, lens, width, height, depth, rgba, held, ...(weak ? { weak } : {}) }
}

type Motion = { seconds: number; velocity: XYZ }
type CameraReading = Pick<Frame, 'pose' | 'time'>

const middle = (a: XYZ, b: XYZ): XYZ => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
const difference = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

function movement(a: CameraReading, b: CameraReading): Motion | null {
  const seconds = b.time - a.time
  if (!(seconds > 0) || seconds > 0.55 || !isPose(a) || !isPose(b)) return null
  const x = cameraPose(a.pose),
    y = cameraPose(b.pose)
  return {
    seconds,
    velocity: [(y[12] - x[12]) / seconds, (y[13] - x[13]) / seconds, (y[14] - x[14]) / seconds],
  }
}

function abrupt(before: Motion, step: Motion, after: Motion, variation = 0) {
  const expected = middle(before.velocity, after.velocity)
  const spread = Math.max(variation, difference(before.velocity, after.velocity)) * step.seconds
  const distance = difference(step.velocity, expected) * step.seconds
  return distance > 0.08 + spread && distance > 2 * spread
}

export function unexpectedMovement(path: readonly CameraReading[], to: number): XYZ | null {
  if (to < 2 || to + 1 >= path.length) return null
  const before = movement(path[to - 2], path[to - 1])
  const step = movement(path[to - 1], path[to])
  const after = movement(path[to], path[to + 1])
  if (!before || !step || !after) return null
  const expected = middle(before.velocity, after.velocity)
  return step.velocity.map((v, k) => (v - expected[k]) * step.seconds) as XYZ
}

export function motionBreaks(path: readonly CameraReading[]) {
  const breaks: number[] = []
  let prior: Motion | null = null,
    left: Motion | null = null,
    step: Motion | null = null,
    right: Motion | null = null
  for (let i = 1; i <= path.length; i++) {
    const next = i < path.length ? movement(path[i - 1], path[i]) : null
    if (left && step && right) {
      const variation =
        prior || next
          ? Math.min(
              prior ? difference(prior.velocity, left.velocity) : Infinity,
              next ? difference(right.velocity, next.velocity) : Infinity,
            )
          : 0
      const single = abrupt(left, step, right, variation)
      const pair =
        next &&
        abrupt(left, step, next) &&
        abrupt(left, right, next) &&
        difference(middle(step.velocity, right.velocity), middle(left.velocity, next.velocity)) *
          Math.max(step.seconds, right.seconds) <
          0.04
      if ((single || pair) && breaks.at(-1) !== i - 2) breaks.push(i - 2)
      if (pair) breaks.push(i - 1)
    }
    prior = left
    left = step
    step = right
    right = next
  }
  return breaks
}

export function splitWalk(
  recordingId: string,
  ofFrames: number,
  frames: WalkFrame[],
  extraDepthFrames = 0,
  trace: readonly CameraReading[] = [],
) {
  let samples = 0
  for (const { depth } of frames) for (let i = 0; i < depth.length; i++) if (depth[i]) samples++
  if (samples < 200)
    throw new Refusal(
      'missing_depth',
      'Scan again with depth, one to three metres from the shared surfaces.',
      'unavailable',
      { recordingId },
    )
  const views = frames.map((f) => (f.pose[15] === 1 ? f : { ...f, pose: cameraPose(f.pose) }))
  const held = views.filter((f) => f.held)
  return {
    recordingId,
    breaks: motionBreaks(trace),
    fit: views.filter((f) => !f.held),
    held,
    sampled: {
      recordingId,
      ofFrames,
      frames: frames.length,
      samples,
      limited: frames.length < ofFrames,
      heldOutFrames: held.length,
      extraDepthFrames,
    },
  }
}

export type Walk = ReturnType<typeof splitWalk>

export async function readWalk(scan: Scan, recordingId: string) {
  if (!isWalk(scan))
    throw new Refusal(
      'not_walks',
      'Give two long walks with depth. Use places align for a single room.',
      'unavailable',
    )
  const { frames, extra } = await walkFrames(scan)
  return splitWalk(recordingId, scan.frames.length, frames, extra, scan.frames)
}

export function repeatedDetail(): never {
  const nextView = 'Include a distinctive doorway or landing in both walks, with the approach to it visible.'
  throw new Refusal(
    'ambiguous_alignment',
    `Too many details repeat to check every plausible placement. ${nextView}`,
    'unavailable',
    { nextView },
  )
}
