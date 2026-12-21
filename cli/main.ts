import { mkdir, open, writeFile } from 'node:fs/promises'
import { join, resolve, extname } from 'node:path'
import { parseArgs } from 'node:util'
import {
  classes,
  metadata,
  observations,
  photo,
  requireValue,
  unproject,
  type Source,
} from '../core/capture.ts'
import { cloud, dimensions, glb, grouped, obj, ply, surface, type Box } from '../core/index.ts'

import { describeRecording, openRecording, operationAvailability, RecordingError } from '../core/recording.ts'
import { quality } from '../core/quality.ts'

const usage = [
  'kumo 0.1  /  metric Y-up geometry, JSON output',
  '  ./kumo describe FILE [--frame N]  Streams, issues and available operations (zero-based frame)',
  '  ./kumo inspect SCAN [filters]',
  '  ./kumo quality SCAN [--stride 4] [--confidence 1] [--near 0.12] [--far 5]',
  '  ./kumo points SCAN OUT.ply [filters]',
  '  ./kumo mesh SCAN OUT.glb|OUT.obj [--class wall] [--crop BOX]',
  '  ./kumo extract SCAN NEW_DIRECTORY [--frame N]',
  '  ./kumo measure SCAN --a frame,x,y --b frame,x,y [--known metres]',
  '  ./kumo blend SCAN NEW_DIRECTORY [--class floor] [--crop BOX]',
  '  ./kumo viewer',
  '  ./kumo sample NEW_FILE.kumo',
  '  Filters   --confidence 0|1|2  --near 0.12  --far 5  --voxel 0.02  --stride 1  --frame N',
  '            --crop xmin,ymin,zmin,xmax,ymax,zmax  (metres)  --limit 2500000',
  `  Classes   ${classes.join(' ')}`,
  '  Pixel coordinates are zero-based in the native depth grid. Output paths must be new.',
].join('\n')

const flags = [
  'confidence',
  'near',
  'far',
  'voxel',
  'frame',
  'stride',
  'class',
  'crop',
  'limit',
  'a',
  'b',
  'known',
]
const options = Object.fromEntries(flags.map((k) => [k, { type: 'string' as const }]))
const print = (data: unknown) => process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
const save = (file: string, data: string | Uint8Array) => writeFile(file, data, { flag: 'wx', mode: 0o600 })
function scalar(input: string | undefined, def: number) {
  if (input === undefined) return def
  requireValue(input.trim() !== '' && Number.isFinite(Number(input)), 'Expected a number.')
  return Number(input)
}
function list(input: string | undefined, len: number) {
  const parts = input?.split(',')
  requireValue(parts?.length === len, `Expected ${len} comma-separated numbers.`)
  return parts.map((v) => scalar(v, 0))
}

