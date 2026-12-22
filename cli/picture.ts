import { lstat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { planPicture, type PictureOptions } from '../core/picture.ts'
import { Refusal } from '../core/select.ts'
import { drawPicture } from './draw.ts'
import { fileRefusal, readReference, requireOutputFolder, withScan } from './files.ts'

export async function picture(argv: string[]) {
  let args: ReturnType<typeof parsePicture>
  try {
    args = parsePicture(argv)
  } catch (e) {
    throw new Refusal('invalid_argument', (e as Error).message, 'request')
  }
  const {
    positionals: [input, output],
    values: { ref, ...options },
    tokens,
  } = args
  if (args.positionals.length !== 2 || extname(output).toLowerCase() !== '.png')
    throw new Refusal('invalid_argument', 'Give a KUMO/1 scan and a new .png output path.', 'request')
  const flags = tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []))
  if (new Set(flags).size !== flags.length || (ref !== undefined && flags.length !== 1))
    throw new Refusal('invalid_argument', 'Give each option once and use --ref on its own.', 'request')
  const out = resolve(output)
  const existing = await lstat(out).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw fileRefusal(e, 'output')
  })
  if (existing) throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(out)
  const saved = ref === undefined ? undefined : await readReference(ref, 'a picture reference')
  return renderPicture(input, options, out, saved)
}

export function renderPicture(input: string, options: PictureOptions, out?: string, saved?: unknown) {
  return withScan(input, async ({ path, opened }) => {
    const { panelWidth, panel, result } = planPicture(opened, options, saved)
    const { width, height, jpeg } = await drawPicture({
      input: path,
      out,
      columns: 1,
      panelWidth,
      panels: [panel],
    })
    return { path: out, jpeg, ...result, width, height }
  })
}

function parsePicture(argv: string[]) {
  const numeric = new Set(['--frame', '--time', '--box', '--zoom', '--a', '--b'])
  const args: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--') {
      args.push(...argv.slice(i))
      break
    }
    const next = argv[i + 1]
    if (numeric.has(flag) && next !== undefined && /^-(?:\d|\.\d)/.test(next)) {
      args.push(`${flag}=${next}`)
      i++
    } else args.push(flag)
  }
  return parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      frame: { type: 'string' },
      time: { type: 'string' },
      box: { type: 'string' },
      zoom: { type: 'string' },
      a: { type: 'string' },
      b: { type: 'string' },
      grid: { type: 'boolean' },
      ref: { type: 'string' },
    },
  })
}
