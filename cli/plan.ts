import { type FileHandle, open } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { briefPlan, spoken } from '../core/brief.ts'
import { type Drawing, svg } from '../core/drawing.ts'
import { answerPlan, type PlanAnswer } from '../core/drawplan.ts'
import { landmarks } from '../core/landmark.ts'
import { preparePlan, unscaled } from '../core/plan.ts'
import { openRecording, Refusal } from '../core/recording.ts'
import { drawMarks } from './draw.ts'
import {
  exists,
  fileRefusal,
  fileSource,
  readReference,
  requireOutputFolder,
  save,
  type ScanFile,
  withScan,
} from './files.ts'
import { keepPlan, planKey, readPlan } from './homecache.ts'
import { requireCurrent, scanIdleMs } from './kept.ts'
import { resolveInput } from './rooms.ts'

const help = 'Use ./kumo plan ROOM [NEW.svg|NEW.png] [--ref JSON_OR_FILE] [--json].'

function refuse(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: { ref: { type: 'string' }, json: { type: 'boolean' } },
    })
  } catch (e) {
    return refuse(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

async function explain(input: string, refusal: Refusal) {
  let file: FileHandle
  try {
    file = await open(await resolveInput(input), 'r')
  } catch {
    return refusal
  }
  try {
    const source = fileSource(file, (await file.stat()).size)
    const opened = await openRecording(source, { video: true, continuous: true })
    return 'video' in opened ? unscaled(opened) : refusal
  } catch {
    return refusal
  } finally {
    await file.close()
  }
}

async function write(drawing: Drawing, out: string | undefined) {
  if (out === undefined || extname(out).toLowerCase() === '.png') return (await drawMarks(drawing, out)).jpeg
  try {
    await save(out, svg(drawing))
  } catch (e) {
    throw fileRefusal(e, 'output')
  }
}

async function drawingFor(file: ScanFile, reference?: unknown, withPoints = false) {
  let points: Awaited<ReturnType<typeof landmarks>> | undefined
  const answer = await answerPlan(file.opened, file.scan, reference, async (opened, scan) => {
    const { key } = await planKey(file)
    const kept = await readPlan(key, opened.recordingId)
    const ready = kept ?? (await preparePlan(opened, scan, scanIdleMs() ? 'shared' : 'once'))
    if (withPoints) points = kept?.points ?? (await landmarks(ready.plan, scan, ready.things))
    if (!kept || (points && !kept.points)) {
      await requireCurrent(file)
      await keepPlan(key, { ...ready, points })
    }
    return ready.plan
  })
  await requireCurrent(file)
  return { ...answer, points }
}

export async function renderPlan(input: string, saved?: unknown, out?: string | false) {
  try {
    return await withScan(input, async (file) => {
      const { result, drawing } = await drawingFor(file, saved)
      if (out === false) return { ...result, jpeg: undefined, path: undefined }
      return { ...result, jpeg: await write(drawing, out), path: out }
    })
  } catch (e) {
    if (e instanceof Refusal && e.issue.code === 'unsupported_format') throw await explain(input, e)
    throw e
  }
}

export function renderBrief(input: string) {
  return withScan(input, async (file) => {
    const { result, drawing, points } = await drawingFor(file, undefined, true)
    return { jpeg: await write(drawing, undefined), brief: await briefPlan(result, file.scan, points) }
  })
}

function summary({ measurements, walls, issues, path }: PlanAnswer & { path?: string }) {
  const wide = Math.max(0, ...measurements.map((m) => m.id.length))
  return [
    ...(path ? [path, ''] : []),
    ...measurements.map((m) => {
      const { words, size, range } = spoken(m)
      return `${m.id.padEnd(wide)}  ${words.padEnd(8)} ${size} m  (${range ?? `seen ${m.metres.toFixed(2)}`})`
    }),
    '',
    ...walls.map(({ id, from, to }) => {
      const end = (e: typeof from) =>
        e.is === 'corner' || e.is === 'crossing' ? [e.is, 'with', e.with ?? 'another wall'].join(' ') : e.is
      return `${id}: ${end(from)} to ${end(to)}`
    }),
    ...issues.map((issue) => `${issue.code}: ${issue.message}`),
    '',
  ].join('\n')
}

export async function plan(argv: string[]) {
  const { values, positionals } = parse(argv)
  const [input, output] = positionals
  if (positionals.length < 1 || positionals.length > 2) refuse(help)
  if (output !== undefined) {
    if (!['.svg', '.png'].includes(extname(output).toLowerCase()))
      refuse(`Choose a new .svg or .png path. ${help}`)
    if (await exists(output))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(output)
  }
  const saved = values.ref === undefined ? undefined : await readReference(values.ref, 'a plan reference')
  const { jpeg: _, ...result } = await renderPlan(
    input,
    saved,
    output === undefined ? false : resolve(output),
  )
  if (values.json) return result
  process.stdout.write(summary(result))
}
