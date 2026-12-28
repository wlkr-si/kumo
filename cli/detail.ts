import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { inflateRawSync } from 'node:zlib'
import { photo, type Scan, type XYZ } from '../core/capture.ts'
import {
  checkRoomPair,
  type DetailRequest,
  type DetailVertices,
  detailAnchor,
  detailRequest,
  detailSurface,
} from '../core/detail.ts'
import { patches, photoScan } from '../core/detailmap.ts'
import { type DetailInfo, detailGLB, detailInfo } from '../core/detailmodel.ts'
import { checkSurfaces, photoKey, surfacesFor } from '../core/detailview.ts'
import { detailPicture, type PreviewPatch } from '../core/drawdetail.ts'
import type { OtherWalk } from '../core/roompair.ts'
import { Refusal } from '../core/select.ts'
import { samePick } from '../core/size.ts'
import { exposure } from '../core/texels.ts'
import type { Pixel } from '../core/upright.ts'
import { encodeTexture } from './draw.ts'
import { exists, requireOutputFolder, type ScanFile, withScan } from './files.ts'
import { compareScanFiles } from './home.ts'
import { requireCurrent, scanIdleMs } from './kept.ts'
import { cachedPage, data, inert, place } from './open.ts'
import { paintGroups } from './paint.ts'
import { png } from './view.ts'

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
  companionScan?: WeakRef<Scan>
  info: DetailInfo
  groups: PreviewPatch[]
  geometry: DetailVertices
  glb: Uint8Array
  colours: Map<number, Uint8Array>
}
const recent = new WeakMap<Scan, Ready>()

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

async function prepare(scan: Scan, opened: ScanFile['opened'], request: DetailRequest, other?: OtherWalk) {
  const model = await detailSurface(scan, request, other)
  const groups = patches(scan, model, other)
  const info = await detailInfo(scan, opened.recordingId, model, groups)
  const { positions, support, conflicts, adjusted, companion, examples } = model.geometry
  return { info, groups, geometry: { positions, support, conflicts, adjusted, companion, examples } }
}

