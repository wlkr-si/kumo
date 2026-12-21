import AVFoundation
import CoreGraphics
import CoreMedia
import CoreText
import CoreVideo
import Foundation
import VideoToolbox
import simd

private let videoWidth = 320
private let videoHeight = 240
private let depthWidth = 64
private let depthHeight = 48
private let frameCount = 120
private let gapFrameIndex = 60
private let gapDurationNs: UInt64 = 400_000_000
private let originNs: UInt64 = 1_000_000_000_000
private let defaultInterruptAfterSeconds = 2.5
private let maxStopAfterSeconds = 3600.0
private let syntheticDeviceName = "Kumo synthetic continuous"
private let generatorMarker = "kumo-synthetic-continuous"

private struct GeneratorError: Error, CustomStringConvertible {
  let description: String

  init(_ description: String) {
    self.description = description
  }
}

private struct EncodedFrame {
  let index: Int
  let timeNs: UInt64
  let sample: CMSampleBuffer

  var keyframe: Bool {
    let attachments =
      CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
      as? [[CFString: Any]]
    return (attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) != true
  }
}

private struct StreamExpectation: Encodable {
  let count: Int
  let firstTimeNs: UInt64?
  let lastTimeNs: UInt64?
}

private struct RecordingExpectation: Encodable {
  let generator: String
  let package: String
  let mcap: String
  let complete: Bool
  let stopAfterSeconds: Double?
  let originNs: UInt64
  let endTimeNs: UInt64?
  let videoWidth: Int
  let videoHeight: Int
  let depthWidth: Int
  let depthHeight: Int
  let keyframes: [Int]
  let streams: [String: StreamExpectation]
}

private struct ContinuousSpec: Encodable {
  let generator: String
  let originNs: UInt64
  let gapFrameIndex: Int
  let gapDurationNs: UInt64
  let complete: RecordingExpectation
  let interrupted: RecordingExpectation
}

private let srgbSpace = CGColorSpace(name: CGColorSpace.sRGB)!

private func frameBackground(_ index: Int) -> [Int] {
  [
    24 + (index * 37 + 13) % 210,
    24 + (index * 73 + 29) % 210,
    24 + (index * 131 + 17) % 210,
  ]
}

private func srgbColor(_ red: Int, _ green: Int, _ blue: Int) -> CGColor {
  CGColor(
    colorSpace: srgbSpace,
    components: [CGFloat(red) / 255, CGFloat(green) / 255, CGFloat(blue) / 255, 1])!
}

private func renderFrame(index: Int, into buffer: CVPixelBuffer) throws {
  CVPixelBufferLockBaseAddress(buffer, [])
  defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
  guard let base = CVPixelBufferGetBaseAddress(buffer) else {
    throw GeneratorError("Pixel buffer has no base address.")
  }
  let bitmapInfo = CGBitmapInfo(
    rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
  guard
    let context = CGContext(
      data: base,
      width: videoWidth,
      height: videoHeight,
      bitsPerComponent: 8,
      bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
      space: srgbSpace,
      bitmapInfo: bitmapInfo.rawValue)
  else {
    throw GeneratorError("Could not create bitmap context.")
  }
  let bg = frameBackground(index)
  context.setFillColor(srgbColor(bg[0], bg[1], bg[2]))
  context.fill(CGRect(x: 0, y: 0, width: videoWidth, height: videoHeight))
  let size: CGFloat = index < 100 ? 128 : 96
  let font = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, size, nil)
  let text = NSAttributedString(
    string: String(index),
    attributes: [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): srgbColor(255, 255, 255),
    ])
  let line = CTLineCreateWithAttributedString(text)
  let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
  let card = CGRect(
    x: (CGFloat(videoWidth) - bounds.width) / 2 - 22,
    y: (CGFloat(videoHeight) - bounds.height) / 2 - 16,
    width: bounds.width + 44,
    height: bounds.height + 32)
  context.setFillColor(srgbColor(0, 0, 0))
  context.addPath(CGPath(roundedRect: card, cornerWidth: 18, cornerHeight: 18, transform: nil))
  context.fillPath()
  context.textPosition = CGPoint(
    x: (CGFloat(videoWidth) - bounds.width) / 2 - bounds.minX,
    y: (CGFloat(videoHeight) - bounds.height) / 2 - bounds.minY)
  CTLineDraw(line, context)
}

