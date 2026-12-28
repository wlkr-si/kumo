import { lookAt, overview } from './camera.ts'
import { transform, type XYZ } from './capture.ts'
import { detailPick } from './detailview.ts'
import { bounds } from './geometry.ts'
import { depthObservation, homeAngles } from './homeframe.ts'
import { depthUnits } from './homepoints.ts'
import { floorIndex } from './homeview.ts'
import type { ModelInfo } from './modelasset.ts'
import { type ModelFrame, recordingCamera, resolveFrame } from './modelstops.ts'
import type { Model, ModelPatch } from './readmodel.ts'
import { Refusal } from './select.ts'
import { closeCrop } from './upright.ts'

export const modelLooks = ['colour', 'shape', 'support'] as const
export type ModelSelection = { floor: number | null; cut: boolean; look: (typeof modelLooks)[number] }
export type ModelCamera = { eye: XYZ; target: XYZ; fov: number }
export type ModelView = ModelCamera & ModelSelection & { at?: ModelFrame }
export const modelLens = { width: 1280, height: 800, near: 0.05, far: 100 }
type Section = ModelPatch['sections'][number]

export function includesLayer(choice: ModelSelection, layer: Pick<Section, 'floor' | 'overhead'>) {
  return (choice.floor === null || choice.floor === layer.floor) && (!choice.cut || !layer.overhead)
}

export function selectModel(info: ModelInfo, changes: Partial<ModelSelection>): ModelSelection {
  const { floor = 1, cut = true, look = 'colour' } = changes
  if (floor !== null && !info.floors.some((f) => f.floor === floor))
    throw new Refusal('unknown_floor', 'Choose a floor in this home or all floors.', 'request', {
      floors: info.floors,
    })
  if (!modelLooks.includes(look) || typeof cut !== 'boolean')
    throw new Refusal(
      'invalid_view',
      'Choose colour, shape or support, and set cut to true or false.',
      'request',
    )
  return { floor, cut, look }
}

export function modelProjection(camera: ModelCamera) {
  return lookAt(camera.eye, camera.target, { ...modelLens, fov: camera.fov })
}

export type { ModelFrame }
export function fromFrame(info: ModelInfo, at: ModelFrame | string, look: ModelSelection['look'] = 'colour') {
  const c = recordingCamera(info.cameras, resolveFrame(info.stops, at))
  const m = c.pose
  const eye = m.slice(12, 15) as XYZ
  const target = eye.map((x, i) => x - 1.6 * m[8 + i]) as XYZ
  const floor = 1 + floorIndex(info.floors, m[13] - 0.55)
  return {
    eye,
    target,
    fov: 68,
    at: { recordingId: c.recordingId, frame: c.frame },
    ...selectModel(info, { floor, look, cut: false }),
  }
}

type Viewpoint = ModelFrame & { label?: string; time: number; floor: number; photoTriangles?: number }

export function viewpoints({ info, patches }: Model): Viewpoint[] {
  const named = info.stops.map((s) => {
    const c = recordingCamera(info.cameras, s)
    let photoTriangles = 0
    for (const { texture, sections } of patches) {
      if (texture?.source.frame !== s.frame || texture.source.recordingId !== s.recordingId) continue
      for (const section of sections) photoTriangles += section.indices.length / 3
    }
    return { ...s, time: c.time, floor: floorIndex(info.floors, c.pose[13] - 0.55) + 1, photoTriangles }
  })
  const views = patches.flatMap(({ texture, sections }) => {
    if (!texture) return []
    const { pose: p, frame, time, recordingId } = texture.source
    if (!recordingId || Math.abs(p[9]) > 0.76) return []
    const floor = floorIndex(info.floors, p[13] - 0.55) + 1
    const area = sections.reduce((s, f) => s + (f.floor === floor ? f.indices.length : 0), 0)
    const size = Math.sqrt(area) * (1 - 0.7 * Math.abs(p[9]))
    return size ? [{ p, size, floor, frame, time, recordingId }] : []
  })
  return info.floors.flatMap<Viewpoint>(({ floor }) => {
    const picked = named.filter((s) => s.floor === floor)
    if (picked.length) return picked
    const here = views.filter((v) => v.floor === floor)
    const result: typeof views = []
    for (let i = 0; i < 4; i++) {
      let best = 0
      let chosen: (typeof views)[number] | undefined
      for (const v of here) {
        let rank = v.size
        for (const u of result) {
          const span = Math.hypot(...[12, 14, 8, 10].map((k) => u.p[k] - v.p[k]))
          rank = Math.min(rank, v.size * Math.min(1, span / 4))
        }
        if (rank > best) {
          best = rank
          chosen = v
        }
      }
      if (!chosen) break
      result.push(chosen)
    }
    return result.map(({ p: _, size: __, ...v }) => v)
  })
}

function shapeOutline(model: Model, choice: ModelSelection) {
  const [left, , back, right, , front] = model.info.box
  const width = 64
  const scale = (width - 1) / Math.max(right - left, front - back, 0.01)
  const low = new Array<XYZ>(width * width)
  const high = new Array<XYZ>(width * width)
  for (const { positions: p, sections } of model.patches) {
    const used = new Uint8Array(p.length / 3)
    for (const layer of sections) {
      if (!includesLayer(choice, layer)) continue
      const indices = layer.indices
      for (let j = 0; j < indices.length; j++) {
        const v = indices[j]
        if (used[v]) continue
        used[v] = 1
        const x = p[3 * v],
          y = p[3 * v + 1],
          z = p[3 * v + 2]
        const cell = Math.round((x - left) * scale) + width * Math.round((z - back) * scale)
        const a = low[cell],
          b = high[cell]
        if (!a || (y - a[1] || x - a[0] || z - a[2]) < 0) low[cell] = [x, y, z]
        if (!b || (y - b[1] || x - b[0] || z - b[2]) > 0) high[cell] = [x, y, z]
      }
    }
  }
  return low.concat(high).filter(Boolean)
}

