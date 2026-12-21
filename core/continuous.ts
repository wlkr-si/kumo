import { RecordingError, type Source, view } from './capture.ts'
import {
  McapError,
  type McapFile,
  type McapMessageRef,
  readMcap,
  readMessage,
  readMessageRecord,
} from './mcap.ts'
import {
  Mp4Error,
  type Movie,
  presentationOrder,
  readMovie,
  sampleDescription,
  type VideoTrack,
} from './mp4.ts'
import {
  decodeBytesField,
  decodeFields,
  decodeFixed32Field,
  decodeStringField,
  lastField,
  ProtobufError,
} from './protobuf.ts'
import { containerRefusal, decodableCodecs, median, sha256 } from './recording.ts'
import {
  heldFactor,
  Refusal,
  requestTime,
  selectTime,
  type Selection,
  span,
  type Timeline,
} from './select.ts'

export type Directory = { kind: 'directory'; entry: (name: string) => Promise<Source | null> }

export const captureStreams = [
  'image',
  'pose',
  'calibration',
  'tracking',
  'depth',
  'confidence',
  'mesh',
  'events',
] as const
export type CaptureStreamId = (typeof captureStreams)[number]
export const companionStreams = ['pose', 'calibration', 'tracking', 'depth', 'confidence'] as const
export type CompanionStreamId = (typeof companionStreams)[number]
type Sampling = 'continuous' | 'on_change' | 'at_stop' | 'event'

const streamFacts: Record<CaptureStreamId, { encoding: string; units: string; sampling: Sampling }> = {
  image: { encoding: 'avc1', units: 'pixels', sampling: 'continuous' },
  pose: {
    encoding: 'JSON 4×4 column-major',
    units: 'metres (translation), camera to world',
    sampling: 'continuous',
  },
  calibration: {
    encoding: 'JSON fx, fy, cx, cy, width, height',
    units: 'pixels at full image size',
    sampling: 'on_change',
  },
  tracking: { encoding: 'JSON state, reason', units: 'state', sampling: 'on_change' },
  depth: { encoding: 'Float32LE', units: 'metres', sampling: 'continuous' },
  confidence: { encoding: 'UInt8', units: 'level 0–2', sampling: 'continuous' },
  mesh: {
    encoding: 'Float32LE XYZ, UInt32LE triangles, UInt8 classes',
    units: 'metres',
    sampling: 'at_stop',
  },
  events: { encoding: 'JSON kind, stream, count, detail', units: 'events', sampling: 'event' },
}

type Sample = {
  captureNs: bigint
  ref: McapMessageRef | null
  movie?: { value: number; scale: number; exact: boolean; bytes: number }
}
type StreamIndex = {
  streamId: CaptureStreamId
  samples: Sample[]
  starts: number[]
  ends: number[]
  nominal: number
  observed: number
  file: string
  message: { encoding: string; schema: string; schemaEncoding: string } | null
}
type CaptureEventRecord = {
  index: number
  captureNs: bigint
  kind: string
  stream: string | null
  count: number
  detail: Record<string, string>
}

export type ContinuousStream = {
  streamId: CaptureStreamId
  file: string
  encoding: string
  message: StreamIndex['message']
  units: string
  sampling: Sampling
  timeBase: '1/1000000000'
  clock: 'host_uptime_ns'
  sampleCount: number
  interval: [number, number] | null
  intervalNs: [number, number] | null
  rate: { hz: number; stepNs: number } | null
  drops: { total: number; reasons: Record<string, number> }
  gaps: { afterSample: number; start: number; end: number }[]
  interruptions: number
  status: 'complete' | 'partial'
  width?: number
  height?: number
  unavailable?: string
}

type FileState = {
  name: string
  role: 'manifest' | 'video' | 'sensors' | 'recording'
  size: number
  status: 'complete' | 'partial'
  validBytes: number
  trailingBytes: number
}

export type ContinuousIndex = {
  layout: 'package' | 'mcap'
  origin: bigint | null
  videoFile: string | null
  video: { source: Source; track: VideoTrack } | null
  spanNs: [number, number] | null
  sensors: { source: Source; mcap: McapFile }
  streams: Map<CaptureStreamId, StreamIndex>
  events: CaptureEventRecord[]
}

export type OpenedContinuous = {
  recordingId: string
  format: 'KUMOC' | 'MCAP'
  version: 1
  status: 'complete' | 'partial'
  trailingBytes: number
  files: FileState[]
  capture: {
    source: string | null
    device: string | null
    created: string | null
    coordinates: string | null
    clock: string | null
    originNs: string | null
    originSource: OriginSource
  }
  end: { reason: string; time: number; captureNs: string } | null
  streams: ContinuousStream[]
  changes: {
    tracking: { sampleId: string; time: number; state: string; reason: string | null }[]
    thermal: { sampleId: string; time: number; state: string | null; previous: string | null }[]
    resets: EventSummary[]
    interruptions: EventSummary[]
    gaps: EventSummary[]
  }
  frameTimes: number[]
  span: [number, number] | null
  issues: RecordingError['issue'][]
  timeline: Timeline
  continuous: ContinuousIndex
}
type OriginSource = 'manifest' | 'sensors' | 'metadata' | 'first_image' | 'first_sample' | null
type EventSummary = {
  sampleId: string
  time: number
  stream: string | null
  count: number
  detail: Record<string, string>
}

const MCAP_MAGIC = [0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a]
const NS = 1_000_000_000
const utf8 = new TextDecoder('utf-8', { fatal: true })

export function isMcap(head: Uint8Array) {
  return head.length >= 8 && MCAP_MAGIC.every((b, i) => head[i] === b)
}

export function isDirectory(input: unknown): input is Directory {
  return typeof input === 'object' && input !== null && (input as Directory).kind === 'directory'
}

export function asDirectory(files: Record<string, Blob>): Directory {
  return {
    kind: 'directory',
    entry: async (name) => {
      const file = Object.hasOwn(files, name) ? files[name] : null
      if (!file) return null
      return {
        size: file.size,
        bytes: async (offset, length) =>
          new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
      }
    },
  }
}

function seconds(ns: number) {
  return ns / NS
}

function invalidManifest(message: string) {
  return new Refusal('invalid_manifest', message, 'invalid', { file: 'manifest.json' })
}

function mcapRefusal(e: McapError, file: string) {
  const details = { container: { code: e.code, category: e.category, offset: e.offset ?? null }, file }
  if (e.category === 'unsupported')
    return new Refusal('unsupported_container', e.message, 'unsupported', details)
  return new Refusal('invalid_container', `The MCAP file is invalid: ${e.message}`, 'invalid', details)
}

async function readAll(source: Source) {
  return source.size ? source.bytes(0, source.size) : new Uint8Array(0)
}

async function openMcap(source: Source, file: string) {
  try {
    return await readMcap(source)
  } catch (e) {
    if (e instanceof McapError) throw mcapRefusal(e, file)
    throw e
  }
}

async function metadataRecord(source: Source, mcap: McapFile, name: string) {
  const index = mcap.metadata.find((m) => m.name === name)
  if (!index) return null
  const bytes = await source.bytes(index.offset, index.length)
  const dv = view(bytes)
  let pos = 9
  const text = () => {
    const length = dv.getUint32(pos, true)
    pos += 4
    const value = utf8.decode(bytes.subarray(pos, pos + length))
    pos += length
    return value
  }
  try {
    if (bytes[0] !== 0x0c) throw new Error('not metadata')
    text()
    const length = dv.getUint32(pos, true)
    pos += 4
    const end = pos + length
    const values: Record<string, string> = {}
    while (pos < end) {
      const key = text()
      values[key] = text()
    }
    return values
  } catch {
    throw new Refusal('invalid_container', `The MCAP metadata record ${name} is damaged.`, 'invalid', {
      container: { code: 'invalid_record', category: 'invalid', offset: index.offset },
    })
  }
}