private func frameTimestamps() -> [UInt64] {
  var times: [UInt64] = []
  times.reserveCapacity(frameCount)
  var current = originNs
  for index in 0..<frameCount {
    times.append(current)
    if index + 1 == gapFrameIndex {
      current += gapDurationNs
    } else {
      let jitter = UInt64((index % 5) * 1_003)
      current += 33_333_333 + jitter
    }
  }
  return times
}

private func encodeSyntheticSequence(timestamps: [UInt64]) throws -> [EncodedFrame] {
  var session: VTCompressionSession?
  let createStatus = VTCompressionSessionCreate(
    allocator: kCFAllocatorDefault,
    width: Int32(videoWidth),
    height: Int32(videoHeight),
    codecType: kCMVideoCodecType_H264,
    encoderSpecification: nil,
    imageBufferAttributes: nil,
    compressedDataAllocator: nil,
    outputCallback: nil,
    refcon: nil,
    compressionSessionOut: &session)
  guard createStatus == noErr, let encoder = session else {
    throw GeneratorError("Could not create VTCompressionSession (\(createStatus)).")
  }
  defer { VTCompressionSessionInvalidate(encoder) }

  VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanFalse)
  VTSessionSetProperty(
    encoder, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
  VTSessionSetProperty(
    encoder, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: 30 as CFNumber)
  VTSessionSetProperty(
    encoder, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 1.0 as CFNumber)
  VTSessionSetProperty(
    encoder, key: kVTCompressionPropertyKey_AverageBitRate, value: 400_000 as CFNumber)
  VTSessionSetProperty(
    encoder, key: kVTCompressionPropertyKey_ProfileLevel,
    value: kVTProfileLevel_H264_High_AutoLevel)
  let prepareStatus = VTCompressionSessionPrepareToEncodeFrames(encoder)
  guard prepareStatus == noErr else {
    throw GeneratorError("Could not prepare VTCompressionSession (\(prepareStatus)).")
  }

  var pool: CVPixelBufferPool?
  let poolStatus = CVPixelBufferPoolCreate(
    kCFAllocatorDefault,
    nil,
    [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey as String: videoWidth,
      kCVPixelBufferHeightKey as String: videoHeight,
    ] as CFDictionary,
    &pool)
  guard poolStatus == kCVReturnSuccess, let pixelPool = pool else {
    throw GeneratorError("Could not create pixel buffer pool (\(poolStatus)).")
  }

  var encoded: [EncodedFrame] = []
  encoded.reserveCapacity(timestamps.count)
  var encodeFailure: Error?

  for (index, captureTime) in timestamps.enumerated() {
    var buffer: CVPixelBuffer?
    let allocStatus = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pixelPool, &buffer)
    guard allocStatus == kCVReturnSuccess, let pixelBuffer = buffer else {
      throw GeneratorError("Could not allocate pixel buffer (\(allocStatus)).")
    }
    try renderFrame(index: index, into: pixelBuffer)

    let relNs = captureTime - originNs
    let pts = CMTime(value: CMTimeValue(relNs), timescale: 1_000_000_000)
    let forceKey = index == 0 || index == 30 || index == gapFrameIndex || index == 90
    let frameProps: CFDictionary? =
      forceKey ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil

    let status = VTCompressionSessionEncodeFrame(
      encoder,
      imageBuffer: pixelBuffer,
      presentationTimeStamp: pts,
      duration: .invalid,
      frameProperties: frameProps,
      infoFlagsOut: nil
    ) { callbackStatus, _, sampleBuffer in
      guard callbackStatus == noErr, let sampleBuffer else {
        encodeFailure = GeneratorError(
          "Encode callback failed at frame \(index) (\(callbackStatus)).")
        return
      }
      encoded.append(EncodedFrame(index: index, timeNs: captureTime, sample: sampleBuffer))
    }
    guard status == noErr else {
      throw GeneratorError("Could not submit frame \(index) to encoder (\(status)).")
    }
  }

  let completeStatus = VTCompressionSessionCompleteFrames(
    encoder, untilPresentationTimeStamp: .invalid)
  guard completeStatus == noErr else {
    throw GeneratorError("Could not complete VideoToolbox encoding (\(completeStatus)).")
  }
  if let failure = encodeFailure { throw failure }
  guard encoded.count == timestamps.count else {
    throw GeneratorError("Encoded \(encoded.count) frames, expected \(timestamps.count).")
  }
  return encoded
}

