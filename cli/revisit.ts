import { photo, type Scan } from '../core/capture.ts'
import { drawReturn, type Exposure } from '../core/drawrevisit.ts'
import { Refusal } from '../core/recording.ts'
import { chooseReturn, readReturns } from '../core/revisit.ts'
import { checkInterval, returnSummary } from '../core/shift.ts'
import { uprightTurn } from '../core/upright.ts'
import { comparisonArgs, outputComparison } from './comparison.ts'
import { readPhotograph } from './draw.ts'
import { withScan } from './files.ts'
import { requireCurrent } from './home.ts'

async function pictures(scan: Scan, first: number, second: number): Promise<[Exposure, Exposure]> {
  const read = async (index: number) => {
    const frame = scan.frames[index]
    const picture = await readPhotograph(await photo(scan, frame))
    return { frame, picture, turn: uprightTurn(scan, index) }
  }
  return [await read(first), await read(second)]
}

export async function renderRevisit(room: string, id?: string, out?: string | false) {
  return withScan(room, async (file) => {
    const {
      scan,
      opened: { recordingId },
    } = file
    const report = chooseReturn(await readReturns(scan), id)
    const { view } = report
    if (out && !view)
      throw new Refusal('no_return_view', report.say, 'unavailable', { recordingId, ...report })
    const interval = view?.disagreement ? await checkInterval(scan, view) : undefined
    const move = interval?.possibleShift
    const picture =
      out !== false && view
        ? drawReturn(
            view,
            await pictures(scan, view.earlier.frame, view.later.frame),
            interval,
            move ? await pictures(scan, move.from, move.to) : undefined,
          )
        : null
    const sample = (frame: number) => ({
      frame,
      time: scan.frames[frame].time,
      sampleId: `${recordingId}/image/${frame}`,
    })
    const frames = view ? [view.earlier.frame, view.later.frame] : []
    if (move) frames.push(move.from, move.to, move.check.from, move.check.to)
    await requireCurrent(file)
    const jpeg = await outputComparison(picture, out)
    return {
      recordingId,
      ...report,
      interval,
      say: returnSummary(report.say, interval),
      samples: frames.map(sample),
      markers: picture?.markers,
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
  process.stdout.write([result.say, ...lines, ...(out ? [out] : []), ''].join('\n'))
}
