import { createHash } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { readFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { samePick } from '../core/size.ts'
import { photo, type XYZ, type Scan } from '../core/capture.ts'
import { checkSurfaces, surfacesFor } from '../core/detailview.ts'
import { detailPicture, type PreviewGeometry, type PreviewPatch } from '../core/drawdetail.ts'
import { Refusal } from '../core/select.ts'
import type { Pixel } from '../core/upright.ts'
import { requireCurrent, scanIdleMs } from './kept.ts'
import { cachedPage, data, inert, place } from './open.ts'
import { png } from './view.ts'
import { detailRequest, detailSurface, type DetailRequest } from '../core/detail.ts'
import { patches, type Patch } from '../core/detailmap.ts'
import { detailInfo, detailGLB, type DetailInfo } from '../core/detailmodel.ts'
import { exposure, texels } from '../core/texels.ts'
import { encodeTexture, readPixels } from './draw.ts'
import { exists, requireOutputFolder, type ScanFile, withScan } from './files.ts'

export type DetailOptions = {
  surfaces?: string
  eye?: XYZ
  target?: XYZ
  fov?: number
  probes?: Pixel[]
  page?: string | true
  model?: string | true
  picture?: string
  inline?: boolean
}

type Ready = {
  info: DetailInfo
  groups: PreviewPatch[]
  geometry: PreviewGeometry
  glb: Uint8Array
  colours: Map<number, Uint8Array>
}
const recent = new WeakMap<Scan, Ready>()

async function paintGroups(groups: Patch[], paint: (index: number, patch: Patch) => Promise<void>) {
  let pixels = 0
  for (const { texture } of groups) {
    if (!texture) continue
    const { imageWidth, imageHeight } = texture.source
    pixels = Math.max(pixels, imageWidth * imageHeight)
  }
  const limit = process.availableMemory() >= 4 * 2 ** 30 ? Math.floor(10_000_000 / pixels) : 1
  const count = Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2), limit))
  const queue = groups.entries()
  const failures: { index: number; error: unknown }[] = []
  async function run() {
    for (const [index, patch] of queue) {
      if (failures.length) return
      try {
        await paint(index, patch)
      } catch (error) {
        failures.push({ index, error })
        return
      }
    }
  }
  await Promise.all(Array.from({ length: count }, run))
  if (failures.length) throw failures.sort((a, b) => a.index - b.index)[0].error
}

function previewOf({ info, geometry, groups }: Omit<Ready, 'glb' | 'colours'>, options: DetailOptions) {
  const surfaces = surfacesFor(info, options.surfaces)
  const camera = surfaces === 'all' && 'context' in info ? info.context.all : info.camera
  const view = {
    eye: options.eye ?? camera.eye,
    target: options.target ?? camera.target,
    fov: options.fov ?? camera.fov,
    ...(surfaces ? { surfaces } : {}),
  }
  return detailPicture(info, geometry, groups, view, options.probes ?? [])
}

export async function buildDetail(
  { scan, opened }: ScanFile,
  input: DetailRequest,
  options: DetailOptions = {},
) {
  const request = detailRequest(input.pixel, input.scope, input.radiusMetres, input.tracking)
  checkSurfaces(request.scope, options.surfaces)
  const retain = !!scanIdleMs()
  const last = retain ? recent.get(scan) : undefined
  if (
    last &&
    (last.info.scope ?? 'detail') === (request.scope ?? 'detail') &&
    last.info.tracking === (request.scope === 'room' ? (request.tracking ?? 'checked') : undefined) &&
    last.info.radiusMetres === request.radiusMetres &&
    samePick(last.info.pixel, request.pixel)
  ) {
    const preview = previewOf(last, options)
    for (const [index, bytes] of last.colours) {
      const texture = last.groups[index].texture
      if (texture && preview.uses(index))
        preview.tint(index, { ...(texture.source.reduced ?? texture.source), rgba: inflateRawSync(bytes) })
    }
    return { info: last.info, glb: last.glb, reused: true, ...preview.finish() }
  }
  const model = await detailSurface(scan, request)
  const groups = patches(scan, model)
  const info = await detailInfo(scan, opened.recordingId, model, groups)
  const { geometry } = model
  const preview = previewOf({ info, geometry, groups }, options)
  const balances = await exposure(scan, groups, geometry.positions.length / 3)
  const photos = new Map<number, Uint8Array>()
  const colours = new Map<number, Uint8Array>()
  let budget = retain ? 96 * 1024 * 1024 : 0
  await paintGroups(groups, async (index, { texture, indices }) => {
    if (!texture) return
    const { source } = texture
    const balance = balances.get(source)
    if (!balance) throw new Error(`Missing colour adjustment for frame ${source.frame}`)
    const bytes = await photo(scan, scan.frames[source.frame])
    const raw = await readPixels(bytes)
    const picture = texels(raw, texture, indices, balance)
    preview.tint(index, picture)
    photos.set(source.frame, await encodeTexture(picture))
    if (budget > 0) {
      const packed = deflateRawSync(picture.rgba, { level: 1 })
      budget -= packed.buffer.byteLength
      colours.set(index, packed)
    }
  })
  const glb = detailGLB(info, model, groups, photos)
  if (budget > glb.byteLength && scanIdleMs()) {
    const { positions, support, conflicts, adjusted } = geometry
    const shape = { positions, support, conflicts, adjusted }
    for (const view of Object.values(shape)) if (view) budget -= view.buffer.byteLength
    const parts = groups.map(({ vertices, indices, nearbyIndices, texture }) => {
      budget -= vertices.buffer.byteLength + indices.buffer.byteLength
      return { vertices, indices, nearbyIndices, texture: texture ? { source: texture.source } : null }
    })
    if (budget >= glb.buffer.byteLength)
      recent.set(scan, { info, geometry: shape, groups: parts, glb, colours })
  }
  return { info, glb, reused: false, ...preview.finish() }
}

