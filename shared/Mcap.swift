import Foundation

enum McapError: LocalizedError {
  case create(String)
  case invalidState(String)
  case invalidInput(String)
  case io(String)

  var errorDescription: String? {
    switch self {
    case .create(let detail): return "Could not create MCAP file: \(detail)"
    case .invalidState(let detail): return "Invalid MCAP writer state: \(detail)"
    case .invalidInput(let detail): return "Invalid MCAP input: \(detail)"
    case .io(let detail): return "MCAP write failed: \(detail)"
    }
  }
}

enum Crc32 {
  private static let table: [UInt32] = (0..<256).map { index in
    var crc = UInt32(index)
    for _ in 0..<8 {
      if (crc & 1) != 0 {
        crc = (crc >> 1) ^ 0xEDB8_8320
      } else {
        crc >>= 1
      }
    }
    return crc
  }

  static func update(_ crc: UInt32, data: Data) -> UInt32 {
    data.withUnsafeBytes { raw in
      update(crc, bytes: raw)
    }
  }

  static func update(_ crc: UInt32, bytes: UnsafeRawBufferPointer) -> UInt32 {
    var state = crc ^ 0xFFFF_FFFF
    for byte in bytes {
      let idx = Int((state ^ UInt32(byte)) & 0xFF)
      state = (state >> 8) ^ table[idx]
    }
    return state ^ 0xFFFF_FFFF
  }

  static func checksum(_ data: Data) -> UInt32 {
    update(0, data: data)
  }
}

private enum McapOpcode: UInt8 {
  case header = 0x01
  case footer = 0x02
  case schema = 0x03
  case channel = 0x04
  case message = 0x05
  case chunk = 0x06
  case messageIndex = 0x07
  case chunkIndex = 0x08
  case statistics = 0x0B
  case metadata = 0x0C
  case metadataIndex = 0x0D
  case summaryOffset = 0x0E
  case dataEnd = 0x0F
}

private struct McapSchemaRecord {
  let id: UInt16
  let name: String
  let encoding: String
  let data: Data
}

private struct McapChannelRecord {
  let id: UInt16
  let schemaId: UInt16
  let topic: String
  let messageEncoding: String
  let metadata: [String: String]
}

private struct McapChunkIndexRecord {
  let messageStartTime: UInt64
  let messageEndTime: UInt64
  let chunkStartOffset: UInt64
  let chunkLength: UInt64
  let messageIndexOffsets: [(UInt16, UInt64)]
  let messageIndexLength: UInt64
  let compression: String
  let compressedSize: UInt64
  let uncompressedSize: UInt64
}

private struct McapMetadataIndexRecord {
  let offset: UInt64
  let length: UInt64
  let name: String
}

private struct McapSummaryOffsetRecord {
  let groupOpcode: UInt8
  let groupStart: UInt64
  let groupLength: UInt64
}

private struct ByteWriter {
  var data: Data

  init(capacity: Int = 256) {
    data = Data()
    data.reserveCapacity(capacity)
  }

  mutating func writeUInt8(_ value: UInt8) {
    data.append(value)
  }

  mutating func writeUInt16(_ value: UInt16) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
  }

  mutating func writeUInt32(_ value: UInt32) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
  }

  mutating func writeUInt64(_ value: UInt64) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
  }

  mutating func writeBytes(_ bytes: Data) {
    data.append(bytes)
  }

  mutating func writeString(_ value: String) {
    let utf8 = Data(value.utf8)
    writeUInt32(UInt32(utf8.count))
    data.append(utf8)
  }

  mutating func writeStringMap(_ map: [String: String]) {
    let sorted = map.sorted { $0.key < $1.key }
    var mapBytes = ByteWriter(capacity: sorted.count * 32)
    for (key, value) in sorted {
      mapBytes.writeString(key)
      mapBytes.writeString(value)
    }
    writeUInt32(UInt32(mapBytes.data.count))
    data.append(mapBytes.data)
  }

  mutating func writeRecord(_ opcode: McapOpcode, body: Data) {
    writeUInt8(opcode.rawValue)
    writeUInt64(UInt64(body.count))
    data.append(body)
  }
}

