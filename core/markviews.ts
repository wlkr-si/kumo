import type { Scan } from './capture.ts'
import { limits, ratedDepth, sensorConfidence } from './depthcheck.ts'
import { connectedFrames, type DetailSurface } from './detail.ts'
import { closest } from './holdout.ts'
import { depthPhoto } from './homeframe.ts'
import { uprightTurn } from './upright.ts'
import { cameraPose } from './walkframes.ts'

type Reading = NonNullable<ReturnType<typeof closest>>
type Reference = NonNullable<DetailSurface['reference']>

export function markReading(scan: Scan, recordingId: string, depth: number, r: Reading, level?: number) {
  if (level !== 1 && level !== 2) throw new Error('Missing sensor level for a source depth.')
  const confidence = sensorConfidence(level)
  const f = scan.frames[r.frame]
  const turn = uprightTurn(scan, r.frame)
  const [fx, fy] = f.intrinsics
  const photo = depthPhoto(
    recordingId,
    { ...f, index: r.frame, turn },
    r.pixel,
    Math.sqrt(fx * fy) / r.depthMetres,
  )
  return {
    ...r,
    id: `${recordingId}/depth/${r.frame}/${r.pixel.join(',')}`,
    level,
    confidence,
    differenceMetres: r.projectedDepthMetres - depth,
    ...photo,
  }
}

export async function crossCheck(
  scan: Scan,
  recordingId: string,
  at: number,
  { reserved, camera, column, row }: Reference,
  depths: { sensor: number; home: number | null; detail: number | null },
) {
  const seconds = 4
  const limit = 12
  const { first, last } = connectedFrames(scan, at, seconds)
  const elapsed = (i: number) => Math.abs(scan.frames[i].time - scan.frames[at].time)
  const candidates = [...reserved]
    .filter((i) => i !== at && i >= first && i <= last)
    .sort((a, b) => elapsed(a) - elapsed(b) || a - b)
  const frames = candidates.slice(0, limit)
  const samples: (ReturnType<typeof markReading> & { baselineMetres: number })[] = []
  const noSampleFrames: number[] = []
  for (const index of frames) {
    const { view, step, levels } = await ratedDepth(scan, index, true)
    view.pose = cameraPose(view.pose)
    const hit = closest(view, camera, column, row, step, scan.frames[index].time)
    if (!hit) {
      noSampleFrames.push(index)
      continue
    }
    const level = levels[(hit.pixel[1] * view.width + hit.pixel[0]) / step]
    const baselineMetres = Math.hypot(
      view.pose[12] - camera.pose[12],
      view.pose[13] - camera.pose[13],
      view.pose[14] - camera.pose[14],
    )
    samples.push({ ...markReading(scan, recordingId, depths.sensor, hit, level), baselineMetres })
  }
  const matches = (depth: number | null) =>
    depth === null || !samples.length
      ? null
      : samples.filter((s) => Math.abs(s.projectedDepthMetres - depth) <= limits.closeMetres).length
  return {
    seconds,
    limit,
    available: candidates.length,
    frames,
    noSampleFrames,
    samples,
    within3cm: { home: matches(depths.home), detail: matches(depths.detail), sensor: matches(depths.sensor) },
    note: 'Other reserved views only. Each projects its nearest reliable reading within 1.5 grid cells of the mark. The views share tracking and may see different surfaces. A null count means there is no depth to compare.',
  }
}
