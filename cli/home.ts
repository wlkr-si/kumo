import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { availableParallelism, homedir, setPriority } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { type Alignment, alignRecordings, type Prepared, readForAlignment } from '../core/align.ts'
import { svg } from '../core/drawing.ts'
import { drawHome } from '../core/drawhome.ts'
import {
  buildHome,
  type Compared,
  describeHome,
  distanceBetween,
  findSpot,
  type HomeRoute,
  type HomeSource,
  joinRecordings,
  type Member,
  readForHome,
  type Refused,
  routeBetween,
} from '../core/home.ts'
import { type mapSpace, recordingMark, type Stale } from '../core/places.ts'
import { RecordingError, Refusal } from '../core/recording.ts'
import { walkMethod } from '../core/registration.ts'
import { isWalk } from '../core/walkframes.ts'
import { drawMarks } from './draw.ts'
import { exists, fileRefusal, requireOutputFolder, save, withScan } from './files.ts'
import { listPlaces, places } from './places.ts'
import { findScan, listRooms, settingsFolder } from './rooms.ts'

const help =
  'Use ./kumo home PLACE [NEW.svg|NEW.png], or ./kumo home ROOM ROOM... [NEW.svg|NEW.png], with [--from SPOT --to SPOT] [--json]. See docs/home.md.'
const mostRecordings = 12
const helperFlag = '--fit-for-parent'
const keptDays = 90
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

type Input = Member & { walk?: boolean; path: string; mark: string | null; recordedAt: string; content: string }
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
        content: '',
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
    inputs.push({ ...seen, name, path, mark: null, content: '', space: nowhere })
  }
  inputs.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.recordingId.localeCompare(b.recordingId))
  return { place: null, inputs, leftOut }
}

const sources = new Map<string, HomeSource>()

