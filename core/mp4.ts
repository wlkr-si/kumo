import { type Source, view } from './capture.ts'

export const Mp4ErrorCodes = {
  EMPTY_SOURCE: 'EMPTY_SOURCE',
  INVALID_SOURCE: 'INVALID_SOURCE',
  NOT_MP4: 'NOT_MP4',
  TRUNCATED_BOX: 'TRUNCATED_BOX',
  TRUNCATED_MOOV: 'TRUNCATED_MOOV',
  BOX_OVERRUN: 'BOX_OVERRUN',
  INVALID_BOX_SIZE: 'INVALID_BOX_SIZE',
  INVALID_BOX: 'INVALID_BOX',
  MISSING_MOOV: 'MISSING_MOOV',
  MISSING_MVHD: 'MISSING_MVHD',
  MISSING_TRACK_TABLE: 'MISSING_TRACK_TABLE',
  INCONSISTENT_TABLE_COUNTS: 'INCONSISTENT_TABLE_COUNTS',
  SAMPLE_OUT_OF_RANGE: 'SAMPLE_OUT_OF_RANGE',
  VALUE_OVERFLOW: 'VALUE_OVERFLOW',
  SIZE_LIMIT_EXCEEDED: 'SIZE_LIMIT_EXCEEDED',
  UNSUPPORTED_EDIT_LIST: 'UNSUPPORTED_EDIT_LIST',
  UNSUPPORTED_FRAGMENTED: 'UNSUPPORTED_FRAGMENTED',
  NO_VIDEO_TRACK: 'NO_VIDEO_TRACK',
  NO_SYNC_SAMPLE: 'NO_SYNC_SAMPLE',
  SAMPLE_NOT_FOUND: 'SAMPLE_NOT_FOUND',
} as const

export type Mp4ErrorCode = (typeof Mp4ErrorCodes)[keyof typeof Mp4ErrorCodes]
export type Mp4ErrorCategory = 'missing' | 'invalid' | 'limit' | 'unsupported'
export type MovieFormat = 'mp4' | 'mov'
export type RotationDegrees = 0 | 90 | 180 | 270

export type BrandInfo = {
  major: string
  minorVersion: number
  compatible: string[]
}

export type EditEntry = {
  segmentDuration: number
  mediaTime: number
  mediaRate: number
}

export type SampleDescription = {
  index: number
  codec: string
  width: number | null
  height: number | null
  avcC: Uint8Array | null
  hvcC: Uint8Array | null
}

export type VideoSample = {
  index: number
  descriptionIndex: number
  presented: boolean
  decodeTime: number
  presentationTime: number | null
  decodeSeconds: number
  presentationSeconds: number | null
  duration: number
  durationSeconds: number
  mediaDecodeTime: number
  mediaPresentationTime: number
  mediaDuration: number
  sync: boolean
  offset: number
  size: number
}

export type PresentedVideoSample = VideoSample & {
  presented: true
  presentationTime: number
  presentationSeconds: number
}

export type Track = {
  id: number
  handler: string
  codec: string | null
  width: number
  height: number
  avcC: Uint8Array | null
  hvcC: Uint8Array | null
  descriptions: SampleDescription[]
  mixedDescriptions: boolean
  timescale: number
  mediaDuration: number | null
  mediaDurationSeconds: number | null
  movieDuration: number | null
  movieDurationSeconds: number | null
  editOffset: number | null
  editOffsetSeconds: number | null
  edits: EditEntry[]
  rotation: RotationDegrees | null
  hasSyncTable: boolean
  hasCompositionOffsets: boolean
  samples: VideoSample[] | null
}

export type VideoTrack = Track & {
  handler: 'vide'
  samples: VideoSample[]
}

export type Movie = {
  format: MovieFormat
  brands: BrandInfo | null
  timescale: number
  duration: number | null
  durationSeconds: number | null
  fragmented: boolean
  trailingBytes: number
  partial: boolean
  scanLimited: boolean
  extendedEdit: boolean
  tracks: Track[]
  videoTracks: VideoTrack[]
}

export type DecodeRange = {
  syncIndex: number
  targetIndex: number
  presentationIndex: number
  target: VideoSample
  descriptionIndex: number
  description: SampleDescription
  mixedDescriptions: boolean
  samples: VideoSample[]
}

export class Mp4Error extends Error {
  readonly code: Mp4ErrorCode
  readonly category: Mp4ErrorCategory
  readonly offset: number | undefined

  constructor(code: Mp4ErrorCode, category: Mp4ErrorCategory, message: string, offset?: number) {
    super(message)
    this.name = 'Mp4Error'
    this.code = code
    this.category = category
    this.offset = offset
  }
}

type BoxHeader = {
  type: string
  offset: number
  size: number
  dataOffset: number
  dataSize: number
  toEOF: boolean
  end: number
}

type SttsEntry = { count: number; delta: number }
type CttsEntry = { count: number; offset: number }
type StscEntry = { firstChunk: number; samplesPerChunk: number; descriptionIndex: number }
type StszTable = { defaultSize: number; sampleCount: number; sizes: Uint32Array | null }
type EditSegment = { movieStart: number; mediaStart: number; mediaEnd: number }

const MAX_EXTRA_TOP_BOXES = 10_000
const MAX_CHILD_BOXES = 10_000
const MAX_TRACKS = 128
const MAX_SMALL_BOX = 1024 * 1024
const MAX_TABLE_BOX = 32 * 1024 * 1024
const MAX_SAMPLES = 2_000_000
const MAX_TABLE_ENTRIES = 2_000_000
const MAX_EDITS = 10_000
const MAX_SAMPLE_DESCRIPTIONS = 1024
const FIXED_16_16 = 65536
const FIXED_2_30 = 1073741824
const MATRIX_EPSILON = 1e-4
const UINT32_MAX = 0xffffffff
const UINT64_MAX = 0xffffffffffffffffn
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

const KNOWN_TOP_BOXES = new Set([
  'ftyp',
  'moov',
  'mdat',
  'free',
  'skip',
  'wide',
  'pnot',
  'pict',
  'moof',
  'mfra',
  'styp',
  'sidx',
  'ssix',
  'prft',
  'meta',
  'pdin',
  'uuid',
])

const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'M4V ',
  'M4A ',
  'M4B ',
  'M4P ',
  '3gp4',
  '3gp5',
  '3gp6',
  'f4v ',
  'dash',
  'msdh',
  'cmfc',
  'mp71',
])

function readFourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
}

function isPrintableFourcc(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 4; i++) {
    const b = bytes[offset + i]
    if (b < 0x20 || b > 0x7e) return false
  }
  return true
}

function toSafeUint(value: bigint, label: string, offset?: number): number {
  if (value < 0n || value > MAX_SAFE) {
    throw new Mp4Error(
      Mp4ErrorCodes.VALUE_OVERFLOW,
      'invalid',
      `${label} exceeds safe integer range.`,
      offset,
    )
  }
  return Number(value)
}

function toSafeInt(value: bigint, label: string, offset?: number): number {
  if (value < -MAX_SAFE || value > MAX_SAFE) {
    throw new Mp4Error(
      Mp4ErrorCodes.VALUE_OVERFLOW,
      'invalid',
      `${label} exceeds safe integer range.`,
      offset,
    )
  }
  return Number(value)
}

function scaleMovieTicks(
  movieTicks: bigint,
  movieTimescale: number,
  mediaTimescale: number,
  label: string,
  offset: number,
): number {
  const den = BigInt(movieTimescale)
  const num = movieTicks * BigInt(mediaTimescale)
  return toSafeInt((num + den / 2n) / den, label, offset)
}

async function readExact(
  source: Source,
  offset: number,
  length: number,
  code: Mp4ErrorCode = Mp4ErrorCodes.TRUNCATED_BOX,
): Promise<Uint8Array> {
  if (length === 0) return new Uint8Array(0)
  if (offset < 0 || length < 0 || offset + length > source.size) {
    throw new Mp4Error(
      code,
      'invalid',
      `Read of ${length} bytes at offset ${offset} exceeds source size ${source.size}.`,
      offset,
    )
  }
  const bytes = await source.bytes(offset, length)
  if (bytes.length !== length) {
    throw new Mp4Error(
      code,
      'invalid',
      `Short read at offset ${offset}: expected ${length} bytes, got ${bytes.length}.`,
      offset,
    )
  }
  return bytes
}

