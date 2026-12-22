import { lstat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Refusal } from '../core/select.ts'
import { planSheet, type SheetOptions } from '../core/sheet.ts'
import { drawPicture } from './draw.ts'
import { fileRefusal, requireOutputFolder, withScan } from './files.ts'

const help = 'Use ./kumo sheet SCAN NEW.png [--from S] [--to S] [--count 40] [--page N].'

function parseSheet(argv: string[]) {
  const numeric = new Set(['--from', '--to', '--count', '--page'])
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
      from: { type: 'string' },
      to: { type: 'string' },
      count: { type: 'string' },
      page: { type: 'string' },
    },
  })
}

export async function sheet(argv: string[]) {
  let args: ReturnType<typeof parseSheet>
  try {
    args = parseSheet(argv)
  } catch (e) {
    throw new Refusal(
      'invalid_argument',
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
      'request',
    )
  }
  const {
    positionals: [input, output],
    values,
    tokens,
  } = args
  if (args.positionals.length !== 2 || extname(output).toLowerCase() !== '.png')
    throw new Refusal('invalid_argument', `Give a KUMO/1 scan and a new .png output path. ${help}`, 'request')
  const flags = tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []))
  if (new Set(flags).size !== flags.length)
    throw new Refusal('invalid_argument', `Give each option once. ${help}`, 'request')
  const out = resolve(output)
  const existing = await lstat(out).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw fileRefusal(e, 'output')
  })
  if (existing) throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(out)
  return renderSheet(input, values, out)
}

export function renderSheet(input: string, values: SheetOptions, out?: string) {
  return withScan(input, async ({ path, opened }) => {
    const { spec, result } = planSheet(opened, values)
    const { width, height, jpeg } = await drawPicture({ input: path, out, ...spec })
    return { path: out, jpeg, width, height, ...result }
  })
}
