import AVFoundation
import CoreMedia
import Foundation
import UniformTypeIdentifiers
import simd

enum ContinuousFault: LocalizedError {
  case create(String)
  case invalidSample(String)
  case formatChanged(String)
  case writeFailed(String)
  case closed

  var errorDescription: String? {
    switch self {
    case .create(let detail): return "Could not create continuous recording: \(detail)"
    case .invalidSample(let detail): return "Invalid capture sample: \(detail)"
    case .formatChanged(let detail): return "Video format changed during recording: \(detail)"
    case .writeFailed(let detail): return "Could not write continuous recording: \(detail)"
    case .closed: return "Recording writer is already closed."
    }
  }
}

func makeCaptureWriter(
  format: CaptureFormat,
  directory: URL,
  name: String,
  info: CaptureInfo
) throws -> CaptureWriter {
  switch format {
  case .package:
    return try PackageWriter(directory: directory, name: name, info: info)
  case .mcap:
    return try SingleMcapWriter(directory: directory, name: name, info: info)
  }
}

private enum ContinuousSchemas {
  static let pose = Data(
    """
    {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"kumo.Pose","type":"object","required":["time_ns","transform"],"properties":{"time_ns":{"type":"integer","minimum":0},"transform":{"type":"array","items":{"type":"number"},"minItems":16,"maxItems":16}},"additionalProperties":false}
    """.utf8)

  static let calibration = Data(
    """
    {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"kumo.Calibration","type":"object","required":["time_ns","fx","fy","cx","cy","width","height"],"properties":{"time_ns":{"type":"integer","minimum":0},"fx":{"type":"number"},"fy":{"type":"number"},"cx":{"type":"number"},"cy":{"type":"number"},"width":{"type":"integer","minimum":1},"height":{"type":"integer","minimum":1}},"additionalProperties":false}
    """.utf8)

  static let tracking = Data(
    """
    {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"kumo.Tracking","type":"object","required":["time_ns","state"],"properties":{"time_ns":{"type":"integer","minimum":0},"state":{"type":"string","minLength":1},"reason":{"type":["string","null"]}},"additionalProperties":false}
    """.utf8)

  static let events = Data(
    """
    {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"kumo.Event","type":"object","required":["time_ns","kind","count","detail"],"properties":{"time_ns":{"type":"integer","minimum":0},"kind":{"type":"string","minLength":1},"stream":{"type":["string","null"]},"count":{"type":"integer","minimum":0},"detail":{"type":"object","additionalProperties":{"type":"string"}}},"additionalProperties":false}
    """.utf8)
}

private struct PosePayload: Encodable {
  let timeNs: UInt64
  let transform: [Float]

  enum CodingKeys: String, CodingKey {
    case timeNs = "time_ns"
    case transform
  }
}

private struct CalibrationPayload: Encodable {
  let timeNs: UInt64
  let fx: Float
  let fy: Float
  let cx: Float
  let cy: Float
  let width: Int
  let height: Int

  enum CodingKeys: String, CodingKey {
    case timeNs = "time_ns"
    case fx, fy, cx, cy, width, height
  }
}

private struct TrackingPayload: Encodable {
  let timeNs: UInt64
  let state: String
  let reason: String?

  enum CodingKeys: String, CodingKey {
    case timeNs = "time_ns"
    case state, reason
  }
}

private struct EventPayload: Encodable {
  let timeNs: UInt64
  let kind: String
  let stream: String?
  let count: Int
  let detail: [String: String]

  enum CodingKeys: String, CodingKey {
    case timeNs = "time_ns"
    case kind, stream, count, detail
  }
}

private struct PackageManifest: Encodable {
  struct VideoInfo: Encodable {
    let file: String
    let codec: String
    let timescale: Int32
    let width: Int
    let height: Int
    let frames: Int
  }

  struct SensorsInfo: Encodable {
    let file: String
    let streams: [String]
  }

  let format: String
  let version: Int
  let status: String
  let source: String
  let device: String
  let created: String
  let coordinates: String
  let clock: String
  let originNs: UInt64?
  let endTimeNs: UInt64?
  let reason: String?
  let video: VideoInfo?
  let sensors: SensorsInfo
  let counts: [String: Int]

  enum CodingKeys: String, CodingKey {
    case format, version, status, source, device, created, coordinates, clock
    case originNs, endTimeNs, reason, video, sensors, counts
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(format, forKey: .format)
    try container.encode(version, forKey: .version)
    try container.encode(status, forKey: .status)
    try container.encode(source, forKey: .source)
    try container.encode(device, forKey: .device)
    try container.encode(created, forKey: .created)
    try container.encode(coordinates, forKey: .coordinates)
    try container.encode(clock, forKey: .clock)
    if let originNs {
      try container.encode(originNs, forKey: .originNs)
    } else {
      try container.encodeNil(forKey: .originNs)
    }
    if let endTimeNs {
      try container.encode(endTimeNs, forKey: .endTimeNs)
    } else {
      try container.encodeNil(forKey: .endTimeNs)
    }
    if let reason {
      try container.encode(reason, forKey: .reason)
    } else {
      try container.encodeNil(forKey: .reason)
    }
    try container.encodeIfPresent(video, forKey: .video)
    try container.encode(sensors, forKey: .sensors)
    try container.encode(counts, forKey: .counts)
  }
}

private struct H264FormatSignature: Equatable {
  let width: Int
  let height: Int
  let nalLengthSize: Int
  let parameterSets: [Data]
}

private struct ValidatedH264Sample {
  let format: CMFormatDescription
  let signature: H264FormatSignature
  let keyframe: Bool
  let hasSps: Bool
  let hasPps: Bool
  let hasInBandSps: Bool
  let hasInBandPps: Bool
  let avcc: Data
  let nalRanges: [(start: Int, end: Int, nalType: UInt8)]
}

private func currentPublishTimeNs() -> UInt64 {
  CaptureClock.nanoseconds(ProcessInfo.processInfo.systemUptime)
}

