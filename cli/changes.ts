import { createHash, randomUUID } from 'node:crypto'
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { alignRecordings, readForAlignment, requirePlaced, requireUncircular } from '../core/align.ts'
import { answerSize, readSizeReference } from '../core/answer.ts'
import type { XYZ } from '../core/capture.ts'
import { type Compared, compare, type Join, shortened, type Side, tell } from '../core/changes.ts'
import { type Correction, type Measured, type Planned, standings, type Taken } from '../core/standing.ts'
import { applied, type Notes, readNotes } from '../core/corrections.ts'
import { drawChanges, pairSheet } from '../core/drawchanges.ts'
import { svg } from '../core/drawing.ts'
import { damagedNote, damagedSections } from '../core/geometry.ts'
import { boxOf, instances, measured } from '../core/inventory.ts'
import {
  type Author,
  added,
  instant,
  type Link,
  mapPoint,
  type mapSpace,
  mapTime,
  move,
  reach,
  recordingMark,
  type SpaceVersion,
} from '../core/places.ts'
import {
  type ClockWanted,
  isReadingSet,
  momentOf,
  ordersOf,
  parseReadings,
  readingLimits,
  type ReadingSet,
  type Row,
  sayClock,
  sayOrder,
  type Spot,
  type Where,
  windowOf,
} from '../core/readings.ts'
import { RecordingError, Refusal } from '../core/recording.ts'
import { pickEnd } from '../core/size.ts'
import { fitSpots, type Landmark, readLandmarks, sayLandmarks, type SpotFit } from '../core/spots.ts'
import { centreOf, indexOf, spot, tidy } from '../core/things.ts'
import { drawMarks, drawPicture } from './draw.ts'
import { exists, fileRefusal, readReference, requireOutputFolder, save, withScan } from './files.ts'
import { keepScans } from './kept.ts'
import { listPlaces, places, placesHolding } from './places.ts'
import { listProposals, showProposal } from './proposal.ts'
import { findScan, listRooms, settingsFolder, takeLock } from './rooms.ts'
import { withTemporaryDirectory } from './temporary.ts'

const help =
  'Use ./kumo changes PLACE [EARLIER LATER] or ./kumo changes EARLIER LATER, with [--plan NEW.png|NEW.svg] [--photographs NEW.png] [--size JSON_OR_FILE]... [--landmark FRAME,X,Y/FRAME,X,Y]... [--save [--dry-run]] [--json]. See docs/changes.md.'
const readingHelp =
  'Use ./kumo readings [list [PLACE]], readings add PLACE FILE --source NAME [--recording R] [--thing T | --point X,Y,Z] [--second S] [--unit U], readings show SET, readings clock SET [--zone HOURS] [--zero TIME] [--ahead SECONDS] [--within SECONDS] --by WHO --evidence TEXT, or readings remove|restore SET. See docs/changes.md.'
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')
const sameRoomMetres = 1.5
const mostTried = 12
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code

type Listed = Link & {
  file: { path: string; present: boolean; reason?: string }
  stale?: { against: string; correctedBy: string | null }
}
type PlaceShown = { id: string; name: string; recordings: Listed[] }
type Chosen = { recordingId: string; name: string; path: string; link: Link | null; created: string | null }

async function namesOf() {
  const { rooms } = await listRooms()
  return new Map(rooms.filter((r) => r.status !== 'missing').map((r) => [r.recordingId, r.name]))
}

const oneLine = (text: string) => text.replace(/[\s\p{C}]+/gu, ' ').trim()
const bare = (path: string) => basename(path).replace(/\.[^.]+$/, '')
const timeLike = (text: string) => /^\d{4}-\d{2}-\d{2}T/.test(text)

function madeAt({ link, created }: Chosen) {
  const mapped = link ? mapTime(link, link.recorded.span?.[0] ?? 0) : null
  if (mapped?.known) return { at: Date.parse(mapped.at), from: 'clock' as const }
  const at = created ? Date.parse(created) : Number.NaN
  return Number.isFinite(at) ? { at, from: 'file' as const } : null
}

async function inPlace(query: string) {
  const place = (await places(['show', query])) as unknown as PlaceShown
  const names = await namesOf()
  const every = place.recordings.map((r): Chosen & { present: boolean; link: Listed } => ({
    recordingId: r.recordingId,
    name: names.get(r.recordingId) ?? bare(r.file.path),
    path: r.file.path,
    link: r,
    created: r.recorded.created,
    present: r.file.present,
  }))
  const all = every.filter(({ link }) => link.format === 'KUMO' && link.recorded.poses)
  return { place: { id: place.id, name: place.name }, all, every, others: every.length - all.length }
}
type InPlace = Awaited<ReturnType<typeof inPlace>>

async function seen(input: string): Promise<Chosen & { mark: string | null }> {
  const path = (await exists(input)) ? resolve(input) : (await findScan(input)).path
  return withScan(path, async ({ opened, scan }) => ({
    recordingId: opened.recordingId,
    name: (await namesOf()).get(opened.recordingId) ?? bare(path),
    path,
    link: null,
    created: scan.info.created,
    mark: await recordingMark(opened, scan.source),
  }))
}

async function pick({ place }: InPlace, all: Chosen[], wanted: string) {
  if (timeLike(wanted)) {
    const until = Date.parse(instant(wanted))
    const [last] = all
      .flatMap((r) => {
        const made = madeAt(r)
        return made && made.at <= until ? [{ r, at: made.at }] : []
      })
      .sort((a, b) => b.at - a.at)
    if (last) return last.r
    throw new Refusal(
      'no_recording_then',
      `No recording of ${place.name} is known to have been made by then. Give a later time or name the recording.`,
      'unavailable',
      { recordings: all.map(({ name, created }) => ({ name, created })) },
    )
  }
  const known = all.find(
    (r) => r.recordingId === wanted || r.name.toLowerCase() === wanted.trim().toLowerCase(),
  )
  if (known) return known
  const { recordingId } = await seen(wanted)
  const found = all.find((r) => r.recordingId === recordingId)
  if (found) return found
  throw new Refusal(
    'recording_not_linked',
    `That recording is not linked to ${place.name}. Link it with ./kumo places link PLACE RECORDING.`,
    'request',
    { recordings: all.map((r) => r.name) },
  )
}

const eyesOf = ({ path }: Chosen) =>
  withScan(path, async ({ scan }) => scan.frames.map(({ pose }): XYZ => [pose[12], pose[13], pose[14]]))

async function sharedWalk(place: { id: string }, before: Chosen, after: Chosen) {
  const join = await savedJoin(place, before, after).catch(() => null)
  if (!join) return 0
  const [old, now] = [await eyesOf(before), await eyesOf(after)]
  const near = now.filter((eye) => {
    const p = move(join.toEarlier, eye)
    return old.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < sameRoomMetres)
  })
  return near.length / (now.length || 1)
}

