import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { type FileHandle, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { lookAt, readPerspective } from '../core/camera.ts'
import { type Frame, photo, type Scan, type XYZ } from '../core/capture.ts'
import {
  type Anchor,
  type Author,
  alreadyHeld,
  anchorOf,
  applied,
  authors,
  batch,
  type Edit,
  type Known,
  live,
  lostRejections,
  type Notes,
  readChange,
  readNotes,
  requireRoom,
} from '../core/corrections.ts'
import { svg } from '../core/drawing.ts'
import { endWords, picturesOf, thingSheet } from '../core/drawthings.ts'
import { damagedNote, damagedSections } from '../core/geometry.ts'
import { boxOf, colourName, instances, measured } from '../core/inventory.ts'
import { traceFrom } from '../core/photographed.ts'
import { recordingMark, relate } from '../core/places.ts'
import { checked } from '../core/proof.ts'
import type { Recording } from '../core/proposal.ts'
import { type OpenedScan, RecordingError, Refusal } from '../core/recording.ts'
import {
  between,
  brief,
  called,
  described,
  indexOf,
  inView,
  matched,
  type Named,
  requireMatch,
  roomOf,
  sized,
  spot,
  whichAt,
  worded,
} from '../core/things.ts'
import { followFrom, type Trace, verdict } from '../core/trace.ts'
import { drawMarks, drawPicture, readPhotograph } from './draw.ts'
import { exists, fileRefusal, readReference, requireOutputFolder, save, withScan } from './files.ts'
import { places, placesHolding } from './places.ts'
import { findScan, settingsFolder, takeLock } from './rooms.ts'

const help = [
  'Use ./kumo inventory list ROOM, show ROOM THING [OTHER], which ROOM --pixel frame,x,y, trace ROOM --pixel frame,x,y or --thing THING,',
  'match EARLIER LATER, name|merge|split|reject|undo|edit|history ROOM. See docs/inventory.md.',
].join(' ')
const store = () => join(settingsFolder(), 'things')
const where = 'the things folder in ~/Library/Application Support/Kumo, or in KUMO_HOME when that is set'
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

type Pick = { frame: number; x: number; y: number }
type Base = Awaited<ReturnType<typeof instances>>
type Room = {
  path: string
  opened: OpenedScan
  scan: Scan
  recording: Recording
  base: Base
  notes: Notes | null
}

const digests = new WeakMap<Scan, Promise<string>>()

async function hashOf({ source }: Scan) {
  const hash = createHash('sha256')
  for (let at = 0; at < source.size; at += 1 << 23)
    hash.update(await source.bytes(at, Math.min(1 << 23, source.size - at)))
  return hash.digest('hex')
}

function digestOf(scan: Scan) {
  let digest = digests.get(scan)
  if (!digest) {
    digest = hashOf(scan)
    digests.set(scan, digest)
    digest.catch(() => digests.delete(scan))
  }
  return digest
}

function withRoom<T>(input: string, use: (room: Room) => Promise<T>) {
  return withScan(input, async ({ path, opened, scan }) => {
    const sha256 = await digestOf(scan)
    const recording = { recordingId: opened.recordingId, sha256, bytes: scan.source.size }
    const notes = await loadNotes(recording.recordingId)
    return use({ path, opened, scan, recording, base: await instances(opened, scan), notes })
  })
}

const fileOf = (recordingId: string) => join(store(), `${recordingId}.json`)

async function loadNotes(recordingId: string): Promise<Notes | null> {
  let raw: string
  try {
    raw = await readFile(fileOf(recordingId), 'utf8')
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return null
    throw new Refusal(
      'corrections_unreadable',
      `Kumo cannot read its names and corrections (${errorCode(e)}). Check the permissions of ${where}.`,
      'request',
    )
  }
  let value: unknown = null
  try {
    value = JSON.parse(raw)
  } catch {}
  return readNotes(value, recordingId)
}

async function inventoryOf({
  opened,
  scan,
  recording,
  base,
  notes,
}: Room): Promise<Named & { note?: string }> {
  const same = notes?.recording.sha256 === recording.sha256
  const { all, names, rejected, detached } = applied(
    base.cloud,
    base.all,
    same ? (notes as Notes).edits : [],
    (points) => boxOf(base, points),
  )
  const inventory = await measured(opened, scan, base, all)
  for (const id of new Set(rejected.map((r) => r.recordingId))) {
    const other = await loadNotes(id).catch(() => null)
    if (other) detached.push(...lostRejections(rejected, id, other.edits))
  }
  const lost = new Set(detached.map((d) => d.edit))
  const damaged = scan.meshes.length ? await damagedSections(scan).catch(() => 0) : 0
  const said = [
    ...(notes && !same
      ? ['Names and corrections were made on a different copy of this recording, so they were not applied.']
      : []),
    ...(damaged
      ? [`${damagedNote(damaged)} A table or seat there may be missing or listed as something else.`]
      : []),
  ]
  return {
    ...inventory,
    names,
    rejected: rejected.filter((r) => !lost.has(r.edit)),
    detached,
    ...(said.length ? { note: said.join(' ') } : {}),
  }
}

const common = (inventory: Named & { note?: string }) => ({
  recordingId: inventory.recordingId,
  units: 'metres' as const,
  ...(inventory.note ? { note: inventory.note } : {}),
  ...(inventory.detached?.length ? { notApplied: inventory.detached } : {}),
})

type Out = string | undefined
const jpegOf = (image?: string) => (image ? { jpeg: image } : {})

export function listThings(
  input: string,
  { page, full, out, picture = true }: { page?: number; full?: boolean; out?: Out; picture?: boolean } = {},
) {
  return withRoom(input, async (room) => {
    const inventory = await inventoryOf(room)
    const { things } = inventory
    const shown = things.flatMap((t, k) => (t.faint ? [] : [k]))
    const sheet = picture && shown.length ? thingSheet(room.opened, inventory, page) : null
    const drawn = sheet ? await drawPicture({ input: room.path, out, ...sheet.spec }) : null
    return {
      ...jpegOf(drawn?.jpeg),
      ...(out ? { picture: out } : {}),
      ...common(inventory),
      revision: room.notes?.edits.length ?? 0,
      things: shown.map((k) => (full ? described(inventory, k) : brief(inventory, k))),
      ...(sheet && sheet.pages > 1 ? { page: sheet.page, pages: sheet.pages, inPicture: sheet.shown } : {}),
      leftOut: things.length - shown.length + inventory.building,
      leftOutAs: { seenTooPoorly: things.length - shown.length, wallOrCeiling: inventory.building },
      limits:
        'Kumo does not know what a thing is. Two touching things may be listed as one, and very small, flat or hidden things are missing.',
    }
  })
}

const cameraOf = (f: Frame) => ({
  kind: 'perspective' as const,
  width: f.width / 2,
  height: f.height / 2,
  intrinsics: [
    (f.intrinsics[0] * f.width) / f.imageWidth / 2,
    (f.intrinsics[1] * f.height) / f.imageHeight / 2,
    (f.intrinsics[2] * f.width) / f.imageWidth / 2,
    (f.intrinsics[3] * f.height) / f.imageHeight / 2,
  ] as [number, number, number, number],
  pose: f.pose,
  near: 0.05,
  far: 100,
})

export type From = { frame?: number; eye?: XYZ; target?: XYZ }

export function showThings(input: string, ids: string[], from: From = {}, most: number | false = false) {
  if (!ids.length || ids.length > 2) throw invalid('Name one thing, or two to compare.')
  return withRoom(input, async (room) => {
    const inventory = await inventoryOf(room)
    const { scan, opened } = room
    const which = ids.map((id) => indexOf(inventory, id))
    if (which.length === 2 && which[0] === which[1]) throw invalid('Name two different things.')
    const looks = from.frame !== undefined || from.eye !== undefined || from.target !== undefined
    if (looks && which.length < 2) throw invalid('Name two things to learn which one is in front.')
    if (from.frame !== undefined && (from.eye || from.target))
      throw invalid('Give a frame, or an eye and a target.')
    if (from.frame !== undefined && !scan.frames[from.frame])
      throw new Refusal(
        'frame_out_of_range',
        `This scan has frames 0 to ${scan.frames.length - 1}.`,
        'request',
      )
    if (looks && from.frame === undefined && !(from.eye && from.target))
      throw invalid('Give both an eye and a target.')
    const pictures = most ? await render(await picturesOf(opened, scan, inventory, which, []), most) : []
    const pair = which.length === 2 ? await between(inventory, scan, which[0], which[1]) : null
    const camera =
      from.frame !== undefined
        ? cameraOf(scan.frames[from.frame])
        : from.eye && from.target
          ? readPerspective(lookAt(from.eye, from.target, { fov: 60, width: 160, height: 120 }))
          : null
    return {
      pictures,
      ...common(inventory),
      things: which.map((k) => described(inventory, k)),
      ...(pair ? { distance: pair } : {}),
      ...(camera ? { fromView: inView(inventory, camera, which[0], which[1]) } : {}),
    }
  })
}

export function thingAt(input: string, pick: Pick) {
  return withRoom(input, async (room) => {
    const inventory = await inventoryOf(room)
    return { ...common(inventory), pick, ...(await whichAt(inventory, room.scan, pick)) }
  })
}

type Pictures = Awaited<ReturnType<typeof picturesOf>>

const render = (all: Pictures, most: number) =>
  all.reduce(
    async (done, { drawing, ...rest }) => [
      ...(await done),
      { ...rest, drawing, jpeg: (await drawMarks(drawing, undefined, most)).jpeg },
    ],
    Promise.resolve([] as (Pictures[number] & { jpeg?: string })[]),
  )

function followedOf(inventory: Named, { ends, frames }: Trace, followed: NonNullable<Trace['followed']>) {
  const [a, b] = ends.map((end) => {
    const words = endWords(inventory, end).replace(/^lost/, 'is lost')
    if (!followed.inPicture || !end.photograph) return words
    return `${words.replace(/ here$/, '')} at pixel ${end.photograph.at.join(',')}`
  })
  const [first] = followed.tracks
  const { better, inPicture, together } = followed
  const where = inPicture
    ? `Followed along ${followed.pixels} pixels of photograph ${first.frame} only.`
    : `Followed along ${followed.pixels} pixels of photograph ${first.frame}, and in ${frames} photograph${frames === 1 ? '' : 's'} in all.`
  return {
    say: [
      ...(together ? ['Two or more cables run together here.'] : []),
      where,
      `One end ${worded(inventory, a)}, the other ${worded(inventory, b)}.`,
      ...(better
        ? [
            `Photograph ${better.frame} shows more of it: try pixel ${better.frame},${better.pixel.join(',')}.`,
          ]
        : []),
    ].join(' '),
    startedIn: first.frame,
    onlyInPicture: !!inPicture,
    ...(together ? { together } : {}),
    ...(better ? { betterPhotograph: { frame: better.frame, pixel: better.pixel } } : {}),
    ...(inPicture
      ? {}
      : {
          stretches: followed.stretches.map((s) => ({
            from: spot(s.from),
            to: spot(s.to),
            metres: Number(s.metres.toFixed(2)),
            photographs: s.photographs,
          })),
          withinMetres: followed.errorMetres,
        }),
    notPlaced: followed.unplaced,
    crossings: followed.crossings.map((c) => ({
      kind: c.kind,
      frame: c.frame,
      pixel: c.pixel,
      ...(c.at ? { at: spot(c.at) } : {}),
    })),
  }
}

function cable(inventory: Named, trace: Trace, n: number) {
  const result = verdict(trace)
  const { followed } = trace
  const open = !!followed && followed.unplaced > 0.03
  const slack = followed ? 2 * followed.errorMetres + 0.06 * trace.metres : 0.03 + 0.02 * trace.metres
  const { metres, low, high } = followed?.inPicture
    ? { metres: null, low: null, high: null }
    : sized(trace.metres, slack, open)
  return {
    id: `cable-${n + 1}`,
    looks: colourName(trace.colour),
    connection: result.status,
    ...(result.status === 'verified'
      ? { between: result.between.map((id) => ({ id, name: called(inventory, id as string) })) }
      : {}),
    why: worded(inventory, result.why),
    seenLength: {
      metres,
      low,
      high,
      say:
        metres === null
          ? 'Its length is not known.'
          : high === null
            ? `At least ${low.toFixed(2)} m of it was seen. Part of it could not be placed in the room.`
            : `${metres.toFixed(2)} m of it was seen, likely ${low.toFixed(2)} to ${high.toFixed(2)} m`,
    },
    ...(followed ? { followed: followedOf(inventory, trace, followed) } : {}),
    ends: trace.ends.map((end) => ({
      say: endWords(inventory, end),
      state: end.state,
      ...(end.join ? { join: end.join } : {}),
      ...(end.thing ? { thing: end.thing } : {}),
      ...(end.hiddenBy ? { hiddenBy: end.hiddenBy } : {}),
      ...(end.at ? { at: spot(end.at) } : {}),
      photograph: end.photograph,
      photographsThatShow: end.views,
      why: worded(inventory, end.why),
    })),
    ...(trace.branches.length
      ? {
          meetsLookAlikes: trace.branches.map((b) => ({
            at: spot(b.at),
            metres: Number(b.metres.toFixed(2)),
          })),
        }
      : {}),
    notJoined: trace.others.map((o) => ({
      metres: Number(o.metres.toFixed(2)),
      gapMetres: Number(o.gapMetres.toFixed(2)),
      from: spot(o.from),
      to: spot(o.to),
      why: `It looks the same, but Kumo could not follow it across the ${o.gapMetres.toFixed(2)} m between them, so they are two cables until something shows otherwise.`,
    })),
    path: trace.line.map(spot),
  }
}

export function traceCable(
  input: string,
  from: { pixel?: Pick; thing?: string },
  most: number | false = false,
  out?: string,
) {
  if ((from.pixel === undefined) === (from.thing === undefined))
    throw invalid('Start from one place: a pixel on the cable in one photograph, or a thing.')
  return withRoom(input, async (room) => {
    const { opened, scan } = room
    const inventory = await inventoryOf(room)
    const view = roomOf(inventory)
    const read = async (f: Frame) => readPhotograph(await photo(scan, f))
    let traces: Trace[]
    let more: { tangles: number; skipped: number } | null = null
    let start: number | null = null
    if (from.pixel) traces = [await traceFrom(scan, view, read, from.pixel)]
    else {
      start = indexOf(inventory, from.thing as string)
      const p = inventory.cloud.positions
      const points = inventory.things[start].points.map((i): XYZ => [p[3 * i], p[3 * i + 1], p[3 * i + 2]])
      ;({ traces, ...more } = await followFrom(scan, view, start, points))
    }
    for (const [i, trace] of traces.entries()) traces[i] = await checked(scan, read, trace)
    const ids = new Set(
      traces
        .flatMap((t) => t.ends.flatMap((e) => [e.thing, e.hiddenBy]))
        .flatMap((id) => {
          const k = inventory.things.findIndex((t) => t.id === id)
          return k >= 0 ? [k] : []
        }),
    )
    if (start !== null) ids.add(start)
    const drawings =
      (most || out) && traces.length ? await picturesOf(opened, scan, inventory, [...ids], traces) : []
    const pictures = most ? await render(drawings, most) : []
    const marked = drawings.find(({ kind }) => kind === 'photograph')
    if (out && marked) await drawMarks(marked.drawing, out)
    const cables = traces.map((t, n) => cable(inventory, t, n))
    return {
      pictures,
      ...(out && marked ? { picture: out, pictureFrame: marked.frame } : {}),
      ...common(inventory),
      ...(start === null
        ? { from: from.pixel }
        : { thing: inventory.things[start].id, name: called(inventory, inventory.things[start].id) }),
      cables,
      ...(more?.tangles || more?.skipped
        ? {
            notFollowed: `More strands reach it than are listed: ${[
              ...(more.tangles ? ['some are too tangled with others that look alike'] : []),
              ...(more.skipped ? [`${more.skipped} shorter ones were left out`] : []),
            ].join(', and ')}. Start from a pixel on one of them to try it alone.`,
          }
        : {}),
      ...(cables.length
        ? {}
        : {
            note: [
              'No cable was seen ending here. One that is hidden, very thin or the colour of what is behind it would not show, so this does not prove that nothing is connected. If a photograph shows one, start from a pixel in its middle.',
              ...(inventory.note ? [inventory.note] : []),
            ].join(' '),
          }),
    }
  })
}

async function alignment(before: Room, after: Room, wanted?: string) {
  const [a, b] = await Promise.all(
    [before, after].map(
      async ({ opened, scan }) =>
        (await placesHolding(opened.recordingId, await recordingMark(opened, scan.source))).records,
    ),
  )
  const shared = a
    .flatMap((one) => {
      const other = b.find((x) => x.id === one.id)
      return other
        ? [{ id: one.id, name: one.name, before: one.recordings[0], after: other.recordings[0] }]
        : []
    })
    .filter((p) => wanted === undefined || p.id === wanted || p.name.toLowerCase() === wanted.toLowerCase())
  if (!shared.length)
    throw new Refusal(
      'unknown_alignment',
      'These two scans are not linked to one place, so Kumo cannot tell whether anything stood where it stands now, and looks alone do not decide a match. Link and align them with ./kumo places link and map-space. See docs/places.md.',
      'unavailable',
      { recordings: [before.opened.recordingId, after.opened.recordingId] },
    )
  const [place] = shared
  const mapping = (point: XYZ, back: boolean) => {
    const sides = [{ link: place.after }, { link: place.before }] as const
    const { point: found } = back ? relate(sides[1], sides[0], point) : relate(sides[0], sides[1], point)
    return { at: found?.to as XYZ, uncertaintyMetres: found?.uncertaintyMetres ?? null }
  }
  mapping([0, 0, 0], false)
  return { place: { id: place.id, name: place.name }, mapping }
}

export function matchThings(
  earlier: string,
  later: string,
  { place, pair }: { place?: string; pair?: [string, string] } = {},
) {
  return withRoom(earlier, (before) =>
    withRoom(later, async (after) => {
      if (before.opened.recordingId === after.opened.recordingId) throw invalid('Give two different scans.')
      const aligned = await alignment(before, after, place)
      const [old, now] = [await inventoryOf(before), await inventoryOf(after)]
      const ids = pair && [old.things[indexOf(old, pair[0])].id, now.things[indexOf(now, pair[1])].id]
      const result = await matched(
        { inventory: old, scan: before.scan },
        { inventory: now, scan: after.scan },
        (p) => aligned.mapping(p, false),
        (p) => aligned.mapping(p, true),
      )
      const names = (inventory: Named, id: string | null) =>
        id && inventory.names.has(id) ? called(inventory, id) : undefined
      const say = <T extends { later: string; earlier: string | null }>(m: T) => {
        const name = names(now, m.later) ?? names(old, m.earlier)
        return name ? { name, ...m } : m
      }
      const notApplied = [...(old.detached ?? []), ...(now.detached ?? [])]
      const notes = [
        ...(old.note ? [`Earlier scan: ${old.note}`] : []),
        ...(now.note ? [`Later scan: ${now.note}`] : []),
      ]
      const base = {
        ...(notes.length ? { note: notes.join(' ') } : {}),
        ...(notApplied.length ? { notApplied } : {}),
        earlier: old.recordingId,
        later: now.recordingId,
        place: aligned.place,
        decidedBy: 'Position first, then size and colour. Looking alike never decides by itself.',
      }
      if (ids) return { ...base, match: say(requireMatch(result, ids[0], ids[1])) }
      return {
        ...base,
        matches: result.matches.map(say),
        missing: result.missing.map((m) => ({
          ...(names(old, m.earlier) ? { name: names(old, m.earlier) } : {}),
          ...m,
        })),
      }
    }),
  )
}

async function change<T>(work: () => Promise<T>): Promise<T> {
  let lock: FileHandle | undefined
  try {
    await mkdir(store(), { recursive: true, mode: 0o700 })
    lock = await takeLock(join(store(), 'things.lock'))
    return await work()
  } catch (e) {
    if (e instanceof Refusal && e.issue.code === 'settings_busy')
      throw new Refusal(
        'corrections_busy',
        'Another Kumo command is still saving names or corrections, so nothing was changed. Try again when it has finished.',
        'request',
      )
    if (e instanceof RecordingError || !errorCode(e)) throw e
    throw new Refusal(
      'corrections_unwritable',
      `Kumo cannot save this (${errorCode(e)}). Check ${where}.`,
      'request',
    )
  } finally {
    await lock?.close()
  }
}

async function write(notes: Notes) {
  const path = fileOf(notes.recording.recordingId)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(notes, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

async function pathOf(recordingId: string) {
  const { matched, different } = await placesHolding(recordingId, null)
  for (const { id } of [...matched, ...different]) {
    const place = (await places(['show', id])) as {
      recordings: { recordingId: string; file: { present: boolean; path: string } }[]
    }
    const held = place.recordings.find((r) => r.recordingId === recordingId && r.file.present)
    if (held) return held.file.path
  }
  return findScan(recordingId).then(
    ({ path }) => path,
    () => {
      throw new Refusal(
        'unknown_recording',
        'Kumo cannot find that other scan, so it cannot check what is being rejected. Nothing was changed. Give the full ID of a scan in a watched folder or linked to a place.',
        'request',
        { recordingId },
      )
    },
  )
}

async function rejectedIn(value: unknown, own: string) {
  const { recording, other } = (value ?? {}) as { recording?: unknown; other?: unknown }
  if (typeof recording !== 'string' || typeof other !== 'string' || !/^kumo1-[0-9a-f]{64}$/.test(recording))
    return undefined
  if (recording === own) throw invalid('Give the other scan as recording, not this one.')
  return withRoom(await pathOf(recording), async (room) => {
    if (room.recording.recordingId !== recording)
      throw invalid('Give recording as the full ID of the other scan.')
    const inventory = await inventoryOf(room)
    try {
      return anchorOf(inventory.things[indexOf(inventory, other)])
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      throw new Refusal(e.issue.code, `In the other scan: ${e.issue.message}`, e.issue.kind, e.details)
    }
  })
}

export function correctThings(
  input: string,
  wanted: unknown,
  by: Author,
  { revision, dryRun = false }: { revision?: number; dryRun?: boolean } = {},
) {
  const list = batch(wanted)
  return withRoom(input, async (room) => {
    const { recording, base } = room
    const others = new Map<unknown, Anchor | undefined>()
    for (const value of list)
      if ((value as { reject?: unknown } | null)?.reject !== undefined)
        others.set(value, await rejectedIn(value, recording.recordingId))
    const work = async () => {
      const notes: Notes = (await loadNotes(recording.recordingId)) ?? { version: 1, recording, edits: [] }
      if (notes.recording.sha256 !== recording.sha256)
        throw new Refusal(
          'changed_copy',
          'The saved names and corrections were made on a different copy of this recording: its bytes differ. Open the original copy.',
          'request',
          { expected: notes.recording, actual: recording },
        )
      const from = notes.edits.length
      if (revision !== undefined && revision !== from)
        throw new Refusal(
          'stale_revision',
          `The corrections are at revision ${from}, not ${revision}, so nothing was changed. List the things again.`,
          'request',
          { currentRevision: from, changedSince: notes.edits.slice(revision) },
        )
      requireRoom(notes, list.length)
      const made = new Date().toISOString()
      const edits: Edit[] = [...notes.edits]
      const added: Edit[] = []
      for (const value of list) {
        const { all } = applied(base.cloud, base.all, edits, (points) => boxOf(base, points))
        const known: Known[] = all.map(({ id, from, part }) => ({ id, from, box: boxOf(base, part.points) }))
        const read = readChange(value, known, edits)
        const seen = others.get(value)
        const next = read.kind === 'reject' && seen ? { ...read, other: seen.id, seen } : read
        if (alreadyHeld(edits, next)) continue
        const edit = { id: `edit-${randomBytes(4).toString('hex')}`, made, by, ...next } as Edit
        const after = applied(base.cloud, base.all, [...edits, edit], (points) => boxOf(base, points))
        if (after.detached.some((d) => d.edit === edit.id))
          throw new Refusal(
            'nothing_to_split',
            'All of it lies on one side, so there is nothing to split. Nothing was changed. Choose a height or box that cuts through it.',
            'request',
          )
        edits.push(edit)
        added.push(edit)
      }
      if (added.length && !dryRun) await write({ ...notes, edits })
      return { notes: { ...notes, edits }, from, added }
    }
    const { notes, from, added } = dryRun ? await work() : await change(work)
    const inventory = await inventoryOf({ ...room, notes })
    const touched = new Set(
      added.flatMap((e) =>
        e.kind === 'merge'
          ? [e.things[0].id]
          : e.kind === 'split'
            ? [`${e.thing.id}a`, `${e.thing.id}b`]
            : e.kind === 'undo'
              ? []
              : [e.thing.id],
      ),
    )
    return {
      changed: added.length > 0,
      ...(dryRun ? { dryRun: true } : {}),
      ...common(inventory),
      previousRevision: from,
      revision: dryRun ? from : notes.edits.length,
      edits: dryRun ? added.map(({ id: _, ...e }) => e) : added,
      things: inventory.things.flatMap((t, k) => (touched.has(t.id) ? [brief(inventory, k)] : [])),
      unchanged: 'The scan and every measured value stay as they were.',
    }
  })
}

export function correctionsOf(input: string) {
  return withRoom(input, async (room) => {
    const edits = room.notes?.edits ?? []
    const now = new Set(live(edits).map((e) => e.id))
    const inventory = await inventoryOf(room)
    return {
      ...common(inventory),
      revision: edits.length,
      edits: edits.map((e) => ({ ...e, active: now.has(e.id) })),
    }
  })
}

const text = { type: 'string' as const }
const flag = { type: 'boolean' as const }
const options = {
  pixel: text,
  thing: text,
  frame: text,
  eye: text,
  target: text,
  picture: text,
  pictures: text,
  page: text,
  place: text,
  pair: text,
  what: text,
  above: text,
  box: text,
  recording: text,
  other: text,
  file: text,
  by: text,
  as: text,
  why: text,
  revision: text,
  'dry-run': flag,
}
const editing = ['by', 'as', 'why', 'revision', 'dry-run']
const actions: Record<string, { names: [number, number]; flags: string[] }> = {
  list: { names: [1, 1], flags: ['picture', 'page'] },
  show: { names: [2, 3], flags: ['frame', 'eye', 'target', 'pictures'] },
  which: { names: [1, 1], flags: ['pixel'] },
  trace: { names: [1, 1], flags: ['pixel', 'thing', 'picture', 'pictures'] },
  match: { names: [2, 2], flags: ['place', 'pair'] },
  name: { names: [3, 3], flags: ['what', ...editing] },
  merge: { names: [3, 20], flags: editing },
  split: { names: [2, 2], flags: ['above', 'box', ...editing] },
  reject: { names: [2, 2], flags: ['recording', 'other', ...editing] },
  undo: { names: [2, 2], flags: editing },
  edit: { names: [1, 1], flags: ['file', ...editing] },
  history: { names: [1, 1], flags: [] },
}

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (
      /^--(pixel|eye|target|box|above|frame|page|revision)$/.test(argv[i]) &&
      next !== undefined &&
      /^-[\d.IN]/.test(next)
    ) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  try {
    return parseArgs({ args: joined, options, allowPositionals: true })
  } catch (e) {
    throw invalid(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

function numbers(input: string, count: number, option: string) {
  const parts = input.split(',').map((part) => (part.trim() ? Number(part) : Number.NaN))
  if (parts.length !== count || !parts.every(Number.isFinite))
    throw invalid(`Give --${option} as ${count === 1 ? 'a number' : `${count} comma-separated numbers`}.`)
  return parts
}

function whole(input: string | undefined, option: string) {
  if (input === undefined) return undefined
  if (!/^\d+$/.test(input)) throw invalid(`Give --${option} as a whole number.`)
  return Number(input)
}

function pickOf(input: string): Pick {
  const [frame, x, y] = numbers(input, 3, 'pixel')
  if (![frame, x, y].every(Number.isInteger))
    throw invalid('Give --pixel as whole frame,x,y in upright picture pixels.')
  return { frame, x, y }
}

async function saveAll(folder: string | undefined, pictures: (Pictures[number] & { jpeg?: string })[]) {
  if (folder === undefined) return []
  const into = resolve(folder)
  if (await exists(into))
    throw new Refusal('output_exists', 'That folder already exists. Choose a new one.', 'request')
  await requireOutputFolder(into)
  await mkdir(into).catch((e) => {
    throw fileRefusal(e, 'output')
  })
  const files: { shows: string; kind: string; frame: number | null; file: string }[] = []
  for (const { shows, kind, frame, drawing, jpeg } of pictures) {
    const file = join(into, shows === 'plan' ? 'plan.jpg' : `frame-${frame}.jpg`)
    await save(file, Buffer.from(jpeg as string, 'base64'))
    if (shows === 'plan') await save(join(into, 'plan.svg'), svg(drawing))
    files.push({ shows, kind, frame, file })
  }
  return files
}

async function newPicture(path: string | undefined) {
  if (path === undefined) return undefined
  const out = resolve(path)
  if (extname(out).toLowerCase() !== '.png') throw invalid('Give --picture as a new .png path.')
  if (await exists(out))
    throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(out)
  return out
}

export async function inventory(argv: string[]) {
  const { values, positionals } = parse(argv)
  const [action = '', ...given] = positionals
  const rule = Object.hasOwn(actions, action) ? actions[action] : null
  if (!rule || given.length < rule.names[0] || given.length > rule.names[1]) throw invalid(help)
  for (const key of Object.keys(values))
    if (!rule.flags.includes(key)) throw invalid(`Unsupported option for inventory ${action} --${key}`)
  const [room, ...rest] = given
  if (action === 'list') {
    const out = await newPicture(values.picture)
    return listThings(room, { page: whole(values.page, 'page'), full: true, out, picture: out !== undefined })
  }
  if (action === 'show') {
    const { pictures, ...answer } = await showThings(
      room,
      rest,
      {
        frame: whole(values.frame, 'frame'),
        eye: values.eye === undefined ? undefined : (numbers(values.eye, 3, 'eye') as XYZ),
        target: values.target === undefined ? undefined : (numbers(values.target, 3, 'target') as XYZ),
      },
      values.pictures !== undefined && 650_000,
    )
    return { ...answer, pictures: await saveAll(values.pictures, pictures) }
  }
  if (action === 'which') {
    if (values.pixel === undefined) throw invalid('Give --pixel frame,x,y in upright picture pixels.')
    return thingAt(room, pickOf(values.pixel))
  }
  if (action === 'trace') {
    const pixel = values.pixel === undefined ? undefined : pickOf(values.pixel)
    const { pictures, ...answer } = await traceCable(
      room,
      { pixel, thing: values.thing },
      values.pictures !== undefined && 650_000,
      await newPicture(values.picture),
    )
    return { ...answer, pictures: await saveAll(values.pictures, pictures) }
  }
  if (action === 'match') {
    const pair = values.pair?.split(',')
    if (pair && pair.length !== 2) throw invalid('Give --pair as EARLIER_THING,LATER_THING.')
    return matchThings(room, rest[0], { place: values.place, pair: pair as [string, string] | undefined })
  }
  if (action === 'history') return correctionsOf(room)
  if (!authors.includes(values.by as Author['kind']))
    throw invalid(`Say who makes this correction with --by ${authors.join('|')}, and --as NAME if you like.`)
  const by: Author = { kind: values.by as Author['kind'], name: values.as?.trim() || null }
  const why = values.why === undefined ? {} : { why: values.why }
  const [thing, second] = rest
  const edits = {
    name: () => [
      { name: thing, as: second, ...(values.what === undefined ? {} : { what: values.what }), ...why },
    ],
    merge: () => [{ merge: rest, ...why }],
    split: () => [
      {
        split: thing,
        ...(values.above === undefined ? {} : { above: numbers(values.above, 1, 'above')[0] }),
        ...(values.box === undefined ? {} : { box: numbers(values.box, 6, 'box') }),
        ...why,
      },
    ],
    reject: () => [{ reject: thing, recording: values.recording, other: values.other, ...why }],
    undo: () => [{ undo: thing, ...why }],
    edit: async () => {
      if (values.file === undefined) throw invalid('Give --file with a JSON list of edits.')
      return readReference(values.file, 'a list of edits')
    },
  }[action as 'name']
  return correctThings(room, await edits(), by, {
    revision: whole(values.revision, 'revision'),
    dryRun: !!values['dry-run'],
  })
}