async function readBoxHeader(
  source: Source,
  offset: number,
  limit: number,
  topLevel: boolean,
  isFirstTopBox: boolean,
  allowCutMedia = false,
): Promise<BoxHeader> {
  if (offset + 8 > limit) {
    const code = isFirstTopBox ? Mp4ErrorCodes.NOT_MP4 : Mp4ErrorCodes.TRUNCATED_BOX
    throw new Mp4Error(code, 'invalid', 'Truncated box header.', offset)
  }
  const head = await readExact(source, offset, 8)
  if (topLevel && !isPrintableFourcc(head, 4)) {
    const code = isFirstTopBox ? Mp4ErrorCodes.NOT_MP4 : Mp4ErrorCodes.INVALID_BOX
    throw new Mp4Error(code, 'invalid', 'Invalid top-level box type.', offset)
  }
  const dv = view(head)
  const size32 = dv.getUint32(0, false)
  const type = readFourcc(head, 4)
  let headerSize = 8
  let boxSize: number
  if (size32 === 1) {
    if (offset + 16 > limit) {
      const code = type === 'moov' ? Mp4ErrorCodes.TRUNCATED_MOOV : Mp4ErrorCodes.TRUNCATED_BOX
      throw new Mp4Error(code, 'invalid', `Truncated 64-bit size for box "${type}".`, offset)
    }
    const ext = await readExact(source, offset + 8, 8)
    const size64 = view(ext).getBigUint64(0, false)
    if (size64 < 16n) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX_SIZE,
        'invalid',
        `Box "${type}" has invalid 64-bit size.`,
        offset,
      )
    }
    headerSize = 16
    boxSize = toSafeUint(size64, `64-bit size of box "${type}"`, offset)
  } else if (size32 === 0) {
    boxSize = limit - offset
  } else if (size32 < 8) {
    const code = isFirstTopBox ? Mp4ErrorCodes.NOT_MP4 : Mp4ErrorCodes.INVALID_BOX_SIZE
    throw new Mp4Error(code, 'invalid', `Box "${type}" has invalid size ${size32}.`, offset)
  } else {
    boxSize = size32
  }
  if (type === 'uuid') {
    headerSize += 16
    if (boxSize < headerSize) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX_SIZE,
        'invalid',
        'UUID box is smaller than its extended header.',
        offset,
      )
    }
  }
  const end = offset + boxSize
  if (!Number.isSafeInteger(end))
    throw new Mp4Error(Mp4ErrorCodes.VALUE_OVERFLOW, 'invalid', 'Unsafe box end.', offset)
  if (end > limit && !(allowCutMedia && type === 'mdat')) {
    if (type === 'moov') {
      throw new Mp4Error(
        Mp4ErrorCodes.TRUNCATED_MOOV,
        'invalid',
        `Box "moov" (${boxSize} bytes) extends past container end.`,
        offset,
      )
    }
    if (isFirstTopBox && !KNOWN_TOP_BOXES.has(type)) {
      throw new Mp4Error(Mp4ErrorCodes.NOT_MP4, 'invalid', 'Not an MP4 or QuickTime container.', offset)
    }
    throw new Mp4Error(
      Mp4ErrorCodes.BOX_OVERRUN,
      'invalid',
      `Box "${type}" (${boxSize} bytes) extends past limit ${limit}.`,
      offset,
    )
  }
  return {
    type,
    offset,
    size: boxSize,
    dataOffset: offset + headerSize,
    dataSize: boxSize - headerSize,
    toEOF: size32 === 0,
    end,
  }
}

async function listChildBoxes(source: Source, start: number, end: number): Promise<BoxHeader[]> {
  const boxes: BoxHeader[] = []
  let pos = start
  while (pos < end) {
    if (boxes.length >= MAX_CHILD_BOXES) {
      throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many child boxes.', pos)
    }
    const box = await readBoxHeader(source, pos, end, false, false)
    boxes.push(box)
    pos = box.end
  }
  return boxes
}

async function readBoxData(source: Source, box: BoxHeader, limitBytes: number): Promise<Uint8Array> {
  if (box.dataSize > limitBytes) {
    throw new Mp4Error(
      Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED,
      'limit',
      `Box "${box.type}" payload (${box.dataSize} bytes) exceeds limit ${limitBytes}.`,
      box.offset,
    )
  }
  return readExact(source, box.dataOffset, box.dataSize)
}

function parseFtyp(bytes: Uint8Array, offset: number): BrandInfo {
  if (bytes.length < 8 || (bytes.length - 8) % 4 !== 0) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Invalid ftyp box length.', offset)
  }
  const major = readFourcc(bytes, 0)
  const minorVersion = view(bytes).getUint32(4, false)
  const compatible: string[] = []
  for (let i = 8; i < bytes.length; i += 4) {
    compatible.push(readFourcc(bytes, i))
  }
  return { major, minorVersion, compatible }
}

function resolveFormat(brands: BrandInfo | null): MovieFormat {
  if (!brands) return 'mov'
  if (brands.major === 'qt  ') return 'mov'
  if (
    brands.compatible.includes('qt  ') &&
    !MP4_BRANDS.has(brands.major) &&
    !brands.compatible.some((b) => MP4_BRANDS.has(b))
  ) {
    return 'mov'
  }
  return 'mp4'
}

function parseMvhd(bytes: Uint8Array, offset: number): { timescale: number; duration: number | null } {
  if (bytes.length < 4) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated mvhd box.', offset)
  }
  const dv = view(bytes)
  const version = bytes[0]
  if (version === 0) {
    if (bytes.length < 100) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated mvhd v0 box.', offset)
    }
    const timescale = dv.getUint32(12, false)
    const rawDuration = dv.getUint32(16, false)
    if (timescale === 0) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'mvhd timescale must be positive.', offset)
    }
    return { timescale, duration: rawDuration === UINT32_MAX ? null : rawDuration }
  }
  if (version === 1) {
    if (bytes.length < 112) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated mvhd v1 box.', offset)
    }
    const timescale = dv.getUint32(20, false)
    const rawDuration = dv.getBigUint64(24, false)
    if (timescale === 0) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'mvhd timescale must be positive.', offset)
    }
    return {
      timescale,
      duration: rawDuration === UINT64_MAX ? null : toSafeUint(rawDuration, 'mvhd duration', offset),
    }
  }
  throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', `Unsupported mvhd version ${version}.`, offset)
}

function approx(value: number, target: number): boolean {
  return Math.abs(value - target) <= MATRIX_EPSILON
}

function parseRotation(dv: DataView, matrixOffset: number): RotationDegrees | null {
  const a = dv.getInt32(matrixOffset, false) / FIXED_16_16
  const b = dv.getInt32(matrixOffset + 4, false) / FIXED_16_16
  const u = dv.getInt32(matrixOffset + 8, false) / FIXED_2_30
  const c = dv.getInt32(matrixOffset + 12, false) / FIXED_16_16
  const d = dv.getInt32(matrixOffset + 16, false) / FIXED_16_16
  const v = dv.getInt32(matrixOffset + 20, false) / FIXED_2_30
  const w = dv.getInt32(matrixOffset + 32, false) / FIXED_2_30
  if (!approx(u, 0) || !approx(v, 0) || !approx(w, 1)) return null
  if (approx(a, 1) && approx(b, 0) && approx(c, 0) && approx(d, 1)) return 0
  if (approx(a, 0) && approx(b, 1) && approx(c, -1) && approx(d, 0)) return 90
  if (approx(a, -1) && approx(b, 0) && approx(c, 0) && approx(d, -1)) return 180
  if (approx(a, 0) && approx(b, -1) && approx(c, 1) && approx(d, 0)) return 270
  return null
}

function parseTkhd(bytes: Uint8Array, offset: number) {
  if (bytes.length < 4) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated tkhd box.', offset)
  }
  const dv = view(bytes)
  const version = bytes[0]
  let id: number
  let duration: number | null
  let matrixOffset: number
  let sizeOffset: number
  if (version === 0) {
    if (bytes.length < 84) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated tkhd v0 box.', offset)
    }
    id = dv.getUint32(12, false)
    const rawDuration = dv.getUint32(20, false)
    duration = rawDuration === UINT32_MAX ? null : rawDuration
    matrixOffset = 40
    sizeOffset = 76
  } else if (version === 1) {
    if (bytes.length < 96) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated tkhd v1 box.', offset)
    }
    id = dv.getUint32(20, false)
    const rawDuration = dv.getBigUint64(28, false)
    duration = rawDuration === UINT64_MAX ? null : toSafeUint(rawDuration, 'tkhd duration', offset)
    matrixOffset = 52
    sizeOffset = 88
  } else {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', `Unsupported tkhd version ${version}.`, offset)
  }
  const width = dv.getUint32(sizeOffset, false) / FIXED_16_16
  const height = dv.getUint32(sizeOffset + 4, false) / FIXED_16_16
  const rotation = parseRotation(dv, matrixOffset)
  return { id, duration, width, height, rotation }
}

function parseElst(bytes: Uint8Array, offset: number): EditEntry[] {
  if (bytes.length < 8) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated elst box.', offset)
  }
  const dv = view(bytes)
  const version = bytes[0]
  const entryCount = dv.getUint32(4, false)
  if (entryCount > MAX_EDITS) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many edit list entries.', offset)
  }
  const entrySize = version === 1 ? 20 : version === 0 ? 12 : 0
  if (!entrySize) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', `Unsupported elst version ${version}.`, offset)
  }
  if (8 + entryCount * entrySize > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'elst entries overrun box length.', offset)
  }
  const entries: EditEntry[] = []
  let pos = 8
  for (let i = 0; i < entryCount; i++) {
    let segmentDuration: number
    let mediaTime: number
    let rateOffset: number
    if (version === 0) {
      segmentDuration = dv.getUint32(pos, false)
      mediaTime = dv.getInt32(pos + 4, false)
      rateOffset = pos + 8
    } else {
      segmentDuration = toSafeUint(dv.getBigUint64(pos, false), 'elst segment_duration', offset)
      mediaTime = toSafeInt(dv.getBigInt64(pos + 8, false), 'elst media_time', offset)
      rateOffset = pos + 16
    }
    if (mediaTime < -1) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX,
        'invalid',
        `elst media_time ${mediaTime} must be -1 or non-negative.`,
        offset,
      )
    }
    const rateInt = dv.getInt16(rateOffset, false)
    const rateFrac = dv.getUint16(rateOffset + 2, false)
    entries.push({ segmentDuration, mediaTime, mediaRate: rateInt + rateFrac / FIXED_16_16 })
    pos += entrySize
  }
  return entries
}