private func syntheticPose(index: Int) -> simd_float4x4 {
  let resetShift: Float = index >= 50 ? 0.12 : 0.0
  let angle = Float(index) * 0.025 - 0.8
  let eye = SIMD3<Float>(
    1.8 * sin(angle) + resetShift,
    1.45 + 0.08 * sin(Float(index) * 0.1),
    1.8 * cos(angle))
  let target = SIMD3<Float>(0, 0.9, -0.5)
  let back = simd_normalize(eye - target)
  let right = simd_normalize(simd_cross(SIMD3<Float>(0, 1, 0), back))
  let up = simd_cross(back, right)
  return simd_float4x4(
    columns: (
      SIMD4<Float>(right, 0),
      SIMD4<Float>(up, 0),
      SIMD4<Float>(back, 0),
      SIMD4<Float>(eye, 1)
    ))
}

private func syntheticDepthAndConfidence(index: Int) -> (depth: Data, confidence: Data) {
  let pixels = depthWidth * depthHeight
  var depths = [Float](repeating: 0, count: pixels)
  var levels = Data(count: pixels)
  let wave = Float(index) * 0.015
  for y in 0..<depthHeight {
    for x in 0..<depthWidth {
      let p = y * depthWidth + x
      let nx = (Float(x) / Float(depthWidth) - 0.5) * 2
      let ny = (Float(y) / Float(depthHeight) - 0.5) * 2
      let d = 1.6 + 0.6 * (nx * nx + ny * ny) + 0.15 * sin(wave + nx)
      depths[p] = d
      if d > 2.3 {
        levels[p] = 1
      } else if (x + 7 * y + index) % 23 == 0 {
        levels[p] = 0
      } else {
        levels[p] = 2
      }
    }
  }
  let depthData = depths.withUnsafeBytes { Data($0) }
  return (depthData, levels)
}

private func syntheticMeshes(time: UInt64) -> [MeshSection] {
  let boxes: [(SIMD3<Float>, SIMD3<Float>, UInt8)] = [
    (SIMD3(-2.0, -0.05, -2.0), SIMD3(2.0, 0.0, 2.0), 2),
    (SIMD3(-2.0, 0.0, -2.0), SIMD3(2.0, 2.5, -1.95), 1),
    (SIMD3(-0.9, 0.72, -1.2), SIMD3(0.9, 0.78, -0.4), 4),
  ]
  let ids: [UInt32] = [
    0, 2, 3, 0, 3, 1, 4, 5, 7, 4, 7, 6, 0, 4, 6, 0, 6, 2, 1, 3, 7, 1, 7, 5, 0, 1, 5, 0, 5, 4, 2,
    6, 7, 2, 7, 3,
  ]
  let indicesData = ids.withUnsafeBytes { Data($0) }
  return boxes.map { lo, hi, label in
    let corners: [Float] = (0..<8).flatMap { i -> [Float] in
      [i & 1 == 0 ? lo.x : hi.x, i & 2 == 0 ? lo.y : hi.y, i & 4 == 0 ? lo.z : hi.z]
    }
    return MeshSection(
      time: time,
      pose: matrix_identity_float4x4,
      vertices: 8,
      faces: 12,
      positions: corners.withUnsafeBytes { Data($0) },
      indices: indicesData,
      classes: Data(repeating: label, count: 12))
  }
}

private final class StreamTracker {
  private var counts: [CaptureStream: Int] = [:]
  private var firstTimes: [CaptureStream: UInt64] = [:]
  private var lastTimes: [CaptureStream: UInt64] = [:]

