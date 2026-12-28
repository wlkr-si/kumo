import { availableParallelism } from 'node:os'
import { photo, type Scan } from '../core/capture.ts'
import type { TextureSource } from '../core/detailmap.ts'
import { type ModelSurface, modelSurface, type SurfaceWorkers } from '../core/model.ts'
import { modelGLB, modelInfo, modelPhotoKey } from '../core/modelasset.ts'
import type { ModelStop } from '../core/modelstops.ts'
import { RecordingError, Refusal } from '../core/recording.ts'
import type { Choice } from '../core/texture.ts'
import { balancePhotos } from '../core/texels.ts'
import { type ScanFile, withScan } from './files.ts'
import { type HomeRequest, loadHome, requireCurrent } from './home.ts'
import { changed, digestOf } from './kept.ts'
import { modelKey, sha256, verifiedExport } from './modelcache.ts'
import { paintGroups } from './paint.ts'
import { apart } from './side.ts'

export async function modelTextures(
  { geometry, groups, recordings, colours }: ModelSurface,
  scans: Map<string, Scan>,
) {
  function scanFor(source: TextureSource) {
    const scan = source.recordingId && scans.get(source.recordingId)
    if (!scan) throw changed()
    return scan
  }
  const balances = await balancePhotos(
    groups,
    geometry.support.length,
    scanFor,
    recordings.length > 1,
    colours,
  )
  const photos = new Map<string, Uint8Array>()
  await paintGroups(groups, async (_, { texture, indices }, submit) => {
    if (!texture) return
    const { source } = texture
    const scan = scanFor(source)
    const balance = balances.get(source)
    if (!balance) throw new Error('Missing photo balance')
    const bytes = await photo(scan, scan.frames[source.frame])
    const { jpeg } = await submit({ bytes, texture, indices, balance, retain: false, visible: false })
    photos.set(modelPhotoKey(source), jpeg)
  })
  return photos
}

export async function identifyModelSource({ path, stamp, opened, scan }: ScanFile, parallel: boolean) {
  if (parallel && scan.source.size >= 256 * 1024 * 1024) {
    try {
      return await digestOf(scan, () => {
        const { made, stop } = apart<string>({ do: 'digest', path, stamp, recordingId: opened.recordingId })
        return made.finally(stop)
      })
    } catch (e) {
      if (e instanceof RecordingError) throw e
    }
  }
  return digestOf(scan)
}

function workers(): SurfaceWorkers | undefined {
  const count = Math.min(3, Math.floor(availableParallelism() / 2))
  if (count < 2 || process.availableMemory() < 4 * 2 ** 30) return
  return {
    count,
    async integrate(part) {
      const { made, stop } = apart<void>({ do: 'integrate', part })
      return made.finally(stop)
    },
    async observe(part) {
      const { made, stop } = apart<Choice[]>({ do: 'observe', part })
      return made.finally(stop)
    },
  }
}

export async function buildModel(request: Pick<HomeRequest, 'rooms' | 'place'>, stops?: ModelStop[]) {
  const { home, members, leftOut } = await loadHome(request, undefined, identifyModelSource)
  if (leftOut.length)
    throw new Refusal(
      'incomplete_home',
      'Some recordings could not be placed. Choose a connected set of depth recordings.',
      'unavailable',
      { leftOut },
    )
  const key = await modelKey(home, members, stops)
  const previous = await verifiedExport(key, '.glb')
  const scans = new Map<string, Scan>()
  const hashes = new Map<string, string>()
  async function read(i: number): Promise<Uint8Array> {
    const input = members[i]
    if (input)
      return withScan(input.path, ({ opened, scan, stamp }) => {
        if (input.stamp !== stamp || input.recordingId !== opened.recordingId || !input.sha256)
          throw changed()
        scans.set(input.recordingId, scan)
        hashes.set(input.recordingId, input.sha256)
        return read(i + 1)
      })
    const surface = await modelSurface(home, scans, workers())
    const info = await modelInfo(surface, hashes, stops)
    const photos = await modelTextures(surface, scans)
    return modelGLB(info, surface, photos)
  }
  const glb = previous?.bytes ?? (await read(0))
  await Promise.all(members.map(requireCurrent))
  return { glb, members, key, hash: previous?.sha256 ?? sha256(glb), reused: !!previous }
}