async function newest({ place, all }: InPlace, besides?: Chosen) {
  const limit = besides ? (madeAt(besides)?.at ?? Infinity) : Infinity
  const dated = all
    .flatMap((r) => {
      const made = madeAt(r)
      return made && r !== besides && r.present && made.at <= limit ? [{ r, at: made.at }] : []
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, mostTried)
  if (besides && dated.length > 1) {
    const shares: number[] = []
    for (const { r } of dated) shares.push(await sharedWalk(place, r, besides))
    const best = Math.max(...shares)
    if (best > 0) return dated[shares.findIndex((s) => s >= 0.6 * best)].r
  }
  if (dated.length) return dated[0].r
  throw new Refusal(
    'nothing_to_compare',
    `${place.name} needs two scans made at different times. Link another with ./kumo places link PLACE RECORDING, or name both.`,
    'unavailable',
    { recordings: all.map((r) => r.name) },
  )
}

type Combined = {
  transform: number[]
  uncertainty: { terms: { metresAtPivot: number | null; degrees: number | null; pivot: number[] }[] }
  mappings: string[]
  stale?: { against: string; correctedBy: string | null }[]
}

async function savedJoin(place: { id: string }, before: Chosen, after: Chosen): Promise<Join | null> {
  let found: Combined
  try {
    found = (await places([
      'combine',
      place.id,
      after.recordingId,
      before.recordingId,
    ])) as unknown as Combined
  } catch (e) {
    if (!(e instanceof Refusal) || e.issue.code !== 'unknown_alignment') throw e
    const missing = (e.details.missing ?? []) as { recordingId: string; reason: string }[]
    const bounded = missing.find((m) => m.reason === 'time_needed' || m.reason === 'outside_validity')
    if (!bounded) return null
    const { name } = bounded.recordingId === before.recordingId ? before : after
    throw new Refusal(
      'outside_validity',
      `The space mapping of ${name} holds for only part of that recording, and a comparison uses all of it. If the camera never jumped, map it again with --whole. If it did, record the place again and align that. See ./kumo places history.`,
      'unavailable',
      { missing },
    )
  }
  if (found.stale?.length)
    throw new Refusal(
      'stale_alignment',
      `These recordings are joined by a mapping that rests on ${found.stale[0].against}, which was corrected. Align that recording again with ./kumo places align PLACE RECORDING --to RECORDING --save, or give landmarks that both show, then ask again.`,
      'unavailable',
      { stale: found.stale },
    )
  const { terms } = found.uncertainty
  const within = (later: XYZ) => {
    const m = found.transform
    const at = [0, 1, 2].map((r) => m[r] * later[0] + m[r + 4] * later[1] + m[r + 8] * later[2] + m[r + 12])
    const [a, b] = terms.map(({ metresAtPivot, degrees, pivot }) =>
      reach({ uncertaintyMetres: metresAtPivot, uncertaintyDegrees: degrees, pivot }, at),
    )
    return added(a, b)
  }
  const off = within([0, 0, 0])
  return {
    how: 'saved',
    toEarlier: found.transform,
    within,
    mappings: found.mappings,
    say: `The two were put together by the mappings saved in this place${off === null ? '' : `, good to about ${Math.max(0.01, off).toFixed(2)} m`}.`,
  }
}

async function computedJoin(before: Side, after: Side): Promise<Join> {
  try {
    const [from, to] = [
      await readForAlignment(after.scan, after.opened.recordingId),
      await readForAlignment(before.scan, before.opened.recordingId),
    ]
    const { transform, uncertainty } = alignRecordings(from, to)
    const { metresAtPivot, degrees, pivot } = uncertainty
    const within = (later: XYZ) => {
      const at = [0, 1, 2].map(
        (r) =>
          transform[r] * later[0] +
          transform[r + 4] * later[1] +
          transform[r + 8] * later[2] +
          transform[r + 12],
      )
      return reach({ uncertaintyMetres: metresAtPivot, uncertaintyDegrees: degrees, pivot }, at)
    }
    return {
      how: 'computed',
      toEarlier: transform,
      within,
      mappings: [],
      say: `Kumo fitted the two together just now, good to about ${Math.max(0.01, within([0, 0, 0]) ?? 0.05).toFixed(2)} m. Nothing was saved.`,
    }
  } catch (e) {
    if (!(e instanceof RecordingError) || e.issue.code === 'missing_depth') throw e
    throw new Refusal(
      'unknown_alignment',
      `Kumo could not fit ${after.name} to ${before.name} by itself, so it cannot say yet what changed. Look closely at photographs of both (look_closer, or ./kumo picture), find at least 3 and better 5 fixed places that both show, such as corners of a door frame, a window, a picture or a socket, and ask again with those as landmarks.`,
      'unavailable',
      { fit: e.issue.code },
    )
  }
}

async function markedJoin(before: Side, after: Side, landmarks: Landmark[]) {
  const fit = await fitSpots(before.scan, after.scan, landmarks)
  const within = (later: XYZ) => reach(fit, move(fit.toEarlier, later))
  const join: Join = {
    how: 'landmarks',
    toEarlier: fit.toEarlier,
    within,
    mappings: [],
    say: `The two were put together from ${landmarks.length} landmarks seen in both, which agree to ${Math.max(0.01, fit.worstMetres).toFixed(2)} m. That is good to about ${Math.max(0.01, fit.uncertaintyMetres).toFixed(2)} m among them, and worse further away.`,
  }
  return { join, fit }
}

type History = { recordings: Parameters<typeof requireUncircular>[2] }

async function requireSavable(place: { id: string; name: string } | null, before: Chosen, after: Chosen) {
  if (!place)
    throw invalid(
      '--save needs a place that holds both recordings. Link them with ./kumo places link PLACE RECORDING.',
    )
  const shown = (await places(['show', place.id, before.recordingId])) as unknown as {
    space: ReturnType<typeof mapSpace> & { stale?: { against: string } }
  }
  const { recordings } = (await places(['history', place.id])) as unknown as History
  requirePlaced(shown.space, after.recordingId, before.recordingId, recordings)
  if (shown.space.stale)
    throw new Refusal(
      'stale_alignment',
      `${before.name} rests on ${shown.space.stale.against}, which was corrected. Align that recording again first.`,
      'unavailable',
      { ...shown.space.stale },
    )
  requireUncircular(after.recordingId, before.recordingId, recordings)
  return shown.space as Extract<ReturnType<typeof mapSpace>, { known: true }>
}

async function saveMarked(
  place: { id: string },
  after: Chosen,
  target: Awaited<ReturnType<typeof requireSavable>>,
  landmarks: Landmark[],
  fit: SpotFit,
  dryRun: boolean,
) {
  const { metresAtPivot, degrees, pivot } = target.uncertainty
  const centre = move(target.transform, fit.pivot)
  const metres = added(
    reach({ uncertaintyMetres: metresAtPivot, uncertaintyDegrees: degrees, pivot }, centre),
    fit.uncertaintyMetres,
  )
  const turn = added(degrees, fit.uncertaintyDegrees)
  const { changed, mapping, nowStale } = (await places([
    'map-space',
    place.id,
    after.recordingId,
    `--matrix=${joined(target.transform, fit.toEarlier).join()}`,
    `--pivot=${centre.join()}`,
    ...(metres === null ? [] : [`--within-metres=${metres}`]),
    ...(turn === null ? [] : [`--within-degrees=${turn}`]),
    `--against=${target.mapping}`,
    '--by=stated',
    `--evidence=${sayLandmarks(landmarks, fit)}`,
    ...(dryRun ? ['--dry-run'] : []),
  ])) as unknown as {
    changed: boolean
    mapping: { id: string; replaces: string | null }
    nowStale?: string[]
  }
  return {
    changed,
    mapping: mapping.id,
    replaces: mapping.replaces,
    ...(nowStale ? { nowStale } : {}),
    ...(dryRun ? { dryRun } : {}),
  }
}

const joined = (a: number[], b: number[]) =>
  Array.from({ length: 16 }, (_, i) =>
    [0, 1, 2, 3].reduce((sum, k) => sum + a[4 * k + (i % 4)] * b[4 * Math.floor(i / 4) + k], 0),
  )

async function notesOf(recordingId: string): Promise<Notes | null> {
  let raw: string
  try {
    raw = await readFile(join(settingsFolder(), 'things', `${recordingId}.json`), 'utf8')
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return null
    throw new Refusal(
      'corrections_unreadable',
      `Kumo cannot read its names and corrections (${errorCode(e)}).`,
      'request',
    )
  }
  let value: unknown = null
  try {
    value = JSON.parse(raw)
  } catch {}
  return readNotes(value, recordingId)
}

function withSide<T>({ path, name, recordingId }: Chosen, use: (side: Side, notes: string[]) => Promise<T>) {
  return withScan(path, async ({ opened, scan }) => {
    if (opened.recordingId !== recordingId)
      throw new Refusal(
        'recording_conflict',
        `The file of ${name} is a different recording now. Link the right one again.`,
        'request',
      )
    const base = await instances(opened, scan)
    const kept = await notesOf(recordingId)
    const hash = createHash('sha256')
    if (kept)
      for (let at = 0; at < scan.source.size; at += 1 << 23)
        hash.update(await scan.source.bytes(at, Math.min(1 << 23, scan.source.size - at)))
    const same = !!kept && kept.recording.sha256 === hash.digest('hex')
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
    return use({ name, opened, scan, inventory }, notes)
  })
}

async function plansElsewhere(held: InPlace | null, besides: Chosen) {
  const { proposals, damaged = [] } = await listProposals()
  const own = (held?.every ?? [besides]).map((r) => r.recordingId)
  const lost = damaged
    .filter((d) => !d.recordingId || own.includes(d.recordingId))
    .map(
      (d) =>
        `Not checked: ${d.name ? `the proposal ${d.name}` : `a proposal, ${d.id}`}, because its record is damaged${d.recordingId ? '' : ' and may belong here'}. It was left alone. See ./kumo proposal list for the reason.`,
    )
  if (!held) return lost
  const elsewhere = held.all.flatMap(({ recordingId, name }) => {
    const own = proposals.filter((p) => p.recording.recordingId === recordingId).map((p) => p.name)
    if (recordingId === besides.recordingId || !own.length) return []
    return [
      `Not checked: ${own.join(', ')}, made on ${name}. Name ${name} as the earlier recording to check ${own.length === 1 ? 'it' : 'them'}.`,
    ]
  })
  return [...elsewhere, ...lost]
}

async function plansOn(path: string, name: string) {
  const { proposals } = await listProposals(path)
  const planned: Planned[] = []
  const skipped: string[] = []
  for (const p of proposals) {
    if (p.copy !== 'same') {
      skipped.push(
        `Not checked: ${p.name}, because it was made on another copy of ${name}, with other bytes. Compare with that copy, or make the proposal again on this one.`,
      )
      continue
    }
    const hidden = p.alternatives.filter((a) => a.hidden).map((a) => a.name)
    if (hidden.length)
      skipped.push(
        `Not checked: ${hidden.join(', ')} in ${p.name}, because ${hidden.length === 1 ? 'it is' : 'they are'} hidden. Show ${hidden.length === 1 ? 'it' : 'them'} with ./kumo proposal unhide.`,
      )
    for (const a of p.alternatives) {
      if (a.hidden) continue
      const { alternatives } = await showProposal(path, p.id, { alternative: a.id })
      const [{ geometry, revision, revisions }] = alternatives
      const createdAt = revisions.find((r) => r.revision === revision)?.createdAt ?? p.createdAt
      planned.push({
        proposal: { id: p.id, name: p.name },
        alternative: { id: a.id, name: a.name },
        revision,
        createdAt,
        geometry,
      })
    }
  }
  return { planned, skipped }
}

async function correctionsIn(place: { id: string } | null, ids: string[]) {
  if (!place) return []
  const { recordings } = (await places(['history', place.id])) as unknown as {
    recordings: { recordingId: string; space: SpaceVersion[] }[]
  }
  return recordings
    .filter((r) => ids.includes(r.recordingId))
    .flatMap(({ recordingId, space }) =>
      space.flatMap((v): Correction[] => {
        const was = space.find((o) => o.id === v.replaces)
        if (!was?.transform || JSON.stringify(was.transform) === JSON.stringify(v.transform)) return []
        return [
          { recordingId, was: was.id, now: v.id, at: v.createdAt, from: was.transform, to: v.transform },
        ]
      }),
    )
}

async function sizesOn({ opened, scan }: Side, wanted: unknown[]) {
  const out: Measured[] = []
  for (const value of wanted) {
    const reference = readSizeReference(value)
    if (reference.recordingId !== opened.recordingId)
      throw new Refusal(
        'wrong_recording',
        'A saved size belongs to another recording. Give sizes measured in the earlier one.',
        'request',
      )
    const { metres, range } = await answerSize(opened, scan, reference)
    const pairs: Measured['pairs'] = []
    for (const [i, pick] of reference.a.entries())
      pairs.push([(await pickEnd(scan, pick, 'a')).world, (await pickEnd(scan, reference.b[i], 'b')).world])
    out.push({
      what: `The saved size of ${metres.toFixed(2)} m`,
      metres,
      plusMinus: Math.max(range.high - metres, metres - range.low),
      along: reference.along,
      pairs,
      reference: { ...reference },
    })
  }
  return out
}

export type ChangesRequest = {
  place?: string
  earlier?: string
  later?: string
  sizes?: unknown[]
  landmarks?: unknown
  save?: 'now' | 'dry-run'
}
type Out = { plan?: string | false; photographs?: string | false; most?: number; short?: boolean }

async function choose({ place: query, earlier, later }: ChangesRequest) {
  if (query !== undefined) {
    const held = await inPlace(query)
    const after = later === undefined ? await newest(held) : await pick(held, held.all, later)
    const before = earlier === undefined ? await newest(held, after) : await pick(held, held.all, earlier)
    return {
      place: held.place,
      before,
      after,
      notCompared: held.all.filter((r) => r !== before && r !== after).map((r) => r.name),
      held,
    }
  }
  if (earlier === undefined || later === undefined)
    throw invalid('Give a place, or an earlier and a later recording.')
  const [before, after] = [await seen(earlier), await seen(later)]
  const [a, b] = [
    await placesHolding(before.recordingId, before.mark),
    await placesHolding(after.recordingId, after.mark),
  ]
  const [shared] = a.matched.filter((p) => b.matched.some((q) => q.id === p.id))
  if (!shared)
    return { place: null, before: before as Chosen, after: after as Chosen, notCompared: [], held: null }
  const held = await inPlace(shared.id)
  const of = (c: Chosen): Chosen => ({
    ...c,
    link: held.all.find((r) => r.recordingId === c.recordingId)?.link ?? null,
  })
  return { place: held.place, before: of(before), after: of(after), notCompared: [], held }
}

function orderOf(before: Chosen, after: Chosen) {
  const [a, b] = [before, after].map((c) => ({ made: madeAt(c), window: c.link ? windowOf(c.link) : null }))
  if (a.window?.known && b.window?.known) {
    const gap = b.window.start[0] - a.window.end[1]
    if (gap >= 0) return { decided: true, say: 'The clocks of both recordings show which came first.' }
    if (a.window.start[0] - b.window.end[1] >= 0)
      throw new Refusal(
        'wrong_order',
        `${after.name} was made before ${before.name}. Give them the other way round.`,
        'request',
      )
    return {
      decided: false,
      say: 'The stated clock errors are too large to tell which recording came first.',
    }
  }
  if (!a.made || !b.made)
    return {
      decided: false,
      say: 'Nobody stated when these recordings were made, so the order is the one you gave.',
    }
  if (b.made.at < a.made.at)
    throw new Refusal(
      'wrong_order',
      `By ${[a, b].some(({ made }) => made?.from === 'clock') ? 'the clock stated for a recording' : 'the dates in the files'}, ${after.name} was made before ${before.name}. Give them the other way round, or correct the clock with ./kumo places map-clock.`,
      'request',
    )
  return {
    decided: false,
    say:
      a.made.from === 'clock' && b.made.from === 'clock'
        ? 'The order comes from clocks stated without an error, so it is not certain.'
        : 'The order comes from the dates written in the files, which nobody checked against a clock.',
  }
}

export async function renderChanges(request: ChangesRequest, { plan, photographs, most, short }: Out = {}) {
  keepScans()
  const { place, before: first, after: second, notCompared, held } = await choose(request)
  if (first.recordingId === second.recordingId) throw invalid('Give two different recordings.')
  for (const c of [first, second])
    if (!(await exists(c.path)))
      throw new Refusal(
        'input_not_found',
        `Kumo cannot find the file of ${c.name}. Link it again with ./kumo places link PLACE RECORDING.`,
        'request',
      )
  const order = orderOf(first, second)
  const landmarks = request.landmarks === undefined ? null : readLandmarks(request.landmarks)
  if (request.save && !landmarks)
    throw invalid('--save keeps the fit of landmarks. Give at least 3 with --landmark.')
  const target = request.save ? await requireSavable(place, first, second) : null
  const saved = place
    ? await savedJoin(place, first, second).catch((e) => {
        if (landmarks && e instanceof Refusal && e.issue.code === 'stale_alignment') return null
        throw e
      })
    : null
  return withSide(first, (before, notesA) =>
    withSide(second, async (after, notesB) => {
      const marked = landmarks ? await markedJoin(before, after, landmarks) : null
      const join = marked?.join ?? saved ?? (await computedJoin(before, after))
      const compared = await compare(before, after, join)
      if (target && !compared.relation.confirmed)
        throw new Refusal(
          'landmarks_not_confirmed',
          'Too few walls and things agree with these landmarks, so the fit was not saved. Check them, or give more.',
          'unavailable',
        )
      const kept =
        marked && target && place && landmarks
          ? await saveMarked(place, second, target, landmarks, marked.fit, request.save === 'dry-run')
          : null
      const { list, say } = tell(compared)
      const { planned, skipped } = await plansOn(first.path, first.name)
      const elsewhere = await plansElsewhere(held, first)
      const stored = place ? await loadSets() : { sets: [], damaged: [] }
      const live = stored.sets.filter((s) => s.placeId === place?.id && !s.removedAt)
      const unread = stored.damaged.map(
        (id) =>
          `Not checked: ${id}, a set of sensor readings that may belong here, because its record is damaged. It was left alone. Add its file again with ./kumo readings add.`,
      )
      const sets = (
        await Promise.all(
          live.map(async (s) => {
            try {
              return [{ ...s, rows: await rowsOf(s) }]
            } catch (e) {
              if (!(e instanceof Refusal)) throw e
              unread.push(`Not checked: the readings of ${s.source}. ${e.issue.message}`)
              return []
            }
          }),
        )
      ).flat()
      const taken = sets.flatMap((s) =>
        s.spots.flatMap(({ recordingId, thing, point, mapping }): Taken[] =>
          recordingId === first.recordingId && (thing || point)
            ? [
                {
                  what: `The place where ${s.source} was read${thing ? `, ${thing}` : point ? `, ${point.join(', ')}` : ''}`,
                  ...(thing ? { thing } : {}),
                  ...(point ? { point } : {}),
                  mapping,
                  reference: { readings: s.id, source: s.source },
                },
              ]
            : [],
        ),
      )
      const notChecked = [...skipped, ...elsewhere, ...unread]
      const standing = await standings(compared, {
        planned,
        sizes: await sizesOn(before, request.sizes ?? []),
        taken,
        corrections: await correctionsIn(place, [first.recordingId, second.recordingId]),
      })
      const told = short ? shortened(list) : { shown: list, leftOut: 0 }
      const title = `What changed${place ? ` in ${place.name}` : ''}`
      const dated = (c: Chosen) => `${c.name}${c.created ? ` (${c.created.slice(0, 10)})` : ''}`
      const { drawing, camera } = drawChanges(
        compared,
        list,
        title,
        `${dated(first)} and then ${dated(second)}, in the coordinates of ${first.name}`,
      )
      const drawn = plan === false ? undefined : await drawPlan(drawing, plan, most)
      const sheet = pairSheet(compared, list)
      const pairs =
        photographs === false || !sheet.panels.length
          ? undefined
          : await drawPairs(compared, sheet, photographs, most)
      const about = (c: Chosen, s: Side) => ({
        name: c.name,
        recordingId: c.recordingId,
        recordedAt: c.created,
        frames: s.scan.frames.length,
      })
      return {
        jpeg: drawn,
        pairs,
        recordingId: second.recordingId,
        ...(place ? { place } : {}),
        earlier: about(first, before),
        later: about(second, after),
        order,
        say: [...say, ...notChecked, ...(order.decided ? [] : [order.say]), ...notesA, ...notesB].map(
          oneLine,
        ),
        changes: told.shown.map((t) => entry(compared, t)),
        ...(told.leftOut ? { changesLeftOut: told.leftOut } : {}),
        unchanged: unchangedIn(compared),
        standing,
        ...(notChecked.length ? { notChecked } : {}),
        ...(sets.length ? { readings: sets.map((s) => briefSet(s, [first, second], compared)) } : {}),
        ...(notCompared.length
          ? {
              notCompared: {
                recordings: notCompared,
                message: 'Only two recordings are compared at a time. Name another pair to compare these.',
              },
            }
          : {}),
        ...(held?.others ? { withoutScale: held.others } : {}),
        join: {
          how: join.how,
          mappings: join.mappings,
          laterToEarlier: join.toEarlier.map((v) => tidy(v, 6)),
          withinMetres: join.within([0, 0, 0]),
          ...(marked
            ? {
                landmarks: marked.fit.pairs,
                medianMetres: marked.fit.medianMetres,
                worstMetres: marked.fit.worstMetres,
                error: {
                  metresAtPivot: marked.fit.uncertaintyMetres,
                  degrees: marked.fit.uncertaintyDegrees,
                  pivot: spot(marked.fit.pivot),
                },
                saved: kept,
              }
            : {}),
        },
        picture: { camera, coordinates: `${first.name}, the earlier recording` },
        ...(pairs ? { photographs: sheet.shown } : {}),
      }
    }),
  )
}

async function drawPlan(drawing: Parameters<typeof svg>[0], out: string | undefined, most?: number) {
  if (out === undefined || extname(out).toLowerCase() === '.png')
    return (await drawMarks(drawing, out, most)).jpeg
  try {
    await save(out, svg(drawing))
  } catch (e) {
    throw fileRefusal(e, 'output')
  }
}

const drawPairs = (
  { before, after }: Compared,
  { panels, panelWidth }: ReturnType<typeof pairSheet>,
  out: string | undefined,
  most = Infinity,
) =>
  withTemporaryDirectory('kumo-pairs-', async (folder) => {
    const input = join(folder, 'pictures')
    const parts: Uint8Array[] = []
    let offset = 0
    const placed = []
    for (const { own, ...panel } of panels) {
      const { scan } = own === 'before' ? before : after
      const bytes = await scan.source.bytes(panel.offset, panel.bytes)
      parts.push(bytes)
      placed.push({ ...panel, offset })
      offset += bytes.length
    }
    await writeFile(input, Buffer.concat(parts), { flag: 'wx', mode: 0o600 })
    for (let width = panelWidth; ; width = Math.round(width * 0.8)) {
      const { jpeg } = await drawPicture({ input, out, columns: 2, panelWidth: width, panels: placed })
      if (!jpeg || width < 160 || (jpeg.length * 3) / 4 <= most) return jpeg
    }
  })

function entry(
  { before, after }: Compared,
  { number, status, say, change, wall }: ReturnType<typeof tell>['list'][number],
) {
  const thing = ({ inventory }: Side, k: number) => ({
    id: inventory.things[k].id,
    ...(inventory.names.has(inventory.things[k].id)
      ? { name: inventory.names.get(inventory.things[k].id)?.name }
      : {}),
    centre: spot(centreOf(inventory.things[k].box)),
  })
  if (wall) {
    const { wall: id, in: own, opening, is, from, to, metres } = wall
    return {
      number,
      status: is,
      say,
      wall: id,
      in: own,
      ...(opening ? { opening } : {}),
      from: from.map((v) => tidy(v)),
      to: to.map((v) => tidy(v)),
      metres: tidy(metres, 2),
    }
  }
  const c = change as NonNullable<typeof change>
  return {
    number,
    status,
    say,
    ...(c.earlier.length ? { earlier: c.earlier.map((k) => thing(before, k)) } : {}),
    ...(c.later.length ? { later: c.later.map((k) => thing(after, k)) } : {}),
    ...(c.stillThere ? { stillThere: true } : {}),
    ...(c.oldPlace ? { oldPlace: c.oldPlace } : {}),
    ...(c.newPlace ? { newPlaceBefore: c.newPlace } : {}),
    ...(c.notSeenIn ? { notSeenIn: c.notSeenIn } : {}),
    ...(c.hiddenBy ? { hiddenBy: c.hiddenBy } : {}),
    ...(c.status === 'moved' && c.metres !== undefined ? { movedMetres: tidy(c.metres, 2) } : {}),
    ...(c.photographs ? { photographs: c.photographs } : {}),
  }
}

function unchangedIn({ before, after, changes, walls }: Compared) {
  return {
    things: changes
      .filter((c) => c.status === 'same')
      .map((c) => ({
        earlier: c.earlier.map((k) => before.inventory.things[k].id),
        later: c.later.map((n) => after.inventory.things[n].id),
        ...(c.metres === undefined ? {} : { offMetres: tidy(c.metres, 2) }),
      })),
    walls: walls.filter((w) => w.status === 'same').map((w) => w.opening ?? w.wall),
    wallsNotSeenAgain: walls.filter((w) => w.status === 'not seen').map((w) => w.opening ?? w.wall),
  }
}

const store = () => join(settingsFolder(), 'readings')
const where = 'the readings folder in ~/Library/Application Support/Kumo, or in KUMO_HOME when that is set'

async function loadSets() {
  let names: string[]
  try {
    names = await readdir(store())
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return { sets: [], damaged: [] }
    throw new Refusal(
      'readings_unreadable',
      `Kumo cannot read its readings (${errorCode(e)}). Check ${where}.`,
      'request',
    )
  }
  const sets: ReadingSet[] = []
  const damaged: string[] = []
  for (const name of names.filter((n) => /^readings-[0-9a-f]{8}\.json$/.test(n)).sort()) {
    const value: unknown = await readFile(join(store(), name), 'utf8')
      .then(JSON.parse)
      .catch(() => null)
    if (isReadingSet(value)) sets.push(value)
    else damaged.push(name.slice(0, -5))
  }
  return { sets, damaged }
}

async function rowsOf(set: ReadingSet): Promise<Row[]> {
  const bytes = await readFile(join(store(), `${set.id}.original.${set.file.format}`)).catch(() => null)
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== set.file.sha256)
    throw new Refusal(
      'readings_damaged',
      `The original file kept for ${set.id} is missing or was changed, so Kumo does not use it. Add the file again.`,
      'invalid',
    )
  return parseReadings(bytes.toString('utf8'), set.file.format, set.unit).rows
}

