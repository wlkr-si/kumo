import { randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { type FileHandle, lstat, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { asSource, type Source } from '../core/capture.ts'
import {
  companionAt,
  type Directory,
  imageAt,
  type OpenedContinuous,
  plainName,
} from '../core/continuous.ts'
import {
  addMapping,
  type Author,
  authors,
  clockAt,
  createPlace,
  current,
  findPlace,
  fullerCopy,
  instant,
  isPlace,
  type Kept,
  linkRecording,
  mapPoint,
  mapPose,
  mapSpace,
  mapTime,
  matchLink,
  newer,
  newerThan,
  notLinked,
  type Place,
  type PlaceRecord,
  type Proposed,
  recordingMark,
  relate,
  requireAgainst,
  requireSame,
  rigid,
  sameRecording,
  type Seen,
  staleIn,
  staleJoin,
  stateOf,
  turned,
  unlinkRecording,
} from '../core/places.ts'
import { type Opened, openRecording, Refusal } from '../core/recording.ts'
import { selectTime } from '../core/select.ts'
import { exists, fileRefusal, requireInput } from './files.ts'
import { resolveInput, settingsFolder, takeLock } from './rooms.ts'

const help = [
  'Use ./kumo places [list], places create NAME, places show PLACE [RECORDING], places link|unlink PLACE RECORDING,',
  'places map-clock|map-space PLACE RECORDING, places history PLACE [RECORDING] or places combine PLACE RECORDING RECORDING.',
  'See docs/places.md.',
].join(' ')

type Store = { version: 1; places: Place[] }

const storeFile = () => join(settingsFolder(), 'places.json')
const where = () => 'places.json in ~/Library/Application Support/Kumo, or in KUMO_HOME when that is set'
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

async function readStore(): Promise<Store> {
  let raw: string
  try {
    raw = await readFile(storeFile(), 'utf8')
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return { version: 1, places: [] }
    throw new Refusal(
      'places_unreadable',
      `Kumo cannot read its places (${errorCode(e)}). Check the permissions of ${where()}.`,
      'request',
    )
  }
  let store: Store | undefined
  try {
    store = JSON.parse(raw) as Store
  } catch {}
  if (newerThan(store, 1)) throw newer(`The places file (${where()})`)
  try {
    if (store?.version === 1 && Array.isArray(store.places) && store.places.every(isPlace)) return store
  } catch {}
  throw new Refusal(
    'places_invalid',
    `Kumo's places file is damaged. It was left untouched. Fix it or move it aside: ${where()}. Recordings are unaffected.`,
    'invalid',
  )
}

async function change<T extends { changed: boolean }>(
  dryRun: boolean,
  edit: (store: Store) => T | Promise<T>,
): Promise<T & { dryRun?: true }> {
  if (dryRun) return { ...(await edit(await readStore())), dryRun: true }
  let lock: FileHandle | undefined
  const temporary = `${storeFile()}.${randomUUID()}.tmp`
  try {
    await mkdir(settingsFolder(), { recursive: true, mode: 0o700 })
    lock = await takeLock(join(settingsFolder(), 'places.lock'))
    const store = await readStore()
    const result = await edit(store)
    if (result.changed) {
      await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      await rename(temporary, storeFile())
    }
    return result
  } catch (e) {
    if (e instanceof Refusal) throw e
    throw new Refusal(
      'places_unwritable',
      `Kumo cannot save its places (${errorCode(e) ?? (e as Error).message}). Check ${where()}.`,
      'request',
    )
  } finally {
    await unlink(temporary).catch(() => undefined)
    await lock?.close()
  }
}

async function blobSource(path: string) {
  try {
    return asSource(await openAsBlob(path))
  } catch (e) {
    throw fileRefusal(e, 'input')
  }
}

const packageInput = (path: string): Directory => ({
  kind: 'directory',
  entry: async (name) => {
    if (!plainName(name)) return null
    const target = join(path, name)
    const info = await lstat(target).catch(() => null)
    return info?.isFile() ? blobSource(target) : null
  },
})

async function seenIn(opened: Opened | OpenedContinuous, mark: string | null): Promise<Seen> {
  const { recordingId, format, span, frameTimes } = opened
  const frames = frameTimes.length
  if ('continuous' in opened) {
    const { clock, originNs, created, coordinates, device } = opened.capture
    return {
      recordingId,
      format: opened.format,
      mark,
      recorded: {
        clock: clock ? `${clock}${originNs ? `, origin ${originNs}` : ''}` : 'unknown',
        created,
        coordinates,
        device,
        poses: opened.streams.some((s) => s.streamId === 'pose' && s.sampleCount > 0),
        span,
        frames,
      },
    }
  }
  if (opened.format === 'KUMO') {
    const { info } = opened.index
    return {
      recordingId,
      format,
      mark,
      recorded: {
        clock: 'seconds from the start of the recording',
        created: info.created,
        coordinates: info.coordinates ?? null,
        device: info.device,
        poses: frames > 0,
        span,
        frames,
      },
    }
  }
  return {
    recordingId,
    format,
    mark,
    recorded: {
      clock: `track ticks of 1/${opened.timeline.scale} s from the start of the clip`,
      created: null,
      coordinates: null,
      device: null,
      poses: false,
      span,
      frames,
    },
  }
}

async function inspect(input: string) {
  const path = await resolveInput(input)
  const source = (await requireInput(path)) ? packageInput(path) : await blobSource(path)
  const opened = await openRecording(source, { video: true, continuous: true })
  const mark = await recordingMark(opened, source as Source)
  return { path: resolve(path), opened, seen: await seenIn(opened, mark) }
}

type File = Awaited<ReturnType<typeof inspect>>

async function linked(place: Place, input: string) {
  const present = await stat(input).then(
    () => true,
    () => false,
  )
  if (!present) {
    const link = matchLink(place, input)
    if (link) return { link, file: undefined }
    if (/^(kumo1|video|kumoc|mcap)-[0-9a-f]+$/.test(input)) throw notLinked(place, input)
  }
  const file = await inspect(input)
  const link = place.recordings.find((r) => r.recordingId === file.seen.recordingId)
  if (!link) throw notLinked(place, file.seen.recordingId)
  requireSame(link, file.seen)
  return { link, file }
}

function upToDate(link: Kept, file: File | undefined) {
  const grown = file ? fullerCopy(link, file.seen) : null
  return grown ? { link: { ...link, recorded: grown.recorded }, changes: grown.changes } : { link }
}

const named = ({ id, name }: Place) => ({ id, name })

async function fileOf(link: Kept) {
  const { path } = link
  const absent = (reason: string) => ({ path, present: false, reason })
  if (!(await exists(path))) return absent('missing')
  try {
    const { seen } = await inspect(path)
    return sameRecording(link, seen.recordingId, seen.mark)
      ? { path, present: true }
      : absent('different_recording')
  } catch {
    return absent('unreadable')
  }
}

function standing({ path: _, ...link }: Kept) {
  return { ...link, state: stateOf(link), clock: current(link.clock), space: current(link.space) }
}

const staleOf = (place: Place, link: Kept) => {
  const stale = staleIn(place.recordings, link)
  return stale ? { stale } : {}
}

function restingOn(place: Place, link: Kept) {
  const stale = place.recordings.filter(
    (r) => !r.unlinkedAt && staleIn(place.recordings, r)?.recordingId === link.recordingId,
  )
  if (!stale.length) return {}
  return {
    nowStale: stale.map((r) => r.recordingId),
    note: 'These recordings were placed against the mapping this one replaced. Align them again with ./kumo places align PLACE RECORDING --to RECORDING --save.',
  }
}

const linkView = async (link: Kept) => ({ ...standing(link), file: await fileOf(link) })

async function placeView(place: Place) {
  const active = place.recordings.filter((r) => !r.unlinkedAt)
  return {
    kind: 'kumo-place' as const,
    version: 1 as const,
    ...named(place),
    createdAt: place.createdAt,
    sources: place.sources,
    recordings: await Promise.all(
      active.map(async (link) => ({ ...(await linkView(link)), ...staleOf(place, link) })),
    ),
    unlinked: await Promise.all(
      place.recordings
        .filter((r) => r.unlinkedAt)
        .map(async (r) => ({ recordingId: r.recordingId, unlinkedAt: r.unlinkedAt, file: await fileOf(r) })),
    ),
  }
}

function own({ path: _, ...link }: Kept) {
  const bare = <V extends Kept['clock'][number] | Kept['space'][number]>(all: V[]) =>
    current<V>(all).map((v) => ({ ...v, evidence: '' }))
  return { ...link, clock: bare(link.clock), space: bare(link.space) }
}

function otherThan({ recordingId, format, mark }: Kept) {
  const recorded = { clock: 'unknown', created: null, coordinates: null, device: null, poses: false, span: null, frames: 0 }
  return { recordingId, format, mark, recorded, sourceId: '', linkedAt: '', unlinkedAt: null, clock: [], space: [] }
}

export async function placesHolding(recordingId: string, mark: string | null) {
  const { places } = await readStore()
  const matched: ReturnType<typeof named>[] = []
  const different: ReturnType<typeof named>[] = []
  const records: PlaceRecord[] = []
  for (const place of places) {
    const link = place.recordings.find((r) => r.recordingId === recordingId && !r.unlinkedAt)
    if (!link) continue
    const same = sameRecording(link, recordingId, mark)
    ;(same ? matched : different).push(named(place))
    records.push({
      kind: 'kumo-place',
      version: 1,
      ...named(place),
      recordings: [same ? own(link) : otherThan(link)],
    })
  }
  return { matched, different, records }
}

export async function listPlaces() {
  const { places } = await readStore()
  return {
    places: places.map((place) => ({
      ...named(place),
      createdAt: place.createdAt,
      sources: place.sources,
      recordings: place.recordings
        .filter((r) => !r.unlinkedAt)
        .map((r) => ({
          recordingId: r.recordingId,
          format: r.format,
          sourceId: r.sourceId,
          span: r.recorded.span,
          state: stateOf(r),
          ...staleOf(place, r),
        })),
      unlinked: place.recordings.filter((r) => r.unlinkedAt).length,
    })),
  }
}

const text = { type: 'string' as const }
const flag = { type: 'boolean' as const }
const options = {
  'dry-run': flag,
  source: text,
  time: text,
  'other-time': text,
  point: text,
  pivot: text,
  clock: text,
  space: text,
  start: text,
  unknown: flag,
  by: text,
  evidence: text,
  within: text,
  'within-metres': text,
  'within-degrees': text,
  against: text,
  from: text,
  to: text,
  whole: flag,
  mapping: text,
  yaw: text,
  translate: text,
  matrix: text,
}
const mapping = ['dry-run', 'unknown', 'by', 'evidence', 'from', 'to', 'whole', 'mapping']
const actions: Record<string, { names: [number, number]; flags: string[] }> = {
  list: { names: [0, 0], flags: [] },
  create: { names: [1, 1], flags: ['dry-run'] },
  show: { names: [1, 2], flags: ['time', 'point', 'clock', 'space'] },
  link: { names: [2, 2], flags: ['dry-run', 'source'] },
  unlink: { names: [2, 2], flags: ['dry-run'] },
  'map-clock': { names: [2, 2], flags: [...mapping, 'start', 'within'] },
  'map-space': {
    names: [2, 2],
    flags: [...mapping, 'yaw', 'translate', 'matrix', 'pivot', 'within-metres', 'within-degrees', 'against'],
  },
  history: { names: [1, 2], flags: [] },
  combine: { names: [3, 3], flags: ['time', 'other-time', 'point'] },
}

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (argv[i].startsWith('--') && next !== undefined && /^-(\d|\.\d)/.test(next)) {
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

function number(input: string, option: string) {
  if (!input.trim() || !Number.isFinite(Number(input))) throw invalid(`Give a number for --${option}.`)
  return Number(input)
}
const optional = (input: string | undefined, option: string) =>
  input === undefined ? null : number(input, option)

function numbers(input: string, count: number, option: string) {
  const parts = input.split(',')
  if (parts.length !== count) throw invalid(`Give ${count} comma-separated numbers for --${option}.`)
  return parts.map((part) => number(part, option))
}

type Values = ReturnType<typeof parse>['values']

function proposal(action: string, values: Values): Proposed {
  const { by, evidence } = values
  if (!by || !evidence)
    throw invalid(`Give --by ${authors.join('|')} and --evidence TEXT, so the mapping says what it rests on.`)
  if (values.whole && (values.from !== undefined || values.to !== undefined))
    throw invalid('Give --whole, or --from and --to, not both.')
  const bound = (input: string | undefined, option: string) =>
    values.whole ? null : input === undefined ? undefined : number(input, option)
  const common = {
    by: by as Author,
    evidence,
    from: bound(values.from, 'from'),
    to: bound(values.to, 'to'),
  }
  if (action === 'map-clock') {
    const start = values.start
    if ((start === undefined) === !values.unknown) throw invalid('Give --start TIME, or --unknown.')
    return {
      ...common,
      kind: 'clock',
      zero: start === undefined ? null : instant(start),
      uncertaintySeconds: optional(values.within, 'within'),
    }
  }
  const { yaw, translate, matrix } = values
  const turns = yaw !== undefined || translate !== undefined
  if ([turns, matrix !== undefined, !!values.unknown].filter(Boolean).length !== 1)
    throw invalid('Give one of --yaw DEGREES and --translate X,Y,Z, or --matrix 16 numbers, or --unknown.')
  if (values.unknown && (values.pivot !== undefined || values.against !== undefined))
    throw invalid('Give --pivot and --against with a transform, not with --unknown.')
  return {
    ...common,
    kind: 'space',
    transform: values.unknown
      ? null
      : matrix !== undefined
        ? rigid(numbers(matrix, 16, 'matrix'))
        : turned(number(yaw ?? '0', 'yaw'), numbers(translate ?? '0,0,0', 3, 'translate')),
    uncertaintyMetres: optional(values['within-metres'], 'within-metres'),
    uncertaintyDegrees: optional(values['within-degrees'], 'within-degrees'),
    pivot: values.pivot === undefined ? null : numbers(values.pivot, 3, 'pivot'),
    against: values.against ?? null,
  }
}

function inSpan({ recorded: { span } }: Kept, time: number | undefined) {
  if (time !== undefined && (!span || time < span[0] || time >= span[1]))
    throw new Refusal(
      'out_of_range',
      span ? `Choose a time from ${span[0]} up to but not including ${span[1]} s.` : 'This recording has no times.',
      'request',
    )
  return time
}

function spaceView(place: Place, link: Kept, time: number | undefined, version: string | undefined) {
  const space = mapSpace(link, time, version)
  const used = space.known && link.space.find((v) => v.id === space.mapping)
  const stale = used ? staleJoin(place.recordings, used) : null
  return stale ? { ...space, stale } : space
}

async function show(store: Store, query: string, recording: string | undefined, values: Values) {
  const place = findPlace(store.places, query)
  if (recording === undefined) {
    if (Object.keys(values).length) throw invalid('Name a recording to map a time or a point.')
    return placeView(place)
  }
  const found = await linked(place, recording)
  const { file } = found
  const { link, changes } = upToDate(found.link, file)
  let time = optional(values.time, 'time') ?? undefined
  let selection: ReturnType<typeof selectTime> | undefined
  if (values.time !== undefined) {
    if (file?.opened.frameTimes.length) {
      selection = selectTime(file.opened.timeline, values.time)
      time = selection.actual
    } else inSpan(link, time)
  }
  const point = values.point === undefined ? undefined : numbers(values.point, 3, 'point')
  const pose = selection && file ? await poseAt(file.opened, selection.sample.index, time as number) : null
  return {
    place: named(place),
    recordingId: link.recordingId,
    format: link.format,
    sourceId: link.sourceId,
    file: file ? { path: file.path, present: true } : await fileOf(link),
    recorded: link.recorded,
    ...(changes ? { fuller: { ...changes, saved: false } } : {}),
    state: stateOf(link, time),
    time: time ?? null,
    ...(selection ? { selection } : {}),
    clock:
      time === undefined ? clockAt(link, undefined, values.clock) : mapTime(link, time, values.clock),
    space: spaceView(place, link, time, values.space),
    ...(pose ? { pose: mapPose(link, pose, time, values.space) } : {}),
    ...(point ? { point: mapPoint(link, point, time, values.space) } : {}),
  }
}

async function poseAt(opened: Opened | OpenedContinuous, index: number, time: number) {
  if ('continuous' in opened) {
    const timeNs = Math.round(time * 1e9)
    const found = await companionAt(opened, 'pose', timeNs, imageAt(opened, index, timeNs))
    return found.gap ? null : ((found.value as { transform?: number[] } | undefined)?.transform ?? null)
  }
  return opened.format === 'KUMO' ? opened.index.frames[index].pose : null
}

export async function places(argv: string[]) {
  const { values, positionals } = parse(argv)
  const [action = 'list', ...names] = positionals
  const rule = Object.hasOwn(actions, action) ? actions[action] : null
  if (!rule || names.length < rule.names[0] || names.length > rule.names[1]) throw invalid(help)
  for (const key of Object.keys(values))
    if (!rule.flags.includes(key)) throw invalid(`Unsupported option for places ${action} --${key}`)
  const dryRun = !!values['dry-run']
  const now = new Date().toISOString()
  const [first, second, third] = names
  if (action === 'list') return listPlaces()
  if (action === 'create')
    return change(dryRun, (store) => {
      const { changed, place } = createPlace(store.places, first, `place-${randomUUID().slice(0, 8)}`, now)
      return { changed, place: named(place) }
    })
  const store = await readStore()
  if (action === 'show') return show(store, first, second, values)
  const place = findPlace(store.places, first)
  if (action === 'link') {
    const file = await inspect(second)
    return change(dryRun, async (saved) => {
      const target = findPlace(saved.places, place.id)
      const { link, restored, moved, refreshed, changed } = await linkRecording(
        target,
        file.seen,
        file.path,
        values.source ?? null,
        now,
      )
      return {
        changed,
        ...(restored ? { restored } : {}),
        ...(moved ? { moved } : {}),
        ...(refreshed ? { refreshed } : {}),
        place: named(target),
        source: target.sources.find((s) => s.id === link.sourceId),
        recording: await linkView(link),
      }
    })
  }
  if (action === 'history') {
    const chosen = second === undefined ? place.recordings : [(await linked(place, second)).link]
    const versions = <V extends Kept['clock'][number] | Kept['space'][number]>(all: V[]) => {
      const live = current<V>(all)
      return all.map((v) => ({ ...v, current: live.includes(v) }))
    }
    return {
      place: named(place),
      recordings: chosen.map((r) => ({
        recordingId: r.recordingId,
        unlinkedAt: r.unlinkedAt,
        clock: versions(r.clock),
        space: versions(r.space),
      })),
    }
  }
  if (action === 'combine') {
    const sides = [await linked(place, second), await linked(place, third)].map(({ link, file }) =>
      upToDate(link, file),
    )
    const [from, to] = sides.map(({ link }, i) => ({
      link,
      time: inSpan(link, optional(i ? values['other-time'] : values.time, i ? 'other-time' : 'time') ?? undefined),
    }))
    const point = values.point === undefined ? undefined : numbers(values.point, 3, 'point')
    const fuller = sides.flatMap(({ link, changes }) =>
      changes ? { recordingId: link.recordingId, ...changes, saved: false } : [],
    )
    const related = relate(from, to, point)
    const stale = [from, to].flatMap(({ link }) =>
      link.space
        .filter((v) => related.mappings.includes(v.id))
        .flatMap((v) => staleJoin(place.recordings, v) ?? []),
    )
    return {
      place: named(place),
      ...related,
      ...(stale.length ? { stale } : {}),
      ...(fuller.length ? { fuller } : {}),
    }
  }
  const { link: chosen, file } = await linked(place, second)
  const { recordingId } = chosen
  const proposed = action === 'unlink' ? null : proposal(action, values)
  return change(dryRun, (saved) => {
    const target = findPlace(saved.places, place.id)
    const link = target.recordings.find((r) => r.recordingId === recordingId)
    if (!link) throw notLinked(target, recordingId)
    if (file) requireSame(link, file.seen)
    const grown = file ? fullerCopy(link, file.seen) : null
    if (grown) link.recorded = grown.recorded
    const refreshed = grown ? { refreshed: grown.changes } : {}
    if (!proposed)
      return {
        changed: unlinkRecording(link, now).changed || !!grown,
        ...refreshed,
        place: named(target),
        recordingId,
        note: 'Its mappings are kept. Link it again to restore them.',
      }
    if (proposed.kind === 'space' && proposed.against)
      requireAgainst(target.recordings, recordingId, proposed.against)
    const { changed, version } = addMapping(
      link,
      proposed,
      values.mapping ?? null,
      `${proposed.kind}-${randomUUID().slice(0, 8)}`,
      now,
    )
    return {
      changed: changed || !!grown,
      ...refreshed,
      place: named(target),
      recordingId,
      mapping: version,
      state: stateOf(link),
      ...restingOn(target, link),
    }
  })
}
