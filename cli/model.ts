import { readFile, stat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { frameColours, type XYZ } from '../core/capture.ts'
import { modelPicture } from '../core/drawmodel.ts'
import { linkedViewpoints, modelFragment } from '../core/modellink.ts'
import { type ModelStop, validateStops } from '../core/modelstops.ts'
import { type ModelFrame, type ModelView, modelView, sceneSummary } from '../core/modelview.ts'
import { type Model, modelByteLimit, readModel } from '../core/readmodel.ts'
import { Refusal } from '../core/select.ts'
import type { PhotoRows } from '../core/texels.ts'
import type { Pixel } from '../core/upright.ts'
import { encodeTexture, textureStream } from './draw.ts'
import { exists, fileRefusal, requireOutputFolder, withScan } from './files.ts'
import type { HomeRequest } from './home.ts'
import { cacheKey, rememberExport } from './homecache.ts'
import { framePreviews } from './homepage.ts'
import { changed, requireCurrent } from './kept.ts'
import { buildModel } from './modelbuild.ts'
import { sha256, verifiedExport } from './modelcache.ts'
import { cachedPage, data, inert, place } from './open.ts'
import { listPlaces } from './places.ts'
import { png } from './view.ts'

const help =
  'Use ./kumo model PLACE|ROOM... NEW.glb [--picture NEW.png] [--page NEW.html [--previews]] [--stop RECORDING_ID,FRAME,LABEL] or ./kumo model-view MODEL.glb [NEW.png]. Both take [--page NEW.html] [--floor N|all | --at RECORDING_ID,FRAME|LABEL] [--height cut|full] [--look colour|shape|support] [--eye X,Y,Z --target X,Y,Z] [--fov DEG] [--probe X,Y] [--json].'
function refuse(message = help): never {
  throw new Refusal('invalid_argument', message, 'request')
}

type Options = Omit<Partial<ModelView>, 'at'> & {
  probes?: Pixel[]
  at?: ModelFrame | string
  stops?: ModelStop[]
  picture?: string
  page?: string | true
  previews?: boolean
  inline?: boolean
}
export type SavedModel = { file: string } | { modelId: string }
type Source = { request: Pick<HomeRequest, 'place' | 'rooms'>; output: string | true } | SavedModel

export async function finishPicture<T>(
  model: Model,
  render: { uses: (i: number) => boolean; tint: (i: number, p: PhotoRows) => void; finish: () => T },
) {
  let stream: ReturnType<typeof textureStream> | undefined
  try {
    for (const [i, { texture }] of model.patches.entries()) {
      if (!texture || !render.uses(i)) continue
      stream ??= textureStream()
      const pixels = await stream.decode(texture.jpeg)
      const size = texture.source.reduced ?? texture.source
      if (pixels.width !== size.width || pixels.height !== size.height)
        throw new Refusal(
          'image_size_mismatch',
          'The saved texture does not match this source. Rebuild the model.',
          'invalid',
        )
      render.tint(i, pixels)
    }
    return render.finish()
  } finally {
    await stream?.close()
  }
}

const compress = promisify(gzip)
type Input = { path: string; recordingId: string; stamp: string }

async function modelPreviews(info: Model['info'], inputs: Input[]) {
  const parts: string[] = []
  for (const [i, source] of info.sources.entries()) {
    const input = inputs.find((m) => m.recordingId === source.recordingId)
    if (!input) throw changed()
    await withScan(input.path, async ({ scan, stamp, opened }) => {
      if (input.stamp !== stamp || input.recordingId !== opened.recordingId) throw changed()
      const frames = info.cameras
        .filter((c) => c.recordingId === source.recordingId)
        .map((c) => ({
          index: c.frame,
          width: c.depthWidth,
          height: c.depthHeight,
          step: c.stride,
        }))
      parts.push(
        ...(await framePreviews(i, frames, ({ index, step }) =>
          frameColours(scan, scan.frames[index], step),
        )),
      )
    })
  }
  return parts
}

async function pageBytes(glb: Uint8Array, view: ModelView, { info }: Model, hash?: string, inputs?: Input[]) {
  const template = await readFile(new URL('./model.html', import.meta.url), 'utf8').catch(() => null)
  const slot = '<script id="model-data" type="application/octet-stream"></script>'
  if (!template?.includes(slot))
    throw new Refusal('missing_viewer', 'The model viewer is missing. Run npm run build.', 'missing')
  const initial = `<script id="initial" type="application/json">${inert({ view, previews: !!inputs })}</script>`
  const key = hash ? await cacheKey('model-page', hash, sha256(template), initial) : undefined
  const previous = await verifiedExport(key, '.html')
  if (previous) return { key, bytes: previous.bytes, hash: previous.sha256, reused: true }
  const [compressed, previews] = await Promise.all([
    compress(glb, { level: 1 }),
    inputs ? modelPreviews(info, inputs) : [],
  ])
  const parts = [initial, data('model-data', compressed), ...previews]
  const at = template.indexOf(slot)
  parts.unshift(template.slice(0, at))
  parts.push(template.slice(at + slot.length))
  const bytes = Buffer.alloc(parts.reduce((n, s) => n + Buffer.byteLength(s), 0))
  let cursor = 0
  for (const part of parts) cursor += bytes.write(part, cursor)
  return { key, bytes, hash: sha256(bytes), reused: false }
}

async function saved(id: string) {
  if (!/^model-[0-9a-f]{24}$/.test(id)) refuse('Use the model ID returned by build_home_model.')
  return (await cachedPage(id)).replace(/\.html$/, '.glb')
}

async function openModel(path: string) {
  try {
    const entry = await stat(path)
    if (!entry.isFile() || entry.size > modelByteLimit)
      throw new Refusal('invalid_model', 'Choose a GLB made by kumo model under 384 MiB.', 'invalid')
    return await readFile(path)
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw fileRefusal(error, 'input')
  }
}

export async function loadSavedModel(source: SavedModel) {
  const file = 'modelId' in source ? await saved(source.modelId) : resolve(source.file)
  const glb = await openModel(file)
  const model = readModel(glb)
  if ('modelId' in source && model.info.id !== source.modelId)
    throw new Refusal('wrong_model', 'The stored model has changed. Build it again.', 'invalid')
  return { file, glb, model }
}

export async function renderModel(source: Source, options: Options) {
  const { probes = [], page, picture: out, inline } = options
  if (options.stops !== undefined) {
    if (!('request' in source))
      refuse('Name viewpoints when building a model. Visit a saved viewpoint with --at LABEL.')
    validateStops(options.stops)
  }
  if (options.previews && (!page || !('request' in source)))
    refuse('Include camera previews while building with model and --page NEW.html.')
  if (probes.length > 100) refuse('Choose up to 100 pixels to probe.')
  const output = 'output' in source ? source.output : undefined
  for (const [path, suffix] of [
    [output, '.glb'],
    [page, '.html'],
    [out, '.png'],
  ] as const) {
    if (path === undefined || path === true) continue
    if (extname(path).toLowerCase() !== suffix) refuse(`Choose a new ${suffix} path.`)
    if (await exists(path))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(path)
  }
  const opened =
    'request' in source ? await buildModel(source.request, options.stops) : await loadSavedModel(source)
  const { glb } = opened
  const built = 'members' in opened ? opened : null
  const model = 'model' in opened ? opened.model : readModel(glb)
  const info = model.info
  const view = modelView(model, options)
  const shown =
    out || inline || probes.length ? await finishPicture(model, modelPicture(model, view, probes)) : null
  const html = page
    ? await pageBytes(glb, view, model, built?.hash, options.previews ? built?.members : undefined)
    : undefined
  const bytes = shown && out ? png(shown.pixels) : undefined
  const image = shown && inline ? await encodeTexture(shown.pixels, 'preview') : undefined
  const modelPath =
    'file' in opened ? opened.file : output === true ? await saved(info.id) : resolve(output as string)
  if (built) {
    await Promise.all(built.members.map(requireCurrent))
    await place(glb, modelPath, output === true)
    if (built.key) await rememberExport(built.key, modelPath, glb.byteLength, built.hash)
  }
  type Written = { path: string; bytes: number }
  let document: (Written & { containsPhotoPatches: boolean; previews: boolean; reused?: boolean }) | undefined
  let preview: Written | undefined
  if (page && html) {
    const path = page === true ? await cachedPage(`${info.id}-${html.hash.slice(0, 16)}`) : resolve(page)
    await place(html.bytes, path, page === true)
    if (html.key) await rememberExport(html.key, path, html.bytes.length, html.hash)
    document = {
      path,
      bytes: html.bytes.length,
      containsPhotoPatches: true,
      previews: !!options.previews,
      reused: built ? html.reused : undefined,
    }
  }
  if (bytes && out) {
    const path = resolve(out)
    await place(bytes, path, false)
    preview = { path, bytes: bytes.length }
  }
  return {
    result: {
      ...sceneSummary(info),
      viewpoints: linkedViewpoints(model),
      recordingId: info.sources[0].recordingId,
      model: { path: modelPath, bytes: glb.byteLength, reused: built?.reused },
      page: document,
      preview,
      view: {
        ...(shown?.view ?? view),
        fragment: modelFragment(info, view),
        probes: shown?.view.probes.map((p) => ({
          ...p,
          fragment: p.point ? modelFragment(info, view, p) : undefined,
        })),
      },
    },
    image,
  }
}

function parse(argv: string[]) {
  const args: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (/^--(eye|target|fov|probe|floor)$/.test(argv[i]) && /^-[\d.IN]/.test(argv[i + 1] ?? ''))
      args.push(`${argv[i]}=${argv[++i]}`)
    else args.push(argv[i])
  }
  const text = { type: 'string' } as const
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        page: text,
        previews: { type: 'boolean' },
        picture: text,
        floor: text,
        at: text,
        stop: { ...text, multiple: true },
        height: text,
        look: text,
        eye: text,
        target: text,
        fov: text,
        probe: { ...text, multiple: true },
        json: { type: 'boolean' },
      },
    })
  } catch {
    return refuse()
  }
}

