import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { deserialize, serialize } from 'node:v8'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type { Compared, HomePlan } from '../core/home.ts'
import type { landmarks } from '../core/landmark.ts'
import { recordingMark } from '../core/places.ts'
import type { PreparedPlan } from '../core/plan.ts'
import type { ScanFile } from './files.ts'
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

export async function planKey({ opened, scan, stamp }: ScanFile) {
  const mark = await recordingMark(opened, scan.source)
  return { key: await cacheKey(opened.recordingId, mark ?? '', stamp), mark }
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

type KeptPlan = (PreparedPlan | HomePlan) & { points?: Awaited<ReturnType<typeof landmarks>> }

function packThings(things: PreparedPlan['things']) {
  return things.map(({ triangles, ...thing }) => {
    const steps = new Uint32Array(triangles.length)
    for (let i = 0; i < steps.length; i++) steps[i] = triangles[i] - (triangles[i - 1] ?? 0)
    return { ...thing, steps }
  })
}

function unpackThings(things: ReturnType<typeof packThings>) {
  return things.map(({ steps, ...thing }) => {
    let index = 0
    const triangles = new Array<number>(steps.length)
    for (let i = 0; i < steps.length; i++) triangles[i] = index += steps[i]
    return { ...thing, triangles }
  })
}

export async function keepPlan(key: string, value: KeptPlan) {
  try {
    const { plan, things, points } = value
    const home = 'doorFaces' in value ? { doorFaces: value.doorFaces, revisit: value.revisit } : {}
    const raw = serialize({ plan, things: packThings(things), points, ...home })
    if (raw.length > maxRaw) return
    const bytes = deflateRawSync(raw, { level: 1 })
    if (bytes.length + 32 <= maxPacked)
      await keep('home-plans', key, Buffer.concat([checksum(key, bytes), bytes]))
  } catch {}
}

export async function readPlan(key: string, recordingId: string): Promise<KeptPlan | undefined> {
  try {
    const data = await read('home-plans', key)
    if (!data || data.length <= 32) return
    const bytes = data.subarray(32)
    if (!checksum(key, bytes).equals(data.subarray(0, 32))) return
    const saved: Omit<KeptPlan, 'things'> & { things: ReturnType<typeof packThings> } = deserialize(
      inflateRawSync(bytes, { maxOutputLength: maxRaw }),
    )
    const { plan, things, points } = saved
    if (plan.kind !== 'plan' || plan.recordingId !== recordingId || !Array.isArray(things)) return
    if ('doorFaces' in saved && !Array.isArray(saved.doorFaces)) return
    if (points !== undefined && !(points instanceof Map)) return
    if (things.some((thing) => !(thing.steps instanceof Uint32Array))) return
    return { ...saved, things: unpackThings(things) }
  } catch {
    return
  }
}
