import { parseArgs } from 'node:util'
import { findAngles } from '../core/angles.ts'
import { photo } from '../core/capture.ts'
import { detailAnchor } from '../core/detail.ts'
import { drawAngles } from '../core/drawangles.ts'
import { Refusal } from '../core/recording.ts'
import type { PickAt } from '../core/size.ts'
import { comparisonPath, outputComparison } from './comparison.ts'
import { readPhotograph } from './draw.ts'
import { type ScanFile, withScan } from './files.ts'
import { compareScanFiles, requireCurrent } from './home.ts'

const source = ({ scan, opened }: ScanFile) => ({ scan, recordingId: opened.recordingId })

export async function renderAngles(room: string, pixel: PickAt, inRoom?: string, out?: string | false) {
  return withScan(room, async (a) => {
    async function search(b?: ScanFile) {
      if (b) await detailAnchor(a.scan, pixel)
      const compared = b ? await compareScanFiles(a, b, 'any') : null
      const result = await findAngles(
        source(a),
        pixel,
        compared && b ? { target: source(b), found: compared.found } : undefined,
      )
      const picture =
        out === false
          ? null
          : await drawAngles(result, async (p) => {
              const { scan } = b && b.opened.recordingId === p.recordingId ? b : a
              return readPhotograph(await photo(scan, scan.frames[p.pixel.frame]))
            })
      await requireCurrent(a)
      if (b) await requireCurrent(b)
      const jpeg = await outputComparison(picture, out)
      return { jpeg, result: { ...result, alignmentReused: compared?.reused, path: out || undefined } }
    }
    return inRoom === undefined ? search() : withScan(inRoom, search)
  })
}

const help =
  'Use ./kumo angles ROOM [NEW.png|NEW.svg] --pixel FRAME,X,Y [--in ROOM] [--json]. See docs/detail.md.'
function invalid(): never {
  throw new Refusal('invalid_argument', help, 'request')
}
function parse(argv: string[]) {
  const args: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--pixel' && /^-\d/.test(argv[i + 1] ?? '')) args.push(`--pixel=${argv[++i]}`)
    else args.push(argv[i])
  }
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: { pixel: { type: 'string' }, in: { type: 'string' }, json: { type: 'boolean' } },
    })
  } catch {
    return invalid()
  }
}

export async function angles(argv: string[]) {
  const { values: v, positionals } = parse(argv)
  const [room, path] = positionals
  const tuple = v.pixel?.split(',')
  if (
    !room ||
    positionals.length > 2 ||
    !tuple ||
    tuple.length !== 3 ||
    tuple.some((q) => !q.trim()) ||
    (v.in !== undefined && !v.in.trim()) ||
    path === ''
  )
    invalid()
  const [frame, x, y] = tuple.map(Number)
  const { result } = await renderAngles(room, { frame, x, y }, v.in, await comparisonPath(path))
  if (v.json) return result
  const lines = result.views.map(
    ({ pixel: p, time, scale, tentative }) =>
      `  Frame ${p.frame} · ${time.toFixed(1)} s · pixel ${p.x},${p.y} · ${scale.toFixed(2)}× scale${tentative ? ' · check the match' : ''}`,
  )
  process.stdout.write([...lines, ...result.notes, ...(path ? [path] : []), ''].join('\n'))
}
