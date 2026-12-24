import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { alignRecordings, type Reading, readForAlignment } from '../core/align.ts'
import { svg } from '../core/drawing.ts'
import { drawHome } from '../core/drawhome.ts'
import {
  buildHome,
  type Compared,
  describeHome,
  distanceBetween,
  findSpot,
  type HomeSource,
  joinRecordings,
  type Member,
  readForHome,
  routeBetween,
} from '../core/home.ts'
import { type mapSpace, recordingMark, type Stale } from '../core/places.ts'
import { RecordingError, Refusal } from '../core/recording.ts'
import { drawMarks } from './draw.ts'
import { exists, fileRefusal, requireOutputFolder, save, withScan } from './files.ts'
import { listPlaces, places } from './places.ts'
import { findScan, listRooms, settingsFolder } from './rooms.ts'

const help =
  'Use ./kumo home PLACE [NEW.svg|NEW.png], or ./kumo home ROOM ROOM... [NEW.svg|NEW.png], with [--from SPOT --to SPOT] [--json]. See docs/home.md.'
const mostRecordings = 12
const keptDays = 90
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

type Input = Member & { path: string; mark: string | null; recordedAt: string }
type LeftOut = { recording: string; recordingId: string | null; code: string; message: string }
type PlaceShown = {
  id: string
  name: string
  recordings: {
    recordingId: string
    space: { evidence: string }[]
    file: { path: string; present: boolean; reason?: string }
    recorded: { poses: boolean }
  }[]
}

const nowhere = { known: false as const, reason: 'no_mapping', message: 'Not in a place.' }

async function namesOf() {
  const { rooms } = await listRooms()
  return new Map(rooms.filter((r) => r.status !== 'missing').map((r) => [r.recordingId, r.name]))
}

async function fromPlace(query: string) {
  const place = (await places(['show', query])) as unknown as PlaceShown
  const names = await namesOf()
  const inputs: Input[] = []
  const leftOut: LeftOut[] = []
  for (const { recordingId, file, recorded, space } of place.recordings) {
    const name = names.get(recordingId) ?? basename(file.path).replace(/\.[^.]+$/, '')
    const skip = (code: string, message: string) => leftOut.push({ recording: name, recordingId, code, message })
    if (!recorded.poses)
      skip('no_recording_frame', 'This recording has no camera positions, so it has no place on a plan.')
    else if (!file.present)
      skip(
        'input_not_found',
        'Kumo cannot find the file of this recording. Link it again from where it is now with ./kumo places link PLACE RECORDING.',
      )
    else {
      const shown = (await places(['show', place.id, recordingId])) as unknown as {
        space: ReturnType<typeof mapSpace> & { stale?: Stale }
      }
      const { stale, ...mapped } = shown.space
      inputs.push({
        recordingId,
        name,
        path: file.path,
        mark: null,
        recordedAt: '',
        space: mapped as Member['space'],
        ...(stale ? { stale } : {}),
        evidence: space.map((v) => v.evidence).join(' '),
      })
    }
  }
  return { place: { id: place.id, name: place.name }, inputs, leftOut }
}

async function fromRooms(rooms: string[]) {
  const names = await namesOf()
  const inputs: Input[] = []
  const leftOut: LeftOut[] = []
  for (const room of rooms) {
    let path: string
    let seen: { recordingId: string; recordedAt: string }
    try {
      path = (await exists(room)) ? resolve(room) : (await findScan(room)).path
      seen = await withScan(path, async ({ opened, scan }) => ({
        recordingId: opened.recordingId,
        recordedAt: scan.info.created,
      }))
    } catch (e) {
      const issue = e instanceof RecordingError ? e.issue : null
      if (rooms.length === 1 || !issue || !['unsupported_format', 'missing_metric_reference'].includes(issue.code)) throw e
      const message = 'This is not a scan. It has no scale or camera positions, so it has no place on a plan.'
      leftOut.push({ recording: basename(room), recordingId: null, code: issue.code, message })
      continue
    }
    if (inputs.some((i) => i.recordingId === seen.recordingId)) continue
    const name = names.get(seen.recordingId) ?? basename(path).replace(/\.[^.]+$/, '')
    inputs.push({ ...seen, name, path, mark: null, space: nowhere })
  }
  inputs.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.recordingId.localeCompare(b.recordingId))
  return { place: null, inputs, leftOut }
}

const sources = new Map<string, HomeSource>()

async function readSource(input: Input) {
  return withScan(input.path, async ({ opened, scan }) => {
    if (opened.recordingId !== input.recordingId)
      throw new Refusal('recording_changed', 'The file changed while Kumo was reading it. Try again.', 'invalid')
    input.mark = await recordingMark(opened, scan.source)
    const key = `${input.recordingId} ${input.mark} ${scan.frames.length} ${scan.meshes.length}`
    const kept = sources.get(key)
    if (kept) return kept
    const source = await readForHome(opened, scan)
    sources.set(key, source)
    if (sources.size > mostRecordings) sources.delete(sources.keys().next().value as string)
    return source
  })
}

