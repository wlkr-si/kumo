import type { Scan } from './capture.ts'
import type { DetailSurface } from './detail.ts'
import { Refusal } from './recording.ts'
import type { OtherWalk } from './roompair.ts'
import { paint } from './texture.ts'
import { type Turn, uprightTurn } from './upright.ts'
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
  reduced?: { width: number; height: number; step: number }
  supplemental?: true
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

export function coordinates(
  scan: Scan,
  p: Float32Array,
  vertices: Uint32Array,
  frame: number,
  m: number[],
  recordingId?: string,
) {
  const photo = scan.frames[frame]
  const {
    imageWidth,
    imageHeight,
    time,
    intrinsics: [fx, fy, cx, cy],
  } = photo
  const recorded = cameraPose(photo.pose)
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
  const { groups, pixels: allPixels } = groupPatches(
    model.geometry,
    labels,
    images.length,
    (vertices, i) => {
      const ref = original(scan, images[i].index, other)
      return coordinates(
        ref.scan,
        model.geometry.positions,
        vertices,
        ref.frame,
        images[i].pose,
        ref.recordingId,
      )
    },
    model.nearby?.faces,
  )
  let pixels = allPixels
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
  return groups
}

export function groupPatches(
  { positions, indices }: { positions: Float32Array; indices: Uint32Array },
  labels: Uint16Array,
  photos: number,
  textureOf: (vertices: Uint32Array, index: number) => NonNullable<Patch['texture']>,
  nearby?: Uint8Array,
) {
  const groups: Patch[] = []
  const offsets = new Uint32Array(photos + 2)
  const included = new Uint32Array(photos + 1)
  for (let j = 0; j < labels.length; j++) {
    offsets[labels[j]]++
    if (!nearby || nearby[j]) included[labels[j]]++
  }
  for (let i = 1; i < offsets.length; i++) offsets[i] += offsets[i - 1]
  const order = new Uint32Array(labels.length)
  for (let j = labels.length - 1; j >= 0; j--) order[--offsets[labels[j]]] = j
  const lookup = new Uint32Array(positions.length / 3)
  let pixels = 0
  for (let i = 0; i <= photos; i++) {
    const count = offsets[i + 1] - offsets[i]
    if (!count) continue
    const local: number[] = []
    const triangles = new Uint32Array(count * 3)
    const nearbyIndices = 3 * included[i]
    let inside = 0,
      outside = nearbyIndices
    for (let at = offsets[i]; at < offsets[i + 1]; at++) {
      const j = order[at]
      const near = !nearby || nearby[j]
      for (let k = 0; k < 3; k++) {
        const v = indices[3 * j + k]
        if (!lookup[v]) lookup[v] = local.push(v)
        triangles[near ? inside++ : outside++] = lookup[v] - 1
      }
    }
    const vertices = Uint32Array.from(local)
    for (const v of vertices) lookup[v] = 0
    const texture = i ? textureOf(vertices, i - 1) : null
    if (texture) {
      const { width, height, imageWidth, imageHeight } = texture.source
      if (imageWidth * imageHeight > 20_000_000 || width <= 0 || height <= 0) largeTextures()
      pixels += width * height
    }
    groups.push({ vertices, indices: triangles, nearbyIndices, texture })
  }
  if (!groups.some((g) => g.texture))
    throw new Refusal(
      'missing_texture',
      'No photo matched these surfaces. Choose a clearer view.',
      'unavailable',
    )
  return { groups, pixels }
}
