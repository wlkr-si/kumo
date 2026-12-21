import { type Source, view } from './capture.ts'

export const McapErrorCodes = {
  INVALID_MAGIC: 'invalid_magic',
  INVALID_RECORD: 'invalid_record',
  INVALID_FOOTER: 'invalid_footer',
  CRC_MISMATCH: 'crc_mismatch',
  UNSUPPORTED_COMPRESSION: 'unsupported_compression',
  LIMIT: 'limit',
  MISSING_SCHEMA: 'missing_schema',
  MISSING_CHANNEL: 'missing_channel',
} as const

export type McapErrorCode = (typeof McapErrorCodes)[keyof typeof McapErrorCodes]
export type McapErrorCategory = 'invalid' | 'limit' | 'unsupported' | 'missing'

export class McapError extends Error {
  readonly code: McapErrorCode
  readonly category: McapErrorCategory
  readonly offset: number | undefined

  constructor(code: McapErrorCode, message: string, offset?: number, category: McapErrorCategory = 'invalid') {
    super(message)
    this.name = 'McapError'
    this.code = code
    this.category = category
    this.offset = offset
  }
}

export const McapLimits = {
  maxRecordBytes: 64 * 1024 * 1024,
  maxChunkBytes: 64 * 1024 * 1024,
  maxChunkUncompressedBytes: 64 * 1024 * 1024,
  maxChunkRecordBytes: 64 * 1024 * 1024 + 1024,
  maxMessages: 2_000_000,
  maxSchemas: 65536,
  maxChannels: 65536,
  maxAttachments: 100_000,
  maxMetadata: 100_000,
  maxSummaryRecords: 1_000_000,
  maxIndexEntries: 2_000_000,
} as const

export type McapHeader = { profile: string; library: string }
export type McapSchema = {
  id: number
  name: string
  encoding: string
  data: Uint8Array
  offset: number
}
export type McapChannel = {
  id: number
  schemaId: number
  topic: string
  messageEncoding: string
  metadata: Record<string, string>
  offset: number
}
export type McapChunkRef = { offset: number; length: number }
export type McapMessageLocation =
  | { kind: 'file'; offset: number; dataOffset: number; dataLength: number }
  | { kind: 'chunk'; chunk: McapChunkRef; offsetInChunk: number }
export type McapMessageRef = {
  channelId: number
  sequence: number | null
  logTime: bigint
  publishTime: bigint | null
  offset: number
  location: McapMessageLocation
}
export type McapStatistics = {
  messageCount: bigint
  schemaCount: number
  channelCount: number
  attachmentCount: number
  metadataCount: number
  chunkCount: number
  messageStartTime: bigint
  messageEndTime: bigint
  channelMessageCounts: Map<number, bigint>
  offset: number
}
export type McapMetadataIndex = { offset: number; length: number; name: string }
export type McapAttachmentIndex = {
  offset: number
  length: number
  logTime: bigint
  createTime: bigint
  dataSize: number
  name: string
  mediaType: string
}
export type McapIssue = { code: McapErrorCode; message: string; offset: number }
export type McapFile = {
  header: McapHeader
  schemas: Map<number, McapSchema>
  channels: Map<number, McapChannel>
  messages: Map<number, McapMessageRef[]>
  metadata: McapMetadataIndex[]
  attachments: McapAttachmentIndex[]
  statistics: McapStatistics | null
  status: 'complete' | 'partial'
  trailingBytes: number
  validBytes: number
  index: 'summary' | 'scan'
  issues: McapIssue[]
}

type McapFooter = {
  offset: number
  summaryStart: number
  summaryOffsetStart: number
  summaryEnd: number
  summaryCrc: number
}

const MAGIC = new Uint8Array([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a])
const FOOTER_BODY_BYTES = 20
const FOOTER_RECORD_BYTES = 9 + FOOTER_BODY_BYTES
const MAX_SAFE = Number.MAX_SAFE_INTEGER
const SUMMARY_OPCODES = new Set([0x03, 0x04, 0x08, 0x0a, 0x0b, 0x0d])
const SUMMARY_OFFSET_OPCODE = 0x0e
const utf8 = new TextDecoder('utf-8', { fatal: true })
const CRC_BUFFER = 256 * 1024

function crcTable(): Uint32Array {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
}

const CRC_TABLE = crcTable()

function crc32(bytes: Uint8Array, seed = 0): number {
  let c = ~seed >>> 0
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return ~c >>> 0
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function bigintToLimit(value: bigint, limit: number, label: string, offset: number): number {
  if (value < 0n || value > BigInt(limit)) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `${label} ${value} exceeds limit ${limit} at byte ${offset}.`,
      offset,
      'limit',
    )
  }
  return Number(value)
}

async function readExact(source: Source, offset: number, length: number): Promise<Uint8Array> {
  if (offset < 0 || length < 0 || offset + length > source.size) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Read of ${length} bytes at byte ${offset} exceeds source size ${source.size}.`,
      offset,
    )
  }
  if (length === 0) return new Uint8Array(0)
  const bytes = await source.bytes(offset, length)
  if (bytes.length !== length) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Short read at byte ${offset}: expected ${length} bytes, got ${bytes.length}.`,
      offset,
    )
  }
  return bytes
}

async function crcRange(source: Source, start: number, end: number): Promise<number> {
  let crc = 0
  let pos = start
  while (pos < end) {
    const length = Math.min(CRC_BUFFER, end - pos)
    const bytes = await readExact(source, pos, length)
    crc = crc32(bytes, crc)
    pos += length
  }
  return crc >>> 0
}

class Payload {
  readonly data: Uint8Array
  readonly base: number
  pos = 0

  constructor(data: Uint8Array, base: number) {
    this.data = data
    this.base = base
  }

  get remaining(): number {
    return this.data.length - this.pos
  }

  private fail(message: string, offset = this.base + this.pos): never {
    throw new McapError(McapErrorCodes.INVALID_RECORD, `${message} at byte ${offset}.`, offset)
  }

  need(length: number, label: string): void {
    if (length < 0 || length > this.remaining) this.fail(`Truncated ${label}`)
  }

  u8(label: string): number {
    this.need(1, label)
    return this.data[this.pos++]
  }

  u16(label: string): number {
    this.need(2, label)
    const value = this.data[this.pos] | (this.data[this.pos + 1] << 8)
    this.pos += 2
    return value
  }

  u32(label: string): number {
    this.need(4, label)
    const value = view(this.data).getUint32(this.pos, true)
    this.pos += 4
    return value
  }

  u64Big(label: string): bigint {
    this.need(8, label)
    const value = view(this.data).getBigUint64(this.pos, true)
    this.pos += 8
    return value
  }

  u64Limit(label: string, limit: number): number {
    const start = this.base + this.pos
    const value = this.u64Big(label)
    if (value > BigInt(limit)) {
      throw new McapError(
        McapErrorCodes.LIMIT,
        `${label} ${value} exceeds limit ${limit} at byte ${start}.`,
        start,
        'limit',
      )
    }
    return Number(value)
  }

  str(label: string, end = this.data.length): string {
    const start = this.base + this.pos
    if (this.pos + 4 > end) this.fail(`Truncated ${label} length`, start)
    const length = view(this.data).getUint32(this.pos, true)
    this.pos += 4
    if (length > end - this.pos) this.fail(`Truncated ${label}`, start)
    const bytes = this.data.subarray(this.pos, this.pos + length)
    this.pos += length
    try {
      return utf8.decode(bytes)
    } catch {
      this.fail(`Invalid UTF-8 in ${label}`, start)
    }
  }

  bytes32(label: string): Uint8Array {
    const start = this.base + this.pos
    if (this.pos + 4 > this.data.length) this.fail(`Truncated ${label} length`, start)
    const length = view(this.data).getUint32(this.pos, true)
    this.pos += 4
    if (length > this.remaining) this.fail(`Truncated ${label}`, start)
    const value = this.data.subarray(this.pos, this.pos + length)
    this.pos += length
    return value
  }

  bytes64(label: string, limit: number): Uint8Array {
    const start = this.base + this.pos
    const length = this.u64Limit(label, limit)
    if (length > this.remaining) this.fail(`Truncated ${label}`, start)
    const value = this.data.subarray(this.pos, this.pos + length)
    this.pos += length
    return value
  }

  skip(length: number, label: string): void {
    this.need(length, label)
    this.pos += length
  }

  mapStrStr(label: string): Record<string, string> {
    const start = this.base + this.pos
    if (this.pos + 4 > this.data.length) this.fail(`Truncated ${label} length`, start)
    const length = view(this.data).getUint32(this.pos, true)
    this.pos += 4
    if (length > this.remaining) this.fail(`Truncated ${label}`, start)
    const end = this.pos + length
    const result = Object.create(null) as Record<string, string>
    while (this.pos < end) {
      const keyOffset = this.base + this.pos
      const key = this.str(`${label} key`, end)
      const value = this.str(`${label} value`, end)
      if (Object.hasOwn(result, key)) this.fail(`Duplicate ${label} key ${key}`, keyOffset)
      result[key] = value
    }
    return result
  }

  mapU16U64(label: string, valueLimit: number): Map<number, number> {
    const start = this.base + this.pos
    const length = this.u32(`${label} length`)
    if (length % 10 !== 0) this.fail(`Invalid ${label} length ${length}`, start)
    if (length > this.remaining) this.fail(`Truncated ${label}`, start)
    const end = this.pos + length
    const result = new Map<number, number>()
    while (this.pos < end) {
      const key = this.u16(`${label} key`)
      const valueStart = this.base + this.pos
      const raw = this.u64Big(`${label} value`)
      if (raw > BigInt(valueLimit)) {
        throw new McapError(
          McapErrorCodes.LIMIT,
          `${label} value ${raw} exceeds limit ${valueLimit} at byte ${valueStart}.`,
          valueStart,
          'limit',
        )
      }
      result.set(key, Number(raw))
    }
    return result
  }

  mapU16U64Big(label: string): Map<number, bigint> {
    const start = this.base + this.pos
    const length = this.u32(`${label} length`)
    if (length % 10 !== 0) this.fail(`Invalid ${label} length ${length}`, start)
    if (length > this.remaining) this.fail(`Truncated ${label}`, start)
    const end = this.pos + length
    const result = new Map<number, bigint>()
    while (this.pos < end) {
      const key = this.u16(`${label} key`)
      const value = this.u64Big(`${label} value`)
      result.set(key, value)
    }
    return result
  }

