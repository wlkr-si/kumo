export type Source = { size: number; bytes: (offset: number, length: number) => Promise<Uint8Array> }
export type Info = {
  kind: 'info'
  source: 'synthetic' | 'arkit'
  device: string
  created: string
  hz: number
  coordinates: string
}
export type Frame = {
  kind: 'frame'
  time: number
  width: number
  height: number
  imageWidth: number
  imageHeight: number
  intrinsics: number[]
  pose: number[]
  jpegBytes: number
  offset: number
}
export type Mesh = { kind: 'mesh'; vertices: number; faces: number; pose: number[]; offset: number }
export type End = {
  kind: 'end'
  reason: string
  elapsed: number
  frames: number
  meshes: number
  skipped: number
}
export type Scan = {
  info: Info
  frames: Frame[]
  meshes: Mesh[]
  end?: End
  source: Source
  validBytes: number
  tailIssue?: RecordingError['issue']
}
export type XYZ = [number, number, number]
export const classes = ['unknown', 'wall', 'floor', 'ceiling', 'table', 'seat', 'window', 'door']

const decoder = new TextDecoder('utf-8', { fatal: true })
const count = (n: number, max: number) => Number.isSafeInteger(n) && n > 0 && n <= max
const numbers = (arr: number[], n: number) =>
  Array.isArray(arr) && arr.length === n && arr.every((v) => Number.isFinite(v) && Math.abs(v) < 1e7)
export function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}
export function asSource(file: Blob): Source {
  return {
    size: file.size,
    bytes: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
  }
}
export function view(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
}

export type IssueKind = 'missing' | 'invalid' | 'unsupported' | 'unavailable' | 'request'

export class RecordingError extends Error {
  readonly issue: { kind: IssueKind; code: string; message: string }

  constructor(code: string, message: string, kind: IssueKind = 'invalid', legacyMessage = message) {
    super(legacyMessage)
    this.issue = { kind, code, message }
  }
}

function requireRecord(value: unknown, code: string, message: string): asserts value {
  if (!value) throw new RecordingError(code, message)
}

function parseHeader(header: Uint8Array, offset: number) {
  try {
    return JSON.parse(decoder.decode(header))
  } catch {
    throw new RecordingError('invalid_header', `Invalid UTF-8 JSON header at byte ${offset}.`)
  }
}

function payloadBytes(row: Info | Frame | Mesh | End) {
  switch (row.kind) {
    case 'info':
    case 'end':
      return 0
    case 'frame':
      if (count(row.width, 4096) && count(row.height, 4096) && count(row.jpegBytes, 33554432))
        return row.width * row.height * 9 + row.jpegBytes
      break
    case 'mesh':
      if (count(row.vertices, 3e6) && count(row.faces, 4e6)) return row.vertices * 12 + row.faces * 13
      break
    default:
      throw new RecordingError('unsupported_record', 'Unsupported record type.')
  }
}

export async function readScan(source: Source): Promise<Scan> {
  const read = source.bytes
  requireRecord(
    source.size >= 7 && new TextDecoder().decode(await read(0, 7)) === 'KUMO/1\n',
    'invalid_magic',
    'Choose a Kumo v1 recording.',
  )
  let info: Info | undefined, end: End | undefined
  let tailIssue: Scan['tailIssue']
  const frames: Frame[] = [],
    meshes: Mesh[] = []
  let pos = 7
  while (pos + 8 <= source.size) {
    const prefix = await read(pos, Math.min(720, source.size - pos))
    const sizes = view(prefix)
    const a = sizes.getUint32(0, true),
      b = sizes.getUint32(4, true)
    requireRecord(count(a, 65536) && b <= 67108864, 'invalid_length', 'Invalid record length.')
    const offset = pos + 8 + a
    if (offset > source.size) break
    const incomplete = offset + b > source.size
    try {
      const header = a + 8 <= prefix.length ? prefix.subarray(8, 8 + a) : await read(pos + 8, a)
      const row = parseHeader(header, pos + 8)
      requireRecord(
        row && typeof row === 'object' && (info || row.kind === 'info'),
        'invalid_header',
        'Missing Kumo header.',
      )
      const expected = payloadBytes(row)
      if (incomplete && expected !== b)
        throw new RecordingError('invalid_record_length', `Invalid payload length at byte ${pos + 4}.`)
      switch (row.kind) {
        case 'info':
          requireRecord(
            !info &&
              !b &&
              (row.source === 'arkit' || row.source === 'synthetic') &&
              typeof row.created === 'string' &&
              typeof row.device === 'string' &&
              count(row.hz, 240),
            'invalid_info',
            'Invalid recording metadata.',
          )
          info = row
          break
        case 'frame': {
          const { imageWidth: iw, imageHeight: ih, intrinsics: k, time: t } = row
          requireRecord(
            expected === b &&
              count(iw, 16384) &&
              count(ih, 16384) &&
              numbers(k, 4) &&
              k[0] > 0 &&
              k[1] > 0 &&
              numbers(row.pose, 16) &&
              Number.isFinite(t) &&
              t >= 0 &&
              t > (frames.at(-1)?.time ?? -1),
            'invalid_frame',
            'Invalid depth frame.',
          )
          if (!incomplete) frames.push({ ...row, offset })
          break
        }
        case 'mesh':
          requireRecord(expected === b && numbers(row.pose, 16), 'invalid_mesh', 'Invalid mesh section.')
          if (!incomplete) meshes.push({ ...row, offset })
          break
        case 'end':
          requireRecord(
            !b &&
              row.frames === frames.length &&
              row.meshes === meshes.length &&
              typeof row.reason === 'string' &&
              Number.isFinite(row.elapsed) &&
              row.elapsed >= 0 &&
              offset === source.size,
            'invalid_end',
            'Incorrect recording totals.',
          )
          end = row
          break
      }
    } catch (error) {
      if (!incomplete || !(error instanceof RecordingError)) throw error
      tailIssue = error.issue
    }
    if (incomplete) break
    pos = offset + b
  }
  if (!info || (!frames.length && !meshes.length)) {
    const message = 'No recoverable samples in this file.'
    if (tailIssue) throw new RecordingError(tailIssue.code, tailIssue.message, tailIssue.kind, message)
    throw new RecordingError(info ? 'missing_samples' : 'missing_info', message, 'missing')
  }
  return { source, info, frames, meshes, end, validBytes: pos, tailIssue }
}