private func packTransform(_ matrix: simd_float4x4) throws -> [Float] {
  var values: [Float] = []
  values.reserveCapacity(16)
  for col in 0..<4 {
    for row in 0..<4 {
      let value = matrix[col][row]
      guard value.isFinite else {
        throw ContinuousFault.invalidSample("Transform contains non-finite value.")
      }
      values.append(value)
    }
  }
  return values
}

private func attachmentIndicatesSync(_ sample: CMSampleBuffer) -> Bool {
  guard
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
      as? [[CFString: Any]],
    let first = attachments.first
  else {
    return true
  }
  return (first[kCMSampleAttachmentKey_NotSync] as? Bool) != true
}

private func validateH264Sample(_ sample: CMSampleBuffer) throws -> ValidatedH264Sample {
  guard CMSampleBufferIsValid(sample), CMSampleBufferDataIsReady(sample) else {
    throw ContinuousFault.invalidSample("Video sample buffer is invalid or not ready.")
  }
  guard let format = CMSampleBufferGetFormatDescription(sample) else {
    throw ContinuousFault.invalidSample("Video sample buffer is missing format description.")
  }
  guard CMFormatDescriptionGetMediaType(format) == kCMMediaType_Video,
    CMFormatDescriptionGetMediaSubType(format) == kCMVideoCodecType_H264
  else {
    throw ContinuousFault.invalidSample("Video sample buffer must be H.264 (avc1).")
  }
  let dims = CMVideoFormatDescriptionGetDimensions(format)
  guard dims.width > 0, dims.height > 0 else {
    throw ContinuousFault.invalidSample("Video sample buffer has non-positive dimensions.")
  }

  var parameterSetCount = 0
  var nalLengthSize: Int32 = 4
  let headerStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
    format,
    parameterSetIndex: 0,
    parameterSetPointerOut: nil,
    parameterSetSizeOut: nil,
    parameterSetCountOut: &parameterSetCount,
    nalUnitHeaderLengthOut: &nalLengthSize)
  guard headerStatus == noErr, nalLengthSize == 1 || nalLengthSize == 2 || nalLengthSize == 4 else {
    throw ContinuousFault.invalidSample("Could not read H.264 parameter sets from format.")
  }

  var parameterSets: [Data] = []
  parameterSets.reserveCapacity(parameterSetCount)
  var formatHasSps = false
  var formatHasPps = false
  for index in 0..<parameterSetCount {
    var pointer: UnsafePointer<UInt8>?
    var size = 0
    let paramStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
      format,
      parameterSetIndex: index,
      parameterSetPointerOut: &pointer,
      parameterSetSizeOut: &size,
      parameterSetCountOut: nil,
      nalUnitHeaderLengthOut: nil)
    guard paramStatus == noErr, let pointer, size > 0 else {
      throw ContinuousFault.invalidSample("Could not extract H.264 parameter set \(index).")
    }
    let data = Data(bytes: pointer, count: size)
    let nalType = data[0] & 0x1F
    if nalType == 7 { formatHasSps = true }
    if nalType == 8 { formatHasPps = true }
    parameterSets.append(data)
  }

  guard let blockBuffer = CMSampleBufferGetDataBuffer(sample) else {
    throw ContinuousFault.invalidSample("Video sample buffer has no data buffer.")
  }
  let totalLength = CMBlockBufferGetDataLength(blockBuffer)
  guard totalLength > 0 else {
    throw ContinuousFault.invalidSample("Video sample buffer has no encoded payload.")
  }

  var avcc = Data(count: totalLength)
  let copyStatus = avcc.withUnsafeMutableBytes { dest -> OSStatus in
    guard let base = dest.baseAddress else { return kCMBlockBufferBadPointerParameterErr }
    return CMBlockBufferCopyDataBytes(
      blockBuffer, atOffset: 0, dataLength: totalLength, destination: base)
  }
  guard copyStatus == kCMBlockBufferNoErr else {
    throw ContinuousFault.invalidSample("Could not copy H.264 sample data.")
  }

  let lengthWidth = Int(nalLengthSize)
  var nalRanges: [(start: Int, end: Int, nalType: UInt8)] = []
  var hasInBandSps = false
  var hasInBandPps = false
  var hasIdr = false

  try avcc.withUnsafeBytes { raw in
    var offset = 0
    while offset < totalLength {
      guard offset + lengthWidth <= totalLength else {
        throw ContinuousFault.invalidSample("Truncated AVCC NAL length prefix.")
      }
      var nalLength = 0
      for i in 0..<lengthWidth {
        nalLength = (nalLength << 8) | Int(raw[offset + i])
      }
      offset += lengthWidth
      guard nalLength > 0, offset + nalLength <= totalLength else {
        throw ContinuousFault.invalidSample("Invalid AVCC NAL unit length.")
      }
      let nalType = raw[offset] & 0x1F
      if nalType == 5 { hasIdr = true }
      if nalType == 7 { hasInBandSps = true }
      if nalType == 8 { hasInBandPps = true }
      nalRanges.append((offset, offset + nalLength, nalType))
      offset += nalLength
    }
  }

  guard !nalRanges.isEmpty else {
    throw ContinuousFault.invalidSample("Video sample contained no NAL units.")
  }

  let signature = H264FormatSignature(
    width: Int(dims.width),
    height: Int(dims.height),
    nalLengthSize: lengthWidth,
    parameterSets: parameterSets)
  let isKeyframe = attachmentIndicatesSync(sample) && hasIdr
  return ValidatedH264Sample(
    format: format,
    signature: signature,
    keyframe: isKeyframe,
    hasSps: formatHasSps || hasInBandSps,
    hasPps: formatHasPps || hasInBandPps,
    hasInBandSps: hasInBandSps,
    hasInBandPps: hasInBandPps,
    avcc: avcc,
    nalRanges: nalRanges)
}