  finish(label: string): void {
    if (this.pos !== this.data.length) {
      this.fail(`Unexpected ${this.remaining} trailing bytes in ${label}`, this.base + this.pos)
    }
  }
}

function parseHeader(p: Payload): McapHeader {
  const profile = p.str('header profile')
  const library = p.str('header library')
  return { profile, library }
}

function parseSchema(p: Payload, recordOffset: number): McapSchema {
  const id = p.u16('schema id')
  const name = p.str('schema name')
  const encoding = p.str('schema encoding')
  const data = p.bytes32('schema data')
  return { id, name, encoding, data, offset: recordOffset }
}

function parseChannel(p: Payload, recordOffset: number): McapChannel {
  const id = p.u16('channel id')
  const schemaId = p.u16('channel schema id')
  const topic = p.str('channel topic')
  const messageEncoding = p.str('channel message encoding')
  const metadata = p.mapStrStr('channel metadata')
  return { id, schemaId, topic, messageEncoding, metadata, offset: recordOffset }
}

type ParsedMessage = {
  channelId: number
  sequence: number
  logTime: bigint
  publishTime: bigint
  dataLength: number
}

function parseMessage(p: Payload, label: string): ParsedMessage {
  const channelId = p.u16(`${label} channel id`)
  const sequence = p.u32(`${label} sequence`)
  const logTime = p.u64Big(`${label} log time`)
  const publishTime = p.u64Big(`${label} publish time`)
  const dataLength = p.remaining
  p.skip(dataLength, `${label} data`)
  return { channelId, sequence, logTime, publishTime, dataLength }
}

type ParsedChunk = {
  messageStartTime: bigint
  messageEndTime: bigint
  uncompressedSize: number
  uncompressedCrc: number
  compression: string
  records: Uint8Array
}

function parseChunk(p: Payload): ParsedChunk {
  const messageStartTime = p.u64Big('chunk message start time')
  const messageEndTime = p.u64Big('chunk message end time')
  const uncompressedSize = p.u64Limit('chunk uncompressed size', McapLimits.maxChunkUncompressedBytes)
  const uncompressedCrc = p.u32('chunk uncompressed crc')
  const compression = p.str('chunk compression')
  const records = p.bytes64('chunk records', McapLimits.maxChunkRecordBytes)
  return {
    messageStartTime,
    messageEndTime,
    uncompressedSize,
    uncompressedCrc,
    compression,
    records,
  }
}

function requireSupportedCompression(compression: string, offset: number): void {
  if (compression === '' || compression === 'lz4') return
  throw new McapError(
    McapErrorCodes.UNSUPPORTED_COMPRESSION,
    `Unsupported chunk compression "${compression}" at byte ${offset}.`,
    offset,
    'unsupported',
  )
}

type MessageIndexEntry = { logTime: bigint; offsetInChunk: number }

function parseMessageIndexEntries(
  p: Payload,
  offset: number,
): { channelId: number; entries: MessageIndexEntry[] } {
  const channelId = p.u16('message index channel id')
  const length = p.u32('message index records length')
  if (length % 16 !== 0) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message index records length ${length} is not a multiple of 16 at byte ${offset}.`,
      offset,
    )
  }
  if (length > p.remaining) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Truncated message index records at byte ${offset}.`,
      offset,
    )
  }
  const count = length / 16
  if (count > McapLimits.maxIndexEntries) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Message index entry count ${count} exceeds limit ${McapLimits.maxIndexEntries} at byte ${offset}.`,
      offset,
      'limit',
    )
  }
  const entries: MessageIndexEntry[] = []
  for (let i = 0; i < count; i++) {
    const logTime = p.u64Big('message index log time')
    const offsetInChunk = p.u64Limit('message index offset', McapLimits.maxChunkUncompressedBytes)
    entries.push({ logTime, offsetInChunk })
  }
  return { channelId, entries }
}

function validateMessageIndex(p: Payload, offset: number): void {
  const channelId = p.u16('message index channel id')
  const length = p.u32('message index records length')
  if (length % 16 !== 0) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message index records length ${length} is not a multiple of 16 at byte ${offset}.`,
      offset,
    )
  }
  if (length > p.remaining) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message index for channel ${channelId} has inconsistent records length at byte ${offset}.`,
      offset,
    )
  }
  p.skip(length, 'message index records')
}

type ParsedChunkIndex = {
  messageStartTime: bigint
  messageEndTime: bigint
  chunkStartOffset: number
  chunkLength: number
  messageIndexOffsets: Map<number, number>
  messageIndexLength: number
  compression: string
  compressedSize: number
  uncompressedSize: number
  offset: number
}

function parseChunkIndex(p: Payload, recordOffset: number): ParsedChunkIndex {
  const messageStartTime = p.u64Big('chunk index message start time')
  const messageEndTime = p.u64Big('chunk index message end time')
  const chunkStartOffset = p.u64Limit('chunk index chunk start offset', MAX_SAFE)
  const chunkLength = p.u64Limit('chunk index chunk length', McapLimits.maxChunkRecordBytes + 9)
  const messageIndexOffsets = p.mapU16U64('chunk index message index offsets', MAX_SAFE)
  const messageIndexLength = p.u64Limit('chunk index message index length', McapLimits.maxChunkRecordBytes)
  const compression = p.str('chunk index compression')
  const compressedSize = p.u64Limit('chunk index compressed size', McapLimits.maxChunkRecordBytes)
  const uncompressedSize = p.u64Limit(
    'chunk index uncompressed size',
    McapLimits.maxChunkUncompressedBytes,
  )
  return {
    messageStartTime,
    messageEndTime,
    chunkStartOffset,
    chunkLength,
    messageIndexOffsets,
    messageIndexLength,
    compression,
    compressedSize,
    uncompressedSize,
    offset: recordOffset,
  }
}

function parseAttachment(
  p: Payload,
): { logTime: bigint; createTime: bigint; name: string; mediaType: string; dataSize: number } {
  const logTime = p.u64Big('attachment log time')
  const createTime = p.u64Big('attachment create time')
  const name = p.str('attachment name')
  const mediaType = p.str('attachment media type')
  const dataStart = p.base + p.pos
  const length = p.u64Limit('attachment data length', McapLimits.maxRecordBytes)
  if (length > p.remaining) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Truncated attachment data at byte ${dataStart}.`,
      dataStart,
    )
  }
  p.skip(length, 'attachment data')
  p.u32('attachment crc')
  return { logTime, createTime, name, mediaType, dataSize: length }
}

function parseAttachmentIndex(p: Payload): McapAttachmentIndex {
  const offset = p.u64Limit('attachment index offset', MAX_SAFE)
  const length = p.u64Limit('attachment index length', McapLimits.maxRecordBytes + 9)
  const logTime = p.u64Big('attachment index log time')
  const createTime = p.u64Big('attachment index create time')
  const dataSize = p.u64Limit('attachment index data size', McapLimits.maxRecordBytes)
  const name = p.str('attachment index name')
  const mediaType = p.str('attachment index media type')
  return { offset, length, logTime, createTime, dataSize, name, mediaType }
}

function parseMetadata(p: Payload): { name: string } {
  const name = p.str('metadata name')
  p.mapStrStr('metadata')
  return { name }
}

function parseMetadataIndex(p: Payload): McapMetadataIndex {
  const offset = p.u64Limit('metadata index offset', MAX_SAFE)
  const length = p.u64Limit('metadata index length', McapLimits.maxRecordBytes + 9)
  const name = p.str('metadata index name')
  return { offset, length, name }
}

function parseStatistics(p: Payload, recordOffset: number): McapStatistics {
  const messageCount = p.u64Big('statistics message count')
  const schemaCount = p.u16('statistics schema count')
  const channelCount = p.u32('statistics channel count')
  const attachmentCount = p.u32('statistics attachment count')
  const metadataCount = p.u32('statistics metadata count')
  const chunkCount = p.u32('statistics chunk count')
  const messageStartTime = p.u64Big('statistics message start time')
  const messageEndTime = p.u64Big('statistics message end time')
  const channelMessageCounts = p.mapU16U64Big('statistics channel message counts')
  return {
    messageCount,
    schemaCount,
    channelCount,
    attachmentCount,
    metadataCount,
    chunkCount,
    messageStartTime,
    messageEndTime,
    channelMessageCounts,
    offset: recordOffset,
  }
}

type ParsedSummaryOffset = { groupOpcode: number; groupStart: number; groupLength: number }

function parseSummaryOffset(p: Payload): ParsedSummaryOffset {
  const groupOpcode = p.u8('summary offset group opcode')
  const groupStart = p.u64Limit('summary offset group start', MAX_SAFE)
  const groupLength = p.u64Limit('summary offset group length', MAX_SAFE)
  return { groupOpcode, groupStart, groupLength }
}

function sameSchema(a: McapSchema, b: McapSchema): boolean {
  return a.id === b.id && a.name === b.name && a.encoding === b.encoding && bytesEqual(a.data, b.data)
}

function sameChannel(a: McapChannel, b: McapChannel): boolean {
  if (a.id !== b.id || a.schemaId !== b.schemaId || a.topic !== b.topic) return false
  if (a.messageEncoding !== b.messageEncoding) return false
  const aKeys = Object.keys(a.metadata)
  const bKeys = Object.keys(b.metadata)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((key) => Object.hasOwn(b.metadata, key) && a.metadata[key] === b.metadata[key])
}

type MessageInput = {
  channelId: number
  sequence: number | null
  logTime: bigint
  publishTime: bigint | null
  chunkIndex: number
  position: number
  length: number
  offset: number
}

class ChannelBuilder {
  count = 0

  private capacity = 0
  private logTimes = new BigUint64Array(0)
  private publishTimes: BigUint64Array | null = null
  private sequences: Uint32Array | null = null
  private chunkIndexes = new Int32Array(0)
  private positions = new Float64Array(0)
  private lengths: Uint32Array | null = null
  private metaKnown: boolean | null = null
  private sorted = true
  private lastLog = 0n