function buildEditSegments(
  edits: EditEntry[],
  movieTimescale: number,
  mediaTimescale: number,
  offset: number,
  strict: boolean,
): { segments: EditSegment[]; editOffset: number | null } {
  if (edits.length === 0) {
    return { segments: [], editOffset: 0 }
  }
  const segments: EditSegment[] = []
  let moviePosTicks = 0n
  let sawOpenEnded = false
  for (const edit of edits) {
    if (sawOpenEnded) {
      if (strict) {
        throw new Mp4Error(
          Mp4ErrorCodes.UNSUPPORTED_EDIT_LIST,
          'unsupported',
          'Edit list has entries after an open-ended segment.',
          offset,
        )
      }
      return { segments: [], editOffset: null }
    }
    if (edit.mediaTime === -1) {
      moviePosTicks += BigInt(edit.segmentDuration)
      continue
    }
    if (edit.mediaRate !== 1) {
      if (strict) {
        throw new Mp4Error(
          Mp4ErrorCodes.UNSUPPORTED_EDIT_LIST,
          'unsupported',
          `Edit list uses unsupported playback rate ${edit.mediaRate}.`,
          offset,
        )
      }
      return { segments: [], editOffset: null }
    }
    const movieStart = scaleMovieTicks(
      moviePosTicks,
      movieTimescale,
      mediaTimescale,
      'edit list movie start',
      offset,
    )
    if (edit.segmentDuration === 0) {
      segments.push({ movieStart, mediaStart: edit.mediaTime, mediaEnd: Number.POSITIVE_INFINITY })
      sawOpenEnded = true
      continue
    }
    const nextMovieTicks = moviePosTicks + BigInt(edit.segmentDuration)
    const movieEnd = scaleMovieTicks(
      nextMovieTicks,
      movieTimescale,
      mediaTimescale,
      'edit list movie end',
      offset,
    )
    const segDuration = movieEnd - movieStart
    segments.push({ movieStart, mediaStart: edit.mediaTime, mediaEnd: edit.mediaTime + segDuration })
    moviePosTicks = nextMovieTicks
  }
  if (segments.length === 0) {
    return { segments: [], editOffset: null }
  }
  const firstOffset = segments[0].movieStart - segments[0].mediaStart
  const uniform = segments.every((s) => s.movieStart - s.mediaStart === firstOffset)
  return { segments, editOffset: uniform ? firstOffset : null }
}

function parseMdhd(bytes: Uint8Array, offset: number): { timescale: number; duration: number | null } {
  if (bytes.length < 4) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated mdhd box.', offset)
  }
  const dv = view(bytes)
  const version = bytes[0]
  if (version === 0) {
    if (bytes.length < 24) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated mdhd v0 box.', offset)
    }
    const timescale = dv.getUint32(12, false)
    const rawDuration = dv.getUint32(16, false)
    if (timescale === 0) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'mdhd timescale must be positive.', offset)
    }
    return { timescale, duration: rawDuration === UINT32_MAX ? null : rawDuration }
  }
  if (version === 1) {
    if (bytes.length < 36) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated mdhd v1 box.', offset)
    }
    const timescale = dv.getUint32(20, false)
    const rawDuration = dv.getBigUint64(24, false)
    if (timescale === 0) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'mdhd timescale must be positive.', offset)
    }
    return {
      timescale,
      duration: rawDuration === UINT64_MAX ? null : toSafeUint(rawDuration, 'mdhd duration', offset),
    }
  }
  throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', `Unsupported mdhd version ${version}.`, offset)
}

function parseHdlr(bytes: Uint8Array, offset: number): string {
  if (bytes.length < 24) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated hdlr box.', offset)
  }
  return readFourcc(bytes, 8)
}

function parseStsd(bytes: Uint8Array, handler: string, offset: number): SampleDescription[] {
  if (bytes.length < 8) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated stsd box.', offset)
  }
  const dv = view(bytes)
  const entryCount = dv.getUint32(4, false)
  if (entryCount > MAX_SAMPLE_DESCRIPTIONS) {
    throw new Mp4Error(
      Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED,
      'limit',
      'Too many stsd sample descriptions.',
      offset,
    )
  }
  const descriptions: SampleDescription[] = []
  let pos = 8
  for (let i = 0; i < entryCount; i++) {
    if (pos + 8 > bytes.length) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated stsd sample entry.', offset)
    }
    const entrySize32 = dv.getUint32(pos, false)
    const codec = readFourcc(bytes, pos + 4)
    let entryHeader = 8
    let entrySize: number
    if (entrySize32 === 1) {
      if (pos + 16 > bytes.length) {
        throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated 64-bit stsd entry.', offset)
      }
      entrySize = toSafeUint(dv.getBigUint64(pos + 8, false), 'stsd entry size', offset)
      if (entrySize < 16) {
        throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX_SIZE, 'invalid', 'Invalid stsd entry size.', offset)
      }
      entryHeader = 16
    } else if (entrySize32 === 0) {
      entrySize = bytes.length - pos
    } else if (entrySize32 < 8) {
      throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX_SIZE, 'invalid', 'Invalid stsd sample entry size.', offset)
    } else {
      entrySize = entrySize32
    }
    const entryEnd = pos + entrySize
    if (entryEnd > bytes.length) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX,
        'invalid',
        'stsd sample entry overruns box length.',
        offset,
      )
    }
    let width: number | null = null
    let height: number | null = null
    let avcC: Uint8Array | null = null
    let hvcC: Uint8Array | null = null
    const entryStart = pos + entryHeader
    if (handler === 'vide' && entryEnd - entryStart >= 78) {
      width = dv.getUint16(entryStart + 24, false)
      height = dv.getUint16(entryStart + 26, false)
      let childPos = entryStart + 78
      let childCount = 0
      while (childPos < entryEnd) {
        if (entryEnd - childPos === 4 && dv.getUint32(childPos, false) === 0) break
        if (childPos + 8 > entryEnd) {
          throw new Mp4Error(
            Mp4ErrorCodes.INVALID_BOX,
            'invalid',
            'Truncated box inside visual sample entry.',
            offset,
          )
        }
        if (++childCount > MAX_CHILD_BOXES) {
          throw new Mp4Error(
            Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED,
            'limit',
            'Too many sample entry child boxes.',
            offset,
          )
        }
        const childSize32 = dv.getUint32(childPos, false)
        const childType = readFourcc(bytes, childPos + 4)
        let childHeader = 8
        let childSize: number
        if (childSize32 === 1) {
          if (childPos + 16 > entryEnd) {
            throw new Mp4Error(
              Mp4ErrorCodes.INVALID_BOX,
              'invalid',
              'Truncated 64-bit box in sample entry.',
              offset,
            )
          }
          childSize = toSafeUint(dv.getBigUint64(childPos + 8, false), 'sample entry child size', offset)
          if (childSize < 16) {
            throw new Mp4Error(
              Mp4ErrorCodes.INVALID_BOX_SIZE,
              'invalid',
              'Invalid sample entry child size.',
              offset,
            )
          }
          childHeader = 16
        } else if (childSize32 === 0) {
          childSize = entryEnd - childPos
        } else if (childSize32 < 8) {
          throw new Mp4Error(
            Mp4ErrorCodes.INVALID_BOX_SIZE,
            'invalid',
            'Invalid sample entry child size.',
            offset,
          )
        } else {
          childSize = childSize32
        }
        if (childPos + childSize > entryEnd) {
          throw new Mp4Error(
            Mp4ErrorCodes.BOX_OVERRUN,
            'invalid',
            `Box "${childType}" overruns sample entry.`,
            offset,
          )
        }
        if (childType === 'avcC' && !avcC) {
          avcC = bytes.slice(childPos + childHeader, childPos + childSize)
        } else if (childType === 'hvcC' && !hvcC) {
          hvcC = bytes.slice(childPos + childHeader, childPos + childSize)
        }
        childPos += childSize
      }
    }
    descriptions.push({ index: i + 1, codec, width, height, avcC, hvcC })
    pos = entryEnd
  }
  return descriptions
}