final class McapWriter {
  static let magic = Data([0x89, 0x4D, 0x43, 0x41, 0x50, 0x30, 0x0D, 0x0A])
  static let defaultMaxChunkBytes = 4 * 1024 * 1024
  static let defaultMaxChunkDurationNs: UInt64 = 1_000_000_000

  let url: URL
  let maxChunkBytes: Int
  let maxChunkDurationNs: UInt64

  private var file: FileHandle?
  private var closed = false
  private var failed = false
  private var fileOffset: UInt64 = 0
  private var dataSectionCrc: UInt32 = 0

  private var schemas: [McapSchemaRecord] = []
  private var channels: [McapChannelRecord] = []
  private var channelSequences: [UInt16: UInt32] = [:]
  private var channelMessageCounts: [UInt16: UInt64] = [:]
  private var chunkIndexes: [McapChunkIndexRecord] = []
  private var metadataIndexes: [McapMetadataIndexRecord] = []

  private var totalMessages: UInt64 = 0
  private var minMessageTime: UInt64 = 0
  private var maxMessageTime: UInt64 = 0

  private var chunkBuffer = Data()
  private var chunkMessageCount = 0
  private var chunkStartTime: UInt64 = 0
  private var chunkEndTime: UInt64 = 0
  private var chunkMessageIndexes: [UInt16: [(UInt64, UInt64)]] = [:]

  var bytesWritten: Int {
    Int(min(fileOffset, UInt64(Int.max)))
  }

  init(
    url: URL,
    profile: String = "",
    library: String = "kumo-swift/0.1",
    maxChunkBytes: Int = McapWriter.defaultMaxChunkBytes,
    maxChunkDurationNs: UInt64 = McapWriter.defaultMaxChunkDurationNs
  ) throws {
    guard maxChunkBytes > 0, maxChunkDurationNs > 0 else {
      throw McapError.invalidInput("Chunk limits must be positive.")
    }
    self.url = url
    self.maxChunkBytes = maxChunkBytes
    self.maxChunkDurationNs = maxChunkDurationNs
    do {
      try Data().write(to: url, options: .withoutOverwriting)
      file = try FileHandle(forWritingTo: url)
    } catch {
      throw McapError.create(error.localizedDescription)
    }
    chunkBuffer.reserveCapacity(min(maxChunkBytes, 256 * 1024))
    try writeDataSection(Self.magic)
    var header = ByteWriter(capacity: 64)
    header.writeString(profile)
    header.writeString(library)
    try writeDataRecord(.header, body: header.data)
  }

  func registerSchema(name: String, encoding: String, data: Data) throws -> UInt16 {
    try ensureOpen()
    guard schemas.count < Int(UInt16.max) else {
      throw McapError.invalidState("Maximum schema count reached.")
    }
    let id = UInt16(schemas.count + 1)
    let schema = McapSchemaRecord(id: id, name: name, encoding: encoding, data: data)
    schemas.append(schema)
    try writeDataRecord(.schema, body: encodeSchemaBody(schema))
    return id
  }

  func registerChannel(
    topic: String,
    messageEncoding: String,
    schemaId: UInt16,
    metadata: [String: String] = [:]
  ) throws -> UInt16 {
    try ensureOpen()
    guard channels.count < Int(UInt16.max) else {
      throw McapError.invalidState("Maximum channel count reached.")
    }
    guard schemaId == 0 || Int(schemaId) <= schemas.count else {
      throw McapError.invalidInput("Unknown schema id \(schemaId).")
    }
    let id = UInt16(channels.count + 1)
    let channel = McapChannelRecord(
      id: id, schemaId: schemaId, topic: topic, messageEncoding: messageEncoding, metadata: metadata
    )
    channels.append(channel)
    channelSequences[id] = 0
    try writeDataRecord(.channel, body: encodeChannelBody(channel))
    return id
  }

