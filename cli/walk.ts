import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import { photo } from '../core/capture.ts'
import { drawStation, drawStrip, showsWorked, type PathPlan, pathPlan, type Sheet, type Told } from '../core/drawwalk.ts'
import type { HomeThing, Storey } from '../core/home.ts'
import { boxOf } from '../core/massing.ts'
import type { Flat } from '../core/plan.ts'
import { ink } from '../core/drawplan.ts'
import { sizedTo, uprightCamera } from '../core/overlay.ts'
import { recordingMark } from '../core/places.ts'
import type { Document } from '../core/proposal.ts'
import { sampleReference, Refusal } from '../core/recording.ts'
import { roomCloud, type RoomCloud } from '../core/view.ts'
import {
  buildScene,
  withAdditions,
  cellSized,
  checkWalkCopy,
  evidenceAt,
  findRoutes,
  joinDoubt,
  type GivenCamera,
  type Layout,
  listed,
  look,
  measuredWidth,
  nearestPhotograph,
  readWalkReference,
  sameJoin,
  type Scene,
  shareApart,
  sharesOf,
  type Source,
  type Station,
  stationsAlong,
  stationsGiven,
  stationsWithProposed,
  stripStops,
  thingsMissed,
  thingWords,
  stationsOf,
  walkFrame,
  type WalkLook,
  walkLooks,
  type WalkReference,
  type WalkState,
  walkStates,
} from '../core/walk.ts'
import { drawMarks } from './draw.ts'
import { exists, fileRefusal, readReference, requireOutputFolder, type ScanFile, withScan } from './files.ts'
import { loadHome, requireCurrent } from './home.ts'
import { cachedPoints, walkDigest } from './homecache.ts'
import { digestOf } from './kept.ts'
import { cachedPage, data, inert, place as placeFile, show } from './open.ts'
import { listPlaces, places } from './places.ts'
import { showProposal } from './proposal.ts'
import { findScan } from './rooms.ts'
import { png } from './view.ts'

const help =
  'Use ./kumo walk PLACE|ROOM... [--from SPOT --to SPOT | --through SPOT...] [--proposed [ROOM/]PROPOSAL/LAYOUT[@REVISION]]... [--cameras JSON_OR_FILE] [--pictures NEW_FOLDER] [--page NEW.html] [--open] [--station N] [--look LOOK] [--state STATE], or --ref JSON_OR_FILE to find the original recordings and draw the same cameras. See docs/walk.md.'
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')
export const stationPictures = [...walkLooks, 'photograph'] as const
export type StationPicture = (typeof stationPictures)[number]
export type ProposedAsk = { room?: string; proposal: string; layout: string }
export type WalkAsk = {
  place?: string
  rooms?: string[]
  from?: string
  to?: string
  through?: string[]
  cameras?: GivenCamera[]
  proposed?: ProposedAsk[]
  reference?: unknown
}
type Member = Awaited<ReturnType<typeof loadHome>>['members'][number]
const pageWidth = 960

async function withAll<T>(paths: string[], use: (files: ScanFile[]) => Promise<T>, files: ScanFile[] = []): Promise<T> {
  const [next, ...rest] = paths
  return next === undefined ? use(files) : withScan(next, (file) => withAll(rest, use, [...files, file]))
}

const split = (text: string) => {
  const [, name, number] = /^(.*?)(?:@(\d+))?$/s.exec(text) as RegExpExecArray
  return { alternative: name, revision: number === undefined ? undefined : Number(number) }
}

async function readLayout(members: Member[], { parts }: Storey, { room, proposal, layout }: ProposedAsk): Promise<Layout> {
  const found = async ({ path, recordingId, name }: Member) => {
    const { alternatives, proposal: known } = await showProposal(path, proposal, split(layout))
    const [one] = alternatives
    const part = parts.find((p) => p.recordingId === recordingId)
    if (!part)
      throw new Refusal('rooms_not_joined', `"${layout}" was made on ${name}, which is not joined to the rooms of this walk, so Kumo cannot tell where it goes.`, 'request')
    const { equipment, points, paths, takeOut } = one
    const document: Document = { equipment, points, paths, ...(takeOut ? { takeOut } : {}) }
    return { part, document, proposal: known, alternative: { id: one.id, name: one.name }, revision: one.revision }
  }
  if (room !== undefined) {
    const recordingId = await findScan(room).then(
      (found) => found.recordingId,
      () => room,
    )
    const own = members.find((m) => m.name === room || m.recordingId === recordingId || resolve(m.path) === resolve(room))
    if (!own)
      throw new Refusal('wrong_recording', `"${layout}" belongs to ${room}, which is not part of this walk. Use a layout made on ${listed(members.map((m) => m.name))}, or walk through the rooms it was made for.`, 'request')
    return found(own)
  }
  let last: Refusal | null = null
  for (const member of members)
    try {
      return await found(member)
    } catch (e) {
      if (!(e instanceof Refusal) || !['proposal_not_found', 'wrong_recording', 'recording_changed'].includes(e.issue.code)) throw e
      if (last?.issue.code !== 'wrong_recording') last = e
    }
  if (last?.issue.code === 'wrong_recording')
    throw new Refusal('wrong_recording', `"${proposal}" was made on another recording, which is not part of this walk. Use a layout made on ${listed(members.map((m) => m.name))}, or walk through the rooms it was made for.`, 'request')
  throw last as Refusal
}