function parseStts(bytes: Uint8Array, offset: number): { entries: SttsEntry[]; totalSamples: number } {
  if (bytes.length < 8) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated stts box.', offset)
  }
  const dv = view(bytes)
  const entryCount = dv.getUint32(4, false)
  if (entryCount > MAX_TABLE_ENTRIES) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many stts entries.', offset)
  }
  if (8 + entryCount * 8 > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'stts entries overrun box length.', offset)
  }
  const entries: SttsEntry[] = new Array(entryCount)
  let totalSamples = 0
  for (let i = 0; i < entryCount; i++) {
    const pos = 8 + i * 8
    const count = dv.getUint32(pos, false)
    const delta = dv.getUint32(pos + 4, false)
    totalSamples += count
    if (totalSamples > MAX_SAMPLES) {
      throw new Mp4Error(
        Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED,
        'limit',
        'stts sample count exceeds limit.',
        offset,
      )
    }
    entries[i] = { count, delta }
  }
  return { entries, totalSamples }
}

function parseCtts(bytes: Uint8Array, offset: number): { entries: CttsEntry[]; totalSamples: number } {
  if (bytes.length < 8) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated ctts box.', offset)
  }
  const dv = view(bytes)
  const version = bytes[0]
  if (version !== 0 && version !== 1) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', `Unsupported ctts version ${version}.`, offset)
  }
  const entryCount = dv.getUint32(4, false)
  if (entryCount > MAX_TABLE_ENTRIES) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many ctts entries.', offset)
  }
  if (8 + entryCount * 8 > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'ctts entries overrun box length.', offset)
  }
  const entries: CttsEntry[] = new Array(entryCount)
  let totalSamples = 0
  for (let i = 0; i < entryCount; i++) {
    const pos = 8 + i * 8
    const count = dv.getUint32(pos, false)
    const sampleOffset = dv.getInt32(pos + 4, false)
    totalSamples += count
    if (totalSamples > MAX_SAMPLES) {
      throw new Mp4Error(
        Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED,
        'limit',
        'ctts sample count exceeds limit.',
        offset,
      )
    }
    entries[i] = { count, offset: sampleOffset }
  }
  return { entries, totalSamples }
}

function parseStsc(bytes: Uint8Array, offset: number): StscEntry[] {
  if (bytes.length < 8) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated stsc box.', offset)
  }
  const dv = view(bytes)
  const entryCount = dv.getUint32(4, false)
  if (entryCount > MAX_TABLE_ENTRIES) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many stsc entries.', offset)
  }
  if (8 + entryCount * 12 > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'stsc entries overrun box length.', offset)
  }
  const entries: StscEntry[] = new Array(entryCount)
  for (let i = 0; i < entryCount; i++) {
    const pos = 8 + i * 12
    entries[i] = {
      firstChunk: dv.getUint32(pos, false),
      samplesPerChunk: dv.getUint32(pos + 4, false),
      descriptionIndex: dv.getUint32(pos + 8, false),
    }
  }
  return entries
}

function parseStsz(bytes: Uint8Array, offset: number): StszTable {
  if (bytes.length < 12) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated stsz box.', offset)
  }
  const dv = view(bytes)
  const defaultSize = dv.getUint32(4, false)
  const sampleCount = dv.getUint32(8, false)
  if (sampleCount > MAX_SAMPLES) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'stsz sample count exceeds limit.', offset)
  }
  if (defaultSize !== 0) {
    return { defaultSize, sampleCount, sizes: null }
  }
  if (12 + sampleCount * 4 > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'stsz entries overrun box length.', offset)
  }
  const sizes = new Uint32Array(sampleCount)
  for (let i = 0; i < sampleCount; i++) {
    sizes[i] = dv.getUint32(12 + i * 4, false)
  }
  return { defaultSize: 0, sampleCount, sizes }
}

function parseStz2(bytes: Uint8Array, offset: number): StszTable {
  if (bytes.length < 12) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated stz2 box.', offset)
  }
  const dv = view(bytes)
  const fieldSize = bytes[7]
  if (fieldSize !== 4 && fieldSize !== 8 && fieldSize !== 16) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', `Invalid stz2 field size ${fieldSize}.`, offset)
  }
  const sampleCount = dv.getUint32(8, false)
  if (sampleCount > MAX_SAMPLES) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'stz2 sample count exceeds limit.', offset)
  }
  const needed = fieldSize === 4 ? Math.ceil(sampleCount / 2) : sampleCount * (fieldSize / 8)
  if (12 + needed > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'stz2 entries overrun box length.', offset)
  }
  const sizes = new Uint32Array(sampleCount)
  if (fieldSize === 16) {
    for (let i = 0; i < sampleCount; i++) sizes[i] = dv.getUint16(12 + i * 2, false)
  } else if (fieldSize === 8) {
    for (let i = 0; i < sampleCount; i++) sizes[i] = bytes[12 + i]
  } else {
    for (let i = 0; i < sampleCount; i++) {
      const b = bytes[12 + (i >> 1)]
      sizes[i] = (i & 1) === 0 ? b >> 4 : b & 0x0f
    }
  }
  return { defaultSize: 0, sampleCount, sizes }
}

function parseStco(bytes: Uint8Array, offset: number): number[] {
  if (bytes.length < 8) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated stco box.', offset)
  }
  const dv = view(bytes)
  const entryCount = dv.getUint32(4, false)
  if (entryCount > MAX_TABLE_ENTRIES) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many stco entries.', offset)
  }
  if (8 + entryCount * 4 > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'stco entries overrun box length.', offset)
  }
  const offsets: number[] = new Array(entryCount)
  for (let i = 0; i < entryCount; i++) {
    offsets[i] = dv.getUint32(8 + i * 4, false)
  }
  return offsets
}

function parseCo64(bytes: Uint8Array, offset: number): number[] {
  if (bytes.length < 8) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated co64 box.', offset)
  }
  const dv = view(bytes)
  const entryCount = dv.getUint32(4, false)
  if (entryCount > MAX_TABLE_ENTRIES) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many co64 entries.', offset)
  }
  if (8 + entryCount * 8 > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'co64 entries overrun box length.', offset)
  }
  const offsets: number[] = new Array(entryCount)
  for (let i = 0; i < entryCount; i++) {
    offsets[i] = toSafeUint(dv.getBigUint64(8 + i * 8, false), 'co64 chunk offset', offset)
  }
  return offsets
}

function parseStss(bytes: Uint8Array, sampleCount: number, offset: number): Uint8Array {
  if (bytes.length < 8) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'Truncated stss box.', offset)
  }
  const dv = view(bytes)
  const entryCount = dv.getUint32(4, false)
  if (entryCount > MAX_TABLE_ENTRIES) {
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many stss entries.', offset)
  }
  if (8 + entryCount * 4 > bytes.length) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', 'stss entries overrun box length.', offset)
  }
  const mask = new Uint8Array(sampleCount)
  for (let i = 0; i < entryCount; i++) {
    const sampleNumber = dv.getUint32(8 + i * 4, false)
    if (sampleNumber < 1 || sampleNumber > sampleCount) {
      throw new Mp4Error(
        Mp4ErrorCodes.INCONSISTENT_TABLE_COUNTS,
        'invalid',
        `stss sample number ${sampleNumber} is outside 1..${sampleCount}.`,
        offset,
      )
    }
    mask[sampleNumber - 1] = 1
  }
  return mask
}

type InitialTail = { dataOffset: number; end: number; toEOF: boolean }

