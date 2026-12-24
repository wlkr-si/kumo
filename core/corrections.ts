import type { XYZ } from './capture.ts'
import type { Cloud, Instance, Placed } from './inventory.ts'
import { Refusal } from './select.ts'
import type { Recording } from './proposal.ts'

export const authors = ['person', 'agent'] as const
export type Author = { kind: (typeof authors)[number]; name: string | null }
export type Anchor = { id: string; made?: string; centre: XYZ; size: XYZ }
export type Change =
  | { kind: 'name'; thing: Anchor; name: string; what: string | null }
  | { kind: 'merge'; things: Anchor[] }
  | { kind: 'split'; thing: Anchor; where: Where }
  | { kind: 'reject'; thing: Anchor; recordingId: string; other: string; seen?: Anchor }
  | { kind: 'undo'; edit: string }
export type Where = { height: number } | { box: number[] }
export type Edit = { id: string; made: string; by: Author; why: string | null } & Change
export type Notes = { version: 1; recording: Recording; edits: Edit[] }
export type Known = { id: string; from: string[]; box: Placed }

const limits = { text: 80, why: 300, edits: 500, batch: 50, sameMetres: 0.06, sameSize: 0.1 }
const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)
const invalid = (message: string) => refuse('invalid_edit', message)
const tidy = (v: number) => Math.round(v * 1e4) / 1e4 + 0

function words(value: unknown, what: string, most: number = limits.text) {
  const text = typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : ''
  if (!text || [...text].length > most || /\p{C}/u.test(text))
    throw invalid(`Give ${what} as text of 1 to ${most} characters.`)
  return text
}

const makeup = ({ id, from }: Pick<Known, 'id' | 'from'>) => `${from.length}${/[ab]*$/.exec(id)?.[0] ?? ''}`

export function anchorOf({ id, from, box }: Known): Anchor {
  const { base, width, height, depth } = box
  return {
    id,
    made: makeup({ id, from }),
    centre: [base[0], base[1] + height / 2, base[2]].map(tidy) as XYZ,
    size: [width, height, depth].map(tidy) as XYZ,
  }
}

const shapes: Record<string, string[]> = {
  name: ['name', 'as', 'what', 'why'],
  merge: ['merge', 'why'],
  split: ['split', 'above', 'box', 'why'],
  reject: ['reject', 'recording', 'other', 'why'],
  undo: ['undo', 'why'],
}
const how =
  'Each edit is {name: ID, as, what}, {merge: [ID, ID]}, {split: ID, above: height in metres in the scan, or box: [x0,y0,z0,x1,y1,z1]}, {reject: ID, recording, other: ID there} or {undo: edit ID}. why is optional.'

export function readChange(value: unknown, known: Known[], edits: Edit[]): Change & { why: string | null } {
  const e = (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}) as Record<
    string,
    unknown
  >
  const kind = Object.keys(shapes).find((key) => e[key] !== undefined)
  if (!kind) throw invalid(how)
  const extra = Object.keys(e).find((key) => !shapes[kind].includes(key))
  if (extra !== undefined) throw invalid(`An edit to ${kind} has an unknown field "${extra}". ${how}`)
  const why = e.why === undefined ? null : words(e.why, 'why', limits.why)
  const find = (id: unknown) => {
    const found = known.find((k) => k.id === id)
    if (found) return anchorOf(found)
    throw refuse('unknown_thing', `There is no "${String(id)}" in this room. List the things again.`, {
      things: known.map((k) => k.id),
    })
  }
  if (kind === 'name') {
    const what = e.what === undefined ? null : words(e.what, 'what it is')
    return { kind, thing: find(e.name), name: words(e.as, 'its name with as'), what, why }
  }
  if (kind === 'merge') {
    const ids = Array.isArray(e.merge) ? [...new Set(e.merge)] : []
    if (ids.length < 2) throw invalid('Give merge at least two different IDs.')
    return { kind, things: ids.map(find), why }
  }
  if (kind === 'split') {
    if ((e.above === undefined) === (e.box === undefined))
      throw invalid(
        'Say where to split it: above a height in metres in the scan, or by a box. Give one of them.',
      )
    if (e.above !== undefined && !Number.isFinite(e.above))
      throw invalid('Give above as a height in metres, Y up.')
    const box = e.box as number[]
    if (e.box !== undefined && !(Array.isArray(box) && box.length === 6 && box.every(Number.isFinite)))
      throw invalid('Give box as [x0,y0,z0,x1,y1,z1] in metres.')
    return {
      kind,
      thing: find(e.split),
      where: e.above === undefined ? { box } : { height: e.above as number },
      why,
    }
  }
  if (kind === 'reject') {
    const recordingId = e.recording
    if (typeof recordingId !== 'string' || !/^kumo1-[0-9a-f]{64}$/.test(recordingId))
      throw invalid('Give recording as the full ID of the other scan.')
    return { kind, thing: find(e.reject), recordingId, other: words(e.other, 'other as the ID there'), why }
  }
  const undone = new Set(edits.flatMap((x) => (x.kind === 'undo' ? [x.edit] : [])))
  const target = edits.find((x) => x.id === e.undo)
  if (!target || target.kind === 'undo' || undone.has(target.id))
    throw refuse('unknown_edit', `There is no correction "${String(e.undo)}" to undo.`, {
      edits: edits.filter((x) => x.kind !== 'undo' && !undone.has(x.id)).map((x) => x.id),
    })
  return { kind: 'undo', edit: target.id, why }
}