export function transform(m: number[], x: number, y: number, z: number): XYZ {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ]
}
export function unproject(f: Frame, x: number, y: number, d: number): XYZ {
  const [fx, fy, cx, cy] = f.intrinsics
  return transform(
    f.pose,
    (((x * f.imageWidth) / f.width - cx) * d) / fx,
    ((cy - (y * f.imageHeight) / f.height) * d) / fy,
    -d,
  )
}
export async function observations(scan: Scan, f: Frame, includeColour = true) {
  const pixels = f.width * f.height
  const length = pixels * (includeColour ? 9 : 5)
  const data = await scan.source.bytes(f.offset, length)
  requireValue(data.length === length, 'Incomplete depth data.')
  return {
    depth: view(data.subarray(0, pixels * 4)),
    confidence: data.subarray(4 * pixels, 5 * pixels),
    rgba: data.subarray(5 * pixels),
  }
}

export async function frameColours(scan: Scan, frame: Frame, step: number) {
  const pixels = frame.width * frame.height
  const rgba = await scan.source.bytes(frame.offset + 5 * pixels, 4 * pixels)
  requireValue(rgba.length === 4 * pixels, 'Incomplete camera colour data.')
  if (step === 1) return rgba
  const width = Math.floor(frame.width / step)
  const height = Math.floor(frame.height / step)
  const result = new Uint8Array(4 * width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const first = 4 * step * (y * frame.width + x)
      for (let k = 0; k < 4; k++) result[4 * (y * width + x) + k] = rgba[first + k]
    }
  return result
}

export function relativePhotoSize(scan: Scan, n: number) {
  const around = scan.frames
    .slice(Math.max(0, n - 6), n + 7)
    .map((f) => f.jpegBytes)
    .sort((a, b) => a - b)
  return scan.frames[n].jpegBytes / (around[around.length >> 1] || 1)
}

export async function photo(scan: Scan, f: Frame) {
  return scan.source.bytes(f.offset + 9 * f.width * f.height, f.jpegBytes)
}

export function metadata(scan: Scan) {
  const { source, info, frames, meshes, end } = scan
  let path = 0,
    gap = 0
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i],
      last = frames[i - 1]
    path += Math.hypot(...[12, 13, 14].map((j) => f.pose[j] - last.pose[j]))
    gap = Math.max(gap, f.time - last.time)
  }
  return {
    source: info.source,
    device: info.device,
    created: info.created,
    bytes: source.size,
    frames: frames.length,
    status: end?.reason ?? 'Partial',
    trailingBytes: source.size - scan.validBytes,
    nominalHz: info.hz,
    skipped: end?.skipped ?? null,
    seconds: end?.elapsed ?? frames.at(-1)?.time ?? 0,
    largestGapSeconds: +gap.toFixed(3),
    cameraTravelMetres: +path.toFixed(3),
    depth: frames.length ? [frames[0].width, frames[0].height] : null,
    image: frames.length ? [frames[0].imageWidth, frames[0].imageHeight] : null,
    sections: meshes.length,
    triangles: meshes.reduce((n, m) => n + m.faces, 0),
  }
}