type WalkSource = Source & Pick<ScanFile, 'path' | 'stamp'>

const cloudFlag = '--cloud-for-parent'
type CloudRequest = Pick<WalkSource, 'path' | 'stamp'> & { recordingId: string }

async function cloudForParent() {
  const [request] = (await once(process, 'message')) as [CloudRequest]
  const cloud = await withScan(request.path, ({ opened, scan, stamp }) => {
    if (stamp !== request.stamp || opened.recordingId !== request.recordingId)
      throw new Refusal(
        'recording_changed',
        'The file changed while Kumo was reading it. Try again.',
        'invalid',
      )
    return roomCloud(scan)
  })
  process.send?.(cloud, () => process.disconnect())
}

function readApart(request: CloudRequest) {
  return new Promise<RoomCloud>((resolve, reject) => {
    const child = fork(fileURLToPath(import.meta.url), ['walk', cloudFlag], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: ['--max-semi-space-size=4'],
      serialization: 'advanced',
    })
    child.once('message', (value) => resolve(value as RoomCloud))
    child.once('error', reject)
    child.once('exit', () => reject(new Error('The cloud reader stopped.')))
    child.send(request, (error) => {
      if (error) {
        child.kill()
        reject(error)
      }
    })
  })
}

function cloudApart(file: WalkSource) {
  const { path, stamp, part, scan } = file
  return cachedPoints(file, async () => {
    try {
      return await readApart({ path, stamp, recordingId: part.recordingId })
    } catch {
      await requireCurrent({ path, stamp })
      return roomCloud(scan, {})
    }
  })
}

async function readClouds(sources: WalkSource[]) {
  const together =
    sources.length > 1 &&
    isMainThread &&
    availableParallelism() >= 4 &&
    process.availableMemory() >= 6 * 2 ** 30
  const ready = []
  for (let i = 0; i < sources.length; i++) {
    const first = sources[i],
      second = sources[i + 1]
    if (!together || !second || first.scan.frames.length < 120 || second.scan.frames.length < 120) {
      ready.push({ ...first, cloud: await cachedPoints(first) })
      continue
    }
    const [a, b] = await Promise.allSettled([cloudApart(first), cachedPoints(second)])
    if (a.status === 'rejected') throw a.reason
    if (b.status === 'rejected') throw b.reason
    ready.push({ ...first, cloud: a.value }, { ...second, cloud: b.value })
    i++
  }
  return ready
}

type Kept = {
  key: string
  now: Promise<Scene>
  proposed?: { key: string; scene: Promise<Scene> }
}

let kept: Kept | null = null

const sceneKey = (inputs: unknown[]) => createHash('sha256').update(JSON.stringify(inputs)).digest('hex')

async function scenesFor(key: string, storey: Storey, sources: WalkSource[], layouts: Layout[]) {
  let ready: ReturnType<typeof readClouds> | undefined
  const build = async (changes: Layout[]) => {
    ready ??= readClouds(sources)
    return buildScene(storey, await ready, changes)
  }
  if (kept?.key !== key) {
    const now = build([])
    kept = { key, now }
    now.catch(() => {
      if (kept?.now === now) kept = null
    })
  }
  const base = kept
  const now = await base.now
  if (!layouts.length) return [now]
  const additions = withAdditions(now, layouts)
  if (additions) return [now, additions]
  const revision = sceneKey(
    layouts.map((l) => [l.part.recordingId, l.proposal.id, l.alternative.id, l.revision, l.document]),
  )
  if (base.proposed?.key !== revision) {
    const scene = build(layouts)
    base.proposed = { key: revision, scene }
    scene.catch(() => {
      if (base.proposed?.scene === scene) base.proposed = undefined
    })
  }
  return [now, await base.proposed.scene]
}

type Walk = {
  storey: Storey
  members: Member[]
  sources: Source[]
  scenes: Scene[]
  layouts: Layout[]
  stations: Station[]
  reference: WalkReference
  title: string
  told: Told
  plan: PathPlan
}

type Linked = { recordings: { recordingId: string; file: { path: string; present: boolean } }[] }

async function linkedFile(recordingId: string) {
  const { places: known } = await listPlaces()
  for (const { id, recordings } of known) {
    if (!recordings.some((r) => r.recordingId === recordingId)) continue
    const shown = (await places(['show', id])) as unknown as Linked
    const found = shown.recordings.find((r) => r.recordingId === recordingId)
    if (found?.file.present) return found.file.path
  }
  return null
}

function digestFor({ scan, path, stamp }: ScanFile) {
  return walkDigest(stamp, async () => {
    const sha256 = await digestOf(scan)
    await requireCurrent({ path, stamp })
    return sha256
  })
}