const digits = /^\d{1,20}$/

function exactNs(value: unknown, raw: string | null, label: string) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' && digits.test(value)) return BigInt(value)
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    if (raw && digits.test(raw)) return BigInt(raw)
    if (Number.isSafeInteger(value)) return BigInt(value)
  }
  throw invalidManifest(`${label} must be a whole number of nanoseconds.`)
}

function topLevelNumber(text: string, key: string) {
  let depth = 0
  let found: string | null = null
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const name = text.slice(i + 1, j)
      i = j + 1
      if (depth === 1 && name === key) {
        const match = /^\s*:\s*(\d+)\s*[,}]/.exec(text.slice(i))
        found = match ? match[1] : null
      }
      continue
    }
    if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') depth--
    i++
  }
  return found
}

export function plainName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    !/[/\\]/.test(name) &&
    Array.from(name).every((c) => c.charCodeAt(0) > 31 && c.charCodeAt(0) !== 127) &&
    name !== '.' &&
    name !== '..'
  )
}

type Manifest = {
  status: 'recording' | 'complete' | 'complete_no_video'
  source: string
  device: string
  created: string
  coordinates: string
  clock: string
  origin: bigint | null
  endTime: bigint | null
  reason: string | null
  video: {
    file: string
    codec: string
    timescale: number
    width: number | null
    height: number | null
    frames: number | null
  } | null
  sensors: { file: string; streams: string[] }
  counts: Record<string, number> | null
}

async function readManifest(source: Source): Promise<Manifest> {
  if (source.size > 1 << 20) throw invalidManifest('manifest.json is larger than 1 MiB.')
  let text: string
  let m: Record<string, unknown>
  try {
    text = utf8.decode(await readAll(source))
    m = JSON.parse(text)
  } catch {
    throw invalidManifest('manifest.json is not valid UTF-8 JSON. Copy the complete package again.')
  }
  if (!m || typeof m !== 'object' || Array.isArray(m))
    throw invalidManifest('manifest.json is not an object.')
  if (m.format !== 'kumo.continuous.package')
    throw invalidManifest('manifest.json does not describe a kumo.continuous.package recording.')
  if (m.version !== 1)
    throw new Refusal(
      'unsupported_version',
      `This package uses version ${String(m.version)}. Kumo reads version 1.`,
      'unsupported',
    )
  if (m.status !== 'recording' && m.status !== 'complete' && m.status !== 'complete_no_video')
    throw invalidManifest('manifest.json status must be recording, complete or complete_no_video.')
  for (const key of ['source', 'device', 'created', 'coordinates', 'clock'])
    if (typeof m[key] !== 'string') throw invalidManifest(`manifest.json ${key} must be a string.`)
  if (m.clock !== 'host_uptime_ns') throw invalidManifest('manifest.json clock must be host_uptime_ns.')
  const video = (m.video ?? null) as Record<string, unknown> | null
  const sensors = m.sensors as Record<string, unknown> | null
  if (video === null && m.status === 'complete')
    throw invalidManifest('manifest.json must describe the video when status is complete.')
  if (
    video !== null &&
    (typeof video !== 'object' || !plainName(video.file) || typeof video.codec !== 'string')
  )
    throw invalidManifest('manifest.json video must name a file in the package and its codec.')
  if (video !== null && (!Number.isSafeInteger(video.timescale) || (video.timescale as number) <= 0))
    throw invalidManifest('manifest.json video timescale must be a positive whole number.')
  if (
    !sensors ||
    typeof sensors !== 'object' ||
    !plainName(sensors.file) ||
    !Array.isArray(sensors.streams) ||
    !sensors.streams.every((s) => typeof s === 'string')
  )
    throw invalidManifest('manifest.json sensors must name a file in the package and its streams.')
  const size = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null)
  const counts =
    m.counts && typeof m.counts === 'object' && !Array.isArray(m.counts)
      ? Object.fromEntries(
          Object.entries(m.counts as Record<string, unknown>).filter(([, v]) => Number.isSafeInteger(v)),
        )
      : null
  return {
    status: m.status,
    source: m.source as string,
    device: m.device as string,
    created: m.created as string,
    coordinates: m.coordinates as string,
    clock: m.clock as string,
    origin: exactNs(m.originNs, topLevelNumber(text, 'originNs'), 'originNs'),
    endTime: exactNs(m.endTimeNs, topLevelNumber(text, 'endTimeNs'), 'endTimeNs'),
    reason: typeof m.reason === 'string' ? m.reason : null,
    video: video && {
      file: video.file as string,
      codec: video.codec as string,
      timescale: video.timescale as number,
      width: size(video.width),
      height: size(video.height),
      frames:
        Number.isSafeInteger(video.frames) && (video.frames as number) >= 0 ? (video.frames as number) : null,
    },
    sensors: { file: sensors.file, streams: sensors.streams as string[] },
    counts: counts as Record<string, number> | null,
  }
}

function settle(index: StreamIndex, step: number) {
  index.nominal = streamFacts[index.streamId].sampling === 'continuous' ? index.observed || step : 0
  index.ends = index.starts.map((t, i) => index.starts[i + 1] ?? t + Math.max(index.nominal, 1))
}

function sensorIndex(streamId: CaptureStreamId, mcap: McapFile, origin: bigint, file: string): StreamIndex {
  const channel = [...mcap.channels.values()].find((c) => c.topic === streamId)
  const refs = channel ? (mcap.messages.get(channel.id)?.toArray() ?? []) : []
  const schema = channel ? mcap.schemas.get(channel.schemaId) : undefined
  const samples = refs.map((ref) => ({ captureNs: ref.logTime, ref }))
  const starts = samples.map((s) => Number(s.captureNs - origin))
  const observed = median(starts.slice(1).map((t, i) => t - starts[i]))
  return {
    streamId,
    samples,
    starts,
    ends: [],
    nominal: observed,
    observed,
    file,
    message: channel
      ? {
          encoding: channel.messageEncoding,
          schema: schema?.name ?? '',
          schemaEncoding: schema?.encoding ?? '',
        }
      : null,
  }
}

type ImageIndexEntry = { sample: number; ptsTicks: number; timescale: number; captureNs: bigint }

async function readImageIndex(source: Source, mcap: McapFile, issues: RecordingError['issue'][]) {
  const entries = new Map<number, ImageIndexEntry>()
  const channel = [...mcap.channels.values()].find((c) => c.topic === 'image')
  const list = channel ? mcap.messages.get(channel.id) : undefined
  if (!list) return null
  let invalid = 0
  const repeated = new Set<number>()
  for (const ref of list) {
    const value = await messageJson(source, mcap, ref, 'image index')
    const sample = value.sample
    const ptsTicks = value.pts_ticks
    const timescale = value.timescale
    const timeNs = value.time_ns
    if (
      !Number.isSafeInteger(sample) ||
      (sample as number) < 0 ||
      !Number.isSafeInteger(ptsTicks) ||
      !Number.isSafeInteger(timescale) ||
      (timescale as number) <= 0 ||
      (typeof timeNs === 'number' && Number.isSafeInteger(timeNs) && BigInt(timeNs) !== ref.logTime)
    ) {
      invalid++
      continue
    }
    if (repeated.has(sample as number) || entries.has(sample as number)) {
      invalid += entries.delete(sample as number) ? 2 : 1
      repeated.add(sample as number)
      continue
    }
    entries.set(sample as number, {
      sample: sample as number,
      ptsTicks: ptsTicks as number,
      timescale: timescale as number,
      captureNs: ref.logTime,
    })
  }
  if (invalid)
    issues.push({
      kind: 'invalid',
      code: 'index_mismatch',
      message: `${invalid} image index entries are malformed, repeated or disagree with their capture time. Those samples use the movie time.`,
    })
  return entries
}