  func record(_ stream: CaptureStream, time: UInt64) {
    counts[stream, default: 0] += 1
    if let existing = firstTimes[stream] {
      if time < existing { firstTimes[stream] = time }
    } else {
      firstTimes[stream] = time
    }
    if let existing = lastTimes[stream] {
      if time > existing { lastTimes[stream] = time }
    } else {
      lastTimes[stream] = time
    }
  }

  func snapshot() -> [String: StreamExpectation] {
    var result: [String: StreamExpectation] = [:]
    for stream in CaptureStream.allCases {
      result[stream.rawValue] = StreamExpectation(
        count: counts[stream] ?? 0,
        firstTimeNs: firstTimes[stream],
        lastTimeNs: lastTimes[stream])
    }
    return result
  }
}

private func feedPair(
  frames: [EncodedFrame],
  directory: URL,
  baseName: String,
  stopAfterSeconds: Double?,
  killFormat: CaptureFormat? = nil
) throws -> RecordingExpectation {
  let formats: [CaptureFormat] = killFormat.map { [$0] } ?? [.package, .mcap]
  let writers = try formats.map { format in
    let info = CaptureInfo(
      source: "synthetic",
      device: syntheticDeviceName,
      created: "2026-12-21T00:00:00Z",
      format: format)
    return try makeCaptureWriter(
      format: format, directory: directory, name: baseName, info: info)
  }
  let tracker = StreamTracker()

  let cutoffNs: UInt64? = stopAfterSeconds.map {
    originNs + CaptureClock.nanoseconds($0)
  }

  var writtenKeyframes: [Int] = []
  var lastTime = originNs

  for frame in frames {
    let time = frame.timeNs
    if let cutoff = cutoffNs, time > cutoff {
      break
    }
    lastTime = time

    if frame.index == 0 {
      let startEvent = CaptureEvent(
        time: time, kind: "start", stream: nil, count: 0, detail: ["source": "synthetic"])
      for writer in writers { try writer.event(startEvent) }
      tracker.record(.events, time: time)

      let startTracking = TrackingSample(time: time, state: "normal", reason: nil)
      for writer in writers { try writer.tracking(startTracking) }
      tracker.record(.tracking, time: time)
    }

    if frame.index == 0 || frame.index == gapFrameIndex {
      let cal = CalibrationSample(
        time: time,
        fx: 244.0,
        fy: 244.0,
        cx: Float(videoWidth) / 2,
        cy: Float(videoHeight) / 2,
        width: videoWidth,
        height: videoHeight)
      for writer in writers { try writer.calibration(cal) }
      tracker.record(.calibration, time: time)
    }

    if frame.index == 20 {
      let lapse = TrackingSample(
        time: time, state: "limited", reason: "insufficient_features")
      for writer in writers { try writer.tracking(lapse) }
      tracker.record(.tracking, time: time)
    } else if frame.index == 50 {
      let recovered = TrackingSample(time: time, state: "normal", reason: nil)
      for writer in writers { try writer.tracking(recovered) }
      tracker.record(.tracking, time: time)

      let resetEvent = CaptureEvent(
        time: time, kind: "reset", stream: .pose, count: 1,
        detail: ["reason": "world_origin_reset"])
      for writer in writers { try writer.event(resetEvent) }
      tracker.record(.events, time: time)
    }

    if frame.index == gapFrameIndex {
      let gapEvent = CaptureEvent(
        time: time, kind: "gap", stream: .image, count: 1,
        detail: ["gap_ns": String(gapDurationNs), "reason": "capture_gap"])
      for writer in writers { try writer.event(gapEvent) }
      tracker.record(.events, time: time)
    }

    for writer in writers { try writer.video(frame.sample, time: time) }
    tracker.record(.image, time: time)
    if frame.keyframe { writtenKeyframes.append(frame.index) }

    if frame.index < 20 || frame.index >= 25 {
      let pose = PoseSample(time: time, transform: syntheticPose(index: frame.index))
      for writer in writers { try writer.pose(pose) }
      tracker.record(.pose, time: time)
    }

    if frame.index < 70 || frame.index >= 95 {
      let (depthBytes, confBytes) = syntheticDepthAndConfidence(index: frame.index)
      let depth = DepthSample(
        time: time, width: depthWidth, height: depthHeight, metres: depthBytes)
      let conf = ConfidenceSample(
        time: time, width: depthWidth, height: depthHeight, levels: confBytes)
      for writer in writers {
        try writer.depth(depth)
        try writer.confidence(conf)
      }
      tracker.record(.depth, time: time)
      tracker.record(.confidence, time: time)
    }

    if frame.index == 72 || frame.index == 73 || frame.index == 74 {
      let dropCount = frame.index == 73 ? 2 : 1
      let dropEvent = CaptureEvent(
        time: time, kind: "drop", stream: .depth, count: dropCount,
        detail: ["reason": "queue_full"])
      for writer in writers { try writer.event(dropEvent) }
      tracker.record(.events, time: time)
    }

    if frame.index == 85 {
      let thermal = CaptureEvent(
        time: time, kind: "thermal", stream: nil, count: 1,
        detail: ["previous": "nominal", "state": "fair"])
      for writer in writers { try writer.event(thermal) }
      tracker.record(.events, time: time)
    } else if frame.index == 105 {
      let thermal = CaptureEvent(
        time: time, kind: "thermal", stream: nil, count: 1,
        detail: ["previous": "fair", "state": "serious"])
      for writer in writers { try writer.event(thermal) }
      tracker.record(.events, time: time)
    }
  }

  if killFormat != nil {
    _ = withExtendedLifetime(writers) { kill(getpid(), SIGKILL) }
    throw GeneratorError("Could not interrupt the writer.")
  }

  if stopAfterSeconds != nil {
    for writer in writers { writer.preservePartial() }
    return RecordingExpectation(
      generator: generatorMarker,
      package: "\(baseName).kumoc",
      mcap: "\(baseName).mcap",
      complete: false,
      stopAfterSeconds: stopAfterSeconds,
      originNs: originNs,
      endTimeNs: nil,
      videoWidth: videoWidth,
      videoHeight: videoHeight,
      depthWidth: depthWidth,
      depthHeight: depthHeight,
      keyframes: writtenKeyframes,
      streams: tracker.snapshot())
  }

  let meshTime = lastTime + 10_000_000
  for section in syntheticMeshes(time: meshTime) {
    for writer in writers { try writer.mesh(section) }
    tracker.record(.mesh, time: meshTime)
  }

  let endTime = meshTime + 23_333_333
  for writer in writers { try writer.finish(reason: "complete", time: endTime) }
  tracker.record(.events, time: endTime)

  return RecordingExpectation(
    generator: generatorMarker,
    package: "\(baseName).kumoc",
    mcap: "\(baseName).mcap",
    complete: true,
    stopAfterSeconds: nil,
    originNs: originNs,
    endTimeNs: endTime,
    videoWidth: videoWidth,
    videoHeight: videoHeight,
    depthWidth: depthWidth,
    depthHeight: depthHeight,
    keyframes: writtenKeyframes,
    streams: tracker.snapshot())
}

