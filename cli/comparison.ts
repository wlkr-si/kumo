import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type Drawing, svg } from '../core/drawing.ts'
import { Refusal } from '../core/recording.ts'
import { drawMarks } from './draw.ts'
import { exists, fileRefusal, requireOutputFolder, save } from './files.ts'
import { png } from './view.ts'

type Comparison = { drawing: Drawing; raster: Parameters<typeof png>[0] }

export async function outputComparison(picture: Comparison | null, out?: string | false) {
  if (!picture || out === false) return
  const { raster, drawing } = picture
  drawing.backdrop = { data: png(raster), type: 'image/png', turn: 0 }
  if (out && extname(out).toLowerCase() === '.svg') {
    try {
      await save(out, svg(drawing))
    } catch (e) {
      throw fileRefusal(e, 'output')
    }
    return
  }
  return (await drawMarks(drawing, out)).jpeg
}

export async function comparisonArgs(argv: string[], command: 'overlap' | 'revisit') {
  const pair = command === 'overlap'
  const help = `Use ./kumo ${command} ${pair ? 'FROM TO' : 'WALK'} [NEW.png|NEW.svg] [--view ID] [--json]. See docs/align.md.`
  const parse = () =>
    parseArgs({
      args: argv,
      allowPositionals: true,
      options: { view: { type: 'string' }, json: { type: 'boolean' } },
    })
  let args: ReturnType<typeof parse>
  try {
    args = parse()
  } catch {
    throw new Refusal('invalid_argument', help, 'request')
  }
  const { values, positionals } = args
  const count = pair ? 2 : 1
  const path = positionals[count]
  if (
    positionals.length < count ||
    positionals.length > count + 1 ||
    (path !== undefined && !/\.(svg|png)$/i.test(path))
  )
    throw new Refusal('invalid_argument', help, 'request')
  const out = path ? resolve(path) : false
  if (out) {
    if (await exists(out))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(out)
  }
  return { values, positionals, out } as const
}