  private ensure(need: number): void {
    if (need <= this.capacity) return
    let next = this.capacity === 0 ? 16 : this.capacity
    while (next < need) next = Math.min(McapLimits.maxMessages, next * 2)
    const count = this.count
    const logTimes = new BigUint64Array(next)
    if (count > 0) logTimes.set(this.logTimes.subarray(0, count))
    this.logTimes = logTimes
    const chunkIndexes = new Int32Array(next)
    if (count > 0) chunkIndexes.set(this.chunkIndexes.subarray(0, count))
    this.chunkIndexes = chunkIndexes
    const positions = new Float64Array(next)
    if (count > 0) positions.set(this.positions.subarray(0, count))
    this.positions = positions
    if (this.publishTimes) {
      const publishTimes = new BigUint64Array(next)
      if (count > 0) publishTimes.set(this.publishTimes.subarray(0, count))
      this.publishTimes = publishTimes
    }
    if (this.sequences) {
      const sequences = new Uint32Array(next)
      if (count > 0) sequences.set(this.sequences.subarray(0, count))
      this.sequences = sequences
    }
    if (this.lengths) {
      const lengths = new Uint32Array(next)
      if (count > 0) lengths.set(this.lengths.subarray(0, count))
      this.lengths = lengths
    }
    this.capacity = next
  }

  push(message: MessageInput): void {
    const meta = message.sequence !== null
    if (this.metaKnown === null) this.metaKnown = meta
    else if (this.metaKnown !== meta) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Mixed message metadata at byte ${message.offset}.`,
        message.offset,
      )
    }
    this.ensure(this.count + 1)
    if (this.metaKnown) {
      if (!this.publishTimes) this.publishTimes = new BigUint64Array(this.capacity)
      if (!this.sequences) this.sequences = new Uint32Array(this.capacity)
      this.publishTimes[this.count] = message.publishTime ?? 0n
      this.sequences[this.count] = message.sequence ?? 0
    }
    if (message.chunkIndex < 0 && !this.lengths) this.lengths = new Uint32Array(this.capacity)
    if (this.count > 0 && message.logTime < this.lastLog) this.sorted = false
    this.lastLog = message.logTime
    this.logTimes[this.count] = message.logTime
    this.chunkIndexes[this.count] = message.chunkIndex
    this.positions[this.count] = message.position
    if (this.lengths) this.lengths[this.count] = message.chunkIndex < 0 ? message.length : 0
    this.count++
  }

  private sortIfNeeded(): void {
    if (this.sorted || this.count < 2) return
    const n = this.count
    const order = new Uint32Array(n)
    for (let i = 0; i < n; i++) order[i] = i
    const logs = this.logTimes
    order.sort((a, b) => {
      const x = logs[a]
      const y = logs[b]
      if (x < y) return -1
      if (x > y) return 1
      return a - b
    })
    const visited = new Uint8Array(n)
    const hasMeta = this.metaKnown === true
    const publishTimes = hasMeta ? this.publishTimes : null
    const sequences = hasMeta ? this.sequences : null
    const lengths = this.lengths
    const chunkIndexes = this.chunkIndexes
    const positions = this.positions
    for (let start = 0; start < n; start++) {
      if (visited[start]) continue
      const tempLog = logs[start]
      const tempChunk = chunkIndexes[start]
      const tempPosition = positions[start]
      const tempPublish = publishTimes ? publishTimes[start] : 0n
      const tempSequence = sequences ? sequences[start] : 0
      const tempLength = lengths ? lengths[start] : 0
      let current = start
      while (true) {
        visited[current] = 1
        const source = order[current]
        if (source === start) {
          logs[current] = tempLog
          chunkIndexes[current] = tempChunk
          positions[current] = tempPosition
          if (publishTimes) publishTimes[current] = tempPublish
          if (sequences) sequences[current] = tempSequence
          if (lengths) lengths[current] = tempLength
          break
        }
        logs[current] = logs[source]
        chunkIndexes[current] = chunkIndexes[source]
        positions[current] = positions[source]
        if (publishTimes) publishTimes[current] = publishTimes[source]
        if (sequences) sequences[current] = sequences[source]
        if (lengths) lengths[current] = lengths[source]
        current = source
      }
    }
    this.sorted = true
  }

  private buildRef(channelId: number, chunks: McapChunkRef[], index: number): McapMessageRef {
    const logTime = this.logTimes[index]
    const metaKnown = this.metaKnown === true
    const sequence = metaKnown && this.sequences ? this.sequences[index] : null
    const publishTime = metaKnown && this.publishTimes ? this.publishTimes[index] : null
    const chunkIndex = this.chunkIndexes[index]
    if (chunkIndex >= 0) {
      const chunk = chunks[chunkIndex]
      return {
        channelId,
        sequence,
        logTime,
        publishTime,
        offset: chunk.offset,
        location: { kind: 'chunk', chunk, offsetInChunk: this.positions[index] },
      }
    }
    const dataOffset = this.positions[index]
    const dataLength = this.lengths ? this.lengths[index] : 0
    return {
      channelId,
      sequence,
      logTime,
      publishTime,
      offset: dataOffset - 31,
      location: { kind: 'file', offset: dataOffset - 31, dataOffset, dataLength },
    }
  }

  toList(channelId: number, chunks: McapChunkRef[]): McapMessageRef[] {
    this.sortIfNeeded()
    const count = this.count
    let self: McapMessageRef[] = []
    const build = (index: number): McapMessageRef => this.buildRef(channelId, chunks, index)
    const target: Record<PropertyKey, unknown> = {}
    self = new Proxy(target, {
      get(_target, property) {
        if (property === 'length') return count
        if (property === Symbol.iterator) {
          return function* () {
            for (let i = 0; i < count; i++) yield build(i)
          }
        }
        if (typeof property !== 'string') return undefined
        if (property === 'at') {
          return (index: number) => {
            const i = index < 0 ? count + index : index
            return i >= 0 && i < count ? build(i) : undefined
          }
        }
        if (property === 'map') {
          return (callback: (ref: McapMessageRef, index: number, array: McapMessageRef[]) => unknown) => {
            const out = new Array<unknown>(count)
            for (let i = 0; i < count; i++) out[i] = callback(build(i), i, self)
            return out
          }
        }
        if (property === 'forEach') {
          return (callback: (ref: McapMessageRef, index: number, array: McapMessageRef[]) => void) => {
            for (let i = 0; i < count; i++) callback(build(i), i, self)
          }
        }
        if (property === 'filter') {
          return (callback: (ref: McapMessageRef, index: number, array: McapMessageRef[]) => unknown) => {
            const out: McapMessageRef[] = []
            for (let i = 0; i < count; i++) {
              const ref = build(i)
              if (callback(ref, i, self)) out.push(ref)
            }
            return out
          }
        }
        if (property === 'slice') {
          return (start = 0, end = count) => {
            const from = Math.max(start < 0 ? count + start : start, 0)
            const to = Math.min(end < 0 ? count + end : end, count)
            const out: McapMessageRef[] = []
            for (let i = from; i < to; i++) out.push(build(i))
            return out
          }
        }
        if (property === 'indexOf') {
          return (ref: McapMessageRef) => {
            for (let i = 0; i < count; i++) if (build(i) === ref) return i
            return -1
          }
        }
        if (property === 'some') {
          return (callback: (ref: McapMessageRef, index: number, array: McapMessageRef[]) => unknown) => {
            for (let i = 0; i < count; i++) if (callback(build(i), i, self)) return true
            return false
          }
        }
        if (property === 'every') {
          return (callback: (ref: McapMessageRef, index: number, array: McapMessageRef[]) => unknown) => {
            for (let i = 0; i < count; i++) if (!callback(build(i), i, self)) return false
            return true
          }
        }
        if (property === 'find') {
          return (callback: (ref: McapMessageRef, index: number, array: McapMessageRef[]) => unknown) => {
            for (let i = 0; i < count; i++) {
              const ref = build(i)
              if (callback(ref, i, self)) return ref
            }
            return undefined
          }
        }
        if (property === 'toArray' || property === 'values') {
          return () => {
            const out: McapMessageRef[] = []
            for (let i = 0; i < count; i++) out.push(build(i))
            return out
          }
        }
        if (property === 'keys') {
          return function* () {
            for (let i = 0; i < count; i++) yield i
          }
        }
        if (property === 'entries') {
          return function* () {
            for (let i = 0; i < count; i++) yield [i, build(i)]
          }
        }
        if (property === 'join') {
          return (separator = ',') => {
            const parts: string[] = []
            for (let i = 0; i < count; i++) parts.push(String(build(i)))
            return parts.join(separator)
          }
        }
        if (property === 'reduce') {
          return (
            callback: (
              accumulator: unknown,
              ref: McapMessageRef,
              index: number,
              array: McapMessageRef[],
            ) => unknown,
            ...rest: unknown[]
          ) => {
            let index = 0
            let accumulator: unknown
            if (rest.length === 0) {
              if (count === 0) return undefined
              accumulator = build(0)
              index = 1
            } else {
              accumulator = rest[0]
            }
            for (; index < count; index++) accumulator = callback(accumulator, build(index), index, self)
            return accumulator
          }
        }
        if (property !== '') {
          const index = Number(property)
          if (Number.isInteger(index) && String(index) === property && index >= 0 && index < count) {
            return build(index)
          }
        }
        return undefined
      },
      has(_target, property) {
        if (property === 'length' || property === Symbol.iterator) return true
        if (typeof property === 'string') {
          const index = Number(property)
          if (Number.isInteger(index) && String(index) === property) return index >= 0 && index < count
        }
        return false
      },
    }) as unknown as McapMessageRef[]
    return self
  }
}

type IndexState = {
  schemas: Map<number, McapSchema>
  channels: Map<number, McapChannel>
  metadata: McapMetadataIndex[]
  attachments: McapAttachmentIndex[]
  metadataOffsets: Set<number>
  attachmentOffsets: Set<number>
  messages: Map<number, ChannelBuilder>
  chunks: McapChunkRef[]
  messageCount: number
  minLogTime: bigint | null
  maxLogTime: bigint | null
}

function newState(): IndexState {
  return {
    schemas: new Map(),
    channels: new Map(),
    metadata: [],
    attachments: [],
    metadataOffsets: new Set(),
    attachmentOffsets: new Set(),
    messages: new Map(),
    chunks: [],
    messageCount: 0,
    minLogTime: null,
    maxLogTime: null,
  }
}

function addSchema(state: IndexState, schema: McapSchema): void {
  if (schema.id === 0) return
  const existing = state.schemas.get(schema.id)
  if (existing) {
    if (!sameSchema(existing, schema)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Schema ${schema.id} conflicts with an earlier schema at byte ${schema.offset}.`,
        schema.offset,
      )
    }
    return
  }
  if (state.schemas.size >= McapLimits.maxSchemas) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Schema count exceeds limit ${McapLimits.maxSchemas} at byte ${schema.offset}.`,
      schema.offset,
      'limit',
    )
  }
  state.schemas.set(schema.id, schema)
}

function addChannel(state: IndexState, channel: McapChannel): void {
  const existing = state.channels.get(channel.id)
  if (existing) {
    if (!sameChannel(existing, channel)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Channel ${channel.id} conflicts with an earlier channel at byte ${channel.offset}.`,
        channel.offset,
      )
    }
    return
  }
  if (state.channels.size >= McapLimits.maxChannels) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Channel count exceeds limit ${McapLimits.maxChannels} at byte ${channel.offset}.`,
      channel.offset,
      'limit',
    )
  }
  state.channels.set(channel.id, channel)
}

function addMessage(state: IndexState, message: MessageInput): void {
  if (!state.channels.has(message.channelId)) {
    throw new McapError(
      McapErrorCodes.MISSING_CHANNEL,
      `Message references unknown channel ${message.channelId} at byte ${message.offset}.`,
      message.offset,
      'missing',
    )
  }
  if (state.messageCount >= McapLimits.maxMessages) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Message count exceeds limit ${McapLimits.maxMessages} at byte ${message.offset}.`,
      message.offset,
      'limit',
    )
  }
  let builder = state.messages.get(message.channelId)
  if (!builder) {
    builder = new ChannelBuilder()
    state.messages.set(message.channelId, builder)
  }
  builder.push(message)
  state.messageCount++
  if (state.minLogTime === null || message.logTime < state.minLogTime) state.minLogTime = message.logTime
  if (state.maxLogTime === null || message.logTime > state.maxLogTime) state.maxLogTime = message.logTime
}

