import { type PerspectiveCamera, placeAt, readPerspective } from './camera.ts'
import type { XYZ } from './capture.ts'
import type { ModelInfo } from './modelasset.ts'
import {
  fromFrame,
  includesLayer,
  type ModelSelection,
  type ModelView,
  modelPoint,
  modelProjection,
  modelView,
  viewpoints,
} from './modelview.ts'
import type { Model } from './readmodel.ts'
import { triangleAt } from './render.ts'
import { Refusal } from './select.ts'

export function modelFragment(info: ModelInfo, view: ModelView, probe?: { x: number; y: number }) {
  const params = new URLSearchParams({ model: info.id })
  const { at, floor, eye, target, fov, cut, look } = view
  if (at) {
    const stop = info.stops.find((s) => s.recordingId === at.recordingId && s.frame === at.frame)
    params.set('at', stop?.label ?? [at.recordingId, at.frame].join(','))
  } else {
    params.set('floor', String(floor ?? 'all'))
    params.set('eye', eye.join(','))
    params.set('target', target.join(','))
  }
  if (!at || fov !== 68) params.set('fov', String(fov))
  if (cut !== !at) params.set('height', cut ? 'cut' : 'full')
  if (look !== 'colour') params.set('look', look)
  if (probe) params.set('probe', [probe.x, probe.y].join(','))
  return `#${params}`
}

export function checkedFragment(id: string, camera: PerspectiveCamera, column: number, row: number) {
  const params = new URLSearchParams({
    model: id,
    check: JSON.stringify(camera),
    probe: [column, row].join(','),
  })
  return `#${params}`
}

export function linkedViewpoints(model: Model) {
  return viewpoints(model).map((v) => ({
    ...v,
    fragment: modelFragment(model.info, fromFrame(model.info, v)),
  }))
}

function invalid(): never {
  throw new Refusal('invalid_link', 'Use a viewpoint or surface link from this model.', 'request')
}

export function openModelLink(model: Model, fragment: string) {
  if (typeof fragment !== 'string' || !fragment.startsWith('#')) invalid()
  const params = new URLSearchParams(fragment.slice(1))
  const take = (key: string) => {
    const values = params.getAll(key)
    params.delete(key)
    if (values.length > 1 || values[0]?.trim() === '') invalid()
    return values[0] as string | undefined
  }
  if (take('model') !== model.info.id)
    throw new Refusal('wrong_model', 'Open this link with its matching home model.', 'request')
  const probe = take('probe')
  if (probe && !/^-?\d+,-?\d+$/.test(probe)) invalid()
  const [x, y] = probe?.split(',').map(Number) ?? []
  const check = take('check')
  if (check) {
    if (!probe || params.size) invalid()
    let data: unknown
    try {
      data = JSON.parse(check)
    } catch {
      invalid()
    }
    const camera = readPerspective(data, 'depth')
    const view = modelView(model, {
      floor: null,
      cut: false,
      eye: camera.pose.slice(12, 15) as XYZ,
      target: placeAt(camera, x, y, 1.6),
      fov: 68,
    })
    return hitAt(model, view, camera, x, y)
  }
  const at = take('at')
  const fov = take('fov')
  const height = take('height')
  const look = take('look') as ModelSelection['look'] | undefined
  if (height && height !== 'cut' && height !== 'full') invalid()
  const options = { look, fov: fov ? Number(fov) : undefined, cut: height ? height === 'cut' : undefined }
  const vector = (key: string) => {
    const fields = take(key)?.split(',')
    if (fields?.length !== 3 || fields.some((s) => !s.trim())) invalid()
    return fields.map(Number) as XYZ
  }
  let view: ModelView
  if (at) {
    const split = at.lastIndexOf(',')
    const frame = at.slice(split + 1)
    if (split >= 0 && !/^\d+$/.test(frame)) invalid()
    view = modelView(model, {
      ...options,
      at: split < 0 ? at : { recordingId: at.slice(0, split), frame: Number(frame) },
    })
  } else {
    const floor = take('floor')
    if (!floor || !fov) invalid()
    view = modelView(model, {
      ...options,
      floor: floor === 'all' ? null : Number(floor),
      eye: vector('eye'),
      target: vector('target'),
    })
  }
  if (params.size) invalid()
  return probe ? hitAt(model, view, modelProjection(view), x, y) : { view, point: null }
}

function hitAt(model: Model, view: ModelView, camera: PerspectiveCamera, x: number, y: number) {
  const layers = model.patches.flatMap((patch) =>
    patch.sections
      .filter((s) => includesLayer(view, s))
      .map((section) => ({
        patch,
        section,
        positions: patch.positions,
        indices: section.indices,
      })),
  )
  const hit = triangleAt(camera, layers, x, y)
  if (!hit)
    throw new Refusal('no_surface', 'There is no surface at this pixel. Choose another point.', 'unavailable')
  const { layer, face, depth } = hit
  return {
    view,
    point: modelPoint(model.info, layer.patch, layer.section, face, placeAt(camera, x, y, depth)),
  }
}
