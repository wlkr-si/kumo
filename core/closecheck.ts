import { difference, limits, patchConfidence } from './depthcheck.ts'
import { detailRequest, detailSurface } from './detail.ts'
import { patches } from './detailmap.ts'
import { detailInfo, detailSelection } from './detailmodel.ts'
import { crossCheck, markReading } from './markviews.ts'
import type { ModelCheck } from './modelcheck.ts'
import { Refusal } from './recording.ts'

type Patch = ModelCheck['result']['shown']['sample']['patch']
type Grid = Pick<ModelCheck['frame'], 'depth' | 'rendered' | 'camera'>

function compare(measured: number, home: number, detail: number) {
  const a = difference(measured, home)
  const b = difference(measured, detail)
  const within3cm = a === 4 ? (b === 4 ? 'both' : 'homeOnly') : b === 4 ? 'detailOnly' : 'neither'
  const separation = Number.isFinite(home) && Number.isFinite(detail) ? Math.abs(home - detail) : null
  const modelsAgree = separation !== null && separation <= limits.closeMetres
  const sharedMiss = modelsAgree && within3cm === 'neither'
  const largeSharedMiss = sharedMiss && (a === 2 || a === 5) && (b === 2 || b === 5)
  return { within3cm, separationMetres: separation, modelsAgree, sharedMiss, largeSharedMiss } as const
}

export function comparePatch({ depth, rendered, camera }: Grid, detail: Float32Array, patch: Patch) {
  const { left, top, width, height, column, row } = patch
  const i = row * camera.width + column
  const point = compare(depth[i], rendered[i], detail[i])
  const within3cm = { both: 0, homeOnly: 0, detailOnly: 0, neither: 0 }
  let modelsAgree = 0,
    sharedMiss = 0,
    largeSharedMiss = 0
  for (let y = top; y < top + height; y++) {
    for (let x = left; x < left + width; x++) {
      const k = y * camera.width + x
      if (!depth[k]) continue
      const hit = compare(depth[k], rendered[k], detail[k])
      within3cm[hit.within3cm]++
      if (hit.modelsAgree) modelsAgree++
      if (hit.sharedMiss) sharedMiss++
      if (hit.largeSharedMiss) largeSharedMiss++
    }
  }
  return { point, joint: { within3cm, modelsAgree, sharedMiss, largeSharedMiss } }
}

function verdict(point: ReturnType<typeof compare>, home: number | null, detail: number | null) {
  if (point.sharedMiss)
    return `The models agree within 3 cm. Both miss the recorded depth by over ${point.largeSharedMiss ? 8 : 3} cm. Check another angle.`
  if (home === null && detail === null)
    return 'Neither model has a surface at the mark. A gap cannot establish clearance.'
  if (point.within3cm === 'neither')
    return 'Neither model matches the recorded depth within 3 cm. Check another angle.'
  if (point.within3cm === 'homeOnly')
    return 'Only the home matches the recorded depth within 3 cm at the mark.'
  if (point.within3cm === 'detailOnly')
    return 'Only the close-up matches the recorded depth within 3 cm at the mark.'
  return 'Both models are within 3 cm of the recorded depth at the mark.'
}

export async function checkCloseUp({ scan, frame, result }: ModelCheck) {
  const { sample, recordingId } = result.shown
  try {
    if (!sample.measured)
      throw new Refusal(
        'no_check_depth',
        'No reliable depth at the mark. Choose a point with recorded depth.',
        'unavailable',
      )
    const { pixel } = sample.measured.buildDetail
    const model = await detailSurface(scan, detailRequest(pixel, 'detail', undefined, undefined, true))
    const selection = detailSelection(scan, model)
    const groups = patches(scan, model)
    const info = await detailInfo(scan, recordingId, model, groups, selection)
    const { anchor } = info
    if (
      !model.reference ||
      !anchor.patch ||
      !anchor.centreFrom ||
      anchor.level !== sample.measured.level ||
      anchor.depthId !== sample.measured.id ||
      anchor.depthMetres !== sample.measured.depthMetres ||
      anchor.patch.counts.checked !== sample.patch.counts.checked
    )
      throw new Refusal(
        'different_sample',
        'The close-up could not reproduce the same sensor sample. Select another point.',
        'unavailable',
      )
    const { sourceLevels } = model.reference
    const samples = anchor.centreFrom.map((r) =>
      markReading(scan, recordingId, anchor.depthMetres, r, sourceLevels.get(r.frame)),
    )
    const within3cm = samples.filter((s) => Math.abs(s.differenceMetres) <= limits.closeMetres).length
    const otherViews = {
      within3cm,
      nearerOver8cm: samples.filter((s) => s.differenceMetres < -limits.largeMetres).length,
      fartherOver8cm: samples.filter((s) => s.differenceMetres > limits.largeMetres).length,
      samples,
      note: 'These frames placed the crop and contributed to the reconstruction. The projected readings fall within 1.5 depth cells of the ring and may hit a different surface.',
    }
    const { point, joint } = comparePatch(frame, selection.rendered, sample.patch)
    const closeUp = {
      status: 'compared' as const,
      detailId: info.id,
      depthId: anchor.depthId,
      point: {
        ...point,
        sensorDepthMetres: anchor.depthMetres,
        confidence: sample.measured.confidence,
        homeDepthMetres: sample.modelDepthMetres,
        detailDepthMetres: anchor.check.depthMetres,
        summary: verdict(point, sample.modelDepthMetres, anchor.check.depthMetres),
      },
      patch: anchor.patch,
      patchByConfidence: patchConfidence(frame, selection.rendered, sample.patch),
      otherViews,
      crossCheck: await crossCheck(scan, recordingId, result.shown.frame, model.reference, {
        home: sample.modelDepthMetres,
        detail: anchor.check.depthMetres,
        sensor: anchor.depthMetres,
      }),
      joint,
      frames: info.frames,
      photos: info.sources.map((f) => f.frame),
      radiusMetres: info.radiusMetres,
    }
    return { closeUp, local: { info, geometry: model.geometry, groups } }
  } catch (error) {
    if (!(error instanceof Refusal) || error.issue.kind !== 'unavailable') throw error
    return { closeUp: { status: 'unavailable' as const, reason: error.issue }, local: null }
  }
}

export type CloseCheck = Awaited<ReturnType<typeof checkCloseUp>>