  func addMetadata(name: String, metadata: [String: String]) throws {
    try ensureOpen()
    var body = ByteWriter(capacity: 128)
    body.writeString(name)
    body.writeStringMap(metadata)
    let recordStart = fileOffset
    let length = try writeDataRecord(.metadata, body: body.data)
    metadataIndexes.append(
      McapMetadataIndexRecord(offset: recordStart, length: length, name: name))
  }

  func synchronize() throws {
    try ensureOpen()
    guard let handle = file else { throw McapError.invalidState("File handle missing.") }
    do {
      try handle.synchronize()
    } catch {
      failed = true
      throw McapError.io(error.localizedDescription)
    }
  }

  func addMessage(
    channelId: UInt16,
    logTime: UInt64,
    publishTime: UInt64,
    data: Data,
    sequence: UInt32? = nil
  ) throws {
    try ensureOpen()
    guard channelId >= 1, Int(channelId) <= channels.count else {
      throw McapError.invalidInput("Unknown channel id \(channelId).")
    }
    let recordSize = 9 + 22 + data.count
    if chunkMessageCount > 0 {
      let nextMin = min(chunkStartTime, logTime)
      let nextMax = max(chunkEndTime, logTime)
      if nextMax - nextMin >= maxChunkDurationNs || chunkBuffer.count + recordSize > maxChunkBytes {
        try flushChunk()
      }
    }

    let seq: UInt32
    if let explicit = sequence {
      seq = explicit
      channelSequences[channelId] = explicit &+ 1
    } else {
      let next = channelSequences[channelId] ?? 0
      seq = next
      channelSequences[channelId] = next &+ 1
    }

    let offsetInChunk = UInt64(chunkBuffer.count)
    if chunkMessageCount == 0 {
      chunkStartTime = logTime
      chunkEndTime = logTime
    } else {
      if logTime < chunkStartTime { chunkStartTime = logTime }
      if logTime > chunkEndTime { chunkEndTime = logTime }
    }
    chunkMessageCount += 1
    chunkMessageIndexes[channelId, default: []].append((logTime, offsetInChunk))

    var header = ByteWriter(capacity: 31)
    header.writeUInt8(McapOpcode.message.rawValue)
    header.writeUInt64(UInt64(22 + data.count))
    header.writeUInt16(channelId)
    header.writeUInt32(seq)
    header.writeUInt64(logTime)
    header.writeUInt64(publishTime)
    chunkBuffer.append(header.data)
    chunkBuffer.append(data)

    if totalMessages == 0 {
      minMessageTime = logTime
      maxMessageTime = logTime
    } else {
      if logTime < minMessageTime { minMessageTime = logTime }
      if logTime > maxMessageTime { maxMessageTime = logTime }
    }
    totalMessages += 1
    channelMessageCounts[channelId, default: 0] += 1

    if chunkBuffer.count >= maxChunkBytes {
      try flushChunk()
    }
  }

