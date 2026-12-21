import { type Info, readScan, RecordingError, type Scan, type Source } from './capture.ts'
import {
  type Movie,
  Mp4Error,
  Mp4ErrorCodes,
  type PresentedVideoSample,
  presentationOrder,
  readMovie,
  type VideoTrack,
} from './mp4.ts'
import {
  type Directory,
  isDirectory,
  isMcap,
  openMcapRecording,
  openPackage,
  type OpenedContinuous,
} from './continuous.ts'
import { Refusal, span, type Timeline } from './select.ts'

export { RecordingError, Refusal }

const frameStreams = [
  ['image', 'JPEG', 'pixels'],
  ['depth', 'Float32LE', 'metres'],
  ['confidence', 'UInt8', 'level 0–2'],
  ['colour', 'sRGB RGBA8', 'pixels'],
  ['pose', 'JSON 4×4 column-major', 'metres (translation)'],
  ['intrinsics', 'JSON [fx, fy, cx, cy]', 'pixels'],
] as const

export const decodableCodecs = ['avc1', 'avc3']

export type StreamId = (typeof frameStreams)[number][0] | 'mesh'
export type Orientation = { rotation: number | null; width: number; height: number }
export type Stream = {
  streamId: StreamId
  encoding: string
  units: string
  timeBase: 'recording-seconds' | `1/${number}` | null
  sampleCount: number
  interval: [number, number] | null
  trackId?: number
  timescale?: number
  width?: number
  height?: number
  orientation?: Orientation
  durations?: { media: number | null; track: number | null; movie: number | null }
  unavailable?: string
}
export type Recording = {
  recordingId: string
  format: 'KUMO' | 'MP4' | 'MOV'
  version: number | null
  status: 'complete' | 'partial'
  trailingBytes: number
  streams: Stream[]
  frameTimes: number[]
  span: [number, number] | null
  issues: RecordingError['issue'][]
}
export type ScanIndex = Omit<Scan, 'source'>
export type VideoIndex = { movie: Movie; track: VideoTrack; presented: PresentedVideoSample[] }
export type OpenedScan = Recording & { format: 'KUMO'; index: ScanIndex; timeline: Timeline }
export type OpenedVideo = Recording & { format: 'MP4' | 'MOV'; video: VideoIndex; timeline: Timeline }
export type Opened = OpenedScan | OpenedVideo

