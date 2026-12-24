import { Refusal, sha256 } from './recording.ts'
import { fold } from './rooms.ts'

export const authors = ['measured', 'inferred', 'stated'] as const
export type Author = (typeof authors)[number]
export type Kind = 'clock' | 'space'
type Version = {
  id: string
  mapping: string
  version: number
  replaces: string | null
  from: number | null
  to: number | null
  by: Author
  evidence: string
  createdAt: string
}
export type ClockVersion = Version & { zero: string | null; uncertaintySeconds: number | null }
export type SpaceVersion = Version & {
  transform: number[] | null
  uncertaintyMetres: number | null
  uncertaintyDegrees: number | null
}
export type Source = {
  id: string
  name: string | null
  device: string | null
  basis: 'stated' | 'device_name' | 'unknown'
}
export type Recorded = {
  clock: string
  created: string | null
  coordinates: string | null
  device: string | null
  poses: boolean
  span: [number, number] | null
  frames: number
}
export type Seen = {
  recordingId: string
  format: 'KUMO' | 'MP4' | 'MOV' | 'KUMOC' | 'MCAP'
  mark: string | null
  recorded: Recorded
}
export type Link = Seen & {
  sourceId: string
  linkedAt: string
  unlinkedAt: string | null
  clock: ClockVersion[]
  space: SpaceVersion[]
}
export type Kept = Link & { path: string }
export type Place = { id: string; name: string; createdAt: string; sources: Source[]; recordings: Kept[] }
export type Placed = { id: string; name: string; recordings: Link[] }
export type PlaceRecord = Placed & { kind: 'kumo-place'; version: 1 }

type Unknown = { known: false; reason: string; message: string }
type Range = { from?: number | null; to?: number | null }
export type Proposed = Range & { by: Author; evidence: string } & (
    | { kind: 'clock'; zero: string | null; uncertaintySeconds: number | null }
    | {
        kind: 'space'
        transform: number[] | null
        uncertaintyMetres: number | null
        uncertaintyDegrees: number | null
      }
  )

const longestName = 80
const longestEvidence = 500

const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)

function placeName(text: string) {
  const name = text.normalize('NFC').replace(/\s+/g, ' ').trim()
  if (!name || [...name].length > longestName || /[\p{C}/\\]/u.test(name) || /^([-.~]|place-)/i.test(name))
    throw refuse(
      'invalid_name',
      `Give a place name of up to ${longestName} characters without slashes. It cannot start with . ~ - or place-.`,
    )
  return name
}

export function createPlace(places: Place[], wanted: string, id: string, now: string) {
  const name = placeName(wanted)
  const existing = places.find((p) => fold(p.name) === fold(name))
  if (existing) return { changed: false, place: existing }
  const place: Place = { id, name, createdAt: now, sources: [], recordings: [] }
  places.push(place)
  return { changed: true, place }
}

export function findPlace(places: Place[], query: string) {
  const wanted = fold(query)
  const found = places.find((p) => p.id === wanted) ?? places.find((p) => fold(p.name) === wanted)
  if (found) return found
  throw refuse(
    'place_not_found',
    `No place is called "${query}". Run ./kumo places to see them, or ./kumo places create NAME.`,
    { places: places.map(({ id, name }) => ({ id, name })) },
  )
}

export function matchLink<L extends Link>(place: { recordings: L[] }, reference: string) {
  const exact = place.recordings.find((r) => r.recordingId === reference)
  if (exact) return exact
  if (!/^(kumo1|video|kumoc|mcap)-[0-9a-f]{8,}$/.test(reference)) return null
  const found = place.recordings.filter((r) => r.recordingId.startsWith(reference))
  return found.length === 1 ? found[0] : null
}

export function notLinked(place: Placed, reference: string) {
  return refuse(
    'recording_not_linked',
    `That recording is not linked to ${place.name}. Link it with ./kumo places link PLACE RECORDING.`,
    { recording: reference, recordings: place.recordings.map((r) => r.recordingId) },
  )
}

async function sourceFor(device: string | null, name: string | null, recordingId: string): Promise<Source> {
  const basis = name ? 'stated' : device ? 'device_name' : 'unknown'
  const key = name ? fold(name) : (device ?? recordingId)
  const id = `source-${(await sha256(JSON.stringify([basis, key]))).slice(0, 8)}`
  return { id, name, device: name ? null : device, basis }
}