  func flushChunk() throws {
    try ensureOpen()
    guard chunkMessageCount > 0 else { return }
    let uncompressedSize = UInt64(chunkBuffer.count)
    let uncompressedCrc = Crc32.checksum(chunkBuffer)

    var chunkHeader = ByteWriter(capacity: 56)
    let bodyLength: UInt64 = 40 + uncompressedSize
    chunkHeader.writeUInt8(McapOpcode.chunk.rawValue)
    chunkHeader.writeUInt64(bodyLength)
    chunkHeader.writeUInt64(chunkStartTime)
    chunkHeader.writeUInt64(chunkEndTime)
    chunkHeader.writeUInt64(uncompressedSize)
    chunkHeader.writeUInt32(uncompressedCrc)
    chunkHeader.writeUInt32(0)
    chunkHeader.writeUInt64(uncompressedSize)

    let chunkStartOffset = fileOffset
    try writeDataSection(chunkHeader.data)
    try writeDataSection(chunkBuffer)
    let chunkLength = fileOffset - chunkStartOffset

    let messageIndexStart = fileOffset
    var offsets: [(UInt16, UInt64)] = []
    let sortedChannelIds = chunkMessageIndexes.keys.sorted()
    for channelId in sortedChannelIds {
      guard let entries = chunkMessageIndexes[channelId], !entries.isEmpty else { continue }
      let indexOffset = fileOffset
      offsets.append((channelId, indexOffset))
      var body = ByteWriter(capacity: 6 + entries.count * 16)
      body.writeUInt16(channelId)
      body.writeUInt32(UInt32(entries.count * 16))
      for (timestamp, offset) in entries {
        body.writeUInt64(timestamp)
        body.writeUInt64(offset)
      }
      try writeDataRecord(.messageIndex, body: body.data)
    }
    let messageIndexLength = fileOffset - messageIndexStart

    chunkIndexes.append(
      McapChunkIndexRecord(
        messageStartTime: chunkStartTime,
        messageEndTime: chunkEndTime,
        chunkStartOffset: chunkStartOffset,
        chunkLength: chunkLength,
        messageIndexOffsets: offsets,
        messageIndexLength: messageIndexLength,
        compression: "",
        compressedSize: uncompressedSize,
        uncompressedSize: uncompressedSize))

    chunkBuffer.removeAll(keepingCapacity: true)
    chunkMessageCount = 0
    chunkStartTime = 0
    chunkEndTime = 0
    chunkMessageIndexes.removeAll(keepingCapacity: true)

    try synchronize()
  }

  func finish() throws {
    try ensureOpen()
    try flushChunk()

    var dataEndBody = ByteWriter(capacity: 4)
    dataEndBody.writeUInt32(dataSectionCrc)
    var dataEndRecord = ByteWriter(capacity: 13)
    dataEndRecord.writeRecord(.dataEnd, body: dataEndBody.data)
    try writeRaw(dataEndRecord.data)

    let summaryStart = fileOffset
    var summary = ByteWriter(capacity: 4096)
    var summaryOffsets: [McapSummaryOffsetRecord] = []

    if !schemas.isEmpty {
      let groupStart = summaryStart + UInt64(summary.data.count)
      for schema in schemas {
        summary.writeRecord(.schema, body: encodeSchemaBody(schema))
      }
      let groupLength = summaryStart + UInt64(summary.data.count) - groupStart
      summaryOffsets.append(
        McapSummaryOffsetRecord(
          groupOpcode: McapOpcode.schema.rawValue, groupStart: groupStart, groupLength: groupLength)
      )
    }

    if !channels.isEmpty {
      let groupStart = summaryStart + UInt64(summary.data.count)
      for channel in channels {
        summary.writeRecord(.channel, body: encodeChannelBody(channel))
      }
      let groupLength = summaryStart + UInt64(summary.data.count) - groupStart
      summaryOffsets.append(
        McapSummaryOffsetRecord(
          groupOpcode: McapOpcode.channel.rawValue, groupStart: groupStart, groupLength: groupLength
        ))
    }

    do {
      let groupStart = summaryStart + UInt64(summary.data.count)
      summary.writeRecord(.statistics, body: encodeStatisticsBody())
      let groupLength = summaryStart + UInt64(summary.data.count) - groupStart
      summaryOffsets.append(
        McapSummaryOffsetRecord(
          groupOpcode: McapOpcode.statistics.rawValue, groupStart: groupStart,
          groupLength: groupLength))
    }

    if !chunkIndexes.isEmpty {
      let groupStart = summaryStart + UInt64(summary.data.count)
      for index in chunkIndexes {
        summary.writeRecord(.chunkIndex, body: encodeChunkIndexBody(index))
      }
      let groupLength = summaryStart + UInt64(summary.data.count) - groupStart
      summaryOffsets.append(
        McapSummaryOffsetRecord(
          groupOpcode: McapOpcode.chunkIndex.rawValue, groupStart: groupStart,
          groupLength: groupLength))
    }

    if !metadataIndexes.isEmpty {
      let groupStart = summaryStart + UInt64(summary.data.count)
      for index in metadataIndexes {
        summary.writeRecord(.metadataIndex, body: encodeMetadataIndexBody(index))
      }
      let groupLength = summaryStart + UInt64(summary.data.count) - groupStart
      summaryOffsets.append(
        McapSummaryOffsetRecord(
          groupOpcode: McapOpcode.metadataIndex.rawValue, groupStart: groupStart,
          groupLength: groupLength))
    }

    let summaryOffsetStart =
      summaryOffsets.isEmpty ? 0 : summaryStart + UInt64(summary.data.count)
    for offset in summaryOffsets {
      var body = ByteWriter(capacity: 17)
      body.writeUInt8(offset.groupOpcode)
      body.writeUInt64(offset.groupStart)
      body.writeUInt64(offset.groupLength)
      summary.writeRecord(.summaryOffset, body: body.data)
    }

    let finalSummaryStart = summary.data.isEmpty ? 0 : summaryStart
    var footerPrefix = ByteWriter(capacity: 25)
    footerPrefix.writeUInt8(McapOpcode.footer.rawValue)
    footerPrefix.writeUInt64(20)
    footerPrefix.writeUInt64(finalSummaryStart)
    footerPrefix.writeUInt64(summaryOffsetStart)

    var summaryCrc = Crc32.update(0, data: summary.data)
    summaryCrc = Crc32.update(summaryCrc, data: footerPrefix.data)

    var footer = footerPrefix
    footer.writeUInt32(summaryCrc)

    try writeRaw(summary.data)
    try writeRaw(footer.data)
    try writeRaw(Self.magic)
    try synchronize()
    closeHandle()
  }