export async function sha256(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function recordingId({ source, device, created, hz, coordinates }: Info) {
  return `kumo1-${await sha256(JSON.stringify(['KUMO/1', source, device, created, hz, coordinates]))}`
}

async function videoId(track: VideoTrack) {
  const config = track.avcC ?? track.hvcC
  const hex = config ? Array.from(config, (b) => b.toString(16).padStart(2, '0')).join('') : null
  const samples = track.samples.map((s) => [
    s.decodeTime,
    s.presentationTime,
    s.duration,
    s.size,
    s.sync ? 1 : 0,
  ])
  const fingerprint = JSON.stringify([
    'ISO-BMFF video',
    track.codec,
    track.timescale,
    track.width,
    track.height,
    track.rotation,
    track.edits,
    hex,
    samples,
  ])
  return `video-${await sha256(fingerprint)}`
}

async function openScan(source: Source): Promise<OpenedScan> {
  const { info, frames, meshes, end, validBytes, tailIssue } = await readScan(source)
  const frameTimes = frames.map((frame) => frame.time)
  const streams: Stream[] = frameStreams.map(([streamId, encoding, units]) => ({
    streamId,
    encoding,
    units,
    timeBase: 'recording-seconds',
    sampleCount: frames.length,
    interval: frames.length ? [frameTimes[0], frameTimes[frames.length - 1]] : null,
  }))
  streams.push({
    streamId: 'mesh',
    encoding: 'Float32LE XYZ, UInt32LE triangles, UInt8 classes',
    units: 'metres',
    timeBase: null,
    sampleCount: meshes.length,
    interval: null,
  })
  const issues: Recording['issues'] = []
  if (tailIssue) issues.push(tailIssue)
  else if (!end)
    issues.push({
      kind: 'missing',
      code: 'missing_end',
      message: 'Partial recording. Recovered complete records.',
    })
  if (!frames.length) issues.push({ kind: 'missing', code: 'missing_frames', message: 'No complete frames.' })
  if (!meshes.length) issues.push({ kind: 'missing', code: 'missing_mesh', message: 'No mesh sections.' })
  issues.push({
    kind: 'missing',
    code: 'unknown_clock_alignment',
    message: 'No verified alignment to another recording.',
  })
  const id = await recordingId(info)
  const nominal = 1 / info.hz
  const timeline: Timeline = {
    recordingId: id,
    streamId: 'image',
    starts: frameTimes,
    ends: frameTimes.map((t, i) => (i + 1 < frameTimes.length ? frameTimes[i + 1] : t + nominal)),
    nominal,
    scale: null,
  }
  return {
    recordingId: id,
    format: 'KUMO',
    version: 1,
    status: end ? 'complete' : 'partial',
    trailingBytes: source.size - validBytes,
    streams,
    frameTimes,
    span: span(timeline),
    issues,
    index: { info, frames, meshes, end, validBytes },
    timeline,
  }
}

const truncation = new Set<string>([
  Mp4ErrorCodes.TRUNCATED_BOX,
  Mp4ErrorCodes.TRUNCATED_MOOV,
  Mp4ErrorCodes.BOX_OVERRUN,
])

export function containerRefusal(e: Mp4Error) {
  const details = { container: { code: e.code, category: e.category, offset: e.offset ?? null } }
  if (truncation.has(e.code))
    return new Refusal(
      'truncated_container',
      `The video container ends early: ${e.message} Copy the complete original file again.`,
      'invalid',
      details,
    )
  if (e.code === Mp4ErrorCodes.MISSING_MOOV)
    return new Refusal(
      'truncated_container',
      'The video has no movie metadata. It may be cut short or still recording. Copy the complete original file again.',
      'invalid',
      details,
    )
  if (e.code === Mp4ErrorCodes.NO_VIDEO_TRACK)
    return new Refusal('no_video_track', 'This file has no video track.', 'missing', details)
  if (e.code === Mp4ErrorCodes.UNSUPPORTED_FRAGMENTED)
    return new Refusal(
      'unsupported_fragmented',
      `${e.message} Export a self-contained MP4 or MOV.`,
      'unsupported',
      details,
    )
  if (e.code === Mp4ErrorCodes.UNSUPPORTED_EDIT_LIST)
    return new Refusal(
      'unsupported_edit_list',
      `${e.message} Export the clip again without edits.`,
      'unsupported',
      details,
    )
  return new Refusal('invalid_container', `The video container is invalid: ${e.message}`, 'invalid', details)
}

export function median(values: number[]) {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b)
  return sorted.length ? sorted[sorted.length >> 1] : 0
}

const videoIssues: [string, string][] = [
  ['missing_depth', 'No depth. Add a scan of the same place to measure.'],
  ['missing_scale', 'No metric scale. Add a known length or a scan of the same place to measure.'],
  ['missing_pose', 'No camera pose.'],
  ['missing_intrinsics', 'No camera calibration.'],
  ['missing_mesh', 'No mesh.'],
  ['missing_wall_clock', 'No verified wall-clock time. Times count from the start of the clip.'],
  ['unknown_clock_alignment', 'No verified alignment to another recording.'],
]

