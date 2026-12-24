import { parseArgs } from 'node:util'
import {
  type Alignment,
  alignRecordings,
  inPlace,
  readForAlignment,
  requirePlaced,
  requireUncircular,
} from '../core/align.ts'
import type { mapSpace, Stale } from '../core/places.ts'
import { Refusal } from '../core/recording.ts'
import { withScan } from './files.ts'
import { places } from './places.ts'

const help =
  'Use ./kumo places align PLACE RECORDING --to RECORDING [--save [--dry-run] [--mapping ID]]. See docs/align.md.'
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

type History = { recordings: Parameters<typeof requireUncircular>[2] }
type Linked = {
  recordingId: string
  file: { path: string; present: boolean; reason?: string }
  recorded: { poses: boolean }
  space: ReturnType<typeof mapSpace> & { stale?: Stale }
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        to: { type: 'string' },
        save: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        mapping: { type: 'string' },
      },
    })
  } catch (e) {
    throw invalid(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

async function linked(place: string, recording: string) {
  const found = (await places(['show', place, recording])) as unknown as Linked
  if (!found.recorded.poses)
    throw new Refusal(
      'no_recording_frame',
      'This recording has no camera pose, so it has no coordinate frame to align. Scan the same place with a LiDAR iPhone and align that.',
      'unavailable',
      { recordingId: found.recordingId },
    )
  if (!found.file.present)
    throw new Refusal(
      'input_not_found',
      'Kumo cannot find the file of this recording. Link it again from where it is now with ./kumo places link PLACE RECORDING.',
      'request',
      { recordingId: found.recordingId, reason: found.file.reason },
    )
  return found
}

const read = (path: string) =>
  withScan(path, ({ opened, scan }) => readForAlignment(scan, opened.recordingId))

function save(
  place: string,
  path: string,
  found: Alignment,
  target: Linked['space'],
  values: ReturnType<typeof parse>['values'],
) {
  const placed = inPlace(found, target)
  const within = (name: string, value: number | null) => (value === null ? [] : [`--within-${name}=${value}`])
  return places([
    'map-space',
    place,
    path,
    `--matrix=${placed.transform.join()}`,
    `--pivot=${placed.pivot.join()}`,
    ...within('metres', placed.uncertaintyMetres),
    ...within('degrees', placed.uncertaintyDegrees),
    ...(target.known ? [`--against=${target.mapping}`] : []),
    '--by=inferred',
    `--evidence=${placed.evidence}`,
    ...(values.mapping ? [`--mapping=${values.mapping}`] : []),
    ...(values['dry-run'] ? ['--dry-run'] : []),
  ])
}

export async function align(argv: string[]) {
  const { values, positionals } = parse(argv)
  const [place, recording] = positionals
  if (positionals.length !== 2 || !values.to) throw invalid(help)
  if (!values.save && (values['dry-run'] || values.mapping))
    throw invalid('Give --dry-run and --mapping with --save. Without --save nothing is written.')
  const from = await linked(place, recording)
  const to = await linked(place, values.to)
  if (values.save) {
    requirePlaced(to.space)
    if (to.space.stale)
      throw new Refusal(
        'stale_alignment',
        `The recording to align to rests on ${to.space.stale.against}, which was corrected. Align that recording again first, then this one.`,
        'unavailable',
        { ...to.space.stale },
      )
    const { recordings } = (await places(['history', place])) as unknown as History
    requireUncircular(from.recordingId, to.recordingId, recordings)
  }
  const started = performance.now()
  const found = alignRecordings(await read(from.file.path), await read(to.file.path))
  const cost = {
    seconds: Number(((performance.now() - started) / 1000).toFixed(1)),
    peakMemoryMB: Math.round(process.resourceUsage().maxRSS / 1024),
  }
  const saved = values.save ? await save(place, from.file.path, found, to.space, values) : null
  return { ...found, cost, saved }
}