function addMetadataIndex(state: IndexState, entry: McapMetadataIndex, offset: number): void {
  if (state.metadataOffsets.has(entry.offset)) return
  if (state.metadata.length >= McapLimits.maxMetadata) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Metadata count exceeds limit ${McapLimits.maxMetadata} at byte ${offset}.`,
      offset,
      'limit',
    )
  }
  state.metadataOffsets.add(entry.offset)
  state.metadata.push(entry)
}

function addAttachmentIndex(state: IndexState, entry: McapAttachmentIndex, offset: number): void {
  if (state.attachmentOffsets.has(entry.offset)) return
  if (state.attachments.length >= McapLimits.maxAttachments) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Attachment count exceeds limit ${McapLimits.maxAttachments} at byte ${offset}.`,
      offset,
      'limit',
    )
  }
  state.attachmentOffsets.add(entry.offset)
  state.attachments.push(entry)
}

function finalizeMessages(state: IndexState, strict: boolean): Map<number, McapMessageRef[]> {
  const messages = new Map<number, McapMessageRef[]>()
  for (const channel of state.channels.values()) messages.set(channel.id, [])
  for (const [channelId, builder] of state.messages) {
    if (!state.channels.has(channelId)) {
      throw new McapError(
        McapErrorCodes.MISSING_CHANNEL,
        `Message references unknown channel ${channelId}.`,
        0,
        'missing',
      )
    }
    messages.set(channelId, builder.toList(channelId, state.chunks))
  }
  if (strict) {
    for (const channel of state.channels.values()) {
      if (channel.schemaId !== 0 && !state.schemas.has(channel.schemaId)) {
        throw new McapError(
          McapErrorCodes.MISSING_SCHEMA,
          `Channel ${channel.id} references missing schema ${channel.schemaId} at byte ${channel.offset}.`,
          channel.offset,
          'missing',
        )
      }
    }
  }
  return messages
}

function validateStatistics(
  state: IndexState,
  statistics: McapStatistics,
  chunkCount: number,
): string | null {
  if (statistics.messageCount !== BigInt(state.messageCount)) {
    return `Statistics message count ${statistics.messageCount} does not match ${state.messageCount}`
  }
  if (statistics.schemaCount !== state.schemas.size) {
    return `Statistics schema count ${statistics.schemaCount} does not match ${state.schemas.size}`
  }
  if (statistics.channelCount !== state.channels.size) {
    return `Statistics channel count ${statistics.channelCount} does not match ${state.channels.size}`
  }
  if (statistics.attachmentCount !== state.attachments.length) {
    return `Statistics attachment count ${statistics.attachmentCount} does not match ${state.attachments.length}`
  }
  if (statistics.metadataCount !== state.metadata.length) {
    return `Statistics metadata count ${statistics.metadataCount} does not match ${state.metadata.length}`
  }
  if (statistics.chunkCount !== chunkCount) {
    return `Statistics chunk count ${statistics.chunkCount} does not match ${chunkCount}`
  }
  if (state.messageCount === 0) {
    if (statistics.messageStartTime !== 0n || statistics.messageEndTime !== 0n) {
      return `Statistics message times do not match an empty message set`
    }
  } else if (
    statistics.messageStartTime !== state.minLogTime ||
    statistics.messageEndTime !== state.maxLogTime
  ) {
    return `Statistics message times ${statistics.messageStartTime}..${statistics.messageEndTime} do not match ${state.minLogTime}..${state.maxLogTime}`
  }
  if (statistics.channelMessageCounts.size > 0) {
    for (const [channelId, count] of statistics.channelMessageCounts) {
      if (!state.channels.has(channelId)) {
        return `Statistics channel ${channelId} is missing from the file`
      }
      const actual = BigInt(state.messages.get(channelId)?.count ?? 0)
      if (count !== actual) {
        return `Statistics channel ${channelId} count ${count} does not match ${actual}`
      }
    }
    for (const channelId of state.channels.keys()) {
      const actual = state.messages.get(channelId)?.count ?? 0
      if (actual > 0 && !statistics.channelMessageCounts.has(channelId)) {
        return `Statistics channel ${channelId} count is missing`
      }
    }
  }
  return null
}
function lz4Error(message: string, offset: number): never {
  throw new McapError(McapErrorCodes.INVALID_RECORD, `Invalid LZ4 chunk at byte ${offset}: ${message}.`, offset)
}

function xxh32(data: Uint8Array, seed = 0): number {
  const P1 = 2654435761
  const P2 = 2246822519
  const P3 = 3266489917
  const P4 = 668265263
  const P5 = 374761393
  const rotl = (value: number, bits: number) => ((value << bits) | (value >>> (32 - bits))) >>> 0
  const read32 = (pos: number) => {
    if (pos + 4 > data.length) lz4Error('truncated checksum input', 0)
    return (
      (data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16) | (data[pos + 3] << 24)) >>> 0
    )
  }
  let pos = 0
  let hash: number
  if (data.length >= 16) {
    let v1 = (seed + P1 + P2) >>> 0
    let v2 = (seed + P2) >>> 0
    let v3 = seed >>> 0
    let v4 = (seed - P1) >>> 0
    const round = (acc: number, input: number) => {
      let value = (acc + Math.imul(input, P2)) >>> 0
      value = rotl(value, 13)
      return Math.imul(value, P1) >>> 0
    }
    while (pos <= data.length - 16) {
      v1 = round(v1, read32(pos))
      v2 = round(v2, read32(pos + 4))
      v3 = round(v3, read32(pos + 8))
      v4 = round(v4, read32(pos + 12))
      pos += 16
    }
    hash = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) >>> 0
  } else {
    hash = (seed + P5) >>> 0
  }
  hash = (hash + data.length) >>> 0
  while (pos <= data.length - 4) {
    hash = (hash + Math.imul(read32(pos), P3)) >>> 0
    hash = Math.imul(rotl(hash, 17), P4) >>> 0
    pos += 4
  }
  while (pos < data.length) {
    hash = (hash + Math.imul(data[pos], P5)) >>> 0
    hash = Math.imul(rotl(hash, 11), P1) >>> 0
    pos++
  }
  hash ^= hash >>> 15
  hash = Math.imul(hash, P2) >>> 0
  hash ^= hash >>> 13
  hash = Math.imul(hash, P3) >>> 0
  hash ^= hash >>> 16
  return hash >>> 0
}

function lz4Block(
  input: Uint8Array,
  start: number,
  length: number,
  output: Uint8Array,
  outputStart: number,
  windowStart: number,
  offset: number,
): number {
  const end = start + length
  let ip = start
  let op = outputStart
  while (ip < end) {
    const token = input[ip++]
    let literalLength = token >>> 4
    if (literalLength === 15) {
      while (true) {
        if (ip >= end) lz4Error('truncated literal length', offset)
        const extra = input[ip++]
        literalLength += extra
        if (extra !== 255) break
      }
    }
    if (ip + literalLength > end) lz4Error('literal length exceeds block', offset)
    if (op + literalLength > output.length) lz4Error('output exceeds declared size', offset)
    output.set(input.subarray(ip, ip + literalLength), op)
    ip += literalLength
    op += literalLength
    if (ip === end) break
    if (ip + 2 > end) lz4Error('truncated match offset', offset)
    const matchOffset = input[ip] | (input[ip + 1] << 8)
    ip += 2
    if (matchOffset === 0 || matchOffset > op - windowStart) lz4Error('invalid match offset', offset)
    let matchLength = (token & 0x0f) + 4
    if ((token & 0x0f) === 15) {
      while (true) {
        if (ip >= end) lz4Error('truncated match length', offset)
        const extra = input[ip++]
        matchLength += extra
        if (extra !== 255) break
      }
    }
    if (op + matchLength > output.length) lz4Error('match exceeds declared size', offset)
    const match = op - matchOffset
    for (let i = 0; i < matchLength; i++) output[op + i] = output[match + i]
    op += matchLength
  }
  return op
}