const help =
  'Use ./kumo detail ROOM [NEW.glb] --pixel FRAME,X,Y [--scope detail|room] [--tracking checked|recorded] [--surfaces nearby|all] [--radius METRES] [--picture NEW.png] [--page NEW.html] [--eye X,Y,Z --target X,Y,Z] [--fov DEG] [--probe X,Y] [--json].'
function refuse(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

async function pathFor(wanted: string | true, suffix: string, id: string, content: Uint8Array | string) {
  if (wanted !== true) return resolve(wanted)
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 16)
  return (await cachedPage(`${id}-${hash}`)).replace(/\.html$/, suffix)
}

async function detailHTML(scan: Scan, result: Awaited<ReturnType<typeof buildDetail>>) {
  const template = await readFile(new URL('./detail.html', import.meta.url), 'utf8').catch(() => null)
  const slot = '<script id="detail-data" type="application/octet-stream"></script>'
  if (!template?.includes(slot))
    throw new Refusal('missing_viewer', 'The detail page template is missing. Run npm run build.', 'missing')
  const {
    glb,
    info,
    view: { eye, target, fov, surfaces },
  } = result
  const originals: string[] = []
  const frames = new Set([info.pixel.frame, ...info.sources.map((s) => s.frame)])
  for (const frame of frames) originals.push(data(`photo-${frame}`, await photo(scan, scan.frames[frame])))
  const start = `<script id="initial" type="application/json">${inert({ eye, target, fov, surfaces })}</script>`
  return template.replace(slot, () => [start, data('detail-data', glb), ...originals].join('\n'))
}

export async function renderDetail(input: string, request: DetailRequest, options: DetailOptions) {
  if (!options.eye !== !options.target) refuse('Give eye and target together, or omit both.')
  if (options.probes && options.probes.length > 100) refuse('Choose at most 100 pixels to probe.')
  for (const [wanted, suffix] of [
    [options.model, '.glb'],
    [options.page, '.html'],
    [options.picture, '.png'],
  ] as const) {
    if (wanted === true || wanted === undefined) continue
    if (extname(wanted).toLowerCase() !== suffix) refuse(`Choose a new ${suffix} path.`)
    if (await exists(wanted))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(wanted)
  }
  return withScan(input, async (file) => {
    const result = await buildDetail(file, request, options)
    const { info, glb, pixels, view, reused } = result
    const html = options.page ? await detailHTML(file.scan, result) : undefined
    const pngBytes = options.picture ? png(pixels) : undefined
    const image = options.inline ? await encodeTexture(pixels, 'preview') : undefined
    await requireCurrent(file)
    type Written = { path: string; bytes: number }
    let model: Written | undefined
    let page: (Written & { containsOriginalPhotos: boolean }) | undefined
    let picture: Written | undefined
    if (options.model) {
      const path = await pathFor(options.model, '.glb', info.id, glb)
      await place(glb, path, options.model === true)
      model = { path, bytes: glb.byteLength }
    }
    if (options.page && html) {
      const path = await pathFor(options.page, '.html', info.id, html)
      await place(html, path, options.page === true)
      page = { path, bytes: Buffer.byteLength(html), containsOriginalPhotos: true }
    }
    if (options.picture && pngBytes) {
      const path = resolve(options.picture)
      await place(pngBytes, path, false)
      picture = { path, bytes: pngBytes.byteLength }
    }
    return { result: { ...info, view, model, page, cost: { reused }, preview: picture }, image }
  })
}

function numbers(raw: string, count: number) {
  const fields = raw.split(',')
  if (fields.length !== count || fields.some((v) => !v.trim() || !Number.isFinite(Number(v)))) refuse(help)
  return fields.map(Number)
}

function parse(argv: string[]) {
  const args: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (/^--(pixel|eye|target|fov|probe|radius)$/.test(argv[i]) && /^-[\d.IN]/.test(argv[i + 1] ?? ''))
      args.push(`${argv[i]}=${argv[++i]}`)
    else args.push(argv[i])
  }
  const text = { type: 'string' } as const
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        pixel: text,
        scope: text,
        tracking: text,
        surfaces: text,
        radius: text,
        picture: text,
        page: text,
        eye: text,
        target: text,
        fov: text,
        probe: { ...text, multiple: true },
        json: { type: 'boolean' },
      },
    })
  } catch {
    return refuse(help)
  }
}

export async function detail(argv: string[]) {
  const { values: v, positionals } = parse(argv)
  const [input, model] = positionals
  if (!input || positionals.length > 2 || !v.pixel) refuse(help)
  const [frame, x, y] = numbers(v.pixel, 3)
  const request = detailRequest(
    { frame, x, y },
    v.scope,
    v.radius === undefined ? undefined : Number(v.radius),
    v.tracking,
  )
  const { result } = await renderDetail(input, request, {
    model,
    surfaces: v.surfaces,
    page: v.page,
    picture: v.picture,
    eye: v.eye === undefined ? undefined : (numbers(v.eye, 3) as XYZ),
    target: v.target === undefined ? undefined : (numbers(v.target, 3) as XYZ),
    fov: v.fov === undefined ? undefined : Number(v.fov),
    probes: v.probe?.map((q) => numbers(q, 2) as Pixel),
  })
  return result
}
