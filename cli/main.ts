import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, open, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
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

import {
  describeRecording,
  openRecording,
  operationAvailability,
  RecordingError,
  Refusal,
  type Opened,
  type OpenedVideo,
} from '../core/recording.ts'
import { heldFactor, type Selection, selectTime } from '../core/select.ts'
import { quality } from '../core/quality.ts'

const usage = [
  'kumo 0.1  /  metric Y-up geometry, JSON output',
  '  ./kumo describe FILE [--frame N | --time S]  Streams, issues and available operations',
  '  ./kumo frame FILE NEW_IMAGE --time S  Save the image shown at S seconds (.jpg for KUMO, .png for video)',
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
  '  FILE is a KUMO/1 scan or an H.264 MP4/MOV clip, detected from its content. SCAN commands need depth.',
  '  Frames  --frame N is zero-based in presentation order. --time S is seconds from the start of the',
  '          recording. Video times first round to the nearest tick of the track time base, halves',
  '          rounding up, and the rounded time is checked against the span and boundaries. A sample',
  '          is shown from its time until the next sample starts, so a time exactly on a boundary',
  '          selects the later sample, and of samples sharing a timestamp the last one wins. The last',
  '          sample ends after its duration (video) or 1/hz (KUMO). If a sample is held longer than',
  `          ${heldFactor} × the typical step (KUMO 1/hz, video median duration) or a hole follows it, a`,
  '          time inside the gap selects the preceding sample and reports gap start, end and distance',
  '          (requested minus actual seconds, to the nanosecond). Times before the first sample or at',
  '          or after the end are out_of_range.',
  '  Errors  Structured reasons print {"error":{"kind","code","message"}} on stdout. Exit 1 operation',
  '          unavailable (missing_metric_reference), 2 invalid_argument or output_exists, 3 out_of_range,',
  '          4 unsupported_codec or other unsupported input, 5 missing_decoder, 6 invalid or truncated',
  '          recording, 7 decode_failed or exact_frame_unavailable, 8 input_not_found, input_unreadable',
  '          or output_unwritable. File errors never repeat the path.',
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
  'time',
]
const options = Object.fromEntries(flags.map((k) => [k, { type: 'string' as const }]))
const print = (data: unknown) => process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
const save = (file: string, data: string | Uint8Array) => writeFile(file, data, { flag: 'wx', mode: 0o600 })
const exitCodes: Record<string, number> = {
  invalid_argument: 2,
  output_exists: 2,
  out_of_range: 3,
  frame_out_of_range: 3,
  sample_out_of_range: 3,
  missing_decoder: 5,
  input_not_found: 8,
  input_unreadable: 8,
  output_unwritable: 8,
  file_error: 8,
  decode_failed: 7,
  exact_frame_unavailable: 7,
}
const kindExits: Record<string, number> = { unavailable: 1, request: 2, unsupported: 4 }
function refuse(issue: RecordingError['issue'], extra: Record<string, unknown> = {}) {
  print({ error: issue, ...extra })
  process.exitCode = exitCodes[issue.code] ?? kindExits[issue.kind] ?? 6
}
function argument(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Refusal('invalid_argument', message, 'request')
}
const structuredActions = ['describe', 'frame']
const valueOptions = ['--time', '--frame']
function normalise(argv: string[]) {
  if (!structuredActions.includes(argv[0])) return argv
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (valueOptions.includes(argv[i]) && next !== undefined && /^-(\d|\.\d)/.test(next)) {
      out.push(`${argv[i]}=${next}`)
      i++
    } else out.push(argv[i])
  }
  return out
}
function fileRefusal(e: unknown, side: 'input' | 'output') {
  const code = (e as NodeJS.ErrnoException)?.code
  if (side === 'input') {
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return new Refusal('input_not_found', 'The input file does not exist. Check the path.', 'request')
    return new Refusal(
      'input_unreadable',
      `The input file cannot be read${code ? ` (${code})` : ''}. Choose a readable regular file.`,
      'request',
    )
  }
  if (code === 'EEXIST')
    return new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  if (code === 'ENOENT' || code === 'ENOTDIR')
    return new Refusal(
      'output_unwritable',
      'The output folder does not exist. Create it or choose another path.',
      'request',
    )
  return new Refusal(
    'output_unwritable',
    `The output cannot be written${code ? ` (${code})` : ''}. Choose a folder you can write to.`,
    'request',
  )
}
async function requireInput(path: string) {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch (e) {
    throw fileRefusal(e, 'input')
  }
  if (!info.isFile())
    throw new Refusal(
      'input_unreadable',
      'The input is not a regular file. Choose a recording or clip.',
      'request',
    )
}
async function requireOutputFolder(path: string) {
  try {
    const info = await stat(dirname(resolve(path)))
    if (!info.isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
    await access(dirname(resolve(path)), constants.W_OK)
  } catch (e) {
    throw fileRefusal(e, 'output')
  }
}
const decoder = () => fileURLToPath(new URL('kumo-frame', import.meta.url))
const unavailableMessages: Record<string, string> = {
  missing_metric_reference:
    'This clip has no depth or scale. Add a scan of the same place or a known length to measure.',
  missing_mesh: 'This clip has no mesh. Capture a KUMO scan of the place to export one.',
  missing_depth:
    'This clip has no depth or confidence to extract. Use ./kumo frame FILE NEW.png --time S to save an image.',
}
function runDecoder(args: string[]) {
  return new Promise<{ code: number | null; stdout: string; missing: boolean }>((done) => {
    execFile(decoder(), args, { maxBuffer: 1 << 20, timeout: 120000 }, (error, stdout) => {
      const missing = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0
      done({ code, stdout: String(stdout), missing })
    })
  })
}
async function decodeFrame(file: string, out: string, selection: Selection, type: 'mp4' | 'mov') {
  const ticks = selection.ticks
  if (!ticks) throw new Refusal('decode_failed', 'This sample has no tick time.', 'invalid')
  try {
    await access(decoder())
  } catch {
    throw new Refusal(
      'missing_decoder',
      'The Mac frame decoder dist/kumo-frame is missing. Run npm run build on macOS with the Swift compiler.',
      'missing',
    )
  }
  const result = await runDecoder([
    '--input',
    resolve(file),
    '--time-value',
    String(ticks.actual),
    '--time-scale',
    String(ticks.scale),
    '--out',
    resolve(out),
    '--type',
    type,
  ])
  if (result.missing)
    throw new Refusal('missing_decoder', 'The Mac frame decoder dist/kumo-frame could not start.', 'missing')
  let reply: {
    width?: number
    height?: number
    rotation?: number
    transformApplied?: boolean
    actual?: { value: number; scale: number }
    error?: { code: string; message: string }
  }
  try {
    reply = JSON.parse(result.stdout)
  } catch {
    throw new Refusal('decode_failed', `The frame decoder gave no result (exit ${result.code}).`, 'invalid')
  }
  if (result.code !== 0 || reply.error) {
    const code =
      reply.error?.code === 'output_exists'
        ? 'output_exists'
        : reply.error?.code === 'exact_frame_unavailable'
          ? 'exact_frame_unavailable'
          : 'decode_failed'
    throw new Refusal(
      code,
      reply.error?.message ?? 'The frame decoder failed.',
      code === 'output_exists' ? 'request' : 'invalid',
      {
        decoder: reply.error ?? { exit: result.code },
      },
    )
  }
  const actual = reply.actual
  if (!actual || actual.value * ticks.scale !== ticks.actual * actual.scale) {
    await unlink(out).catch(() => undefined)
    throw new Refusal(
      'exact_frame_unavailable',
      'The decoder returned a different frame time than the selected sample.',
      'invalid',
      { decoder: reply },
    )
  }
  return {
    format: 'png',
    width: reply.width,
    height: reply.height,
    rotation: reply.rotation,
    transformApplied: reply.transformApplied,
    decoderTime: actual,
  }
}
async function exists(path: string) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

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
  const argv = normalise(process.argv.slice(2))
  const structured = structuredActions.includes(argv[0])
  let parsed: ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true })
  } catch (e) {
    if (!structured) throw e
    throw new Refusal(
      'invalid_argument',
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} Run ./kumo --help for usage.`,
      'request',
    )
  }
  const { values, positionals } = parsed
  const [action, input, out] = positionals
  if (!action || action === 'help') {
    console.log(usage)
    return
  }
  const filters = ['near', 'far', 'confidence', 'voxel', 'frame', 'crop', 'stride', 'limit']
  const allowed: Record<string, string[]> = {
    describe: ['frame', 'time'],
    frame: ['time'],
    inspect: filters,
    quality: ['near', 'far', 'confidence', 'stride'],
    points: filters,
    mesh: ['class', 'crop'],
    extract: ['frame'],
    measure: ['a', 'b', 'known'],
  }
  const check: (ok: unknown, message: string) => asserts ok = structured ? argument : requireValue
  check(
    Object.hasOwn(allowed, action) &&
      input &&
      positionals.length === (['points', 'mesh', 'extract', 'frame'].includes(action) ? 3 : 2),
    structured
      ? action === 'frame'
        ? 'Use ./kumo frame FILE NEW_IMAGE --time S.'
        : 'Use ./kumo describe FILE [--frame N | --time S].'
      : usage,
  )
  for (const key of Object.keys(values))
    check(allowed[action].includes(key), `Unsupported option for ${action} --${key}`)
  if (structured && values.frame !== undefined)
    argument(
      values.frame.trim() !== '' && Number.isInteger(Number(values.frame)),
      'Give --frame as a zero-based whole number.',
    )
  const frame = values.frame !== undefined ? scalar(values.frame, 0) : undefined
  let time: number | undefined
  if (values.time !== undefined) {
    argument(
      values.time.trim() !== '' && Number.isFinite(Number(values.time)),
      'Give --time as a number of seconds.',
    )
    time = Number(values.time)
  }
  const crop = values.crop !== undefined ? (list(values.crop, 6) as Box) : undefined
  if (crop)
    requireValue(
      crop.slice(0, 3).every((v, i) => v < crop[i + 3]),
      'Crop minima must be less than maxima.',
    )
  if (structured) await requireInput(input)
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(input, 'r')
  } catch (e) {
    if (structured) throw fileRefusal(e, 'input')
    throw e
  }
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
    const opened = await openRecording(source, { video: true })
    if (action === 'describe') {
      argument(frame === undefined || time === undefined, 'Choose --frame or --time, not both.')
      const selection = time === undefined ? null : selectTime(opened.timeline, time)
      const description = describeRecording(opened, selection ? selection.sample.index : frame)
      print(selection ? { ...description, selection } : description)
      return
    }
    if (action === 'frame') {
      await saveFrame(opened, source, input, out, time)
      return
    }
    if (opened.format !== 'KUMO') {
      refuseVideo(opened, action)
      return
    }
    const { index, ...recording } = opened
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
    if (e instanceof Refusal) refuse(e.issue, e.details)
    else if (e instanceof RecordingError && structured) refuse(e.issue)
    else if (structured && /^E[A-Z]+$/.test(String((e as NodeJS.ErrnoException)?.code)))
      refuse({
        kind: 'request',
        code: 'file_error',
        message: `A file operation failed (${(e as NodeJS.ErrnoException).code}).`,
      })
    else throw e
  } finally {
    await file.close()
  }
}

function refuseVideo(opened: OpenedVideo, action: string) {
  const operations = operationAvailability(opened)
  const needs: Record<string, keyof typeof operations> = {
    measure: 'metricLength',
    quality: 'metricLength',
    inspect: 'pointCloud',
    points: 'pointCloud',
    mesh: 'meshExport',
    extract: 'depthSample',
  }
  const decision = operations[needs[action]]
  const code = decision.available ? 'missing_metric_reference' : decision.reason
  refuse(
    {
      kind: 'unavailable',
      code,
      message: unavailableMessages[code] ?? `This clip cannot be used for ${action} (${code}).`,
    },
    { recordingId: opened.recordingId, format: opened.format, operations },
  )
}

async function saveFrame(
  opened: Opened,
  source: Source,
  input: string,
  out: string,
  time: number | undefined,
) {
  argument(time !== undefined, 'Give --time S in seconds. Use describe --frame N to inspect by index.')
  const video = opened.format !== 'KUMO'
  const ext = video ? '.png' : '.jpg'
  argument(
    extname(out).toLowerCase() === ext,
    video ? 'Choose a new .png path for a video frame.' : 'Choose a new .jpg path for a KUMO frame.',
  )
  const image = opened.streams.find((s) => s.streamId === 'image')
  if (image?.unavailable) {
    const issue = opened.issues.find((i) => i.code === image.unavailable)
    throw new Refusal(
      image.unavailable,
      issue?.message ?? `Images in this recording cannot be decoded (${image.unavailable}).`,
      'unsupported',
      { encoding: image.encoding },
    )
  }
  const selection = selectTime(opened.timeline, time)
  const operations = operationAvailability(opened, selection.sample.index)
  if (await exists(out))
    throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(out)
  let saved: Record<string, unknown>
  if (opened.format === 'KUMO') {
    if (!operations.image.available)
      throw new Refusal(operations.image.reason, 'This frame has no stored image.', 'unavailable')
    const f = opened.index.frames[selection.sample.index]
    const bytes = await photo({ ...opened.index, source }, f)
    try {
      await save(out, bytes)
    } catch (e) {
      throw fileRefusal(e, 'output')
    }
    saved = {
      format: 'jpeg',
      width: f.imageWidth,
      height: f.imageHeight,
      rotation: 0,
      transformApplied: false,
    }
  } else saved = await decodeFrame(input, out, selection, opened.format === 'MOV' ? 'mov' : 'mp4')
  print({
    path: resolve(out),
    recordingId: opened.recordingId,
    format: opened.format,
    ...selection,
    image: saved,
    operations,
  })
}
function fail(error: unknown) {
  process.stderr.write(`${JSON.stringify({ error })}\n`)
  process.exitCode = 1
}
run().catch((e) => (e instanceof Refusal ? refuse(e.issue, e.details) : fail(e.message)))