function decompressLz4(input: Uint8Array, expected: number, offset: number): Uint8Array {
  const output = new Uint8Array(expected)
  let op = 0
  let ip = 0
  if (input.length === 0) lz4Error('empty frame', offset)
  while (ip < input.length) {
    if (ip + 4 > input.length) lz4Error('truncated frame magic', offset)
    const magic = view(input).getUint32(ip, true)
    ip += 4
    if ((magic & 0xfffffff0) === 0x184d2a50) {
      if (ip + 4 > input.length) lz4Error('truncated skippable frame', offset)
      const skip = view(input).getUint32(ip, true)
      ip += 4
      if (skip > input.length - ip) lz4Error('skippable frame exceeds input', offset)
      ip += skip
      continue
    }
    if (magic !== 0x184d2204) lz4Error('invalid frame magic', offset)
    const frameStartOp = op
    if (ip + 3 > input.length) lz4Error('truncated frame header', offset)
    const headerStart = ip
    const flg = input[ip++]
    const bd = input[ip++]
    if ((flg >> 6) !== 1) lz4Error('unsupported frame version', offset)
    if (((flg >> 1) & 1) !== 0) lz4Error('reserved frame flag set', offset)
    if (((bd >> 7) & 1) !== 0 || (bd & 0x0f) !== 0) lz4Error('reserved frame descriptor bits set', offset)
    const blockIndependence = ((flg >> 5) & 1) === 1
    const blockChecksum = ((flg >> 4) & 1) === 1
    const contentSize = ((flg >> 3) & 1) === 1
    const contentChecksum = ((flg >> 2) & 1) === 1
    const dictId = (flg & 1) === 1
    if (dictId) lz4Error('dictionary frames are not supported', offset)
    const blockCode = (bd >> 4) & 7
    if (blockCode < 4 || blockCode > 7) lz4Error('invalid block maximum size', offset)
    const blockMax = 1 << (2 * blockCode + 8)
    let declaredSize: bigint | null = null
    if (contentSize) {
      if (ip + 8 > input.length) lz4Error('truncated content size', offset)
      declaredSize = view(input).getBigUint64(ip, true)
      ip += 8
    }
    const headerChecksum = input[ip++]
    const computedHeaderChecksum = (xxh32(input.subarray(headerStart, ip - 1)) >>> 8) & 0xff
    if (computedHeaderChecksum !== headerChecksum) lz4Error('frame header checksum mismatch', offset)
    while (true) {
      if (ip + 4 > input.length) lz4Error('truncated block size', offset)
      const rawSize = view(input).getUint32(ip, true)
      ip += 4
      if (rawSize === 0) {
        if (contentChecksum) {
          if (ip + 4 > input.length) lz4Error('truncated content checksum', offset)
          const expectedChecksum = view(input).getUint32(ip, true)
          ip += 4
          if (xxh32(output.subarray(frameStartOp, op)) !== expectedChecksum) {
            lz4Error('content checksum mismatch', offset)
          }
        }
        if (declaredSize !== null && declaredSize !== BigInt(op - frameStartOp)) {
          lz4Error('content size does not match frame size', offset)
        }
        break
      }
      const uncompressed = (rawSize & 0x80000000) !== 0
      const blockSize = rawSize & 0x7fffffff
      if (blockSize > blockMax) lz4Error('block exceeds maximum size', offset)
      if (blockSize > input.length - ip) lz4Error('block extends past input', offset)
      const blockStart = ip
      const blockOutputStart = op
      if (uncompressed) {
        if (op + blockSize > output.length) lz4Error('block exceeds declared size', offset)
        output.set(input.subarray(ip, ip + blockSize), op)
        op += blockSize
        ip += blockSize
      } else {
        const windowStart = blockIndependence ? op : frameStartOp
        op = lz4Block(input, ip, blockSize, output, op, windowStart, offset)
        ip += blockSize
      }
      if (op - blockOutputStart > blockMax) lz4Error('block output exceeds maximum size', offset)
      if (blockChecksum) {
        if (ip + 4 > input.length) lz4Error('truncated block checksum', offset)
        const expectedChecksum = view(input).getUint32(ip, true)
        ip += 4
        if (xxh32(input.subarray(blockStart, blockStart + blockSize)) !== expectedChecksum) {
          lz4Error('block checksum mismatch', offset)
        }
      }
    }
  }
  if (op !== expected) lz4Error(`uncompressed size ${op} does not match declared ${expected}`, offset)
  return output
}

function decodeChunkRecords(chunk: ParsedChunk, offset: number): Uint8Array {
  requireSupportedCompression(chunk.compression, offset)
  let records: Uint8Array
  if (chunk.compression === 'lz4') {
    records = decompressLz4(chunk.records, chunk.uncompressedSize, offset)
  } else {
    if (chunk.records.length !== chunk.uncompressedSize) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Chunk uncompressed size ${chunk.records.length} does not match declared ${chunk.uncompressedSize} at byte ${offset}.`,
        offset,
      )
    }
    records = chunk.records
  }
  if (chunk.uncompressedCrc !== 0 && crc32(records) !== chunk.uncompressedCrc) {
    throw new McapError(
      McapErrorCodes.CRC_MISMATCH,
      `Chunk CRC mismatch at byte ${offset}.`,
      offset,
    )
  }
  return records
}

type ChunkContents = {
  schemas: McapSchema[]
  channels: McapChannel[]
  messages: {
    channelId: number
    sequence: number
    logTime: bigint
    publishTime: bigint
    offsetInChunk: number
  }[]
}

function parseChunkContents(records: Uint8Array, chunk: McapChunkRef, state: IndexState): ChunkContents {
  const contents: ChunkContents = { schemas: [], channels: [], messages: [] }
  const localSchemas = new Map<number, McapSchema>()
  const localChannels = new Map<number, McapChannel>()
  const dv = view(records)
  let cursor = 0
  while (cursor < records.length) {
    if (records.length - cursor < 9) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Truncated chunk record header at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
    const opcode = records[cursor]
    if (opcode !== 0x03 && opcode !== 0x04 && opcode !== 0x05) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Illegal record opcode 0x${opcode.toString(16)} inside chunk at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
    const lengthBig = dv.getBigUint64(cursor + 1, true)
    if (lengthBig > BigInt(records.length - cursor - 9)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Chunk record extends past chunk data at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
    const length = Number(lengthBig)
    const payloadStart = cursor + 9
    const payload = new Payload(records.subarray(payloadStart, payloadStart + length), chunk.offset)
    if (opcode === 0x03) {
      const schema = parseSchema(payload, chunk.offset)
      if (schema.id !== 0) {
        const existing = state.schemas.get(schema.id) ?? localSchemas.get(schema.id)
        if (existing) {
          if (!sameSchema(existing, schema)) {
            throw new McapError(
              McapErrorCodes.INVALID_RECORD,
              `Schema ${schema.id} conflicts with an earlier schema inside chunk at byte ${chunk.offset}.`,
              chunk.offset,
            )
          }
        } else {
          localSchemas.set(schema.id, schema)
          contents.schemas.push(schema)
        }
      }
    } else if (opcode === 0x04) {
      const channel = parseChannel(payload, chunk.offset)
      const existing = state.channels.get(channel.id) ?? localChannels.get(channel.id)
      if (existing) {
        if (!sameChannel(existing, channel)) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Channel ${channel.id} conflicts with an earlier channel inside chunk at byte ${chunk.offset}.`,
            chunk.offset,
          )
        }
      } else {
        localChannels.set(channel.id, channel)
        contents.channels.push(channel)
      }
    } else {
      const message = parseMessage(payload, 'message')
      if (!state.channels.has(message.channelId) && !localChannels.has(message.channelId)) {
        throw new McapError(
          McapErrorCodes.MISSING_CHANNEL,
          `Chunk message references unknown channel ${message.channelId} at byte ${chunk.offset}.`,
          chunk.offset,
          'missing',
        )
      }
      contents.messages.push({
        channelId: message.channelId,
        sequence: message.sequence,
        logTime: message.logTime,
        publishTime: message.publishTime,
        offsetInChunk: cursor,
      })
    }
    cursor = payloadStart + length
  }
  if (cursor !== records.length) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Chunk records do not fill chunk data at byte ${chunk.offset}.`,
      chunk.offset,
    )
  }
  return contents
}

function applyChunkContents(
  state: IndexState,
  contents: ChunkContents,
  chunk: McapChunkRef,
): void {
  if (state.schemas.size + contents.schemas.length > McapLimits.maxSchemas) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Schema count exceeds limit ${McapLimits.maxSchemas} at byte ${chunk.offset}.`,
      chunk.offset,
      'limit',
    )
  }
  if (state.channels.size + contents.channels.length > McapLimits.maxChannels) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Channel count exceeds limit ${McapLimits.maxChannels} at byte ${chunk.offset}.`,
      chunk.offset,
      'limit',
    )
  }
  if (state.messageCount + contents.messages.length > McapLimits.maxMessages) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Message count exceeds limit ${McapLimits.maxMessages} at byte ${chunk.offset}.`,
      chunk.offset,
      'limit',
    )
  }
  for (const schema of contents.schemas) {
    const existing = state.schemas.get(schema.id)
    if (existing && !sameSchema(existing, schema)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Schema ${schema.id} conflicts with an earlier schema at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
  }
  for (const channel of contents.channels) {
    const existing = state.channels.get(channel.id)
    if (existing && !sameChannel(existing, channel)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Channel ${channel.id} conflicts with an earlier channel at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
  }
  const newChannelIds = new Set(contents.channels.map((channel) => channel.id))
  for (const message of contents.messages) {
    if (!state.channels.has(message.channelId) && !newChannelIds.has(message.channelId)) {
      throw new McapError(
        McapErrorCodes.MISSING_CHANNEL,
        `Chunk message references unknown channel ${message.channelId} at byte ${chunk.offset}.`,
        chunk.offset,
        'missing',
      )
    }
  }
  const chunkIndex = state.chunks.length
  state.chunks.push(chunk)
  for (const schema of contents.schemas) state.schemas.set(schema.id, schema)
  for (const channel of contents.channels) state.channels.set(channel.id, channel)
  for (const message of contents.messages) {
    addMessage(state, {
      channelId: message.channelId,
      sequence: message.sequence,
      logTime: message.logTime,
      publishTime: message.publishTime,
      chunkIndex,
      position: message.offsetInChunk,
      length: 0,
      offset: chunk.offset,
    })
  }
}

async function tryReadFooter(source: Source, headerEnd: number): Promise<McapFooter | null> {
  if (source.size < headerEnd + FOOTER_RECORD_BYTES + 8) return null
  const tailMagic = await readExact(source, source.size - 8, 8)
  if (!bytesEqual(tailMagic, MAGIC)) return null
  const footerOffset = source.size - 8 - FOOTER_RECORD_BYTES
  const head = await readExact(source, footerOffset, 9)
  if (head[0] !== 0x02) return null
  if (view(head).getBigUint64(1, true) !== 20n) return null
  const body = await readExact(source, footerOffset + 9, FOOTER_BODY_BYTES)
  const dv = view(body)
  const summaryStartBig = dv.getBigUint64(0, true)
  const summaryOffsetStartBig = dv.getBigUint64(8, true)
  const summaryCrc = dv.getUint32(16, true)
  if (summaryStartBig > BigInt(source.size) || summaryOffsetStartBig > BigInt(source.size)) return null
  const summaryStart = Number(summaryStartBig)
  const summaryOffsetStart = Number(summaryOffsetStartBig)
  if (summaryStart !== 0 && (summaryStart < headerEnd || summaryStart > footerOffset)) return null
  if (summaryOffsetStart !== 0) {
    if (summaryStart === 0) return null
    if (summaryOffsetStart < summaryStart || summaryOffsetStart > footerOffset) return null
  }
  const summaryEnd = summaryOffsetStart !== 0 ? summaryOffsetStart : footerOffset
  return { offset: footerOffset, summaryStart, summaryOffsetStart, summaryEnd, summaryCrc }
}

async function readMessageIndexRecord(
  source: Source,
  offset: number,
  limit: number,
): Promise<{ channelId: number; entries: MessageIndexEntry[] }> {
  if (offset < 8 || offset + 9 > limit) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message index offset ${offset} is outside the data section at byte ${offset}.`,
      offset,
    )
  }
  const head = await readExact(source, offset, 9)
  if (head[0] !== 0x07) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Expected message index record at byte ${offset}.`,
      offset,
    )
  }
  const length = bigintToLimit(
    view(head).getBigUint64(1, true),
    McapLimits.maxRecordBytes,
    'message index length',
    offset + 1,
  )
  if (length > limit - (offset + 9)) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message index record at byte ${offset} extends past the data section.`,
      offset,
    )
  }
  const payload = await readExact(source, offset + 9, length)
  return parseMessageIndexEntries(new Payload(payload, offset + 9), offset + 9)
}

function validateIndexes(state: IndexState, sourceSize: number, dataLimit: number, headerEnd: number): void {
  for (const entry of state.metadata) {
    if (entry.offset < headerEnd || entry.length < 9 || entry.offset + entry.length > dataLimit) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Metadata index points to invalid range ${entry.offset}+${entry.length}.`,
        entry.offset,
      )
    }
  }
  for (const entry of state.attachments) {
    if (entry.offset < headerEnd || entry.length < 9 || entry.offset + entry.length > dataLimit) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Attachment index points to invalid range ${entry.offset}+${entry.length}.`,
        entry.offset,
      )
    }
    if (entry.dataSize > sourceSize) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Attachment index data size ${entry.dataSize} exceeds file size at byte ${entry.offset}.`,
        entry.offset,
      )
    }
  }
}

