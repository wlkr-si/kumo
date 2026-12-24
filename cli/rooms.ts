import { randomUUID } from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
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
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { openRecording, RecordingError, Refusal } from '../core/recording.ts'
import {
  ambiguous,
  assemble,
  type Entry,
  fold,
  type Kept,
  matching,
  newName,
  type Room,
  reference,
  type Seen,
  sighting,
  writtenAsPath,
} from '../core/rooms.ts'
import { fileSource } from './files.ts'

export type { Room }

type Folder = { path: string; status: 'ready' | 'missing' | 'unreadable' }
type Skipped = { file: string; code: string; message: string }
type Settings = { version: 1; folders: string[] | null; rooms: Kept[] }

const help =
  'Use ./kumo rooms, ./kumo rooms rename ROOM NEW_NAME or ./kumo rooms folder add|remove PATH. Quote names with spaces.'

export const settingsFolder = () =>
  resolve(process.env.KUMO_HOME || join(homedir(), 'Library', 'Application Support', 'Kumo'))
const settingsFile = () => join(settingsFolder(), 'settings.json')
const fullPath = (path: string) => resolve(path.replace(/^~(?=$|\/)/, homedir()))
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code
const where = () => 'settings.json in ~/Library/Application Support/Kumo, or in KUMO_HOME when that is set'

const text = (v: unknown) => typeof v === 'string'
function isKept(k: Kept) {
  return (
    !!k &&
    [k.recordingId, k.mark, k.name, k.path].every(text) &&
    (k.recordedAt === null || text(k.recordedAt)) &&
    Number.isFinite(k.seconds) &&
    Number.isFinite(k.frames) &&
    ['arkit', 'synthetic', 'video'].includes(k.source)
  )
}

async function readSettings(): Promise<Settings> {
  let raw: string
  try {
    raw = await readFile(settingsFile(), 'utf8')
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return { version: 1, folders: null, rooms: [] }
    throw new Refusal(
      'settings_unreadable',
      `Kumo cannot read its settings (${errorCode(e)}). Check the permissions of ${where()}.`,
      'request',
    )
  }
  try {
    const s = JSON.parse(raw) as Settings
    if (
      s?.version === 1 &&
      (s.folders === null || (Array.isArray(s.folders) && s.folders.every(text))) &&
      Array.isArray(s.rooms) &&
      s.rooms.every(isKept)
    )
      return s
  } catch {}
  throw new Refusal(
    'settings_invalid',
    `Kumo's settings file is damaged, so room names and folders cannot be read. It was left untouched. Fix it or move it aside: ${where()}. A scan's own path still works.`,
    'invalid',
  )
}

const exclusiveLock = 0x20

export async function takeLock(path: string) {
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | exclusiveLock
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      return await open(path, flags, 0o600)
    } catch (e) {
      if (errorCode(e) !== 'EAGAIN') throw e
      await new Promise((done) => setTimeout(done, 20 + Math.random() * 30))
    }
  }
  throw new Refusal(
    'settings_busy',
    'Another Kumo command is still saving the settings, so nothing was changed. Try again when it has finished.',
    'request',
  )
}