  func preservePartial() {
    guard !closed else { return }
    if !failed {
      try? flushChunk()
      if !failed, let handle = file {
        try? handle.synchronize()
      }
    }
    closeHandle()
  }

  private func closeHandle() {
    closed = true
    if let handle = file {
      try? handle.close()
      file = nil
    }
  }

  private func ensureOpen() throws {
    guard !closed, !failed, file != nil else {
      throw McapError.invalidState("MCAP writer is closed or failed.")
    }
  }

  @discardableResult
  private func writeDataRecord(_ opcode: McapOpcode, body: Data) throws -> UInt64 {
    var writer = ByteWriter(capacity: 9 + body.count)
    writer.writeRecord(opcode, body: body)
    try writeDataSection(writer.data)
    return UInt64(writer.data.count)
  }

  private func writeDataSection(_ data: Data) throws {
    dataSectionCrc = Crc32.update(dataSectionCrc, data: data)
    try writeRaw(data)
  }

  private func writeRaw(_ data: Data) throws {
    guard !data.isEmpty else { return }
    guard let handle = file else { throw McapError.invalidState("File handle missing.") }
    do {
      try handle.write(contentsOf: data)
      fileOffset += UInt64(data.count)
    } catch {
      failed = true
      throw McapError.io(error.localizedDescription)
    }
  }

  private func encodeSchemaBody(_ schema: McapSchemaRecord) -> Data {
    var body = ByteWriter(
      capacity: 16 + schema.name.utf8.count + schema.encoding.utf8.count + schema.data.count)
    body.writeUInt16(schema.id)
    body.writeString(schema.name)
    body.writeString(schema.encoding)
    body.writeUInt32(UInt32(schema.data.count))
    body.writeBytes(schema.data)
    return body.data
  }

  private func encodeChannelBody(_ channel: McapChannelRecord) -> Data {
    var body = ByteWriter(capacity: 64)
    body.writeUInt16(channel.id)
    body.writeUInt16(channel.schemaId)
    body.writeString(channel.topic)
    body.writeString(channel.messageEncoding)
    body.writeStringMap(channel.metadata)
    return body.data
  }