private func buildAnnexB(_ validated: ValidatedH264Sample) -> Data {
  let startCode = Data([0x00, 0x00, 0x00, 0x01])
  var annexB = Data()
  annexB.reserveCapacity(validated.avcc.count + validated.nalRanges.count * 4 + 128)

  if validated.keyframe && !(validated.hasInBandSps && validated.hasInBandPps) {
    for paramSet in validated.signature.parameterSets {
      annexB.append(startCode)
      annexB.append(paramSet)
    }
  }

  for range in validated.nalRanges {
    annexB.append(startCode)
    annexB.append(validated.avcc.subdata(in: range.start..<range.end))
  }
  return annexB
}

private func patchMoofSequence(_ segmentData: Data, sequenceNumber: UInt32) -> Data {
  var patched = segmentData
  let total = patched.count
  var offset = 0
  while offset + 8 <= total {
    let size32 = readBigEndianUInt32(patched, at: offset)
    var headerSize = 8
    var boxSize = Int(size32)
    if size32 == 1 {
      guard offset + 16 <= total else { break }
      let size64 = readBigEndianUInt64(patched, at: offset + 8)
      guard size64 >= 16, size64 <= UInt64(total - offset) else { break }
      headerSize = 16
      boxSize = Int(size64)
    } else if size32 == 0 {
      boxSize = total - offset
    } else if size32 < 8 || offset + boxSize > total {
      break
    }

    if matchesFourCC(patched, at: offset + 4, a: 0x6D, b: 0x6F, c: 0x6F, d: 0x66) {
      var childOffset = offset + headerSize
      let moofEnd = offset + boxSize
      while childOffset + 8 <= moofEnd {
        let childSize32 = readBigEndianUInt32(patched, at: childOffset)
        var childHeader = 8
        var childSize = Int(childSize32)
        if childSize32 == 1 {
          guard childOffset + 16 <= moofEnd else { break }
          let childSize64 = readBigEndianUInt64(patched, at: childOffset + 8)
          guard childSize64 >= 16, childSize64 <= UInt64(moofEnd - childOffset) else { break }
          childHeader = 16
          childSize = Int(childSize64)
        } else if childSize32 == 0 {
          childSize = moofEnd - childOffset
        } else if childSize32 < 8 || childOffset + childSize > moofEnd {
          break
        }
        if matchesFourCC(patched, at: childOffset + 4, a: 0x6D, b: 0x66, c: 0x68, d: 0x64)
          && childOffset + childHeader + 8 <= moofEnd
        {
          let seqPos = childOffset + childHeader + 4
          var be = sequenceNumber.bigEndian
          withUnsafeBytes(of: &be) { bytes in
            patched.replaceSubrange(seqPos..<(seqPos + 4), with: bytes)
          }
          return patched
        }
        childOffset += childSize
      }
    }
    offset += boxSize
  }
  return patched
}

private func readBigEndianUInt32(_ data: Data, at offset: Int) -> UInt32 {
  (UInt32(data[offset]) << 24)
    | (UInt32(data[offset + 1]) << 16)
    | (UInt32(data[offset + 2]) << 8)
    | UInt32(data[offset + 3])
}

private func readBigEndianUInt64(_ data: Data, at offset: Int) -> UInt64 {
  let hi = UInt64(readBigEndianUInt32(data, at: offset))
  let lo = UInt64(readBigEndianUInt32(data, at: offset + 4))
  return (hi << 32) | lo
}

private func matchesFourCC(
  _ data: Data, at offset: Int, a: UInt8, b: UInt8, c: UInt8, d: UInt8
) -> Bool {
  data[offset] == a && data[offset + 1] == b && data[offset + 2] == c && data[offset + 3] == d
}

private final class SensorLog {
  let writer: McapWriter
  let poseChannel: UInt16
  let calibrationChannel: UInt16
  let trackingChannel: UInt16
  let depthChannel: UInt16
  let confidenceChannel: UInt16
  let meshChannel: UInt16
  let eventsChannel: UInt16
  let imageChannel: UInt16?

  private let jsonEncoder: JSONEncoder
  private(set) var counts: [CaptureStream: Int] = {
    var dict: [CaptureStream: Int] = [:]
    for stream in CaptureStream.allCases { dict[stream] = 0 }
    return dict
  }()

  init(url: URL, info: CaptureInfo, includeImageChannel: Bool) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    jsonEncoder = encoder

