import type { OpenedContinuous } from './continuous.ts'
import type { Source as Bytes } from './capture.ts'
import { readMessage } from './mcap.ts'
import { type Opened, Refusal, sha256 } from './recording.ts'
import { fold, sighting } from './rooms.ts'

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
  pivot: number[] | null
  against?: string | null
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
export type Link = Omit<Seen, 'mark'> & {
  mark: string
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
        pivot?: number[] | null
        against?: string | null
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

const hex = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice())), (b) =>
    b.toString(16).padStart(2, '0'),
  )
    .join('')
    .slice(0, 16)

async function continuousMark({ continuous }: OpenedContinuous) {
  for (const id of ['pose', 'image', 'depth', 'calibration'] as const) {
    const sample = continuous.streams.get(id)?.samples[0]
    if (!sample) continue
    const { source, mcap } = continuous.sensors
    const bytes = sample.ref ? new Uint8Array(await readMessage(source, mcap, sample.ref)) : []
    return hex(new TextEncoder().encode(JSON.stringify([id, String(sample.captureNs), sample.movie?.bytes, [...bytes]])))
  }
  return null
}

export async function recordingMark(opened: Opened | OpenedContinuous, source: Bytes) {
  if ('continuous' in opened) return continuousMark(opened)
  if (opened.format === 'KUMO') {
    const { frames, meshes } = opened.index
    return frames.length || meshes.length ? (await sighting(opened, '', 0)).mark : null
  }
  const first = opened.video.track.samples[0]
  return opened.frameTimes.length && first ? hex(await source.bytes(first.offset, first.size)) : null
}

export const sameRecording = (link: Link, recordingId: string, mark: string | null) =>
  link.recordingId === recordingId && link.mark === mark

export const conflictMessage =
  'This is a different recording from the one linked under that ID: their headers match and their first frames differ.'

export function requireSame(link: Link, seen: Seen) {
  if (link.mark !== seen.mark)
    throw refuse('recording_conflict', `${conflictMessage} Nothing was changed.`, { recordingId: link.recordingId })
}

export function fullerCopy(link: Link, seen: Seen) {
  const [was, now] = [link.recorded, seen.recorded]
  const end = (span: Recorded['span']) => span?.[1] ?? 0
  if (now.frames <= was.frames && end(now.span) <= end(was.span)) return null
  return {
    recorded: now,
    changes: { frames: [was.frames, now.frames], span: [was.span, now.span] },
  }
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
  if (existing) requireSame(existing, seen)
  const { mark } = seen
  if (mark === null)
    throw refuse('missing_samples', 'This recording holds no samples yet, so Kumo could not tell it apart from another. Link it once it does.')
  const source = name || !existing ? await sourceFor(seen.recorded.device, name, seen.recordingId) : null
  if (source && !place.sources.some((s) => s.id === source.id)) place.sources.push(source)
  let link = existing
  let restored = false
  let moved = false
  let changed = !link
  const fuller = existing ? fullerCopy(existing, seen) : null
  if (!link) {
    link = {
      ...seen,
      mark,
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
    const renamed = !!source && source.id !== link.sourceId
    changed = restored || moved || !!fuller || renamed
    link.unlinkedAt = null
    link.path = path
    if (fuller) link.recorded = fuller.recorded
    if (renamed) link.sourceId = (source as Source).id
  }
  place.sources = place.sources.filter((s) => place.recordings.some((r) => r.sourceId === s.id))
  return { changed, restored, moved, refreshed: fuller?.changes, link }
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

const rigidWithin = 2e-4

export function rotationError(m: number[]) {
  const [x, y, z] = [0, 4, 8].map((at) => m.slice(at, at + 3))
  const cross = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]]
  const off = Math.max(
    ...[x, y, z].flatMap((a, i) => [x, y, z].map((b, j) => Math.abs(dot(a, b) - (i === j ? 1 : 0)))),
  )
  const flat = [m[3], m[7], m[11], m[15] - 1].every((v) => Math.abs(v) < 1e-6)
  return flat && dot(cross, z) > 0 ? off : Infinity
}

const isRigid = (m: unknown): m is number[] =>
  Array.isArray(m) &&
  m.length === 16 &&
  m.every((v) => Number.isFinite(v) && Math.abs(v) < 1e7) &&
  rotationError(m) <= rigidWithin

