import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { refine, sampleTrack, type TrackInput } from '../core/refinement.ts'
import type { Home } from '../core/home.ts'
import { type PointFrame, previewLocation, previewSize, sampleHome } from '../core/homepoints.ts'
import { homeIndex, type HomePage } from '../core/homeview.ts'
import { Refusal } from '../core/recording.ts'
import { uprightTurn } from '../core/upright.ts'
import { depthFrame } from '../core/walkframes.ts'
import { encodeTexture } from './draw.ts'
import { withScan } from './files.ts'
import { cachedPage, data, inert, place } from './open.ts'
import { png } from './view.ts'

type Input = { path: string; recordingId: string; stamp: string }
async function framePreviews(source: number, frames: PointFrame[], images: Map<number, Uint8Array>) {
  const rgba = new Uint8Array(previewSize * previewSize * 4)
  const parts: string[] = []
  let id = '',
    height = 0
  const finish = async () => {
    const bytes = rgba.subarray(0, previewSize * height * 4)
    parts.push(data(id, await encodeTexture({ width: previewSize, height, rgba: bytes })))
  }
  for (const [index, frame] of frames.entries()) {
    const box = previewLocation(source, index, frame)
    const pixels = images.get(frame.index)
    if (!pixels || pixels.length !== 4 * box.width * box.height)
      throw new Refusal(
        'missing_preview',
        'Could not prepare the selected camera frame. Export without --previews.',
        'invalid',
      )
    if (id && box.id !== id) {
      await finish()
      rgba.fill(0)
      height = 0
    }
    height = Math.max(height, box.y + box.height)
    id = box.id
    const stride = 4 * box.width
    for (let y = 0; y < box.height; y++)
      rgba.set(pixels.subarray(y * stride, (y + 1) * stride), 4 * ((box.y + y) * previewSize + box.x))
  }
  if (id) await finish()
  return parts
}

export async function buildHomePage(
  home: Home,
  members: Input[],
  title: string,
  omitted: number,
  previews = false,
  refineWalks = false,
) {
  const template = await readFile(new URL('./home.html', import.meta.url), 'utf8').catch(() => null)
  const slot = '<script id="home-data" type="application/json"></script>'
  if (!template?.includes(slot))
    throw new Refusal('missing_viewer', 'The home page template is missing. Run npm run build.', 'missing')
  const { groups, sources, views } = homeIndex(home)
  const page: HomePage = {
    kind: 'kumo-home',
    version: 1,
    title,
    omitted,
    groups,
    sources: [],
    views,
    previews,
  }
  const parts: string[] = []
  const inputs = new Map<string, TrackInput>()
  for (const [i, source] of sources.entries()) {
    const member = members.find((m) => m.recordingId === source.recordingId)
    if (!member)
      throw new Refusal(
        'missing_recording',
        'A recording in this home is missing. Open the home again.',
        'missing',
      )
    await withScan(member.path, async ({ opened, stamp, scan }) => {
      if (opened.recordingId !== source.recordingId || stamp !== member.stamp)
        throw new Refusal(
          'recording_changed',
          'The file changed while Kumo was reading it. Try again.',
          'invalid',
        )
      const track = refineWalks ? sampleTrack(scan, source.recordingId, source.transform) : null
      const { bytes, images, ...sample } = await sampleHome(scan, sources.length, previews, track?.add)
      if (track) inputs.set(source.recordingId, track.walk)
      if (!sample.count)
        throw new Refusal(
          'no_samples',
          'There are no usable depth points with a camera pose in this recording. Omit the page or use a scan with depth.',
          'unavailable',
          { recordingId: source.recordingId },
        )
      page.sources.push({ ...source, ...sample, synthetic: scan.info.source === 'synthetic' })
      parts.push(data(`points-${i}`, gzipSync(bytes, { level: 1 })))
      if (previews) parts.push(...(await framePreviews(i, sample.frames, images)))
      for (const [j, view] of views.entries()) {
        if (view.to.recordingId !== source.recordingId) continue
        const f = scan.frames[view.picture]
        const sample = await depthFrame(scan, view.picture, {
          held: false,
          step: Math.ceil(Math.max(f.width, f.height) / 160),
        })
        const turn = uprightTurn(scan, view.picture)
        parts.push(data(`area-${j}-${turn}`, png(sample)))
      }
    })
  }
  if (refineWalks) {
    page.refinements = groups.map(({ group }) => {
      const walks = sources
        .filter((s) => s.group === group)
        .map((s) => inputs.get(s.recordingId) as TrackInput)
      const ids = new Set(walks.map((w) => w.recordingId))
      const pairs = home.joins.flatMap(({ how, found }) =>
        how === 'computed' && found?.walk && ids.has(found.from) && ids.has(found.to)
          ? [{ from: found.from, to: found.to }]
          : [],
      )
      return refine(group, walks, pairs)
    })
  }
  const summaries = page.refinements?.map(({ tracks, ...r }) => ({
    ...r,
    tracks: tracks.map(({ recordingId, breaks, knots }) => ({ recordingId, breaks, frames: knots.length })),
  }))
  const header = `<script id="home-data" type="application/json">${inert(page)}</script>`
  const html = template.replace(slot, () => [header, ...parts].join('\n'))
  const key = `home-${createHash('sha256').update(html).digest('hex').slice(0, 24)}`
  return async (out: string | true) => {
    const path = out === true ? await cachedPage(key) : out
    await place(html, path, out === true)
    return {
      path,
      bytes: Buffer.byteLength(html),
      ...(summaries ? { refinements: summaries } : {}),
      previews,
      groups,
      omitted,
      sources: page.sources.map(({ frames, transform: _, ...s }) => ({ ...s, frames: frames.length })),
      views: views.map(({ id, group, floor, showOverlap, radiusMetres, crossCheck }) => ({
        id,
        group,
        floor,
        showOverlap,
        radiusMetres,
        crossCheck,
      })),
      use: 'inspection-only' as const,
    }
  }
}