    do {
      writer = try McapWriter(url: url, profile: "", library: "kumo-swift/0.1")
      try writer.addMetadata(
        name: "kumo.capture",
        metadata: [
          "clock": "host_uptime_ns",
          "coordinates": info.coordinates,
          "created": info.created,
          "device": info.device,
          "format": info.format.rawValue,
          "source": info.source,
          "version": "1",
        ])

      if includeImageChannel {
        let videoSchema = try writer.registerSchema(
          name: "foxglove.CompressedVideo",
          encoding: "protobuf",
          data: ProtobufSchema.foxgloveCompressedVideo)
        imageChannel = try writer.registerChannel(
          topic: CaptureStream.image.rawValue,
          messageEncoding: "protobuf",
          schemaId: videoSchema,
          metadata: ["codec": "h264", "frame_id": "camera"])
      } else {
        imageChannel = nil
      }

      let poseSchema = try writer.registerSchema(
        name: "kumo.Pose", encoding: "jsonschema", data: ContinuousSchemas.pose)
      poseChannel = try writer.registerChannel(
        topic: CaptureStream.pose.rawValue,
        messageEncoding: "json",
        schemaId: poseSchema,
        metadata: ["coordinates": info.coordinates])

      let calibrationSchema = try writer.registerSchema(
        name: "kumo.Calibration", encoding: "jsonschema", data: ContinuousSchemas.calibration)
      calibrationChannel = try writer.registerChannel(
        topic: CaptureStream.calibration.rawValue,
        messageEncoding: "json",
        schemaId: calibrationSchema)

      let trackingSchema = try writer.registerSchema(
        name: "kumo.Tracking", encoding: "jsonschema", data: ContinuousSchemas.tracking)
      trackingChannel = try writer.registerChannel(
        topic: CaptureStream.tracking.rawValue,
        messageEncoding: "json",
        schemaId: trackingSchema)

      let rawImageSchema = try writer.registerSchema(
        name: "foxglove.RawImage", encoding: "protobuf", data: ProtobufSchema.foxgloveRawImage)
      depthChannel = try writer.registerChannel(
        topic: CaptureStream.depth.rawValue,
        messageEncoding: "protobuf",
        schemaId: rawImageSchema,
        metadata: ["encoding": "32FC1", "units": "metres"])

      confidenceChannel = try writer.registerChannel(
        topic: CaptureStream.confidence.rawValue,
        messageEncoding: "protobuf",
        schemaId: rawImageSchema,
        metadata: ["encoding": "mono8", "levels": "0=low,1=medium,2=high"])

      let meshSchema = try writer.registerSchema(
        name: "kumo.MeshSection", encoding: "protobuf", data: ProtobufSchema.kumoMeshSection)
      meshChannel = try writer.registerChannel(
        topic: CaptureStream.mesh.rawValue,
        messageEncoding: "protobuf",
        schemaId: meshSchema,
        metadata: ["coordinates": info.coordinates])

      let eventsSchema = try writer.registerSchema(
        name: "kumo.Event", encoding: "jsonschema", data: ContinuousSchemas.events)
      eventsChannel = try writer.registerChannel(
        topic: CaptureStream.events.rawValue,
        messageEncoding: "json",
        schemaId: eventsSchema)

      try writer.synchronize()
    } catch let fault as ContinuousFault {
      throw fault
    } catch {
      throw ContinuousFault.create(error.localizedDescription)
    }
  }

  func recordOrigin(time: UInt64, width: Int, height: Int) throws {
    do {
      try writer.addMetadata(
        name: "kumo.origin",
        metadata: [
          "origin_ns": String(time),
          "video_codec": "avc1",
          "video_height": String(height),
          "video_width": String(width),
        ])
      try writer.synchronize()
    } catch {
      throw ContinuousFault.writeFailed(error.localizedDescription)
    }
  }

  func writeImage(annexB: Data, time: UInt64) throws {
    guard let channel = imageChannel else {
      throw ContinuousFault.writeFailed("Image channel is not registered.")
    }
    var proto = ProtobufEncoder(capacity: 32 + annexB.count)
    proto.writeMessage(field: 1, value: ProtobufEncoder.timestamp(nanoseconds: time))
    proto.writeString(field: 2, value: "camera")
    proto.writeBytes(field: 3, value: annexB)
    proto.writeString(field: 4, value: "h264")
    try writeMessage(channel: channel, stream: .image, time: time, payload: proto.data)
  }

  func writePose(_ sample: PoseSample) throws {
    let packed = try packTransform(sample.transform)
    let payload = try encodeJson(PosePayload(timeNs: sample.time, transform: packed))
    try writeMessage(channel: poseChannel, stream: .pose, time: sample.time, payload: payload)
  }

  func writeCalibration(_ sample: CalibrationSample) throws {
    guard sample.width > 0, sample.height > 0,
      sample.fx.isFinite, sample.fy.isFinite, sample.cx.isFinite, sample.cy.isFinite,
      sample.fx > 0, sample.fy > 0
    else {
      throw ContinuousFault.invalidSample("Invalid camera calibration values.")
    }
    let payload = try encodeJson(
      CalibrationPayload(
        timeNs: sample.time,
        fx: sample.fx,
        fy: sample.fy,
        cx: sample.cx,
        cy: sample.cy,
        width: sample.width,
        height: sample.height))
    try writeMessage(
      channel: calibrationChannel, stream: .calibration, time: sample.time, payload: payload)
  }

  func writeTracking(_ sample: TrackingSample) throws {
    guard !sample.state.isEmpty else {
      throw ContinuousFault.invalidSample("Tracking state cannot be empty.")
    }
    let payload = try encodeJson(
      TrackingPayload(timeNs: sample.time, state: sample.state, reason: sample.reason))
    try writeMessage(
      channel: trackingChannel, stream: .tracking, time: sample.time, payload: payload)
  }

  func writeDepth(_ sample: DepthSample) throws {
    guard sample.width > 0, sample.height > 0 else {
      throw ContinuousFault.invalidSample("Depth dimensions must be positive.")
    }
    let (pixels, overflow1) = sample.width.multipliedReportingOverflow(by: sample.height)
    let (expectedBytes, overflow2) = pixels.multipliedReportingOverflow(by: 4)
    guard !overflow1, !overflow2, sample.metres.count == expectedBytes,
      sample.width <= Int(UInt32.max), sample.height <= Int(UInt32.max),
      sample.width * 4 <= Int(UInt32.max)
    else {
      throw ContinuousFault.invalidSample("Depth payload size does not match width * height * 4.")
    }
    var proto = ProtobufEncoder(capacity: 64 + sample.metres.count)
    proto.writeMessage(field: 1, value: ProtobufEncoder.timestamp(nanoseconds: sample.time))
    proto.writeFixed32(field: 2, value: UInt32(sample.width))
    proto.writeFixed32(field: 3, value: UInt32(sample.height))
    proto.writeString(field: 4, value: "32FC1")
    proto.writeFixed32(field: 5, value: UInt32(sample.width * 4))
    proto.writeBytes(field: 6, value: sample.metres)
    proto.writeString(field: 7, value: "camera")
    try writeMessage(channel: depthChannel, stream: .depth, time: sample.time, payload: proto.data)
  }

  func writeConfidence(_ sample: ConfidenceSample) throws {
    guard sample.width > 0, sample.height > 0 else {
      throw ContinuousFault.invalidSample("Confidence dimensions must be positive.")
    }
    let (expectedBytes, overflow) = sample.width.multipliedReportingOverflow(by: sample.height)
    guard !overflow, sample.levels.count == expectedBytes,
      sample.width <= Int(UInt32.max), sample.height <= Int(UInt32.max)
    else {
      throw ContinuousFault.invalidSample("Confidence payload size does not match width * height.")
    }
    var proto = ProtobufEncoder(capacity: 64 + sample.levels.count)
    proto.writeMessage(field: 1, value: ProtobufEncoder.timestamp(nanoseconds: sample.time))
    proto.writeFixed32(field: 2, value: UInt32(sample.width))
    proto.writeFixed32(field: 3, value: UInt32(sample.height))
    proto.writeString(field: 4, value: "mono8")
    proto.writeFixed32(field: 5, value: UInt32(sample.width))
    proto.writeBytes(field: 6, value: sample.levels)
    proto.writeString(field: 7, value: "camera")
    try writeMessage(
      channel: confidenceChannel, stream: .confidence, time: sample.time, payload: proto.data)
  }

  func writeMesh(_ section: MeshSection) throws {
    guard section.vertices >= 0, section.faces >= 0,
      section.vertices <= Int(UInt32.max), section.faces <= Int(UInt32.max)
    else {
      throw ContinuousFault.invalidSample("Invalid mesh section counts.")
    }
    let (posBytes, ov1) = section.vertices.multipliedReportingOverflow(by: 12)
    let (idxBytes, ov2) = section.faces.multipliedReportingOverflow(by: 12)
    guard !ov1, !ov2,
      section.positions.count == posBytes,
      section.indices.count == idxBytes,
      section.classes.count == section.faces
    else {
      throw ContinuousFault.invalidSample("Mesh section payload sizes do not match counts.")
    }
    let packedPose = try packTransform(section.pose)
    var proto = ProtobufEncoder(
      capacity: 128 + section.positions.count + section.indices.count + section.classes.count)
    proto.writeMessage(field: 1, value: ProtobufEncoder.timestamp(nanoseconds: section.time))
    proto.writePackedFloats(field: 2, values: packedPose)
    proto.writeUInt32(field: 3, value: UInt32(section.vertices))
    proto.writeUInt32(field: 4, value: UInt32(section.faces))
    proto.writeBytes(field: 5, value: section.positions)
    proto.writeBytes(field: 6, value: section.indices)
    proto.writeBytes(field: 7, value: section.classes)
    try writeMessage(channel: meshChannel, stream: .mesh, time: section.time, payload: proto.data)
  }

  func writeEvent(_ event: CaptureEvent) throws {
    guard !event.kind.isEmpty, event.count >= 0 else {
      throw ContinuousFault.invalidSample("Invalid capture event.")
    }
    guard event.kind != "end" else {
      throw ContinuousFault.invalidSample("End event is written by finish(reason:time:).")
    }
    let payload = try encodeJson(
      EventPayload(
        timeNs: event.time,
        kind: event.kind,
        stream: event.stream?.rawValue,
        count: event.count,
        detail: event.detail))
    try writeMessage(channel: eventsChannel, stream: .events, time: event.time, payload: payload)
  }

  func writeEndEvent(
    reason: String,
    time: UInt64,
    imageCount: Int,
    extraDetail: [String: String] = [:]
  ) throws {
    var detail = extraDetail
    detail["reason"] = reason
    for stream in CaptureStream.allCases {
      let value: Int
      if stream == .image {
        value = imageCount
      } else if stream == .events {
        value = (counts[.events] ?? 0) + 1
      } else {
        value = counts[stream] ?? 0
      }
      detail["count_\(stream.rawValue)"] = String(value)
    }
    let payload = try encodeJson(
      EventPayload(
        timeNs: time,
        kind: "end",
        stream: nil,
        count: 0,
        detail: detail))
    try writeMessage(channel: eventsChannel, stream: .events, time: time, payload: payload)
  }

  private func encodeJson<T: Encodable>(_ value: T) throws -> Data {
    do {
      return try jsonEncoder.encode(value)
    } catch {
      throw ContinuousFault.invalidSample(error.localizedDescription)
    }
  }

  private func writeMessage(
    channel: UInt16, stream: CaptureStream, time: UInt64, payload: Data
  ) throws {
    do {
      try writer.addMessage(
        channelId: channel,
        logTime: time,
        publishTime: currentPublishTimeNs(),
        data: payload)
      counts[stream, default: 0] += 1
    } catch {
      throw ContinuousFault.writeFailed(error.localizedDescription)
    }
  }
}