async function openVideo(movie: Movie): Promise<OpenedVideo> {
  const track = movie.videoTracks[0]
  if (!track) throw new Refusal('no_video_track', 'This file has no video track.', 'missing')
  const presented = presentationOrder(track)
  if (!presented.length && !movie.partial)
    throw new Refusal('missing_samples', 'The video track presents no frames.', 'missing')
  const codecs = [...new Set(track.descriptions.map((d) => d.codec))]
  const decodable = codecs.every((c) => decodableCodecs.includes(c))
  const scale = track.timescale
  const starts = presented.map((s) => s.presentationTime)
  const ends = presented.map((s) => s.presentationTime + s.duration)
  const id = await videoId(track)
  const timeline: Timeline = {
    recordingId: id,
    streamId: 'image',
    starts,
    ends,
    nominal: median(presented.map((s) => s.duration)),
    scale,
  }
  const quarter = track.rotation === 90 || track.rotation === 270
  const issues: Recording['issues'] = []
  if (movie.extendedEdit)
    issues.push({
      kind: 'missing',
      code: 'incomplete_edit_list',
      message: 'The initial edit list ends before later movie fragments. Recovered their complete samples.',
    })
  if (movie.scanLimited)
    issues.push({
      kind: 'unsupported',
      code: 'box_scan_limit',
      message: `Too many non-media boxes. Stopped scanning and ignored ${movie.trailingBytes} trailing bytes.`,
    })
  else if (movie.partial && (!movie.extendedEdit || movie.trailingBytes))
    issues.push({
      kind: 'missing',
      code: 'truncated_fragment',
      message: `Partial movie. Recovered complete samples and ignored ${movie.trailingBytes} trailing bytes.`,
    })
  if (!decodable)
    issues.push({
      kind: 'unsupported',
      code: 'unsupported_codec',
      message: `This clip uses ${codecs.join(', ')}. Kumo decodes H.264 (avc1, avc3) only for now. Export the clip as H.264 to read its frames.`,
    })
  if (track.rotation === null)
    issues.push({
      kind: 'unsupported',
      code: 'unknown_orientation',
      message: 'The track transform is not a quarter turn. Display orientation is unknown.',
    })
  for (const [code, message] of videoIssues) issues.push({ kind: 'missing', code, message })
  const frameTimes = starts.map((t) => t / scale)
  return {
    recordingId: id,
    format: movie.format === 'mov' ? 'MOV' : 'MP4',
    version: null,
    status: movie.partial ? 'partial' : 'complete',
    trailingBytes: movie.trailingBytes,
    streams: [
      {
        streamId: 'image',
        encoding: codecs.join(','),
        units: 'pixels',
        timeBase: `1/${scale}`,
        sampleCount: presented.length,
        interval: frameTimes.length ? [frameTimes[0], frameTimes[frameTimes.length - 1]] : null,
        trackId: track.id,
        timescale: scale,
        width: track.width,
        height: track.height,
        orientation: {
          rotation: track.rotation,
          width: quarter ? track.height : track.width,
          height: quarter ? track.width : track.height,
        },
        durations: {
          media: track.mediaDurationSeconds,
          track: track.movieDurationSeconds,
          movie: movie.durationSeconds,
        },
        ...(decodable ? {} : { unavailable: 'unsupported_codec' }),
      },
    ],
    frameTimes,
    span: span(timeline),
    issues,
    video: { movie, track, presented },
    timeline,
  }
}

export async function openRecording(source: Source): Promise<OpenedScan>
export async function openRecording(source: Source, options: { video: true }): Promise<Opened>
export async function openRecording(
  source: Source | Directory,
  options: { video: true; continuous: true },
): Promise<Opened | OpenedContinuous>
export async function openRecording(
  input: Source | Directory,
  options?: { video: true; continuous?: true },
): Promise<Opened | OpenedContinuous> {
  if (isDirectory(input)) {
    if (!options?.continuous)
      throw new RecordingError('invalid_magic', 'Choose a KUMO/1 recording or an MP4 or MOV video.')
    return openPackage(input)
  }
  const source = input
  const head = source.size >= 7 ? new TextDecoder().decode(await source.bytes(0, 7)) : ''
  if (head === 'KUMO/1\n') return openScan(source)
  if (options?.continuous && source.size >= 8 && isMcap(await source.bytes(0, 8)))
    return openMcapRecording(source)
  const unknown = () =>
    options?.video
      ? Promise.reject(
          new RecordingError('invalid_magic', 'Choose a KUMO/1 recording or an MP4 or MOV video.'),
        )
      : openScan(source)
  let movie: Movie
  try {
    movie = await readMovie(source)
  } catch (e) {
    if (e instanceof Mp4Error && (e.code === Mp4ErrorCodes.NOT_MP4 || e.code === Mp4ErrorCodes.EMPTY_SOURCE))
      return unknown()
    if (e instanceof Mp4Error) throw containerRefusal(e)
    throw e
  }
  if (!options?.video)
    throw new Refusal(
      'video_not_supported_here',
      'This is an MP4 or MOV video. Read it with ./kumo describe or ./kumo frame. The viewer opens KUMO/1 recordings.',
      'unsupported',
    )
  return openVideo(movie)
}

