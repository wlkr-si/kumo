import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { alignRecordings, readForAlignment } from '../core/align.ts'
import type { Scan } from '../core/capture.ts'
import { applied, readNotes } from '../core/corrections.ts'
import { type GapBatch, gaps } from '../core/foreground.ts'
import { type BlockBatch, integrate } from '../core/fusion.ts'
import { damagedNote, damagedSections } from '../core/geometry.ts'
import { planForHome } from '../core/home.ts'
import { boxOf, instances, labels, measured } from '../core/inventory.ts'
import { type OpenedScan, RecordingError, Refusal } from '../core/recording.ts'
import { offsets, type ShapeBatch } from '../core/shape.ts'
import type { Named } from '../core/things.ts'
import { observe, type VertexBatch } from '../core/witness.ts'
import { withScan } from './files.ts'
import { digestOf } from './kept.ts'
import { settingsFolder } from './rooms.ts'

type Room = { path: string; name: string; recordingId: string }
type Listed = { inventory: Named; notes: string[] }
type Sent = { inventory: Omit<Named, 'whose'>; notes: string[] }
type Failed = { failed: RecordingError['issue'] & { details: Record<string, unknown> } }
export type Apart<T> = { made: Promise<T>; stop: () => void }
type Listing = Apart<Listed> & { names: string | null }
type Task =
  | { do: 'gaps'; part: GapBatch }
  | { do: 'integrate'; part: BlockBatch }
  | { do: 'offsets'; part: ShapeBatch }
  | { do: 'observe'; part: VertexBatch }
  | { do: 'list'; room: Room; names: string | null }
  | { do: 'fit'; from: string; to: string }
  | { do: 'plan' | 'digest'; path: string; recordingId: string; stamp: string }
export type Fit = Pick<ReturnType<typeof alignRecordings>, 'transform' | 'uncertainty'>

async function namesIn(recordingId: string) {
  try {
    return await readFile(join(settingsFolder(), 'things', `${recordingId}.json`), 'utf8')
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException
    if (code === 'ENOENT') return null
    throw new Refusal(
      'corrections_unreadable',
      `Kumo cannot read its names and corrections (${code}).`,
      'request',
    )
  }
}

function notesFrom(raw: string, recordingId: string) {
  let value: unknown = null
  try {
    value = JSON.parse(raw)
  } catch {}
  return readNotes(value, recordingId)
}

async function listHere({ name, recordingId }: Room, opened: OpenedScan, scan: Scan, names: string | null) {
  const base = await instances(opened, scan)
  const kept = names === null ? null : notesFrom(names, recordingId)
  const same = !!kept && kept.recording.sha256 === (await digestOf(scan))
  const found = applied(base.cloud, base.all, same ? kept.edits : [], (points) => boxOf(base, points))
  const damaged = scan.meshes.length ? await damagedSections(scan).catch(() => 0) : 0
  const notes = [
    ...(kept && !same
      ? [`Names given to things in ${name} were made on a different copy, so they were not used.`]
      : []),
    ...(damaged ? [`${name}: ${damagedNote(damaged)} Things there may be missing.`] : []),
  ]
  const inventory = {
    ...(await measured(opened, scan, base, found.all)),
    names: found.names,
    rejected: found.rejected,
  }
  return { inventory, notes }
}

export function apart<T>(task: Task): Apart<T> {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { task },
    resourceLimits: task.do === 'plan' ? { maxYoungGenerationSizeMb: 24 } : undefined,
  })
  const made = new Promise<T>((resolve, reject) => {
    worker.once('error', reject)
    worker.once('exit', () => reject(new Error('A part of the work stopped early.')))
    worker.once('message', (sent: { done: T } | Failed) => {
      if ('done' in sent) return resolve(sent.done)
      const { code, message, kind, details } = sent.failed
      reject(new Refusal(code, message, kind, details))
    })
  })
  made.catch(() => {})
  return { made, stop: () => void worker.terminate() }
}

function listApart(room: Room, names: string | null) {
  const { made, stop } = apart<Sent>({ do: 'list', room, names })
  const whole = made.then(({ inventory, notes }) => ({
    inventory: { ...inventory, whose: labels(inventory.cloud, inventory.owned) },
    notes,
  }))
  return { made: whole, stop }
}

const listings = new WeakMap<Scan, Listing>()

export async function listing(room: Room, opened: OpenedScan, scan: Scan, apart = false): Promise<Listing> {
  const names = await namesIn(room.recordingId)
  const held = listings.get(scan)
  if (held?.names === names) return held
  const next: Listing = {
    names,
    ...(apart ? listApart(room, names) : { made: listHere(room, opened, scan, names), stop: () => {} }),
  }
  listings.set(scan, next)
  next.made.catch(() => listings.delete(scan))
  return next
}

async function carryOut(task: Task) {
  if (task.do === 'gaps') return gaps(task.part)
  if (task.do === 'integrate') return integrate(task.part)
  if (task.do === 'offsets') return offsets(task.part)
  if (task.do === 'observe') return observe(task.part)
  if ('path' in task)
    return withScan(task.path, async ({ opened, scan, stamp }) => {
      if (stamp !== task.stamp || opened.recordingId !== task.recordingId)
        throw new Refusal('recording_changed', 'The file changed while Kumo was reading it. Try again.', 'invalid')
      return task.do === 'digest' ? digestOf(scan) : planForHome(opened, scan)
    })
  if (task.do === 'list') {
    const { inventory, notes } = await withScan(task.room.path, ({ opened, scan }) =>
      listHere(task.room, opened, scan, task.names),
    )
    const { whose: _, ...plain } = inventory
    return { inventory: plain, notes }
  }
  const [from, to] = [task.from, task.to].map((path) =>
    withScan(path, ({ opened, scan }) => readForAlignment(scan, opened.recordingId)),
  )
  const { transform, uncertainty } = alignRecordings(await from, await to)
  return { transform, uncertainty }
}

if (!isMainThread && workerData?.task)
  carryOut(workerData.task).then(
    (done) => parentPort?.postMessage({ done }),
    (e) => {
      if (!(e instanceof RecordingError)) throw e
      parentPort?.postMessage({ failed: { ...e.issue, details: e instanceof Refusal ? e.details : {} } })
    },
  )