private final class FragmentFileSink: NSObject, AVAssetWriterDelegate {
  private let lock = NSLock()
  private var file: FileHandle?
  private var closed = false
  private var writtenBytes = 0
  private var writeError: Error?
  private var wroteInitSegment = false
  private var nextSequenceNumber: UInt32 = 1
  private let segmentSemaphore = DispatchSemaphore(value: 0)

  var bytes: Int {
    lock.lock()
    defer { lock.unlock() }
    return writtenBytes
  }

  var lastError: Error? {
    lock.lock()
    defer { lock.unlock() }
    return writeError
  }

  init(url: URL) throws {
    do {
      try Data().write(to: url, options: .withoutOverwriting)
      file = try FileHandle(forWritingTo: url)
    } catch {
      throw ContinuousFault.create(error.localizedDescription)
    }
  }

  func assetWriter(
    _ writer: AVAssetWriter,
    didOutputSegmentData segmentData: Data,
    segmentType: AVAssetSegmentType,
    segmentReport: AVAssetSegmentReport?
  ) {
    lock.lock()
    if !closed, let handle = file {
      if segmentType == .initialization {
        if !wroteInitSegment {
          wroteInitSegment = true
          do {
            try handle.write(contentsOf: segmentData)
            try handle.synchronize()
            writtenBytes += segmentData.count
          } catch {
            writeError = error
          }
        }
      } else {
        let sequence = nextSequenceNumber
        nextSequenceNumber = sequence &+ 1
        let output = patchMoofSequence(segmentData, sequenceNumber: sequence)
        do {
          try handle.write(contentsOf: output)
          try handle.synchronize()
          writtenBytes += output.count
        } catch {
          writeError = error
        }
      }
    }
    lock.unlock()
    if segmentType == .separable {
      segmentSemaphore.signal()
    }
  }

  func waitForSegment(timeoutSeconds: TimeInterval = 5.0) {
    _ = segmentSemaphore.wait(timeout: .now() + timeoutSeconds)
  }

  func close() {
    lock.lock()
    if !closed {
      closed = true
      if let handle = file {
        try? handle.synchronize()
        try? handle.close()
        file = nil
      }
    }
    lock.unlock()
  }
}

