import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { deserialize, serialize } from 'node:v8'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type { Compared, HomePlan } from '../core/home.ts'
import type { landmarks } from '../core/landmark.ts'
import { recordingMark } from '../core/places.ts'
import type { PreparedPlan } from '../core/plan.ts'
import type { CameraTrack } from '../core/reframe.ts'
import { type RoomCloud, roomCloud, sharedCloud } from '../core/view.ts'
import type { ScanFile } from './files.ts'
import { requireCurrent } from './kept.ts'
import { settingsFolder } from './rooms.ts'

const lifetime = (folder: Folder) => (folder === 'room-points' ? 7 : 90) * 86_400_000
const maxCloud = 72 * 1024 * 1024
const pointsBudget = 128 * 1024 * 1024
const maxPlans = 24
const maxPacked = 4 * 1024 * 1024
const maxRaw = 96 * 1024 * 1024
type Folder = 'alignments' | 'home-plans' | 'walk-sums' | 'room-points' | 'model-refs'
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
  const oldest = Date.now() - lifetime(folder)
  const plans: { path: string; time: number; size: number }[] = []
  const pattern = folder === 'alignments' ? /^[0-9a-f]{32}\.json$/ : /^[0-9a-f]{32}\.bin$/
  for (const name of await readdir(root)) {
    const temporary =
      folder === 'room-points' && /^\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.part$/.test(name)
    if (!pattern.test(name) && !temporary) continue
    const path = join(root, name)
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) continue
    const time = info.mtimeMs
    if (time < oldest) await rm(path, { force: true })
    else if (!temporary && folder !== 'alignments') plans.push({ path, time, size: info.size })
  }
  plans.sort((a, b) => b.time - a.time)
  let used = 0
  for (const [i, { path, size }] of plans.entries()) {
    used += size
    if (i >= maxPlans || (folder === 'room-points' && used > pointsBudget)) await rm(path, { force: true })
  }
}

async function keep(folder: Folder, key: string, bytes: Uint8Array | string) {
  const root = folderOf(folder)
  const temporary = join(root, `.${randomUUID()}.part`)
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (folder === 'room-points') {
      const { bavail, blocks, bsize } = await statfs(root)
      if ((bavail - blocks * 0.05) * bsize < bytes.length) return
    }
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
  const limit = folder === 'room-points' ? maxCloud : maxPacked
  if (!info.isFile() || info.mtimeMs < Date.now() - lifetime(folder) || info.size > limit) return null
  return readFile(path)
}

const checksum = (key: string, bytes: Buffer | string) => createHash('sha256').update(key).update(bytes).digest()

function validCloud(cloud: RoomCloud, frames: number) {
  const { positions, normals, colors, radii, confidence, reached, bounds, stats } = cloud
  if (!(radii instanceof Float32Array) || !radii.length) return false
  const count = radii.length
  return (
    positions instanceof Float32Array &&
    positions.length === 3 * count &&
    normals instanceof Int8Array &&
    normals.length === 3 * count &&
    colors instanceof Uint8Array &&
    colors.length === 3 * count &&
    confidence instanceof Uint8Array &&
    confidence.length === count &&
    Array.isArray(reached) &&
    reached.length === frames &&
    reached.at(-1) === count &&
    reached.every((end, i) => Number.isInteger(end) && end >= (reached[i - 1] ?? 0)) &&
    Array.isArray(bounds) &&
    bounds.length === 6 &&
    bounds.every(Number.isFinite) &&
    stats.voxel > 0 &&
    Number.isFinite(stats.voxel) &&
    Number.isInteger(stats.valid) &&
    Number.isInteger(stats.high) &&
    (stats.minConfidence === 0 || stats.minConfidence === 1)
  )
}

async function readPoints(key: string, frames: number): Promise<RoomCloud | undefined> {
  try {
    const data = await read('room-points', key)
    if (!data || data.length <= 32) return
    const bytes = data.subarray(32)
    if (!checksum(key, bytes).equals(data.subarray(0, 32))) return
    const cloud: RoomCloud = deserialize(bytes)
    if (validCloud(cloud, frames)) return cloud
  } catch {}
}

export function cachedPoints(file: ScanFile, build = () => roomCloud(file.scan, {})) {
  const { scan } = file
  return sharedCloud(scan, async () => {
    const { key } = await planKey(file)
    const known = await readPoints(key, scan.frames.length)
    if (known) return known
    const cloud = await build()
    await requireCurrent(file)
    if (cloud.radii.length && process.availableMemory() > 4 * maxCloud) {
      try {
        const bytes = serialize(cloud)
        if (bytes.length + 32 <= maxCloud)
          await keep('room-points', key, Buffer.concat([checksum(key, bytes), bytes]))
      } catch {}
    }
    return cloud
  })
}

export async function walkDigest(stamp: string, calculate: () => Promise<string>, onReuse?: () => void) {
  const key = await cacheKey('walk', stamp)
  try {
    const data = await read('walk-sums', key)
    if (data?.length === 64) {
      const digest = data.subarray(32)
      if (checksum(key, digest).equals(data.subarray(0, 32))) {
        onReuse?.()
        return digest.toString('hex')
      }
    }
  } catch {}
  const hex = await calculate()
  const digest = Buffer.from(hex, 'hex')
  await keep('walk-sums', key, Buffer.concat([checksum(key, digest), digest]))
  return hex
}

type RecordFolder = 'alignments' | 'model-refs'

function keepRecord(folder: RecordFolder, key: string, value: object) {
  const digest = checksum(key, JSON.stringify(value)).toString('hex')
  return keep(folder, key, JSON.stringify({ ...value, digest }))
}

async function readRecord(folder: RecordFolder, key: string) {
  try {
    const data = await read(folder, key)
    if (!data) return null
    const { digest, ...value } = JSON.parse(data.toString('utf8'))
    return checksum(key, JSON.stringify(value)).toString('hex') === digest ? value : null
  } catch {
    return null
  }
}

export function keepComparison(key: string, value: Compared) {
  return keepRecord('alignments', key, value)
}

export function readComparison(key: string): Promise<unknown> {
  return readRecord('alignments', key)
}

const trackKey = (modelSha256: string) => cacheKey('model-tracks', process.version, modelSha256)

export async function readTracks(modelSha256: string): Promise<CameraTrack[] | undefined> {
  const saved = await readRecord('model-refs', await trackKey(modelSha256))
  if (Array.isArray(saved?.tracks)) return saved.tracks
}

export async function keepTracks(modelSha256: string, tracks: CameraTrack[]) {
  if (tracks.length) await keepRecord('model-refs', await trackKey(modelSha256), { tracks })
}

export function rememberExport(key: string, path: string, bytes: number, sha256: string) {
  return keepRecord('model-refs', key, { path, bytes, sha256 })
}

export async function exportReference(key: string) {
  const ref = await readRecord('model-refs', key)
  if (
    ref &&
    typeof ref.path === 'string' &&
    Number.isSafeInteger(ref.bytes) &&
    ref.bytes > 0 &&
    typeof ref.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(ref.sha256)
  )
    return { path: ref.path as string, bytes: ref.bytes as number, sha256: ref.sha256 as string }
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
