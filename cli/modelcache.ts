import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import type { Home } from '../core/home.ts'
import { homeIndex } from '../core/homeview.ts'
import type { ModelStop } from '../core/modelstops.ts'
import { modelByteLimit } from '../core/readmodel.ts'
import { cacheKey, exportReference } from './homecache.ts'

export const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')

export async function modelKey(
  home: Home,
  members: { recordingId: string; sha256?: string }[],
  stops: ModelStop[] = [],
) {
  if (members.some((m) => !m.sha256)) return
  const hashes = members.map((m) => [m.recordingId, m.sha256])
  const { groups, sources } = homeIndex(home)
  try {
    const files = ['./paint.mjs', './kumo-picture', './kumo-frame']
    const programs = await Promise.all(
      files.map(async (f) => sha256(await readFile(new URL(f, import.meta.url)))),
    )
    return await cacheKey(
      'model',
      process.version,
      ...programs,
      JSON.stringify([hashes, groups, sources, home.joins, stops]),
    )
  } catch {
    return
  }
}

export async function verifiedExport(key: string | undefined, extension: '.glb' | '.html') {
  if (!key) return
  try {
    const ref = await exportReference(key)
    const limit = extension === '.glb' ? modelByteLimit : 512 * 1024 * 1024
    if (!ref || !isAbsolute(ref.path) || extname(ref.path).toLowerCase() !== extension || ref.bytes > limit)
      return
    const file = await open(ref.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size !== ref.bytes) return
      const bytes = await file.readFile()
      if (bytes.length === ref.bytes && sha256(bytes) === ref.sha256) return { bytes, sha256: ref.sha256 }
    } finally {
      await file.close()
    }
  } catch {
    return
  }
}