export function rigid(m: number[]) {
  if (!isRigid(m))
    throw refuse(
      'not_rigid',
      `Give a rigid transform: 16 numbers in column-major order with a pure rotation, metres of translation and a last row of 0 0 0 1. Scale, shear and mirroring are refused: the rotation must be orthonormal to within ${rigidWithin}.`,
    )
  let axes = [0, 4, 8].map((at) => m.slice(at, at + 3))
  for (let pass = 0; pass < 3; pass++) {
    const gram = axes.map((a) => axes.map((b) => dot(a, b)))
    axes = axes.map((_, j) =>
      [0, 1, 2].map((row) => axes.reduce((sum, a, i) => sum + a[row] * ((i === j ? 3 : 0) - gram[i][j]), 0) / 2),
    )
  }
  return [...axes.flatMap((a) => [...a, 0]), m[12], m[13], m[14], 1].map(tidy)
}

export function turned(yawDegrees: number, [x, y, z]: number[]) {
  const a = (yawDegrees * Math.PI) / 180
  const [c, s] = [Math.cos(a), Math.sin(a)]
  return rigid([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1])
}

export const move = (m: number[], [x, y, z]: number[]) =>
  [0, 1, 2].map((row) => tidy(m[row] * x + m[row + 4] * y + m[row + 8] * z + m[row + 12]))

export const multiply = (a: number[], b: number[]) =>
  Array.from({ length: 16 }, (_, i) => {
    const [row, column] = [i % 4, i - (i % 4)]
    return tidy([0, 1, 2, 3].reduce((sum, k) => sum + a[k * 4 + row] * b[column + k], 0))
  })

export function invert(m: number[]) {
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
        pivot: (p as SpaceVersion).pivot ?? null,
        ...((p as SpaceVersion).against ? { against: (p as SpaceVersion).against } : {}),
      }
}

function centred(proposed: Proposed): Proposed {
  if (proposed.kind !== 'space') return proposed
  const { transform, pivot } = proposed
  if (!transform) return { ...proposed, pivot: null, against: null }
  return { ...proposed, pivot: (pivot ?? transform.slice(12, 15)).map(tidy) }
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
  const value = valueIn(centred(proposed))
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

type Trail = Pick<Link, 'recordingId' | 'space'>
export type Stale = { against: string; recordingId: string | null; correctedBy: string | null }

const holderOf = (recordings: Trail[], id: string) =>
  recordings.find((r) => r.space.some((v) => v.id === id))

export function restsOn(recordings: Trail[], recordingId: string) {
  const met = new Set<string>()
  const waiting = [recordingId]
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (met.has(id)) continue
    met.add(id)
    for (const { against } of current(recordings.find((r) => r.recordingId === id)?.space ?? [])) {
      const holder = against && holderOf(recordings, against)
      if (holder) waiting.push(holder.recordingId)
    }
  }
  return met
}

export function requireAgainst(recordings: Trail[], recordingId: string, against: string) {
  const holder = holderOf(recordings, against)
  if (!holder || !current(holder.space).some((v) => v.id === against))
    throw refuse(
      'mapping_not_found',
      `There is no current space mapping ${against} in this place to stand on. See ./kumo places history.`,
    )
  if (restsOn(recordings, holder.recordingId).has(recordingId))
    throw refuse(
      'circular_alignment',
      'That mapping rests on this recording, so this would rest each on the other. Nothing was changed. Correct the other recording instead.',
    )
}

const after = (holder: Trail, version: SpaceVersion) => holder.space.find((v) => v.replaces === version.id)
const placing = (v: SpaceVersion) =>
  JSON.stringify([v.transform, v.uncertaintyMetres, v.uncertaintyDegrees, v.pivot, v.from, v.to])

export function staleJoin(recordings: Trail[], version: Pick<SpaceVersion, 'against'>): Stale | null {
  const met = new Set<string>()
  for (let against = version.against; against && !met.has(against); ) {
    met.add(against)
    const holder = holderOf(recordings, against)
    let base = holder?.space.find((v) => v.id === against)
    if (!holder || !base) return { against, recordingId: null, correctedBy: null }
    for (let next = after(holder, base); next; next = after(holder, base)) {
      if (placing(next) !== placing(base))
        return { against, recordingId: holder.recordingId, correctedBy: next.id }
      base = next
    }
    against = base.against
  }
  return null
}