type SummaryData = {
  schemas: Map<number, McapSchema>
  channels: Map<number, McapChannel>
  chunkIndexes: ParsedChunkIndex[]
  attachmentIndexes: McapAttachmentIndex[]
  metadataIndexes: McapMetadataIndex[]
  statistics: McapStatistics | null
}

async function parseSummarySection(
  source: Source,
  footer: McapFooter,
  headerEnd: number,
): Promise<SummaryData> {
  if (footer.summaryStart === 0) {
    throw new McapError(McapErrorCodes.INVALID_RECORD, `Missing summary section at byte ${footer.offset}.`, footer.offset)
  }
  if (footer.summaryStart < headerEnd || footer.summaryStart > footer.offset) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Summary section starts at invalid byte ${footer.summaryStart}.`,
      footer.summaryStart,
    )
  }
  if (
    footer.summaryOffsetStart !== 0 &&
    (footer.summaryOffsetStart < footer.summaryStart || footer.summaryOffsetStart > footer.offset)
  ) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Summary offset section starts at invalid byte ${footer.summaryOffsetStart}.`,
      footer.summaryOffsetStart,
    )
  }
  if (footer.summaryCrc !== 0) {
    const actual = await crcRange(source, footer.summaryStart, footer.offset + 25)
    if (actual !== footer.summaryCrc) {
      throw new McapError(
        McapErrorCodes.CRC_MISMATCH,
        `Summary CRC mismatch: expected ${footer.summaryCrc.toString(16)}, got ${actual.toString(16)} at byte ${footer.offset + 25}.`,
        footer.offset + 25,
      )
    }
  }
  const state = newState()
  const chunkIndexes: ParsedChunkIndex[] = []
  let statistics: McapStatistics | null = null
  const groups = new Map<number, ParsedSummaryOffset>()
  const seenOpcodes = new Set<number>()
  let lastOpcode = 0
  let pos = footer.summaryStart
  let recordCount = 0
  while (pos < footer.summaryEnd) {
    if (recordCount++ >= McapLimits.maxSummaryRecords) {
      throw new McapError(
        McapErrorCodes.LIMIT,
        `Summary record count exceeds limit ${McapLimits.maxSummaryRecords} at byte ${pos}.`,
        pos,
        'limit',
      )
    }
    if (footer.summaryEnd - pos < 9) {
      throw new McapError(McapErrorCodes.INVALID_RECORD, `Truncated summary record header at byte ${pos}.`, pos)
    }
    const head = await readExact(source, pos, 9)
    const opcode = head[0]
    if (!SUMMARY_OPCODES.has(opcode)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Unexpected summary record opcode ${opcode} at byte ${pos}.`,
        pos,
      )
    }
    const length = bigintToLimit(
      view(head).getBigUint64(1, true),
      McapLimits.maxRecordBytes,
      'summary record length',
      pos + 1,
    )
    if (length > footer.summaryEnd - (pos + 9)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Summary record at byte ${pos} extends past the summary section.`,
        pos,
      )
    }
    if (opcode !== lastOpcode) {
      if (lastOpcode !== 0 && seenOpcodes.has(opcode)) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Summary records are not grouped by opcode at byte ${pos}.`,
          pos,
        )
      }
      seenOpcodes.add(opcode)
      lastOpcode = opcode
      groups.set(opcode, { groupOpcode: opcode, groupStart: pos, groupLength: 0 })
    }
    const group = groups.get(opcode)
    if (group) group.groupLength += 9 + length
    const payloadOffset = pos + 9
    const payload = await readExact(source, payloadOffset, length)
    const p = new Payload(payload, payloadOffset)
    if (opcode === 0x03) {
      addSchema(state, parseSchema(p, pos))
    } else if (opcode === 0x04) {
      addChannel(state, parseChannel(p, pos))
    } else if (opcode === 0x08) {
      const parsed = parseChunkIndex(p, pos)
      requireSupportedCompression(parsed.compression, pos)
      chunkIndexes.push(parsed)
    } else if (opcode === 0x0a) {
      addAttachmentIndex(state, parseAttachmentIndex(p), pos)
    } else if (opcode === 0x0b) {
      statistics = parseStatistics(p, pos)
    } else if (opcode === 0x0d) {
      addMetadataIndex(state, parseMetadataIndex(p), pos)
    }
    pos = payloadOffset + length
  }
  if (pos !== footer.summaryEnd) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Summary records end at ${pos}, expected ${footer.summaryEnd}.`,
      pos,
    )
  }
  if (footer.summaryOffsetStart !== 0) {
    const seenGroups = new Set<number>()
    pos = footer.summaryOffsetStart
    let offsetRecords = 0
    while (pos < footer.offset) {
      if (offsetRecords++ >= McapLimits.maxSummaryRecords) {
        throw new McapError(
          McapErrorCodes.LIMIT,
          `Summary offset record count exceeds limit at byte ${pos}.`,
          pos,
          'limit',
        )
      }
      if (footer.offset - pos < 9) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Truncated summary offset header at byte ${pos}.`,
          pos,
        )
      }
      const head = await readExact(source, pos, 9)
      if (head[0] !== SUMMARY_OFFSET_OPCODE) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Expected summary offset record at byte ${pos}.`,
          pos,
        )
      }
      const length = bigintToLimit(
        view(head).getBigUint64(1, true),
        McapLimits.maxRecordBytes,
        'summary offset record length',
        pos + 1,
      )
      if (length < 17 || length > footer.offset - (pos + 9)) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Invalid summary offset record at byte ${pos}.`,
          pos,
        )
      }
      const payload = await readExact(source, pos + 9, length)
      const parsed = parseSummaryOffset(new Payload(payload, pos + 9))
      if (!SUMMARY_OPCODES.has(parsed.groupOpcode)) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Summary offset at byte ${pos} names an unknown group opcode.`,
          pos,
        )
      }
      if (parsed.groupLength === 0) {
        if (parsed.groupStart < footer.summaryStart || parsed.groupStart > footer.summaryEnd) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Empty summary offset at byte ${pos} points outside the summary section.`,
            pos,
          )
        }
      } else {
        const group = groups.get(parsed.groupOpcode)
        if (!group || group.groupStart !== parsed.groupStart || group.groupLength !== parsed.groupLength) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Summary offset at byte ${pos} does not match a summary group.`,
            pos,
          )
        }
        if (seenGroups.has(parsed.groupOpcode)) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Duplicate summary offset for opcode ${parsed.groupOpcode} at byte ${pos}.`,
            pos,
          )
        }
        seenGroups.add(parsed.groupOpcode)
      }
      pos += 9 + length
    }
    if (pos !== footer.offset) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Summary offset section ends at ${pos}, expected ${footer.offset}.`,
        pos,
      )
    }
    for (const opcode of groups.keys()) {
      if (!seenGroups.has(opcode)) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Summary offset section does not cover every summary group at byte ${footer.summaryOffsetStart}.`,
          footer.summaryOffsetStart,
        )
      }
    }
  }
  validateIndexes(state, source.size, footer.summaryStart, headerEnd)
  return {
    schemas: state.schemas,
    channels: state.channels,
    chunkIndexes,
    attachmentIndexes: state.attachments,
    metadataIndexes: state.metadata,
    statistics,
  }
}

function sortValidateChunkIndexes(
  chunkIndexes: ParsedChunkIndex[],
  headerEnd: number,
  dataLimit: number,
): ParsedChunkIndex[] {
  const sorted = [...chunkIndexes].sort((a, b) => a.chunkStartOffset - b.chunkStartOffset || a.offset - b.offset)
  let previousEnd = -1
  for (const chunk of sorted) {
    if (chunk.chunkStartOffset < headerEnd || chunk.chunkLength < 9) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Chunk index points to invalid range at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
    if (chunk.chunkStartOffset + chunk.chunkLength > dataLimit) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Chunk index range extends past the data section at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
    if (previousEnd >= 0 && chunk.chunkStartOffset < previousEnd) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Duplicate or overlapping chunk index at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
    previousEnd = chunk.chunkStartOffset + chunk.chunkLength
  }
  return sorted
}

async function buildSummaryFile(
  source: Source,
  header: McapHeader,
  footer: McapFooter,
  headerEnd: number,
  summary: SummaryData,
): Promise<McapFile | null> {
  const state = newState()
  state.schemas = summary.schemas
  state.channels = summary.channels
  state.metadata = summary.metadataIndexes
  state.attachments = summary.attachmentIndexes
  state.metadataOffsets = new Set(state.metadata.map((entry) => entry.offset))
  state.attachmentOffsets = new Set(state.attachments.map((entry) => entry.offset))
  const chunkIndexes = sortValidateChunkIndexes(summary.chunkIndexes, headerEnd, footer.summaryStart)
  if (chunkIndexes.length === 0) {
    const stats = summary.statistics
    if (!stats) return null
    const mismatch = validateStatistics(state, stats, 0)
    if (mismatch) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `${mismatch} at byte ${stats.offset}.`,
        stats.offset,
      )
    }
    return {
      header,
      schemas: state.schemas,
      channels: state.channels,
      messages: finalizeMessages(state, true),
      metadata: state.metadata,
      attachments: state.attachments,
      statistics: stats,
      status: 'complete',
      trailingBytes: 0,
      validBytes: source.size,
      index: 'summary',
      issues: [],
    }
  }
  for (const chunk of chunkIndexes) {
    if (chunk.messageIndexOffsets.size === 0) return null
  }
  for (const chunk of chunkIndexes) {
    const chunkIndex = state.chunks.length
    state.chunks.push({ offset: chunk.chunkStartOffset, length: chunk.chunkLength })
    for (const [channelId, indexOffset] of chunk.messageIndexOffsets) {
      if (indexOffset < chunk.chunkStartOffset + chunk.chunkLength) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Message index at byte ${indexOffset} does not follow its chunk.`,
          indexOffset,
        )
      }
      const messageIndex = await readMessageIndexRecord(source, indexOffset, footer.summaryStart)
      if (messageIndex.channelId !== channelId) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Message index channel ${messageIndex.channelId} does not match chunk index channel ${channelId} at byte ${indexOffset}.`,
          indexOffset,
        )
      }
      if (!state.channels.has(channelId)) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Message index references unknown channel ${channelId} at byte ${indexOffset}.`,
          indexOffset,
        )
      }
      const entries = messageIndex.entries
      let ascending = true
      for (let i = 1; i < entries.length; i++) {
        if (entries[i].offsetInChunk < entries[i - 1].offsetInChunk) {
          ascending = false
          break
        }
      }
      const ordered = ascending ? entries : [...entries].sort((a, b) => a.offsetInChunk - b.offsetInChunk)
      for (const entry of ordered) {
        if (entry.offsetInChunk + 31 > chunk.uncompressedSize) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Message index offset ${entry.offsetInChunk} cannot fit inside chunk ${chunk.uncompressedSize} at byte ${chunk.offset}.`,
            chunk.offset,
          )
        }
        addMessage(state, {
          channelId,
          sequence: null,
          logTime: entry.logTime,
          publishTime: null,
          chunkIndex,
          position: entry.offsetInChunk,
          length: 0,
          offset: chunk.chunkStartOffset,
        })
      }
    }
  }
  if (summary.statistics) {
    const mismatch = validateStatistics(state, summary.statistics, chunkIndexes.length)
    if (mismatch) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `${mismatch} at byte ${summary.statistics.offset}.`,
        summary.statistics.offset,
      )
    }
  }
  return {
    header,
    schemas: state.schemas,
    channels: state.channels,
    messages: finalizeMessages(state, true),
    metadata: state.metadata,
    attachments: state.attachments,
    statistics: summary.statistics,
    status: 'complete',
    trailingBytes: 0,
    validBytes: source.size,
    index: 'summary',
    issues: [],
  }
}

async function readSummary(
  source: Source,
  header: McapHeader,
  footer: McapFooter,
  headerEnd: number,
): Promise<McapFile | null> {
  try {
    const summary = await parseSummarySection(source, footer, headerEnd)
    return await buildSummaryFile(source, header, footer, headerEnd, summary)
  } catch (error) {
    if (error instanceof McapError) {
      if (error.category === 'limit' || error.category === 'unsupported') throw error
      return null
    }
    throw error
  }
}

async function validateScannedSummary(
  source: Source,
  footer: McapFooter,
  headerEnd: number,
  dataEndEnd: number,
  summary: SummaryData,
  state: IndexState,
): Promise<void> {
  if (footer.summaryStart !== dataEndEnd) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Summary section starts at byte ${footer.summaryStart}, expected ${dataEndEnd}.`,
      footer.summaryStart,
    )
  }
  for (const [id, schema] of summary.schemas) {
    const existing = state.schemas.get(id)
    if (!existing || !sameSchema(existing, schema)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Summary schema ${id} does not match the data section at byte ${schema.offset}.`,
        schema.offset,
      )
    }
  }
  for (const [id, channel] of summary.channels) {
    const existing = state.channels.get(id)
    if (!existing || !sameChannel(existing, channel)) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Summary channel ${id} does not match the data section at byte ${channel.offset}.`,
        channel.offset,
      )
    }
  }
  const chunkIndexes = sortValidateChunkIndexes(summary.chunkIndexes, headerEnd, footer.summaryStart)
  if (chunkIndexes.length > 0) {
    if (chunkIndexes.length !== state.chunks.length) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Summary has ${chunkIndexes.length} chunk indexes but the data section has ${state.chunks.length} chunks at byte ${footer.summaryStart}.`,
        footer.summaryStart,
      )
    }
    for (let i = 0; i < chunkIndexes.length; i++) {
      const chunk = chunkIndexes[i]
      const actual = state.chunks[i]
      if (chunk.chunkStartOffset !== actual.offset || chunk.chunkLength !== actual.length) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Chunk index at byte ${chunk.offset} does not match chunk record at byte ${actual.offset}.`,
          chunk.offset,
        )
      }
      for (const [channelId, indexOffset] of chunk.messageIndexOffsets) {
        if (indexOffset < chunk.chunkStartOffset + chunk.chunkLength) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Message index at byte ${indexOffset} does not follow its chunk.`,
            indexOffset,
          )
        }
        const messageIndex = await readMessageIndexRecord(source, indexOffset, footer.summaryStart)
        if (messageIndex.channelId !== channelId) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Message index channel ${messageIndex.channelId} does not match chunk index channel ${channelId} at byte ${indexOffset}.`,
            indexOffset,
          )
        }
        if (!state.channels.has(channelId)) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Message index references unknown channel ${channelId} at byte ${indexOffset}.`,
            indexOffset,
          )
        }
        for (const entry of messageIndex.entries) {
          if (entry.offsetInChunk + 31 > chunk.uncompressedSize) {
            throw new McapError(
              McapErrorCodes.INVALID_RECORD,
              `Message index offset ${entry.offsetInChunk} cannot fit inside chunk ${chunk.uncompressedSize} at byte ${chunk.offset}.`,
              chunk.offset,
            )
          }
        }
      }
    }
  }
  if (summary.statistics) {
    const mismatch = validateStatistics(state, summary.statistics, state.chunks.length)
    if (mismatch) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `${mismatch} at byte ${summary.statistics.offset}.`,
        summary.statistics.offset,
      )
    }
  }
}

async function scanFile(source: Source, header: McapHeader, headerEnd: number): Promise<McapFile> {
  const state = newState()
  const issues: McapIssue[] = []
  let pos = headerEnd
  let dataEndEnd = -1
  while (pos < source.size) {
    if (source.size - pos < 9) {
      issues.push({
        code: McapErrorCodes.INVALID_RECORD,
        message: `Incomplete record header at byte ${pos}.`,
        offset: pos,
      })
      break
    }
    const head = await readExact(source, pos, 9)
    const opcode = head[0]
    if (opcode === 0) {
      issues.push({
        code: McapErrorCodes.INVALID_RECORD,
        message: `Invalid record opcode 0x00 at byte ${pos}.`,
        offset: pos,
      })
      break
    }
    if (opcode === 0x02) {
      issues.push({
        code: McapErrorCodes.INVALID_RECORD,
        message: `Missing DataEnd record before footer at byte ${pos}.`,
        offset: pos,
      })
      break
    }
    const lengthBig = view(head).getBigUint64(1, true)
    if (opcode === 0x0f) {
      const remaining = source.size - (pos + 9)
      if (lengthBig !== 4n) {
        issues.push({
          code: McapErrorCodes.INVALID_RECORD,
          message: lengthBig > BigInt(remaining)
            ? `Incomplete data end record at byte ${pos}.`
            : `Invalid data end record length ${lengthBig} at byte ${pos}.`,
          offset: pos,
        })
        break
      }
      if (remaining < 4) {
        issues.push({
          code: McapErrorCodes.INVALID_RECORD,
          message: `Incomplete data end record at byte ${pos}.`,
          offset: pos,
        })
        break
      }
      const payload = await readExact(source, pos + 9, 4)
      const dataCrc = view(payload).getUint32(0, true)
      if (dataCrc !== 0) {
        const actual = await crcRange(source, 0, pos)
        if (actual !== dataCrc) {
          issues.push({
            code: McapErrorCodes.CRC_MISMATCH,
            message: `Data section CRC mismatch at byte ${pos}.`,
            offset: pos,
          })
          break
        }
      }
      pos += 13
      dataEndEnd = pos
      break
    }
    if (lengthBig > BigInt(source.size - (pos + 9))) {
      issues.push({
        code: McapErrorCodes.INVALID_RECORD,
        message: `Incomplete record of ${lengthBig} bytes at byte ${pos}.`,
        offset: pos,
      })
      break
    }
    const cap = opcode === 0x06 ? McapLimits.maxChunkRecordBytes : McapLimits.maxRecordBytes
    const length = bigintToLimit(
      lengthBig,
      cap,
      opcode === 0x06 ? 'chunk record length' : 'record length',
      pos + 1,
    )
    const payloadOffset = pos + 9
    if (opcode > 0x0f) {
      pos = payloadOffset + length
      continue
    }
    try {
      if (
        opcode === 0x01 ||
        opcode === 0x08 ||
        opcode === 0x0a ||
        opcode === 0x0b ||
        opcode === 0x0d ||
        opcode === 0x0e
      ) {
        throw new McapError(
          McapErrorCodes.INVALID_RECORD,
          `Unexpected record opcode 0x${opcode.toString(16)} in the data section at byte ${pos}.`,
          pos,
        )
      }
      const payload = await readExact(source, payloadOffset, length)
      if (opcode === 0x03) {
        addSchema(state, parseSchema(new Payload(payload, payloadOffset), pos))
      } else if (opcode === 0x04) {
        addChannel(state, parseChannel(new Payload(payload, payloadOffset), pos))
      } else if (opcode === 0x05) {
        const message = parseMessage(new Payload(payload, payloadOffset), 'message')
        addMessage(state, {
          channelId: message.channelId,
          sequence: message.sequence,
          logTime: message.logTime,
          publishTime: message.publishTime,
          chunkIndex: -1,
          position: payloadOffset + 22,
          length: message.dataLength,
          offset: pos,
        })
      } else if (opcode === 0x06) {
        const chunk = parseChunk(new Payload(payload, payloadOffset))
        requireSupportedCompression(chunk.compression, pos)
        const records = decodeChunkRecords(chunk, pos)
        const chunkRef = { offset: pos, length: 9 + length }
        const contents = parseChunkContents(records, chunkRef, state)
        applyChunkContents(state, contents, chunkRef)
      } else if (opcode === 0x07) {
        validateMessageIndex(new Payload(payload, payloadOffset), payloadOffset)
      } else if (opcode === 0x09) {
        const parsed = parseAttachment(new Payload(payload, payloadOffset))
        addAttachmentIndex(
          state,
          {
            offset: pos,
            length: 9 + length,
            logTime: parsed.logTime,
            createTime: parsed.createTime,
            dataSize: parsed.dataSize,
            name: parsed.name,
            mediaType: parsed.mediaType,
          },
          pos,
        )
      } else if (opcode === 0x0c) {
        const parsed = parseMetadata(new Payload(payload, payloadOffset))
        addMetadataIndex(state, { offset: pos, length: 9 + length, name: parsed.name }, pos)
      }
    } catch (error) {
      if (error instanceof McapError) {
        if (error.category === 'limit' || error.category === 'unsupported') throw error
        issues.push({ code: error.code, message: error.message, offset: error.offset ?? pos })
        break
      }
      throw error
    }
    pos = payloadOffset + length
  }
  if (dataEndEnd < 0) {
    if (issues.length === 0) {
      issues.push({
        code: McapErrorCodes.INVALID_RECORD,
        message: `Missing DataEnd record at byte ${pos}.`,
        offset: pos,
      })
    }
    return {
      header,
      schemas: state.schemas,
      channels: state.channels,
      messages: finalizeMessages(state, false),
      metadata: state.metadata,
      attachments: state.attachments,
      statistics: null,
      status: 'partial',
      trailingBytes: source.size - pos,
      validBytes: pos,
      index: 'scan',
      issues,
    }
  }
  let statistics: McapStatistics | null = null
  let tailAccepted = false
  const footer = await tryReadFooter(source, headerEnd)
  if (!footer) {
    issues.push({
      code: McapErrorCodes.INVALID_FOOTER,
      message: `Missing or invalid footer at byte ${pos}.`,
      offset: pos,
    })
  } else if (footer.summaryStart === 0) {
    if (dataEndEnd !== footer.offset) {
      issues.push({
        code: McapErrorCodes.INVALID_RECORD,
        message: `Unexpected bytes between DataEnd and footer at byte ${pos}.`,
        offset: pos,
      })
    } else {
      tailAccepted = true
      pos = source.size
    }
  } else if (footer.summaryStart !== dataEndEnd) {
    issues.push({
      code: McapErrorCodes.INVALID_RECORD,
      message: `Summary section starts at byte ${footer.summaryStart}, expected ${dataEndEnd}.`,
      offset: footer.summaryStart,
    })
  } else {
    try {
      const summary = await parseSummarySection(source, footer, headerEnd)
      await validateScannedSummary(source, footer, headerEnd, dataEndEnd, summary, state)
      statistics = summary.statistics
      tailAccepted = true
      pos = source.size
    } catch (error) {
      if (error instanceof McapError) {
        if (error.category === 'limit' || error.category === 'unsupported') throw error
        issues.push({ code: error.code, message: error.message, offset: error.offset ?? pos })
      } else {
        throw error
      }
    }
  }
  const messages = finalizeMessages(state, tailAccepted)
  return {
    header,
    schemas: state.schemas,
    channels: state.channels,
    messages,
    metadata: state.metadata,
    attachments: state.attachments,
    statistics,
    status: tailAccepted ? 'complete' : 'partial',
    trailingBytes: tailAccepted ? 0 : source.size - dataEndEnd,
    validBytes: tailAccepted ? source.size : dataEndEnd,
    index: 'scan',
    issues,
  }
}

export async function readMcap(source: Source): Promise<McapFile> {
  if (!source || !Number.isSafeInteger(source.size) || source.size < 0) {
    throw new McapError(McapErrorCodes.INVALID_MAGIC, 'Invalid MCAP source size.', 0)
  }
  if (source.size < 8) {
    throw new McapError(McapErrorCodes.INVALID_MAGIC, 'Not an MCAP file: file is shorter than magic.', 0)
  }
  const leading = await readExact(source, 0, 8)
  if (!bytesEqual(leading, MAGIC)) {
    throw new McapError(McapErrorCodes.INVALID_MAGIC, 'Not an MCAP file: invalid magic at byte 0.', 0)
  }
  if (source.size < 17) {
    throw new McapError(McapErrorCodes.INVALID_RECORD, 'Missing MCAP header record at byte 8.', 8)
  }
  const headerHead = await readExact(source, 8, 9)
  if (headerHead[0] !== 0x01) {
    throw new McapError(McapErrorCodes.INVALID_RECORD, 'Expected MCAP header record at byte 8.', 8)
  }
  const headerLength = bigintToLimit(
    view(headerHead).getBigUint64(1, true),
    McapLimits.maxRecordBytes,
    'header length',
    9,
  )
  if (headerLength > source.size - 17) {
    throw new McapError(McapErrorCodes.INVALID_RECORD, 'Truncated MCAP header record at byte 8.', 8)
  }
  const headerPayload = await readExact(source, 17, headerLength)
  const header = parseHeader(new Payload(headerPayload, 17))
  const headerEnd = 17 + headerLength
  const footer = await tryReadFooter(source, headerEnd)
  if (footer && footer.summaryStart !== 0) {
    const summary = await readSummary(source, header, footer, headerEnd)
    if (summary) return summary
  }
  return await scanFile(source, header, headerEnd)
}
const chunkCache = new WeakMap<McapFile, { offset: number; records: Uint8Array }>()

async function loadChunkRecords(
  source: Source,
  file: McapFile,
  chunk: McapChunkRef,
): Promise<Uint8Array> {
  const cached = chunkCache.get(file)
  if (cached && cached.offset === chunk.offset) return cached.records
  if (chunk.offset < 0 || chunk.length < 9 || chunk.offset + chunk.length > source.size) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Chunk range ${chunk.offset}+${chunk.length} is outside the file.`,
      chunk.offset,
    )
  }
  const head = await readExact(source, chunk.offset, 9)
  if (head[0] !== 0x06) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Expected chunk record at byte ${chunk.offset}.`,
      chunk.offset,
    )
  }
  const length = bigintToLimit(
    view(head).getBigUint64(1, true),
    McapLimits.maxChunkBytes,
    'chunk length',
    chunk.offset + 1,
  )
  if (9 + length !== chunk.length) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Chunk at byte ${chunk.offset} has length ${9 + length}, expected ${chunk.length}.`,
      chunk.offset,
    )
  }
  const payload = await readExact(source, chunk.offset + 9, length)
  const parsed = parseChunk(new Payload(payload, chunk.offset + 9))
  requireSupportedCompression(parsed.compression, chunk.offset)
  const records = decodeChunkRecords(parsed, chunk.offset)
  chunkCache.set(file, { offset: chunk.offset, records })
  return records
}

