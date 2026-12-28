import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { availableParallelism, setPriority } from 'node:os'
import { basename, extname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import { type Alignment, alignRecordings, readForAlignment, sameRecording } from '../core/align.ts'
import { approachPhotos } from '../core/approach.ts'
import { svg } from '../core/drawing.ts'
import { drawHome } from '../core/drawhome.ts'
import {
  buildHome,
  type Compared,
  describeHome,
  distanceBetween,
  findSpot,
  type Home,
  type HomePlan,
  type HomeRoute,
  type HomeSource,
  joinRecordings,
  type Member,
  planForHome,
  readForHome,
  type Refused,
  routeBetween,
  turnedRound,
} from '../core/home.ts'
import type { LocalView } from '../core/local.ts'
import { supportsPass } from '../core/pass.ts'
import type { mapSpace, Stale } from '../core/places.ts'
import { RecordingError, Refusal } from '../core/recording.ts'
import { registerWalks, walkMethod } from '../core/registration.ts'
import { isWalk, readWalk } from '../core/walkframes.ts'
import { drawMarks } from './draw.ts'
import { exists, fileRefusal, requireOutputFolder, save, type ScanFile, withScan } from './files.ts'
import { buildHomePage } from './homepage.ts'
import { listPlaces, places } from './places.ts'
import { cacheKey, keepComparison, keepPlan, planKey, readComparison, readPlan } from './homecache.ts'
import { changed, requireCurrent, scanIdleMs } from './kept.ts'
import { type Room, scanDirectory } from './rooms.ts'
import { apart } from './side.ts'

const help =
  'Use ./kumo home PLACE [NEW.svg|NEW.png], or ./kumo home ROOM ROOM... [NEW.svg|NEW.png], with [--from SPOT --to SPOT] [--page NEW.html [--previews] [--refine]] [--json]. See docs/home.md.'
const mostRecordings = 12
const helperFlag = '--fit-for-parent'
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

type Input = Member & {
  walk?: boolean
  path: string
  stamp: string
  recordedAt: string
  mark?: string | null
  sha256?: string
  content: string
}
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

function namesOf(rooms: Room[]) {
  return new Map(rooms.filter((r) => r.status !== 'missing').map((r) => [r.recordingId, r.name]))
}

async function fromPlace(query: string) {
  const place = (await places(['show', query])) as unknown as PlaceShown
  const names = namesOf((await scanDirectory()).rooms)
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
        stamp: '',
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
  const directory = await scanDirectory()
  const names = namesOf(directory.rooms)
  const byPath = new Map(directory.rooms.filter((room) => room.status !== 'missing').map((r) => [r.path, r]))
  const inputs: Input[] = []
  const leftOut: LeftOut[] = []
  for (const room of rooms) {
    let path: string
    let seen: { recordingId: string; recordedAt: string }
    try {
      path = (await exists(room)) ? resolve(room) : directory.find(room).path
      const known = byPath.get(path)
      seen = known?.recordedAt && known.source !== 'video'
        ? { recordingId: known.recordingId, recordedAt: known.recordedAt }
        : await withScan(path, async ({ opened, scan }) => ({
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
    inputs.push({ ...seen, name, path, stamp: '', content: '', space: nowhere })
  }
  inputs.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.recordingId.localeCompare(b.recordingId))
  return { place: null, inputs, leftOut }
}

export { requireCurrent }

type Side = Pick<Input, 'path' | 'recordingId' | 'stamp'>

const sources = new Map<string, HomeSource>()

async function buildApart({ path, recordingId, stamp }: Side) {
  try {
    const { made, stop } = apart<HomePlan>({ do: 'plan', path, recordingId, stamp })
    return await made.finally(stop)
  } catch (e) {
    if (e instanceof RecordingError) throw e
    return undefined
  }
}

type Identify = (file: ScanFile, parallel: boolean) => Promise<string>

async function readSource(input: Input, parallel: boolean, ready: () => Promise<() => void>, identify?: Identify) {
  return withScan(input.path, async (file) => {
    const { opened, scan, stamp } = file
    if (opened.recordingId !== input.recordingId) throw changed()
    input.walk = isWalk(scan)
    input.stamp = stamp
    const { key, mark } = await planKey(file)
    input.mark = mark
    input.content = key
    const release = await ready()
    try {
      const known = sources.get(key)
      const kept = known ? undefined : await readPlan(key, input.recordingId)
      const [plan, digest] = await Promise.allSettled([
        !known && !kept && parallel ? buildApart(input) : kept,
        identify?.(file, parallel && !!(known || kept)),
      ])
      if (plan.status === 'rejected') throw plan.reason
      if (digest.status === 'rejected') throw digest.reason
      input.sha256 = digest.value
      if (known) return { source: known, built: false }
      const prepared = plan.value && 'doorFaces' in plan.value
        ? plan.value
        : await planForHome(opened, scan, plan.value, scanIdleMs() ? 'shared' : 'once')
      const source = await readForHome(opened, scan, prepared)
      await requireCurrent(input)
      if (!kept || !('doorFaces' in kept)) await keepPlan(key, prepared)
      sources.set(key, source)
      if (sources.size > mostRecordings) sources.delete(sources.keys().next().value as string)
      return { source, built: !kept }
    } finally {
      release()
    }
  })
}

const isNumbers = (value: unknown, count: number) =>
  Array.isArray(value) && value.length === count && value.every(Number.isFinite)

function checkedSection(s: LocalView['from'], cuts: number[], count: number) {
  if (!isNumbers(s?.centre, 3) || !Number.isSafeInteger(s.firstFrame) || !Number.isSafeInteger(s.lastFrame))
    return false
  const inside = (f: number) => Number.isSafeInteger(f) && f >= s.firstFrame && f <= s.lastFrame
  return (
    s.firstFrame >= 0 && s.lastFrame < count && inside(s.frame) &&
    !cuts.some((i) => i > s.firstFrame && i <= s.lastFrame) &&
    isNumbers([s.agreedBefore, s.agreedAfter], 2) &&
    Array.isArray(s.heldFrames) && s.heldFrames.every(inside) &&
    Array.isArray(s.supportingFrames) && s.supportingFrames.every((f) => s.heldFrames.includes(f)) &&
    Array.isArray(s.extensions) && s.extensions.length <= 2 && s.extensions.every((e) =>
      inside(e?.firstFrame) && inside(e.lastFrame) && e.firstFrame < e.lastFrame &&
      isNumbers([e.agreedBefore, e.agreedAfter, e.freeBefore, e.freeAfter], 4) && e.agreedAfter > e.agreedBefore &&
      Array.isArray(e.heldFrames) && e.heldFrames.length > 0 && e.heldFrames.every((f) =>
        s.heldFrames.includes(f) && f > e.firstFrame && f < e.lastFrame
      ) &&
      Array.isArray(e.fittingFrames) && e.fittingFrames.length > 0 && e.fittingFrames.every((f) =>
        inside(f) && !s.heldFrames.includes(f) && f >= e.firstFrame && f <= e.lastFrame
      )
    )
  )
}

function checkedWalk(walk: Alignment['walk'], sampled: Alignment['sampled']) {
  if (!walk?.structural || !isNumbers([walk.regions, walk.p90Metres, walk.steps, walk.landmarks], 4))
    return false
  if (walk.pass !== undefined) {
    const { recordingId, heldOut } = walk.pass ?? {}
    const [pass, long] =
      sampled.from.recordingId === recordingId ? [sampled.from, sampled.to] : [sampled.to, sampled.from]
    const inside = (n: number, count: number) => Number.isInteger(n) && n >= 0 && n < count
    if (
      recordingId !== pass.recordingId ||
      !heldOut ||
      ![heldOut.landmarks, heldOut.places, heldOut.passFrames, heldOut.walkFrames].every(Number.isSafeInteger) ||
      !supportsPass(heldOut) ||
      heldOut.passFrames > (pass.heldOutFrames ?? 0) ||
      heldOut.walkFrames > (long.heldOutFrames ?? 0) ||
      !Array.isArray(heldOut.pairs) ||
      !heldOut.pairs.length ||
      heldOut.pairs.length > 3 ||
      !heldOut.pairs.every((pair) =>
        inside(pair?.passFrame, pass.ofFrames) && inside(pair.walkFrame, long.ofFrames) &&
        Number.isSafeInteger(pair.landmarks) && pair.landmarks > 0 && pair.landmarks <= heldOut.landmarks
      )
    ) return false
  }
  const gap = walk.localGap
  if (gap !== null) {
    if (!gap || !isNumbers([gap.metres, gap.landmarks], 2)) return false
    for (const point of [gap.from, gap.to])
      if (!Number.isInteger(point?.frame) || point.frame < 0 || !isNumbers(point.at, 3)) return false
  }
  const cuts = walk.local?.motionBreaks
  return (
    walk.local?.use === 'comparison-only' &&
    (['from', 'to'] as const).every((key) =>
      Number.isSafeInteger(sampled[key]?.ofFrames) && Array.isArray(cuts?.[key]) &&
      cuts[key].every((f, i, list) => Number.isSafeInteger(f) && f > (list[i - 1] ?? 0) && f < sampled[key].ofFrames)
    ) &&
    Array.isArray(walk.local.views) &&
    Array.isArray(walk.local.declined) &&
    walk.local.views.every((v) =>
      typeof v?.id === 'string' && isNumbers(v.transform, 16) && Number.isFinite(v.radiusMetres) &&
      v.radiusMetres > 0 && v.radiusMetres <= 4 &&
      (v.narrowedFromMetres === undefined ||
        (Number.isFinite(v.narrowedFromMetres) && v.narrowedFromMetres > v.radiusMetres && v.narrowedFromMetres <= 4)) &&
      isNumbers([v.crossCheck?.beforeMetres, v.crossCheck?.afterMetres, v.crossCheck?.p90Metres], 3) &&
      checkedSection(v.from, cuts.from, sampled.from.ofFrames) &&
      checkedSection(v.to, cuts.to, sampled.to.ofFrames) &&
      Array.isArray(v.pictures) && v.pictures.length > 0 && v.pictures.length <= 2 &&
      v.pictures.every((p) => v.from.supportingFrames.includes(p?.from) && v.to.supportingFrames.includes(p?.to))
    ) &&
    (walk.local.gapView === null || walk.local.views.some((v) => v.id === walk.local.gapView)) &&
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
    !!sampled?.from &&
    !!sampled?.to &&
    (found.method === walkMethod ? checkedWalk(walk, sampled) : !!walls && !walk)
  )
}

function prepare<T>(load: (scan: ScanFile['scan'], id: string) => Promise<T>) {
  const readings = new Map<string, Promise<T>>()
  return ({ path, recordingId, stamp }: Side) => {
    const known = readings.get(recordingId)
    if (known) return known
    const reading = withScan(path, (file) => {
      if (file.stamp !== stamp || file.opened.recordingId !== recordingId) throw changed()
      return load(file.scan, recordingId)
    })
    readings.set(recordingId, reading)
    return reading
  }
}

type Mode = 'walks' | 'rooms' | 'mixed'

function fitter(mode: Mode) {
  const read = prepare((scan, id) => readForAlignment(scan, id, mode === 'mixed'))
  const walk = prepare(readWalk)
  return async (from: Side, to: Side): Promise<Compared> => {
    try {
      const found = mode === 'walks'
        ? registerWalks(await walk(from), await walk(to))
        : alignRecordings(await read(from), await read(to))
      return { found }
    } catch (e) {
      if (!(e instanceof RecordingError)) throw e
      const { nextView, look, check, candidates, heightDifferenceMetres, pass, conflict, alternativePass } =
        (e instanceof Refusal ? e.details : {}) as Partial<Refused & NonNullable<Refused['comparison']>>
      const comparison = check || candidates?.length || pass || alternativePass
        ? { from: from.recordingId, to: to.recordingId, check, candidates, heightDifferenceMetres, pass, conflict, alternativePass }
        : null
      return {
        refused: {
          code: e.issue.code,
          message: e.issue.message,
          nextView: nextView ?? null,
          ...(look ? { look: { frame: look.frame, at: look.at } } : {}),
          ...(comparison ? { comparison } : {}),
        },
      }
    }
  }
}

async function fitForParent(mode: Mode) {
  const fit = fitter(mode)
  for await (const line of createInterface({ input: process.stdin })) {
    const [from, to] = JSON.parse(line) as [Side, Side]
    process.stdout.write(`${JSON.stringify(await fit(from, to))}\n`)
  }
}

function helper(mode: Mode) {
  const args = ['--max-semi-space-size=4', fileURLToPath(import.meta.url), 'home', helperFlag, `--${mode}`]
  const child = spawn(process.execPath, args, {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lines = createInterface({ input: child.stdout })
  let waiting: ((line: string | null) => void) | null = null
  const answer = (line: string | null) => {
    waiting?.(line)
    waiting = null
  }
  let stopped = false
  const stopWaiting = () => {
    stopped = true
    answer(null)
  }
  child.on('error', stopWaiting)
  child.on('exit', stopWaiting)
  child.stdin.on('error', stopWaiting)
  lines.on('line', answer)
  if (child.pid !== undefined)
    try {
      setPriority(child.pid, 10)
    } catch {}
  return {
    fit: async (from: Side, to: Side): Promise<Compared | null> => {
      if (stopped || !child.stdin.writable) return null
      const line = await new Promise<string | null>((done) => {
        waiting = done
        child.stdin.write(`${JSON.stringify([from, to].map(({ path, recordingId, stamp }) => ({ path, recordingId, stamp })))}\n`)
      })
      try {
        const result: unknown = JSON.parse(line ?? '')
        return isCompared(result) ? result : null
      } catch {
        return null
      }
    },
    stop: () => {
      if (!child.killed) child.kill()
    },
  }
}

const settled = new Map<string, Compared>()

async function compareAll(members: Input[], seconds: number | undefined, parallel = false) {
  const results = new Map<string, Compared>()
  const waiting: { from: Input; to: Input; key: string }[] = []
  const name = (from: Member, to: Member) => `${from.recordingId} ${to.recordingId}`
  const isSaved = (m: Input) => m.space.known && !m.stale
  for (const [n, from] of members.entries())
    for (const to of members.slice(0, n)) {
      if (isSaved(from) && isSaved(to)) continue
      const key = await cacheKey(from.content, to.content)
      const kept = settled.get(key) ?? (await readKept(key, from, to))
      if (kept) results.set(name(from, to), kept)
      else waiting.push({ from, to, key })
    }
  const fresh = waiting.length
  const pairs = results.size + fresh
  const started = performance.now()
  const walksOnly = waiting.every(({ from, to }) => from.walk && to.walk)
  const mode = walksOnly ? 'walks' : waiting.some(({ from, to }) => from.walk || to.walk) ? 'mixed' : 'rooms'
  const own = fitter(mode)
  const count = mode !== 'rooms'
    ? 1
    : Math.min(fresh, members.length, Math.max(1, Math.floor(availableParallelism() / 2)))
  const helpers =
    count > 1 || (parallel && fresh > 0) ? Array.from({ length: count }, () => helper(mode)) : []
  const late = () => seconds !== undefined && performance.now() - started > seconds * 1000
  const work = async (fit: (from: Side, to: Side) => Promise<Compared | null>) => {
    for (let pair = waiting.shift(); pair; pair = late() ? undefined : waiting.shift()) {
      const { from, to, key } = pair
      const result = (await fit(from, to)) ?? (await own(from, to))
      await Promise.all([requireCurrent(from), requireCurrent(to)])
      results.set(name(from, to), result)
      settled.set(key, result)
      if (settled.size > 1000) settled.delete(settled.keys().next().value as string)
      await keepComparison(key, result)
    }
  }
  try {
    if (helpers.length) await Promise.all(helpers.map(({ fit, stop }) => work(fit).finally(stop)))
    else await work(own)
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

async function readKept(key: string, from: Side, to: Side) {
  const kept = await readComparison(key)
  if (!isCompared(kept)) return null
  const pair = 'found' in kept ? kept.found : kept.refused.comparison
  return !pair || (pair.from === from.recordingId && pair.to === to.recordingId) ? kept : null
}

export async function compareScanFiles(a: ScanFile, b: ScanFile, kind: 'walk' | 'any') {
  if (a.opened.recordingId === b.opened.recordingId) throw sameRecording()
  const first = isWalk(a.scan), second = isWalk(b.scan)
  if (kind === 'walk' && !first && !second)
    throw new Refusal('not_walks', 'Include a long walk with depth. Use places align for two room scans.', 'unavailable')
  const side = async (file: ScanFile) => ({
    path: file.path, stamp: file.stamp, recordingId: file.opened.recordingId,
    content: (await planKey(file)).key,
  })
  const from = await side(a), to = await side(b)
  const key = await cacheKey(from.content, to.content)
  const direct = settled.get(key) ?? (await readKept(key, from, to))
  if (direct && 'found' in direct) return { found: direct.found, reused: true }
  const back = await cacheKey(to.content, from.content)
  const reverse = settled.get(back) ?? (await readKept(back, to, from))
  if (reverse && 'found' in reverse) return { found: turnedRound(reverse.found), reused: true }
  const found = first && second
    ? registerWalks(await readWalk(a.scan, from.recordingId), await readWalk(b.scan, to.recordingId))
    : alignRecordings(await readForAlignment(a.scan, from.recordingId), await readForAlignment(b.scan, to.recordingId))
  await Promise.all([requireCurrent(from), requireCurrent(to)])
  await keepComparison(key, { found })
  return { found, reused: false }
}

export type HomeRequest = { place?: string; rooms?: string[]; from?: string; to?: string; page?: string | boolean; previews?: boolean; refine?: boolean }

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

let recent: { key: string; home: Home; timer: NodeJS.Timeout } | undefined

export async function loadHome(
  { place: query, rooms }: Pick<HomeRequest, 'place' | 'rooms'>,
  seconds?: number,
  identify?: Identify,
) {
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
  let plansBuilt = 0
  const parallel =
    inputs.length > 1 &&
    isMainThread &&
    availableParallelism() >= 4 &&
    process.availableMemory() >= 4 * 2 ** 30
  const queue: (() => void)[] = []
  let available = parallel ? 2 : 1
  let indexed = 0
  const together = parallel && availableParallelism() >= 6 && process.availableMemory() >= 6 * 2 ** 30
  let matching: Promise<Awaited<ReturnType<typeof compareAll>> | { failed: unknown }> | undefined
  const release = () => {
    const run = queue.shift()
    if (run) run()
    else available++
  }
  const ready = async () => {
    if (++indexed === inputs.length && together && inputs.every((input) => input.walk)) {
      matching = compareAll(inputs, seconds, true).catch((failed) => ({ failed }))
      if (inputs.length > 2 && availableParallelism() >= 10 && process.availableMemory() >= 12 * 2 ** 30)
        for (let n = 2; n < Math.min(4, inputs.length); n++) release()
    }
    if (available) available--
    else await new Promise<void>((go) => queue.push(go))
    return release
  }
  const width = together ? inputs.length : available
  const results: PromiseSettledResult<Awaited<ReturnType<typeof readSource>>>[] = []
  for (let i = 0; i < inputs.length; i += width) {
    const batch = inputs.slice(i, i + width)
    results.push(...(await Promise.allSettled(batch.map((input) => readSource(input, parallel, ready, identify)))))
  }
  const tried = await matching
  for (const [n, result] of results.entries()) {
    const input = inputs[n]
    if (result.status === 'rejected') {
      const e = result.reason
      if (!(e instanceof RecordingError) || e.issue.code === 'recording_changed') throw e
      const { code, message } = e.issue
      leftOut.push({ recording: input.name, recordingId: input.recordingId, code, message })
      continue
    }
    const { source, built } = result.value
    if (built) plansBuilt++
    read.set(input.recordingId, source)
    members.push(input)
  }
  if (!members.length)
    throw new Refusal(
      'nothing_to_draw',
      `${place ? `${place.name} has` : 'These rooms have'} no recording a plan can be drawn from. Link scans made with Kumo on iPhone.`,
      'unavailable',
      { leftOut },
    )
  if (tried && 'failed' in tried) throw tried.failed
  const { compare, fresh } = tried ?? (await compareAll(members, seconds))
  const { groups, joins } = await joinRecordings(members, compare)
  const key = !leftOut.length && scanIdleMs()
    ? JSON.stringify([place, [...full], members.map((m) => [m.path, m.content]), groups, joins])
    : null
  const known = recent?.key === key ? recent.home : undefined
  const home = known ?? (await buildHome(groups, joins, read))
  await Promise.all(members.map(requireCurrent))
  const idle = scanIdleMs()
  clearTimeout(recent?.timer)
  recent = undefined
  if (key && idle) {
    const timer = setTimeout(() => {
      recent = undefined
    }, idle).unref()
    recent = { key, home, timer }
  }
  return { home, place, members, leftOut, full, fresh, plansBuilt, homeReused: !!known }
}

const descriptions = new WeakMap<Home, ReturnType<typeof describeHome>>()

async function describe(home: Home, members: Input[]) {
  const known = descriptions.get(home)
  if (known) return known
  const photos = await approachPhotos(home, async (room, use) => {
    const member = members.find((m) => m.recordingId === room)
    if (!member) throw changed()
    await withScan(member.path, async ({ opened, scan, stamp }) => {
      if (opened.recordingId !== room || stamp !== member.stamp) throw changed()
      await use(scan)
    })
    await requireCurrent(member)
  })
  const answer = describeHome(home, photos)
  descriptions.set(home, answer)
  return answer
}

export async function renderHome(
  { place: query, rooms, from, to, page, previews, refine }: HomeRequest,
  out?: string | false,
  seconds?: number,
) {
  if (refine && !page) throw invalid('Include a private 3D home page to compare camera placements.')
  if (previews && !page) throw invalid('Include a private home page to save the camera previews.')
  if ((from === undefined) !== (to === undefined))
    throw invalid('Give both ends, from and to, for a route or a distance.')
  const started = performance.now()
  const { home, place, members, leftOut, full, fresh, plansBuilt, homeReused } = await loadHome({ place: query, rooms }, seconds)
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
  const answer = await describe(home, members)
  const title = place ? `${place.name} from above` : 'Home from above'
  const { drawing, cameras } = drawHome(home, title, route && { group: 0, storey: route.storey, found: route.found })
  const writePage = page ? await buildHomePage(home, members, place?.name ?? 'Home', leftOut.length, previews, refine) : null
  await Promise.all(members.map(requireCurrent))
  let jpeg: string | undefined
  if (out === undefined || (out && extname(out).toLowerCase() === '.png'))
    jpeg = (await drawMarks(drawing, out || undefined)).jpeg
  else if (out)
    try {
      await save(out, svg(drawing))
    } catch (e) {
      throw fileRefusal(e, 'output')
    }
  if (out === undefined) await Promise.all(members.map(requireCurrent))
  const recordings = members.map((m) => m.recordingId).join(' ')
  return {
    jpeg,
    path: out || undefined,
    ...(page && writePage ? { page: await writePage(page) } : {}),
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
    cost: {
      seconds: Number(((performance.now() - started) / 1000).toFixed(1)),
      plansBuilt,
      plansReused: members.length - plansBuilt,
      pairsCompared: fresh,
      homeReused,
    },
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
      options: { from: { type: 'string' }, to: { type: 'string' }, page: { type: 'string' }, previews: { type: 'boolean' }, refine: { type: 'boolean' }, json: { type: 'boolean' } },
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
        join.revisit?.say ?? '',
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
      for (const room of rooms) {
        lines.push(`  ${room.name}  ${room.id}  ${room.say}  seen in ${room.seenIn.join(', ')}`)
        if (room.walkedEntrance) {
          const { opening, enteredAtFrame, leftAtFrame, lookCloser } = room.walkedEntrance
          lines.push(
            `    Through ${opening} at frames ${enteredAtFrame} and ${leftAtFrame}. Inside at frame ${lookCloser.frame} in ${lookCloser.room}.`,
          )
        }
      }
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
  for (const fit of home.page?.refinements ?? [])
    lines.push('', `Group ${fit.group} · ${fit.message}`)
  if (home.page) lines.push('', `3D home for inspection · ${home.page.path}`)
  for (const l of home.leftOut ?? []) lines.push('', `${l.recording} left out. ${l.message}`)
  return `${lines.join('\n')}\n`
}

export async function home(argv: string[]) {
  if (argv[0] === helperFlag)
    return fitForParent(argv[1] === '--walks' ? 'walks' : argv[1] === '--rooms' ? 'rooms' : 'mixed')
  const { values, positionals } = parse(argv)
  const last = positionals.at(-1)
  const out = last && /\.(svg|png)$/i.test(last) ? resolve(positionals.pop() as string) : undefined
  if (!positionals.length) throw invalid(help)
  const page = values.page === undefined ? undefined : resolve(values.page)
  if (page && extname(page).toLowerCase() !== '.html') throw invalid('Use --page NEW.html for a 3D home.')
  for (const path of [out, page]) {
    if (!path) continue
    if (await exists(path))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(path)
  }
  const { places: known } = await listPlaces()
  const [first] = positionals
  const isPlace =
    positionals.length === 1 &&
    known.some((p) => p.id === first || p.name.toLowerCase() === first.trim().toLowerCase())
  const { from, to } = values
  const request = isPlace ? { place: first, from, to } : { rooms: positionals, from, to }
  const { jpeg: _, ...result } = await renderHome({ ...request, page, previews: values.previews, refine: values.refine }, out ?? false)
  if (values.json) return result
  process.stdout.write(summary(result))
}