async function run(argv: string[], open: boolean) {
  const { positionals, values: v } = parse(argv)
  const numbers = (s: string, n: number) => {
    const fields = s.split(',')
    if (fields.length !== n || fields.some((x) => !x.trim() || !Number.isFinite(Number(x)))) refuse()
    return fields.map(Number)
  }
  if (v.height !== undefined && v.height !== 'cut' && v.height !== 'full') refuse()
  const options: Options = {
    picture: v.picture,
    previews: v.previews,
    page: v.page,
    cut: v.height === undefined ? undefined : v.height !== 'full',
    look: v.look as ModelView['look'],
    floor: v.floor === 'all' ? null : v.floor === undefined ? undefined : Number(v.floor),
    eye: v.eye === undefined ? undefined : (numbers(v.eye, 3) as XYZ),
    target: v.target === undefined ? undefined : (numbers(v.target, 3) as XYZ),
    fov: v.fov === undefined ? undefined : Number(v.fov),
    probes: v.probe?.map((x) => numbers(x, 2) as Pixel),
  }
  function frameAt(recordingId: string, frame: string) {
    if (!recordingId?.trim() || !/^\d+$/.test(frame) || !Number.isSafeInteger(Number(frame)))
      refuse('Use a recording ID and a non-negative frame number.')
    return { recordingId, frame: Number(frame) }
  }
  options.stops = v.stop?.map((input) => {
    const [id, frame, label, ...rest] = input.split(',')
    if (!label || rest.length) refuse('Use --stop RECORDING_ID,FRAME,LABEL.')
    return { ...frameAt(id, frame), label: label.trim() }
  })
  if (v.at !== undefined) {
    const pieces = v.at.split(',')
    if (!v.at.trim() || pieces.length > 2) refuse('Use --at LABEL or --at RECORDING_ID,FRAME.')
    options.at = pieces.length === 1 ? v.at : frameAt(pieces[0], pieces[1])
  }
  if (!positionals.length) refuse()
  if (open) {
    const [file, image] = positionals
    if (positionals.length > 2 || (image && options.picture)) refuse()
    options.picture ??= image
    return (await renderModel({ file }, options)).result
  }
  const output = positionals.pop()
  if (!output || !positionals.length) refuse()
  const [first] = positionals
  const named =
    positionals.length === 1 &&
    (await listPlaces()).places.some(
      (p) => p.id === first || p.name.toLowerCase() === first.trim().toLowerCase(),
    )
  const request = named ? { place: first } : { rooms: positionals }
  return (await renderModel({ request, output }, options)).result
}

export const model = (argv: string[]) => run(argv, false)
export const inspectModel = (argv: string[]) => run(argv, true)
