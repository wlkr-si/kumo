import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { deserialize, serialize } from 'node:v8'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type { Compared, HomePlan } from '../core/home.ts'
import { settingsFolder } from './rooms.ts'

const lifetime = 90 * 86_400_000
const maxPlans = 24
const maxPacked = 4 * 1024 * 1024
const maxRaw = 96 * 1024 * 1024
type Folder = 'alignments' | 'home-plans' | 'walk-sums'
const folderOf = (folder: Folder) =>
  join(process.env.KUMO_HOME ? settingsFolder() : join(homedir(), 'Library', 'Caches', 'Kumo'), folder)
const nameOf = (folder: Folder, key: string) => `${key}.${folder === 'alignments' ? 'json' : 'bin'}`

let build: Promise<string> | undefined

export async function cacheKey(...parts: string[]) {
  build ??= import.meta.url.endsWith('.ts')
    ? Promise.resolve(randomUUID())
    : readFile(new URL(import.meta.url))
        .then((bytes) => createHash('sha256').update(bytes).digest('hex'))
        .catch(() => randomUUID())
  return createHash('sha256').update([await build, ...parts].join(' ')).digest('hex').slice(0, 32)
}

async function trim(folder: Folder) {
  const root = folderOf(folder)
  const oldest = Date.now() - lifetime
  const plans: { path: string; time: number }[] = []
  const pattern = folder === 'alignments' ? /^[0-9a-f]{32}\.json$/ : /^[0-9a-f]{32}\.bin$/
  for (const name of await readdir(root)) {
    if (!pattern.test(name)) continue
    const path = join(root, name)
    const time = (await stat(path)).mtimeMs
    if (time < oldest) await rm(path, { force: true })
    else if (folder !== 'alignments') plans.push({ path, time })
  }
  plans.sort((a, b) => b.time - a.time)
  for (const { path } of plans.slice(maxPlans)) await rm(path, { force: true })
}

async function keep(folder: Folder, key: string, bytes: Uint8Array | string) {
  const root = folderOf(folder)
  const temporary = join(root, `.${randomUUID()}.part`)
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    await rename(temporary, join(root, nameOf(folder, key)))
    await trim(folder)
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function read(folder: Folder, key: string) {
  const path = join(folderOf(folder), nameOf(folder, key))
  const info = await stat(path)
  if (!info.isFile() || info.mtimeMs < Date.now() - lifetime || info.size > maxPacked) return null
  return readFile(path)
}

const checksum = (key: string, bytes: Buffer | string) => createHash('sha256').update(key).update(bytes).digest()

export async function walkDigest(stamp: string, calculate: () => Promise<string>) {
  const key = await cacheKey('walk', stamp)
  try {
    const data = await read('walk-sums', key)
    if (data?.length === 64) {
      const digest = data.subarray(32)
      if (checksum(key, digest).equals(data.subarray(0, 32))) return digest.toString('hex')
    }
  } catch {}
  const hex = await calculate()
  const digest = Buffer.from(hex, 'hex')
  await keep('walk-sums', key, Buffer.concat([checksum(key, digest), digest]))
  return hex
}

export function keepComparison(key: string, value: Compared) {
  const digest = checksum(key, JSON.stringify(value)).toString('hex')
  return keep('alignments', key, JSON.stringify({ ...value, digest }))
}

export async function readComparison(key: string): Promise<unknown> {
  try {
    const data = await read('alignments', key)
    if (!data) return null
    const { digest, ...value } = JSON.parse(data.toString('utf8'))
    return checksum(key, JSON.stringify(value)).toString('hex') === digest ? value : null
  } catch {
    return null
  }
}

export async function keepPlan(key: string, { plan, doorFaces, revisit }: HomePlan) {
  try {
    const raw = serialize({ plan, doorFaces, revisit })
    if (raw.length > maxRaw) return
    const bytes = deflateRawSync(raw, { level: 1 })
    if (bytes.length + 32 <= maxPacked)
      await keep('home-plans', key, Buffer.concat([checksum(key, bytes), bytes]))
  } catch {}
}

export async function readPlan(key: string, recordingId: string): Promise<HomePlan | undefined> {
  try {
    const data = await read('home-plans', key)
    if (!data || data.length <= 32) return
    const bytes = data.subarray(32)
    if (!checksum(key, bytes).equals(data.subarray(0, 32))) return
    const saved: HomePlan = deserialize(inflateRawSync(bytes, { maxOutputLength: maxRaw }))
    if (saved.plan.kind !== 'plan' || saved.plan.recordingId !== recordingId) return
    return saved
  } catch {
    return
  }
}
