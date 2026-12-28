import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, link, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { reopenSize, sameSizeReference, type SizeAnswer } from '../core/answer.ts'
import { metadata, photo } from '../core/capture.ts'
import { damagedNote, damagedSections, roomSurface } from '../core/geometry.ts'
import { conflictMessage, recordingMark } from '../core/places.ts'
import { describeRecording, type OpenedScan, Refusal } from '../core/recording.ts'
import { assemble, sighting } from '../core/rooms.ts'
import { answerFrames, packPoints, type RoomPage, roomPicture, roomView } from '../core/view.ts'
import { exists, fileRefusal, readReference, requireOutputFolder, type ScanFile, withScan } from './files.ts'
import { cachedPoints } from './homecache.ts'
import { requireCurrent } from './kept.ts'
import { placesHolding } from './places.ts'
import { listRooms, settingsFolder } from './rooms.ts'

const help = 'Use ./kumo open ROOM [--answer JSON_OR_FILE]... [--page NEW.html].'
const run = promisify(execFile)
const zip = promisify(gzip)

function refuse(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: { answer: { type: 'string', multiple: true }, page: { type: 'string' } },
    })
  } catch (e) {
    return refuse(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

export const inert = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c')
export const data = (id: string, bytes: Uint8Array) =>
  `<script type="application/octet-stream" id="${id}">${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}</script>`

async function roomName(opened: OpenedScan, path: string) {
  const { rooms } = await listRooms().catch(() => ({ rooms: [] }))
  const same = rooms.filter((room) => room.recordingId === opened.recordingId)
  const listed = same.find((room) => resolve(room.path) === path) ?? (same.length === 1 ? same[0] : undefined)
  if (listed) return listed.name
  const { mtimeMs } = await stat(path)
  return assemble([await sighting(opened, path, mtimeMs)], [])[0].room.name
}

async function buildPage(file: ScanFile, saved: unknown[]) {
  const { path, opened, scan } = file
  const answers: SizeAnswer[] = []
  for (const reference of saved) {
    const answer = await reopenSize(opened, scan, reference)
    if (!answers.some((other) => sameSizeReference(other.reference, answer.reference))) answers.push(answer)
  }
  const cloud = scan.frames.length ? await cachedPoints(file) : null
  if (!cloud?.radii.length)
    throw new Refusal(
      'missing_depth',
      'This scan has no usable depth, so there is no room to show. Look at its pictures with ./kumo sheet.',
      'unavailable',
    )
  const meta = metadata(scan)
  const { bytes, count, bounds, radius } = packPoints(cloud)
  const pictures = [...new Set(answers.flatMap(answerFrames))].map((frame) => roomPicture(scan, frame))
  const damaged = await damagedSections(scan)
  const page: RoomPage = {
    kind: 'kumo-room',
    version: 1,
    name: await roomName(opened, path),
    source: meta.source,
    bytes: meta.bytes,
    status: meta.status,
    description: describeRecording(opened),
    view: roomView(cloud, scan.meshes.length ? await roomSurface(scan) : null),
    points: { count, bounds, radius },
    answers,
    pictures,
    ...(damaged ? { notes: [damagedNote(damaged)] } : {}),
  }
  const parts = [
    `<script type="application/json" id="room">${inert(page)}</script>`,
    data('room-points', await zip(bytes)),
  ]
  for (const { frame } of pictures)
    parts.push(data(`picture-${frame}`, await photo(scan, scan.frames[frame])))
  const mark = await recordingMark(opened, scan.source)
  let holding: Awaited<ReturnType<typeof placesHolding>> = { matched: [], different: [], records: [] }
  let placesError: Refusal['issue'] | undefined
  try {
    holding = await placesHolding(opened.recordingId, mark)
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    placesError = e.issue
  }
  if (holding.different.length)
    placesError = {
      kind: 'request',
      code: 'recording_conflict',
      message: `${conflictMessage} Not shown as part of ${holding.different.map((p) => p.name).join(', ')}.`,
    }
  parts.push(`<script type="application/json" id="places">${inert({ mark, records: holding.records })}</script>`)
  const template = await readFile(new URL('./index.html', import.meta.url), 'utf8').catch(() => {
    throw new Refusal('missing_viewer', 'The viewer page is missing. Run npm run build.', 'missing')
  })
  const slot = /<script type="application\/octet-stream" id="fixture">[^<]*<\/script>/
  if (!slot.test(template))
    throw new Refusal('missing_viewer', 'The viewer page is out of date. Run npm run build.', 'missing')
  return { page, places: holding.matched, placesError, html: template.replace(slot, () => parts.join('\n')) }
}

export async function place(html: string | Uint8Array, path: string, replace: boolean) {
  const temporary = `${path}.${randomUUID()}.part`
  try {
    await writeFile(temporary, html, { flag: 'wx', mode: 0o600 })
    if (replace) await rename(temporary, path)
    else await link(temporary, path)
  } catch (e) {
    throw fileRefusal(e, 'output')
  } finally {
    await rm(temporary, { force: true })
  }
}

async function browser() {
  const script =
    'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://localhost")).path.js'
  const { stdout } = await run('osascript', ['-l', 'JavaScript', '-e', script]).catch(() => ({ stdout: '' }))
  return stdout.trim()
}

export async function show(path: string) {
  const app = await browser()
  try {
    await run('open', app ? ['-a', app, path] : [path])
  } catch {
    throw new Refusal(
      'browser_unavailable',
      'The room is ready, but no browser opened it. Open the page yourself.',
      'unavailable',
      { path, url: pathToFileURL(path).href },
    )
  }
}

export async function cachedPage(name: string, useLibrary = true) {
  const folder = useLibrary && process.env.KUMO_HOME ? join(settingsFolder(), 'pages') : join(homedir(), 'Library', 'Caches', 'Kumo')
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await chmod(folder, 0o700)
  } catch (e) {
    throw fileRefusal(e, 'output')
  }
  return join(folder, `${name}.html`)
}

export async function open(argv: string[]) {
  const { values, positionals } = parse(argv)
  if (positionals.length !== 1) refuse(help)
  const wanted = values.page
  if (wanted !== undefined) {
    if (extname(wanted).toLowerCase() !== '.html') refuse('Choose a new .html path for --page.')
    if (await exists(wanted))
      throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(wanted)
  }
  const saved: unknown[] = []
  for (const answer of values.answer ?? []) saved.push(await readReference(answer, 'a size answer'))
  return withScan(positionals[0], async (scanFile) => {
    const { page, places, placesError, html } = await buildPage(scanFile, saved)
    await requireCurrent(scanFile)
    const path = wanted === undefined
      ? await cachedPage(scanFile.opened.recordingId.replace(/^kumo1-/, '').slice(0, 8), false)
      : resolve(wanted)
    await place(html, path, wanted === undefined)
    if (wanted === undefined) await show(path)
    return {
      path,
      url: pathToFileURL(path).href,
      opened: wanted === undefined,
      recordingId: scanFile.opened.recordingId,
      name: page.name,
      source: page.source,
      status: page.status,
      ...(page.notes ? { notes: page.notes } : {}),
      places,
      ...(placesError ? { placesError } : {}),
      points: page.points.count,
      bytes: Buffer.byteLength(html),
      floorY: page.view.floor,
      ceiling: page.view.ceiling,
      cutY: page.view.cut,
      answers: page.answers.map(({ metres, inches, range, confidence, reasons, fit, reference }) => ({
        metres,
        inches,
        range,
        confidence,
        reasons,
        ...(fit ? { fit } : {}),
        frames: [...new Set([...reference.a, ...reference.b].map((p) => p.frame))],
        reference,
      })),
    }
  })
}