async function readSource(input: Input) {
  return withScan(input.path, async ({ opened, scan }) => {
    if (opened.recordingId !== input.recordingId)
      throw new Refusal('recording_changed', 'The file changed while Kumo was reading it. Try again.', 'invalid')
    input.walk = isWalk(scan)
    input.mark = await recordingMark(opened, scan.source)
    input.content = [input.recordingId, input.mark, scan.frames.length, scan.meshes.length, scan.source.size].join(' ')
    const key = input.content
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

const isNumbers = (value: unknown, count: number) =>
  Array.isArray(value) && value.length === count && value.every(Number.isFinite)

function checkedWalk(walk: Alignment['walk']) {
  if (!walk?.structural || !isNumbers([walk.regions, walk.p90Metres, walk.steps, walk.landmarks], 4))
    return false
  const gap = walk.localGap
  if (gap !== null) {
    if (!gap || !isNumbers([gap.metres, gap.landmarks], 2)) return false
    for (const point of [gap.from, gap.to])
      if (!Number.isInteger(point?.frame) || point.frame < 0 || !isNumbers(point.at, 3)) return false
  }
  return (
    Array.isArray(walk.contradictions) &&
    walk.contradictions.every((c) => isNumbers(c?.atInTo, 3)) &&
    [walk.from, walk.to].every((side) => Array.isArray(side?.frames))
  )
}

function isCompared(value: unknown): value is Compared {
  const { found, refused } = (value ?? {}) as { found?: Partial<Alignment>; refused?: Partial<Refused> }
  if (refused)
    return (
      !found &&
      typeof refused.code === 'string' &&
      typeof refused.message === 'string' &&
      (refused.nextView === null || typeof refused.nextView === 'string') &&
      (refused.look === undefined || (Number.isInteger(refused.look?.frame) && isNumbers(refused.look?.at, 3)))
    )
  if (!found) return false
  const { transform, uncertainty, residual, walls, walk, disagreeing, moved, sampled, frames, runnerUp } = found
  const checks = [residual?.heldOut, residual?.fit]
  return (
    isNumbers(transform, 16) &&
    isNumbers(uncertainty?.pivot, 3) &&
    isNumbers([uncertainty?.metresAtPivot, uncertainty?.degrees], 2) &&
    checks.every((r) => isNumbers([r?.places, r?.found, r?.medianMetres, r?.worstMetres], 4)) &&
    [disagreeing, moved].every((list) => Array.isArray(list) && list.every((spot) => isNumbers(spot?.at, 3))) &&
    [frames?.from, frames?.to].every(Array.isArray) &&
    (runnerUp == null || isNumbers(runnerUp.transform, 16)) &&
    (found.method === walkMethod ? checkedWalk(walk) : !!walls && !walk) &&
    !!sampled?.from &&
    !!sampled?.to
  )
}

type Side = Pick<Input, 'path' | 'recordingId'>

function fitter() {
  const readings = new Map<string, Promise<Prepared>>()
  const read = ({ path, recordingId }: Side) => {
    const known = readings.get(recordingId)
    if (known) return known
    const reading = withScan(path, ({ opened, scan }) => readForAlignment(scan, opened.recordingId))
    readings.set(recordingId, reading)
    return reading
  }
  return async (from: Side, to: Side): Promise<Compared> => {
    try {
      return { found: alignRecordings(await read(from), await read(to)) }
    } catch (e) {
      if (!(e instanceof RecordingError)) throw e
      const { nextView, look, check, candidates, heightDifferenceMetres } = (e instanceof Refusal ? e.details : {}) as
        Partial<Refused & NonNullable<Refused['comparison']>>
      return {
        refused: {
          code: e.issue.code,
          message: e.issue.message,
          nextView: nextView ?? null,
          ...(look ? { look: { frame: look.frame, at: look.at } } : {}),
          ...(check || candidates?.length
            ? { comparison: { from: from.recordingId, to: to.recordingId, check, candidates, heightDifferenceMetres } }
            : {}),
        },
      }
    }
  }
}

async function fitForParent() {
  const fit = fitter()
  for await (const line of createInterface({ input: process.stdin })) {
    const [from, to] = JSON.parse(line) as [Side, Side]
    process.stdout.write(`${JSON.stringify(await fit(from, to))}\n`)
  }
}

function helper() {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'home', helperFlag], {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lines = createInterface({ input: child.stdout })
  let waiting: ((line: string | null) => void) | null = null
  const answer = (line: string | null) => {
    waiting?.(line)
    waiting = null
  }
  child.on('error', () => answer(null))
  child.on('exit', () => answer(null))
  child.stdin.on('error', () => answer(null))
  lines.on('line', answer)
  if (child.pid !== undefined)
    try {
      setPriority(child.pid, 10)
    } catch {}
  return {
    fit: async (from: Side, to: Side): Promise<Compared | null> => {
      if (child.exitCode !== null) return null
      const line = await new Promise<string | null>((done) => {
        waiting = done
        child.stdin.write(`${JSON.stringify([from, to].map(({ path, recordingId }) => ({ path, recordingId })))}\n`)
      })
      try {
        const result: unknown = JSON.parse(line ?? '')
        return isCompared(result) ? result : null
      } catch {
        return null
      }
    },
    stop: () => child.kill(),
  }
}

const settled = new Map<string, Compared>()

async function compareAll(members: Input[], seconds: number | undefined) {
  const results = new Map<string, Compared>()
  const waiting: { from: Input; to: Input; key: string; path: string }[] = []
  const name = (from: Member, to: Member) => `${from.recordingId} ${to.recordingId}`
  const isSaved = (m: Input) => m.space.known && !m.stale
  for (const [n, from] of members.entries())
    for (const to of members.slice(0, n)) {
      if (isSaved(from) && isSaved(to)) continue
      const text = [await programMark(), from.content, to.content].join(' ')
      const key = createHash('sha256').update(text).digest('hex').slice(0, 32)
      const path = join(cacheFolder(), `${key}.json`)
      const kept = settled.get(key) ?? (await readKept(path, from, to))
      if (kept) results.set(name(from, to), kept)
      else waiting.push({ from, to, key, path })
    }
  const fresh = waiting.length
  const pairs = results.size + fresh
  const started = performance.now()
  const own = fitter()
  const count = waiting.some(({ from, to }) => from.walk || to.walk)
    ? 1
    : Math.min(fresh, Math.max(1, Math.floor(availableParallelism() / 2)))
  const helpers = count > 1 ? Array.from({ length: count }, helper) : []
  const late = () => seconds !== undefined && performance.now() - started > seconds * 1000
  const work = async (fit: (from: Side, to: Side) => Promise<Compared | null>) => {
    for (let pair = waiting.shift(); pair; pair = late() ? undefined : waiting.shift()) {
      const { from, to, key, path } = pair
      const result = (await fit(from, to)) ?? (await own(from, to))
      results.set(name(from, to), result)
      settled.set(key, result)
      if (settled.size > 1000) settled.delete(settled.keys().next().value as string)
      await keep(path, result)
    }
  }
  try {
    await Promise.all(helpers.length ? helpers.map(({ fit }) => work(fit)) : [work(own)])
  } finally {
    for (const { stop } of helpers) stop()
  }
  if (waiting.length)
    throw new Refusal(
      'still_comparing',
      `Kumo has fitted ${results.size} of ${pairs} pairs of these recordings together and kept the results. Ask again with the same recordings and it goes on from there. Fewer recordings are quicker.`,
      'unavailable',
      { compared: results.size, pairs },
    )
  const compare = async (from: Member, to: Member) => results.get(name(from, to)) as Compared
  return { compare, fresh }
}

async function readKept(path: string, from: Side, to: Side) {
  try {
    const kept: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!isCompared(kept)) return null
    const pair = 'found' in kept ? kept.found : kept.refused.comparison
    return !pair || (pair.from === from.recordingId && pair.to === to.recordingId) ? kept : null
  } catch {
    return null
  }
}

export type HomeRequest = { place?: string; rooms?: string[]; from?: string; to?: string }

const longestName = 26

function distinct(inputs: Input[]) {
  const full = new Map(inputs.map(({ recordingId, name }) => [recordingId, name]))
  for (const input of inputs) {
    const letters = [...input.name]
    if (letters.length > longestName)
      input.name = `${letters.slice(0, 14).join('').trim()}...${letters.slice(-9).join('').trim()}`
  }
  const used = new Map<string, number>()
  for (const { name } of inputs) used.set(name, (used.get(name) ?? 0) + 1)
  for (const input of inputs)
    if ((used.get(input.name) ?? 0) > 1)
      input.name = `${input.name} ${input.recordingId.replace(/^kumo1-/, '').slice(0, 6)}`
  return full
}

export async function loadHome({ place: query, rooms }: Pick<HomeRequest, 'place' | 'rooms'>, seconds?: number) {
  if ((query === undefined) === !rooms?.length)
    throw new Refusal('invalid_argument', 'Give a place, or the rooms to join, and not both.', 'request', {
      places: (await listPlaces()).places.map(({ id, name }) => ({ id, name })),
    })
  const { place, inputs, leftOut } =
    query === undefined ? await fromRooms(rooms as string[]) : await fromPlace(query)
  if (inputs.length > mostRecordings)
    throw new Refusal(
      'too_many_recordings',
      `A home plan takes up to ${mostRecordings} recordings at a time. Name the rooms you need.`,
      'request',
      { recordings: inputs.map((i) => i.name) },
    )
  const full = distinct(inputs)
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
  const { compare, fresh } = await compareAll(members, seconds)
  const { groups, joins } = await joinRecordings(members, compare)
  const home = await buildHome(groups, joins, read)
  return { home, place, members, leftOut, full, fresh }
}

export async function renderHome(
  { place: query, rooms, from, to }: HomeRequest,
  out?: string | false,
  seconds?: number,
) {
  if ((from === undefined) !== (to === undefined))
    throw invalid('Give both ends, from and to, for a route or a distance.')
  const started = performance.now()
  const { home, place, members, leftOut, full, fresh } = await loadHome({ place: query, rooms }, seconds)
  const answer = describeHome(home)
  let distance: ReturnType<typeof distanceBetween> = null
  let route: { found: HomeRoute; storey: ReturnType<typeof findSpot>['storey'] } | null = null
  if (from !== undefined && to !== undefined) {
    const [a, b] = [findSpot(home, from), findSpot(home, to)]
    distance = distanceBetween(home, a, b)
    try {
      const found: HomeRoute = routeBetween(home, a, b)
      route = { found, storey: a.storey }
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
    joins: answer.joins.map((j) => {
      const name = full.get(j.recordingId)
      return name === j.recording ? j : { ...j, fullName: name }
    }),
    ...(leftOut.length ? { leftOut } : {}),
    ...(distance ? { distance } : {}),
    ...(route ? { route: route.found } : {}),
    pictures: cameras,
    cost: { seconds: Number(((performance.now() - started) / 1000).toFixed(1)), pairsCompared: fresh },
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
        ...(join.notLoaded ?? []),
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
          `  ${o.id}  ${o.joins.map(named).join(' to ')}  ${o.say}${o.walked ? ', walked through' : ''}${o.door ? `. ${o.door}` : ''}`,
        )
      for (const d of disagreements) lines.push(`  Differs at ${d.at.join(', ')}: ${d.message}`)
    }
  if (home.betterViews.length) lines.push('', 'Where a better view is needed')
  for (const v of home.betterViews) lines.push(`  ${v.number}. ${v.why} ${v.film}`)
  if (home.distance) lines.push('', `Distance: ${home.distance.say}. ${home.distance.measures}.`)
  if (home.route) {
    lines.push('', `Route: ${home.route.say}, ${home.route.bends} bends.`)
    if (home.route.usedOnly)
      lines.push(`  Uses only ${home.route.usedOnly.join(', ')}, because the walls disagree across a join.`)
    for (const { id, door } of home.route.through) if (door) lines.push(`  Through ${id}. ${door}`)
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
  if (argv[0] === helperFlag) return fitForParent()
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
