import { type Info, readScan, RecordingError, type Source } from './capture.ts'

export { RecordingError }

const frameStreams = [
  ['image', 'JPEG', 'pixels'],
  ['depth', 'Float32LE', 'metres'],
  ['confidence', 'UInt8', 'level 0–2'],
  ['colour', 'sRGB RGBA8', 'pixels'],
  ['pose', 'JSON 4×4 column-major', 'metres (translation)'],
  ['intrinsics', 'JSON [fx, fy, cx, cy]', 'pixels'],
] as const

export type StreamId = (typeof frameStreams)[number][0] | 'mesh'
export type Stream = {
  streamId: StreamId
  encoding: string
  units: string
  timeBase: 'recording-seconds' | null
  sampleCount: number
  interval: [number, number] | null
}
export type Recording = {
  recordingId: string
  format: string
  version: number
  status: 'complete' | 'partial'
  trailingBytes: number
  streams: Stream[]
  frameTimes: number[]
  issues: RecordingError['issue'][]
}

async function recordingId({ source, device, created, hz, coordinates }: Info) {
  const info = JSON.stringify(['KUMO/1', source, device, created, hz, coordinates])
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(info))
  const hex = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
  return `kumo1-${hex}`
}

export async function openRecording(source: Source) {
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
  const recording: Recording = {
    recordingId: await recordingId(info),
    format: 'KUMO',
    version: 1,
    status: end ? 'complete' : 'partial',
    trailingBytes: source.size - validBytes,
    streams,
    frameTimes,
    issues,
  }
  return { ...recording, index: { info, frames, meshes, end, validBytes } }
}

export function sampleReference(recording: Recording, streamId: StreamId, index: number) {
  const stream = recording.streams.find((s) => s.streamId === streamId)
  if (!stream || !Number.isInteger(index) || index < 0 || index >= stream.sampleCount)
    throw new RecordingError('sample_out_of_range', 'Sample out of range.')
  const time = stream.timeBase ? recording.frameTimes[index] : null
  return { recordingId: recording.recordingId, streamId, index, time }
}

export function operationAvailability(recording: Recording, frame?: number) {
  if (frame !== undefined && (!Number.isInteger(frame) || frame < 0 || frame >= recording.frameTimes.length))
    throw new RecordingError('frame_out_of_range', 'Frame out of range.')
  const sample = (id: StreamId) =>
    recording.streams.find((s) => s.streamId === id && s.sampleCount > (id === 'mesh' ? 0 : (frame ?? 0)))
  const available = { available: true } as const
  const unavailable = (reason: string) => ({ available: false as const, reason })
  const requireStream = (id: StreamId) => (sample(id) ? available : unavailable(`missing_${id}`))
  function metricSupport() {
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

export function describeRecording(recording: Recording, frame?: number) {
  const operations = operationAvailability(recording, frame)
  const samples =
    frame === undefined
      ? null
      : recording.streams
          .filter((s) => s.timeBase && s.sampleCount > frame)
          .map((s) => sampleReference(recording, s.streamId, frame))
  return { ...recording, samples, operations }
}