private func ownershipFailure(_ url: URL) -> String? {
  let fm = FileManager.default
  let attrs: [FileAttributeKey: Any]
  do {
    attrs = try fm.attributesOfItem(atPath: url.path)
  } catch let err as NSError
    where err.domain == NSCocoaErrorDomain && err.code == NSFileReadNoSuchFileError
  {
    return nil
  } catch {
    return "unreadable existing item"
  }
  let fileType = attrs[.type] as? FileAttributeType
  let name = url.lastPathComponent
  if name.hasSuffix(".kumoc") {
    guard fileType == .typeDirectory else { return "not a package directory" }
    guard let entries = try? fm.contentsOfDirectory(atPath: url.path) else {
      return "unreadable directory"
    }
    let allowed: Set<String> = ["manifest.json", "sensors.mcap", "video.mp4"]
    guard entries.contains("manifest.json"), Set(entries).isSubset(of: allowed) else {
      return "unexpected package contents"
    }
    for entry in entries {
      let child = url.appendingPathComponent(entry)
      guard let childAttrs = try? fm.attributesOfItem(atPath: child.path),
        (childAttrs[.type] as? FileAttributeType) == .typeRegular
      else {
        return "non-regular entry \(entry) inside package"
      }
    }
    guard let data = try? Data(contentsOf: url.appendingPathComponent("manifest.json")),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      (obj["source"] as? String) == "synthetic",
      (obj["device"] as? String) == syntheticDeviceName
    else { return "manifest is not from synthetic continuous generator" }
    return nil
  }
  guard fileType == .typeRegular else { return "not a regular file" }
  if name.hasSuffix(".json") {
    guard let data = try? Data(contentsOf: url),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return "not valid JSON" }
    if (obj["generator"] as? String) == generatorMarker {
      return nil
    }
    if (obj["originNs"] as? NSNumber)?.uint64Value == originNs
      && (obj["gapFrameIndex"] as? NSNumber)?.intValue == gapFrameIndex
      && (obj["gapDurationNs"] as? NSNumber)?.uint64Value == gapDurationNs,
      let complete = obj["complete"] as? [String: Any],
      let interrupted = obj["interrupted"] as? [String: Any],
      (complete["package"] as? String) == "continuous.kumoc",
      (interrupted["package"] as? String) == "continuous-interrupted.kumoc"
    {
      return nil
    }
    if (obj["originNs"] as? NSNumber)?.uint64Value == originNs,
      (obj["package"] as? String) == "continuous-interrupted.kumoc",
      (obj["mcap"] as? String) == "continuous-interrupted.mcap"
    {
      return nil
    }
    return "JSON missing synthetic generator marker"
  }
  if name.hasSuffix(".mcap") {
    guard let handle = try? FileHandle(forReadingFrom: url),
      let prefix = try? handle.read(upToCount: 4096)
    else { return "unreadable MCAP file" }
    try? handle.close()
    guard prefix.starts(with: McapWriter.magic),
      prefix.range(of: Data(syntheticDeviceName.utf8)) != nil
    else { return "MCAP is not from synthetic continuous generator" }
    return nil
  }
  return "unexpected file name"
}

