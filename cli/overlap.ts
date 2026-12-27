import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { photo, type Scan } from '../core/capture.ts'
import { svg } from '../core/drawing.ts'
import { chooseOverlap, drawOverlap, type OverlapSource } from '../core/drawoverlap.ts'
import type { LocalView } from '../core/local.ts'
import { Refusal } from '../core/recording.ts'
import { uprightTurn } from '../core/upright.ts'
import { depthFrame, type DepthFrame } from '../core/walkframes.ts'
import { drawMarks, readPhotograph } from './draw.ts'
import { exists, fileRefusal, requireOutputFolder, save, type ScanFile, withScan } from './files.ts'
import { compareWalkFiles, requireCurrent } from './home.ts'
import { png } from './view.ts'

const help = 'Use ./kumo overlap FROM TO [NEW.png|NEW.svg] [--view ID] [--json]. See docs/align.md.'

async function source(scan: Scan, view: LocalView, key: 'from' | 'to'): Promise<OverlapSource> {
  const frames: DepthFrame[] = []
  for (const index of view[key].heldFrames) {
    const { rgba: _, ...frame } = await depthFrame(scan, index, { held: true })
    frames.push(frame)
  }
  const pictures = []
  for (const pair of view.pictures) {
    const sample = frames.find((s) => s.index === pair[key])
    if (!sample)
      throw new Refusal(
        'missing_view',
        'The comparison needs both held-out views. Run it again with the original files.',
        'unavailable',
      )
    const frame = scan.frames[sample.index]
    const picture = await readPhotograph(await photo(scan, frame))
    pictures.push({ sample, frame, picture, turn: uprightTurn(scan, sample.index) })
  }
  return { frames, pictures }
}

export async function renderOverlap(from: string, to: string, id?: string, out?: string | false) {
  return withScan(from, (a) =>
    withScan(to, async (b) => {
      const { found, reused } = await compareWalkFiles(a, b)
      const { view, ...details } = chooseOverlap(found, id)
      const at = (s: ScanFile, frame: number) => ({
        frame,
        time: s.scan.frames[frame].time,
        sampleId: `${s.opened.recordingId}/image/${frame}`,
      })
      const pairs = view.pictures.map((p) => ({ from: at(a, p.from), to: at(b, p.to) }))
      const picture =
        out === false
          ? null
          : drawOverlap(
              await source(a.scan, view, 'from'),
              await source(b.scan, view, 'to'),
              found.transform,
              view,
            )
      await Promise.all([requireCurrent(a), requireCurrent(b)])
      let jpeg: string | undefined
      if (picture) {
        const { raster, drawing } = picture
        drawing.backdrop = { data: png(raster), type: 'image/png', turn: 0 }
        if (out && extname(out).toLowerCase() === '.svg') {
          try {
            await save(out, svg(drawing))
          } catch (e) {
            throw fileRefusal(e, 'output')
          }
        } else jpeg = (await drawMarks(drawing, out || undefined)).jpeg
      }
      return {
        recordingId: found.from,
        ...details,
        pairs,
        reused,
        jpeg,
        path: out || undefined,
        ...(picture ? { projection: picture.projection, plan: picture.plan } : {}),
      }
    }),
  )
}

export async function overlap(argv: string[]) {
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
  if (
    positionals.length < 2 ||
    positionals.length > 3 ||
    (positionals[2] !== undefined && !/\.(svg|png)$/i.test(positionals[2]))
  )
    throw new Refusal('invalid_argument', help, 'request')
  const [from, to, path] = positionals
  const out = path ? resolve(path) : false
  if (out) {
    if (await exists(out))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(out)
  }
  const { jpeg: _, ...result } = await renderOverlap(from, to, values.view, out)
  if (values.json) return result
  const lines = result.local.views.map(
    (v) =>
      `  ${v.id}    frames ${v.pictures.map((p) => `${p.from} and ${p.to}`).join(', ')}    ${v.crossCheck.count} landmarks`,
  )
  process.stdout.write([result.say, ...lines, ...(out ? [out] : []), ''].join('\n'))
}