final class PackageWriter: CaptureWriter {
  private static let videoTimescale: Int32 = 1_000_000_000
  private static let defaultNominalDurationNs: UInt64 = 33_333_333
  private static let maxSampleDurationNs: UInt64 = 2_000_000_000
  private static let maxNominalUpdateNs: UInt64 = 250_000_000

  private struct PendingVideoFrame {
    let sample: CMSampleBuffer
    let timeNs: UInt64
    let keyframe: Bool
  }

  let url: URL
  private let info: CaptureInfo
  private let manifestURL: URL
  private let videoURL: URL
  private let sensors: SensorLog
  private let manifestEncoder: JSONEncoder

  private var assetWriter: AVAssetWriter?
  private var videoInput: AVAssetWriterInput?
  private var videoSink: FragmentFileSink?

  private var originNs: UInt64?
  private var initialFormat: H264FormatSignature?
  private var lastVideoTimeNs: UInt64?
  private var nominalDurationNs: UInt64 = defaultNominalDurationNs
  private var pendingFrame: PendingVideoFrame?
  private var videoWidth: Int?
  private var videoHeight: Int?
  private var videoFrames = 0
  private var framesInSegment = 0
  private var manifestBytes = 0
  private var closed = false

  var bytes: Int {
    manifestBytes + (videoSink?.bytes ?? 0) + sensors.writer.bytesWritten
  }

  init(directory: URL, name: String, info: CaptureInfo) throws {
    guard !name.isEmpty else {
      throw ContinuousFault.create("Recording name cannot be empty.")
    }
    let packageName = name.hasSuffix(".kumoc") ? name : "\(name).kumoc"
    let packageURL = directory.appendingPathComponent(packageName, isDirectory: true)
    guard !FileManager.default.fileExists(atPath: packageURL.path) else {
      throw ContinuousFault.create("Recording already exists at \(packageURL.lastPathComponent).")
    }
    do {
      try FileManager.default.createDirectory(at: packageURL, withIntermediateDirectories: true)
    } catch {
      throw ContinuousFault.create(error.localizedDescription)
    }

    url = packageURL
    self.info = info
    manifestURL = packageURL.appendingPathComponent("manifest.json")
    videoURL = packageURL.appendingPathComponent("video.mp4")

    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    manifestEncoder = encoder

    do {
      sensors = try SensorLog(
        url: packageURL.appendingPathComponent("sensors.mcap"),
        info: info,
        includeImageChannel: false)
      try writeManifest(status: "recording", endTimeNs: nil, reason: nil)
    } catch {
      try? FileManager.default.removeItem(at: packageURL)
      throw error
    }
  }

  func video(_ sample: CMSampleBuffer, time: UInt64) throws {
    try ensureOpen()
    let validated = try validateH264Sample(sample)
    if let previous = lastVideoTimeNs, time <= previous {
      throw ContinuousFault.invalidSample(
        "Video timestamp \(time) must be strictly greater than previous \(previous).")
    }
    if let expectedFormat = initialFormat {
      guard validated.signature == expectedFormat else {
        throw ContinuousFault.formatChanged(
          "Video format description or SPS/PPS changed from initial stream configuration.")
      }
    } else {
      guard validated.keyframe else {
        throw ContinuousFault.invalidSample("First video frame must be a keyframe.")
      }
      guard validated.hasSps && validated.hasPps else {
        throw ContinuousFault.invalidSample(
          "First video frame is missing H.264 SPS/PPS parameter sets.")
      }
    }

    if let pending = pendingFrame {
      let gapNs = time - pending.timeNs
      if gapNs > Self.maxSampleDurationNs {
        guard validated.keyframe else {
          throw ContinuousFault.invalidSample(
            "Video gap of \(gapNs) ns exceeds maximum within-fragment duration and requires a keyframe."
          )
        }
        try appendFrame(pending, durationNs: nominalDurationNs)
        try finishCurrentAssetWriter()
        guard let origin = originNs else {
          throw ContinuousFault.writeFailed("Video origin is missing.")
        }
        try startSegmentWriter(format: validated.format, startRelNs: time - origin)
      } else {
        try appendFrame(pending, durationNs: gapNs)
        if gapNs <= Self.maxNominalUpdateNs {
          nominalDurationNs = gapNs
        }
        if framesInSegment > 0 && validated.keyframe,
          let writer = assetWriter, let sink = videoSink
        {
          writer.flushSegment()
          sink.waitForSegment()
          if let err = sink.lastError {
            throw ContinuousFault.writeFailed(err.localizedDescription)
          }
          framesInSegment = 0
        }
      }
    } else {
      try startVideoCapture(validated: validated, origin: time)
    }

    pendingFrame = PendingVideoFrame(sample: sample, timeNs: time, keyframe: validated.keyframe)
    lastVideoTimeNs = time
    videoFrames += 1
  }

  func pose(_ sample: PoseSample) throws {
    try ensureOpen()
    try sensors.writePose(sample)
  }

  func calibration(_ sample: CalibrationSample) throws {
    try ensureOpen()
    try sensors.writeCalibration(sample)
  }

  func tracking(_ sample: TrackingSample) throws {
    try ensureOpen()
    try sensors.writeTracking(sample)
  }

  func depth(_ sample: DepthSample) throws {
    try ensureOpen()
    try sensors.writeDepth(sample)
  }

  func confidence(_ sample: ConfidenceSample) throws {
    try ensureOpen()
    try sensors.writeConfidence(sample)
  }

  func mesh(_ section: MeshSection) throws {
    try ensureOpen()
    try sensors.writeMesh(section)
  }

  func event(_ event: CaptureEvent) throws {
    try ensureOpen()
    try sensors.writeEvent(event)
  }