async function savedSources(saved: WalkReference, given: string[], query?: string): Promise<{ place?: string; rooms?: string[] }> {
  const { place, anchors = [] } = saved
  const recordings = [...saved.recordings, ...anchors]
  if (query !== undefined && (!place || (query !== place.id && query.trim().toLowerCase() !== place.name.toLowerCase())))
    throw invalid('Give the place of this saved walk, or leave it out to use the place in the reference.')
  const files = new Map<string, string>()
  for (const room of given) {
    await withScan(room, async (file) => {
      const { recordingId } = file.opened
      const saved = recordings.find((r) => r.recordingId === recordingId)
      if (!saved)
        throw new Refusal('other_recordings', `This walk was drawn from ${listed(recordings.map((r) => r.name))}, and "${room}" is not one of them. Leave it out, or ask for a new walk.`, 'request', { recordingId })
      const mark = (await recordingMark(file.opened, file.scan.source)) ?? ''
      checkWalkCopy(saved, mark, saved.sha256 ? await digestFor(file) : undefined)
      files.set(recordingId, file.path)
    })
  }
  if (place) {
    const { places: known } = await listPlaces()
    if (!known.some((p) => p.id === place.id))
      throw new Refusal('place_not_found', `This walk was drawn in the place "${place.name}", which is not here any more. Ask for a new walk.`, 'request', { place })
    return { place: place.id }
  }
  const missing: { recordingId: string; name: string }[] = []
  for (const { recordingId, name } of recordings) {
    if (files.has(recordingId)) continue
    const path =
      (await findScan(recordingId).then(
        (room) => room.path,
        () => null,
      )) ?? (await linkedFile(recordingId))
    if (path) files.set(recordingId, path)
    else missing.push({ recordingId, name })
  }
  if (missing.length)
    throw new Refusal(
      'recording_needed',
      `Kumo cannot find ${listed(missing.map((m) => m.name))}, which this walk was drawn from. Give the file of ${missing.length === 1 ? 'it' : 'each'} beside the reference, as in ./kumo walk FILE --ref REFERENCE, or add its folder with ./kumo rooms folder add PATH.`,
      'request',
      { missing },
    )
  return { rooms: recordings.map((r) => files.get(r.recordingId) as string) }
}

function doorNotes(text: string, drawn: boolean) {
  const kept = text.split(/(?<=\.) (?=[A-Z])/).filter((one) => !one.startsWith('It is left out') && !(drawn && one.startsWith('A door stood partly open')))
  return kept.length ? [kept.join(' ')] : []
}

function notesOf(routes: ReturnType<typeof findRoutes>['routes'], skipped: string[], open: boolean) {
  const crossed = routes.reduce((sum, { route }) => sum + route.unknown.reduce((all, u) => all + u.metres, 0), 0)
  return [
    ...(crossed >= 0.05 ? [`${crossed.toFixed(1)} m of the way crosses floor nobody saw.`] : []),
    ...routes.flatMap(({ route, from, to }) => [
      ...(route.usedOnly ? [`From ${from} to ${to} the way uses only ${listed(route.usedOnly)}, because the walls disagree across a join.`] : []),
      ...(route.narrowest ? [`The way is only about ${route.narrowest.metres.toFixed(2)} m wide near ${route.narrowest.at.join(', ')}.`] : []),
      ...route.through.flatMap(({ door, note }) => [...(door ? doorNotes(door, open) : []), ...(note ? [`The way from ${from} to ${to} goes through an opening. ${note}`] : [])]),
    ]),
    ...skipped,
  ]
}

async function openWalk<T>(ask: WalkAsk, seconds: number | undefined, use: (walk: Walk) => Promise<T>): Promise<T> {
  const { place: query, rooms, from, to, through, cameras, proposed = [] } = ask
  if ((from === undefined) !== (to === undefined)) throw invalid('Give both ends, from and to.')
  if ([from !== undefined, through !== undefined, cameras !== undefined].filter(Boolean).length > 1) throw invalid('Give from and to, or through, or cameras.')
  if (proposed.length > 4) throw invalid('Give at most 4 proposed layouts.')
  const saved = ask.reference === undefined ? null : readWalkReference(ask.reference)
  if (saved && (from !== undefined || through || cameras || proposed.length)) throw invalid('Give a saved walk without a route, cameras or layouts.')
  const { home, place, members } = await loadHome(saved ? await savedSources(saved, rooms ?? [], query) : { place: query, rooms }, seconds, digestFor)
  const stops = through ?? (from !== undefined && to !== undefined ? [from, to] : undefined)
  const path = saved ? null : findRoutes(home, cameras ? undefined : stops)
  const storey = saved
    ? home.groups.flatMap((g) => g.storeys).find((s) => saved.recordings.every((r) => s.parts.some((p) => p.recordingId === r.recordingId)))
    : path?.storey
  if (!storey) throw new Refusal('rooms_not_joined', 'The recordings of this walk are not joined any more, so it cannot be drawn again. Ask for a new walk.', 'request')
  const frame = walkFrame(home, storey, members)
  if (saved) sameJoin(saved, frame)
  const asks: ProposedAsk[] = saved ? saved.proposed.map((p) => ({ room: p.recordingId, proposal: p.proposal, layout: `${p.alternative}@${p.revision}` })) : proposed
  const layouts: Layout[] = []
  for (const one of asks) layouts.push(await readLayout(members, storey, one))
  const paths = storey.parts.map((part) => (members.find((m) => m.recordingId === part.recordingId) as Member).path)
  return withAll(paths, async (files) => {
    const sources: WalkSource[] = files.map((file, n) => {
      const part = storey.parts[n]
      const member = members.find((m) => m.recordingId === part.recordingId)
      if (file.opened.recordingId !== part.recordingId || file.stamp !== member?.stamp)
        throw new Refusal('recording_changed', 'The file changed while Kumo was reading it. Try again.', 'invalid')
      return { ...file, part }
    })
    const made = layouts.map((l) => ({ recordingId: l.part.recordingId, proposal: l.proposal.id, alternative: l.alternative.id, revision: l.revision }))
    const inputs = sources.map(({ stamp, part }) => [stamp, part.placement])
    const key = sceneKey([frame.recordings, inputs, storey.rooms.map((room) => [room.id, room.number])])
    const scenes = await scenesFor(key, storey, sources, layouts)
    await Promise.all(members.map(requireCurrent))
    const along = () => {
      const found = path as NonNullable<typeof path>
      const plain = stationsAlong(storey, scenes[0], found)
      return scenes[1] ? stationsWithProposed(storey, scenes[1], plain, found) : plain
    }
    const stations = saved ? stationsOf(saved) : cameras ? stationsGiven(storey, scenes[0], cameras) : along()
    if (!stations.length) throw new Refusal('nothing_to_walk', 'There is no seen floor to walk on here. Record the rooms again with the floor in view.', 'unavailable')
    const routes = path && !cameras ? path.routes : []
    const names = [...new Set(stations.flatMap((s) => (s.room === null ? [] : [`Room ${s.room}`])))]
    const titled = names.length > 1 ? `${names[0]} to ${names[names.length - 1]}` : (names[0] ?? 'Given cameras')
    const reference: WalkReference = {
      kind: 'walk',
      version: 1,
      title: saved?.title ?? (place ? `${place.name}, ${titled}` : titled),
      place: saved ? saved.place : place,
      ...frame,
      metres: saved ? saved.metres : routes.length ? Number(routes.reduce((sum, { route }) => sum + route.metres, 0).toFixed(2)) : null,
      line: saved ? saved.line : routes.map(({ route }) => route.line.map(([x, z]): Flat => [Number(x.toFixed(2)), Number(z.toFixed(2))])),
      notes: saved ? saved.notes : notesOf(routes, path && !cameras ? path.skipped : [], storey.leaves.length > 0),
      stations: stations.map(({ name, room, kind, shot }) => ({ name, room, kind, ...shot })),
      proposed: made,
    }
    return use({
      storey,
      members,
      sources,
      scenes,
      layouts,
      stations,
      title: reference.title,
      told: {
        recordings: storey.parts.map((p) => p.name),
        layouts: layouts.map((l) => `${l.alternative.name} (revision ${l.revision})`),
        ...takenWords(storey, scenes[1]),
        joined: joinWords(joinDoubt(storey.parts)),
      },
      plan: pathPlan(storey, reference.line),
      reference,
    })
  })
}

