import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { answerSize, reopenSize, type SizeAnswer } from '../core/answer.ts'
import type { Scan } from '../core/capture.ts'
import { type OpenedScan, Refusal, sampleReference } from '../core/recording.ts'
import { type Along, axes, type PickAt } from '../core/size.ts'
import { uprightTurn } from '../core/upright.ts'
import { drawPicture } from './draw.ts'
import { exists, readReference, requireOutputFolder, withScan } from './files.ts'

const help =
  'Use ./kumo size SCAN --a frame,x,y --b frame,x,y [--along line|up|level] [--fit METRES] [--picture NEW.png], or --ref JSON_OR_FILE in place of the picks.'

function refuse(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (['--a', '--b', '--fit'].includes(argv[i]) && next !== undefined && /^-(\d|\.)/.test(next)) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  try {
    return parseArgs({
      args: joined,
      allowPositionals: true,
      options: {
        a: { type: 'string', multiple: true },
        b: { type: 'string', multiple: true },
        along: { type: 'string' },
        fit: { type: 'string' },
        picture: { type: 'string' },
        ref: { type: 'string' },
      },
    })
  } catch (e) {
    return refuse(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

function pick(text: string, option: string): PickAt {
  const match = /^(-?\d+),(-?\d+),(-?\d+)$/.exec(text.trim())
  if (!match) refuse(`Give ${option} as frame,x,y in whole numbers, not "${text}".`)
  const [frame, x, y] = match.slice(1).map(Number)
  return { frame, x, y }
}

async function evidence(path: string, out: string, opened: OpenedScan, scan: Scan, result: SizeAnswer) {
  const shown = result.picks.flatMap(({ a, b }, i) => {
    const marks = [
      { ...a, name: 'A' },
      { ...b, name: 'B' },
    ]
    return [...new Set(marks.map((m) => m.frame))].map((index) => ({
      pair: i + 1,
      index,
      here: marks.filter((m) => m.frame === index),
    }))
  })
  const frames = shown.map(({ pair, index, here }) => {
    const f = scan.frames[index]
    const [a, b] = here
    const panel = {
      offset: f.offset + 9 * f.width * f.height,
      bytes: f.jpegBytes,
      turn: uprightTurn(scan, index),
      label: `${result.picks.length > 1 ? `pick ${pair} · ` : ''}frame ${index} · ${f.time.toFixed(2)} s`,
      points: here.map(({ x, y, name }) => ({ x, y, name })),
      lines: b ? [[a.x, a.y, b.x, b.y] as [number, number, number, number]] : [],
    }
    const { recordingId, sampleId } = sampleReference(opened, 'image', index)
    const reference = {
      recordingId,
      sampleId,
      frame: index,
      time: f.time,
      region: null,
      points: here.map(({ stored: [x, y], name }) => ({ x, y, name })),
    }
    return { panel, reference }
  })
  const { width, height } = await drawPicture({
    input: path,
    out,
    columns: Math.min(2, frames.length),
    panelWidth: frames.length > 1 ? 900 : 1200,
    panels: frames.map((f) => f.panel),
  })
  return { path: out, width, height, references: frames.map((f) => f.reference) }
}

export async function size(argv: string[]) {
  const { values, positionals } = parse(argv)
  if (positionals.length !== 1) refuse(help)
  const a = (values.a ?? []).map((v) => pick(v, '--a')),
    b = (values.b ?? []).map((v) => pick(v, '--b'))
  const { ref } = values
  if (ref !== undefined && (a.length || b.length || values.along !== undefined || values.fit !== undefined))
    refuse('Use --ref without --a, --b, --along or --fit.')
  if (ref === undefined && (!a.length || a.length !== b.length))
    refuse(`Give matching --a and --b picks. Got ${a.length} --a and ${b.length} --b.`)
  const along = (values.along ?? 'line') as Along
  if (!axes.includes(along)) refuse(`Choose --along ${axes.join(', ')}.`)
  let fit: number | undefined
  if (values.fit !== undefined) {
    fit = Number(values.fit)
    if (!/^(\d+(\.\d*)?|\.\d+)$/.test(values.fit) || !Number.isFinite(fit) || fit <= 0)
      refuse(`Give --fit as a positive number of metres, not "${values.fit}".`)
  }
  const out = values.picture
  if (out !== undefined) {
    if (extname(out).toLowerCase() !== '.png') refuse('Choose a new .png path for --picture.')
    if (await exists(out))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(out)
  }
  const saved = ref === undefined ? undefined : await readReference(ref, 'a size reference')
  return withScan(positionals[0], async ({ path, opened, scan }) => {
    const result =
      ref === undefined
        ? await answerSize(opened, scan, { a, b, along, fit })
        : await reopenSize(opened, scan, saved)
    const picture = out === undefined ? undefined : await evidence(path, resolve(out), opened, scan, result)
    return { ...result, picture }
  })
}