export function batch(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > limits.batch)
    throw invalid(`Give 1 to ${limits.batch} edits. ${how}`)
  return value
}

export const live = (edits: Edit[]) => {
  const undone = new Set(edits.flatMap((e) => (e.kind === 'undo' ? [e.edit] : [])))
  return edits.filter((e) => e.kind !== 'undo' && !undone.has(e.id))
}

const same = (a: Change, b: Change) => {
  const bare = (c: Change) => {
    const { id: _, made: __, by: ___, why: ____, ...rest } = c as Edit
    return JSON.stringify(rest)
  }
  return bare(a) === bare(b)
}

export function alreadyHeld(edits: Edit[], change: Change) {
  if (change.kind === 'undo') return false
  const held = live(edits)
  if (change.kind !== 'name') return held.some((e) => same(e, change))
  const last = [...held].reverse().find((e) => e.kind === 'name' && e.thing.id === change.thing.id)
  return !!last && same(last, change)
}

export type Naming = { name: string; what: string | null; by: Author; made: string; edit: string }
export type Applied = {
  all: Instance[]
  names: Map<string, Naming>
  rejected: { thing: string; recordingId: string; other: string; seen?: Anchor; edit: string }[]
  detached: { edit: string; kind: Edit['kind']; why: string }[]
}

export function applied(
  cloud: Cloud,
  start: Instance[],
  edits: Edit[],
  boxOf: (points: number[]) => Placed,
): Applied {
  let all = start
  const names: Applied['names'] = new Map()
  const rejected: Applied['rejected'] = []
  const detached: Applied['detached'] = []
  const find = (a: Anchor) => {
    const near = (instance: Instance) => {
      if (a.made !== undefined && a.made !== makeup(instance)) return false
      const box = anchorOf({ ...instance, box: boxOf(instance.part.points) })
      const off = Math.hypot(...box.centre.map((v, k) => v - a.centre[k]))
      const size = Math.max(
        ...[...box.size]
          .sort((p, q) => p - q)
          .map((v, k) => Math.abs(v - [...a.size].sort((p, q) => p - q)[k])),
      )
      return (
        off <= limits.sameMetres + 0.1 * Math.max(...a.size) &&
        size <= limits.sameSize + 0.1 * Math.max(...a.size)
      )
    }
    const own = all.find((i) => i.id === a.id)
    if (own && near(own)) return own
    const others = all.filter((i) => i !== own && near(i))
    return others.length === 1 ? others[0] : null
  }
  for (const e of live(edits)) {
    const lost = () =>
      detached.push({
        edit: e.id,
        kind: e.kind,
        why: 'What it was made for is no longer there as it was: it was merged, split or undone since, or Kumo now finds something else at that place. The correction was kept but not applied.',
      })
    if (e.kind === 'merge') {
      const found = e.things.map(find)
      if (found.some((i) => !i)) {
        lost()
        continue
      }
      const [first, ...rest] = [...new Set(found as Instance[])]
      if (!rest.length) continue
      const whole: Instance = {
        id: first.id,
        from: [first, ...rest].flatMap((i) => i.from),
        part: { ...first.part, points: [first, ...rest].flatMap((i) => i.part.points) },
      }
      all = all.flatMap((i) => (i === first ? [whole] : rest.includes(i) ? [] : [i]))
      for (const { id } of rest) names.delete(id)
      continue
    }
    if (e.kind === 'undo') continue
    const own = find(e.thing)
    if (!own) {
      lost()
      continue
    }
    if (e.kind === 'name')
      names.set(own.id, { name: e.name, what: e.what, by: e.by, made: e.made, edit: e.id })
    if (e.kind === 'reject')
      rejected.push({ thing: own.id, recordingId: e.recordingId, other: e.other, seen: e.seen, edit: e.id })
    if (e.kind !== 'split') continue
    const [low, high] = halves(cloud, own.part.points, e.where)
    if (!low.length || !high.length) {
      lost()
      continue
    }
    const piece = (points: number[], letter: string): Instance => ({
      id: `${own.id}${letter}`,
      from: own.from,
      part: { ...own.part, from: 'cluster', points },
    })
    all = all.flatMap((i) => (i === own ? [piece(low, 'a'), piece(high, 'b')] : [i]))
    names.delete(own.id)
  }
  return { all, names, rejected, detached }
}

