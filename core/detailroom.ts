import type { Scan, XYZ } from './capture.ts'
import { lookAt, overview, project } from './camera.ts'
import type { DetailSurface } from './detail.ts'
import { faceNormals, type Box } from './geometry.ts'
import { visibleTriangles } from './render.ts'

const angles = [
  [0, 38],
  [35, 36],
  [-35, 36],
  [20, 54],
  [-20, 54],
]
const sides = [
  [54, 39],
  [-54, 39],
  [76, 35],
  [-76, 35],
  [0, 66],
]

function frameArea(
  { geometry, centre, anchor }: DetailSurface,
  indices: Uint32Array,
  kept: Uint8Array,
  nearby: boolean,
) {
  const { positions: p, support, conflicts, step } = geometry
  const box: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  const outline: XYZ[] = []
  const stride = Math.max(1, Math.ceil(kept.length / 4096))
  const priority = new Float32Array(kept.length)
  let count = 0
  for (let i = 0; i < kept.length; i++) {
    if (!kept[i]) continue
    let d2 = 0
    for (let j = 0; j < 3; j++) {
      const value = p[3 * i + j]
      box[j] = Math.min(box[j], value)
      box[j + 3] = Math.max(box[j + 3], value)
      d2 += (value - anchor.world[j]) ** 2
    }
    if (count++ % stride === 0) outline.push([p[3 * i], p[3 * i + 1], p[3 * i + 2]])
    const repeated = support[i] >= 2 && (!nearby || support[i] > conflicts[i])
    const original = geometry.local?.starting[i] ? 10 / (1 + 5 * d2) : 0
    priority[i] = (repeated ? 1 : 0.5) * (nearby ? 1 + 3 / (1 + 2 * d2) + original : 1)
  }
  const mesh = { positions: p, indices }
  const normals = faceNormals(mesh)
  const lens = { width: 160, height: 128, fov: 45 }
  const azimuth = (Math.atan2(centre[0] - anchor.world[0], centre[2] - anchor.world[2]) * 180) / Math.PI
  const focus = { eye: centre, target: anchor.world, fov: 55 }
  let best = 0,
    camera = focus
  for (const [turn, elevation] of nearby ? [...angles, ...sides] : angles) {
    const { eye, target } = overview(box, outline, lens, azimuth + turn, elevation)
    const view = lookAt(eye, target, lens)
    const { depth, source } = visibleTriangles(view, mesh, normals)
    const selected = project(view, anchor.world)
    let score = 0
    for (let i = 0; i < source.length; i++) {
      const face = source[i]
      if (face < 0) continue
      let value = priority[indices[3 * face]]
      if (
        nearby &&
        (Math.abs(depth[i] - depth[i - 1]) > 0.15 || Math.abs(depth[i] - depth[i - lens.width]) > 0.15)
      )
        value *= 0.25
      score += value
    }
    if (selected?.inside) {
      const i = Math.round(selected.x) + Math.round(selected.y) * lens.width
      if (Math.abs(depth[i] - selected.depth) < Math.max(0.06, step * 3)) score *= nearby ? 1.75 : 1.5
    }
    if (score > best) {
      best = score
      camera = { eye, target, fov: lens.fov }
    }
  }
  return { camera, bounds: box }
}

export function roomContext(scan: Scan, model: DetailSurface, kept: Uint8Array) {
  const { centre, anchor, frames, geometry, nearby } = model
  const all = frameArea(model, geometry.indices, kept, false)
  const context = {
    bounds: all.bounds,
    firstTime: scan.frames[frames[0].index].time,
    lastTime: scan.frames[frames[frames.length - 1].index].time,
    focus: { eye: centre, target: anchor.world, fov: 55 },
    all: all.camera,
  }
  if (!nearby) return { camera: all.camera, context: { ...context, nearby: null } }
  const indices = new Uint32Array(nearby.count * 3)
  const included = new Uint8Array(kept.length)
  let at = 0
  for (let i = 0; i < geometry.indices.length; i += 3) {
    if (!nearby.faces[i / 3]) continue
    for (let k = 0; k < 3; k++) {
      const vertex = geometry.indices[i + k]
      indices[at++] = vertex
      included[vertex] = 1
    }
  }
  const { camera, bounds } = frameArea(model, indices, included, true)
  return {
    camera,
    context: { ...context, nearby: { frames: nearby.frames, triangles: nearby.count, bounds } },
  }
}