async function change<T>(edit: (settings: Settings) => T): Promise<T> {
  let lock: FileHandle | undefined
  try {
    await mkdir(settingsFolder(), { recursive: true, mode: 0o700 })
    lock = await takeLock(join(settingsFolder(), 'settings.lock'))
    const temporary = `${settingsFile()}.${randomUUID()}.tmp`
    try {
      const settings = await readSettings()
      const result = edit(settings)
      await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      await rename(temporary, settingsFile())
      return result
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  } catch (e) {
    if (e instanceof Refusal) throw e
    throw new Refusal(
      'settings_unwritable',
      `Kumo cannot save its settings (${errorCode(e) ?? (e as Error).message}). Check ${where()}.`,
      'request',
    )
  } finally {
    await lock?.close()
  }
}

const downloads = () => join(homedir(), 'Downloads')
const override = () => process.env.KUMO_FOLDERS
const watched = (settings: Settings) =>
  override() !== undefined
    ? (override() as string).split(':').filter(Boolean).map(fullPath)
    : (settings.folders ?? [downloads()])

async function entriesOf(path: string): Promise<Dirent[] | Folder['status']> {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (e) {
    return errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR' ? 'missing' : 'unreadable'
  }
}

async function look(
  folder: string,
  files: Set<string>,
  skipped: Map<string, Skipped>,
  videos: boolean,
  deeper: boolean,
) {
  const found = await entriesOf(folder)
  if (typeof found === 'string') return found
  const skip = (file: string, code: string, message: string) => skipped.set(file, { file, code, message })
  for (const entry of found) {
    if (entry.name.startsWith('.')) continue
    const path = join(folder, entry.name)
    const isDirectory = entry.isSymbolicLink()
      ? await stat(path).then(
          (s) => s.isDirectory(),
          () => false,
        )
      : entry.isDirectory()
    if (/\.mcap$/i.test(entry.name) || (isDirectory && /\.kumoc$/i.test(entry.name)))
      skip(
        path,
        'continuous_recording',
        'Continuous recordings are not rooms yet. Use ./kumo describe with the path.',
      )
    else if (isDirectory) {
      if (
        deeper &&
        (await look(path, files, skipped, videos && path !== downloads(), false)) === 'unreadable'
      )
        skip(path, 'folder_unreadable', 'This folder cannot be read, so any scans in it are not listed.')
    } else if ((videos ? /\.(kumo|mp4|mov|m4v)$/i : /\.kumo$/i).test(entry.name)) files.add(path)
  }
  return 'ready' as const
}

async function read(path: string): Promise<Seen | Skipped> {
  const skip = (code: string, message: string) => ({ file: path, code, message })
  const copying = 'If it is still copying, look again when it finishes.'
  const video = !/\.kumo$/i.test(path)
  let file: FileHandle | undefined
  try {
    const info = await stat(path)
    if (!info.isFile()) return skip('input_unreadable', 'This is not a regular file.')
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const source = fileSource(file, info.size)
    if (!info.size) return skip('empty_file', `The file is empty. ${copying}`)
    const head = Buffer.from(await source.bytes(0, Math.min(7, info.size))).toString()
    if (!video && !'KUMO/1\n'.startsWith(head))
      return skip('not_a_scan', 'The name ends in .kumo but this is not a KUMO/1 scan.')
    if (info.size < 7) return skip('missing_samples', `No complete frames yet. ${copying}`)
    return await sighting(await openRecording(source, { video: true }), path, info.mtimeMs)
  } catch (e) {
    if (e instanceof RecordingError)
      return ['missing_info', 'missing_samples'].includes(e.issue.code) ||
        e.issue.code === 'invalid_record_length'
        ? skip(e.issue.code, `No complete frames could be read. ${copying} Otherwise the file is damaged.`)
        : skip(
            e.issue.code,
            `${video ? 'The video cannot be read' : 'The scan is damaged'}: ${e.issue.message}`,
          )
    const code = errorCode(e)
    return skip('input_unreadable', `The file cannot be read${code ? ` (${code})` : ''}.`)
  } finally {
    await file?.close()
  }
}

async function survey() {
  const settings = await readSettings()
  const files = new Set<string>()
  const skips = new Map<string, Skipped>()
  const folders: Folder[] = []
  for (const path of watched(settings))
    folders.push({ path, status: await look(path, files, skips, path !== downloads(), true) })
  const waiting = [...files]
  const seen: Seen[] = []
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let path = waiting.pop(); path !== undefined; path = waiting.pop()) {
        const result = await read(path)
        if ('file' in result) skips.set(result.file, result)
        else seen.push(result)
      }
    }),
  )
  const skipped = [...skips.values()].sort((a, b) => a.file.localeCompare(b.file))
  return { seen, folders, skipped, entries: assemble(seen, settings.rooms) }
}

export async function listRooms() {
  const { entries, folders, skipped } = await survey()
  const rooms = entries.map((entry) => entry.room)
  const notes: string[] = []
  if (folders.some((folder) => folder.status === 'missing'))
    notes.push('A watched folder is missing. Restore it or update the watched folders.')
  if (
    folders.some((folder) => folder.status === 'unreadable') ||
    skipped.some((item) => item.code === 'folder_unreadable' || item.code === 'input_unreadable')
  )
    notes.push(
      'Kumo cannot read a folder or file. Allow access for the app or terminal in System Settings → Privacy and Security → Files and Folders.',
    )
  if (!rooms.some((room) => room.status !== 'missing'))
    notes.push(
      'No rooms found. Put a .kumo scan in a watched folder, or add its folder with ./kumo rooms folder add PATH.',
    )
  for (const { file, message } of skipped) notes.push(`Skipped ${basename(file)}. ${message}`)
  return { rooms, folders, skipped, note: notes.join(' ') || undefined }
}

