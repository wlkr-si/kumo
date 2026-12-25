import type { XYZ } from './capture.ts'
import { type Author, authors, type Link, mapTime } from './places.ts'
import { Refusal } from './select.ts'

export const readingLimits = { rows: 20_000, bytes: 5_000_000, words: 200 }
export type Where = { thing?: string; point?: XYZ; recording?: string; second?: number }
export type Row = { row: number; time: string; value: number | string; unit: string | null; at: Where }
export type Clock = {
  id: string
  version: number
  replaces: string | null
  zone: string | null
  zero: string | null
  aheadSeconds: number | null
  withinSeconds: number | null
  by: Author
  evidence: string
  createdAt: string
}
export type Spot = {
  recordingId: string
  thing?: string
  point?: XYZ
  second?: number
  mapping: string | null
  placed: XYZ | null
}
export type ReadingSet = {
  version: 1
  kind: 'kumo-readings'
  id: string
  placeId: string
  source: string
  file: { name: string; format: 'csv' | 'json'; sha256: string; bytes: number }
  unit: string | null
  where: Where
  spots: Spot[]
  spotOf: number[]
  clock: Clock[]
  addedAt: string
  removedAt: string | null
}

const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)
const invalid = (message: string) => refuse('invalid_readings', message)

function cells(text: string) {
  const rows: string[][] = [[]]
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') cell += c
      else if (text[i + 1] === '"') {
        cell += '"'
        i++
      } else quoted = false
    } else if (c === '"' && !cell) quoted = true
    else if (c === ',' || c === '\n') {
      rows[rows.length - 1].push(cell.trim())
      cell = ''
      if (c === '\n') rows.push([])
    } else if (c !== '\r') cell += c
  }
  if (quoted) throw invalid('A quoted value is never closed.')
  rows[rows.length - 1].push(cell.trim())
  return rows.filter((row) => row.some(Boolean))
}

const known = ['time', 'value', 'unit', 'thing', 'x', 'y', 'z', 'point', 'recording', 'second']

const plain = (text: string) => text.replace(/[\s\p{C}]+/gu, ' ').trim()

function records(text: string, format: 'csv' | 'json'): Record<string, unknown>[] {
  if (format === 'csv') {
    const [head, ...rows] = cells(text.replace(/^\uFEFF/, ''))
    const names = head?.map((name) => name.toLowerCase()) ?? []
    const twice = names.find((name, i) => names.indexOf(name) !== i)
    if (twice !== undefined)
      throw invalid(`The first line names the column "${plain(twice)}" twice. Give each column its own name.`)
    if (!names.includes('time') || !names.includes('value'))
      throw invalid('The first line must name the columns, with at least time and value.')
    return rows.map((row, n) => {
      if (row.length !== names.length)
        throw invalid(
          `Line ${n + 2} has ${row.length} values and the first line names ${names.length} columns.`,
        )
      return Object.fromEntries(names.flatMap((name, i) => (row[i] === '' ? [] : [[name, row[i]]])))
    })
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw invalid('This is not valid JSON.')
  }
  const list = Array.isArray(value) ? value : (value as { readings?: unknown } | null)?.readings
  if (!Array.isArray(list) || !list.every((r) => r && typeof r === 'object' && !Array.isArray(r)))
    throw invalid('Give a JSON list of readings, or an object with a list called readings.')
  return list
}

const number = (value: unknown) =>
  typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN

function whereOf(r: Record<string, unknown>, row: number): Where {
  const point = Array.isArray(r.point)
    ? r.point
    : ['x', 'y', 'z'].some((k) => r[k] !== undefined)
      ? [r.x, r.y, r.z]
      : undefined
  const at = point?.map(number)
  if (at && (at.length !== 3 || !at.every((v) => Number.isFinite(v) && Math.abs(v) < 1e6)))
    throw invalid(`Reading ${row} needs x, y and z in metres for its point.`)
  const second = r.second === undefined ? undefined : number(r.second)
  if (second !== undefined && !(second >= 0))
    throw invalid(`Reading ${row} has a second that is not zero or more.`)
  for (const key of ['thing', 'recording'])
    if (r[key] !== undefined && typeof r[key] !== 'string')
      throw invalid(`Reading ${row} needs text for ${key}.`)
  return {
    ...(r.thing ? { thing: r.thing as string } : {}),
    ...(at ? { point: at as XYZ } : {}),
    ...(r.recording ? { recording: r.recording as string } : {}),
    ...(second === undefined ? {} : { second }),
  }
}