export async function readMessage(
  source: Source,
  file: McapFile,
  ref: McapMessageRef,
): Promise<Uint8Array> {
  if (ref.location.kind === 'file') {
    if (
      ref.location.dataOffset < 0 ||
      ref.location.dataLength < 0 ||
      ref.location.dataOffset + ref.location.dataLength > source.size
    ) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Message data range is outside the file at byte ${ref.offset}.`,
        ref.offset,
      )
    }
    const data = await readExact(source, ref.location.dataOffset, ref.location.dataLength)
    return data
  }
  const chunk = ref.location.chunk
  const records = await loadChunkRecords(source, file, chunk)
  const offset = ref.location.offsetInChunk
  if (offset < 0 || offset + 9 > records.length) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message offset ${offset} is outside chunk at byte ${chunk.offset}.`,
      chunk.offset,
    )
  }
  const dv = view(records)
  if (records[offset] !== 0x05) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Expected message record at chunk offset ${offset} in chunk at byte ${chunk.offset}.`,
      chunk.offset,
    )
  }
  const lengthBig = dv.getBigUint64(offset + 1, true)
  if (lengthBig > BigInt(records.length - offset - 9)) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message record at chunk offset ${offset} extends past chunk data.`,
      chunk.offset,
    )
  }
  const length = Number(lengthBig)
  const payloadStart = offset + 9
  const payload = new Payload(records.subarray(payloadStart, payloadStart + length), chunk.offset)
  const message = parseMessageAt(payload)
  if (message.channelId !== ref.channelId) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message channel ${message.channelId} does not match reference channel ${ref.channelId} in chunk at byte ${chunk.offset}.`,
      chunk.offset,
    )
  }
  if (message.logTime !== ref.logTime) {
    throw new McapError(
      McapErrorCodes.INVALID_RECORD,
      `Message log time does not match reference in chunk at byte ${chunk.offset}.`,
      chunk.offset,
    )
  }
  const dataStart = payloadStart + 22
  return records.subarray(dataStart, dataStart + message.dataLength)
}

function parseMessageAt(p: Payload): ParsedMessage {
  return parseMessage(p, 'message')
}
