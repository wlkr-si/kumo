import { type PerspectiveCamera, placeAt } from './camera.ts'
import { renderPatches } from './drawdetail.ts'
import { modelLayers } from './drawmodel.ts'
import { faceNormals } from './geometry.ts'
import { modelPoint } from './modelview.ts'
import type { Model } from './readmodel.ts'
import { type ProjectedBlock, visibleTriangles } from './render.ts'

function bins({ positions, parts, layer }: ReturnType<typeof modelLayers>) {
  const cells = new Map<number, number>()
  const order = new Uint16Array(layer.length)
  const list: { key: number; start: number; end: number; lo: number[]; hi: number[] }[] = []
  for (const { section, start, offset } of parts) {
    const { indices } = section
    for (let i = 0; i < indices.length; i += 3) {
      const a = 3 * (indices[i] + offset)
      const x = Math.floor(positions[a] * 2),
        y = Math.floor(positions[a + 1] * 2),
        z = Math.floor(positions[a + 2] * 2)
      const key = (x * 65536 + y) * 65536 + z
      let bin = cells.get(key)
      if (bin === undefined) {
        if (list.length >= 65536) bin = 0
        else {
          bin = list.length
          cells.set(key, bin)
          list.push({
            key,
            start: 0,
            end: 0,
            lo: [Infinity, Infinity, Infinity],
            hi: [-Infinity, -Infinity, -Infinity],
          })
        }
      }
      order[start + i / 3] = bin
      const b = list[bin]
      b.end += 3
      const j = 3 * (indices[i + 1] + offset),
        h = 3 * (indices[i + 2] + offset)
      for (let k = 0; k < 3; k++) {
        b.lo[k] = Math.min(b.lo[k], positions[a + k], positions[j + k], positions[h + k])
        b.hi[k] = Math.max(b.hi[k], positions[a + k], positions[j + k], positions[h + k])
      }
    }
  }
  const sorted = [...list].sort((a, b) => a.key - b.key)
  let cursor = 0
  for (const b of sorted) {
    b.start = cursor
    cursor += b.end
    b.end = b.start
  }
  const packed = new Uint32Array(layer.length * 3)
  const faces = new Uint32Array(order.length)
  for (const { section, start, offset } of parts) {
    const { indices } = section
    for (let i = 0; i < indices.length; i += 3) {
      const face = start + i / 3
      const b = list[order[face]]
      faces[b.end / 3] = face
      packed[b.end++] = indices[i] + offset
      packed[b.end++] = indices[i + 1] + offset
      packed[b.end++] = indices[i + 2] + offset
    }
  }
  return { mesh: { positions, indices: packed }, sorted, faces }
}

type Bin = ReturnType<typeof bins>['sorted'][number]

function projectBlocks(camera: PerspectiveCamera, bins: Bin[]) {
  const {
    pose: m,
    width,
    height,
    intrinsics: [fx, fy, cx, cy],
  } = camera
  const blocks: ProjectedBlock[] = []
  for (const { lo, hi, start, end } of bins) {
    const x = (lo[0] + hi[0]) / 2 - m[12]
    const y = (lo[1] + hi[1]) / 2 - m[13]
    const z = (lo[2] + hi[2]) / 2 - m[14]
    const dx = (hi[0] - lo[0]) / 2
    const dy = (hi[1] - lo[1]) / 2
    const dz = (hi[2] - lo[2]) / 2
    const centre = (k: number) => x * m[k] + y * m[k + 1] + z * m[k + 2]
    const radius = (k: number) =>
      Math.abs(m[k]) * dx + Math.abs(m[k + 1]) * dy + Math.abs(m[k + 2]) * dz + 1e-6
    const d = -centre(8),
      r = radius(8)
    const nearest = d - r,
      far = d + r
    if (far < camera.near || nearest > camera.far) continue
    const near = Math.max(camera.near, nearest)
    const u = centre(0),
      du = radius(0)
    const left = Math.max(0, Math.ceil(cx + (fx * (u - du)) / (u > du ? far : near)))
    const right = Math.min(width - 1, Math.floor(cx + (fx * (u + du)) / (u < -du ? far : near)))
    if (left > right) continue
    const v = -centre(4),
      dv = radius(4)
    const top = Math.max(0, Math.ceil(cy + (fy * (v - dv)) / (v > dv ? far : near)))
    const bottom = Math.min(height - 1, Math.floor(cy + (fy * (v + dv)) / (v < -dv ? far : near)))
    if (top <= bottom) blocks.push({ start, end, nearest, left, right, top, bottom })
  }
  return blocks
}

export function depthRenderer(model: Model) {
  const geometry = modelLayers(model, { floor: null, cut: false, look: 'shape' })
  const { parts, where, layer } = geometry
  const { mesh, sorted, faces } = bins(geometry)
  const normals = faceNormals(mesh)
  function render(camera: PerspectiveCamera) {
    const { width } = camera
    const blocks = projectBlocks(camera, sorted)
    const { depth, source } = visibleTriangles(camera, mesh, normals, blocks)
    function point(at: number) {
      if (source[at] < 0) return null
      const face = faces[source[at]]
      const { patch, section, start } = parts[where[face]]
      const position = placeAt(camera, at % width, Math.floor(at / width), depth[at])
      return modelPoint(model.info, patch, section, face - start, position)
    }
    return { depth, point }
  }
  function picture(camera: PerspectiveCamera) {
    return renderPatches(
      camera,
      (c) => visibleTriangles(c, mesh, normals, projectBlocks(c, sorted), faces),
      layer,
      model.patches,
      {},
      [],
      () => null,
    )
  }
  return { render, picture }
}
