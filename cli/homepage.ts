import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import type { Home } from '../core/home.ts'
import { sampleHome } from '../core/homepoints.ts'
import { homeIndex, type HomePage } from '../core/homeview.ts'
import { Refusal } from '../core/recording.ts'
import { uprightTurn } from '../core/upright.ts'
import { depthFrame } from '../core/walkframes.ts'
import { withScan } from './files.ts'
import { cachedPage, data, inert, place } from './open.ts'
import { png } from './view.ts'

type Input = { path: string; recordingId: string; stamp: string }
export async function buildHomePage(home: Home, members: Input[], title: string, omitted: number) {
  const template = await readFile(new URL('./home.html', import.meta.url), 'utf8').catch(() => null)
  const slot = '<script id="home-data" type="application/json"></script>'
  if (!template?.includes(slot))
    throw new Refusal('missing_viewer', 'The home page template is missing. Run npm run build.', 'missing')
  const { groups, sources, views } = homeIndex(home)
  const page: HomePage = { kind: 'kumo-home', version: 1, title, omitted, groups, sources: [], views }
  const parts: string[] = []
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
      const { bytes, ...sample } = await sampleHome(scan, sources.length)
      if (!sample.count)
        throw new Refusal(
          'no_samples',
          'There are no usable depth points with a camera pose in this recording. Omit the page or use a scan with depth.',
          'unavailable',
          { recordingId: source.recordingId },
        )
      page.sources.push({ ...source, ...sample, synthetic: scan.info.source === 'synthetic' })
      parts.push(data(`points-${i}`, gzipSync(bytes, { level: 1 })))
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
  const header = `<script id="home-data" type="application/json">${inert(page)}</script>`
  const html = template.replace(slot, () => [header, ...parts].join('\n'))
  const key = `home-${createHash('sha256').update(html).digest('hex').slice(0, 24)}`
  return async (out: string | true) => {
    const path = out === true ? await cachedPage(key) : out
    await place(html, path, out === true)
    return {
      path,
      bytes: Buffer.byteLength(html),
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
