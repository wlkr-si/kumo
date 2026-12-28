import type { Scan } from './capture.ts'
import type { DetailSurface } from './detail.ts'
import { Refusal } from './recording.ts'
import { paint } from './texture.ts'
import { uprightTurn, type Turn } from './upright.ts'
import { cameraPose } from './walkframes.ts'

export type TextureSource = {
  frame: number
  pose: number[]
  intrinsics: number[]
  time: number
  turn: Turn
  width: number
  height: number
  left: number
  top: number
  imageWidth: number
  imageHeight: number
}

export type Patch = {
  vertices: Uint32Array
  indices: Uint32Array
  texture: { source: TextureSource; xy: Float32Array } | null
}

function coordinates(scan: Scan, p: Float32Array, vertices: Uint32Array, frame: number) {
  const photo = scan.frames[frame]
  const {
    imageWidth,
    imageHeight,
    time,
    intrinsics: [fx, fy, cx, cy],
  } = photo
  const m = cameraPose(photo.pose)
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
      time,
      pose: m,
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

export function patches(scan: Scan, model: DetailSurface) {
  const { labels, images } = paint(model)
  const { positions, indices } = model.geometry
  const groups: Patch[] = []
  const counts = new Uint32Array(images.length + 1)
  for (const label of labels) counts[label]++
  let pixels = 0
  for (let i = 0; i < counts.length; i++) {
    if (!counts[i]) continue
    const lookup = new Uint32Array(positions.length / 3)
    const local: number[] = []
    const triangles = new Uint32Array(counts[i] * 3)
    let at = 0
    for (let j = 0; j < labels.length; j++) {
      if (labels[j] !== i) continue
      for (let k = 0; k < 3; k++) {
        const v = indices[3 * j + k]
        if (!lookup[v]) lookup[v] = local.push(v)
        triangles[at++] = lookup[v] - 1
      }
    }
    const vertices = Uint32Array.from(local)
    const texture = i === 0 ? null : coordinates(scan, positions, vertices, images[i - 1])
    if (texture) {
      const { width, height, imageWidth, imageHeight } = texture.source
      pixels += width * height
      if (imageWidth * imageHeight > 20_000_000 || pixels > 72_000_000)
        throw new Refusal(
          'large_textures',
          'The photos need too much space. Try a smaller area or lower resolution recording.',
          'unavailable',
        )
    }
    groups.push({ vertices, indices: triangles, texture })
  }
  if (!groups.some((g) => g.texture))
    throw new Refusal(
      'missing_texture',
      'No photo matched these surfaces. Choose a clearer view.',
      'unavailable',
    )
  return groups
}
