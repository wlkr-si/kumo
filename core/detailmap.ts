import type { Scan } from './capture.ts'
import type { DetailSurface } from './detail.ts'
import type { OtherWalk } from './roompair.ts'
import { Refusal } from './recording.ts'
import { paint } from './texture.ts'
import { uprightTurn, type Turn } from './upright.ts'
import { cameraPose } from './walkframes.ts'

export type TextureSource = {
  frame: number
  recordingId?: string
  pose: number[]
  recordedPose?: number[]
  intrinsics: number[]
  time: number
  turn: Turn
  width: number
  height: number
  left: number
  top: number
  imageWidth: number
  imageHeight: number
  reduced?: { width: number; height: number; step: 2 }
}

export type Patch = {
  vertices: Uint32Array
  indices: Uint32Array
  nearbyIndices: number
  texture: { source: TextureSource; xy: Float32Array } | null
}

export function photoScan(
  scan: Scan,
  source: Pick<TextureSource, 'frame' | 'recordingId'>,
  other?: OtherWalk,
) {
  return other && source.recordingId === other.recordingId ? other.scan : scan
}

function original(scan: Scan, index: number, other?: OtherWalk) {
  if (index < scan.frames.length) return { scan, frame: index, recordingId: other?.found.to }
  if (!other) throw new Error('Missing second recording')
  return { scan: other.scan, frame: index - scan.frames.length, recordingId: other.recordingId }
}

function coordinates(
  primary: Scan,
  model: DetailSurface,
  vertices: Uint32Array,
  input: DetailSurface['frames'][number],
  other?: OtherWalk,
) {
  const p = model.geometry.positions
  const { scan, frame, recordingId } = original(primary, input.index, other)
  const photo = scan.frames[frame]
  const {
    imageWidth,
    imageHeight,
    time,
    intrinsics: [fx, fy, cx, cy],
  } = photo
  const recorded = cameraPose(photo.pose)
  const m = input.pose
  const xy = new Float32Array(vertices.length * 2)
  let x0 = imageWidth,
    y0 = imageHeight,
    x1 = 0,
    y1 = 0
  for (let i = 0; i < vertices.length; i++) {
    const j = 3 * vertices[i]
    const dx = p[j] - m[12],
      dy = p[j + 1] - m[13],
      dz = p[j + 2] - m[14]
    const depth = -(m[8] * dx + m[9] * dy + m[10] * dz)
    const x = cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / depth
    const y = cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / depth
    xy[2 * i] = x
    xy[2 * i + 1] = y
    x0 = Math.min(x0, x)
    x1 = Math.max(x1, x)
    y0 = Math.min(y0, y)
    y1 = Math.max(y1, y)
  }
  const left = Math.max(0, Math.floor(x0) - 6),
    top = Math.max(0, Math.floor(y0) - 6)
  const width = Math.min(imageWidth, Math.ceil(x1) + 7) - left
  const height = Math.min(imageHeight, Math.ceil(y1) + 7) - top
  return {
    source: {
      frame,
      ...(recordingId ? { recordingId } : {}),
      time,
      pose: m,
      ...(m.some((v, i) => v !== recorded[i]) ? { recordedPose: recorded } : {}),
      intrinsics: photo.intrinsics,
      turn: uprightTurn(scan, frame),
      imageWidth,
      imageHeight,
      left,
      top,
      width,
      height,
    },
    xy,
  }
}

function largeTextures(): never {
  throw new Refusal(
    'large_textures',
    'The photos need too much space. Try a smaller area or lower resolution recording.',
    'unavailable',
  )
}

export function patches(scan: Scan, model: DetailSurface, other?: OtherWalk) {
  const room = model.scope === 'room'
  let limit = 16
  if (room) {
    const largest = Math.max(
      ...model.frames.concat(model.companion?.frames ?? []).map(({ index }) => {
        const ref = original(scan, index, other)
        const frame = ref.scan.frames[ref.frame]
        return frame.imageWidth * frame.imageHeight
      }),
    )
    limit = Math.max(1, Math.min(42, Math.floor(120_000_000 / largest)))
  }
  const { labels, images } = paint(model, limit)
  const { positions, indices } = model.geometry
  const groups: Patch[] = []
  const counts = new Uint32Array(images.length + 1)
  const included = new Uint32Array(counts.length)
  const { nearby } = model
  for (let j = 0; j < labels.length; j++) {
    counts[labels[j]]++
    if (!nearby || nearby.faces[j]) included[labels[j]]++
  }
  let pixels = 0
  for (let i = 0; i < counts.length; i++) {
    if (!counts[i]) continue
    const lookup = new Uint32Array(positions.length / 3)
    const local: number[] = []
    const triangles = new Uint32Array(counts[i] * 3)
    const nearbyIndices = 3 * included[i]
    let inside = 0,
      outside = nearbyIndices
    for (let j = 0; j < labels.length; j++) {
      if (labels[j] !== i) continue
      const near = !nearby || nearby.faces[j]
      for (let k = 0; k < 3; k++) {
        const v = indices[3 * j + k]
        if (!lookup[v]) lookup[v] = local.push(v)
        triangles[near ? inside++ : outside++] = lookup[v] - 1
      }
    }
    const vertices = Uint32Array.from(local)
    const texture = i === 0 ? null : coordinates(scan, model, vertices, images[i - 1], other)
    if (texture) {
      const { width, height, imageWidth, imageHeight } = texture.source
      pixels += width * height
      if (imageWidth * imageHeight > 20_000_000) largeTextures()
    }
    groups.push({ vertices, indices: triangles, nearbyIndices, texture })
  }
  const budget = 72_000_000
  if (room && pixels > budget) {
    const ranked = groups.slice().sort((a, b) => a.indices.length - b.indices.length)
    for (const { texture } of ranked) {
      if (
        !texture ||
        (texture.source.frame === model.anchor.frame && photoScan(scan, texture.source, other) === scan)
      )
        continue
      const source = texture.source
      const width = Math.ceil(source.width / 2)
      const height = Math.ceil(source.height / 2)
      source.reduced = { width, height, step: 2 }
      pixels -= source.width * source.height - width * height
      if (pixels <= budget) break
    }
  }
  if (pixels > budget) largeTextures()
  if (!groups.some((g) => g.texture))
    throw new Refusal(
      'missing_texture',
      'No photo matched these surfaces. Choose a clearer view.',
      'unavailable',
    )
  return groups
}