async function change<T extends { changed: boolean }>(
  dryRun: boolean,
  work: (write: (set: ReadingSet, original?: Uint8Array) => Promise<void>) => Promise<T>,
) {
  if (dryRun) return { ...(await work(async () => undefined)), dryRun: true }
  let lock: FileHandle | undefined
  const put = async (path: string, data: string | Uint8Array) => {
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
      await rename(temporary, path)
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }
  try {
    await mkdir(store(), { recursive: true, mode: 0o700 })
    lock = await takeLock(join(store(), 'readings.lock'))
    return await work(async (set, original) => {
      if (original) await put(join(store(), `${set.id}.original.${set.file.format}`), original)
      await put(join(store(), `${set.id}.json`), `${JSON.stringify(set, null, 2)}\n`)
    })
  } catch (e) {
    if (e instanceof RecordingError || !errorCode(e)) throw e
    throw new Refusal(
      'readings_unwritable',
      `Kumo cannot save its readings (${errorCode(e)}). Check ${where}.`,
      'request',
    )
  } finally {
    await lock?.close()
  }
}

async function findSet(query: string) {
  const { sets, damaged } = await loadSets()
  const found = sets.filter((s) => s.id === query || s.source.toLowerCase() === query.trim().toLowerCase())
  if (found.length === 1) return found[0]
  throw new Refusal(
    damaged.includes(query) ? 'readings_damaged' : found.length ? 'ambiguous_readings' : 'readings_not_found',
    damaged.includes(query)
      ? `The record of ${query} is damaged. It was left alone. Add the file again.`
      : found.length
        ? `Several sets come from "${query}". Use an ID.`
        : `There are no readings called "${query}". Run ./kumo readings to see them.`,
    'request',
    { readings: (found.length ? found : sets).map(({ id, source }) => ({ id, source })) },
  )
}

