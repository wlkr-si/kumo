import { type Opened, Refusal, sha256 } from './recording.ts'

export type Room = {
  id: string
  recordingId: string
  name: string
  recordedAt: string | null
  seconds: number
  frames: number
  source: 'arkit' | 'synthetic' | 'video'
  status: 'complete' | 'partial' | 'missing'
  path: string
}
export type Seen = Omit<Room, 'id' | 'name' | 'status'> & {
  mark: string
  status: 'complete' | 'partial'
  modified: number
}
export type Kept = Omit<Room, 'id' | 'status'> & { mark: string }
export type Entry = { key: string; mark: string; room: Room }

export const longestName = 80

const roomKey = (r: { recordingId: string; mark: string }) => `${r.recordingId}/${r.mark}`
const roomId = (recordingId: string) => recordingId.slice('kumo1-'.length, 'kumo1-'.length + 8)
const looksLikeId = (text: string) => /^([0-9a-f]{8}|(kumo1|video)-[0-9a-f]{64})$/i.test(text)
const tidy = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').trim()
const recording = /\.(kumoc?|mcap|mp4|mov|m4v)$/i
const machineName = /^\d{4}-\d{2}-\d{2}T\d{6}(\.\d+)?Z-[0-9a-f]{6}( ?\(\d+\)| \d+| copy( \d+)?)?$/i
const cut = (text: string, length: number) => [...text].slice(0, length).join('').trim()

export const writtenAsPath = (input: string) =>
  /[/\\]/.test(input) || /^[.~]/.test(input) || recording.test(input)

export const fold = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

export async function sighting(opened: Opened, path: string, modified: number): Promise<Seen> {
  if ('video' in opened)
    return {
      recordingId: opened.recordingId,
      mark: opened.recordingId.slice(-16),
      recordedAt: null,
      seconds: Number((opened.span?.[1] ?? 0).toFixed(3)),
      frames: opened.frameTimes.length,
      source: 'video',
      status: opened.status,
      path,
      modified,
    }
  const { info, frames, meshes, end } = opened.index
  const first = frames[0]
  const evidence = first
    ? [first.time, first.pose, first.intrinsics, first.jpegBytes]
    : [meshes[0].vertices, meshes[0].faces, meshes[0].pose]
  return {
    recordingId: opened.recordingId,
    mark: (await sha256(JSON.stringify(evidence))).slice(0, 16),
    recordedAt: Number.isFinite(Date.parse(info.created)) ? info.created : null,
    seconds: Number((end?.elapsed ?? frames.at(-1)?.time ?? 0).toFixed(3)),
    frames: frames.length,
    source: info.source,
    status: end ? 'complete' : 'partial',
    path,
    modified,
  }
}

function objection(name: string) {
  if (!fold(name)) return 'A room name cannot be empty.'
  if ([...name].length > longestName) return `A room name can have up to ${longestName} characters.`
  if (/\p{C}/u.test(name)) return 'A room name cannot contain control or invisible characters.'
  if (writtenAsPath(name) || name.startsWith('-'))
    return 'A room name cannot look like a file path or an option: no slashes, no leading . ~ or -, no file extension.'
  if (looksLikeId(fold(name))) return 'A room name cannot look like a room ID.'
  return null
}

function chosenName(path: string) {
  let name = tidy(path.slice(path.lastIndexOf('/') + 1).replace(/\.kumo$/i, ''))
    .replace(/\p{C}/gu, '')
    .replace(/\\/g, '-')
  for (let before = ''; before !== name; ) {
    before = name
    name = cut(tidy(name.replace(/^[-.~\s]+/, '').replace(recording, '')), longestName)
  }
  return machineName.test(name) || objection(name) ? null : name
}

function datedName(recordedAt: string | null, id: string) {
  if (!recordedAt) return `Scan ${id}`
  const at = new Date(recordedAt)
  const two = (n: number) => String(n).padStart(2, '0')
  return `Scan ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}.${two(at.getMinutes())}`
}

const byName = (a: string, b: string) => a.length - b.length || a.localeCompare(b)

function bestCopy(a: Seen, b: Seen) {
  const chosen = (s: Seen) => chosenName(s.path)
  return (
    Number(b.status === 'complete') - Number(a.status === 'complete') ||
    b.frames - a.frames ||
    Number(!!chosen(b)) - Number(!!chosen(a)) ||
    byName(chosen(a) ?? '', chosen(b) ?? '') ||
    b.modified - a.modified ||
    a.path.localeCompare(b.path)
  )
}