export async function linkRecording(
  place: Place,
  seen: Seen,
  path: string,
  sourceName: string | null,
  now: string,
) {
  const name = sourceName === null ? null : placeName(sourceName)
  const existing = place.recordings.find((r) => r.recordingId === seen.recordingId)
  if (existing?.mark && seen.mark && existing.mark !== seen.mark)
    throw refuse(
      'recording_conflict',
      'A different recording with the same ID is already linked: both headers match but their first frames differ. Link it to another place, or keep only one of them.',
      { recordingId: seen.recordingId },
    )
  const source = name || !existing ? await sourceFor(seen.recorded.device, name, seen.recordingId) : null
  if (source && !place.sources.some((s) => s.id === source.id)) place.sources.push(source)
  let link = existing
  let restored = false
  let moved = false
  let changed = !link
  if (!link) {
    link = {
      ...seen,
      sourceId: (source as Source).id,
      path,
      linkedAt: now,
      unlinkedAt: null,
      clock: [],
      space: [],
    }
    place.recordings.push(link)
  } else {
    restored = link.unlinkedAt !== null
    moved = link.path !== path
    const fuller = seen.recorded.frames > link.recorded.frames
    const renamed = !!source && source.id !== link.sourceId
    changed = restored || moved || fuller || renamed
    link.unlinkedAt = null
    link.path = path
    if (fuller) link.recorded = seen.recorded
    if (renamed) link.sourceId = (source as Source).id
  }
  place.sources = place.sources.filter((s) => place.recordings.some((r) => r.sourceId === s.id))
  return { changed, restored, moved, link }
}

export function unlinkRecording(link: Kept, now: string) {
  if (link.unlinkedAt) return { changed: false }
  link.unlinkedAt = now
  return { changed: true }
}

export function current<V extends Version>(versions: V[]) {
  const replaced = new Set(versions.map((v) => v.replaces))
  return versions.filter((v) => !replaced.has(v.id))
}

const overlaps = (a: Range, b: Range) =>
  (a.from ?? -Infinity) < (b.to ?? Infinity) && (b.from ?? -Infinity) < (a.to ?? Infinity)
const covers = (v: Range, t: number) => t >= (v.from ?? -Infinity) && t < (v.to ?? Infinity)
const bounded = (v: Range) => v.from !== null || v.to !== null

export function instant(text: string) {
  const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.exec(text.trim())
  const at = match ? Date.parse(text.trim()) : Number.NaN
  const day = match ? Date.parse(`${match[1]}T00:00:00Z`) : Number.NaN
  if (!match || !Number.isFinite(at) || !Number.isFinite(day) || !new Date(day).toISOString().startsWith(match[1]))
    throw refuse(
      'invalid_time',
      'Give a real date and time with its zone, such as 2027-01-05T14:30:00Z or 2027-01-05T09:30:00-05:00.',
    )
  return new Date(at).toISOString()
}

const tidy = (n: number) => Number(n.toFixed(9)) || 0
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

export function rigid(m: number[]) {
  const notRigid = () =>
    refuse(
      'not_rigid',
      'Give a rigid transform: 16 numbers in column-major order with a pure rotation, no scale or mirroring, metres of translation and a last row of 0 0 0 1.',
    )
  if (m.length !== 16 || !m.every((v) => Number.isFinite(v) && Math.abs(v) < 1e7)) throw notRigid()
  const [x, y, z] = [0, 4, 8].map((at) => m.slice(at, at + 3))
  const cross = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]]
  const square = [x, y, z].every((a, i) =>
    [x, y, z].every((b, j) => Math.abs(dot(a, b) - (i === j ? 1 : 0)) < 1e-3),
  )
  const flat = [m[3], m[7], m[11], m[15] - 1].every((v) => Math.abs(v) < 1e-6)
  if (!square || !flat || dot(cross, z) < 0) throw notRigid()
  return m.map(tidy)
}

export function turned(yawDegrees: number, [x, y, z]: number[]) {
  const a = (yawDegrees * Math.PI) / 180
  const [c, s] = [Math.cos(a), Math.sin(a)]
  return rigid([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1])
}

const multiply = (a: number[], b: number[]) =>
  Array.from({ length: 16 }, (_, i) => {
    const [row, column] = [i % 4, i - (i % 4)]
    return tidy([0, 1, 2, 3].reduce((sum, k) => sum + a[k * 4 + row] * b[column + k], 0))
  })