async function spotFor(held: InPlace, wanted: Where): Promise<Spot> {
  if (!wanted.recording)
    throw invalid(
      'Say which recording the place belongs to with --recording, or in a recording column. A thing or a point means nothing without one.',
    )
  const chosen = await pick(held, wanted.thing || wanted.point ? held.all : held.every, wanted.recording)
  const { recordingId } = chosen
  const link = chosen.link as Link
  const point = wanted.thing
    ? await withSide(chosen, async ({ inventory }) => {
        const thing = inventory.things[indexOf(inventory, wanted.thing as string)]
        return { thing: thing.id, at: spot(centreOf(thing.box)) }
      })
    : wanted.point
      ? { at: wanted.point }
      : null
  if (!point) return { recordingId, mapping: null, placed: null }
  const placed = mapPoint(link, point.at, wanted.second)
  if (!placed.known && (placed.reason === 'outside_validity' || placed.reason === 'time_needed'))
    throw new Refusal(
      'outside_validity',
      placed.reason === 'time_needed'
        ? `The space mapping of ${chosen.name} holds for only part of it, because its camera moved. Say when the place was pointed out with --second, in seconds of the recording.`
        : `No space mapping of ${chosen.name} covers second ${wanted.second}. Its camera moved, so the older mapping does not hold there. Add one for that part with ./kumo places map-space PLACE RECORDING --from SECONDS. Nothing was saved.`,
      'unavailable',
      {
        recordingId,
        second: wanted.second ?? null,
        mappings: link.space.map(({ id, from, to }) => ({ id, from, to })),
      },
    )
  return {
    recordingId,
    ...('thing' in point ? { thing: point.thing } : {}),
    point: point.at as XYZ,
    ...(wanted.second === undefined ? {} : { second: wanted.second }),
    mapping: placed.known ? placed.mapping : null,
    placed: placed.known ? (placed.place as XYZ) : null,
  }
}