private func checkOwnedOrAbsent(_ names: [String], in outputDir: URL) throws {
  for name in names {
    let dest = outputDir.appendingPathComponent(name)
    if let reason = ownershipFailure(dest) {
      throw GeneratorError(
        "Refusing to overwrite existing non-generator item at \(dest.lastPathComponent) (\(reason))."
      )
    }
  }
}

private func installGeneratedItems(_ names: [String], from staging: URL, to outputDir: URL) throws {
  try checkOwnedOrAbsent(names, in: outputDir)
  let fm = FileManager.default
  for name in names {
    let dest = outputDir.appendingPathComponent(name)
    if (try? fm.attributesOfItem(atPath: dest.path)) != nil {
      try fm.removeItem(at: dest)
    }
    try fm.moveItem(at: staging.appendingPathComponent(name), to: dest)
  }
}

private func interruptReplay(directory: URL, arguments: [String]) async throws {
  guard arguments.count == 5, let format = CaptureFormat(rawValue: arguments[3]),
    let offset = UInt64(arguments[4]), offset <= 3_600_000_000_000
  else {
    throw GeneratorError("Usage: continuous NEW_DIR --kill-replay MOVIE package|mcap OFFSET_NS")
  }
  let asset = AVURLAsset(url: URL(fileURLWithPath: arguments[2]))
  guard let track = try await asset.loadTracks(withMediaType: .video).first else {
    throw GeneratorError("Expected a synthetic H.264 movie.")
  }
  let reader = try AVAssetReader(asset: asset)
  let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
  reader.add(output)
  guard reader.startReading() else { throw GeneratorError("Cannot read the synthetic movie.") }
  var frames: [EncodedFrame] = []
  for (index, time) in frameTimestamps().enumerated() {
    let delta = time - originNs
    if delta > offset { break }
    let expected = CMTime(value: Int64((delta + 500) / 1000), timescale: 1_000_000)
    var next = output.copyNextSampleBuffer()
    while next?.numSamples == 0 { next = output.copyNextSampleBuffer() }
    guard let sample = next, sample.numSamples == 1,
      CMTimeCompare(sample.presentationTimeStamp, expected) == 0
    else { throw GeneratorError("Movie does not match the synthetic capture timeline.") }
    frames.append(EncodedFrame(index: index, timeNs: time, sample: sample))
  }
  reader.cancelReading()
  try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
  _ = try feedPair(
    frames: frames, directory: directory, baseName: "replay", stopAfterSeconds: nil,
    killFormat: format)
}

