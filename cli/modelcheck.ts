import { availableParallelism } from 'node:os'
import { parseArgs } from 'node:util'
import { photo } from '../core/capture.ts'
import { comparisonCamera, drawCheck } from '../core/drawcheck.ts'
import { renderSurface } from '../core/drawmodel.ts'
import { checkSurface } from '../core/modelcheck.ts'
import type { ModelInfo } from '../core/modelasset.ts'
import type { ModelFrame } from '../core/modelstops.ts'
import { Refusal } from '../core/recording.ts'
import type { CheckRequest } from '../core/reserved.ts'
import type { Pixel } from '../core/upright.ts'
import { comparisonPath, outputComparison } from './comparison.ts'
import { readPixels } from './draw.ts'
import { type ScanFile, withScan } from './files.ts'
import { keepTracks, readTracks } from './homecache.ts'
import { requireCurrent } from './kept.ts'
import { finishPicture, loadSavedModel, type SavedModel } from './model.ts'
import { identifyModelSource } from './modelbuild.ts'
import { sha256 } from './modelcache.ts'
import { scanDirectory } from './rooms.ts'

const help =
  'Use ./kumo model-check MODEL.glb [ROOM...] [--at LABEL|RECORDING_ID,FRAME | --all] [--pixel X,Y] [--picture NEW.png|NEW.svg] [--json].'
const invalid = (message = help) => new Refusal('invalid_argument', message, 'request')

async function originalFiles(info: ModelInfo, rooms?: string[]) {
  const ids = info.sources.map((s) => s.recordingId)
  if (
    new Set(ids).size !== ids.length ||
    info.sources.some((s) => !s.sha256 || !/^[a-f0-9]{64}$/.test(s.sha256))
  )
    throw new Refusal('invalid_model', 'Use an original Kumo GLB with recording hashes.', 'invalid')
  if (rooms) {
    if (rooms.length !== ids.length)
      throw new Refusal(
        'missing_recording',
        'Supply every source recording once, or omit the list to look up the originals by ID.',
        'request',
        { recordings: ids },
      )
    return rooms
  }
  const directory = await scanDirectory()
  return Promise.all(ids.map(async (id) => (await directory.find(id)).path))
}

async function verify(info: ModelInfo, files: ScanFile[]) {
  let reused = 0
  const parallel = files.length > 1 && availableParallelism() >= 4 && process.availableMemory() >= 4 * 2 ** 30
  const width = parallel ? Math.min(4, Math.floor(availableParallelism() / 2)) : 1
  for (let i = 0; i < files.length; i += width) {
    const batch = files.slice(i, i + width)
    const hashes = await Promise.allSettled(
      batch.map((f) =>
        identifyModelSource(f, parallel, () => {
          reused++
        }),
      ),
    )
    for (const [j, read] of hashes.entries()) {
      if (read.status === 'rejected') throw read.reason
      const { recordingId } = batch[j].opened
      if (info.sources.find((s) => s.recordingId === recordingId)?.sha256 !== read.value)
        throw new Refusal(
          'different_recording',
          'The recording contents changed. Supply the original file for this model or rebuild from the current recordings.',
          'invalid',
          { recordingId },
        )
    }
  }
  return reused
}

export async function renderCheck(
  source: SavedModel,
  rooms: string[] | undefined,
  request: CheckRequest,
  out?: string | false,
) {
  if (request.at !== undefined && request.all) throw invalid('Choose one viewpoint or all reserved frames.')
  const { model, glb } = await loadSavedModel(source)
  const modelSha256 = sha256(glb)
  const paths = await originalFiles(model.info, rooms)
  const files = new Map<string, ScanFile>()
  async function run() {
    const opened = [...files.values()]
    const recordingHashes = await verify(model.info, opened)
    const previous = model.info.refinement?.applied ? await readTracks(modelSha256) : undefined
    const scans = new Map(opened.map((f) => [f.opened.recordingId, f.scan]))
    const check = await checkSurface(model, scans, request, previous)
    const reuse = { recordingHashes, cameraCorrections: check.tracks === previous }
    const { result, scan } = check
    const { frame, recordingId } = result.shown
    async function picture() {
      const pixels = await readPixels(await photo(scan, scan.frames[frame]))
      const view = renderSurface(
        model,
        { look: 'colour', floor: null, cut: false },
        [],
        comparisonCamera(check),
      )
      const preview = await finishPicture(model, view)
      return drawCheck(check, pixels, preview.pixels)
    }
    const comparison = out === false ? null : await picture()
    await Promise.all(opened.map(requireCurrent))
    if (!reuse.cameraCorrections) await keepTracks(modelSha256, check.tracks)
    const jpeg = await outputComparison(comparison, out)
    return { jpeg, result: { ...result, reuse, recordingId, modelSha256, path: out || undefined } }
  }
  function next(i: number): ReturnType<typeof run> {
    if (i === paths.length) return run()
    return withScan(paths[i], (file) => {
      const { recordingId } = file.opened
      if (files.has(recordingId) || !model.info.sources.some((s) => s.recordingId === recordingId))
        throw new Refusal(
          'different_recording',
          'Choose the original recordings used in this model, each once.',
          'request',
          { recordingId, recordings: model.info.sources.map((s) => s.recordingId) },
        )
      files.set(recordingId, file)
      return next(i + 1)
    })
  }
  return next(0)
}

function checkAt(s?: string): ModelFrame | string | undefined {
  if (s === undefined) return
  const [recordingId, index, ...rest] = s.split(',')
  if (!recordingId.trim() || rest.length) throw invalid()
  if (index === undefined) return s
  const frame = Number(index)
  if (!/^\d+$/.test(index) || !Number.isSafeInteger(frame)) throw invalid()
  return { recordingId, frame }
}

function checkPixel(s?: string): Pixel | undefined {
  if (s === undefined) return
  if (!/^\d+,\d+$/.test(s)) throw invalid('Choose an upright photo pixel with --pixel X,Y.')
  const [x, y] = s.split(',').map(Number)
  return [x, y]
}

export async function modelCheck(argv: string[]) {
  function parse() {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        at: { type: 'string' },
        all: { type: 'boolean' },
        pixel: { type: 'string' },
        picture: { type: 'string' },
        json: { type: 'boolean' },
      },
    })
  }
  let args: ReturnType<typeof parse>
  try {
    args = parse()
  } catch {
    throw invalid()
  }
  const {
    values,
    positionals: [file, ...rooms],
  } = args
  if (!file || rooms.length > 12) throw invalid()
  const out = await comparisonPath(values.picture)
  const { result } = await renderCheck(
    { file },
    rooms.length ? rooms : undefined,
    { at: checkAt(values.at), all: values.all, pixel: checkPixel(values.pixel) },
    out,
  )
  return result
}