export function staleIn(recordings: Trail[], link: Trail) {
  return current(link.space).reduce<Stale | null>((stale, v) => stale ?? staleJoin(recordings, v), null)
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

const up = (n: number) => Math.ceil(n * 1e9 - 1e-3) / 1e9 || 0

type Doubt = Pick<SpaceVersion, 'uncertaintyMetres' | 'uncertaintyDegrees' | 'pivot'>

export function reach({ uncertaintyMetres, uncertaintyDegrees, pivot }: Doubt, placed: number[]) {
  if (uncertaintyMetres === null || uncertaintyDegrees === null || pivot === null) return null
  const lever = Math.hypot(...placed.map((v, i) => v - pivot[i]))
  return up(uncertaintyMetres + 2 * lever * Math.sin((Math.min(uncertaintyDegrees, 180) * Math.PI) / 360))
}

export const added = (a: number | null, b: number | null) => (a === null || b === null ? null : up(a + b))

export function mapSpace(link: Link, time?: number, version?: string) {
  const found = spaceAt(link, time, version)
  if (!found.known) return found
  const { transform, uncertaintyMetres, uncertaintyDegrees, pivot, id, by } = found.mapping
  return {
    known: true as const,
    transform: transform as number[],
    uncertainty: { metresAtPivot: uncertaintyMetres, degrees: uncertaintyDegrees, pivot: pivot as number[] },
    mapping: id,
    by,
    replaced: found.replaced,
  }
}

function placedBy(link: Link, time: number | undefined, version: string | undefined) {
  const found = mapSpace(link, time, version)
  if (!found.known) return found
  const { transform, uncertainty, ...rest } = found
  const { metresAtPivot, degrees, pivot } = uncertainty
  const doubt = { uncertaintyMetres: metresAtPivot, uncertaintyDegrees: degrees, pivot }
  return { known: true as const, transform, doubt, rest }
}

export function mapPoint(link: Link, point: number[], time?: number, version?: string) {
  const found = placedBy(link, time, version)
  if (!found.known) return found
  const { transform, doubt, rest } = found
  const place = move(transform, point)
  return { ...rest, recording: point, place, ...doubt, uncertaintyMetres: reach(doubt, place) }
}

export function mapPose(link: Link, pose: number[], time?: number, version?: string) {
  const found = placedBy(link, time, version)
  if (!found.known) return found
  const { transform, doubt, rest } = found
  const place = multiply(transform, pose)
  return { ...rest, recording: pose, place, ...doubt, uncertaintyMetres: reach(doubt, place.slice(12, 15)) }
}

type Side = { link: Link; time?: number; version?: string }

export function relate(from: Side, to: Side, point?: number[]) {
  const [a, b] = [from, to].map((side) => ({ side, found: placedBy(side.link, side.time, side.version) }))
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
  const into = invert(b.found.transform)
  const transform = multiply(into, a.found.transform)
  const sides = [
    { link: from.link, ...a.found },
    { link: to.link, ...b.found },
  ]
  const terms = sides.map(({ link, doubt, rest }) => ({
    recordingId: link.recordingId,
    mapping: rest.mapping,
    metresAtPivot: doubt.uncertaintyMetres,
    degrees: doubt.uncertaintyDegrees,
    pivot: move(into, doubt.pivot),
  }))
  const degrees = added(a.found.doubt.uncertaintyDegrees, b.found.doubt.uncertaintyDegrees)
  const placed = point && move(a.found.transform, point)
  return {
    from: from.link.recordingId,
    to: to.link.recordingId,
    transform,
    uncertainty: { degrees, terms },
    ...(point && placed
      ? {
          point: {
            from: point,
            to: move(transform, point),
            uncertaintyMetres: added(reach(a.found.doubt, placed), reach(b.found.doubt, placed)),
            uncertaintyDegrees: degrees,
          },
        }
      : {}),
    mappings: terms.map((t) => t.mapping),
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
  const centre = Array.isArray(v.pivot) && v.pivot.length === 3 && v.pivot.every(Number.isFinite)
  return (
    (v.transform === null ? v.pivot === null : isRigid(v.transform) && centre) &&
    numberOrNull(v.uncertaintyMetres) &&
    numberOrNull(v.uncertaintyDegrees) &&
    (v.against === undefined || textOrNull(v.against))
  )
}

function isLink(r: Link) {
  return (
    object(r) &&
    [r.recordingId, r.format, r.mark, r.sourceId, r.linkedAt].every(text) &&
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

export function newerThan(value: unknown, known: number) {
  const version = (value as { version?: unknown } | null)?.version
  return typeof version === 'number' && version > known
}

export const newer = (what: string) =>
  new Refusal(
    'places_newer',
    `${what} was written by a newer Kumo. Update Kumo to read it. It was left untouched.`,
    'unsupported',
  )

export function readPlaceRecord(value: unknown) {
  const record = value as PlaceRecord
  if (record?.kind === 'kumo-place' && newerThan(record, 1)) throw newer('This place record')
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