type AddOptions = { source?: string; unit?: string; where: Where; dryRun: boolean }

async function addReadings(query: string, path: string, { source, unit, where: common, dryRun }: AddOptions) {
  const name = source?.replace(/\s+/g, ' ').trim()
  if (!name || name.length > 80) throw invalid('Name the sensor with --source, in up to 80 characters.')
  const format = extname(path).slice(1).toLowerCase()
  if (format !== 'csv' && format !== 'json')
    throw new Refusal('unsupported_format', 'Give a .csv or .json file of readings.', 'unsupported')
  let bytes: Buffer
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > readingLimits.bytes) throw Object.assign(new Error(), { code: 'EFBIG' })
    const file = await open(path, 'r')
    try {
      bytes = await file.readFile()
    } finally {
      await file.close()
    }
  } catch (e) {
    throw fileRefusal(e, 'input')
  }
  const { rows, ignored } = parseReadings(bytes.toString('utf8'), format, unit?.trim() || null)
  const held = await inPlace(query)
  const spots: Spot[] = []
  const keys = new Map<string, number>()
  const spotOf: number[] = []
  for (const { at } of rows) {
    const own = at.thing || at.point ? { recording: common.recording, ...at } : { ...common, ...at }
    const key = JSON.stringify([own.recording, own.thing, own.point, own.second])
    let n = keys.get(key)
    if (n === undefined) {
      n = spots.push(await spotFor(held, own)) - 1
      keys.set(key, n)
    }
    spotOf.push(n)
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const id = `readings-${createHash('sha256')
    .update(JSON.stringify([held.place.id, name.toLowerCase(), sha256]))
    .digest('hex')
    .slice(0, 8)}`
  return change(dryRun, async (write) => {
    const { sets } = await loadSets()
    const existing = sets.find((s) => s.id === id)
    const set: ReadingSet = {
      version: 1,
      kind: 'kumo-readings',
      id,
      placeId: held.place.id,
      source: name,
      file: { name: basename(path), format, sha256, bytes: bytes.length },
      unit: unit?.trim() || null,
      where: common,
      spots,
      spotOf,
      clock: existing?.clock ?? [],
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      removedAt: null,
    }
    const same = !!existing && JSON.stringify(existing) === JSON.stringify(set)
    if (!same) await write(set, bytes)
    return {
      changed: !same,
      place: held.place,
      ...describeSet(set, rows, held.every),
      ...(ignored.length ? { ignoredColumns: ignored } : {}),
    }
  })
}