const joinWords = (doubt: number | null) => (doubt === null ? 'joined with an unknown error' : doubt > noticed ? `joined within ${doubt.toFixed(2)} m` : '')
const noticed = 0.03
const shortest = 16

export function tell({ rooms }: Storey, things: HomeThing[]) {
  const where = new Map<number, Map<string, number>>()
  for (const thing of things) {
    const kinds = where.get(thing.room) ?? new Map<string, number>()
    where.set(thing.room, kinds)
    kinds.set(thingWords(thing), (kinds.get(thingWords(thing)) ?? 0) + 1)
  }
  return listed(
    [...where].map(([room, kinds]) => {
      const names = [...kinds].map(([kind, count]) => (count > 1 ? `${count} ${kind}s` : `${/^[aeiou]/.test(kind) ? 'an' : 'a'} ${kind}`))
      return `${listed(names)}${rooms[room] ? ` in Room ${rooms[room].number}` : ''}`
    }),
  )
}

const heightOf = ({ massing }: Scene, y: number) => Math.max(0, y - massing.floor).toFixed(1)

function takenWords(storey: Storey, scene?: Scene) {
  if (!scene?.taken.length) return { taken: '', along: '' }
  const named = tell(storey, scene.taken.filter((thing) => !scene.along.includes(thing)))
  const ids = scene.along.map(({ id }) => id.slice(id.lastIndexOf('/') + 1))
  const each = scene.along.map((thing, n) => {
    const { wide, deep } = boxOf(thing)
    const up = [...new Set([heightOf(scene, thing.bottom), heightOf(scene, thing.top)])].join(' to ')
    return `a ${thingWords(thing)} ${Math.max(wide, deep).toFixed(1)} m wide and ${up} m up (${ids[n]})`
  })
  return { taken: `${named}${ids.length ? `, with ${listed(ids)}` : ''}`, along: listed(each) }
}

const worthSaying = 0.05
const percent = (share: number) => (share > 0 && share < 0.01 ? 'under 1%' : `${Math.round(share * 100)}%`)