function movieNs(ticks: number, scale: number) {
  const numerator = BigInt(ticks) * BigInt(NS)
  const divisor = BigInt(scale)
  return (2n * numerator + divisor) / (2n * divisor)
}

function videoIndex(
  track: VideoTrack | null,
  origin: bigint,
  file: string,
  entries: Map<number, ImageIndexEntry> | null,
  issues: RecordingError['issue'][],
): StreamIndex {
  const presented = track ? presentationOrder(track) : []
  const scale = track?.timescale ?? NS
  const fromMovie = (ticks: number) => origin + movieNs(ticks, scale)
  const movieExact = !entries && scale === NS
  let mismatched = 0
  const samples: Sample[] = presented.map((s) => {
    const entry = entries?.get(s.index)
    if (entry && entry.ptsTicks === s.presentationTime && entry.timescale === scale)
      return {
        captureNs: entry.captureNs,
        ref: null,
        movie: { value: s.presentationTime, scale, bytes: s.size, exact: true },
      }
    if (entry) mismatched++
    return {
      captureNs: fromMovie(s.presentationTime),
      ref: null,
      movie: { value: s.presentationTime, scale, bytes: s.size, exact: movieExact },
    }
  })
  if (samples.some((s, i) => i > 0 && s.captureNs < samples[i - 1].captureNs)) {
    issues.push({
      kind: 'invalid',
      code: 'index_mismatch',
      message: 'The image index puts video samples out of order. Every sample uses the movie time.',
    })
    for (const [i, s] of samples.entries()) {
      s.captureNs = fromMovie(presented[i].presentationTime)
      if (s.movie) s.movie.exact = movieExact
    }
  }
  const starts = samples.map((s) => Number(s.captureNs - origin))
  if (mismatched)
    issues.push({
      kind: 'invalid',
      code: 'index_mismatch',
      message: `${mismatched} video samples disagree with their image index entry. Their capture times come from the movie.`,
    })
  const inexact = samples.filter((s) => !s.movie?.exact).length
  if (inexact)
    issues.push({
      kind: 'missing',
      code: 'inexact_video_time',
      message: `${inexact} video samples have no usable image index entry${entries ? '' : ' because the package has no image index'}. Their capture times come from the movie at 1/${scale} s, within ${Math.ceil(NS / scale / 2)} ns, so they never share a capture timestamp with depth or pose.`,
    })
  if (entries) {
    const extra = [...entries.keys()].filter((key) => key >= presented.length).length
    if (extra)
      issues.push({
        kind: 'missing',
        code: 'index_without_video',
        message: `The image index lists ${extra} samples that the movie does not contain. They cannot be shown.`,
      })
  }
  const nominal =
    starts.length === 1
      ? Number(movieNs(presented[0].duration, scale))
      : median(starts.slice(1).map((t, i) => t - starts[i]))
  return {
    streamId: 'image',
    samples,
    starts,
    ends: [],
    nominal,
    observed: nominal,
    file,
    message: null,
  }
}

function streamGaps(index: StreamIndex) {
  const { starts, ends, nominal } = index
  const gaps: ContinuousStream['gaps'] = []
  for (let i = 0; i + 1 < starts.length; i++) {
    const end = Math.min(ends[i], starts[i + 1])
    const covered = end - starts[i] > heldFactor * nominal ? Math.min(end, starts[i] + nominal) : end
    if (covered < starts[i + 1])
      gaps.push({ afterSample: i, start: seconds(covered), end: seconds(starts[i + 1]) })
  }
  return gaps
}