  private func encodeStatisticsBody() -> Data {
    let counts = channelMessageCounts.sorted { $0.key < $1.key }
    var body = ByteWriter(capacity: 52 + counts.count * 10)
    body.writeUInt64(totalMessages)
    body.writeUInt16(UInt16(schemas.count))
    body.writeUInt32(UInt32(channels.count))
    body.writeUInt32(0)
    body.writeUInt32(UInt32(metadataIndexes.count))
    body.writeUInt32(UInt32(chunkIndexes.count))
    body.writeUInt64(totalMessages == 0 ? 0 : minMessageTime)
    body.writeUInt64(totalMessages == 0 ? 0 : maxMessageTime)
    body.writeUInt32(UInt32(counts.count * 10))
    for (channelId, count) in counts {
      body.writeUInt16(channelId)
      body.writeUInt64(count)
    }
    return body.data
  }

  private func encodeChunkIndexBody(_ index: McapChunkIndexRecord) -> Data {
    var body = ByteWriter(capacity: 64 + index.messageIndexOffsets.count * 10)
    body.writeUInt64(index.messageStartTime)
    body.writeUInt64(index.messageEndTime)
    body.writeUInt64(index.chunkStartOffset)
    body.writeUInt64(index.chunkLength)
    body.writeUInt32(UInt32(index.messageIndexOffsets.count * 10))
    for (channelId, offset) in index.messageIndexOffsets {
      body.writeUInt16(channelId)
      body.writeUInt64(offset)
    }
    body.writeUInt64(index.messageIndexLength)
    body.writeString(index.compression)
    body.writeUInt64(index.compressedSize)
    body.writeUInt64(index.uncompressedSize)
    return body.data
  }

  private func encodeMetadataIndexBody(_ index: McapMetadataIndexRecord) -> Data {
    var body = ByteWriter(capacity: 24 + index.name.utf8.count)
    body.writeUInt64(index.offset)
    body.writeUInt64(index.length)
    body.writeString(index.name)
    return body.data
  }
}

struct ProtobufEncoder {
  var data: Data

  init(capacity: Int = 64) {
    data = Data()
    data.reserveCapacity(capacity)
  }

  mutating func writeVarint(_ value: UInt64) {
    var remaining = value
    while remaining >= 0x80 {
      data.append(UInt8((remaining & 0x7F) | 0x80))
      remaining >>= 7
    }
    data.append(UInt8(remaining))
  }

  mutating func writeTag(field: UInt32, wireType: UInt32) {
    writeVarint(UInt64((field << 3) | wireType))
  }

  mutating func writeInt32(field: UInt32, value: Int32, omitDefault: Bool = true) {
    if omitDefault && value == 0 { return }
    writeTag(field: field, wireType: 0)
    writeVarint(UInt64(bitPattern: Int64(value)))
  }

  mutating func writeInt64(field: UInt32, value: Int64, omitDefault: Bool = true) {
    if omitDefault && value == 0 { return }
    writeTag(field: field, wireType: 0)
    writeVarint(UInt64(bitPattern: value))
  }

  mutating func writeUInt32(field: UInt32, value: UInt32, omitDefault: Bool = true) {
    if omitDefault && value == 0 { return }
    writeTag(field: field, wireType: 0)
    writeVarint(UInt64(value))
  }

  mutating func writeFixed32(field: UInt32, value: UInt32, omitDefault: Bool = true) {
    if omitDefault && value == 0 { return }
    writeTag(field: field, wireType: 5)
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
  }

  mutating func writeString(field: UInt32, value: String, omitDefault: Bool = true) {
    if omitDefault && value.isEmpty { return }
    writeBytes(field: field, value: Data(value.utf8), omitDefault: omitDefault)
  }

  mutating func writeBytes(field: UInt32, value: Data, omitDefault: Bool = true) {
    if omitDefault && value.isEmpty { return }
    writeTag(field: field, wireType: 2)
    writeVarint(UInt64(value.count))
    data.append(value)
  }