function describeStation({ sources, scenes, storey, told }: Walk, station: Station, n: number, wanted?: readonly WalkState[]) {
  const small = cellSized(station.camera, measuredWidth)
  const states = scenes.map((scene) => ({ scene, shown: look(small, scene) }))
  const { agreement } = evidenceAt(storey, scenes[0], station, states[0].shown.detailed)
  const withChange = !wanted || wanted.includes('proposed')
  const shares = Object.fromEntries(
    states.filter(({ scene }) => scene.state === 'now' || withChange).map(({ scene, shown }) => {
      const [scan, drawn] = [sharesOf(shown.detailed), sharesOf(shown.architectural)]
      return [scene.state, { detailed: { notSeen: scan.notSeen, otherSideOnly: scan.otherSideOnly }, architectural: drawn, ...shareApart(shown.detailed, shown.architectural) }]
    }),
  )
  const near = nearestPhotograph(sources, station.camera)
  const photograph = near && {
    recording: near.source.part.name,
    frame: near.frame,
    time: Number(near.time.toFixed(2)),
    metresAway: near.metresAway,
    degreesOff: near.degreesOff,
    sampleId: sampleReference(near.source.opened, 'image', near.frame).sampleId,
  }
  const now = shares.now
  const called = photograph && (photograph.recording.length > shortest ? `recording ${told.recordings.indexOf(photograph.recording) + 1}` : photograph.recording)
  const more = shares.proposed ? shares.proposed.detailed.notSeen - now.detailed.notSeen : 0
  const changed = shares.proposed ? `With the change it is ${percent(shares.proposed.detailed.notSeen)}, because nobody saw behind what goes.` : ''
  const parts = [
    `Stop ${n}, ${station.name[0].toLowerCase()}${station.name.slice(1)}.`.replace(', room', ', Room'),
    ...(now.detailed.notSeen > worthSaying ? [`About ${percent(now.detailed.notSeen)} of this view was never recorded.`] : []),
    ...(now.detailed.otherSideOnly > worthSaying ? [`About ${percent(now.detailed.otherSideOnly)} was recorded only from the other side.`] : []),
    ...(more > worthSaying ? [changed] : []),
    ...(now.architectural.leftOut > worthSaying ? [`The simple picture leaves out what covers ${percent(now.architectural.leftOut)} of the view, shaded violet.`] : []),
    photograph ? `The nearest photograph is frame ${photograph.frame} of ${called}, ${photograph.metresAway.toFixed(1)} m away.` : 'No photograph was taken near here.',
    ...(agreement.agrees === false
      ? [`The two looks are ${Math.ceil(agreement.worstCentimetres ?? 0)} cm apart at one place here, more than the limit of ${agreement.limitCentimetres.toFixed(0)} cm.`]
      : []),
  ]
  const { eye, target, fov } = station.shot
  return {
    station: n,
    name: station.name,
    room: storey.rooms.find((r) => r.number === station.room)?.id ?? null,
    eye,
    target,
    fov,
    share: shares,
    photograph,
    agreement,
    say: parts.join(' '),
    shown: { now: parts.slice(1).filter((text) => text !== changed).join(' '), proposed: parts.slice(1).join(' ') },
  }
}

function doorWords({ leaves }: Storey, { massing }: Scene) {
  const count = massing.doors.length
  const passed = leaves.flatMap(({ part, by }, n) => (by && by !== 'label' && !massing.doors.includes(n) ? [`A door stood partly open in ${part.name}. It is left out, because ${by.name} looked or walked through the place where it stood.`] : []))
  return [
    ...(count ? [`${count === 1 ? 'A door that stood open is drawn as a tan panel' : `${count} doors that stood open are drawn as tan panels`} where the scan saw ${count === 1 ? 'it' : 'them'}.`] : []),
    ...new Set(passed),
  ]
}

function joinSentence({ storey, told }: Walk) {
  if (!told.joined) return ''
  const [first, ...others] = told.recordings.map((name, n) => (name.length > shortest ? `recording ${n + 1}` : name))
  const doubt = joinDoubt(storey.parts)
  return doubt === null
    ? `Nobody said how exactly ${listed(others)} ${others.length === 1 ? 'is' : 'are'} joined to ${first}, so things from different recordings can be out of line in one picture.`
    : `${listed(others)} ${others.length === 1 ? 'is' : 'are'} joined to ${first} within about ${doubt.toFixed(2)} m, so where one picture shows more than one recording, walls and things can be that far out of line.`
}