function invert(m: number[]) {
  const axes = [0, 4, 8].map((at) => m.slice(at, at + 3))
  const back = axes.map((axis) => -dot(axis, m.slice(12, 15)))
  return [0, 1, 2].flatMap((row) => [...axes.map((axis) => axis[row]), 0]).concat(back, 1).map(tidy)
}

const settled = (v: number | null | undefined) => (v === null || v === undefined ? null : tidy(v))

function valueIn(p: Proposed | ClockVersion | SpaceVersion) {
  return 'zero' in p
    ? { zero: p.zero, uncertaintySeconds: p.uncertaintySeconds }
    : {
        transform: (p as SpaceVersion).transform,
        uncertaintyMetres: (p as SpaceVersion).uncertaintyMetres,
        uncertaintyDegrees: (p as SpaceVersion).uncertaintyDegrees,
      }
}

function checked(proposed: Proposed) {
  const evidence = proposed.evidence.trim()
  if (!evidence || evidence.length > longestEvidence)
    throw refuse('invalid_argument', `Say what the mapping rests on in up to ${longestEvidence} characters.`)
  if (!authors.includes(proposed.by))
    throw refuse('invalid_argument', `Choose who says so: ${authors.join(', ')}.`)
  const value = valueIn(proposed)
  for (const [key, n] of Object.entries(value))
    if (key.startsWith('uncertainty') && n !== null && !(Number.isFinite(n) && (n as number) >= 0))
      throw refuse('invalid_argument', 'An uncertainty is zero or more. Leave it out when it is unknown.')
  return evidence
}

export function addMapping(link: Link, proposed: Proposed, target: string | null, id: string, now: string) {
  const evidence = checked(proposed)
  const { kind } = proposed
  if (link.unlinkedAt) throw refuse('recording_not_linked', 'That recording is unlinked. Link it again first.')
  if (kind === 'space' && !link.recorded.poses)
    throw new Refusal(
      'no_recording_frame',
      'This recording has no camera pose, so it has no coordinate frame to align. Keep its space unknown, or link a scan of the same place.',
      'unavailable',
      { recordingId: link.recordingId },
    )
  const all: Version[] = link[kind]
  const live = current(all)
  let replaced: Version | undefined
  if (target) {
    replaced = live.find((v) => v.mapping === target || v.id === target)
    if (!replaced)
      throw refuse('mapping_not_found', `There is no current ${kind} mapping ${target}. See ./kumo places history.`)
  } else {
    const met = live.filter((v) => overlaps(v, proposed))
    if (met.length > 1)
      throw refuse('ambiguous_mapping', 'Several mappings cover that time. Name one with --mapping ID.', {
        mappings: met.map((v) => v.mapping),
      })
    replaced = met[0]
  }
  const from = settled(proposed.from === undefined ? replaced?.from : proposed.from)
  const to = settled(proposed.to === undefined ? replaced?.to : proposed.to)
  const [start, end] = link.recorded.span ?? [0, Infinity]
  if ((from ?? start) < 0 || (from !== null && from >= end) || (to !== null && to <= Math.max(from ?? start, start)))
    throw refuse(
      'out_of_range',
      `A validity interval is in seconds of the recording, which covers ${start} to ${end}, and ends after it starts.`,
    )
  const clash = live.filter((v) => v !== replaced && overlaps(v, { from, to }))
  if (clash.length)
    throw refuse(
      'overlapping_validity',
      `Another current mapping already covers part of that time. Narrow this interval, or correct that mapping first with --mapping ${clash[0].mapping}.`,
      { mappings: clash.map((v) => v.mapping) },
    )
  const value = valueIn(proposed)
  const fields = { from, to, by: proposed.by, evidence }
  if (replaced) {
    const before = { from: replaced.from, to: replaced.to, by: replaced.by, evidence: replaced.evidence }
    const old = valueIn(replaced as ClockVersion | SpaceVersion)
    if (JSON.stringify([before, old]) === JSON.stringify([fields, value]))
      return { changed: false, version: replaced as ClockVersion | SpaceVersion }
  }
  const mapping = replaced?.mapping ?? id
  const number = replaced ? replaced.version + 1 : 1
  const version = {
    id: `${mapping}@${number}`,
    mapping,
    version: number,
    replaces: replaced?.id ?? null,
    ...fields,
    createdAt: now,
    ...value,
  } as ClockVersion | SpaceVersion
  all.push(version)
  return { changed: true, version }
}