export function parseReadings(text: string, format: 'csv' | 'json', unit: string | null = null) {
  const all = records(text, format)
  if (!all.length) throw invalid('The file holds no readings.')
  if (all.length > readingLimits.rows)
    throw invalid(
      `The file holds ${all.length} readings. Split it into files of up to ${readingLimits.rows}.`,
    )
  const ignored = new Set<string>()
  const rows = all.map((r, n): Row => {
    const row = n + 1
    for (const key of Object.keys(r)) if (!known.includes(key)) ignored.add(key)
    const time = typeof r.time === 'number' ? String(r.time) : r.time
    if (typeof time !== 'string' || !timeOf(time))
      throw invalid(
        `Reading ${row} has no time Kumo can read. Use 2027-01-05T09:30:00-05:00, the same without its zone, or plain seconds.`,
      )
    const { value } = r
    const text = typeof value === 'boolean' ? String(value) : value
    if (
      (typeof text !== 'string' || !plain(text) || text.length > readingLimits.words) &&
      !Number.isFinite(text)
    )
      throw invalid(`Reading ${row} has no value.`)
    const measured = number(text)
    if (r.unit !== undefined && (typeof r.unit !== 'string' || r.unit.length > 40))
      throw invalid(`Reading ${row} needs a short text for its unit.`)
    return {
      row,
      time: time.trim(),
      value: Number.isFinite(measured) ? measured : plain(text as string),
      unit: plain((r.unit as string | undefined) ?? '') || unit,
      at: whereOf(r, row),
    }
  })
  return { rows, ignored: [...ignored] }
}

type Told = { kind: 'zoned' | 'local' | 'counted'; ms: number; spread: number }

function timeOf(text: string): Told | null {
  const wanted = text.trim()
  if (/^-?\d+(\.\d+)?$/.test(wanted)) return { kind: 'counted', ms: Number(wanted) * 1000, spread: 0 }
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2}(\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(wanted)
  if (!match) return null
  const [, day, minute, second = '', fraction, zone] = match
  const ms = Date.parse(`${day}T${minute}${second || ':00'}Z`)
  if (!Number.isFinite(ms) || !new Date(ms).toISOString().startsWith(day)) return null
  return {
    kind: zone ? 'zoned' : 'local',
    ms: ms - (zone ? zoneMs(zone) : 0),
    spread: fraction ? 0 : second ? 999 : 59_999,
  }
}