async function messageJson(source: Source, mcap: McapFile, ref: McapMessageRef, streamId: string) {
  let value: unknown
  try {
    value = JSON.parse(utf8.decode(await readMessage(source, mcap, ref)))
  } catch (e) {
    if (e instanceof McapError) throw mcapRefusal(e, 'sensors')
    throw new RecordingError('invalid_sample', `A ${streamId} message is not valid UTF-8 JSON.`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new RecordingError('invalid_sample', `A ${streamId} message is not a JSON object.`)
  return value as Record<string, unknown>
}

async function readEvents(source: Source, mcap: McapFile, index: StreamIndex) {
  const events: CaptureEventRecord[] = []
  for (const [i, sample] of index.samples.entries()) {
    if (!sample.ref) continue
    const value = await messageJson(source, mcap, sample.ref, 'events')
    const detail =
      value.detail && typeof value.detail === 'object' && !Array.isArray(value.detail)
        ? Object.fromEntries(
            Object.entries(value.detail as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : {}
    const count = value.count ?? 0
    if (!Number.isSafeInteger(count) || (count as number) < 0)
      throw new RecordingError(
        'invalid_sample',
        `Event ${i} has count ${String(count)}. Event counts must be whole numbers of zero or more.`,
      )
    events.push({
      index: i,
      captureNs: sample.captureNs,
      kind: typeof value.kind === 'string' ? value.kind : 'unknown',
      stream: typeof value.stream === 'string' ? value.stream : null,
      count: count as number,
      detail,
    })
  }
  return events
}

const missingMessages: Partial<Record<CaptureStreamId, string>> = {
  image: 'No complete video samples.',
  pose: 'No camera pose samples.',
  calibration: 'No camera calibration samples.',
  tracking: 'No tracking state samples.',
  depth: 'No depth samples.',
  confidence: 'No confidence samples.',
  mesh: 'No mesh sections. The recording may have stopped before the final mesh was written.',
}

type Parts = {
  layout: 'package' | 'mcap'
  identity: unknown[]
  capture: OpenedContinuous['capture']
  origin: bigint | null
  files: FileState[]
  sensors: { source: Source; mcap: McapFile; file: string }
  image: StreamIndex | null
  video?: ContinuousIndex['video']
  imageInfo: { width?: number; height?: number; decodable: boolean; codec: string; indexOnly?: boolean }
  finished: boolean
  issues: RecordingError['issue'][]
  manifest: Manifest | null
}

const consistencyCodes = new Set([
  'count_mismatch',
  'end_mismatch',
  'index_mismatch',
  'inconsistent_status',
  'inexact_video_time',
  'index_without_video',
])

function sensorSpan(streams: Map<CaptureStreamId, StreamIndex>): [number, number] | null {
  let first = Number.POSITIVE_INFINITY
  let last = Number.NEGATIVE_INFINITY
  for (const id of companionStreams) {
    const index = streams.get(id) as StreamIndex
    const n = index.starts.length
    if (!n) continue
    first = Math.min(first, index.starts[0])
    last = Math.max(last, index.ends[n - 1])
  }
  return Number.isFinite(first) ? [first, last] : null
}

async function assemble(parts: Parts): Promise<OpenedContinuous> {
  const { layout, origin, sensors, issues } = parts
  const base = origin ?? 0n
  const streams = new Map<CaptureStreamId, StreamIndex>()
  const known = new Set<string>(captureStreams)
  for (const channel of sensors.mcap.channels.values())
    if (!known.has(channel.topic))
      issues.push({
        kind: 'unsupported',
        code: 'unknown_stream',
        message: `Ignored the unknown stream ${channel.topic}.`,
      })
  const eventIndex = sensorIndex('events', sensors.mcap, base, sensors.file)
  const events = await readEvents(sensors.source, sensors.mcap, eventIndex)
  const endEvents = events.filter((e) => e.kind === 'end')
  const endEvent = endEvents[0] ?? null
  const image = parts.image ?? sensorIndex('image', sensors.mcap, base, sensors.file)
  streams.set('image', image)
  for (const id of captureStreams)
    if (id !== 'image' && id !== 'events') streams.set(id, sensorIndex(id, sensors.mcap, base, sensors.file))
  streams.set('events', eventIndex)
  const step =
    (['image', 'depth', 'pose', 'confidence'] as const)
      .map((id) => (streams.get(id) as StreamIndex).observed)
      .find((n) => n > 0) ?? 0
  for (const index of streams.values()) settle(index, step)
  const identity = await sha256(JSON.stringify(parts.identity))
  const recordingId = `${layout === 'package' ? 'kumoc' : 'mcap'}-${identity}`
  const sampleId = (streamId: string, i: number) => `${recordingId}/${streamId}/${i}`
  const eventTime = (e: CaptureEventRecord) => seconds(Number(e.captureNs - base))
  if (endEvents.length > 1)
    issues.push({
      kind: 'invalid',
      code: 'extra_end',
      message: `The recording has ${endEvents.length} end events. Kumo uses the first, at ${eventTime(endEvents[0])} s, and ignores ${endEvents
        .slice(1)
        .map((e) => sampleId('events', e.index))
        .join(', ')}.`,
    })
  if (endEvent) {
    const differ: string[] = []
    for (const [key, value] of Object.entries(endEvent.detail)) {
      if (!key.startsWith('count_')) continue
      const id = key.slice(6) as CaptureStreamId
      const read = streams.get(id)?.samples.length
      if (read !== undefined && String(read) !== value)
        differ.push(`end event ${key} claims ${value}, read ${read}`)
    }
    if (differ.length)
      issues.push({
        kind: 'invalid',
        code: 'count_mismatch',
        message: `The recorded counts differ from the samples read: ${differ.join('; ')}.`,
      })
  }
  const imageCount = image.starts.length
  if (imageCount) {
    const lastImage = image.starts[imageCount - 1]
    let lastSample = lastImage
    for (const id of ['pose', 'depth', 'confidence', 'calibration'] as const)
      lastSample = Math.max(lastSample, streams.get(id)?.starts.at(-1) ?? lastImage)
    const end = lastSample + Math.max(image.nominal, 1)
    image.ends[imageCount - 1] = end
    const overflow = [endEvent?.detail.reason, parts.manifest?.reason].some((reason) =>
      /^timeline[ _]?overflow$/i.test(reason ?? ''),
    )
    if (overflow || (image.nominal > 0 && lastSample - lastImage > heldFactor * image.nominal))
      issues.push({
        kind: 'missing',
        code: 'video_ended_early',
        message: overflow
          ? `The video stopped at ${seconds(lastImage)} s due to timeline overflow.`
          : `The video stops at ${seconds(lastImage)} s but sensor samples continue to ${seconds(lastSample)} s. Later times select the last image with a gap.`,
      })
  }
  const manifest = parts.manifest
  if (manifest && manifest.status !== 'recording') {
    const counted = new Map<string, number>()
    if (manifest.counts) for (const [id, n] of Object.entries(manifest.counts)) counted.set(id, n)
    if (manifest.video && manifest.video.frames !== null && manifest.status === 'complete')
      counted.set('video.frames', manifest.video.frames)
    const sensorImages = [...sensors.mcap.channels.values()].find((c) => c.topic === 'image')
    if (layout === 'package' && sensorImages)
      counted.set('sensor image index', sensors.mcap.messages.get(sensorImages.id)?.length ?? 0)
    const differ: string[] = []
    for (const [name, n] of counted) {
      const id = name === 'video.frames' || name === 'sensor image index' ? 'image' : name
      const read = streams.get(id as CaptureStreamId)?.samples.length
      if (read !== undefined && read !== n) differ.push(`${name} claims ${n}, read ${read}`)
    }
    if (differ.length)
      issues.push({
        kind: 'invalid',
        code: 'count_mismatch',
        message: `The recorded counts differ from the samples read: ${differ.join('; ')}.`,
      })
    if (endEvent && manifest.endTime !== null && manifest.endTime !== endEvent.captureNs)
      issues.push({
        kind: 'invalid',
        code: 'end_mismatch',
        message: 'The manifest end time differs from the end event.',
      })
    if (endEvent && manifest.reason !== null && manifest.reason !== (endEvent.detail.reason ?? null))
      issues.push({
        kind: 'invalid',
        code: 'end_mismatch',
        message: 'The manifest end reason differs from the end event.',
      })
  }
  const unfinished = parts.files.filter((f) => f.status === 'partial')
  const conflicted = issues.some((i) => consistencyCodes.has(i.code))
  const complete = parts.finished && !unfinished.length && endEvent !== null && !conflicted
  const status = complete ? 'complete' : 'partial'
  if (!endEvent)
    issues.push({
      kind: 'missing',
      code: 'missing_end',
      message: 'No end event. Recovered complete samples from every stream.',
    })
  for (const f of unfinished)
    issues.push({
      kind: 'missing',
      code: 'unfinished_file',
      message:
        f.role === 'manifest'
          ? 'manifest.json still says recording, so the writer did not finish.'
          : `${f.name} was not finished by the writer. Kumo read its complete samples.`,
    })
  const tracking: OpenedContinuous['changes']['tracking'] = []
  const trackingIndex = streams.get('tracking') as StreamIndex
  for (const [i, sample] of trackingIndex.samples.entries()) {
    if (!sample.ref) continue
    const value = await messageJson(sensors.source, sensors.mcap, sample.ref, 'tracking')
    tracking.push({
      sampleId: sampleId('tracking', i),
      time: seconds(trackingIndex.starts[i]),
      state: typeof value.state === 'string' ? value.state : 'unknown',
      reason: typeof value.reason === 'string' ? value.reason : null,
    })
  }
  const summary = (e: CaptureEventRecord): EventSummary => ({
    sampleId: sampleId('events', e.index),
    time: eventTime(e),
    stream: e.stream,
    count: e.count,
    detail: e.detail,
  })
  const ofKind = (kind: string) => events.filter((e) => e.kind === kind).map(summary)
  const described: ContinuousStream[] = captureStreams.map((id) => {
    const index = streams.get(id) as StreamIndex
    const facts = streamFacts[id]
    const n = index.starts.length
    const drops: ContinuousStream['drops'] = { total: 0, reasons: {} }
    for (const e of events)
      if (e.kind === 'drop' && e.stream === id) {
        const reason = e.detail.reason ?? 'unknown'
        drops.total += e.count
        drops.reasons[reason] = (drops.reasons[reason] ?? 0) + e.count
      }
    const continuous = facts.sampling === 'continuous'
    const stream: ContinuousStream = {
      streamId: id,
      file: index.file,
      encoding:
        id === 'image'
          ? parts.imageInfo.indexOnly
            ? 'JSON image index'
            : layout === 'mcap'
              ? 'h264 Annex B'
              : parts.imageInfo.codec
          : facts.encoding,
      message: index.message,
      units: facts.units,
      sampling: facts.sampling,
      timeBase: '1/1000000000',
      clock: 'host_uptime_ns',
      sampleCount: n,
      interval: n ? [seconds(index.starts[0]), seconds(index.starts[n - 1])] : null,
      intervalNs: n ? [index.starts[0], index.starts[n - 1]] : null,
      rate:
        continuous && index.observed > 0
          ? { hz: Math.round((NS / index.observed) * 1000) / 1000, stepNs: index.observed }
          : null,
      drops,
      gaps: continuous ? streamGaps(index) : [],
      interruptions: events
        .filter((e) => e.kind === 'interruption' && (e.stream === null || e.stream === id))
        .reduce((sum, e) => sum + Math.max(1, e.count), 0),
      status,
    }
    if (id === 'image') {
      if (parts.imageInfo.width) stream.width = parts.imageInfo.width
      if (parts.imageInfo.height) stream.height = parts.imageInfo.height
      if (!n) stream.unavailable = 'missing_image'
      else if (parts.imageInfo.indexOnly) stream.unavailable = 'missing_video'
      else if (layout === 'mcap' && !parts.imageInfo.decodable) stream.unavailable = 'mcap_image_unsupported'
      else if (!parts.imageInfo.decodable) stream.unavailable = 'unsupported_codec'
    }
    if (!n && id !== 'events') {
      const message = missingMessages[id]
      if (message) issues.push({ kind: 'missing', code: `missing_${id}`, message })
    }
    return stream
  })
  issues.push(
    {
      kind: 'missing',
      code: 'missing_wall_clock',
      message: 'Sample times are host uptime nanoseconds. created is wall-clock metadata, not an alignment.',
    },
    {
      kind: 'missing',
      code: 'unknown_clock_alignment',
      message: 'No verified alignment to another recording.',
    },
  )
  const timeline: Timeline = {
    recordingId,
    streamId: 'image',
    starts: image.starts,
    ends: image.ends,
    nominal: image.nominal,
    scale: NS,
  }
  const spanNs: [number, number] | null = image.starts.length
    ? [image.starts[0], image.ends[image.ends.length - 1]]
    : sensorSpan(streams)
  return {
    recordingId,
    format: layout === 'package' ? 'KUMOC' : 'MCAP',
    version: 1,
    status,
    trailingBytes: parts.files.reduce((sum, f) => sum + f.trailingBytes, 0),
    files: parts.files,
    capture: parts.capture,
    end: endEvent
      ? {
          reason: endEvent.detail.reason ?? 'unknown',
          time: eventTime(endEvent),
          captureNs: String(endEvent.captureNs),
        }
      : null,
    streams: described,
    changes: {
      tracking,
      thermal: events
        .filter((e) => e.kind === 'thermal')
        .map((e) => ({
          sampleId: sampleId('events', e.index),
          time: eventTime(e),
          state: e.detail.state ?? null,
          previous: e.detail.previous ?? null,
        })),
      resets: ofKind('reset'),
      interruptions: ofKind('interruption'),
      gaps: ofKind('gap'),
    },
    frameTimes: image.starts.map(seconds),
    span: image.starts.length ? span(timeline) : spanNs && [seconds(spanNs[0]), seconds(spanNs[1])],
    issues,
    timeline,
    continuous: {
      layout,
      origin,
      video: parts.video ?? null,
      videoFile: layout === 'package' && image.starts.length ? image.file : null,
      spanNs,
      sensors: { source: sensors.source, mcap: sensors.mcap },
      streams,
      events,
    },
  }
}

function mcapFileState(name: string, role: FileState['role'], source: Source, mcap: McapFile): FileState {
  return {
    name,
    role,
    size: source.size,
    status: mcap.status,
    validBytes: mcap.validBytes,
    trailingBytes: mcap.trailingBytes,
  }
}

function mcapIssues(mcap: McapFile, file: string): RecordingError['issue'][] {
  return mcap.issues
    .filter((issue) => mcap.trailingBytes > 0 || !issue.message.startsWith('Missing DataEnd record at byte'))
    .map((issue) => ({
      kind: 'missing',
      code: 'truncated_chunk',
      message: `${file}: ${issue.message} Kumo read every complete chunk before it.`,
    }))
}

function earliestSample(mcap: McapFile) {
  const known = new Set<string>(captureStreams)
  let first: bigint | null = null
  for (const channel of mcap.channels.values()) {
    if (!known.has(channel.topic)) continue
    const list = mcap.messages.get(channel.id)
    if (list?.length && (first === null || list.logTime(0) < first)) first = list.logTime(0)
  }
  return first
}

function inferredOrigin(origin: bigint, from: 'first_image' | 'first_sample'): RecordingError['issue'] {
  return {
    kind: 'missing',
    code: 'origin_inferred',
    message: `No recorded origin. Times count from the ${from === 'first_image' ? 'first image' : 'first sample'} at capture time ${origin} ns.`,
  }
}

export async function openPackage(directory: Directory): Promise<OpenedContinuous> {
  const manifestSource = await directory.entry('manifest.json')
  if (!manifestSource)
    throw new Refusal(
      'missing_manifest',
      'This folder is not a Kumo recording package. It has no manifest.json. Choose a NAME.kumoc folder, a .mcap recording, a KUMO/1 scan or an MP4 or MOV video.',
      'invalid',
    )
  const manifest = await readManifest(manifestSource)
  const noVideo = manifest.status === 'complete_no_video'
  const videoFile = manifest.video?.file ?? null
  const videoSource = videoFile ? await directory.entry(videoFile) : null
  const sensorSource = await directory.entry(manifest.sensors.file)
  const missingMember = (name: string) =>
    new Refusal(
      'missing_package_file',
      `The package has no ${name}. Copy the complete NAME.kumoc folder again.`,
      'missing',
      { file: name },
    )
  if (videoFile && !videoSource && manifest.status === 'complete') throw missingMember(videoFile)
  if (!sensorSource) throw missingMember(manifest.sensors.file)
  const sensors = await openMcap(sensorSource, manifest.sensors.file)
  const originMeta = await metadataRecord(sensorSource, sensors, 'kumo.origin')
  const issues: RecordingError['issue'][] = []
  const sensorOrigin =
    originMeta?.origin_ns && digits.test(originMeta.origin_ns) ? BigInt(originMeta.origin_ns) : null
  if (manifest.origin !== null && sensorOrigin !== null && manifest.origin !== sensorOrigin)
    issues.push({
      kind: 'invalid',
      code: 'origin_mismatch',
      message: 'The manifest origin differs from the sensor file origin. Times use the manifest origin.',
    })
  let movie: Movie | null = null
  if (videoFile && videoSource && videoSource.size > 0) {
    try {
      movie = await readMovie(videoSource)
    } catch (e) {
      if (e instanceof Mp4Error) {
        const refusal = containerRefusal(e)
        throw new Refusal(refusal.issue.code, refusal.issue.message, refusal.issue.kind, {
          ...refusal.details,
          file: videoFile,
        })
      }
      throw e
    }
  }
  const track = movie?.videoTracks[0] ?? null
  if (movie && !track)
    throw new Refusal('no_video_track', 'The package video has no video track.', 'missing', {
      file: videoFile,
    })
  const hasImages = !!track && presentationOrder(track).length > 0
  let origin = manifest.origin ?? sensorOrigin
  let originSource: OriginSource =
    manifest.origin !== null ? 'manifest' : sensorOrigin !== null ? 'sensors' : null
  if (origin === null && hasImages)
    throw new Refusal(
      'missing_origin',
      'The package has video samples but no origin time, so capture times cannot be recovered.',
      'missing',
    )
  if (origin === null) {
    origin = earliestSample(sensors)
    if (origin !== null) {
      originSource = 'first_sample'
      issues.push(inferredOrigin(origin, 'first_sample'))
    }
  }
  const entries = await readImageIndex(sensorSource, sensors, issues)
  const image = videoIndex(track, origin ?? 0n, videoFile ?? 'video.mp4', entries, issues)
  const indexChannel = [...sensors.channels.values()].find((c) => c.topic === 'image')
  if (indexChannel) {
    const schema = sensors.schemas.get(indexChannel.schemaId)
    image.message = {
      encoding: indexChannel.messageEncoding,
      schema: schema?.name ?? '',
      schemaEncoding: schema?.encoding ?? '',
    }
  }
  if (image.starts.length && image.starts[0] !== 0)
    issues.push({
      kind: 'invalid',
      code: 'origin_mismatch',
      message: 'The first video sample is not at the recorded origin.',
    })
  if (movie?.partial)
    issues.push({
      kind: 'missing',
      code: 'truncated_fragment',
      message: `${videoFile} ends inside a fragment. Recovered complete samples and ignored ${movie.trailingBytes} trailing bytes.`,
    })
  issues.push(...mcapIssues(sensors, manifest.sensors.file))
  if (manifest.status !== 'recording' && sensors.status === 'partial')
    issues.push({
      kind: 'invalid',
      code: 'inconsistent_status',
      message: 'The manifest says the capture finished but the sensor file was not finished.',
    })
  const codecs = track
    ? [...new Set(track.descriptions.map((d) => d.codec))]
    : [manifest.video?.codec ?? 'avc1']
  const files: FileState[] = [
    {
      name: 'manifest.json',
      role: 'manifest',
      size: manifestSource.size,
      status: manifest.status === 'recording' ? 'partial' : 'complete',
      validBytes: manifestSource.size,
      trailingBytes: 0,
    },
  ]
  if (videoFile && videoSource)
    files.push({
      name: videoFile,
      role: 'video',
      size: videoSource.size,
      status: movie ? (movie.partial ? 'partial' : 'complete') : noVideo ? 'complete' : 'partial',
      validBytes: videoSource.size - (movie?.trailingBytes ?? 0),
      trailingBytes: movie?.trailingBytes ?? 0,
    })
  files.push(mcapFileState(manifest.sensors.file, 'sensors', sensorSource, sensors))
  return assemble({
    layout: 'package',
    identity: [
      'kumo.continuous.package',
      1,
      manifest.source,
      manifest.device,
      manifest.created,
      manifest.coordinates,
      manifest.clock,
      origin === null ? null : String(origin),
      manifest.video?.codec ?? null,
      manifest.video?.timescale ?? null,
      manifest.sensors.streams,
    ],
    capture: {
      source: manifest.source,
      device: manifest.device,
      created: manifest.created,
      coordinates: manifest.coordinates,
      clock: manifest.clock,
      originNs: origin === null ? null : String(origin),
      originSource,
    },
    origin,
    files,
    sensors: { source: sensorSource, mcap: sensors, file: manifest.sensors.file },
    image,
    video: track && videoSource ? { source: videoSource, track } : null,
    imageInfo: {
      width: track?.width ?? manifest.video?.width ?? undefined,
      height: track?.height ?? manifest.video?.height ?? undefined,
      decodable: codecs.every((c) => decodableCodecs.includes(c)),
      codec: codecs.join(','),
    },
    finished: manifest.status !== 'recording',
    issues,
    manifest,
  })
}

export async function openMcapRecording(source: Source): Promise<OpenedContinuous> {
  const mcap = await openMcap(source, 'mcap')
  const capture = await metadataRecord(source, mcap, 'kumo.capture')
  if (!capture)
    throw new Refusal(
      'unsupported_recording',
      'This MCAP file has no kumo.capture metadata, so it is not a Kumo continuous recording.',
      'unsupported',
    )
  if (capture.version !== '1')
    throw new Refusal(
      'unsupported_version',
      `This MCAP recording uses version ${capture.version ?? 'none'}. Kumo reads version 1.`,
      'unsupported',
    )
  if (capture.clock !== 'host_uptime_ns')
    throw new Refusal(
      'invalid_metadata',
      'The kumo.capture clock must be host_uptime_ns, so these sample times cannot be read.',
      'invalid',
    )
  const originMeta = await metadataRecord(source, mcap, 'kumo.origin')
  const issues: RecordingError['issue'][] = []
  const channels = [...mcap.channels.values()].sort((a, b) => a.id - b.id)
  const imageChannel = channels.find((c) => c.topic === 'image')
  const imageRefs = imageChannel ? mcap.messages.get(imageChannel.id) : undefined
  const metaOrigin =
    originMeta?.origin_ns && digits.test(originMeta.origin_ns) ? BigInt(originMeta.origin_ns) : null
  const firstImage = imageRefs?.length ? imageRefs.logTime(0) : null
  if (metaOrigin !== null && firstImage !== null && metaOrigin !== firstImage)
    issues.push({
      kind: 'invalid',
      code: 'origin_mismatch',
      message: 'The first image is not at the recorded origin. Times use the recorded origin.',
    })
  let origin = metaOrigin
  let originSource: OriginSource = metaOrigin !== null ? 'metadata' : null
  if (origin === null && firstImage !== null) {
    origin = firstImage
    originSource = 'first_image'
    issues.push(inferredOrigin(origin, 'first_image'))
  }
  if (origin === null) {
    origin = earliestSample(mcap)
    if (origin !== null) {
      originSource = 'first_sample'
      issues.push(inferredOrigin(origin, 'first_sample'))
    }
  }
  issues.push(...mcapIssues(mcap, 'The MCAP file'))
  const sorted = (record: Record<string, string> | null) =>
    record ? Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : null
  const width = Number(originMeta?.video_width)
  const height = Number(originMeta?.video_height)
  return assemble({
    layout: 'mcap',
    identity: [
      'MCAP',
      mcap.header.profile,
      mcap.header.library,
      sorted(capture),
      sorted(originMeta),
      channels.map((c) => {
        const schema = mcap.schemas.get(c.schemaId)
        return [
          c.id,
          c.topic,
          c.messageEncoding,
          schema?.name ?? '',
          schema?.encoding ?? '',
          sorted(c.metadata),
        ]
      }),
    ],
    capture: {
      source: capture.source ?? null,
      device: capture.device ?? null,
      created: capture.created ?? null,
      coordinates: capture.coordinates ?? null,
      clock: capture.clock ?? null,
      originNs: origin === null ? null : String(origin),
      originSource,
    },
    origin,
    files: [mcapFileState('mcap', 'recording', source, mcap)],
    sensors: { source, mcap, file: 'mcap' },
    image: null,
    imageInfo: {
      width: Number.isSafeInteger(width) && width > 0 ? width : undefined,
      height: Number.isSafeInteger(height) && height > 0 ? height : undefined,
      decodable:
        imageChannel?.messageEncoding === 'protobuf' &&
        mcap.schemas.get(imageChannel.schemaId)?.name === 'foxglove.CompressedVideo' &&
        (imageChannel.metadata.codec ?? 'h264') === 'h264',
      codec: imageChannel?.metadata.codec ?? 'h264',
      indexOnly: imageChannel ? mcap.schemas.get(imageChannel.schemaId)?.name === 'kumo.ImageIndex' : false,
    },
    finished: mcap.status === 'complete',
    issues,
    manifest: null,
  })
}

function isIdr(unit: Uint8Array) {
  for (let i = 2; i + 1 < unit.length; i++) {
    if (unit[i] !== 1 || unit[i - 1] || unit[i - 2]) continue
    const type = unit[i + 1] & 31
    if (type === 1 || type === 5) return type === 5
  }
  throw new RecordingError('invalid_sample', 'The image has no Annex B H.264 picture.')
}

function avcReader(bytes: Uint8Array, lengthBytes: number, offset = 0) {
  const invalid = () =>
    new Refusal('decode_failed', 'Invalid H.264 NAL unit in the package movie.', 'invalid')
  function byte() {
    if (offset >= bytes.length) throw invalid()
    return bytes[offset++]
  }
  function nal() {
    let size = 0
    for (let i = 0; i < lengthBytes; i++) size = size * 256 + byte()
    if (!size || size > bytes.length - offset) throw invalid()
    const start = offset
    offset += size
    return bytes.subarray(start, offset)
  }
  return { byte, nal, more: () => offset < bytes.length }
}

function parameterSets(config: Uint8Array) {
  const reader = avcReader(config, 2, 5)
  const sets: Uint8Array[] = []
  for (const type of [7, 8]) {
    const count = reader.byte() & (type === 7 ? 31 : 255)
    if (!count) throw new Refusal('decode_failed', 'Missing H.264 parameter sets.', 'invalid')
    for (let i = 0; i < count; i++) {
      const set = reader.nal()
      if ((set[0] & 31) !== type)
        throw new Refusal('decode_failed', 'Invalid H.264 parameter set.', 'invalid')
      sets.push(set)
    }
  }
  return sets
}

function annexBUnit(nals: Uint8Array[]) {
  const unit = new Uint8Array(nals.reduce((n, nal) => n + 4 + nal.length, 0))
  let offset = 0
  for (const nal of nals) {
    unit[offset + 3] = 1
    unit.set(nal, offset + 4)
    offset += 4 + nal.length
  }
  return unit
}

async function movieFrames({ source, track }: NonNullable<ContinuousIndex['video']>, index: number) {
  const target = presentationOrder(track)[index]
  const { avcC } = sampleDescription(track, target)
  if (!avcC || avcC.length < 7 || avcC[0] !== 1 || (avcC[4] & 3) === 2)
    throw new Refusal('decode_failed', 'Invalid H.264 configuration in the package movie.', 'invalid')
  const lengthBytes = (avcC[4] & 3) + 1
  const units: Uint8Array[] = []
  for (let i = target.index; i >= 0; i--) {
    const sample = track.samples[i]
    if (sample.descriptionIndex !== target.descriptionIndex) break
    const bytes = await source.bytes(sample.offset, sample.size)
    const reader = avcReader(bytes, lengthBytes)
    const nals: Uint8Array[] = []
    while (reader.more()) nals.push(reader.nal())
    const picture = nals.find((nal) => [1, 5].includes(nal[0] & 31))
    if (!picture || bytes.length !== sample.size)
      throw new Refusal('decode_failed', 'Incomplete H.264 picture in the package movie.', 'invalid')
    const idr = (picture[0] & 31) === 5
    if (idr) nals.unshift(...parameterSets(avcC))
    units.push(annexBUnit(nals))
    if (idr) return units.reverse()
  }
  throw new Refusal('missing_reference', 'No preceding H.264 keyframe was found for this image.', 'invalid')
}

export async function annexBFrames(opened: OpenedContinuous, index: number) {
  const { source, mcap } = opened.continuous.sensors
  const images = opened.continuous.streams.get('image')?.samples
  if (!images?.[index]) throw new RecordingError('frame_out_of_range', 'Frame out of range.')
  if (opened.continuous.video) return movieFrames(opened.continuous.video, index)
  const units: Uint8Array[] = []
  let nextSequence: number | null = null
  try {
    for (let i = index; i >= 0; i--) {
      const ref = images[i].ref
      if (!ref) throw new RecordingError('invalid_sample', 'The image has no MCAP message.')
      const record = await readMessageRecord(source, mcap, ref)
      if (i < index && (record.sequence === null || ((record.sequence + 1) >>> 0) !== nextSequence))
        throw new Refusal(
          'missing_reference',
          'The H.264 image sequence is interrupted. Choose an image at or after the next keyframe.',
          'invalid',
        )
      nextSequence = record.sequence
      const fields = decodeFields(record.data)
      const format = lastField(fields, 4)
      const data = lastField(fields, 3)
      if (!format || decodeStringField(format) !== 'h264' || !data)
        throw new RecordingError('invalid_sample', 'Expected a foxglove.CompressedVideo H.264 image.')
      const unit = decodeBytesField(data)
      units.push(new Uint8Array(unit))
      if (isIdr(unit)) return units.reverse()
    }
  } catch (e) {
    if (e instanceof McapError) throw mcapRefusal(e, 'mcap')
    if (e instanceof ProtobufError)
      throw new RecordingError('invalid_sample', 'The image is not a valid foxglove.CompressedVideo message.')
    throw e
  }
  throw new Refusal('missing_reference', 'No preceding H.264 keyframe was found for this image.', 'invalid')
}

export function imageMovieTime(opened: OpenedContinuous, index: number) {
  const image = opened.continuous.streams.get('image') as StreamIndex
  return image.samples[index]?.movie ?? null
}

export function imageCaptureNs(opened: OpenedContinuous, index: number) {
  const image = opened.continuous.streams.get('image') as StreamIndex
  return image.samples[index].captureNs
}

export type SensorSelection = {
  requested: number
  image: null
  reason: 'missing_image'
  ticks: { scale: number; requested: number }
}

export function selectSensorTime(opened: OpenedContinuous, time: number | string): SensorSelection {
  const { seconds: requested, units: t } = requestTime(time, NS)
  const range = opened.continuous.spanNs
  if (!range || t < range[0] || t >= range[1])
    throw new Refusal(
      'out_of_range',
      opened.span
        ? `Choose a time from ${opened.span[0]} s up to but not including ${opened.span[1]} s.`
        : 'This recording has no samples to select.',
      'request',
      { requested, available: opened.span },
    )
  return { requested, image: null, reason: 'missing_image', ticks: { scale: NS, requested: t } }
}

function exactSeconds(ns: number) {
  return `${ns}e-9`
}

export type CompanionSample = {
  streamId: CaptureStreamId
  sampleId: string | null
  index: number | null
  time: number | null
  captureNs: string | null
  offsetNs: number | null
  offsetBoundNs: number | null
  sameCapture: boolean
  interval: [number, number] | null
  gap: Selection['gap']
  reason: string | null
  value?: unknown
}

type Located =
  { index: number; interval: [number, number] | null; gap: Selection['gap'] } | { reason: string }

export type ImageRef = { captureNs: bigint; exact: boolean; boundNs: number; held: boolean }

export function imageAt(opened: OpenedContinuous, index: number, t: number): ImageRef {
  const image = opened.continuous.streams.get('image') as StreamIndex
  const movie = image.samples[index].movie
  const exact = movie ? movie.exact : true
  let held = false
  try {
    held = selectTime(opened.timeline, exactSeconds(t)).gap !== null
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
  }
  return {
    captureNs: image.samples[index].captureNs,
    exact,
    boundNs: exact || !movie ? 0 : Math.ceil(NS / movie.scale / 2),
    held,
  }
}

function locate(index: StreamIndex, recordingId: string, t: number, image: ImageRef | null): Located {
  const { starts } = index
  if (!starts.length) return { reason: 'no_samples' }
  if (t < starts[0]) return { reason: 'before_first_sample' }
  if (streamFacts[index.streamId].sampling !== 'continuous') {
    let i = starts.length - 1
    while (starts[i] > t) i--
    return { index: i, interval: null, gap: null }
  }
  const timeline: Timeline = {
    recordingId,
    streamId: index.streamId,
    starts,
    ends: index.ends,
    nominal: index.nominal,
    scale: NS,
  }
  let selection: Selection
  try {
    selection = selectTime(timeline, exactSeconds(t))
  } catch (e) {
    if (e instanceof Refusal && e.issue.code === 'out_of_range') return { reason: 'after_last_sample' }
    throw e
  }
  const i = selection.sample.index
  const shared = !!image?.exact && !image.held && index.samples[i].captureNs === image.captureNs
  return { index: i, interval: selection.interval, gap: shared ? null : selection.gap }
}

async function sampleValue(opened: OpenedContinuous, streamId: CaptureStreamId, sample: Sample) {
  if (!sample.ref) return undefined
  const { source, mcap } = opened.continuous.sensors
  if (streamId === 'pose' || streamId === 'calibration' || streamId === 'tracking' || streamId === 'events')
    return messageJson(source, mcap, sample.ref, streamId)
  if (streamId === 'depth' || streamId === 'confidence') {
    const image = await rawImage(opened, streamId, sample)
    return { width: image.width, height: image.height, encoding: image.encoding, step: image.step }
  }
  return undefined
}

export function companionAvailable(sample: CompanionSample) {
  return sample.index !== null && !sample.gap
}

export async function companionAt(
  opened: OpenedContinuous,
  streamId: CaptureStreamId,
  t: number,
  image: ImageRef | null,
  withValue = true,
): Promise<CompanionSample> {
  const index = opened.continuous.streams.get(streamId) as StreamIndex
  const empty = (reason: string): CompanionSample => ({
    streamId,
    sampleId: null,
    index: null,
    time: null,
    captureNs: null,
    offsetNs: null,
    offsetBoundNs: null,
    sameCapture: false,
    interval: null,
    gap: null,
    reason,
  })
  if (streamId === 'mesh') return empty('final_sections_at_stop')
  const found = locate(index, opened.recordingId, t, image)
  if ('reason' in found) return empty(found.reason)
  const i = found.index
  const sample = index.samples[i]
  const result: CompanionSample = {
    streamId,
    sampleId: `${opened.recordingId}/${streamId}/${i}`,
    index: i,
    time: seconds(index.starts[i]),
    captureNs: String(sample.captureNs),
    offsetNs: image === null ? null : Number(sample.captureNs - image.captureNs),
    offsetBoundNs: image === null ? null : image.boundNs,
    sameCapture: !!image?.exact && sample.captureNs === image.captureNs,
    interval: found.interval,
    gap: found.gap,
    reason: found.gap ? 'in_gap' : null,
  }
  if (withValue) {
    const value = await sampleValue(opened, streamId, sample)
    if (value !== undefined) result.value = value
  }
  return result
}

type RawImage = { width: number; height: number; encoding: string; step: number; data: Uint8Array }

async function rawImage(opened: OpenedContinuous, streamId: 'depth' | 'confidence', sample: Sample) {
  const { source, mcap } = opened.continuous.sensors
  if (!sample.ref) throw new RecordingError('invalid_sample', `The ${streamId} sample has no message.`)
  let image: RawImage
  try {
    const fields = decodeFields(await readMessage(source, mcap, sample.ref))
    const number = (n: number) => {
      const field = lastField(fields, n)
      return field ? decodeFixed32Field(field) : 0
    }
    const encoding = lastField(fields, 4)
    const data = lastField(fields, 6)
    image = {
      width: number(2),
      height: number(3),
      encoding: encoding ? decodeStringField(encoding) : '',
      step: number(5),
      data: data ? decodeBytesField(data) : new Uint8Array(0),
    }
  } catch (e) {
    if (e instanceof McapError) throw mcapRefusal(e, opened.continuous.layout === 'mcap' ? 'mcap' : 'sensors')
    if (e instanceof ProtobufError)
      throw new RecordingError('invalid_sample', `The ${streamId} message is not a valid foxglove.RawImage.`)
    throw e
  }
  const bytesPerPixel = streamId === 'depth' ? 4 : 1
  const expected = streamId === 'depth' ? '32FC1' : 'mono8'
  if (
    image.encoding !== expected ||
    image.width <= 0 ||
    image.height <= 0 ||
    image.step !== image.width * bytesPerPixel ||
    image.data.length !== image.step * image.height
  )
    throw new RecordingError(
      'invalid_sample',
      `The ${streamId} sample is not ${expected} with step width × ${bytesPerPixel} and height rows.`,
    )
  return image
}

export async function companionPayload(opened: OpenedContinuous, streamId: CompanionStreamId, index: number) {
  const stream = opened.continuous.streams.get(streamId) as StreamIndex
  const sample = stream.samples[index]
  if (streamId === 'depth' || streamId === 'confidence') {
    const image = await rawImage(opened, streamId, sample)
    return {
      bytes: image.data,
      file: {
        format: streamId === 'depth' ? 'Float32LE' : 'UInt8',
        width: image.width,
        height: image.height,
        step: image.step,
        units: streamId === 'depth' ? 'metres' : 'level 0–2 (0 low, 1 medium, 2 high)',
        order: 'rows top to bottom, native sensor orientation',
        bytes: image.data.length,
      },
    }
  }
  const { source, mcap } = opened.continuous.sensors
  if (!sample.ref) throw new RecordingError('invalid_sample', `The ${streamId} sample has no message.`)
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await readMessage(source, mcap, sample.ref))
  } catch (e) {
    if (e instanceof McapError) throw mcapRefusal(e, 'sensors')
    throw e
  }
  const value = await messageJson(source, mcap, sample.ref, streamId)
  return {
    bytes,
    file: { format: 'JSON', units: streamFacts[streamId].units, bytes: bytes.length, original: true },
    value,
  }
}

export async function continuousSamples(opened: OpenedContinuous, imageIndex: number | null, t: number) {
  const image = imageIndex === null ? null : imageAt(opened, imageIndex, t)
  const samples: CompanionSample[] = []
  for (const id of captureStreams) {
    if (id === 'image') continue
    samples.push(await companionAt(opened, id, t, image))
  }
  return samples
}

const available = { available: true } as const
const unavailable = (reason: string) => ({ available: false as const, reason })

export function continuousOperations(opened: OpenedContinuous, samples?: CompanionSample[]) {
  const count = (id: CaptureStreamId) => opened.streams.find((s) => s.streamId === id)?.sampleCount ?? 0
  const image = opened.streams.find((s) => s.streamId === 'image')
  const atTime = (id: CaptureStreamId) => {
    if (!count(id)) return unavailable(`missing_${id}`)
    if (!samples) return available
    const sample = samples.find((s) => s.streamId === id)
    return sample && companionAvailable(sample) ? available : unavailable(`missing_${id}`)
  }
  const metric = !count('depth')
    ? unavailable('missing_depth')
    : !count('calibration')
      ? unavailable('missing_intrinsics')
      : !count('pose')
        ? unavailable('missing_pose')
        : unavailable('unsupported_format')
  return {
    image: image?.unavailable ? unavailable(image.unavailable) : available,
    depthSample: atTime('depth'),
    pose: atTime('pose'),
    metricLength: metric,
    meshExport: count('mesh') ? unavailable('unsupported_format') : unavailable('missing_mesh'),
    pointCloud: metric,
  }
}

export async function describeContinuous(
  opened: OpenedContinuous,
  at?: { index: number | null; timeNs: number },
) {
  if (
    at &&
    at.index !== null &&
    (!Number.isInteger(at.index) || at.index < 0 || at.index >= opened.frameTimes.length)
  )
    throw new RecordingError('frame_out_of_range', 'Frame out of range.')
  const image =
    at && at.index !== null
      ? {
          streamId: 'image',
          sampleId: `${opened.recordingId}/image/${at.index}`,
          index: at.index,
          time: opened.frameTimes[at.index],
          captureNs: String(imageCaptureNs(opened, at.index)),
          captureExact: imageAt(opened, at.index, at.timeNs).exact,
          captureBoundNs: imageAt(opened, at.index, at.timeNs).boundNs,
          offsetNs: 0,
          sameCapture: true,
          reason: null,
        }
      : { streamId: 'image', sampleId: null, index: null, reason: 'missing_image' }
  const companions = at ? await continuousSamples(opened, at.index, at.timeNs) : null
  const { recordingId, format, version, status, trailingBytes, files, capture, end, streams, changes } =
    opened
  return {
    recordingId,
    format,
    version,
    status,
    trailingBytes,
    files,
    capture,
    end,
    streams,
    changes,
    frameTimes: opened.frameTimes,
    span: opened.span,
    issues: opened.issues,
    samples: companions ? [image, ...companions] : null,
    operations: continuousOperations(opened, companions ?? undefined),
  }
}

const refusalMessages: Record<string, string> = {
  unsupported_format:
    'Kumo does not measure, export geometry or extract frame bundles from continuous recordings yet. Use ./kumo companion RECORDING depth NEW_FILE --time S to read depth, and pose, calibration, tracking and confidence the same way.',
  missing_depth: 'This recording has no depth samples.',
  missing_mesh:
    'This recording has no mesh sections. The final mesh is written when a capture stops cleanly.',
  missing_intrinsics: 'This recording has no camera calibration.',
  missing_pose: 'This recording has no camera pose.',
}

export function continuousUnavailable(opened: OpenedContinuous, action: string) {
  const operations = continuousOperations(opened)
  const decision =
    action === 'mesh'
      ? operations.meshExport
      : action === 'extract'
        ? operations.depthSample.available
          ? unavailable('unsupported_format')
          : operations.depthSample
        : operations.metricLength
  const code = decision.available ? 'unsupported_format' : decision.reason
  return new Refusal(
    code,
    refusalMessages[code] ?? `This recording cannot be used for ${action} (${code}).`,
    code === 'unsupported_format' ? 'unsupported' : 'unavailable',
    { recordingId: opened.recordingId, format: opened.format, operations },
  )
}