const reasons: Record<string, (kind: Kind) => string> = {
  unlinked: () => 'This recording is unlinked from the place.',
  no_recording_frame: () => 'This recording has no camera pose, so it has no frame to align.',
  no_mapping: (kind) => `No ${kind} mapping has been recorded.`,
  time_needed: (kind) => `The ${kind} mapping covers only part of the recording. Give a time.`,
  outside_validity: (kind) => `No ${kind} mapping covers that time.`,
  withdrawn: (kind) => `The ${kind} mapping was corrected to unknown.`,
}
const unknown = (reason: string, kind: Kind): Unknown => ({
  known: false,
  reason,
  message: reasons[reason](kind),
})

type Found<V> = { known: true; mapping: V; replaced: boolean } | Unknown

function mappingAt<V extends ClockVersion | SpaceVersion>(
  link: Link,
  kind: Kind,
  versions: V[],
  time: number | undefined,
  chosen: string | undefined,
): Found<V> {
  if (link.unlinkedAt) return unknown('unlinked', kind)
  if (kind === 'space' && !link.recorded.poses) return unknown('no_recording_frame', kind)
  const live = current(versions)
  let pool = live
  if (chosen !== undefined) {
    pool = versions.filter((v) => v.id === chosen)
    if (!pool.length)
      throw refuse('version_not_found', `There is no ${kind} version ${chosen}. See ./kumo places history.`, {
        versions: versions.map((v) => v.id),
      })
  }
  if (!pool.length) return unknown('no_mapping', kind)
  if (time === undefined && (pool.length > 1 || bounded(pool[0]))) return unknown('time_needed', kind)
  const mapping = time === undefined ? pool[0] : pool.find((v) => covers(v, time))
  if (!mapping) return unknown('outside_validity', kind)
  if (('zero' in mapping ? mapping.zero : (mapping as SpaceVersion).transform) === null)
    return unknown('withdrawn', kind)
  return { known: true, mapping, replaced: !live.includes(mapping) }
}

export const clockAt = (link: Link, time?: number, version?: string) =>
  mappingAt(link, 'clock', link.clock, time, version)
export const spaceAt = (link: Link, time?: number, version?: string) =>
  mappingAt(link, 'space', link.space, time, version)

export function mapTime(link: Link, time: number, version?: string) {
  const found = clockAt(link, time, version)
  if (!found.known) return found
  const { zero, uncertaintySeconds, id, by } = found.mapping
  return {
    known: true as const,
    at: new Date(Date.parse(zero as string) + Math.round(time * 1000)).toISOString(),
    uncertaintySeconds,
    mapping: id,
    by,
    replaced: found.replaced,
  }
}

export function mapSpace(link: Link, time?: number, version?: string) {
  const found = spaceAt(link, time, version)
  if (!found.known) return found
  const { transform, uncertaintyMetres, uncertaintyDegrees, id, by } = found.mapping
  return {
    known: true as const,
    transform: transform as number[],
    uncertaintyMetres,
    uncertaintyDegrees,
    mapping: id,
    by,
    replaced: found.replaced,
  }
}

export function mapPoint(link: Link, point: number[], time?: number, version?: string) {
  const found = mapSpace(link, time, version)
  if (!found.known) return found
  const { transform: m, ...rest } = found
  const [x, y, z] = point
  return {
    ...rest,
    recording: point,
    place: [0, 1, 2].map((row) => tidy(m[row] * x + m[row + 4] * y + m[row + 8] * z + m[row + 12])),
  }
}

export function mapPose(link: Link, pose: number[], time?: number, version?: string) {
  const found = mapSpace(link, time, version)
  if (!found.known) return found
  const { transform, ...rest } = found
  return { ...rest, recording: pose, place: multiply(transform, pose) }
}

const added = (a: number | null, b: number | null) => (a === null || b === null ? null : tidy(a + b))

type Side = { link: Link; time?: number; version?: string }