function zoneMs(zone: string) {
  if (zone === 'Z') return 0
  const [, sign, hours, minutes] = /^([+-])(\d{2}):?(\d{2})$/.exec(zone) as RegExpExecArray
  return (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000
}

export type ClockWanted = Pick<Clock, 'zone' | 'zero' | 'aheadSeconds' | 'withinSeconds' | 'by' | 'evidence'>

export function sayClock(clocks: Clock[], wanted: ClockWanted, id: string, now: string) {
  const { zone, zero, aheadSeconds, withinSeconds, by } = wanted
  const evidence = wanted.evidence.trim()
  if (zone !== null && zone !== 'Z' && !/^[+-](0\d|1[0-4]):[0-5]\d$/.test(zone))
    throw refuse(
      'invalid_time',
      'Give the zone as hours from UTC, such as -05:00 or Z. Kumo does not work out summer time.',
    )
  if (!evidence || evidence.length > 500)
    throw refuse('invalid_argument', 'Say what the clock rests on in up to 500 characters.')
  if (!authors.includes(by)) throw refuse('invalid_argument', `Choose who says so: ${authors.join(', ')}.`)
  if (withinSeconds !== null && !(withinSeconds >= 0))
    throw refuse('invalid_argument', 'An error is zero or more seconds. Leave it out when it is unknown.')
  if (aheadSeconds !== null && !Number.isFinite(aheadSeconds))
    throw refuse(
      'invalid_argument',
      'Give the seconds the sensor clock is ahead as a number, below zero when it is behind.',
    )
  const last = clocks.at(-1)
  const value = { zone, zero, aheadSeconds, withinSeconds, by, evidence }
  if (
    last &&
    JSON.stringify(value) ===
      JSON.stringify(Object.fromEntries(Object.keys(value).map((k) => [k, last[k as keyof Clock]])))
  )
    return { changed: false, clock: last }
  const version = (last?.version ?? 0) + 1
  const clock: Clock = {
    id: `${last ? last.id.split('@')[0] : id}@${version}`,
    version,
    replaces: last?.id ?? null,
    ...value,
    createdAt: now,
  }
  clocks.push(clock)
  return { changed: true, clock }
}

export type Moment =
  | { known: true; at: string; from: number; to: number; withinSeconds: number }
  | { known: false; reason: 'no_zone' | 'no_start' | 'no_offset' | 'no_error'; message: string }

export function momentOf(time: string, clocks: Clock[]): Moment {
  const told = timeOf(time) as Told
  const clock = clocks.at(-1)
  const unknown = (reason: 'no_zone' | 'no_start' | 'no_offset' | 'no_error', message: string) => ({
    known: false as const,
    reason,
    message: `Clock unknown. ${message}`,
  })
  if (told.kind === 'counted' && !clock?.zero)
    return unknown(
      'no_start',
      'The times count seconds from a start nobody stated. State it with ./kumo readings clock --zero TIME.',
    )
  if (told.kind === 'local' && !clock?.zone)
    return unknown(
      'no_zone',
      'The times have no zone, and Kumo does not guess one. State it with ./kumo readings clock --zone HOURS.',
    )
  if (!clock || clock.aheadSeconds === null)
    return unknown(
      'no_offset',
      "Nobody stated how the sensor's clock compares with the clock of this place. State it with ./kumo readings clock --ahead SECONDS --within SECONDS.",
    )
  if (clock.withinSeconds === null)
    return unknown(
      'no_error',
      'The offset of the sensor clock is stated without an error, so no order rests on it. Add --within SECONDS.',
    )
  const base =
    told.ms +
    (told.kind === 'counted' ? Date.parse(clock.zero as string) : 0) -
    (told.kind === 'local' ? zoneMs(clock.zone as string) : 0) -
    clock.aheadSeconds * 1000
  const error = clock.withinSeconds * 1000
  return {
    known: true,
    at: new Date(base).toISOString(),
    from: base - error,
    to: base + told.spread + error,
    withinSeconds: clock.withinSeconds,
  }
}

export type Window =
  { known: true; start: [number, number]; end: [number, number] } | { known: false; message: string }

export function windowOf(link: Link): Window {
  const { span } = link.recorded
  if (!span) return { known: false, message: 'This recording has no times.' }
  const [first, last] = [mapTime(link, span[0]), mapTime(link, Math.max(span[0], span[1] - 1e-6))]
  if (!first.known || !last.known)
    return {
      known: false,
      message: 'Nobody stated when this recording was made. State it with ./kumo places map-clock.',
    }
  if (first.uncertaintySeconds === null || last.uncertaintySeconds === null)
    return {
      known: false,
      message:
        'The clock of this recording is stated without an error. Add --within SECONDS with ./kumo places map-clock.',
    }
  const around = (at: string, within: number): [number, number] => [
    Date.parse(at) - within * 1000,
    Date.parse(at) + within * 1000,
  ]
  return {
    known: true,
    start: around(first.at, first.uncertaintySeconds),
    end: around(last.at, last.uncertaintySeconds),
  }
}

export const orders = ['before', 'during', 'after'] as const
export type Order = (typeof orders)[number]

export function ordersOf(moment: Moment, window: Window): Order[] {
  if (!moment.known || !window.known) return [...orders]
  return [
    ...(moment.from < window.start[1] ? (['before'] as const) : []),
    ...(moment.to >= window.start[0] && moment.from <= window.end[1] ? (['during'] as const) : []),
    ...(moment.to > window.end[0] ? (['after'] as const) : []),
  ]
}

const listed = (words: string[]) =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`

export function sayOrder(possible: Order[], moment: Moment, window: Window, name: string) {
  if (!moment.known) return `Before, during or after ${name}: ${moment.message}`
  if (!window.known) return `Before, during or after ${name}: ${window.message}`
  if (possible.length === 1)
    return possible[0] === 'during'
      ? `During ${name}.`
      : `${possible[0] === 'before' ? 'Before' : 'After'} ${name}.`
  return `${listed(possible).replace(/^./, (c) => c.toUpperCase())} ${name}. The clocks may be off by ${moment.withinSeconds} s and ${((window.start[1] - window.start[0]) / 2000).toFixed(0)} s, so the order cannot be decided.`
}

export function isReadingSet(value: unknown): value is ReadingSet {
  const s = value as ReadingSet | null
  const text = (v: unknown) => typeof v === 'string'
  return (
    !!s &&
    s.kind === 'kumo-readings' &&
    s.version === 1 &&
    [s.id, s.placeId, s.source, s.addedAt, s.file?.name, s.file?.sha256].every(text) &&
    Array.isArray(s.spots) &&
    Array.isArray(s.spotOf) &&
    s.spotOf.every((n) => n >= 0 && n < s.spots.length) &&
    Array.isArray(s.clock)
  )
}
