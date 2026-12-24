import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { settingsFolder } from './rooms.ts'

const keptDays = 30
const ours = /^[a-z_]+-[0-9a-f]{8}-[0-9a-f]{12}\.(jpg|png)$/

const folder = () =>
  process.env.KUMO_HOME
    ? join(settingsFolder(), 'pictures')
    : join(homedir(), 'Library', 'Caches', 'Kumo', 'pictures')

async function clear(from: string) {
  const oldest = Date.now() - keptDays * 86_400_000
  for (const name of await readdir(from)) {
    if (!ours.test(name)) continue
    const path = join(from, name)
    if ((await stat(path)).mtimeMs < oldest) await rm(path, { force: true })
  }
}

export async function keepPicture(kind: string, recordingId: string, image: Buffer) {
  const into = folder()
  const temporary = join(into, `.${randomUUID()}.part`)
  const mark = createHash('sha256').update(image).digest('hex').slice(0, 12)
  const id = recordingId.slice(recordingId.indexOf('-') + 1).slice(0, 8)
  const path = join(into, `${kind}-${id}-${mark}.${image[0] === 0x89 ? 'png' : 'jpg'}`)
  try {
    await mkdir(into, { recursive: true, mode: 0o700 })
    await chmod(into, 0o700)
    await writeFile(temporary, image, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined)
    return null
  }
  await clear(into).catch(() => undefined)
  return path
}