function buildVideoSamples(
  sourceSize: number,
  tail: InitialTail | null,
  descriptionCount: number,
  stts: { entries: SttsEntry[]; totalSamples: number },
  ctts: { entries: CttsEntry[]; totalSamples: number } | null,
  stsc: StscEntry[],
  stsz: StszTable,
  chunkOffsets: number[],
  syncMask: Uint8Array | null,
  stblOffset: number,
): VideoSample[] {
  const sampleCount = stsz.sampleCount
  if (stts.totalSamples !== sampleCount) {
    throw new Mp4Error(
      Mp4ErrorCodes.INCONSISTENT_TABLE_COUNTS,
      'invalid',
      `stts sample count (${stts.totalSamples}) does not match stsz (${sampleCount}).`,
      stblOffset,
    )
  }
  if (ctts && ctts.totalSamples !== sampleCount) {
    throw new Mp4Error(
      Mp4ErrorCodes.INCONSISTENT_TABLE_COUNTS,
      'invalid',
      `ctts sample count (${ctts.totalSamples}) does not match stsz (${sampleCount}).`,
      stblOffset,
    )
  }
  if (sampleCount === 0) return []
  if (chunkOffsets.length === 0 || stsc.length === 0) {
    throw new Mp4Error(
      Mp4ErrorCodes.INCONSISTENT_TABLE_COUNTS,
      'invalid',
      'Non-empty video track is missing chunk or sample-to-chunk entries.',
      stblOffset,
    )
  }
  if (stsc[0].firstChunk !== 1) {
    throw new Mp4Error(
      Mp4ErrorCodes.INVALID_BOX,
      'invalid',
      `First stsc entry must start at chunk 1, got ${stsc[0].firstChunk}.`,
      stblOffset,
    )
  }
  for (let i = 1; i < stsc.length; i++) {
    if (stsc[i].firstChunk <= stsc[i - 1].firstChunk) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX,
        'invalid',
        'stsc first_chunk values must be strictly increasing.',
        stblOffset,
      )
    }
  }
  if (stsc[stsc.length - 1].firstChunk > chunkOffsets.length) {
    throw new Mp4Error(
      Mp4ErrorCodes.INCONSISTENT_TABLE_COUNTS,
      'invalid',
      `stsc references chunk ${stsc[stsc.length - 1].firstChunk}, but only ${chunkOffsets.length} chunks exist.`,
      stblOffset,
    )
  }

  const sampleOffsets = new Array<number>(sampleCount)
  const sampleSizes = new Array<number>(sampleCount)
  const sampleDescriptions = new Uint32Array(sampleCount)
  let sampleIndex = 0
  let stscIdx = 0
  for (let chunkIndex = 0; chunkIndex < chunkOffsets.length; chunkIndex++) {
    const chunkNumber = chunkIndex + 1
    while (stscIdx + 1 < stsc.length && stsc[stscIdx + 1].firstChunk <= chunkNumber) {
      stscIdx++
    }
    const perChunk = stsc[stscIdx].samplesPerChunk
    const descIndex = stsc[stscIdx].descriptionIndex
    if (perChunk === 0) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX,
        'invalid',
        'stsc samples_per_chunk cannot be zero.',
        stblOffset,
      )
    }
    if (descIndex < 1 || descIndex > descriptionCount) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX,
        'invalid',
        `stsc references sample description ${descIndex}, but stsd defines ${descriptionCount}.`,
        stblOffset,
      )
    }
    let cursor = chunkOffsets[chunkIndex]
    for (let k = 0; k < perChunk; k++) {
      if (sampleIndex >= sampleCount) {
        throw new Mp4Error(
          Mp4ErrorCodes.INCONSISTENT_TABLE_COUNTS,
          'invalid',
          'stsc and chunk table map more samples than stsz declares.',
          stblOffset,
        )
      }
      const size = stsz.sizes ? stsz.sizes[sampleIndex] : stsz.defaultSize
      const insideTail = tail && cursor >= tail.dataOffset && (tail.toEOF || cursor + size <= tail.end)
      if (cursor < 0 || (cursor + size > sourceSize && !insideTail)) {
        throw new Mp4Error(
          Mp4ErrorCodes.SAMPLE_OUT_OF_RANGE,
          'invalid',
          `Sample ${sampleIndex} (${size} bytes at offset ${cursor}) exceeds source size ${sourceSize}.`,
          cursor,
        )
      }
      sampleOffsets[sampleIndex] = cursor
      sampleSizes[sampleIndex] = size
      sampleDescriptions[sampleIndex] = descIndex
      cursor += size
      sampleIndex++
    }
  }
  if (sampleIndex !== sampleCount) {
    throw new Mp4Error(
      Mp4ErrorCodes.INCONSISTENT_TABLE_COUNTS,
      'invalid',
      `stsc and chunk table mapped ${sampleIndex} samples, expected ${sampleCount}.`,
      stblOffset,
    )
  }

  let dtsShift = 0
  if (ctts) {
    let minCtts = 0
    for (const entry of ctts.entries) {
      if (entry.count > 0 && entry.offset < minCtts) minCtts = entry.offset
    }
    dtsShift = minCtts
  }

  const samples: VideoSample[] = []
  let sttsIdx = 0
  let sttsRem = stts.entries[0]?.count ?? 0
  let cttsIdx = 0
  let cttsRem = ctts?.entries[0]?.count ?? 0
  let rawDts = 0
  for (let i = 0; i < sampleCount; i++) {
    while (sttsRem === 0) {
      sttsIdx++
      sttsRem = stts.entries[sttsIdx].count
    }
    const delta = stts.entries[sttsIdx].delta
    sttsRem--

    let cttsOffset = 0
    if (ctts) {
      while (cttsRem === 0) {
        cttsIdx++
        cttsRem = ctts.entries[cttsIdx].count
      }
      cttsOffset = ctts.entries[cttsIdx].offset
      cttsRem--
    }

    if (sampleOffsets[i] + sampleSizes[i] <= sourceSize)
      samples.push(
        mediaSample(
          samples.length,
          sampleDescriptions[i],
          rawDts + dtsShift,
          rawDts + cttsOffset,
          delta,
          syncMask ? syncMask[i] === 1 : true,
          sampleOffsets[i],
          sampleSizes[i],
        ),
      )
    rawDts += delta
  }

  return samples
}

function mediaSample(
  index: number,
  descriptionIndex: number,
  mediaDecodeTime: number,
  mediaPresentationTime: number,
  mediaDuration: number,
  sync: boolean,
  offset: number,
  size: number,
): VideoSample {
  return {
    index,
    descriptionIndex,
    mediaDecodeTime,
    mediaPresentationTime,
    mediaDuration,
    sync,
    offset,
    size,
    presented: false,
    decodeTime: 0,
    presentationTime: null,
    duration: 0,
    decodeSeconds: 0,
    presentationSeconds: null,
    durationSeconds: 0,
  }
}

function presentSamples(track: VideoTrack, editSegments: EditSegment[], elstOffset: number) {
  const { samples, timescale, edits } = track
  const order = samples
    .slice()
    .sort((a, b) => a.mediaPresentationTime - b.mediaPresentationTime || a.index - b.index)
  for (const [p, sample] of order.entries()) {
    const { index: i, mediaDecodeTime, mediaPresentationTime, mediaDuration } = sample
    const next = order[p + 1]
    const visEnd =
      track.hasCompositionOffsets && next && next.mediaPresentationTime > mediaPresentationTime
        ? next.mediaPresentationTime
        : mediaPresentationTime + mediaDuration

    let presented = false
    let decodeTime = mediaDecodeTime
    let presentationTime: number | null = null
    let duration = mediaDuration

    if (!edits.length) {
      presented = true
      presentationTime = mediaPresentationTime
      duration = visEnd - mediaPresentationTime
    } else if (editSegments.length > 0) {
      let matched: EditSegment | null = null
      for (const seg of editSegments) {
        if (mediaPresentationTime < seg.mediaEnd && visEnd > seg.mediaStart) {
          if (matched !== null) {
            throw new Mp4Error(
              Mp4ErrorCodes.UNSUPPORTED_EDIT_LIST,
              'unsupported',
              `Edit list maps sample ${i} to multiple movie timeline intervals.`,
              elstOffset,
            )
          }
          matched = seg
        }
      }
      if (matched !== null) {
        presented = true
        const segOffset = matched.movieStart - matched.mediaStart
        const clippedStart = Math.max(mediaPresentationTime, matched.mediaStart)
        const clippedEnd = Math.min(visEnd, matched.mediaEnd)
        presentationTime = clippedStart + segOffset
        duration = clippedEnd - clippedStart
        decodeTime = mediaDecodeTime + segOffset
      } else {
        const refSeg =
          editSegments.find((s) => s.mediaStart >= visEnd) ?? editSegments[editSegments.length - 1]
        const segOffset = refSeg.movieStart - refSeg.mediaStart
        decodeTime = mediaDecodeTime + segOffset
      }
    }

    sample.presented = presented
    sample.decodeTime = decodeTime
    sample.presentationTime = presentationTime
    sample.duration = duration
    sample.decodeSeconds = decodeTime / timescale
    sample.presentationSeconds = presentationTime === null ? null : presentationTime / timescale
    sample.durationSeconds = duration / timescale
  }
}