async function run() {
  const { values, positionals } = parseArgs({ options, allowPositionals: true })
  const [action, input, out] = positionals
  if (!action || action === 'help') {
    console.log(usage)
    return
  }
  const filters = ['near', 'far', 'confidence', 'voxel', 'frame', 'crop', 'stride', 'limit']
  const allowed: Record<string, string[]> = {
    describe: ['frame'],
    inspect: filters,
    quality: ['near', 'far', 'confidence', 'stride'],
    points: filters,
    mesh: ['class', 'crop'],
    extract: ['frame'],
    measure: ['a', 'b', 'known'],
  }
  requireValue(
    Object.hasOwn(allowed, action) &&
      input &&
      positionals.length === (['points', 'mesh', 'extract'].includes(action) ? 3 : 2),
    usage,
  )
  for (const key of Object.keys(values))
    requireValue(allowed[action].includes(key), `Unsupported option for ${action} --${key}`)
  const frame = values.frame !== undefined ? scalar(values.frame, 0) : undefined
  const crop = values.crop !== undefined ? (list(values.crop, 6) as Box) : undefined
  if (crop)
    requireValue(
      crop.slice(0, 3).every((v, i) => v < crop[i + 3]),
      'Crop minima must be less than maxima.',
    )
  const file = await open(input, 'r')
  try {
    const { size } = await file.stat()
    const source: Source = {
      size,
      bytes: async (offset, n) => {
        const buf = Buffer.alloc(n)
        let pos = 0
        while (pos < n) {
          const { bytesRead } = await file.read(buf, pos, n - pos, offset + pos)
          requireValue(bytesRead, 'Recording changed during read.')
          pos += bytesRead
        }
        return buf
      },
    }
    const { index, ...recording } = await openRecording(source)
    if (action === 'describe') {
      print(describeRecording(recording, frame))
      return
    }
    const scan = { ...index, source }
    const operations = operationAvailability(recording, frame)
    const meta = metadata(scan)
    if (action === 'quality') {
      print({
        ...meta,
        agreement: await quality(scan, {
          near: scalar(values.near, 0.12),
          far: scalar(values.far, 5),
          confidence: scalar(values.confidence, 1),
          pixelStep: scalar(values.stride, 4),
        }),
      })
      return
    }
    if (action === 'measure') {
      async function select(v: string | undefined) {
        const [id, x, y] = list(v, 3)
        const f = scan.frames[id]
        requireValue(
          f && [id, x, y].every(Number.isInteger) && x >= 0 && y >= 0 && x < f.width && y < f.height,
          'Outside depth grid.',
        )
        const { depth, confidence } = await observations(scan, f)
        const k = x + y * f.width,
          d = depth.getFloat32(4 * k, true)
        requireValue(d > 0 && Number.isFinite(d) && confidence[k] <= 2, 'No depth at this pixel.')
        return { frame: id, x, y, confidence: confidence[k], world: unproject(f, x, y, d) }
      }
      const a = await select(values.a),
        b = await select(values.b)
      const distance = Math.hypot(...a.world.map((x, i) => x - b.world[i]))
      const known = scalar(values.known, 0)
      if (values.known !== undefined) requireValue(known > 0, 'Known length must be positive.')
      print({
        source: meta.source,
        a,
        b,
        metres: distance,
        inches: distance / 0.0254,
        ...(known
          ? {
              referenceMetres: known,
              errorMillimetres: 1000 * (distance - known),
              errorPercent: 100 * (distance / known - 1),
            }
          : {}),
      })
      return
    }
    if (action === 'extract') {
      await mkdir(out, { mode: 0o700 })
      const sequence = frame === undefined ? scan.frames.map((_, i) => i) : [frame]
      for (const i of sequence) {
        const f = scan.frames[i],
          { depth, confidence, rgba } = await observations(scan, f)
        const base = join(out, String(i).padStart(6, '0'))
        await save(`${base}.depth.f32`, new Uint8Array(depth.buffer, depth.byteOffset, depth.byteLength))
        await save(`${base}.confidence.u8`, confidence)
        await save(`${base}.rgba`, rgba)
        await save(`${base}.jpg`, await photo(scan, f))
      }
      if (frame === undefined && scan.meshes.length) {
        const model = await surface(scan)
        if (model.indices.length) await save(join(out, 'scene.glb'), glb(model))
      }
      await save(
        join(out, 'manifest.json'),
        JSON.stringify(
          {
            info: scan.info,
            capture: meta,
            frames: sequence.map((i) => ({ index: i, ...scan.frames[i] })),
            end: scan.end,
          },
          null,
          2,
        ),
      )
      print({ directory: resolve(out), frames: sequence.length, source: meta.source })
      return
    }
    if (action === 'mesh') {
      const ext = extname(out).toLowerCase()
      requireValue(['.obj', '.glb'].includes(ext), 'Choose .glb or .obj.')
      const model = await surface(scan, values.class, crop)
      requireValue(
        model.indices.length,
        'No mesh triangles for this selection. Try points for incomplete scans.',
      )
      await save(out, ext === '.obj' ? obj(model) : glb(model))
      print({
        path: resolve(out),
        source: meta.source,
        triangles: model.indices.length / 3,
        vertices: model.positions.length / 3,
        bounds: model.bounds,
        spanMetres: dimensions(model.bounds),
        groups: [...grouped(model).keys()],
      })
      return
    }
    const opts = {
      frame,
      crop,
      confidence: scalar(values.confidence, 1),
      near: scalar(values.near, 0.12),
      far: scalar(values.far, 5),
      voxel: scalar(values.voxel, 0.02),
      pixelStep: scalar(values.stride, 1),
      limit: scalar(values.limit, 2500000),
    }
    requireValue(
      Number.isInteger(opts.limit) && opts.limit > 0 && opts.limit <= 10000000,
      'Use a limit between 1 and 10000000.',
    )
    const points = operations.pointCloud.available ? await cloud(scan, opts) : null
    if (action === 'points') {
      requireValue(extname(out).toLowerCase() === '.ply', 'Choose a .ply file.')
      requireValue(points && points.hits.length > 0, 'No visible points.')
      requireValue(
        !points.stats.limited,
        'Point limit reached. Increase voxel size or --limit, crop the selection, or use --stride.',
      )
      await save(out, ply(points))
    }
    const report = {
      ...meta,
      filters: opts,
      points: points?.hits.length ?? 0,
      observations: points?.stats,
      bounds: points?.bounds,
      spanMetres: points?.hits.length ? dimensions(points.bounds) : null,
      quality: points
        ? {
            highFraction: points.stats.high / Math.max(1, points.stats.valid),
            repeatedVoxels: points.hits.reduce((n, v) => n + Number(v > 1), 0),
          }
        : null,
    }
    if (action === 'inspect' && operations.meshExport.available) {
      const { categories } = await surface(scan, undefined, crop)
      const labels: Record<string, number> = {}
      for (const c of categories) {
        const name = classes[c] ?? 'unknown'
        labels[name] = (labels[name] ?? 0) + 1
      }
      print({ ...report, trianglesByClass: labels })
    } else print({ ...report, ...(out ? { path: resolve(out) } : {}) })
  } catch (e) {
    if (action !== 'describe' || !(e instanceof RecordingError)) throw e
    fail(e.issue)
  } finally {
    await file.close()
  }
}
function fail(error: unknown) {
  process.stderr.write(`${JSON.stringify({ error })}\n`)
  process.exitCode = 1
}
run().catch((e) => fail(e.message))