const cacheFolder = () =>
  process.env.KUMO_HOME
    ? join(settingsFolder(), 'alignments')
    : join(homedir(), 'Library', 'Caches', 'Kumo', 'alignments')

let program: Promise<string> | undefined
const programMark = () => {
  program ??= readFile(fileURLToPath(import.meta.url)).then((bytes) =>
    createHash('sha256').update(bytes).digest('hex').slice(0, 16),
  )
  return program
}

async function keep(path: string, value: Compared) {
  const folder = cacheFolder()
  const temporary = join(folder, `.${randomUUID()}.part`)
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
    const oldest = Date.now() - keptDays * 86_400_000
    for (const name of await readdir(folder))
      if (/^[0-9a-f]{32}\.json$/.test(name) && (await stat(join(folder, name))).mtimeMs < oldest)
        await rm(join(folder, name), { force: true })
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

function comparer() {
  const readings = new Map<string, Promise<Reading>>()
  const compared = new Map<string, Promise<Compared>>()
  let fresh = 0
  const read = (input: Input) => {
    const known = readings.get(input.recordingId)
    if (known) return known
    const reading = withScan(input.path, ({ opened, scan }) => readForAlignment(scan, opened.recordingId))
    readings.set(input.recordingId, reading)
    return reading
  }
  const work = async (from: Input, to: Input): Promise<Compared> => {
    const key = [await programMark(), from.recordingId, from.mark, to.recordingId, to.mark].join(' ')
    const path = join(cacheFolder(), `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`)
    try {
      const kept = JSON.parse(await readFile(path, 'utf8')) as Compared
      if ('found' in kept || 'refused' in kept) return kept
    } catch {}
    fresh++
    let result: Compared
    try {
      result = { found: alignRecordings(await read(from), await read(to)) }
    } catch (e) {
      if (!(e instanceof RecordingError)) throw e
      const { nextView, look } = (e instanceof Refusal ? e.details : {}) as {
        nextView?: string
        look?: { frame: number; at: number[] } | null
      }
      result = {
        refused: {
          code: e.issue.code,
          message: e.issue.message,
          nextView: nextView ?? null,
          ...(look ? { look: { frame: look.frame, at: look.at } } : {}),
        },
      }
    }
    await keep(path, result)
    return result
  }
  const compare = (from: Member, to: Member) => {
    const key = `${from.recordingId} ${to.recordingId}`
    const known = compared.get(key)
    if (known) return known
    const result = work(from as Input, to as Input)
    compared.set(key, result)
    return result
  }
  return { compare, fresh: () => fresh }
}

export type HomeRequest = { place?: string; rooms?: string[]; from?: string; to?: string }

function distinct(inputs: Input[]) {
  const used = new Map<string, number>()
  for (const { name } of inputs) used.set(name, (used.get(name) ?? 0) + 1)
  for (const input of inputs)
    if ((used.get(input.name) ?? 0) > 1)
      input.name = `${input.name} ${input.recordingId.replace(/^kumo1-/, '').slice(0, 6)}`
}

export async function renderHome({ place: query, rooms, from, to }: HomeRequest, out?: string | false) {
  if ((query === undefined) === !rooms?.length)
    throw new Refusal('invalid_argument', 'Give a place, or the rooms to join, and not both.', 'request', {
      places: (await listPlaces()).places.map(({ id, name }) => ({ id, name })),
    })
  if ((from === undefined) !== (to === undefined))
    throw invalid('Give both ends, from and to, for a route or a distance.')
  const started = performance.now()
  const { place, inputs, leftOut } =
    query === undefined ? await fromRooms(rooms as string[]) : await fromPlace(query)
  if (inputs.length > mostRecordings)
    throw new Refusal(
      'too_many_recordings',
      `A home plan takes up to ${mostRecordings} recordings at a time. Name the rooms you need.`,
      'request',
      { recordings: inputs.map((i) => i.name) },
    )
  distinct(inputs)
  const read = new Map<string, HomeSource>()
  const members: Input[] = []
  for (const input of inputs)
    try {
      read.set(input.recordingId, await readSource(input))
      members.push(input)
    } catch (e) {
      if (!(e instanceof RecordingError)) throw e
      const { code, message } = e.issue
      leftOut.push({ recording: input.name, recordingId: input.recordingId, code, message })
    }
  if (!members.length)
    throw new Refusal(
      'nothing_to_draw',
      `${place ? `${place.name} has` : 'These rooms have'} no recording a plan can be drawn from. Link scans made with Kumo on iPhone.`,
      'unavailable',
      { leftOut },
    )
  const { compare, fresh } = comparer()
  const { groups, joins } = await joinRecordings(members, compare)
  const home = await buildHome(groups, joins, read)
  const answer = describeHome(home)
  let distance: ReturnType<typeof distanceBetween> = null
  let route: { found: ReturnType<typeof routeBetween>; storey: ReturnType<typeof findSpot>['storey'] } | null = null
  if (from !== undefined && to !== undefined) {
    const [a, b] = [findSpot(home, from), findSpot(home, to)]
    distance = distanceBetween(home, a, b)
    try {
      route = { found: routeBetween(home, a, b), storey: a.storey }
    } catch (e) {
      if (e instanceof Refusal && distance)
        throw new Refusal(e.issue.code, e.issue.message, e.issue.kind, { ...e.details, distance })
      throw e
    }
  }
  const title = place ? `${place.name} from above` : 'Home from above'
  const { drawing, cameras } = drawHome(home, title, route && { group: 0, storey: route.storey, found: route.found })
  let jpeg: string | undefined
  if (out === undefined || (out && extname(out).toLowerCase() === '.png'))
    jpeg = (await drawMarks(drawing, out || undefined)).jpeg
  else if (out)
    try {
      await save(out, svg(drawing))
    } catch (e) {
      throw fileRefusal(e, 'output')
    }
  const recordings = members.map((m) => m.recordingId).join(' ')
  return {
    jpeg,
    path: out || undefined,
    recordingId: `home-${createHash('sha256').update(recordings).digest('hex').slice(0, 16)}`,
    ...(place ? { place } : {}),
    ...answer,
    ...(leftOut.length ? { leftOut } : {}),
    ...(distance ? { distance } : {}),
    ...(route ? { route: route.found } : {}),
    pictures: cameras,
    cost: { seconds: Number(((performance.now() - started) / 1000).toFixed(1)), pairsCompared: fresh() },
  }
}

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (/^--(from|to)$/.test(argv[i]) && next !== undefined && /^-[\d.]/.test(next)) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  try {
    return parseArgs({
      args: joined,
      allowPositionals: true,
      options: { from: { type: 'string' }, to: { type: 'string' }, json: { type: 'boolean' } },
    })
  } catch (e) {
    throw invalid(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

function summary(home: Omit<Awaited<ReturnType<typeof renderHome>>, 'jpeg'>) {
  const lines: string[] = home.path ? [home.path, ''] : []
  for (const join of home.joins)
    lines.push(
      [
        `${join.recording}: ${join.join}${join.to ? ` to ${join.to}` : ''}.`,
        (join.say ?? join.refused?.message ?? join.evidence ?? '').replace(/([^.])$/, '$1.'),
        join.stale?.message ?? '',
        join.warning ?? '',
      ]
        .filter(Boolean)
        .join(' '),
    )
  for (const { group, storeys } of home.groups)
    for (const [n, { rooms, openings, disagreements }] of storeys.entries()) {
      lines.push('', `Group ${group}${storeys.length > 1 ? `, storey ${n + 1}` : ''}`)
      for (const room of rooms)
        lines.push(`  ${room.name}  ${room.id}  ${room.say}  seen in ${room.seenIn.join(', ')}`)
      const named = (id: string | null) => rooms.find((r) => r.id === id)?.name ?? 'not recorded'
      for (const o of openings)
        lines.push(
          `  ${o.id}  ${o.joins.map(named).join(' to ')}  ${o.say}${o.walked ? ', walked through' : ''}`,
        )
      for (const d of disagreements) lines.push(`  Differs at ${d.at.join(', ')}: ${d.message}`)
    }
  if (home.betterViews.length) lines.push('', 'Where a better view is needed')
  for (const v of home.betterViews) lines.push(`  ${v.number}. ${v.why} ${v.film}`)
  if (home.distance) lines.push('', `Distance: ${home.distance.say}. ${home.distance.measures}.`)
  if (home.route) {
    lines.push('', `Route: ${home.route.say}, ${home.route.bends} bends.`)
    for (const leg of home.route.legs)
      lines.push(
        `  ${leg.from.join(', ')} to ${leg.to.join(', ')}  ${leg.metres.toFixed(2)} m  floor seen in ${leg.floorSeenIn.map((s) => `${s.recording} ${Math.round(s.share * 100)}%`).join(', ')}`,
      )
    for (const u of home.route.unknown)
      lines.push(`  Not seen: ${u.metres.toFixed(2)} m from ${u.from.join(', ')} to ${u.to.join(', ')}`)
  }
  for (const l of home.leftOut ?? []) lines.push('', `${l.recording} left out. ${l.message}`)
  return `${lines.join('\n')}\n`
}

export async function home(argv: string[]) {
  const { values, positionals } = parse(argv)
  const last = positionals.at(-1)
  const out = last && /\.(svg|png)$/i.test(last) ? resolve(positionals.pop() as string) : undefined
  if (!positionals.length) throw invalid(help)
  if (out) {
    if (await exists(out))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(out)
  }
  const { places: known } = await listPlaces()
  const [first] = positionals
  const isPlace =
    positionals.length === 1 &&
    known.some((p) => p.id === first || p.name.toLowerCase() === first.trim().toLowerCase())
  const { from, to } = values
  const request = isPlace ? { place: first, from, to } : { rooms: positionals, from, to }
  const { jpeg: _, ...result } = await renderHome(request, out ?? false)
  if (values.json) return result
  process.stdout.write(summary(result))
}
