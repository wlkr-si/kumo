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
    const result: Record<string, string> = {}
    while (this.pos < end) {
      const key = this.str(`${label} key`, end)
      const value = this.str(`${label} value`, end)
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
  const records = p.bytes64('chunk records', McapLimits.maxChunkBytes)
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
  const chunkLength = p.u64Limit('chunk index chunk length', McapLimits.maxChunkBytes + 9)
  const messageIndexOffsets = p.mapU16U64('chunk index message index offsets', MAX_SAFE)
  const messageIndexLength = p.u64Limit('chunk index message index length', McapLimits.maxChunkBytes)
  const compression = p.str('chunk index compression')
  const compressedSize = p.u64Limit('chunk index compressed size', McapLimits.maxChunkBytes)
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
  const groupLength = p.u64Limit('summary offset group length', McapLimits.maxRecordBytes + 9)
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

type MessageBucket = { ref: McapMessageRef; order: number }

type IndexState = {
  schemas: Map<number, McapSchema>
  channels: Map<number, McapChannel>
  metadata: McapMetadataIndex[]
  attachments: McapAttachmentIndex[]
  statistics: McapStatistics | null
  messages: Map<number, MessageBucket[]>
  order: number
  messageCount: number
}

function newState(): IndexState {
  return {
    schemas: new Map(),
    channels: new Map(),
    metadata: [],
    attachments: [],
    statistics: null,
    messages: new Map(),
    order: 0,
    messageCount: 0,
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

function addMessage(state: IndexState, ref: McapMessageRef): void {
  if (state.messageCount >= McapLimits.maxMessages) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Message count exceeds limit ${McapLimits.maxMessages} at byte ${ref.offset}.`,
      ref.offset,
      'limit',
    )
  }
  const bucket = state.messages.get(ref.channelId)
  const entry = { ref, order: state.order++ }
  state.messageCount++
  if (bucket) bucket.push(entry)
  else state.messages.set(ref.channelId, [entry])
}

function addMetadataIndex(state: IndexState, entry: McapMetadataIndex, offset: number): void {
  if (state.metadata.some((item) => item.offset === entry.offset)) return
  if (state.metadata.length >= McapLimits.maxMetadata) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Metadata count exceeds limit ${McapLimits.maxMetadata} at byte ${offset}.`,
      offset,
      'limit',
    )
  }
  state.metadata.push(entry)
}

function addAttachmentIndex(state: IndexState, entry: McapAttachmentIndex, offset: number): void {
  const existing = state.attachments.findIndex((item) => item.offset === entry.offset)
  if (existing >= 0) return
  if (state.attachments.length >= McapLimits.maxAttachments) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Attachment count exceeds limit ${McapLimits.maxAttachments} at byte ${offset}.`,
      offset,
      'limit',
    )
  }
  state.attachments.push(entry)
}

function finalizeMessages(state: IndexState): Map<number, McapMessageRef[]> {
  const messages = new Map<number, McapMessageRef[]>()
  for (const channel of state.channels.values()) messages.set(channel.id, [])
  for (const [channelId, entries] of state.messages) {
    if (!state.channels.has(channelId)) {
      const first = entries[0].ref
      throw new McapError(
        McapErrorCodes.MISSING_CHANNEL,
        `Message references unknown channel ${channelId} at byte ${first.offset}.`,
        first.offset,
        'missing',
      )
    }
    entries.sort((a, b) => {
      if (a.ref.logTime < b.ref.logTime) return -1
      if (a.ref.logTime > b.ref.logTime) return 1
      return a.order - b.order
    })
    messages.set(
      channelId,
      entries.map((entry) => entry.ref),
    )
  }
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
  return messages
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
    const blockChecksum = ((flg >> 4) & 1) === 1
    const contentSize = ((flg >> 3) & 1) === 1
    const contentChecksum = ((flg >> 2) & 1) === 1
    const dictId = (flg & 1) === 1
    if (dictId) lz4Error('dictionary frames are not supported', offset)
    const blockCode = (bd >> 4) & 7
    if (blockCode < 4 || blockCode > 7) lz4Error('invalid block maximum size', offset)
    const blockMax = 1 << (2 * blockCode + 14)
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
      if (uncompressed) {
        if (op + blockSize > output.length) lz4Error('block exceeds declared size', offset)
        output.set(input.subarray(ip, ip + blockSize), op)
        op += blockSize
        ip += blockSize
      } else {
        const next = lz4Block(input, ip, blockSize, output, op, frameStartOp, offset)
        op = next
        ip += blockSize
      }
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

function parseChunkContents(records: Uint8Array, chunk: McapChunkRef): ChunkContents {
  const contents: ChunkContents = { schemas: [], channels: [], messages: [] }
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
      contents.schemas.push(parseSchema(payload, chunk.offset))
    } else if (opcode === 0x04) {
      contents.channels.push(parseChannel(payload, chunk.offset))
    } else if (opcode === 0x05) {
      const message = parseMessage(payload, 'message')
      contents.messages.push({ ...message, offsetInChunk: cursor })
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

function applyChunkContents(state: IndexState, contents: ChunkContents, chunk: McapChunkRef): void {
  for (const schema of contents.schemas) {
    if (schema.id === 0) continue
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
  let newSchemas = 0
  const pendingSchemas = new Set<number>()
  for (const schema of contents.schemas) {
    if (schema.id === 0 || state.schemas.has(schema.id) || pendingSchemas.has(schema.id)) continue
    pendingSchemas.add(schema.id)
    newSchemas++
  }
  if (state.schemas.size + newSchemas > McapLimits.maxSchemas) {
    throw new McapError(
      McapErrorCodes.LIMIT,
      `Schema count exceeds limit ${McapLimits.maxSchemas} at byte ${chunk.offset}.`,
      chunk.offset,
      'limit',
    )
  }
  let newChannels = 0
  const pendingChannels = new Set<number>()
  for (const channel of contents.channels) {
    if (state.channels.has(channel.id) || pendingChannels.has(channel.id)) continue
    pendingChannels.add(channel.id)
    newChannels++
  }
  if (state.channels.size + newChannels > McapLimits.maxChannels) {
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
  for (const schema of contents.schemas) addSchema(state, schema)
  for (const channel of contents.channels) addChannel(state, channel)
  for (const message of contents.messages) {
    addMessage(state, {
      channelId: message.channelId,
      sequence: message.sequence,
      logTime: message.logTime,
      publishTime: message.publishTime,
      offset: chunk.offset,
      location: { kind: 'chunk', chunk: { offset: chunk.offset, length: chunk.length }, offsetInChunk: message.offsetInChunk },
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
  const parsed = parseMessageIndexEntries(new Payload(payload, offset + 9), offset + 9)
  return parsed
}

function validateIndexes(state: IndexState, sourceSize: number, dataLimit: number): void {
  for (const entry of state.metadata) {
    if (entry.offset < 8 || entry.length < 9 || entry.offset + entry.length > dataLimit) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Metadata index points to invalid range ${entry.offset}+${entry.length}.`,
        entry.offset,
      )
    }
  }
  for (const entry of state.attachments) {
    if (entry.offset < 8 || entry.length < 9 || entry.offset + entry.length > dataLimit) {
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

async function readSummary(
  source: Source,
  header: McapHeader,
  footer: McapFooter,
  headerEnd: number,
): Promise<McapFile | null> {
  try {
    if (footer.summaryStart === 0) return null
    if (footer.summaryCrc !== 0) {
      const actual = await crcRange(source, footer.summaryStart, footer.offset + 25)
      if (actual !== footer.summaryCrc) return null
    }
    const state = newState()
    const chunkIndexes: ParsedChunkIndex[] = []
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
        const parsed = parseAttachmentIndex(p)
        addAttachmentIndex(state, parsed, pos)
      } else if (opcode === 0x0b) {
        state.statistics = parseStatistics(p, pos)
      } else if (opcode === 0x0d) {
        const parsed = parseMetadataIndex(p)
        addMetadataIndex(state, parsed, pos)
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
      pos = footer.summaryOffsetStart
      while (pos < footer.offset) {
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
        if (
          !SUMMARY_OPCODES.has(parsed.groupOpcode) ||
          parsed.groupStart < footer.summaryStart ||
          parsed.groupStart + parsed.groupLength > footer.summaryEnd
        ) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Summary offset group at byte ${pos} points outside the summary section.`,
            pos,
          )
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
    }
    validateIndexes(state, source.size, footer.summaryStart)
    return await buildSummaryFile(source, header, footer, headerEnd, state, chunkIndexes)
  } catch (error) {
    if (error instanceof McapError) {
      if (error.category === 'limit' || error.category === 'unsupported') throw error
      return null
    }
    throw error
  }
}

async function buildSummaryFile(
  source: Source,
  header: McapHeader,
  footer: McapFooter,
  headerEnd: number,
  state: IndexState,
  chunkIndexes: ParsedChunkIndex[],
): Promise<McapFile | null> {
  if (chunkIndexes.length === 0) {
    const stats = state.statistics
    if (!stats) return null
    if (
      stats.messageCount !== 0n ||
      stats.chunkCount !== 0 ||
      stats.schemaCount !== state.schemas.size ||
      stats.channelCount !== state.channels.size ||
      stats.attachmentCount !== state.attachments.length ||
      stats.metadataCount !== state.metadata.length
    ) {
      return null
    }
    return {
      header,
      schemas: state.schemas,
      channels: state.channels,
      messages: finalizeMessages(state),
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
  chunkIndexes.sort((a, b) => a.chunkStartOffset - b.chunkStartOffset)
  for (const chunk of chunkIndexes) {
    if (chunk.chunkStartOffset < headerEnd || chunk.chunkLength < 9) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Chunk index points to invalid range at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
    if (chunk.chunkStartOffset + chunk.chunkLength > footer.summaryStart) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Chunk index range extends past the data section at byte ${chunk.offset}.`,
        chunk.offset,
      )
    }
    if (chunk.messageIndexOffsets.size === 0) {
      if (chunk.messageIndexLength !== 0 || chunk.messageStartTime !== 0n || chunk.messageEndTime !== 0n) {
        return null
      }
      continue
    }
    if (chunk.uncompressedSize > McapLimits.maxChunkUncompressedBytes) {
      throw new McapError(
        McapErrorCodes.LIMIT,
        `Chunk uncompressed size ${chunk.uncompressedSize} exceeds limit at byte ${chunk.offset}.`,
        chunk.offset,
        'limit',
      )
    }
    const entries: { channelId: number; logTime: bigint; offsetInChunk: number; order: number }[] = []
    for (const [channelId, indexOffset] of chunk.messageIndexOffsets) {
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
        if (entry.offsetInChunk >= chunk.uncompressedSize) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Message index offset ${entry.offsetInChunk} is outside chunk size ${chunk.uncompressedSize} at byte ${indexOffset}.`,
            indexOffset,
          )
        }
        entries.push({ channelId, logTime: entry.logTime, offsetInChunk: entry.offsetInChunk, order: 0 })
      }
    }
    entries.sort((a, b) => a.offsetInChunk - b.offsetInChunk)
    for (const entry of entries) {
      addMessage(state, {
        channelId: entry.channelId,
        sequence: null,
        logTime: entry.logTime,
        publishTime: null,
        offset: chunk.chunkStartOffset,
        location: {
          kind: 'chunk',
          chunk: { offset: chunk.chunkStartOffset, length: chunk.chunkLength },
          offsetInChunk: entry.offsetInChunk,
        },
      })
    }
  }
  const stats = state.statistics
  if (stats) {
    if (
      stats.schemaCount !== state.schemas.size ||
      stats.channelCount !== state.channels.size ||
      stats.attachmentCount !== state.attachments.length ||
      stats.metadataCount !== state.metadata.length ||
      stats.messageCount !== BigInt(state.messageCount) ||
      stats.chunkCount !== chunkIndexes.length
    ) {
      throw new McapError(
        McapErrorCodes.INVALID_RECORD,
        `Summary statistics do not match the summary index at byte ${stats.offset}.`,
        stats.offset,
      )
    }
  }
  return {
    header,
    schemas: state.schemas,
    channels: state.channels,
    messages: finalizeMessages(state),
    metadata: state.metadata,
    attachments: state.attachments,
    statistics: state.statistics,
    status: 'complete',
    trailingBytes: 0,
    validBytes: source.size,
    index: 'summary',
    issues: [],
  }
}

async function scanFile(source: Source, header: McapHeader, headerEnd: number): Promise<McapFile> {
  const state = newState()
  const issues: McapIssue[] = []
  let pos = headerEnd
  let complete = false
  const pushIssue = (error: McapError, fallback: number) => {
    issues.push({ code: error.code, message: error.message, offset: error.offset ?? fallback })
  }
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
      if (pos !== source.size - 8 - FOOTER_RECORD_BYTES || view(head).getBigUint64(1, true) !== 20n) {
        issues.push({
          code: McapErrorCodes.INVALID_FOOTER,
          message: `Invalid footer record at byte ${pos}.`,
          offset: pos,
        })
        break
      }
      const body = await readExact(source, pos + 9, FOOTER_BODY_BYTES)
      const dv = view(body)
      const summaryStart = dv.getBigUint64(0, true)
      const summaryOffsetStart = dv.getBigUint64(8, true)
      const footerEnd = pos + FOOTER_RECORD_BYTES
      if (
        summaryStart > BigInt(footerEnd) ||
        summaryOffsetStart > BigInt(footerEnd) ||
        (summaryStart !== 0n && summaryStart > BigInt(pos)) ||
        (summaryOffsetStart !== 0n &&
          (summaryStart === 0n || summaryOffsetStart < summaryStart || summaryOffsetStart > BigInt(pos)))
      ) {
        issues.push({
          code: McapErrorCodes.INVALID_FOOTER,
          message: `Footer fields are inconsistent at byte ${pos}.`,
          offset: pos,
        })
        break
      }
      const magic = await readExact(source, footerEnd, 8)
      if (!bytesEqual(magic, MAGIC)) {
        issues.push({
          code: McapErrorCodes.INVALID_MAGIC,
          message: `Invalid trailing magic at byte ${footerEnd}.`,
          offset: footerEnd,
        })
        break
      }
      pos = footerEnd + 8
      complete = true
      break
    }
    const cap = opcode === 0x06 ? McapLimits.maxChunkBytes : McapLimits.maxRecordBytes
    const length = bigintToLimit(
      view(head).getBigUint64(1, true),
      cap,
      opcode === 0x06 ? 'chunk record length' : 'record length',
      pos + 1,
    )
    if (length > source.size - (pos + 9)) {
      issues.push({
        code: McapErrorCodes.INVALID_RECORD,
        message: `Incomplete record of ${length} bytes at byte ${pos}.`,
        offset: pos,
      })
      break
    }
    const payloadOffset = pos + 9
    try {
      const payload = await readExact(source, payloadOffset, length)
      if (opcode === 0x01) {
        throw new McapError(McapErrorCodes.INVALID_RECORD, `Unexpected header record at byte ${pos}.`, pos)
      } else if (opcode === 0x03) {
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
          offset: pos,
          location: {
            kind: 'file',
            offset: pos,
            dataOffset: payloadOffset + 22,
            dataLength: message.dataLength,
          },
        })
      } else if (opcode === 0x06) {
        const chunk = parseChunk(new Payload(payload, payloadOffset))
        requireSupportedCompression(chunk.compression, pos)
        const records = decodeChunkRecords(chunk, pos)
        const chunkRef = { offset: pos, length: 9 + length }
        const contents = parseChunkContents(records, chunkRef)
        applyChunkContents(state, contents, chunkRef)
      } else if (opcode === 0x07) {
        validateMessageIndex(new Payload(payload, payloadOffset), payloadOffset)
      } else if (opcode === 0x08) {
        const parsed = parseChunkIndex(new Payload(payload, payloadOffset), pos)
        requireSupportedCompression(parsed.compression, pos)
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
      } else if (opcode === 0x0a) {
        const parsed = parseAttachmentIndex(new Payload(payload, payloadOffset))
        addAttachmentIndex(state, parsed, pos)
      } else if (opcode === 0x0b) {
        state.statistics = parseStatistics(new Payload(payload, payloadOffset), pos)
      } else if (opcode === 0x0c) {
        const parsed = parseMetadata(new Payload(payload, payloadOffset))
        addMetadataIndex(state, { offset: pos, length: 9 + length, name: parsed.name }, pos)
      } else if (opcode === 0x0d) {
        const parsed = parseMetadataIndex(new Payload(payload, payloadOffset))
        addMetadataIndex(state, parsed, pos)
      } else if (opcode === 0x0e) {
        parseSummaryOffset(new Payload(payload, payloadOffset))
      } else if (opcode === 0x0f) {
        if (length !== 4) {
          throw new McapError(
            McapErrorCodes.INVALID_RECORD,
            `Data end record has length ${length} at byte ${pos}.`,
            pos,
          )
        }
        const dataCrc = view(payload).getUint32(0, true)
        if (dataCrc !== 0) {
          const actual = await crcRange(source, 0, pos)
          if (actual !== dataCrc) {
            throw new McapError(
              McapErrorCodes.CRC_MISMATCH,
              `Data section CRC mismatch at byte ${pos}.`,
              pos,
            )
          }
        }
      }
    } catch (error) {
      if (error instanceof McapError) {
        if (error.category === 'limit' || error.category === 'unsupported') throw error
        pushIssue(error, pos)
        break
      }
      throw error
    }
    pos = payloadOffset + length
  }
  const messages = finalizeMessages(state)
  return {
    header,
    schemas: state.schemas,
    channels: state.channels,
    messages,
    metadata: state.metadata,
    attachments: state.attachments,
    statistics: state.statistics,
    status: complete ? 'complete' : 'partial',
    trailingBytes: source.size - pos,
    validBytes: pos,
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
  if (footer) {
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