export function relate(from: Side, to: Side) {
  const [a, b] = [from, to].map((side) => ({ side, found: mapSpace(side.link, side.time, side.version) }))
  const missing = [a, b].flatMap(({ side, found }) =>
    found.known ? [] : [{ recordingId: side.link.recordingId, reason: found.reason, message: found.message }],
  )
  if (!a.found.known || !b.found.known)
    throw new Refusal(
      'unknown_alignment',
      `These recordings cannot be combined. ${missing.map((m) => `${m.recordingId.slice(0, 14)}: ${m.message}`).join(' ')} Kumo does not assume they share a frame. Add a space mapping with ./kumo places map-space.`,
      'unavailable',
      { missing },
    )
  return {
    from: from.link.recordingId,
    to: to.link.recordingId,
    transform: multiply(invert(b.found.transform), a.found.transform),
    uncertaintyMetres: added(a.found.uncertaintyMetres, b.found.uncertaintyMetres),
    uncertaintyDegrees: added(a.found.uncertaintyDegrees, b.found.uncertaintyDegrees),
    mappings: [a.found.mapping, b.found.mapping],
  }
}

export function stateOf(link: Link, time?: number) {
  const extent = (kind: Kind) => {
    const found = kind === 'clock' ? clockAt(link, time) : spaceAt(link, time)
    if (found.known) return 'full'
    if (found.reason !== 'time_needed') return 'none'
    const versions: (ClockVersion | SpaceVersion)[] = current<ClockVersion | SpaceVersion>(link[kind])
    return versions.some((v) => ('zero' in v ? v.zero : v.transform) !== null) ? 'part' : 'none'
  }
  return {
    space: ({ full: 'aligned', part: 'partly_aligned', none: 'unknown' } as const)[extent('space')],
    clock: ({ full: 'known', part: 'partly_known', none: 'unknown' } as const)[extent('clock')],
  }
}

const text = (v: unknown): v is string => typeof v === 'string'
const textOrNull = (v: unknown) => v === null || text(v)
const numberOrNull = (v: unknown) => v === null || Number.isFinite(v)
const object = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)

function isVersion(v: ClockVersion & SpaceVersion, kind: Kind) {
  if (
    !object(v) ||
    ![v.id, v.mapping, v.evidence, v.createdAt].every(text) ||
    !Number.isInteger(v.version) ||
    !textOrNull(v.replaces) ||
    !numberOrNull(v.from) ||
    !numberOrNull(v.to) ||
    !authors.includes(v.by)
  )
    return false
  if (kind === 'clock')
    return (v.zero === null || Number.isFinite(Date.parse(v.zero))) && numberOrNull(v.uncertaintySeconds)
  return (
    (v.transform === null || (Array.isArray(v.transform) && v.transform.length === 16 && v.transform.every(Number.isFinite))) &&
    numberOrNull(v.uncertaintyMetres) &&
    numberOrNull(v.uncertaintyDegrees)
  )
}

function isLink(r: Link) {
  return (
    object(r) &&
    [r.recordingId, r.format, r.sourceId, r.linkedAt].every(text) &&
    textOrNull(r.mark) &&
    textOrNull(r.unlinkedAt) &&
    object(r.recorded) &&
    typeof r.recorded.poses === 'boolean' &&
    Number.isFinite(r.recorded.frames) &&
    (r.recorded.span === null || (Array.isArray(r.recorded.span) && r.recorded.span.every(Number.isFinite))) &&
    Array.isArray(r.clock) &&
    r.clock.every((v) => isVersion(v as ClockVersion & SpaceVersion, 'clock')) &&
    Array.isArray(r.space) &&
    r.space.every((v) => isVersion(v as ClockVersion & SpaceVersion, 'space'))
  )
}

const isSource = (s: Source) => object(s) && text(s.id) && textOrNull(s.name) && textOrNull(s.device)

export function isPlace(p: Place) {
  return (
    object(p) &&
    [p.id, p.name, p.createdAt].every(text) &&
    Array.isArray(p.sources) &&
    p.sources.every(isSource) &&
    Array.isArray(p.recordings) &&
    p.recordings.every((r) => isLink(r) && text(r.path))
  )
}

export function readPlaceRecord(value: unknown) {
  const record = value as PlaceRecord
  if (
    record?.kind !== 'kumo-place' ||
    record.version !== 1 ||
    !text(record.id) ||
    !text(record.name) ||
    !Array.isArray(record.recordings) ||
    !record.recordings.every(isLink)
  )
    throw refuse(
      'invalid_place_record',
      'This is not a place record. Save one with ./kumo places show PLACE > place.json.',
    )
  return record
}