async function parseTrack(
  source: Source,
  trakBox: BoxHeader,
  movieTimescale: number,
  fragmented: boolean,
  tail: InitialTail | null,
) {
  const trakChildren = await listChildBoxes(source, trakBox.dataOffset, trakBox.end)
  const tkhdBox = trakChildren.find((b) => b.type === 'tkhd')
  const mdiaBox = trakChildren.find((b) => b.type === 'mdia')
  const edtsBox = trakChildren.find((b) => b.type === 'edts')
  if (!tkhdBox || !mdiaBox) {
    throw new Mp4Error(
      Mp4ErrorCodes.INVALID_BOX,
      'invalid',
      'Track box (trak) is missing required tkhd or mdia box.',
      trakBox.offset,
    )
  }

  const tkhd = parseTkhd(await readBoxData(source, tkhdBox, MAX_SMALL_BOX), tkhdBox.offset)

  let edits: EditEntry[] = []
  let elstOffset = trakBox.offset
  if (edtsBox) {
    const edtsChildren = await listChildBoxes(source, edtsBox.dataOffset, edtsBox.end)
    const elstBox = edtsChildren.find((b) => b.type === 'elst')
    if (elstBox) {
      elstOffset = elstBox.offset
      edits = parseElst(await readBoxData(source, elstBox, MAX_SMALL_BOX), elstBox.offset)
    }
  }

  const mdiaChildren = await listChildBoxes(source, mdiaBox.dataOffset, mdiaBox.end)
  const mdhdBox = mdiaChildren.find((b) => b.type === 'mdhd')
  const hdlrBox = mdiaChildren.find((b) => b.type === 'hdlr')
  const minfBox = mdiaChildren.find((b) => b.type === 'minf')
  if (!mdhdBox || !hdlrBox || !minfBox) {
    throw new Mp4Error(
      Mp4ErrorCodes.INVALID_BOX,
      'invalid',
      'Media box (mdia) is missing required mdhd, hdlr, or minf box.',
      mdiaBox.offset,
    )
  }

  const mdhd = parseMdhd(await readBoxData(source, mdhdBox, MAX_SMALL_BOX), mdhdBox.offset)
  const handler = parseHdlr(await readBoxData(source, hdlrBox, MAX_SMALL_BOX), hdlrBox.offset)
  const { segments, editOffset } = buildEditSegments(
    edits,
    movieTimescale,
    mdhd.timescale,
    elstOffset,
    handler === 'vide',
  )

  const minfChildren = await listChildBoxes(source, minfBox.dataOffset, minfBox.end)
  const stblBox = minfChildren.find((b) => b.type === 'stbl')
  if (!stblBox) {
    throw new Mp4Error(
      Mp4ErrorCodes.MISSING_TRACK_TABLE,
      'invalid',
      'minf box is missing stbl.',
      minfBox.offset,
    )
  }

  const stblChildren = await listChildBoxes(source, stblBox.dataOffset, stblBox.end)
  const stsdBox = stblChildren.find((b) => b.type === 'stsd')
  const descriptions = stsdBox
    ? parseStsd(await readBoxData(source, stsdBox, MAX_SMALL_BOX), handler, stsdBox.offset)
    : []

  let samples: VideoSample[] | null = null
  let incompleteInitial = false
  let hasSyncTable = false
  let hasCompositionOffsets = false
  const primaryDescription = descriptions[0]

  const descriptionOnly = fragmented && stsdBox && stblChildren.length === 1
  if (handler === 'vide' && descriptionOnly) samples = []
  else if (handler === 'vide') {
    const sttsBox = stblChildren.find((b) => b.type === 'stts')
    const cttsBox = stblChildren.find((b) => b.type === 'ctts')
    const stscBox = stblChildren.find((b) => b.type === 'stsc')
    const stszBox = stblChildren.find((b) => b.type === 'stsz')
    const stz2Box = stblChildren.find((b) => b.type === 'stz2')
    const stcoBox = stblChildren.find((b) => b.type === 'stco')
    const co64Box = stblChildren.find((b) => b.type === 'co64')
    const stssBox = stblChildren.find((b) => b.type === 'stss')

    if (!sttsBox || !stscBox || (!stszBox && !stz2Box) || (!stcoBox && !co64Box)) {
      throw new Mp4Error(
        Mp4ErrorCodes.MISSING_TRACK_TABLE,
        'invalid',
        'Video track stbl is missing required stts, stsc, stsz/stz2, or stco/co64 box.',
        stblBox.offset,
      )
    }
    if (stcoBox && co64Box) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX,
        'invalid',
        'Video track stbl contains both stco and co64.',
        stblBox.offset,
      )
    }
    if (stszBox && stz2Box) {
      throw new Mp4Error(
        Mp4ErrorCodes.INVALID_BOX,
        'invalid',
        'Video track stbl contains both stsz and stz2.',
        stblBox.offset,
      )
    }

    const stts = parseStts(await readBoxData(source, sttsBox, MAX_TABLE_BOX), sttsBox.offset)
    const ctts = cttsBox ? parseCtts(await readBoxData(source, cttsBox, MAX_TABLE_BOX), cttsBox.offset) : null
    const stsc = parseStsc(await readBoxData(source, stscBox, MAX_TABLE_BOX), stscBox.offset)
    const stsz = stszBox
      ? parseStsz(await readBoxData(source, stszBox, MAX_TABLE_BOX), stszBox.offset)
      : parseStz2(
          await readBoxData(source, stz2Box as BoxHeader, MAX_TABLE_BOX),
          (stz2Box as BoxHeader).offset,
        )
    const chunkOffsets = stcoBox
      ? parseStco(await readBoxData(source, stcoBox, MAX_TABLE_BOX), stcoBox.offset)
      : parseCo64(
          await readBoxData(source, co64Box as BoxHeader, MAX_TABLE_BOX),
          (co64Box as BoxHeader).offset,
        )
    const syncMask = stssBox
      ? parseStss(await readBoxData(source, stssBox, MAX_TABLE_BOX), stsz.sampleCount, stssBox.offset)
      : null

    hasSyncTable = stssBox !== undefined
    hasCompositionOffsets = cttsBox !== undefined
    const missingHeader = tail && tail.dataOffset > source.size
    const startsAtHeader =
      tail && (chunkOffsets[0] === tail.dataOffset || chunkOffsets[0] === tail.dataOffset + 8)
    samples = buildVideoSamples(
      source.size,
      missingHeader && !startsAtHeader ? null : tail,
      descriptions.length,
      stts,
      ctts,
      stsc,
      stsz,
      chunkOffsets,
      syncMask,
      stblBox.offset,
    )
    incompleteInitial = samples.length < stsz.sampleCount
  }

  const width = primaryDescription?.width || Math.round(tkhd.width)
  const height = primaryDescription?.height || Math.round(tkhd.height)

  const track: Track = {
    id: tkhd.id,
    handler,
    codec: primaryDescription?.codec ?? null,
    width,
    height,
    avcC: primaryDescription?.avcC ?? null,
    hvcC: primaryDescription?.hvcC ?? null,
    descriptions,
    mixedDescriptions: false,
    timescale: mdhd.timescale,
    mediaDuration: mdhd.duration,
    mediaDurationSeconds: mdhd.duration === null ? null : mdhd.duration / mdhd.timescale,
    movieDuration: tkhd.duration,
    movieDurationSeconds: tkhd.duration === null ? null : tkhd.duration / movieTimescale,
    editOffset,
    editOffsetSeconds: editOffset === null ? null : editOffset / mdhd.timescale,
    edits,
    rotation: tkhd.rotation,
    hasSyncTable,
    hasCompositionOffsets,
    samples,
  }
  return { track, segments, elstOffset, incompleteInitial }
}

function invalidFragment(box: BoxHeader, message: string): never {
  throw new Mp4Error(Mp4ErrorCodes.INVALID_BOX, 'invalid', message, box.offset)
}

function unsupportedFragment(box: BoxHeader, message: string): never {
  throw new Mp4Error(Mp4ErrorCodes.UNSUPPORTED_FRAGMENTED, 'unsupported', message, box.offset)
}

function singleBox(boxes: BoxHeader[], type: string, parent: BoxHeader) {
  const matches = boxes.filter((b) => b.type === type)
  if (matches.length !== 1) invalidFragment(parent, `Expected one ${type} in ${parent.type}.`)
  return matches[0]
}

async function fragmentFields(source: Source, box: BoxHeader, maxVersion = 0, allowedFlags = 0) {
  const data = view(await readBoxData(source, box, box.type === 'trun' ? MAX_TABLE_BOX : MAX_SMALL_BOX))
  let pos = 0
  function word() {
    if (pos + 4 > data.byteLength) invalidFragment(box, `Truncated ${box.type} fields.`)
    pos += 4
    return data.getUint32(pos - 4)
  }
  const header = word()
  const version = header >>> 24
  const flags = header & 0xffffff
  if (version > maxVersion || flags & ~allowedFlags)
    unsupportedFragment(box, `Unsupported ${box.type} version or flags.`)
  const wide = () => toSafeUint((BigInt(word()) << 32n) | BigInt(word()), box.type, box.offset)
  const signed = () => word() | 0
  const finish = () => {
    if (pos !== data.byteLength) invalidFragment(box, `Unexpected bytes in ${box.type}.`)
  }
  return { flags, version, word, wide, signed, finish }
}

async function fragmentTime(source: Source, box: BoxHeader) {
  const f = await fragmentFields(source, box, 1)
  const time = f.version ? f.wide() : f.word()
  f.finish()
  return time
}

type Defaults = { description: number; duration: number; size: number; flags: number }
type FragmentTrack = { track: Track; defaults: Defaults; nextTime: number }

function safeSum(a: number, b: number, box: BoxHeader) {
  const sum = a + b
  if (!Number.isSafeInteger(sum))
    throw new Mp4Error(Mp4ErrorCodes.VALUE_OVERFLOW, 'invalid', `Unsafe sum in ${box.type}.`, box.offset)
  return sum
}

function mediaAt(media: BoxHeader[], offset: number) {
  let lo = 0
  let hi = media.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (media[mid].end <= offset) lo = mid + 1
    else hi = mid
  }
  const box = media[lo]
  return box && box.dataOffset <= offset ? box : null
}