export function describeWalk(walk: Walk, only?: number, states?: readonly WalkState[]) {
  const { stations, scenes, title, told, reference, layouts } = walk
  const [now, proposed] = scenes
  const then = states && !states.includes('proposed') ? undefined : proposed
  const list = stations.flatMap((station, n) => (only === undefined || only === n + 1 ? [describeStation(walk, station, n + 1, states)] : []))
  const all = stations.map((station) => evidenceAt(walk.storey, now, station).agreement)
  const checked = all.flatMap((one) => one.landmarks)
  const limit = all[0].limitCentimetres
  const landed = new Map(checked.map((c) => [c.landmark, c.centimetres]))
  const off = [...landed.values()].filter((v) => v > limit).length
  const where = all.flatMap((one, n) => (one.agrees === false ? [String(n + 1)] : []))
  const worst = checked.length ? Math.max(...checked.map((c) => c.centimetres)) : null
  const blocks = now.massing.blocks
  const unsure = blocks.filter((b) => b.listed && !b.heightSeen).map((b) => b.thing)
  const missed = thingsMissed(walk.storey, now, stations)
  const inStrip = stripStops(stations).map((n) => n + 1)
  const notInStrip = stations.map((_, n) => n + 1).filter((n) => !inStrip.includes(n))
  const items = then ? [...new Set([...then.shapes.map((s) => s.whole.name), ...then.lines.map((l) => l.name)])] : []
  const say = [
    `A walk with ${stations.length} stop${stations.length === 1 ? '' : 's'}, ${title}${reference.metres === null ? '' : `, ${reference.metres.toFixed(1)} m along floor a camera saw`}. Every picture of a stop has the same camera.`,
    'One look is drawn from the scan and the other is a simple model with flat walls and plain blocks. Neither is a photograph. Hatching was never recorded.',
    ...(then
      ? [
          `Outlined in pink is proposed and not in the home: ${listed(items.slice(0, 6))}, from ${listed(told.layouts)}.${told.taken ? ` Taken out in the proposed pictures: ${told.taken}.` : ''}${told.along ? ` Cleared with it in those pictures, though it may stay: ${told.along}.` : ''}`,
        ]
      : []),
    ...(notInStrip.length ? [`The strip leaves out stop${notInStrip.length === 1 ? '' : 's'} ${listed(notInStrip.map(String))}. Ask for one by its number.`] : []),
    missed.length ? `In no picture: ${tell(walk.storey, missed)}.` : '',
    worst === null
      ? 'No jamb, corner or edge was seen well enough to check the two looks against each other.'
      : off
        ? `${off} of ${landed.size} jambs, corners and edges ${off === 1 ? 'is' : 'are'} more than ${limit} cm apart in the two looks, ${Math.ceil(worst)} cm at most, seen at stop${where.length === 1 ? '' : 's'} ${listed(where)}.`
        : `Jambs, corners and edges land within ${Math.max(1, Math.ceil(worst))} cm of each other in the two looks.`,
    now.massing.small.length ? `The simple model leaves out ${now.massing.small.length} small thing${now.massing.small.length === 1 ? '' : 's'}.` : '',
    ...doorWords(walk.storey, now),
    unsure.length ? `Nobody saw the top of ${tell(walk.storey, unsure)}, so ${unsure.length === 1 ? 'its' : 'their'} height is only what was seen.` : '',
    ...now.gone.map(({ thing }) => `${tell(walk.storey, [thing])} is left out, because a later recording saw that it was gone.`.replace(/^./, (c) => c.toUpperCase())),
    joinSentence(walk),
    ...reference.notes,
  ].filter(Boolean)
  return {
    kind: 'walk' as const,
    recordingId: `home-${createHash('sha256').update(reference.recordings.map((r) => r.recordingId).join(' ')).digest('hex').slice(0, 16)}`,
    recordings: told.recordings,
    title,
    say,
    ...(then ? { proposed: { layouts: layouts.map((l) => ({ recording: l.part.name, proposal: l.proposal, layout: l.alternative.name, revision: l.revision })), takenOut: then.taken.map((t) => t.id), ...(then.along.length ? { clearedAsWell: then.along.map((t) => t.id) } : {}) } } : {}),
    ...(missed.length ? { inNoPicture: missed.map((t) => t.id) } : {}),
    ...(notInStrip.length ? { notInStrip } : {}),
    simplified: {
      blocks: blocks.map(({ thing, more, openUnder, heightSeen, listed: known }) => ({ id: thing.id, kind: thing.kind, ...(known ? {} : { note: 'seen, but too small or unclear for the plan' }), ...(more.length ? { parts: more.length + 1 } : {}), ...(openUnder ? { drawn: 'top only, open below' } : {}), ...(heightSeen ? {} : { height: 'at least' }) })),
      leftOut: now.massing.small.map((t) => t.id),
      doorsAjar: now.massing.doors.length,
      ceiling: now.massing.ceiling ? 'seen' : 'not seen',
    },
    stations: list,
    reference,
  }
}

export function briefWalk({ stations, simplified, ...told }: ReturnType<typeof describeWalk>, only?: number) {
  const rounded = (share: number) => `${percent(share)}`
  return {
    ...told,
    simplified: { leftOut: simplified.leftOut, ceiling: simplified.ceiling },
    stations: stations
      .filter(({ station }) => only === undefined || station === only)
      .map(({ station, name, eye, target, share, photograph, agreement, say }) => ({
        station,
        name,
        say,
        ...(only === undefined
          ? {}
          : {
              eye,
              target,
              notSeen: Object.fromEntries(Object.entries(share).map(([state, one]) => [state, { detailed: rounded(one.detailed.notSeen), simplified: rounded(one.architectural.notSeen) }])),
              landmarks: agreement.landmarks.map(({ landmark, pixels, centimetres }) => ({ landmark, pixels, centimetres })),
            }),
        ...(photograph ? { photograph: { recording: photograph.recording, frame: photograph.frame, time: photograph.time, metresAway: photograph.metresAway } } : {}),
      })),
  }
}

async function encode({ drawing, raster }: Sheet, out?: string, most?: number) {
  const { backdrop } = drawing
  return drawMarks(backdrop ? { ...drawing, backdrop: { ...backdrop, data: png(raster) } } : drawing, out, most)
}

async function photograph(walk: Walk, station: Station, n: number, out?: string, most?: number, plain = false) {
  const near = nearestPhotograph(walk.sources, station.camera)
  if (!near) return null
  const { scan } = near.source
  const { camera, turn } = uprightCamera(scan, near.frame)
  const { width, height } = sizedTo(camera, camera.width >= camera.height ? Math.min(1200, camera.width * 2) : Math.min(900, camera.width * 2))
  const text = `Original photograph, frame ${near.frame} of ${near.source.part.name} at ${near.time.toFixed(1)} s, ${near.metresAway.toFixed(2)} m from stop ${n}`
  const size = Math.min(18, (18 * width) / 760)
  return drawMarks(
    {
      width,
      height: plain ? height : height + 44,
      background: ink.paper,
      backdrop: { type: 'image/jpeg', turn, height, data: await photo(scan, scan.frames[near.frame]) },
      marks: plain ? [] : [{ kind: 'text', at: [16, height + 22], text, size, color: ink.text }],
    },
    out,
    most,
  )
}