export function assemble(seen: Seen[], kept: Kept[]): Entry[] {
  const copies = new Map<string, Seen[]>()
  for (const s of seen) {
    const key = roomKey(s)
    copies.set(key, [...(copies.get(key) ?? []), s])
  }
  const names = new Map(kept.map((k) => [roomKey(k), k]))
  const derived = new Set<Entry>()
  const entries: Entry[] = [...copies].map(([key, group]) => {
    const { mark, modified: _, ...best } = [...group].sort(bestCopy)[0]
    const id = roomId(best.recordingId)
    const given = names.get(key)?.name
    const fromFile = group.flatMap((s) => chosenName(s.path) ?? []).sort(byName)[0]
    const entry = {
      key,
      mark,
      room: { id, name: given ?? fromFile ?? datedName(best.recordedAt, id), ...best },
    }
    if (given === undefined) derived.add(entry)
    return entry
  })
  for (const [key, { mark, ...k }] of names)
    if (!copies.has(key))
      entries.push({ key, mark, room: { id: roomId(k.recordingId), ...k, status: 'missing' } })
  const count = new Map<string, number>()
  for (const { room } of entries) count.set(fold(room.name), (count.get(fold(room.name)) ?? 0) + 1)
  const used = new Set(entries.filter((e) => !derived.has(e)).map((e) => fold(e.room.name)))
  for (const entry of [...derived].sort((a, b) => a.room.path.localeCompare(b.room.path))) {
    const { room } = entry
    const shared = (count.get(fold(room.name)) ?? 0) > 1 ? ` (${room.id})` : ''
    const numbered = (n: number) => {
      const tail = n > 1 ? `${shared} ${n}` : shared
      return `${cut(room.name, longestName - tail.length)}${tail}`
    }
    let n = 1
    while (used.has(fold(numbered(n)))) n++
    room.name = numbered(n)
    used.add(fold(room.name))
  }
  const when = (r: Room) => (r.recordedAt ? Date.parse(r.recordedAt) : Number.NEGATIVE_INFINITY)
  return entries.sort(
    (a, b) =>
      when(b.room) - when(a.room) || a.room.name.localeCompare(b.room.name) || a.key.localeCompare(b.key),
  )
}

export function withVideos(scans: Entry[], videos: Entry[]): Entry[] {
  const taken = new Set(scans.map((e) => fold(e.room.name)))
  return [
    ...scans,
    ...videos.map((entry) => {
      const { room } = entry
      if (!taken.has(fold(room.name))) return entry
      const tail = ` (${room.id})`
      return { ...entry, room: { ...room, name: `${cut(room.name, longestName - tail.length)}${tail}` } }
    }),
  ]
}

export function unscaledRoom({ id, name, seconds }: Room, entries: Entry[] = []) {
  const alike = entries.filter(({ room }) => {
    const [a, b] = [fold(room.name), fold(name)]
    return room.source !== 'video' && room.status !== 'missing' && (a.includes(b) || b.includes(a))
  })
  const similar = alike.length
    ? ` A scan with a similar name: ${alike.map(({ room }) => `"${room.name}" (${room.id})`).join(', ')}. Use it only if that is the room meant.`
    : ''
  return new Refusal(
    'missing_metric_reference',
    `"${name}" is an ordinary video. It has no scale, depth or camera positions, so a plan, a 3D view, a size or a proposal would be made up. Show its pictures with look_closer or ./kumo frame, giving time in seconds below ${seconds}, and say what is missing. To get a plan, scan the same place with Kumo on iPhone.${similar}`,
    'unavailable',
    {
      room: { id, name, seconds },
      missing: ['scale', 'depth', 'camera positions'],
      ...(alike.length ? { similar: alike.map((e) => reference(e.room)) } : {}),
    },
  )
}

export const reference = ({ id, name, recordedAt }: Room) => ({ id, name, recordedAt })

export function matching(entries: Entry[], query: string) {
  const wanted = fold(query)
  const tiers: ((r: Room) => boolean)[] = looksLikeId(wanted)
    ? [(r) => r.id === wanted || r.recordingId === wanted, (r) => fold(r.name) === wanted]
    : [(r) => fold(r.name) === wanted]
  tiers.push((r) => fold(r.name).includes(wanted))
  if (!wanted) return []
  for (const [at, tier] of tiers.entries()) {
    const all = entries.filter((e) => tier(e.room))
    if (!all.length) continue
    const scans = all.filter((e) => e.room.source !== 'video')
    const found = scans.length ? scans : all
    const present = found.filter((e) => e.room.status !== 'missing')
    return at === tiers.length - 1 && present.length ? present : found
  }
  return []
}

export function ambiguous(query: string, found: Entry[]) {
  return new Refusal(
    'ambiguous_room',
    `"${query}" matches ${found.length} rooms. Give the whole name, or the ID, of the one you mean.`,
    'request',
    { matches: found.map((e) => reference(e.room)) },
  )
}

export function newName(text: string) {
  const name = tidy(text)
  const why = objection(name)
  if (why) throw new Refusal('invalid_name', why, 'request')
  return name
}