@main struct ContinuousGenerator {
  static func main() async {
    do {
      try await run()
    } catch {
      fputs("continuous: \(error)\n", stderr)
      exit(2)
    }
  }

  private static func run() async throws {
    let args = Array(CommandLine.arguments.dropFirst())
    guard let outputPath = args.first else {
      throw GeneratorError("Usage: continuous <output-dir> [--stop-after <seconds>]")
    }
    if args.count > 1, args[1] == "--kill-replay" {
      try await interruptReplay(
        directory: URL(fileURLWithPath: outputPath, isDirectory: true), arguments: args)
      return
    }
    var customStop: Double?
    var index = 1
    while index < args.count {
      if args[index] == "--stop-after", index + 1 < args.count {
        guard let seconds = Double(args[index + 1]),
          seconds.isFinite,
          seconds > 0,
          seconds <= maxStopAfterSeconds
        else {
          throw GeneratorError(
            "Invalid --stop-after value: must be finite and in (0, \(Int(maxStopAfterSeconds))].")
        }
        customStop = seconds
        index += 2
      } else {
        throw GeneratorError("Unknown argument: \(args[index])")
      }
    }

    let outputDir = URL(fileURLWithPath: outputPath, isDirectory: true)
    try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

    let targetNames: [String] =
      customStop != nil
      ? [
        "continuous-interrupted.kumoc",
        "continuous-interrupted.mcap",
        "continuous-interrupted.json",
      ]
      : [
        "continuous.kumoc",
        "continuous.mcap",
        "continuous-interrupted.kumoc",
        "continuous-interrupted.mcap",
        "continuous.json",
      ]
    try checkOwnedOrAbsent(targetNames, in: outputDir)

    let timestamps = frameTimestamps()
    let encoded = try encodeSyntheticSequence(timestamps: timestamps)

    let staging = FileManager.default.temporaryDirectory.appendingPathComponent(
      "kumo-continuous-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: staging) }

    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]

    if let stopSeconds = customStop {
      let exp = try feedPair(
        frames: encoded, directory: staging, baseName: "continuous-interrupted",
        stopAfterSeconds: stopSeconds)
      let json = try encoder.encode(exp)
      try json.write(
        to: staging.appendingPathComponent("continuous-interrupted.json"), options: .atomic)
      try installGeneratedItems(targetNames, from: staging, to: outputDir)
      print(
        "Synthetic continuous (interrupted at \(stopSeconds)s) · \(exp.streams["image"]?.count ?? 0) frames"
      )
      return
    }

    let complete = try feedPair(
      frames: encoded, directory: staging, baseName: "continuous", stopAfterSeconds: nil)
    let interrupted = try feedPair(
      frames: encoded, directory: staging, baseName: "continuous-interrupted",
      stopAfterSeconds: defaultInterruptAfterSeconds)

    let spec = ContinuousSpec(
      generator: generatorMarker,
      originNs: originNs,
      gapFrameIndex: gapFrameIndex,
      gapDurationNs: gapDurationNs,
      complete: complete,
      interrupted: interrupted)
    let json = try encoder.encode(spec)
    try json.write(to: staging.appendingPathComponent("continuous.json"), options: .atomic)
    try installGeneratedItems(targetNames, from: staging, to: outputDir)

    print(
      "Synthetic continuous · complete \(complete.streams["image"]?.count ?? 0) frames, interrupted \(interrupted.streams["image"]?.count ?? 0) frames · continuous.kumoc, continuous.mcap"
    )
  }
}