  mutating func writeMessage(field: UInt32, value: Data) {
    writeTag(field: field, wireType: 2)
    writeVarint(UInt64(value.count))
    data.append(value)
  }

  mutating func writePackedFloats(field: UInt32, values: [Float]) {
    guard !values.isEmpty else { return }
    writeTag(field: field, wireType: 2)
    writeVarint(UInt64(values.count * 4))
    for value in values {
      var bits = value.bitPattern.littleEndian
      withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) }
    }
  }

  static func timestamp(nanoseconds: UInt64) -> Data {
    var enc = ProtobufEncoder(capacity: 16)
    let seconds = Int64(nanoseconds / 1_000_000_000)
    let nanos = Int32(nanoseconds % 1_000_000_000)
    enc.writeInt64(field: 1, value: seconds)
    enc.writeInt32(field: 2, value: nanos)
    return enc.data
  }
}

enum ProtobufSchema {
  private struct FieldSpec {
    let name: String
    let number: Int32
    let label: Int32
    let type: Int32
    let typeName: String?
    let jsonName: String
  }

  private struct MessageSpec {
    let name: String
    let fields: [FieldSpec]
  }

  private struct FileSpec {
    let name: String
    let package: String
    let dependencies: [String]
    let messages: [MessageSpec]
  }

  private static let labelOptional: Int32 = 1
  private static let labelRepeated: Int32 = 3
  private static let typeFloat: Int32 = 2
  private static let typeInt64: Int32 = 3
  private static let typeInt32: Int32 = 5
  private static let typeFixed32: Int32 = 7
  private static let typeString: Int32 = 9
  private static let typeMessage: Int32 = 11
  private static let typeBytes: Int32 = 12
  private static let typeUInt32: Int32 = 13

  private static let timestampFile = FileSpec(
    name: "google/protobuf/timestamp.proto",
    package: "google.protobuf",
    dependencies: [],
    messages: [
      MessageSpec(
        name: "Timestamp",
        fields: [
          FieldSpec(
            name: "seconds", number: 1, label: labelOptional, type: typeInt64, typeName: nil,
            jsonName: "seconds"),
          FieldSpec(
            name: "nanos", number: 2, label: labelOptional, type: typeInt32, typeName: nil,
            jsonName: "nanos"),
        ])
    ])

  static let foxgloveRawImage: Data = buildFileDescriptorSet([
    timestampFile,
    FileSpec(
      name: "foxglove/RawImage.proto",
      package: "foxglove",
      dependencies: ["google/protobuf/timestamp.proto"],
      messages: [
        MessageSpec(
          name: "RawImage",
          fields: [
            FieldSpec(
              name: "timestamp", number: 1, label: labelOptional, type: typeMessage,
              typeName: ".google.protobuf.Timestamp", jsonName: "timestamp"),
            FieldSpec(
              name: "width", number: 2, label: labelOptional, type: typeFixed32, typeName: nil,
              jsonName: "width"),
            FieldSpec(
              name: "height", number: 3, label: labelOptional, type: typeFixed32, typeName: nil,
              jsonName: "height"),
            FieldSpec(
              name: "encoding", number: 4, label: labelOptional, type: typeString, typeName: nil,
              jsonName: "encoding"),
            FieldSpec(
              name: "step", number: 5, label: labelOptional, type: typeFixed32, typeName: nil,
              jsonName: "step"),
            FieldSpec(
              name: "data", number: 6, label: labelOptional, type: typeBytes, typeName: nil,
              jsonName: "data"),
            FieldSpec(
              name: "frame_id", number: 7, label: labelOptional, type: typeString, typeName: nil,
              jsonName: "frameId"),
          ])
      ]),
  ])