function describeSet(set: ReadingSet, rows: Row[], recordings: Chosen[], most = Infinity) {
  const windows = recordings.flatMap((r) =>
    r.link ? [{ name: r.name, recordingId: r.recordingId, window: windowOf(r.link) }] : [],
  )
  const moments = rows.map((r) => momentOf(r.time, set.clock))
  const unknown = moments.find((m) => !m.known)
  const clock = set.clock.at(-1)
  const spots = set.spots.map((s) => {
    const own = recordings.find((r) => r.recordingId === s.recordingId)
    const now = own?.link && s.point ? mapPoint(own.link, s.point, s.second) : null
    const moved =
      s.mapping &&
      now?.known &&
      now.mapping !== s.mapping &&
      (now.place as number[]).some((v, i) => Math.abs(v - (s.placed as number[])[i]) > 0.005)
    return {
      recording: own?.name ?? s.recordingId,
      ...s,
      ...(moved
        ? {
            corrected: {
              mapping: now.mapping,
              placed: now.place,
              message:
                'The mapping was corrected after these readings were added. placed is where they were put then.',
            },
          }
        : {}),
    }
  })
  return {
    id: set.id,
    source: set.source,
    file: set.file,
    addedAt: set.addedAt,
    ...(set.removedAt ? { removedAt: set.removedAt } : {}),
    clock: clock ?? null,
    clockState: unknown ? ('clock unknown' as const) : ('known' as const),
    ...(unknown && !unknown.known ? { clockNote: unknown.message } : {}),
    places: spots,
    count: rows.length,
    readings: rows.slice(0, most).map((r, i) => {
      const moment = moments[i]
      return {
        row: r.row,
        time: r.time,
        value: r.value,
        unit: r.unit,
        ...(set.spots.length > 1 ? { place: set.spotOf[i] } : {}),
        ...(moment.known ? { at: moment.at, withinSeconds: moment.withinSeconds } : {}),
        orders: windows.map(({ name, window }) => {
          const possible = ordersOf(moment, window)
          return {
            recording: name,
            possible,
            decided: possible.length === 1,
            say: sayOrder(possible, moment, window, name),
          }
        }),
      }
    }),
    ...(rows.some((r) => r.unit === null)
      ? { unitNote: 'Some readings have no unit. Kumo does not guess one.' }
      : {}),
    note: 'Readings keep the order of their own times. Their order against the recordings rests on the clocks.',
  }
}

