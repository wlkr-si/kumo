import type { PerspectiveCamera } from './camera.ts'
import { renderPatches } from './drawdetail.ts'
import { faceNormals } from './geometry.ts'
import {
  evidenceColour,
  includesLayer,
  type ModelSelection,
  type ModelView,
  modelPoint,
  modelProjection,
} from './modelview.ts'
import type { Model } from './readmodel.ts'
import { visibleTriangles } from './render.ts'
import type { Pixel } from './upright.ts'

export function modelLayers({ patches }: Model, view: ModelSelection) {
  const positions = new Float32Array(patches.reduce((n, p) => n + p.positions.length, 0))
  const offsets = new Uint32Array(patches.length)
  let offset = 0
  for (const [id, patch] of patches.entries()) {
    positions.set(patch.positions, offset)
    offsets[id] = offset / 3
    offset += patch.positions.length
  }
  const parts = patches.flatMap((patch, id) =>
    patch.sections
      .filter((s) => includesLayer(view, s))
      .map((section) => ({ patch, id, section, offset: offsets[id], start: 0 })),
  )
  const count = parts.reduce((n, p) => n + p.section.indices.length / 3, 0)
  const layer = new Uint16Array(count),
    where = new Uint16Array(count)
  let start = 0
  for (const [i, p] of parts.entries()) {
    p.start = start
    const end = start + p.section.indices.length / 3
    layer.fill(p.id, start, end)
    where.fill(i, start, end)
    start = end
  }
  return { positions, parts, layer, where }
}

export function modelMesh(model: Model, view: ModelSelection) {
  const layout = modelLayers(model, view)
  const indices = new Uint32Array(layout.layer.length * 3)
  for (const { section, offset, start } of layout.parts) {
    const t = section.indices
    for (let j = 0; j < t.length; j++) indices[3 * start + j] = t[j] + offset
  }
  return { ...layout, indices }
}

export function modelPicture(model: Model, view: ModelView, probes: Pixel[]) {
  return renderSurface(model, view, probes, modelProjection(view))
}

export function renderSurface<V extends ModelSelection>(
  model: Model,
  view: V,
  probes: Pixel[],
  camera: PerspectiveCamera,
) {
  const { info, patches } = model
  const { positions, indices, layer, where, parts } = modelMesh(model, view)
  const { pose: m } = camera
  const low = m[8] - 0.4 * m[0] + 0.75 * m[4],
    up = m[9] - 0.4 * m[1] + 0.75 * m[5],
    back = m[10] - 0.4 * m[2] + 0.75 * m[6]
  const mesh = { positions, indices }
  const n = faceNormals(mesh)
  const shade = new Uint32Array(view.look === 'colour' ? 0 : layer.length)
  function paint(face: number) {
    if (shade[face]) return shade[face]
    const i = 3 * face
    if (view.look === 'support') {
      const { patch, section, start } = parts[where[face]]
      const at = 3 * (face - start)
      const a = evidenceColour(patch.views, section.indices[at])
      const b = evidenceColour(patch.views, section.indices[at + 1])
      const c = evidenceColour(patch.views, section.indices[at + 2])
      const avg = (k: number) => Math.round((((a >> k) & 255) + ((b >> k) & 255) + ((c >> k) & 255)) / 3) << k
      shade[face] = avg(16) | avg(8) | avg(0)
    } else {
      const dot = n[i] * low + n[i + 1] * up + n[i + 2] * back
      const value = Math.round(86 + 108 * Math.max(0, dot))
      shade[face] = (value << 16) | ((value + 9) << 8) | (value + 4)
    }
    return shade[face]
  }
  const description = { ...view, hiddenTriangles: info.surface.triangles - layer.length }
  return renderPatches(
    camera,
    (c) => visibleTriangles(c, mesh, n),
    layer,
    patches,
    description,
    probes,
    (face, position) => {
      const { patch, section, start } = parts[where[face]]
      return modelPoint(info, patch, section, face - start, position)
    },
    view.look === 'colour' ? undefined : paint,
  )
}
