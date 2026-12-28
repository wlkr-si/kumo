import { lookAt } from './camera.ts'
import type { XYZ } from './capture.ts'
import type { TextureSource } from './detailmap.ts'
import type { DetailInfo } from './detailmodel.ts'
import { toUpright, type Pixel } from './upright.ts'
import { Refusal } from './recording.ts'

export const detailSurfaces = ['nearby', 'all'] as const
export type DetailSurfaces = (typeof detailSurfaces)[number]
export type DetailView = { eye: XYZ; target: XYZ; fov: number; surfaces?: DetailSurfaces }
export function checkSurfaces(scope: string | undefined, requested?: string) {
  if (requested !== undefined && (scope !== 'room' || (requested !== 'all' && requested !== 'nearby')))
    throw new Refusal(
      'bad_surfaces',
      'For a room choose nearby or all surfaces. Omit surfaces for a close-up.',
      'request',
    )
}

export function surfacesFor(info: DetailInfo, requested?: string): DetailSurfaces | undefined {
  checkSurfaces(info.scope, requested)
  const context = 'context' in info ? info.context : null
  if (!context) return undefined
  return context.nearby && requested !== 'all' ? 'nearby' : 'all'
}

export const detailLens = { width: 1120, height: 840, near: 0.05, far: 100 }
export function detailProjection(view: DetailView) {
  return lookAt(view?.eye, view?.target, { ...detailLens, fov: view?.fov })
}

type Counts = { least: number; most: number; conflicts: number }

export type DetailPick = {
  recordingId: string
  position: XYZ
  observations: Counts & { recorded?: Counts; adjusted?: Counts }
  photo: { frame: number; time: number; pixel: Pixel; size: Pixel; adjustedPose?: true } | null
}

export function photoPosition(source: TextureSource, [x, y, z]: XYZ): Pixel {
  const {
    pose: m,
    intrinsics: [fx, fy, cx, cy],
  } = source
  const dx = x - m[12],
    dy = y - m[13],
    dz = z - m[14]
  const depth = -(m[8] * dx + m[9] * dy + m[10] * dz)
  return [
    cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / depth,
    cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / depth,
  ]
}

export function detailPick(
  info: Pick<DetailInfo, 'recordingId'>,
  position: XYZ,
  source: TextureSource | null,
  seen: number[],
  conflicts: number[],
  adjusted?: { seen: number[]; conflicts: number[] },
): DetailPick {
  const counts = (a: number[], b: number[]) => ({
    least: Math.min(...a),
    most: Math.max(...a),
    conflicts: Math.max(...b),
  })
  const result: DetailPick = {
    recordingId: info.recordingId,
    position,
    observations: counts(seen, conflicts),
    photo: null,
  }
  if (adjusted) {
    result.observations.adjusted = counts(adjusted.seen, adjusted.conflicts)
    result.observations.recorded = counts(
      seen.map((value, i) => value - adjusted.seen[i]),
      conflicts.map((value, i) => value - adjusted.conflicts[i]),
    )
  }
  if (source) {
    const { frame, time, turn, imageWidth: w, imageHeight: h } = source
    const [x, y] = toUpright(source, turn, photoPosition(source, position))
    const size: Pixel = turn % 180 ? [h, w] : [w, h]
    if (x >= 0 && y >= 0 && x < size[0] && y < size[1])
      result.photo = {
        frame,
        time,
        ...(source.recordedPose ? { adjustedPose: true } : {}),
        pixel: [Math.min(size[0] - 1, Math.round(x)), Math.min(size[1] - 1, Math.round(y))],
        size,
      }
  }
  return result
}
