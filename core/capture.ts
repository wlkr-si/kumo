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

export async function readScan(source: Source): Promise<Scan> {
  const read = source.bytes
  requireValue(
    source.size >= 7 && decoder.decode(await read(0, 7)) === 'KUMO/1\n',
    'Choose a Kumo v1 recording.',
  )
  let info: Info | undefined, end: End | undefined
  const frames: Frame[] = [],
    meshes: Mesh[] = []
  let pos = 7
  while (pos + 8 <= source.size) {
    const prefix = await read(pos, Math.min(720, source.size - pos))
    const sizes = view(prefix)
    const a = sizes.getUint32(0, true),
      b = sizes.getUint32(4, true)
    requireValue(count(a, 65536) && b <= 67108864, 'Invalid record length.')
    const offset = pos + 8 + a
    if (offset + b > source.size) break
    const header = a + 8 <= prefix.length ? prefix.subarray(8, 8 + a) : await read(pos + 8, a)
    const row = JSON.parse(decoder.decode(header))
    requireValue(row && typeof row === 'object' && (info || row.kind === 'info'), 'Missing Kumo header.')
    switch (row.kind) {
      case 'info':
        requireValue(
          !info &&
            !b &&
            (row.source === 'arkit' || row.source === 'synthetic') &&
            typeof row.created === 'string' &&
            typeof row.device === 'string' &&
            count(row.hz, 240),
          'Invalid recording metadata.',
        )
        info = row
        break
      case 'frame': {
        const {
          width: w,
          height: h,
          imageWidth: iw,
          imageHeight: ih,
          intrinsics: k,
          jpegBytes: j,
          time: t,
        } = row
        requireValue(
          count(w, 4096) &&
            count(h, 4096) &&
            count(iw, 16384) &&
            count(ih, 16384) &&
            count(j, 33554432) &&
            w * h * 9 + j === b &&
            numbers(k, 4) &&
            k[0] > 0 &&
            k[1] > 0 &&
            numbers(row.pose, 16) &&
            Number.isFinite(t) &&
            t >= 0 &&
            t > (frames.at(-1)?.time ?? -1),
          'Invalid depth frame.',
        )
        frames.push({ ...row, offset })
        break
      }
      case 'mesh':
        requireValue(
          count(row.vertices, 3e6) &&
            count(row.faces, 4e6) &&
            numbers(row.pose, 16) &&
            row.vertices * 12 + row.faces * 13 === b,
          'Invalid mesh section.',
        )
        meshes.push({ ...row, offset })
        break
      case 'end':
        requireValue(
          !b &&
            row.frames === frames.length &&
            row.meshes === meshes.length &&
            typeof row.reason === 'string' &&
            Number.isFinite(row.elapsed) &&
            row.elapsed >= 0 &&
            offset === source.size,
          'Incorrect recording totals.',
        )
        end = row
        break
      default:
        throw new Error('Unsupported record type.')
    }
    pos = offset + b
  }
  requireValue(info && (frames.length || meshes.length), 'No recoverable samples in this file.')
  return { source, info, frames, meshes, end, validBytes: pos }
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
export async function observations(scan: Scan, f: Frame) {
  const pixels = f.width * f.height
  const data = await scan.source.bytes(f.offset, pixels * 9)
  requireValue(data.length === pixels * 9, 'Incomplete depth data.')
  return {
    depth: view(data.subarray(0, pixels * 4)),
    confidence: data.subarray(4 * pixels, 5 * pixels),
    rgba: data.subarray(5 * pixels),
  }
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