  static let foxgloveCompressedVideo: Data = buildFileDescriptorSet([
    timestampFile,
    FileSpec(
      name: "foxglove/CompressedVideo.proto",
      package: "foxglove",
      dependencies: ["google/protobuf/timestamp.proto"],
      messages: [
        MessageSpec(
          name: "CompressedVideo",
          fields: [
            FieldSpec(
              name: "timestamp", number: 1, label: labelOptional, type: typeMessage,
              typeName: ".google.protobuf.Timestamp", jsonName: "timestamp"),
            FieldSpec(
              name: "frame_id", number: 2, label: labelOptional, type: typeString, typeName: nil,
              jsonName: "frameId"),
            FieldSpec(
              name: "data", number: 3, label: labelOptional, type: typeBytes, typeName: nil,
              jsonName: "data"),
            FieldSpec(
              name: "format", number: 4, label: labelOptional, type: typeString, typeName: nil,
              jsonName: "format"),
          ])
      ]),
  ])

  static let kumoMeshSection: Data = buildFileDescriptorSet([
    timestampFile,
    FileSpec(
      name: "kumo/MeshSection.proto",
      package: "kumo",
      dependencies: ["google/protobuf/timestamp.proto"],
      messages: [
        MessageSpec(
          name: "MeshSection",
          fields: [
            FieldSpec(
              name: "timestamp", number: 1, label: labelOptional, type: typeMessage,
              typeName: ".google.protobuf.Timestamp", jsonName: "timestamp"),
            FieldSpec(
              name: "pose", number: 2, label: labelRepeated, type: typeFloat, typeName: nil,
              jsonName: "pose"),
            FieldSpec(
              name: "vertices", number: 3, label: labelOptional, type: typeUInt32, typeName: nil,
              jsonName: "vertices"),
            FieldSpec(
              name: "faces", number: 4, label: labelOptional, type: typeUInt32, typeName: nil,
              jsonName: "faces"),
            FieldSpec(
              name: "positions", number: 5, label: labelOptional, type: typeBytes, typeName: nil,
              jsonName: "positions"),
            FieldSpec(
              name: "indices", number: 6, label: labelOptional, type: typeBytes, typeName: nil,
              jsonName: "indices"),
            FieldSpec(
              name: "classes", number: 7, label: labelOptional, type: typeBytes, typeName: nil,
              jsonName: "classes"),
          ])
      ]),
  ])

  private static func buildFileDescriptorSet(_ files: [FileSpec]) -> Data {
    var set = ProtobufEncoder(capacity: 512)
    for file in files {
      set.writeMessage(field: 1, value: encodeFile(file))
    }
    return set.data
  }

  private static func encodeFile(_ file: FileSpec) -> Data {
    var enc = ProtobufEncoder(capacity: 256)
    enc.writeString(field: 1, value: file.name, omitDefault: false)
    enc.writeString(field: 2, value: file.package, omitDefault: false)
    for dep in file.dependencies {
      enc.writeString(field: 3, value: dep, omitDefault: false)
    }
    for message in file.messages {
      enc.writeMessage(field: 4, value: encodeMessage(message))
    }
    enc.writeString(field: 12, value: "proto3", omitDefault: false)
    return enc.data
  }

  private static func encodeMessage(_ message: MessageSpec) -> Data {
    var enc = ProtobufEncoder(capacity: 192)
    enc.writeString(field: 1, value: message.name, omitDefault: false)
    for field in message.fields {
      enc.writeMessage(field: 2, value: encodeField(field))
    }
    return enc.data
  }

  private static func encodeField(_ field: FieldSpec) -> Data {
    var enc = ProtobufEncoder(capacity: 64)
    enc.writeString(field: 1, value: field.name, omitDefault: false)
    enc.writeInt32(field: 3, value: field.number, omitDefault: false)
    enc.writeInt32(field: 4, value: field.label, omitDefault: false)
    enc.writeInt32(field: 5, value: field.type, omitDefault: false)
    if let typeName = field.typeName {
      enc.writeString(field: 6, value: typeName, omitDefault: false)
    }
    enc.writeString(field: 10, value: field.jsonName, omitDefault: false)
    return enc.data
  }
}