const pickState = (scenes: Scene[], state: WalkState) => scenes.find((s) => s.state === state)

function requireStation({ stations }: Walk, n: number) {
  const station = stations[n - 1]
  if (!station) throw new Refusal('station_out_of_range', `There is no stop ${n}. This walk has stops 1 to ${stations.length}.`, 'request', { stations: stations.length })
  return station
}

export type StationAsk = { station: number; looks?: readonly StationPicture[]; states?: readonly WalkState[] }

async function drawStop(walk: Walk, { station: n, looks = walkLooks, states }: StationAsk, save: (name: string) => string | undefined, most?: number) {
  const { scenes, stations, told } = walk
  const station = requireStation(walk, n)
  const wanted = states ?? scenes.map((s) => s.state)
  const wait: Promise<void>[] = []
  const pictures: { look: StationPicture; state: WalkState | null; kind: 'rendered' | 'photograph'; say: string; path?: string; width: number; height: number; jpeg?: string }[] = []
  const missing: { look: string; state: string | null; message: string }[] = []
  for (const state of wanted) {
    const scene = pickState(scenes, state)
    if (!scene) {
      missing.push({ look: 'all', state, message: 'Nothing was proposed for this walk. Give a layout.' })
      continue
    }
    const drawn = walkLooks.filter((l) => looks.includes(l))
    if (!drawn.length) continue
    const both = look(station.camera, scene)
    for (const which of drawn) {
      const path = save(`${n}-${which}-${state}`)
      const sheet = drawStation(station, [n, stations.length], both[which], scene, which, told)
      const at = pictures.length
      const how = which === 'detailed' ? 'Drawn from the scan, not a photograph' : 'Simplified from the scan, not a photograph'
      pictures.push({ look: which, state, kind: 'rendered', say: `Stop ${n}, ${state === 'now' ? 'as it is' : `with ${listed(told.layouts)}`}. ${how}.`, ...(path ? { path } : {}), width: 0, height: 0 })
      wait.push(
        encode(sheet, path, most).then(({ width, height, jpeg }) => {
          Object.assign(pictures[at], { width, height, jpeg })
        }),
      )
    }
  }
  if (looks.includes('photograph')) {
    const path = save(`${n}-photograph`)
    const made = await photograph(walk, station, n, path, most)
    if (made) pictures.push({ look: 'photograph', state: null, kind: 'photograph', say: `The nearest original photograph to stop ${n}. It was taken from another place, so it does not line up exactly.`, ...(path ? { path } : {}), width: made.width, height: made.height, jpeg: made.jpeg })
    else missing.push({ look: 'photograph', state: null, message: 'No photograph was taken near enough to this view.' })
  }
  await Promise.all(wait)
  return { pictures, missing }
}

export type WalkPage = {
  kind: 'kumo-walk'
  version: 1
  title: string
  layouts: string[]
  say: string[]
  size: [number, number]
  plan: PathPlan
  stations: (Pick<ReturnType<typeof describeStation>, 'station' | 'name' | 'eye' | 'target' | 'photograph' | 'say' | 'shown' | 'share' | 'agreement'> & { pictures: string[]; worked: WalkState[] })[]
  reference: WalkReference
}

async function buildPage(walk: Walk, told: ReturnType<typeof describeWalk>) {
  const { scenes, stations } = walk
  const parts: string[] = []
  const wait: Promise<void>[] = []
  const page: WalkPage = { kind: 'kumo-walk', version: 1, title: told.title, layouts: walk.told.layouts, say: told.say, size: [pageWidth, cellSized(stations[0].camera, pageWidth).height], plan: walk.plan, stations: [], reference: told.reference }
  for (const [k, full] of stations.entries()) {
    const station = { ...full, camera: cellSized(full.camera, pageWidth) }
    const n = k + 1
    const own: string[] = []
    const add = (name: string, made: Promise<{ jpeg?: string }>) => {
      own.push(name)
      const at = parts.push('') - 1
      wait.push(
        made.then(({ jpeg }) => {
          parts[at] = data(`stop-${n}-${name}`, Buffer.from(jpeg ?? '', 'base64'))
        }),
      )
    }
    const worked: WalkState[] = []
    for (const scene of scenes) {
      const both = look(station.camera, scene)
      for (const which of walkLooks) {
        const sheet = drawStation(station, [n, stations.length], both[which], scene, which, walk.told, true)
        if (which === 'architectural' && showsWorked(both[which], sheet.drawing.marks)) worked.push(scene.state)
        add(`${which}-${scene.state}`, encode(sheet, undefined, 260_000))
      }
    }
    if (told.stations[k].photograph) add('photograph', photograph(walk, station, n, undefined, 260_000, true).then((made) => made ?? {}))
    await Promise.all(wait.splice(0))
    const { name, eye, target, photograph: near, say, shown, share, agreement } = told.stations[k]
    page.stations.push({ station: n, name, eye, target, photograph: near, say, shown, share, agreement, pictures: own, worked })
  }
  const template = await readFile(new URL('./walk.html', import.meta.url), 'utf8').catch(() => {
    throw new Refusal('missing_viewer', 'The walk page is missing. Run npm run build.', 'missing')
  })
  return template.replace('<!--WALK-->', () => [`<script type="application/json" id="walk">${inert(page)}</script>`, ...parts].join('\n'))
}