async function readRun(
  context: { source: Source; media: BoxHeader[]; remaining: number },
  run: BoxHeader,
  track: Track,
  defaults: Defaults,
  position: { base: number; cursor: number; dts: number; empty: boolean; final: boolean; moofEnd: number },
) {
  const { source, media } = context
  const { base, empty, final, moofEnd } = position
  let { cursor, dts } = position
  let keptEnd = 0
  let missing = false
  const r = await fragmentFields(source, run, 1, 0xf05)
  const count = r.word()
  if (count > context.remaining || (track.samples?.length ?? 0) + count > MAX_SAMPLES)
    throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many fragment samples.', run.offset)
  context.remaining -= count
  if (count && empty) invalidFragment(run, 'Empty fragment contains samples.')
  if (r.flags & 4 && r.flags & 0x400) invalidFragment(run, 'Conflicting sample flags.')
  if (r.flags & 1) cursor = safeSum(base, r.signed(), run)
  const firstFlags = r.flags & 4 ? r.word() : defaults.flags
  const payload = mediaAt(media, cursor)
  const missingHeader = !payload && cursor >= source.size && source.size - moofEnd < 16
  if (r.flags & 0x800) track.hasCompositionOffsets = true
  for (let i = 0; i < count; i++) {
    const delta = r.flags & 0x100 ? r.word() : defaults.duration
    const size = r.flags & 0x200 ? r.word() : defaults.size
    const flags = r.flags & 0x400 ? r.word() : i === 0 ? firstFlags : defaults.flags
    const composition = r.flags & 0x800 ? (r.version ? r.signed() : r.word()) : 0
    const end = safeSum(cursor, size, run)
    if (track.samples && !size) invalidFragment(run, 'Video sample has no size.')
    if (payload && end > payload.end && !payload.toEOF)
      invalidFragment(run, 'Run exceeds declared media data size.')
    if (end > source.size && final && (payload || missingHeader)) {
      missing = true
    } else {
      if (!payload)
        throw new Mp4Error(
          Mp4ErrorCodes.SAMPLE_OUT_OF_RANGE,
          'invalid',
          'Run exceeds media data.',
          run.offset,
        )
      keptEnd = Math.max(keptEnd, end)
      if (track.samples) {
        const sync = !(flags & 0x10000) && (flags & 0x03000000) !== 0x01000000
        track.samples.push(
          mediaSample(
            track.samples.length,
            defaults.description,
            dts,
            safeSum(dts, composition, run),
            delta,
            sync,
            cursor,
            size,
          ),
        )
      }
    }
    cursor = end
    dts = safeSum(dts, delta, run)
  }
  r.finish()
  return { cursor, dts, keptEnd, missing }
}

async function readFragments(
  source: Source,
  mvex: BoxHeader,
  tracks: Track[],
  fragments: BoxHeader[],
  media: BoxHeader[],
  cut: number | null,
) {
  const states = new Map<number, FragmentTrack>()
  let duration: number | null = null
  for (const box of await listChildBoxes(source, mvex.dataOffset, mvex.end)) {
    if (box.type === 'mehd') duration = await fragmentTime(source, box)
    if (box.type !== 'trex') continue
    const f = await fragmentFields(source, box)
    const id = f.word()
    const track = tracks.find((t) => t.id === id)
    if (!track || states.has(id)) invalidFragment(box, `Invalid trex track ${id}.`)
    const defaults = { description: f.word(), duration: f.word(), size: f.word(), flags: f.word() }
    f.finish()
    const nextTime = track.samples?.reduce((t, s) => safeSum(t, s.mediaDuration, box), 0) ?? 0
    states.set(id, { track, defaults, nextTime })
  }

  const context = { source, media, remaining: MAX_SAMPLES }
  let sequence = -1
  let referencedEnd = 0
  for (const moof of fragments) {
    const children = await listChildBoxes(source, moof.dataOffset, moof.end)
    const header = await fragmentFields(source, singleBox(children, 'mfhd', moof))
    const number = header.word()
    header.finish()
    if (number <= sequence) unsupportedFragment(moof, 'Movie fragments are out of sequence.')
    sequence = number
    let implicitBase = moof.offset
    let keptEnd = moof.offset
    let missing = false
    for (const traf of children.filter((b) => b.type === 'traf')) {
      const boxes = await listChildBoxes(source, traf.dataOffset, traf.end)
      if (boxes.some((b) => b.type === 'senc')) unsupportedFragment(traf, 'Encrypted movie fragment.')
      const h = await fragmentFields(source, singleBox(boxes, 'tfhd', traf), 0, 0x03003b)
      const id = h.word()
      const state = states.get(id)
      if (!state) invalidFragment(traf, `Missing trex for track ${id}.`)
      const { track, defaults } = state
      const base = h.flags & 1 ? h.wide() : h.flags & 0x020000 ? moof.offset : implicitBase
      const description = h.flags & 2 ? h.word() : defaults.description
      const defaultDuration = h.flags & 8 ? h.word() : defaults.duration
      const defaultSize = h.flags & 16 ? h.word() : defaults.size
      const defaultFlags = h.flags & 32 ? h.word() : defaults.flags
      h.finish()
      if (track.samples && !track.descriptions[description - 1])
        invalidFragment(traf, `Invalid sample description ${description} for track ${id}.`)
      const tfdt = boxes.some((b) => b.type === 'tfdt') ? singleBox(boxes, 'tfdt', traf) : null
      let dts = tfdt ? await fragmentTime(source, tfdt) : state.nextTime
      let cursor = base
      for (const run of boxes.filter((b) => b.type === 'trun')) {
        const result = await readRun(
          context,
          run,
          track,
          { description, duration: defaultDuration, size: defaultSize, flags: defaultFlags },
          {
            base,
            cursor,
            dts,
            empty: !!(h.flags & 0x010000),
            final: moof === fragments.at(-1),
            moofEnd: moof.end,
          },
        )
        cursor = result.cursor
        dts = result.dts
        missing ||= result.missing
        keptEnd = Math.max(keptEnd, result.keptEnd)
        referencedEnd = Math.max(referencedEnd, result.keptEnd)
      }
      implicitBase = cursor
      state.nextTime = dts
    }
    if (missing || (cut !== null && keptEnd > cut)) cut = keptEnd
  }
  return { duration, cut, referencedEnd }
}

type VideoTimeline = {
  track: VideoTrack
  segments: EditSegment[]
  elstOffset: number
  initialCount: number
}

function fragmentTimeline(
  { track, segments, elstOffset, initialCount }: VideoTimeline,
  movieTimescale: number,
  declaredDuration: number | null,
  moov: BoxHeader,
): boolean {
  let initialEnd = 0
  let mediaEnd = 0
  for (const sample of track.samples) {
    mediaEnd = Math.max(mediaEnd, safeSum(sample.mediaPresentationTime, sample.mediaDuration, moov))
    if (sample.index < initialCount) initialEnd = mediaEnd
  }
  track.mediaDuration = mediaEnd
  track.mediaDurationSeconds = mediaEnd / track.timescale
  const last = segments.at(-1)
  if (
    !last ||
    track.edits.at(-1)?.mediaTime === -1 ||
    initialCount === 0 ||
    track.samples.length === initialCount
  )
    return false
  const halfMovieTick = track.timescale / (2 * movieTimescale)
  if (Math.abs(last.mediaEnd - initialEnd) > halfMovieTick || mediaEnd <= last.mediaEnd) return false
  const fullEnd = scaleMovieTicks(
    BigInt(mediaEnd - last.mediaStart) + BigInt(last.movieStart),
    track.timescale,
    movieTimescale,
    'fragment edit end',
    elstOffset,
  )
  if (declaredDuration !== null && declaredDuration >= fullEnd) return false
  last.mediaEnd = mediaEnd
  return true
}