  func finish(reason: String, time: UInt64) throws {
    try ensureOpen()
    closed = true
    var finishError: Error?

    if let pending = pendingFrame {
      let rawTail = time > pending.timeNs ? time - pending.timeNs : nominalDurationNs
      let tailDuration = min(rawTail, nominalDurationNs * 2, Self.maxSampleDurationNs)
      do {
        try appendFrame(pending, durationNs: tailDuration)
      } catch {
        finishError = finishError ?? error
      }
      pendingFrame = nil
    }

    if assetWriter != nil {
      do {
        try finishCurrentAssetWriter()
      } catch {
        finishError = finishError ?? error
      }
    }
    if let sink = videoSink {
      sink.close()
      if let err = sink.lastError {
        finishError = finishError ?? ContinuousFault.writeFailed(err.localizedDescription)
      }
    }

    let status = videoFrames == 0 ? "complete_no_video" : "complete"
    do {
      try sensors.writeEndEvent(
        reason: reason,
        time: time,
        imageCount: videoFrames,
        extraDetail: ["outcome": videoFrames == 0 ? "no_video" : "complete"])
    } catch {
      finishError = finishError ?? error
    }

    do {
      try sensors.writer.finish()
    } catch {
      finishError = finishError ?? ContinuousFault.writeFailed(error.localizedDescription)
    }

    if let error = finishError {
      throw error
    }
    try writeManifest(status: status, endTimeNs: time, reason: reason)
  }

  func preservePartial() {
    guard !closed else { return }
    closed = true
    if let pending = pendingFrame {
      try? appendFrame(pending, durationNs: nominalDurationNs)
      pendingFrame = nil
    }
    if let writer = assetWriter, let sink = videoSink {
      if framesInSegment > 0 && writer.status == .writing {
        writer.flushSegment()
        sink.waitForSegment(timeoutSeconds: 2.0)
      }
      sink.close()
      writer.cancelWriting()
      assetWriter = nil
      videoInput = nil
    }
    sensors.writer.preservePartial()
    try? writeManifest(status: "recording", endTimeNs: nil, reason: nil)
  }

  private func appendFrame(_ frame: PendingVideoFrame, durationNs: UInt64) throws {
    guard let writer = assetWriter, let input = videoInput, let sink = videoSink,
      let origin = originNs
    else {
      throw ContinuousFault.writeFailed("Video writer is not initialized.")
    }
    if let err = sink.lastError {
      throw ContinuousFault.writeFailed(err.localizedDescription)
    }
    guard writer.status == .writing else {
      throw ContinuousFault.writeFailed(
        writer.error?.localizedDescription ?? "AVAssetWriter is not writing.")
    }
    let relNs = frame.timeNs - origin
    let retimed = try retimeSample(frame.sample, relativeNs: relNs, durationNs: durationNs)
    var spins = 0
    while !input.isReadyForMoreMediaData && spins < 500 {
      Thread.sleep(forTimeInterval: 0.001)
      spins += 1
    }
    guard input.isReadyForMoreMediaData else {
      throw ContinuousFault.writeFailed("Video input not ready for media data.")
    }
    guard input.append(retimed) else {
      throw ContinuousFault.writeFailed(
        writer.error?.localizedDescription ?? "Could not append video sample.")
    }
    framesInSegment += 1
  }

  private func ensureOpen() throws {
    guard !closed else { throw ContinuousFault.closed }
  }

  private func startVideoCapture(validated: ValidatedH264Sample, origin: UInt64) throws {
    let sink = try FragmentFileSink(url: videoURL)
    videoSink = sink
    do {
      try startSegmentWriter(format: validated.format, startRelNs: 0)
    } catch {
      sink.close()
      videoSink = nil
      try? FileManager.default.removeItem(at: videoURL)
      throw error
    }

    originNs = origin
    initialFormat = validated.signature
    videoWidth = validated.signature.width
    videoHeight = validated.signature.height

    try sensors.recordOrigin(
      time: origin, width: validated.signature.width, height: validated.signature.height)
    try writeManifest(status: "recording", endTimeNs: nil, reason: nil)
  }

  private func startSegmentWriter(format: CMFormatDescription, startRelNs: UInt64) throws {
    guard let sink = videoSink else {
      throw ContinuousFault.writeFailed("Video file sink is missing.")
    }
    guard startRelNs <= UInt64(Int64.max) else {
      throw ContinuousFault.invalidSample("Relative video timestamp exceeds Int64 range.")
    }
    let startTime = CMTime(value: CMTimeValue(startRelNs), timescale: Self.videoTimescale)
    let writer = AVAssetWriter(contentType: UTType.mpeg4Movie)
    writer.outputFileTypeProfile = .mpeg4CMAFCompliant
    writer.preferredOutputSegmentInterval = .indefinite
    writer.initialSegmentStartTime = startTime
    writer.delegate = sink
    writer.movieTimeScale = Self.videoTimescale

    let input = AVAssetWriterInput(mediaType: .video, outputSettings: nil, sourceFormatHint: format)
    input.expectsMediaDataInRealTime = true
    input.mediaTimeScale = Self.videoTimescale
    guard writer.canAdd(input) else {
      throw ContinuousFault.create("Cannot add passthrough H.264 video input.")
    }
    writer.add(input)
    guard writer.startWriting() else {
      throw ContinuousFault.create(
        writer.error?.localizedDescription ?? "Could not start AVAssetWriter.")
    }
    writer.startSession(atSourceTime: startTime)

    assetWriter = writer
    videoInput = input
    framesInSegment = 0
  }

  private func finishCurrentAssetWriter() throws {
    guard let writer = assetWriter, let input = videoInput, let sink = videoSink else { return }
    input.markAsFinished()
    let done = DispatchSemaphore(value: 0)
    writer.finishWriting { done.signal() }
    done.wait()
    assetWriter = nil
    videoInput = nil
    framesInSegment = 0
    if let err = sink.lastError {
      throw ContinuousFault.writeFailed(err.localizedDescription)
    }
    guard writer.status == .completed else {
      throw ContinuousFault.writeFailed(
        writer.error?.localizedDescription ?? "Video writer did not complete.")
    }
  }