export type WalkOut = {
  strip?: { out?: string; most?: number } | false
  stop?: StationAsk & { most?: number }
  folder?: string
  page?: string | true
}

export async function renderWalk(ask: WalkAsk, out: WalkOut, seconds?: number) {
  const started = performance.now()
  return openWalk(ask, seconds, async (walk) => {
    if (out.stop) requireStation(walk, out.stop.station)
    const told = describeWalk(walk, out.page ? undefined : out.stop?.station, out.page ? undefined : out.stop?.states)
    const { folder } = out
    if (folder)
      await mkdir(folder, { recursive: true, mode: 0o700 }).catch((e) => {
        throw fileRefusal(e, 'output')
      })
    const into = (name: string) => (folder ? join(folder, `${name}.png`) : undefined)
    const strip = out.strip === false ? null : await encode(drawStrip(walk.stations, stripStops(walk.stations), walk.scenes, told.title, walk.told), out.strip?.out ?? into('strip'), out.strip?.most)
    const stops: Awaited<ReturnType<typeof drawStop>>[] = []
    if (out.stop) stops.push(await drawStop(walk, out.stop, into, out.stop.most))
    else if (folder) for (const n of walk.stations.keys()) stops.push(await drawStop(walk, { station: n + 1, looks: stationPictures }, into))
    let page: string | undefined
    if (out.page) {
      page = out.page === true ? await cachedPage(`walk-${told.recordingId.slice(-8)}`) : out.page
      await placeFile(await buildPage(walk, told), page, out.page === true)
    }
    return {
      told,
      strip,
      pictures: stops.flatMap((s) => s.pictures),
      missing: stops.flatMap((s) => s.missing),
      page,
      seconds: Number(((performance.now() - started) / 1000).toFixed(1)),
    }
  })
}

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (/^--(from|to|through)$/.test(argv[i]) && next !== undefined && /^-[\d.]/.test(next)) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  const text = { type: 'string' } as const
  const several = { type: 'string', multiple: true } as const
  try {
    return parseArgs({
      args: joined,
      allowPositionals: true,
      options: { from: text, to: text, through: several, cameras: text, proposed: several, ref: text, pictures: text, page: text, open: { type: 'boolean' }, station: text, look: several, state: several },
    })
  } catch (e) {
    throw invalid(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

function readProposed(text: string): ProposedAsk {
  const parts = text.split('/')
  if (parts.length < 2) throw invalid('Give --proposed as PROPOSAL/LAYOUT or ROOM/PROPOSAL/LAYOUT, with @REVISION for an earlier one.')
  const [layout, proposal] = [parts.pop() as string, parts.pop() as string]
  return { proposal, layout, ...(parts.length ? { room: parts.join('/') } : {}) }
}

export async function walk(argv: string[]) {
  if (process.send && argv[0] === cloudFlag) return cloudForParent()
  const { values, positionals } = parse(argv)
  const saved = values.ref === undefined ? undefined : await readReference(values.ref, 'a walk reference')
  if (!positionals.length && saved === undefined) throw invalid(help)
  const { places } = await listPlaces()
  const [first] = positionals
  const isPlace = positionals.length === 1 && places.some((p) => p.id === first || p.name.toLowerCase() === first.trim().toLowerCase())
  const looks = values.look as StationPicture[] | undefined
  if (looks?.some((l) => !stationPictures.includes(l))) throw invalid(`Choose --look ${stationPictures.join(', ')}.`)
  const states = values.state as WalkState[] | undefined
  if (states?.some((s) => !walkStates.includes(s))) throw invalid(`Choose --state ${walkStates.join(' or ')}.`)
  if (values.station !== undefined && !/^[1-9]\d*$/.test(values.station)) throw invalid('Give --station as a whole number from 1.')
  if ((looks || states) && values.station === undefined) throw invalid('Give --station N with --look or --state.')
  if (values.station !== undefined && values.pictures === undefined) throw invalid('Give --pictures NEW_FOLDER with --station.')
  const folder = values.pictures === undefined ? undefined : resolve(values.pictures)
  const page = values.page === undefined ? undefined : resolve(values.page)
  if (page && extname(page).toLowerCase() !== '.html') throw invalid('Choose a new .html path for --page.')
  for (const out of [folder, page]) {
    if (out === undefined) continue
    if (await exists(out)) throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(out)
  }
  const stop = values.station === undefined ? undefined : { station: Number(values.station), looks, states }
  const made = await renderWalk(
    {
      ...(isPlace ? { place: first } : positionals.length ? { rooms: positionals } : {}),
      from: values.from,
      to: values.to,
      through: values.through,
      cameras: values.cameras === undefined ? undefined : ((await readReference(values.cameras, 'a list of cameras')) as GivenCamera[]),
      proposed: values.proposed?.map(readProposed),
      reference: saved,
    },
    { strip: folder && !stop ? {} : false, stop, folder, page: page ?? (values.open ? true : undefined) },
  )
  if (values.open && made.page) await show(made.page)
  return {
    ...(folder ? { path: folder } : {}),
    ...(made.page ? { page: made.page, url: pathToFileURL(made.page).href } : {}),
    ...made.told,
    ...(folder ? { pictures: made.pictures.map(({ jpeg: _, ...picture }) => picture) } : {}),
    ...(made.missing.length ? { missing: made.missing } : {}),
    seconds: made.seconds,
  }
}
export type { WalkLook }