export async function readMovie(source: Source): Promise<Movie> {
  if (!source || !Number.isSafeInteger(source.size) || source.size < 0) {
    throw new Mp4Error(Mp4ErrorCodes.INVALID_SOURCE, 'invalid', 'Invalid source size.')
  }
  if (source.size === 0) {
    throw new Mp4Error(Mp4ErrorCodes.EMPTY_SOURCE, 'invalid', 'Source is empty.')
  }

  let pos = 0
  let ftypBox: BoxHeader | null = null
  let moovBox: BoxHeader | null = null
  let sawKnownBox = false
  const fragments: BoxHeader[] = []
  const media: BoxHeader[] = []
  let otherBoxes = 0
  let scanLimited = false
  let cut: number | null = null
  let tailError: Mp4Error | null = null

  while (pos < source.size) {
    let box: BoxHeader
    try {
      box = await readBoxHeader(source, pos, source.size, true, pos === 0, !!moovBox)
    } catch (e) {
      if (
        !moovBox ||
        !(e instanceof Mp4Error) ||
        (e.code !== Mp4ErrorCodes.TRUNCATED_BOX && e.code !== Mp4ErrorCodes.BOX_OVERRUN)
      )
        throw e
      cut = pos
      tailError = e
      break
    }
    if (box.type === 'moof') fragments.push(box)
    else if (box.type === 'mdat') media.push(box)
    else if (++otherBoxes > MAX_EXTRA_TOP_BOXES + fragments.length) {
      if (!moovBox || !media.length)
        throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many non-media boxes.', pos)
      scanLimited = true
      break
    }
    if (KNOWN_TOP_BOXES.has(box.type)) sawKnownBox = true
    if (box.type === 'ftyp' && !ftypBox) ftypBox = box
    if (box.type === 'moov' && !moovBox) moovBox = box
    if (fragments.length > MAX_SAMPLES || media.length > MAX_SAMPLES)
      throw new Mp4Error(Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED, 'limit', 'Too many media or fragment boxes.', pos)
    if (box.end > source.size) cut = pos
    pos = box.end
  }

  if (!moovBox) {
    if (ftypBox || sawKnownBox) {
      throw new Mp4Error(Mp4ErrorCodes.MISSING_MOOV, 'missing', 'Container has no moov metadata box.')
    }
    throw new Mp4Error(Mp4ErrorCodes.NOT_MP4, 'invalid', 'Not an MP4 or QuickTime container.')
  }

  const brands = ftypBox ? parseFtyp(await readBoxData(source, ftypBox, MAX_SMALL_BOX), ftypBox.offset) : null
  const format = resolveFormat(brands)

  const moovChildren = await listChildBoxes(source, moovBox.dataOffset, moovBox.end)
  const mvhdBox = moovChildren.find((b) => b.type === 'mvhd')
  if (!mvhdBox) {
    throw new Mp4Error(Mp4ErrorCodes.MISSING_MVHD, 'invalid', 'moov box is missing mvhd.', moovBox.offset)
  }
  const mvex = moovChildren.find((b) => b.type === 'mvex')
  if (!mvex && tailError) throw tailError
  if (!mvex && cut !== null)
    throw new Mp4Error(Mp4ErrorCodes.BOX_OVERRUN, 'invalid', 'Media data extends past the file.', cut)
  if (!mvex && fragments.length)
    unsupportedFragment(fragments[0], 'Movie fragments require an initialization box with mvex.')
  if (scanLimited) cut = pos

  const mvhd = parseMvhd(await readBoxData(source, mvhdBox, MAX_SMALL_BOX), mvhdBox.offset)
  const trakBoxes = moovChildren.filter((b) => b.type === 'trak')
  if (trakBoxes.length > MAX_TRACKS) {
    throw new Mp4Error(
      Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED,
      'limit',
      'Too many tracks in movie.',
      moovBox.offset,
    )
  }

  const lastMedia = media.at(-1)
  let tail: InitialTail | null = null
  if (mvex && !fragments.length) {
    if (lastMedia && (lastMedia.end > source.size || lastMedia.toEOF)) tail = lastMedia
    else if (!lastMedia && source.size - moovBox.end < 16)
      tail = { dataOffset: moovBox.end + 8, end: source.size, toEOF: true }
  }
  const tracks: Track[] = []
  const timelines: VideoTimeline[] = []
  let incompleteInitial = false
  let initialMediaEnd = 0
  for (const trakBox of trakBoxes) {
    const parsed = await parseTrack(source, trakBox, mvhd.timescale, !!mvex, tail)
    const { track, segments, elstOffset } = parsed
    tracks.push(track)
    if (track.handler === 'vide' && track.samples !== null) {
      if (scanLimited && track.samples.some((s) => s.offset + s.size > pos))
        throw new Mp4Error(
          Mp4ErrorCodes.SIZE_LIMIT_EXCEEDED,
          'limit',
          'Video data lies beyond the box scan limit.',
          pos,
        )
      incompleteInitial ||= parsed.incompleteInitial
      if (mvex) {
        for (const s of track.samples) initialMediaEnd = Math.max(initialMediaEnd, s.offset + s.size)
      }
      timelines.push({ track: track as VideoTrack, segments, elstOffset, initialCount: track.samples.length })
    }
  }

  if (incompleteInitial) cut = Math.max(cut ?? moovBox.end, initialMediaEnd)
  const result = mvex ? await readFragments(source, mvex, tracks, fragments, media, cut) : null
  if (result) {
    cut = result.cut
    const referenced = Math.max(initialMediaEnd, result.referencedEnd)
    if (
      lastMedia &&
      lastMedia.offset >= moovBox.end &&
      lastMedia.offset >= referenced &&
      lastMedia.offset >= (fragments.at(-1)?.end ?? 0)
    )
      cut = Math.min(cut ?? source.size, lastMedia.offset)
    if (!fragments.length && !initialMediaEnd) cut ??= source.size
  }
  let duration = result?.duration || mvhd.duration
  let extendedEdit = false
  let observed = 0
  for (const timeline of timelines) {
    const { track, segments, elstOffset } = timeline
    if (result) {
      const recovered = fragmentTimeline(timeline, mvhd.timescale, result.duration, moovBox)
      extendedEdit ||= recovered
    }
    if (!track.samples.length) {
      if (result) track.movieDuration = track.movieDurationSeconds = 0
      continue
    }
    presentSamples(track, segments, elstOffset)
    const desc = sampleDescription(track, track.samples[0])
    track.codec = desc.codec
    track.avcC = desc.avcC
    track.hvcC = desc.hvcC
    track.width = desc.width || track.width
    track.height = desc.height || track.height
    track.mixedDescriptions = track.samples.some((s) => s.descriptionIndex !== desc.index)
    if (!result) continue
    let movieEnd = 0
    for (const s of track.samples) {
      if (s.presentationTime !== null)
        movieEnd = Math.max(movieEnd, safeSum(s.presentationTime, s.duration, moovBox))
    }
    track.movieDuration = scaleMovieTicks(
      BigInt(movieEnd),
      track.timescale,
      mvhd.timescale,
      'fragment duration',
      moovBox.offset,
    )
    track.movieDurationSeconds = track.movieDuration / mvhd.timescale
    observed = Math.max(observed, track.movieDuration)
  }
  if (result && (cut !== null || extendedEdit || (!result.duration && observed > (duration ?? 0))))
    duration = observed
  return {
    format,
    brands,
    timescale: mvhd.timescale,
    duration,
    durationSeconds: duration === null ? null : duration / mvhd.timescale,
    fragmented: !!mvex,
    partial: cut !== null || extendedEdit,
    scanLimited,
    extendedEdit,
    trailingBytes: source.size - (cut ?? source.size),
    tracks,
    videoTracks: timelines.map(({ track }) => track),
  }
}

export function requireVideoTrack(movie: Movie, index = 0): VideoTrack {
  const track = movie.videoTracks[index]
  if (!track) {
    throw new Mp4Error(
      Mp4ErrorCodes.NO_VIDEO_TRACK,
      'missing',
      index === 0 ? 'Movie contains no video track.' : `Movie has no video track at index ${index}.`,
    )
  }
  return track
}

export function sampleDescription(track: Track, sampleOrIndex: VideoSample | number): SampleDescription {
  const descIndex = typeof sampleOrIndex === 'number' ? sampleOrIndex : sampleOrIndex.descriptionIndex
  const desc = track.descriptions[descIndex - 1]
  if (!Number.isInteger(descIndex) || !desc) {
    throw new Mp4Error(
      Mp4ErrorCodes.INVALID_BOX,
      'invalid',
      `Sample description ${descIndex} does not exist in track ${track.id}.`,
    )
  }
  return desc
}

export function presentationOrder(track: VideoTrack): PresentedVideoSample[] {
  return track.samples
    .filter((s): s is PresentedVideoSample => s.presented && s.presentationTime !== null)
    .sort((a, b) => a.presentationTime - b.presentationTime || a.index - b.index)
}

export function decodeRange(
  track: VideoTrack,
  presentationSamples: readonly VideoSample[],
  presentationIndex: number,
): DecodeRange {
  if (
    !Number.isInteger(presentationIndex) ||
    presentationIndex < 0 ||
    presentationIndex >= presentationSamples.length
  ) {
    throw new Mp4Error(
      Mp4ErrorCodes.SAMPLE_NOT_FOUND,
      'missing',
      `Presentation sample index ${presentationIndex} is out of range (0..${presentationSamples.length - 1}).`,
    )
  }
  const target = presentationSamples[presentationIndex]
  const targetIndex = target.index
  if (
    !Number.isInteger(targetIndex) ||
    targetIndex < 0 ||
    targetIndex >= track.samples.length ||
    track.samples[targetIndex].index !== targetIndex
  ) {
    throw new Mp4Error(
      Mp4ErrorCodes.SAMPLE_NOT_FOUND,
      'invalid',
      `Target sample decode index ${targetIndex} is outside track sample table.`,
    )
  }
  let syncIndex = -1
  for (let i = targetIndex; i >= 0; i--) {
    const candidate = track.samples[i]
    if (candidate.sync && candidate.mediaPresentationTime <= target.mediaPresentationTime) {
      syncIndex = i
      break
    }
  }
  if (syncIndex < 0) {
    throw new Mp4Error(
      Mp4ErrorCodes.NO_SYNC_SAMPLE,
      'missing',
      `No decodable sync sample found at or before decode index ${targetIndex}.`,
    )
  }
  const samples = track.samples.slice(syncIndex, targetIndex + 1)
  const description = sampleDescription(track, target)
  const mixedDescriptions = samples.some((s) => s.descriptionIndex !== target.descriptionIndex)
  return {
    syncIndex,
    targetIndex,
    presentationIndex,
    target,
    descriptionIndex: target.descriptionIndex,
    description,
    mixedDescriptions,
    samples,
  }
}