export function lostRejections(
  rejected: Applied['rejected'],
  recordingId: string,
  edits: Edit[],
): Applied['detached'] {
  const made = new Map<string, string | null>()
  const stands = ({ id, made: as }: Anchor) => {
    const now = made.get(id)
    return now !== null && (as === undefined || as === (now ?? (/\d[ab]+$/.test(id) ? null : '1')))
  }
  for (const e of live(edits)) {
    if (e.kind === 'merge' && e.things.every(stands)) {
      const [first, ...rest] = e.things
      const count = e.things.reduce((sum, t) => sum + Number.parseInt(made.get(t.id) ?? t.made ?? '1', 10), 0)
      made.set(first.id, String(count))
      for (const { id } of rest) made.set(id, null)
    }
    if (e.kind === 'split' && stands(e.thing)) {
      const count = Number.parseInt(made.get(e.thing.id) ?? e.thing.made ?? '1', 10)
      const ending = /[ab]*$/.exec(e.thing.id)?.[0] ?? ''
      made.set(e.thing.id, null)
      for (const letter of ['a', 'b']) made.set(`${e.thing.id}${letter}`, `${count}${ending}${letter}`)
    }
  }
  return rejected.flatMap(({ recordingId: of, other, seen, edit }) => {
    if (of !== recordingId) return []
    const now = made.has(other) ? made.get(other) : /\d[ab]+$/.test(other) ? null : '1'
    if (now !== null && (seen?.made ?? '1') === now) return []
    return [
      {
        edit,
        kind: 'reject' as const,
        why: `The ${other} it was made for in the other scan has been merged, split or undone since, so this rejection no longer bars a match. Reject the new one if it is still wrong.`,
      },
    ]
  })
}

export function halves(cloud: Cloud, points: number[], where: Where) {
  const p = cloud.positions
  const second = (i: number) =>
    'height' in where
      ? p[3 * i + 1] >= where.height
      : [0, 1, 2].every((k) => p[3 * i + k] >= where.box[k] && p[3 * i + k] <= where.box[k + 3])
  return [points.filter((i) => !second(i)), points.filter(second)]
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== ''
const isTriple = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
const isAnchor = (v: unknown) => {
  const a = v as Anchor | null
  return !!a && isText(a.id) && isTriple(a.centre) && isTriple(a.size)
}

export function readNotes(value: unknown, recordingId: string): Notes {
  const damaged = (reason: string) =>
    new Refusal(
      'corrections_invalid',
      `The saved names and corrections for this room are damaged: ${reason} The file was left untouched. The scan is unaffected.`,
      'invalid',
    )
  const n = value as Notes | null
  if (typeof n !== 'object' || n === null || Array.isArray(n)) throw damaged('it does not hold a record.')
  if (typeof n.version === 'number' && n.version > 1)
    throw damaged('it was written by a newer Kumo. Update Kumo.')
  const r = n.recording
  if (n.version !== 1 || r?.recordingId !== recordingId || !isText(r.sha256) || !Number.isFinite(r.bytes))
    throw damaged('its version or recording is wrong.')
  if (!Array.isArray(n.edits) || n.edits.length > limits.edits)
    throw damaged('its list of corrections is wrong.')
  for (const e of n.edits) {
    const base =
      isText(e?.id) && isText(e.made) && Number.isFinite(Date.parse(e.made)) && authors.includes(e.by?.kind)
    const own =
      base &&
      ((e.kind === 'name' && isAnchor(e.thing) && isText(e.name)) ||
        (e.kind === 'merge' && Array.isArray(e.things) && e.things.length > 1 && e.things.every(isAnchor)) ||
        (e.kind === 'split' &&
          isAnchor(e.thing) &&
          ('height' in (e.where ?? {})
            ? Number.isFinite((e.where as { height: number }).height)
            : (e.where as { box?: number[] })?.box?.length === 6)) ||
        (e.kind === 'reject' &&
          isAnchor(e.thing) &&
          isText(e.recordingId) &&
          isText(e.other) &&
          (e.seen === undefined || isAnchor(e.seen))) ||
        (e.kind === 'undo' && isText(e.edit)))
    if (!own) throw damaged(`correction ${isText(e?.id) ? e.id : '?'} is incomplete.`)
  }
  return n
}

export function requireRoom(notes: Notes, added: number) {
  if (notes.edits.length + added > limits.edits)
    throw refuse(
      'too_many_corrections',
      `This room already holds ${notes.edits.length} corrections. The most is ${limits.edits}.`,
    )
}
