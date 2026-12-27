import { photo, type Scan } from '../core/capture.ts'
import { drawReturn, drawStep, type Exposure } from '../core/drawrevisit.ts'
import { Refusal } from '../core/recording.ts'
import { chooseReturn, readReturns } from '../core/revisit.ts'
import { checkInterval, returnSummary } from '../core/shift.ts'
import { uprightTurn } from '../core/upright.ts'
import { cameraPose, depthFrame } from '../core/walkframes.ts'
import { comparisonArgs, outputComparison } from './comparison.ts'
import { readPhotograph } from './draw.ts'
import { withScan } from './files.ts'
import { requireCurrent } from './home.ts'

async function exposure(scan: Scan, index: number): Promise<Exposure> {
  const frame = scan.frames[index]
  const picture = await readPhotograph(await photo(scan, frame))
  return { frame, picture, turn: uprightTurn(scan, index) }
}

async function pictures(scan: Scan, first: number, second: number): Promise<[Exposure, Exposure]> {
  return [await exposure(scan, first), await exposure(scan, second)]
}

async function checkedPhotos(scan: Scan, first: number, second: number) {
  const read = async (frame: number) => {
    const { rgba: _, ...sample } = await depthFrame(scan, frame, { held: true })
    return { ...(await exposure(scan, frame)), sample: { ...sample, pose: cameraPose(sample.pose) } }
  }
  return [await read(first), await read(second)] as const
}

export async function renderRevisit(room: string, id?: string, out?: string | false) {
  return withScan(room, async (file) => {
    const {
      scan,
      opened: { recordingId },
    } = file
    const report = chooseReturn(await readReturns(scan), id)
    const { view, step, points } = report
    if (out && !view && !step)
      throw new Refusal('no_return_view', report.say, 'unavailable', { recordingId, ...report })
    const interval = view?.disagreement ? await checkInterval(scan, view) : undefined
    const move = interval?.possibleShift
    const comparison = async () => {
      if (out === false) return null
      if (step && points)
        return drawStep(
          step,
          points,
          await pictures(scan, step.from, step.to),
          await checkedPhotos(scan, step.check.from, step.check.to),
        )
      if (!view) return null
      return drawReturn(
        view,
        await pictures(scan, view.earlier.frame, view.later.frame),
        interval,
        move ? await pictures(scan, move.from, move.to) : undefined,
      )
    }
    const picture = await comparison()
    const sample = (frame: number) => ({
      frame,
      time: scan.frames[frame].time,
      sampleId: `${recordingId}/image/${frame}`,
    })
    const frames = view ? [view.earlier.frame, view.later.frame] : []
    const shift = step ?? move
    if (shift) frames.push(shift.from, shift.to, shift.check.from, shift.check.to)
    await requireCurrent(file)
    const jpeg = await outputComparison(picture, out)
    return {
      recordingId,
      ...report,
      interval,
      say: view ? returnSummary(report.say, interval) : report.say,
      samples: frames.map(sample),
      markers: picture?.markers,
      projection: picture && 'projection' in picture ? picture.projection : undefined,
      jpeg,
      path: out || undefined,
    }
  })
}

export async function revisit(argv: string[]) {
  const {
    values,
    positionals: [room],
    out,
  } = await comparisonArgs(argv, 'revisit')
  const { jpeg: _, ...result } = await renderRevisit(room, values.view, out)
  if (values.json) return result
  const lines = result.views.map(
    (v) => `  ${v.id}    frames ${v.earlier.frame} and ${v.later.frame}    ${v.patches} patches`,
  )
  for (const s of result.steps)
    lines.push(
      `  ${s.id}    frames ${s.from} and ${s.to}    possible ${(s.distanceMetres * 100).toFixed(1)} cm shift`,
    )
  process.stdout.write([result.say, ...lines, ...(out ? [out] : []), ''].join('\n'))
}