function pick(found: Awaited<ReturnType<typeof survey>>, query: string): Entry {
  const matches = matching(found.entries, query)
  if (matches.length === 1) return matches[0]
  if (matches.length) throw ambiguous(query, matches)
  const unread = found.folders.filter((f) => f.status !== 'ready')
  const wanted = fold(query)
  const skipped = found.skipped.filter(
    (s) => wanted && fold(s.file.slice(s.file.lastIndexOf('/') + 1)).includes(wanted),
  )
  const notes = [
    `No room matches "${query}". Run ./kumo rooms to see the rooms, or give the scan's path.`,
    ...unread.map((f) => `A watched folder is ${f.status}: ${f.path}.`),
    ...skipped.map((s) => `A file with that name was skipped. ${s.message}`),
  ]
  throw new Refusal('room_not_found', notes.join(' '), 'request', {
    rooms: found.entries.filter((e) => e.room.status !== 'missing').map((e) => reference(e.room)),
    ...(unread.length ? { folders: unread } : {}),
    ...(skipped.length ? { skipped } : {}),
  })
}

export async function findRoom(nameOrId: string): Promise<Room> {
  const { room } = pick(await survey(), nameOrId)
  if (room.status === 'missing')
    throw new Refusal(
      'room_file_missing',
      `The file for "${room.name}" is no longer in a watched folder. Put it back, or add its folder with ./kumo rooms folder add PATH.`,
      'request',
      { room: reference(room) },
    )
  return room
}

export async function resolveInput(input: string): Promise<string> {
  try {
    await stat(input)
    return input
  } catch (e) {
    const unknown = ['ENOENT', 'ENAMETOOLONG'].includes(errorCode(e) ?? '')
    if (!unknown || !input || writtenAsPath(input)) return input
  }
  return (await findRoom(input)).path
}

async function renameRoom(query: string, wanted: string) {
  const found = await survey()
  const target = pick(found, query)
  const name = newName(wanted)
  return change((settings) => {
    const entries = assemble(found.seen, settings.rooms)
    const entry = entries.find((e) => e.key === target.key) ?? target
    const taken = entries.filter((e) => e.key !== entry.key && fold(e.room.name) === fold(name))
    if (taken.length)
      throw new Refusal(
        'name_taken',
        `Another room is already called "${taken[0].room.name}". Choose another name, or rename that room first with ./kumo rooms rename "${taken[0].room.name}" NEW_NAME.`,
        'request',
        { matches: taken.map((e) => reference(e.room)) },
      )
    const { id: _, status: __, ...kept } = entry.room
    const saved = { ...kept, name, mark: entry.mark }
    const at = settings.rooms.findIndex((k) => k.recordingId === saved.recordingId && k.mark === saved.mark)
    if (at < 0) settings.rooms.push(saved)
    else settings.rooms[at] = saved
    return { renamed: { from: entry.room.name, to: name }, room: { ...entry.room, name } }
  })
}

async function changeFolders(action: string, given: string) {
  if (override() !== undefined)
    throw new Refusal(
      'folders_overridden',
      'KUMO_FOLDERS is set, so it decides the watched folders. Unset it to change the saved list.',
      'request',
    )
  const path = fullPath(given)
  if (action === 'add') {
    const info = await stat(path).catch(() => null)
    if (!info?.isDirectory())
      throw new Refusal(
        'folder_not_found',
        'There is no folder at that path. Check it and try again.',
        'request',
      )
  }
  const list = await change((settings) => {
    const current = watched(settings)
    if (action === 'remove' && !current.includes(path))
      throw new Refusal('folder_not_watched', 'That folder is not watched.', 'request', { folders: current })
    settings.folders =
      action === 'remove' ? current.filter((f) => f !== path) : [...new Set([...current, path])]
    return settings.folders
  })
  const folders: Folder[] = []
  for (const folder of list) {
    const found = await entriesOf(folder)
    folders.push({ path: folder, status: typeof found === 'string' ? found : 'ready' })
  }
  return { folders }
}

export async function rooms(argv: string[]) {
  const [first, ...rest] = argv
  if (first === undefined) return listRooms()
  if (first === 'rename' && rest.length === 2) return renameRoom(rest[0], rest[1])
  if (first === 'folder' && rest.length === 2 && (rest[0] === 'add' || rest[0] === 'remove') && rest[1])
    return changeFolders(rest[0], rest[1])
  throw new Refusal('invalid_argument', help, 'request')
}
