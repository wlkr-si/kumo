import { type PerspectiveCamera, placeAt } from './camera.ts'
import { modelMesh } from './drawmodel.ts'
import { faceNormals } from './geometry.ts'
import { modelPoint } from './modelview.ts'
import type { Model } from './readmodel.ts'
import { visibleTriangles } from './render.ts'

function bins({ positions, indices }: ReturnType<typeof modelMesh>) {
  const cells = new Map<number, number>()
  const order = new Uint32Array(indices.length / 3)
  const list: { key: number; start: number; end: number; lo: number[]; hi: number[] }[] = []
  for (let i = 0; i < indices.length; i += 3) {
    const a = 3 * indices[i]
    const cell = (k: number) => Math.floor(positions[a + k] * 2)
    const key = (cell(0) * 65536 + cell(1)) * 65536 + cell(2)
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
    order[i / 3] = bin
    const b = list[bin]
    b.end += 3
    for (let c = i; c < i + 3; c++) {
      const j = 3 * indices[c]
      for (let k = 0; k < 3; k++) {
        b.lo[k] = Math.min(b.lo[k], positions[j + k])
        b.hi[k] = Math.max(b.hi[k], positions[j + k])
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
  const packed = new Uint32Array(indices.length)
  const faces = new Uint32Array(order.length)
  for (let i = 0; i < indices.length; i += 3) {
    const b = list[order[i / 3]]
    faces[b.end / 3] = i / 3
    packed[b.end++] = indices[i]
    packed[b.end++] = indices[i + 1]
    packed[b.end++] = indices[i + 2]
  }
  return { mesh: { positions, indices: packed }, sorted, faces }
}

export function depthRenderer(model: Model) {
  const geometry = modelMesh(model, { floor: null, cut: false, look: 'shape' })
  const { parts, where } = geometry
  const { mesh, sorted, faces } = bins(geometry)
  const normals = faceNormals(mesh)
  return (camera: PerspectiveCamera) => {
    const {
      pose: m,
      width,
      height,
      intrinsics: [fx, fy, cx, cy],
    } = camera
    const planes = [
      [0, 0, 1, -camera.near],
      [0, 0, -1, camera.far],
      [fx, 0, cx, 0],
      [-fx, 0, width - cx, 0],
      [0, -fy, cy, 0],
      [0, fy, height - cy, 0],
    ].map(([x, y, z, d]) => {
      const normal = [0, 1, 2].map((k) => x * m[k] + y * m[4 + k] - z * m[8 + k])
      return { normal, offset: d - normal[0] * m[12] - normal[1] * m[13] - normal[2] * m[14] }
    })
    const spans: number[] = []
    outer: for (const b of sorted) {
      for (const { normal, offset } of planes) {
        let margin = offset
        for (let k = 0; k < 3; k++) margin += normal[k] * (normal[k] < 0 ? b.lo[k] : b.hi[k])
        if (margin < -1e-6) continue outer
      }
      if (spans.length && spans[spans.length - 1] === b.start) spans[spans.length - 1] = b.end
      else spans.push(b.start, b.end)
    }
    const { depth, source } = visibleTriangles(camera, mesh, normals, spans)
    function point(at: number) {
      if (source[at] < 0) return null
      const face = faces[source[at]]
      const { patch, section, start } = parts[where[face]]
      const position = placeAt(camera, at % width, Math.floor(at / width), depth[at])
      return modelPoint(model.info, patch, section, face - start, position)
    }
    return { depth, point }
  }
}
