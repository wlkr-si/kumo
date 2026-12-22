import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { answerSize, reopenSize, type SizeAnswer, type SizeRequest } from '../core/answer.ts'
import type { Scan } from '../core/capture.ts'
import { type OpenedScan, Refusal, sampleReference } from '../core/recording.ts'
import { type Along, axes, type PickAt } from '../core/size.ts'
import type { PictureBox, PicturePanel } from '../core/picture.ts'
import { uprightSize, uprightTurn } from '../core/upright.ts'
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

async function evidence(
  path: string,
  out: string | undefined,
  opened: OpenedScan,
  scan: Scan,
  result: SizeAnswer,
) {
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
    const label = (marks: typeof here) =>
      `${pair} · f${index} · ${marks.map(({ name, x, y }) => `${name} ${x},${y}`).join(' ')}`
    const panel = {
      offset: f.offset + 9 * f.width * f.height,
      bytes: f.jpegBytes,
      turn: uprightTurn(scan, index),
      label: label(here),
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
    const [width, height] = uprightSize(f, panel.turn)
    const w = Math.max(1, Math.round(width / 4))
    const h = Math.max(1, Math.round(height / 4))
    const closeups: PicturePanel[] = here.map((mark) => {
      const { x, y, name } = mark
      const left = Math.max(0, Math.min(width - w, x - Math.floor(w / 2)))
      const top = Math.max(0, Math.min(height - h, y - Math.floor(h / 2)))
      const crop: PictureBox = [left, top, w, h]
      return {
        ...panel,
        crop,
        points: [{ x, y, name }],
        lines: [],
        label: label([mark]),
      }
    })
    return { panel, closeups, reference, aspect: height / width }
  })
  const combined = frames.every(({ closeups }) => closeups.length === 2)
  const group = combined ? 3 : 2
  const panels = frames.flatMap(({ panel, closeups }) =>
    combined || closeups.length === 1 ? [panel, ...closeups] : closeups,
  )
  const aspect = Math.max(...frames.map((frame) => frame.aspect))
  const groupsPerRow = Math.max(1, Math.round(Math.sqrt(panels.length * aspect) / group))
  const columns = Math.min(panels.length, group * groupsPerRow)
  const rows = Math.ceil(panels.length / columns)
  const { width, height, jpeg } = await drawPicture({
    input: path,
    out,
    columns,
    panelWidth: Math.max(200, Math.min(500, Math.floor(1500 / Math.max(columns, rows * aspect)))),
    panels,
  })
  return { path: out, jpeg, width, height, references: frames.map((f) => f.reference) }
}

export async function size(argv: string[]) {
  const { values, positionals } = parse(argv)
  if (positionals.length !== 1) refuse(help)
  const a = (values.a ?? []).map((v) => pick(v, '--a')),
    b = (values.b ?? []).map((v) => pick(v, '--b'))
  const { ref } = values
  if (ref !== undefined && (a.length || b.length || values.along !== undefined || values.fit !== undefined))
    refuse('Use --ref without --a, --b, --along or --fit.')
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
  return renderSize(
    positionals[0],
    ref === undefined ? { a, b, along, fit } : { saved },
    out === undefined ? false : resolve(out),
  )
}

export function renderSize(input: string, request: SizeRequest | { saved: unknown }, out?: string | false) {
  if (!('saved' in request) && (!request.a.length || request.a.length !== request.b.length))
    refuse(`Give matching --a and --b picks. Got ${request.a.length} --a and ${request.b.length} --b.`)
  return withScan(input, async ({ path, opened, scan }) => {
    const result =
      'saved' in request
        ? await reopenSize(opened, scan, request.saved)
        : await answerSize(opened, scan, request)
    const picture = out === false ? undefined : await evidence(path, out, opened, scan, result)
    return { ...result, picture }
  })
}