  private func retimeSample(
    _ sample: CMSampleBuffer, relativeNs: UInt64, durationNs: UInt64
  ) throws -> CMSampleBuffer {
    guard relativeNs <= UInt64(Int64.max), durationNs <= Self.maxSampleDurationNs else {
      throw ContinuousFault.invalidSample("Video timestamp or duration out of representable range.")
    }
    var timing = CMSampleTimingInfo(
      duration: CMTime(value: CMTimeValue(durationNs), timescale: Self.videoTimescale),
      presentationTimeStamp: CMTime(value: CMTimeValue(relativeNs), timescale: Self.videoTimescale),
      decodeTimeStamp: .invalid)
    var copy: CMSampleBuffer?
    let status = CMSampleBufferCreateCopyWithNewTiming(
      allocator: kCFAllocatorDefault,
      sampleBuffer: sample,
      sampleTimingEntryCount: 1,
      sampleTimingArray: &timing,
      sampleBufferOut: &copy)
    guard status == noErr, let copy else {
      throw ContinuousFault.invalidSample("Could not retime video sample buffer (\(status)).")
    }
    return copy
  }

  private func writeManifest(status: String, endTimeNs: UInt64?, reason: String?) throws {
    var counts: [String: Int] = [:]
    for stream in CaptureStream.allCases {
      if stream == .image {
        counts[stream.rawValue] = videoFrames
      } else {
        counts[stream.rawValue] = sensors.counts[stream] ?? 0
      }
    }
    let videoInfo: PackageManifest.VideoInfo?
    if let width = videoWidth, let height = videoHeight {
      videoInfo = PackageManifest.VideoInfo(
        file: "video.mp4",
        codec: "avc1",
        timescale: Self.videoTimescale,
        width: width,
        height: height,
        frames: videoFrames)
    } else {
      videoInfo = nil
    }
    let manifest = PackageManifest(
      format: "kumo.continuous.package",
      version: 1,
      status: status,
      source: info.source,
      device: info.device,
      created: info.created,
      coordinates: info.coordinates,
      clock: "host_uptime_ns",
      originNs: originNs,
      endTimeNs: endTimeNs,
      reason: reason,
      video: videoInfo,
      sensors: PackageManifest.SensorsInfo(
        file: "sensors.mcap",
        streams: CaptureStream.allCases.filter { $0 != .image }.map(\.rawValue)),
      counts: counts)
    do {
      let data = try manifestEncoder.encode(manifest)
      try data.write(to: manifestURL, options: .atomic)
      manifestBytes = data.count
    } catch {
      throw ContinuousFault.writeFailed(error.localizedDescription)
    }
  }
}

final class SingleMcapWriter: CaptureWriter {
  let url: URL
  private let sensors: SensorLog
  private var originNs: UInt64?
  private var initialFormat: H264FormatSignature?
  private var lastVideoTimeNs: UInt64?
  private var closed = false

  var bytes: Int {
    sensors.writer.bytesWritten
  }

  init(directory: URL, name: String, info: CaptureInfo) throws {
    guard !name.isEmpty else {
      throw ContinuousFault.create("Recording name cannot be empty.")
    }
    let fileName = name.hasSuffix(".mcap") ? name : "\(name).mcap"
    let fileURL = directory.appendingPathComponent(fileName)
    guard !FileManager.default.fileExists(atPath: fileURL.path) else {
      throw ContinuousFault.create("Recording already exists at \(fileURL.lastPathComponent).")
    }
    url = fileURL
    sensors = try SensorLog(url: fileURL, info: info, includeImageChannel: true)
  }

  func video(_ sample: CMSampleBuffer, time: UInt64) throws {
    try ensureOpen()
    let validated = try validateH264Sample(sample)
    if let previous = lastVideoTimeNs, time <= previous {
      throw ContinuousFault.invalidSample(
        "Video timestamp \(time) must be strictly greater than previous \(previous).")
    }
    if let expectedFormat = initialFormat {
      guard validated.signature == expectedFormat else {
        throw ContinuousFault.formatChanged(
          "Video format description or SPS/PPS changed from initial stream configuration.")
      }
    } else {
      guard validated.keyframe else {
        throw ContinuousFault.invalidSample("First video frame must be a keyframe.")
      }
      guard validated.hasSps && validated.hasPps else {
        throw ContinuousFault.invalidSample(
          "First video frame is missing H.264 SPS/PPS parameter sets.")
      }
    }

    let annexB = buildAnnexB(validated)
    if originNs == nil {
      try sensors.recordOrigin(
        time: time, width: validated.signature.width, height: validated.signature.height)
      originNs = time
      initialFormat = validated.signature
    }
    try sensors.writeImage(annexB: annexB, time: time)
    lastVideoTimeNs = time
  }

  func pose(_ sample: PoseSample) throws {
    try ensureOpen()
    try sensors.writePose(sample)
  }

  func calibration(_ sample: CalibrationSample) throws {
    try ensureOpen()
    try sensors.writeCalibration(sample)
  }

  func tracking(_ sample: TrackingSample) throws {
    try ensureOpen()
    try sensors.writeTracking(sample)
  }

  func depth(_ sample: DepthSample) throws {
    try ensureOpen()
    try sensors.writeDepth(sample)
  }

  func confidence(_ sample: ConfidenceSample) throws {
    try ensureOpen()
    try sensors.writeConfidence(sample)
  }

  func mesh(_ section: MeshSection) throws {
    try ensureOpen()
    try sensors.writeMesh(section)
  }

  func event(_ event: CaptureEvent) throws {
    try ensureOpen()
    try sensors.writeEvent(event)
  }

  func finish(reason: String, time: UInt64) throws {
    try ensureOpen()
    closed = true
    let imageCount = sensors.counts[.image] ?? 0
    try sensors.writeEndEvent(
      reason: reason,
      time: time,
      imageCount: imageCount,
      extraDetail: ["outcome": imageCount == 0 ? "no_video" : "complete"])
    do {
      try sensors.writer.finish()
    } catch {
      throw ContinuousFault.writeFailed(error.localizedDescription)
    }
  }

  func preservePartial() {
    guard !closed else { return }
    closed = true
    sensors.writer.preservePartial()
  }

  private func ensureOpen() throws {
    guard !closed else { throw ContinuousFault.closed }
  }
}