export async function buildDetail(
  { scan, opened }: ScanFile,
  input: DetailRequest,
  options: DetailOptions = {},
  other?: OtherWalk,
) {
  const request = detailRequest(input.pixel, input.scope, input.radiusMetres, input.tracking, input.holdOut)
  checkSurfaces(request.scope, options.surfaces)
  const retain = !!scanIdleMs()
  const last = retain ? recent.get(scan) : undefined
  if (
    last &&
    last.info.companion?.recordingId === other?.recordingId &&
    last.companionScan?.deref() === other?.scan &&
    (last.info.scope ?? 'detail') === (request.scope ?? 'detail') &&
    last.info.tracking === (request.scope === 'room' ? (request.tracking ?? 'checked') : undefined) &&
    Boolean(last.info.holdOut) === Boolean(request.holdOut) &&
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
  const { geometry, info, groups } = await prepare(scan, opened, request, other)
  const preview = previewOf({ info, geometry, groups }, options)
  const balances = await exposure(scan, groups, geometry.positions.length / 3, other)
  const photos = new Map<string, Uint8Array>()
  const colours = new Map<number, Uint8Array>()
  let budget = retain ? 96 * 1024 * 1024 : 0
  await paintGroups(groups, async (index, { texture, indices }, submit) => {
    if (!texture) return
    const { source } = texture
    const balance = balances.get(source)
    if (!balance) throw new Error(`Missing colour adjustment for frame ${source.frame}`)
    const recording = photoScan(scan, source, other)
    const bytes = await photo(recording, recording.frames[source.frame])
    const { jpeg, picture, packed } = await submit({
      bytes,
      texture,
      indices,
      balance,
      retain: budget > 0,
      visible: preview.uses(index),
    })
    if (picture) preview.tint(index, picture)
    photos.set(photoKey(info.recordingId, source), jpeg)
    if (packed) {
      budget -= packed.buffer.byteLength
      colours.set(index, packed)
    }
  })
  const glb = detailGLB(info, geometry, groups, photos)
  if (budget > glb.byteLength && scanIdleMs()) {
    for (const view of Object.values(geometry)) if (view) budget -= view.buffer.byteLength
    const parts = groups.map(({ vertices, indices, nearbyIndices, texture }) => {
      budget -= vertices.buffer.byteLength + indices.buffer.byteLength
      return { vertices, indices, nearbyIndices, texture: texture ? { source: texture.source } : null }
    })
    if (budget >= glb.buffer.byteLength)
      recent.set(scan, {
        info,
        geometry,
        groups: parts,
        glb,
        colours,
        companionScan: other && new WeakRef(other.scan),
      })
  }
  return { info, glb, reused: false, ...preview.finish() }
}

const help =
  'Use ./kumo detail ROOM [NEW.glb] --pixel FRAME,X,Y [--hold-out] [--scope detail|room] [--with OTHER] [--tracking checked|recorded] [--surfaces nearby|all] [--radius METRES] [--picture NEW.png] [--page NEW.html] [--eye X,Y,Z --target X,Y,Z] [--fov DEG] [--probe X,Y] [--json].'
function refuse(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

async function pathFor(wanted: string | true, suffix: string, id: string, content: Uint8Array | string) {
  if (wanted !== true) return resolve(wanted)
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 16)
  return (await cachedPage(`${id}-${hash}`)).replace(/\.html$/, suffix)
}

async function detailHTML(scan: Scan, result: Awaited<ReturnType<typeof buildDetail>>, other?: OtherWalk) {
  const template = await readFile(new URL('./detail.html', import.meta.url), 'utf8').catch(() => null)
  const slot = '<script id="detail-data" type="application/octet-stream"></script>'
  if (!template?.includes(slot))
    throw new Refusal('missing_viewer', 'The detail page template is missing. Run npm run build.', 'missing')
  const {
    glb,
    info,
    view: { eye, target, fov, surfaces },
  } = result
  const start = `<script id="initial" type="application/json">${inert({ eye, target, fov, surfaces })}</script>`
  const cut = template.indexOf(slot)
  const parts = [template.slice(0, cut), start, '\n', data('detail-data', glb)]
  const included = new Set<string>()
  for (const source of [info.anchor.photo, ...info.sources]) {
    const key = photoKey(info.recordingId, source)
    if (included.has(key)) continue
    const recording = photoScan(scan, source, other)
    parts.push('\n', data(`photo-${key}`, await photo(recording, recording.frames[source.frame])))
    included.add(key)
  }
  parts.push(template.slice(cut + slot.length))
  const page = Buffer.alloc(parts.reduce((size, part) => size + Buffer.byteLength(part), 0))
  let offset = 0
  for (const part of parts) offset += page.write(part, offset)
  return page
}

export async function renderDetail(
  input: string,
  request: DetailRequest,
  options: DetailOptions & { withRoom?: string },
) {
  if (options.withRoom !== undefined) checkRoomPair(request)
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
  async function render(file: ScanFile, second?: ScanFile) {
    if (second) {
      checkRoomPair(request, file.scan, second.scan)
      await detailAnchor(file.scan, request.pixel)
    }
    const compared = second ? await compareScanFiles(second, file, 'any') : null
    const other =
      second && compared
        ? { scan: second.scan, recordingId: second.opened.recordingId, found: compared.found }
        : undefined
    const result = await buildDetail(file, request, options, other)
    const { info, glb, pixels, view, reused } = result
    const html = options.page ? await detailHTML(file.scan, result, other) : undefined
    const pngBytes = options.picture ? png(pixels) : undefined
    const image = options.inline ? await encodeTexture(pixels, 'preview') : undefined
    await requireCurrent(file)
    if (second) await requireCurrent(second)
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
      page = { path, bytes: html.byteLength, containsOriginalPhotos: true }
    }
    if (options.picture && pngBytes) {
      const path = resolve(options.picture)
      await place(pngBytes, path, false)
      picture = { path, bytes: pngBytes.byteLength }
    }
    const cost = { reused, ...(compared ? { alignmentReused: compared.reused } : {}) }
    return { result: { ...info, view, model, page, cost, preview: picture }, image }
  }
  return withScan(input, (file) =>
    options.withRoom === undefined
      ? render(file)
      : withScan(options.withRoom, (second) => render(file, second)),
  )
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
        with: text,
        tracking: text,
        'hold-out': { type: 'boolean' },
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
    v['hold-out'],
  )
  const { result } = await renderDetail(input, request, {
    model,
    withRoom: v.with,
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
