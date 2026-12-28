import { placeAt, resized } from './camera.ts'
import type { DetailVertices } from './detail.ts'
import type { Patch, TextureSource } from './detailmap.ts'
import type { DetailInfo } from './detailmodel.ts'
import { detailLens, detailPick, detailProjection, type DetailView, photoPosition } from './detailview.ts'
import { Refusal } from './recording.ts'
import { faceNormals } from './geometry.ts'
import { visibleTriangles } from './render.ts'
import type { Pixel } from './upright.ts'

type Pixels = { width: number; height: number; rgba: Uint8Array }
const { width, height } = detailLens
export type PreviewPatch = Omit<Patch, 'texture'> & { texture: { source: TextureSource } | null }

export function detailPicture(
  info: DetailInfo,
  geometry: DetailVertices,
  groups: PreviewPatch[],
  view: DetailView,
  probes: Pixel[],
) {
  const camera = detailProjection(view)
  for (const [x, y] of probes)
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height)
      throw new Refusal(
        'outside_image',
        `Probe the rendered picture from 0,0 to ${width - 1},${height - 1}.`,
        'request',
      )
  const large = resized(camera, width * 2, height * 2)
  const { positions, support, conflicts, adjusted, companion, examples } = geometry
  const nearby = view.surfaces === 'nearby' && 'context' in info ? info.context.nearby : null
  const indices = new Uint32Array(3 * (nearby?.triangles ?? info.surface.triangles))
  const layer = new Uint8Array(indices.length / 3)
  let n = 0
  for (const [i, group] of groups.entries()) {
    const start = n
    const count = nearby ? group.nearbyIndices : group.indices.length
    for (let j = 0; j < count; j++) indices[n++] = group.vertices[group.indices[j]]
    layer.fill(i, start / 3, n / 3)
  }
  const mesh = { positions, indices }
  const normals = faceNormals(mesh)
  const { source, depth } = visibleTriangles(large, mesh, normals)
  const centre = probes.length ? visibleTriangles(camera, mesh, normals) : null
  const values = new Uint16Array(3 * width * height)
  const next = new Int32Array(depth.length)
  const heads = new Int32Array(groups.length).fill(-1)
  let visible = 0,
    coloured = 0
  for (let i = 0; i < source.length; i++) {
    const face = source[i]
    if (face >= 0) {
      visible++
      const patch = layer[face]
      if (groups[patch].texture) {
        next[i] = heads[patch]
        heads[patch] = i
        coloured++
        continue
      }
    }
    const at = 3 * (Math.floor(i / (4 * width)) * width + ((i % (2 * width)) >> 1))
    values[at] += face < 0 ? 20 : 126
    values[at + 1] += face < 0 ? 24 : 132
    values[at + 2] += face < 0 ? 24 : 132
  }
  if (!visible)
    throw new Refusal(
      'empty_view',
      'No front-facing surface is visible. Start with the default camera.',
      'unavailable',
    )
  function tint(index: number, pixels: Pixels) {
    const texture = groups[index].texture
    if (!texture) return
    const { width: w, height: h, rgba } = pixels
    const step = texture.source.reduced?.step ?? 1
    for (let i = heads[index]; i >= 0; i = next[i]) {
      const x = i % large.width,
        y = Math.floor(i / large.width)
      const at = 3 * ((y >> 1) * width + (x >> 1))
      const point = placeAt(large, x, y, depth[i])
      const [a, b] = photoPosition(texture.source, point)
      const u = Math.max(0, Math.min(w - 1, (a - texture.source.left + 0.5) / step - 0.5))
      const v = Math.max(0, Math.min(h - 1, (b - texture.source.top + 0.5) / step - 0.5))
      const left = Math.floor(u),
        top = Math.floor(v),
        s = u - left,
        t = v - top
      const first = 4 * (top * w + left),
        right = left + 1 < w ? 4 : 0,
        bottom = top + 1 < h ? w * 4 : 0
      for (let k = 0; k < 3; k++) {
        const j = first + k
        const low = rgba[j] * (1 - s) + rgba[j + right] * s
        const high = rgba[j + bottom] * (1 - s) + rgba[j + bottom + right] * s
        values[at + k] += Math.round(low * (1 - t) + high * t)
      }
    }
  }
  function probe([x, y]: Pixel) {
    const at = y * width + x
    if (!centre || centre.source[at] < 0) return { x, y, point: null }
    const face = centre.source[at]
    const position = placeAt(camera, x, y, centre.depth[at])
    const frame = groups[layer[face]].texture?.source ?? null
    const corners = [indices[3 * face], indices[3 * face + 1], indices[3 * face + 2]]
    return {
      x,
      y,
      point: detailPick(
        info,
        position,
        frame,
        corners.map((v) => support[v]),
        corners.map((v) => conflicts[v]),
        adjusted
          ? {
              seen: corners.map((v) => adjusted[2 * v]),
              conflicts: corners.map((v) => adjusted[2 * v + 1]),
            }
          : undefined,
        companion && examples
          ? {
              seen: corners.map((v) => companion[2 * v]),
              conflicts: corners.map((v) => companion[2 * v + 1]),
              examples: corners.map((v) => Array.from(examples.subarray(v * 4, v * 4 + 4))),
            }
          : undefined,
      ),
    }
  }
  function finish() {
    const rgba = new Uint8Array(width * height * 4)
    for (let i = 0; i < width * height; i++) {
      for (let k = 0; k < 3; k++) rgba[4 * i + k] = Math.round(values[3 * i + k] / 4)
      rgba[4 * i + 3] = 255
    }
    return {
      pixels: { width, height, rgba },
      view: {
        ...view,
        ...(view.surfaces ? { hiddenTriangles: nearby ? info.surface.triangles - nearby.triangles : 0 } : {}),
        width,
        height,
        visibleFraction: visible / depth.length,
        texturedFraction: coloured / visible,
        probes: probes.map(probe),
      },
    }
  }
  return { uses: (index: number) => heads[index] >= 0, tint, finish }
}
