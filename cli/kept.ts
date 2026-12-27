import { createHash } from 'node:crypto'
import { type BigIntStats, constants } from 'node:fs'
import { type FileHandle, open, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Scan, Source } from '../core/capture.ts'
import type { OpenedContinuous } from '../core/continuous.ts'
import { type Opened, openRecording, RecordingError, Refusal } from '../core/recording.ts'
import { fileRefusal, fileSource } from './files.ts'

export type Keeping = { scans: number; idleMs: number; bytes: number }
type Held = { opened: Opened | OpenedContinuous; scan?: Scan; stamp: string }
type Entry = {
  stamp: string
  source: Source
  users: number
  file?: FileHandle
  held?: Promise<Held>
  idle?: NodeJS.Timeout
}

const kept = new Map<string, Entry>()
let keeping: Keeping = { scans: 0, idleMs: 0, bytes: 0 }

const digests = new WeakMap<Scan, Promise<string>>()

async function hashOf({ source }: Scan) {
  const hash = createHash('sha256')
  for (let at = 0; at < source.size; at += 1 << 23)
    hash.update(await source.bytes(at, Math.min(1 << 23, source.size - at)))
  return hash.digest('hex')
}

export function digestOf(scan: Scan) {
  let digest = digests.get(scan)
  if (!digest) {
    digest = hashOf(scan)
    digests.set(scan, digest)
    digest.catch(() => digests.delete(scan))
  }
  return digest
}

export function keepScans(wanted: Keeping = { scans: 3, idleMs: 600_000, bytes: 2_000_000_000 }) {
  keeping = wanted
}

function entryFor(stamp: string, size: number) {
  const entry: Entry = {
    stamp,
    users: 0,
    source: { size, bytes: (offset, n) => fileSource(entry.file as FileHandle, size).bytes(offset, n) },
  }
  return entry
}

export const fileStamp = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) =>
  [dev, ino, size, mtimeNs, ctimeNs].join()

export const changed = () => new Refusal('recording_changed', 'The file changed while Kumo was reading it. Try again.', 'invalid')

export async function requireCurrent({ path, stamp }: { path: string; stamp: string }) {
  const now = await stat(path, { bigint: true }).then(fileStamp, () => null)
  if (now !== stamp) throw changed()
}

async function read({ source, stamp }: Entry): Promise<Held> {
  const opened = await openRecording(source, { video: true, continuous: true })
  return { stamp, opened, scan: 'index' in opened ? { ...opened.index, source } : undefined }
}

function drop(path: string) {
  clearTimeout(kept.get(path)?.idle)
  kept.delete(path)
}

function forget(path: string, entry: Entry) {
  if (kept.get(path) === entry) drop(path)
}

export function scanIdleMs() {
  if (!keeping.scans) return 0
  const { heapUsed, arrayBuffers } = process.memoryUsage()
  return heapUsed + arrayBuffers > keeping.bytes ? 0 : keeping.idleMs
}

function settle(path: string, entry: Entry) {
  if (kept.get(path) !== entry) return
  const ms = scanIdleMs()
  if (!ms) for (const one of kept.keys()) drop(one)
  else entry.idle = setTimeout(() => forget(path, entry), ms).unref()
}

export async function withOpened<T>(input: string, use: (held: Held) => Promise<T>): Promise<T> {
  const path = resolve(input)
  let file: FileHandle
  try {
    file = await open(path, constants.O_RDONLY)
  } catch (e) {
    drop(path)
    throw fileRefusal(e, 'input')
  }
  let entry: Entry
  try {
    const info = await file.stat({ bigint: true })
    const stamp = fileStamp(info)
    const found = kept.get(path)
    entry = found?.stamp === stamp ? found : entryFor(stamp, Number(info.size))
  } catch (e) {
    await file.close()
    throw e
  }
  drop(path)
  clearTimeout(entry.idle)
  kept.set(path, entry)
  for (const oldest of kept.keys()) {
    if (kept.size <= keeping.scans) break
    drop(oldest)
  }
  const spare = entry.users++ ? file : undefined
  entry.file ??= file
  try {
    await spare?.close()
    if (!entry.held) {
      entry.held = read(entry)
      entry.held.catch(() => forget(path, entry))
    }
    const held = await entry.held
    if (!held.scan) forget(path, entry)
    return await use(held)
  } catch (e) {
    if (!(e instanceof RecordingError)) forget(path, entry)
    throw e
  } finally {
    if (--entry.users === 0) {
      const done = entry.file
      entry.file = undefined
      await done?.close()
      if (entry.users === 0) settle(path, entry)
    }
  }
}