export function modelView(
  model: Model,
  options: Partial<ModelSelection & ModelCamera> & { at?: ModelFrame | string } = {},
  orientation?: 'plan' | 'tall' | 'tallPlan',
  aspect = modelLens.width / modelLens.height,
): ModelView {
  if (options.at !== undefined) {
    if (options.eye || options.target || options.floor !== undefined)
      throw new Refusal('invalid_view', 'Choose a source frame, or give a floor and camera.', 'request')
    const view = fromFrame(model.info, options.at, options.look)
    view.fov = options.fov ?? view.fov
    view.cut = options.cut ?? false
    modelProjection(view)
    return view
  }
  const choice = selectModel(model.info, options)
  const { eye, target, fov = eye ? 56 : 32 } = options
  if (!eye !== !target) throw new Refusal('invalid_view', 'Give eye and target together.', 'request')
  if (eye && target) {
    modelProjection({ eye, target, fov })
    return { ...choice, eye, target, fov }
  }
  const outline = shapeOutline(model, choice)
  if (!outline.length)
    throw new Refusal(
      'empty_view',
      'No surface on this floor at this height. Show the full height or all floors.',
      'unavailable',
    )
  const positions = Float32Array.from(outline.flat())
  const { top } = homeAngles({ positions }, false)
  const plan = orientation === 'plan' || orientation === 'tallPlan'
  const azimuth = top + (orientation === 'tall' || orientation === 'tallPlan' ? 90 : 0) - (plan ? 0 : 7),
    elevation = plan ? 89.85 : choice.floor === null ? 28 : 52
  const view = overview(
    bounds(positions),
    outline,
    { ...modelLens, width: modelLens.height * aspect, fov },
    azimuth,
    elevation,
  )
  modelProjection({ ...view, fov })
  return { ...choice, eye: view.eye, target: view.target, fov }
}

export type ModelHit = ReturnType<typeof modelPoint>

export function modelPoint(
  info: ModelInfo,
  patch: ModelPatch,
  layer: Section,
  triangle: number,
  position: XYZ,
) {
  const t = layer.indices
  const v = [t[3 * triangle], t[3 * triangle + 1], t[3 * triangle + 2]]
  const near = (i: number) => Math.hypot(...position.map((x, k) => x - patch.positions[3 * i + k]))
  const seen = v.map((i) => patch.views[2 * i]),
    conflicts = v.map((i) => patch.views[2 * i + 1])
  const photoSource = patch.texture?.source ?? null
  const { photo, observations } = detailPick(
    { recordingId: photoSource?.recordingId ?? '', frames: [] },
    position,
    photoSource,
    seen,
    conflicts,
  )
  function observation(references: Uint16Array) {
    for (const i of [...v].sort((a, b) => near(a) - near(b))) {
      const at = i * 4,
        id = references[at]
      if (!id) continue
      const c = info.cameras[id - 1]
      const u = references[at + 1],
        y = references[at + 2],
        depth = references[at + 3] / depthUnits
      const [fx, fy, cx, cy] = c.lens
      const point = transform(c.pose, ((u - cx) * depth) / fx, ((cy - y) * depth) / fy, -depth)
      const source = depthObservation(
        c.recordingId,
        {
          ...c,
          index: c.frame,
          pose: c.recordedPose,
          step: c.stride,
          width: c.depthWidth,
          height: c.depthHeight,
        },
        u,
        y,
        depth,
        point,
        { group: 1, view: null, placement: info.refinement.applied ? 'refined' : 'home' },
      )
      return {
        ...source,
        vertex: Array.from(patch.positions.subarray(3 * i, 3 * i + 3)) as XYZ,
        vertexOffsetMetres: near(i),
      }
    }
    return null
  }
  const texture =
    photo && photoSource && photo.recordingId
      ? {
          ...photo,
          ...(photoSource.supplemental ? { supplemental: true } : {}),
          lookCloser: {
            room: photo.recordingId,
            frame: photo.frame,
            zoom: closeCrop(photo.size, photo.pixel, Math.min(...photo.size)),
          },
        }
      : null
  return {
    modelId: info.id,
    floor: layer.floor,
    overhead: layer.overhead,
    foreground: triangle >= t.length / 3 - layer.foregroundTriangles,
    position,
    observations,
    texture,
    supporting: observation(patch.sample),
    conflicting: observation(patch.through),
  }
}

export function evidenceColour(views: Uint16Array, i: number) {
  if (views[2 * i + 1]) return 0xffb976
  return views[2 * i] >= 2 ? 0x99fbd4 : 0xa6b0ad
}

export function sceneSummary(info: ModelInfo) {
  const { cameras, sources, ...meta } = info
  return {
    ...meta,
    frames: cameras.length,
    sources: sources.map(({ reserved, ...s }) => ({ ...s, reserved: reserved.length })),
  }
}