function briefSet({ rows, ...set }: ReadingSet & { rows: Row[] }, pair: Chosen[], { before }: Compared) {
  const { readings, clockState, clockNote, count, places: spots } = describeSet(set, rows, pair)
  const undecided = readings.filter((r) => r.orders.some((o) => !o.decided))
  const between = readings.filter(
    (r) => r.orders[0]?.possible.join() === 'after' && r.orders[1]?.possible.join() === 'before',
  )
  const later = readings.filter((r) => r.orders[1]?.possible.join() === 'after')
  const word = (r: (typeof readings)[number]) => `${r.value}${r.unit ? ` ${r.unit}` : ''} at ${r.time}`
  const near = spots.map(
    (s) => s.thing ?? (s.point ? `${s.point.join(', ')} in ${s.recording}` : `somewhere in ${s.recording}`),
  )
  return {
    id: set.id,
    source: set.source,
    near,
    count,
    clockState,
    say: [
      ...(clockState === 'clock unknown'
        ? [
            `${set.source}: ${clockNote} So each reading may be from before, during or after either recording.`,
          ]
        : [
            ...between
              .slice(0, 5)
              .map((r) => `${set.source}: ${word(r)}. After ${pair[0].name} and before ${pair[1].name}.`),
            ...undecided.slice(0, 5).map(
              (r) =>
                `${set.source}: ${word(r)}. ${r.orders
                  .filter((o) => !o.decided)
                  .map((o) => o.say)
                  .join(' ')}`,
            ),
            ...(later.length
              ? [
                  `${set.source}: ${later.length === 1 ? 'one reading came' : `${later.length} readings came`} after ${pair[1].name}, so what the scans show may be out of date. The last is ${word(later[later.length - 1])}.`,
                ]
              : []),
            ...(between.length + undecided.length + later.length
              ? []
              : [`${set.source}: no reading falls between the two recordings.`]),
          ]),
    ],
    readings: readings.slice(0, 12).map((r) => ({
      time: r.time,
      value: r.value,
      unit: r.unit,
      possible: Object.fromEntries(
        r.orders.map((o) => [o.recording === before.name ? 'earlier' : 'later', o.possible]),
      ),
    })),
  }
}

const text = { type: 'string' as const }
const flag = { type: 'boolean' as const }