export function sampleReference(recording: Recording, streamId: StreamId, index: number) {
  const stream = recording.streams.find((s) => s.streamId === streamId)
  if (!stream || !Number.isInteger(index) || index < 0 || index >= stream.sampleCount)
    throw new RecordingError('sample_out_of_range', 'Sample out of range.')
  const time = stream.timeBase ? recording.frameTimes[index] : null
  return {
    recordingId: recording.recordingId,
    streamId,
    index,
    time,
    sampleId: `${recording.recordingId}/${streamId}/${index}`,
  }
}

export function operationAvailability(recording: Recording, frame?: number) {
  if (frame !== undefined && (!Number.isInteger(frame) || frame < 0 || frame >= recording.frameTimes.length))
    throw new RecordingError('frame_out_of_range', 'Frame out of range.')
  const sample = (id: StreamId) =>
    recording.streams.find((s) => s.streamId === id && s.sampleCount > (id === 'mesh' ? 0 : (frame ?? 0)))
  const available = { available: true } as const
  const unavailable = (reason: string) => ({ available: false as const, reason })
  function requireStream(id: StreamId) {
    const stream = sample(id)
    if (!stream) return unavailable(`missing_${id}`)
    return stream.unavailable ? unavailable(stream.unavailable) : available
  }
  function metricSupport() {
    if (!recording.streams.some((s) => s.streamId === 'depth')) return unavailable('missing_metric_reference')
    const depth = sample('depth')
    if (!depth) return unavailable('missing_depth')
    if (depth.units !== 'metres') return unavailable('unknown_scale')
    if (!sample('intrinsics')) return unavailable('missing_intrinsics')
    if (!sample('pose')) return unavailable('missing_pose')
    return requireStream('confidence')
  }
  const metric = metricSupport()
  return {
    image: requireStream('image'),
    depthSample: requireStream('depth'),
    pose: requireStream('pose'),
    metricLength: metric,
    meshExport: requireStream('mesh'),
    pointCloud: metric.available ? requireStream('colour') : metric,
  }
}

const operationFor = {
  measure: 'metricLength',
  quality: 'metricLength',
  inspect: 'pointCloud',
  points: 'pointCloud',
  mesh: 'meshExport',
  extract: 'depthSample',
} as const
const unavailableMessages: Record<string, string> = {
  missing_metric_reference:
    'This clip has no depth or scale. Add a scan of the same place or a known length to measure.',
  missing_mesh: 'This clip has no mesh. Capture a KUMO scan of the place to export one.',
  missing_depth:
    'This clip has no depth or confidence to extract. Use ./kumo frame FILE NEW.png --time S to save an image.',
}

export function unavailableFor(recording: Recording, action: keyof typeof operationFor) {
  const operations = operationAvailability(recording)
  const decision = operations[operationFor[action]]
  const code = decision.available ? 'missing_metric_reference' : decision.reason
  return new Refusal(
    code,
    unavailableMessages[code] ?? `This clip cannot be used for ${action} (${code}).`,
    'unavailable',
    { recordingId: recording.recordingId, format: recording.format, operations },
  )
}

export function describeRecording(recording: Recording, frame?: number) {
  const operations = operationAvailability(recording, frame)
  const samples =
    frame === undefined
      ? null
      : recording.streams
          .filter((s) => s.timeBase && s.sampleCount > frame)
          .map((s) => sampleReference(recording, s.streamId, frame))
  const { recordingId, format, version, status, trailingBytes, streams, frameTimes, issues } = recording
  return {
    recordingId,
    format,
    version,
    status,
    trailingBytes,
    streams,
    frameTimes,
    span: recording.span,
    issues,
    samples,
    operations,
  }
}