function parse<T extends NonNullable<Parameters<typeof parseArgs>[0]>['options']>(
  argv: string[],
  options: T,
  usage: string,
) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (/^--(point|ahead|zone)$/.test(argv[i]) && next !== undefined && /^-[\d.]/.test(next)) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  try {
    return parseArgs({ args: joined, allowPositionals: true, options })
  } catch (e) {
    throw invalid(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${usage}`,
    )
  }
}

const amount = (value: string | undefined, name: string) => {
  if (value === undefined) return null
  if (!value.trim() || !Number.isFinite(Number(value))) throw invalid(`Give a number for --${name}.`)
  return Number(value)
}

export async function readings(argv: string[]) {
  const { values, positionals } = parse(
    argv,
    {
      source: text,
      recording: text,
      thing: text,
      point: text,
      second: text,
      unit: text,
      zone: text,
      zero: text,
      ahead: text,
      within: text,
      by: text,
      evidence: text,
      'dry-run': flag,
    },
    readingHelp,
  )
  const [action = 'list', first, second, ...rest] = positionals
  const takes: Record<string, [number[], string[]]> = {
    list: [[0, 1], []],
    add: [[2], ['source', 'recording', 'thing', 'point', 'second', 'unit', 'dry-run']],
    show: [[1], []],
    clock: [[1], ['zone', 'zero', 'ahead', 'within', 'by', 'evidence', 'dry-run']],
    remove: [[1], ['dry-run']],
    restore: [[1], ['dry-run']],
  }
  const rule = Object.hasOwn(takes, action) ? takes[action] : null
  const given = [first, second, ...rest].filter((v) => v !== undefined).length
  if (!rule?.[0].includes(given)) throw invalid(readingHelp)
  for (const key of Object.keys(values))
    if (!rule[1].includes(key)) throw invalid(`readings ${action} does not take --${key}. ${readingHelp}`)
  const dryRun = !!values['dry-run']
  if (action === 'list') {
    const place = first === undefined ? null : (await inPlace(first)).place
    const { sets, damaged } = await loadSets()
    return {
      readings: sets
        .filter((s) => !place || s.placeId === place.id)
        .map(({ id, placeId, source, file, unit, spotOf, clock, addedAt, removedAt }) => ({
          id,
          placeId,
          source,
          file,
          unit,
          count: spotOf.length,
          clock: clock.at(-1) ?? null,
          addedAt,
          ...(removedAt ? { removedAt } : {}),
        })),
      ...(damaged.length ? { damaged } : {}),
    }
  }
  if (action === 'add') {
    if (values.thing !== undefined && values.point !== undefined)
      throw invalid('Give a thing or a point, not both.')
    const at = values.point?.split(',').map((v) => amount(v, 'point') as number)
    if (at && at.length !== 3) throw invalid('Give --point as X,Y,Z in metres.')
    const picked = amount(values.second, 'second')
    return addReadings(first, resolve(second), {
      source: values.source,
      unit: values.unit,
      dryRun,
      where: {
        ...(values.recording ? { recording: values.recording } : {}),
        ...(values.thing ? { thing: values.thing } : {}),
        ...(at ? { point: at as XYZ } : {}),
        ...(picked === null ? {} : { second: picked }),
      },
    })
  }
  const set = await findSet(first)
  if (action === 'show') {
    const held = await inPlace(set.placeId)
    return { place: held.place, ...describeSet(set, await rowsOf(set), held.every) }
  }
  if (action === 'clock') {
    if (!values.by || !values.evidence)
      throw invalid(
        'Give --by measured, inferred or stated and --evidence TEXT, so the clock says what it rests on.',
      )
    const last = set.clock.at(-1)
    const wanted: ClockWanted = {
      zone: values.zone ?? last?.zone ?? null,
      zero: values.zero === undefined ? (last?.zero ?? null) : instant(values.zero),
      aheadSeconds:
        amount(values.ahead, 'ahead') ?? last?.aheadSeconds ?? (values.zero === undefined ? null : 0),
      withinSeconds: amount(values.within, 'within') ?? last?.withinSeconds ?? null,
      by: values.by as Author,
      evidence: values.evidence,
    }
    return change(dryRun, async (write) => {
      const found = await findSet(set.id)
      const { changed } = sayClock(
        found.clock,
        wanted,
        `clock-${randomUUID().slice(0, 8)}`,
        new Date().toISOString(),
      )
      if (changed) await write(found)
      const held = await inPlace(found.placeId)
      return { changed, ...describeSet(found, await rowsOf(found), held.every) }
    })
  }
  return change(dryRun, async (write) => {
    const found = await findSet(set.id)
    const changed = (found.removedAt !== null) !== (action === 'remove')
    found.removedAt = action === 'remove' ? (found.removedAt ?? new Date().toISOString()) : null
    if (changed) await write(found)
    return {
      changed,
      id: found.id,
      source: found.source,
      removedAt: found.removedAt,
      note: 'The original file and its clock are kept.',
    }
  })
}

function summary(result: Omit<Awaited<ReturnType<typeof renderChanges>>, 'jpeg' | 'pairs'>, files: string[]) {
  const { say, standing, readings: taken, notCompared, earlier, later, join } = result
  const kept = join.saved
  return `${[
    ...files,
    ...(files.length ? [''] : []),
    `${earlier.name} (${earlier.recordedAt ?? 'no date'}) and then ${later.name} (${later.recordedAt ?? 'no date'})`,
    '',
    ...say,
    ...(kept
      ? [
          kept.dryRun
            ? `The fit would be saved as ${kept.mapping}. Nothing was written.`
            : `The fit ${kept.changed ? 'was' : 'is already'} saved as ${kept.mapping}.`,
        ]
      : []),
    ...(standing.length ? ['', 'What still holds'] : []),
    ...standing.map((s) => `  ${s.verdict.padEnd(15)}  ${oneLine(`${s.what}. ${s.why.join(' ')}`)}`),
    ...(taken ? ['', 'Readings'] : []),
    ...(taken ?? []).flatMap((s) => s.say.map((line) => `  ${oneLine(line)}`)),
    ...(notCompared
      ? ['', `Not compared: ${notCompared.recordings.join(', ')}. ${notCompared.message}`]
      : []),
  ].join('\n')}\n`
}

export async function changes(argv: string[]) {
  const { values, positionals } = parse(
    argv,
    {
      plan: text,
      photographs: text,
      size: { type: 'string', multiple: true },
      landmark: { type: 'string', multiple: true },
      save: flag,
      'dry-run': flag,
      json: flag,
    },
    help,
  )
  if (positionals.length < 1 || positionals.length > 3) throw invalid(help)
  const outs = [values.plan, values.photographs]
  for (const [i, out] of outs.entries()) {
    if (out === undefined) continue
    const allowed = i ? ['.png'] : ['.png', '.svg']
    if (!allowed.includes(extname(out).toLowerCase()))
      throw invalid(`Choose a new ${allowed.join(' or ')} path. ${help}`)
    if (await exists(out))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(out)
  }
  if (values['dry-run'] && !values.save)
    throw invalid('Give --dry-run with --save. Without --save nothing is written.')
  const landmarks = values.landmark?.map((pair) => {
    const sides = pair
      .split('/')
      .map((side) => side.split(',').map((v) => (v.trim() ? Number(v) : Number.NaN)))
    if (sides.length !== 2 || sides.some((side) => side.length !== 3))
      throw invalid('Give each --landmark as FRAME,X,Y/FRAME,X,Y, the earlier recording first.')
    const [earlier, later] = sides.map(([frame, x, y]) => ({ frame, x, y }))
    return { earlier, later }
  })
  const sizes = await Promise.all((values.size ?? []).map((s) => readReference(s, 'a saved size')))
  const { places: known } = await listPlaces()
  const isPlace = (name: string) =>
    known.some((p) => p.id === name || p.name.toLowerCase() === name.trim().toLowerCase())
  const [first, second, third] = positionals
  if (positionals.length === 1 && !isPlace(first))
    throw new Refusal(
      'place_not_found',
      `No place is called "${first}". Give a place, or an earlier and a later recording. ${help}`,
      'request',
      { places: known.map((p) => p.name) },
    )
  const request =
    positionals.length === 2 && !isPlace(first)
      ? { earlier: first, later: second }
      : { place: first, earlier: second, later: third }
  const {
    jpeg: _,
    pairs: __,
    ...result
  } = await renderChanges(
    {
      ...request,
      sizes,
      ...(landmarks ? { landmarks } : {}),
      ...(values.save ? { save: values['dry-run'] ? ('dry-run' as const) : ('now' as const) } : {}),
    },
    {
      plan: values.plan === undefined ? false : resolve(values.plan),
      photographs: values.photographs === undefined ? false : resolve(values.photographs),
    },
  )
  if (values.json) return result
  process.stdout.write(
    summary(
      result,
      outs.flatMap((o) => (o === undefined ? [] : [resolve(o)])),
    ),
  )
}
