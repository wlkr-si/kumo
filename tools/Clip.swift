import AVFoundation
import CoreGraphics
import CoreText
import CoreVideo
import Foundation
import UniformTypeIdentifiers

let frameWidth = 320
let frameHeight = 240
let clipTimescale = 90000

struct FrameRecord: Codable {
  let index: Int
  let ticks: Int
  let seconds: Double
  let background: [Int]
}

struct FileRecord: Codable {
  let file: String
  let codec: String
  let container: String
  let width: Int
  let height: Int
  let timeScale: Int
  let rotationDegrees: Int
  let frames: [FrameRecord]
}

struct ClipSpec: Codable {
  let width: Int
  let height: Int
  let files: [FileRecord]
}

struct ClipError: Error, CustomStringConvertible {
  let description: String

  init(_ description: String) {
    self.description = description
  }
}

func background(_ index: Int) -> [Int] {
  [
    20 + (index * 43 + 7) % 216,
    20 + (index * 89 + 11) % 216,
    20 + (index * 151 + 13) % 216,
  ]
}

let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!

func srgb(_ red: Int, _ green: Int, _ blue: Int) -> CGColor {
  CGColor(
    colorSpace: colorSpace,
    components: [CGFloat(red) / 255, CGFloat(green) / 255, CGFloat(blue) / 255, 1])!
}

func timeline(durations: [Int], timescale: Int) -> [FrameRecord] {
  var ticks = 0
  return durations.enumerated().map { index, duration in
    let record = FrameRecord(
      index: index, ticks: ticks, seconds: Double(ticks) / Double(timescale),
      background: background(index))
    ticks += duration
    return record
  }
}

func render(index: Int, into buffer: CVPixelBuffer) throws {
  CVPixelBufferLockBaseAddress(buffer, [])
  defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
  guard let base = CVPixelBufferGetBaseAddress(buffer) else {
    throw ClipError("Pixel buffer has no base address")
  }
  let bitmapInfo = CGBitmapInfo(
    rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
  guard
    let context = CGContext(
      data: base, width: frameWidth, height: frameHeight, bitsPerComponent: 8,
      bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
      space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: bitmapInfo.rawValue)
  else {
    throw ClipError("Could not create bitmap context")
  }
  let color = background(index)
  context.setFillColor(srgb(color[0], color[1], color[2]))
  context.fill(CGRect(x: 0, y: 0, width: frameWidth, height: frameHeight))
  let size: CGFloat = index < 10 ? 168 : 132
  let font = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, size, nil)
  let white = srgb(255, 255, 255)
  let text = NSAttributedString(
    string: String(index),
    attributes: [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): white,
    ])
  let line = CTLineCreateWithAttributedString(text)
  let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
  let card = CGRect(
    x: (CGFloat(frameWidth) - bounds.width) / 2 - 28,
    y: (CGFloat(frameHeight) - bounds.height) / 2 - 18,
    width: bounds.width + 56, height: bounds.height + 36)
  context.setFillColor(srgb(0, 0, 0))
  context.addPath(CGPath(roundedRect: card, cornerWidth: 22, cornerHeight: 22, transform: nil))
  context.fillPath()
  context.textPosition = CGPoint(
    x: (CGFloat(frameWidth) - bounds.width) / 2 - bounds.minX,
    y: (CGFloat(frameHeight) - bounds.height) / 2 - bounds.minY)
  CTLineDraw(line, context)
}

final class FragmentOutput: NSObject, AVAssetWriterDelegate {
  var data = Data()
  var fragments = 0

  func assetWriter(
    _ writer: AVAssetWriter, didOutputSegmentData segmentData: Data,
    segmentType: AVAssetSegmentType
  ) {
    data.append(segmentData)
    if segmentType == .separable { fragments += 1 }
  }
}

func hasUnindexedMedia(_ url: URL) throws -> Bool {
  let data = try Data(contentsOf: url)
  var offset = 0
  var fragments = 0
  while offset + 8 <= data.count {
    let type = String(decoding: data[(offset + 4)..<(offset + 8)], as: UTF8.self)
    var size = data[offset..<(offset + 4)].reduce(0) { $0 << 8 | Int($1) }
    if size == 0 {
      return type == "mdat" && fragments == 4 && data.count > offset + 8
    }
    if size == 1 {
      guard offset + 16 <= data.count else { return false }
      size = data[(offset + 8)..<(offset + 16)].reduce(0) { $0 << 8 | Int($1) }
    }
    guard size >= 8 && size <= data.count - offset else { return false }
    if type == "moof" { fragments += 1 }
    offset += size
  }
  return false
}

func writeClip(
  to url: URL, fileType: AVFileType, codec: AVVideoCodecType, rotationDegrees: Int,
  timescale: Int, frames: [FrameRecord], totalTicks: Int, interrupt: Bool = false
) throws {
  let output = url.lastPathComponent == "clip-fragmented.mp4" ? FragmentOutput() : nil
  let writer: AVAssetWriter
  if let output {
    writer = AVAssetWriter(contentType: .mpeg4Movie)
    writer.delegate = output
    writer.outputFileTypeProfile = .mpeg4AppleHLS
    writer.preferredOutputSegmentInterval = CMTime(value: 1, timescale: 2)
    writer.initialSegmentStartTime = .zero
  } else {
    writer = try AVAssetWriter(outputURL: url, fileType: fileType)
    if interrupt { writer.movieFragmentInterval = CMTime(value: 1, timescale: 2) }
  }
  writer.movieTimeScale = CMTimeScale(timescale)
  let compression: [String: Any] = [
    AVVideoAverageBitRateKey: codec == .hevc ? 240_000 : 320_000,
    AVVideoAllowFrameReorderingKey: false,
    AVVideoMaxKeyFrameIntervalKey: interrupt ? 30 : 12,
  ]
  let colors: [String: Any] = [
    AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
    AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
    AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
  ]
  let settings: [String: Any] = [
    AVVideoCodecKey: codec,
    AVVideoWidthKey: frameWidth,
    AVVideoHeightKey: frameHeight,
    AVVideoCompressionPropertiesKey: compression,
    AVVideoColorPropertiesKey: colors,
  ]
  let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
  input.expectsMediaDataInRealTime = interrupt
  input.mediaTimeScale = CMTimeScale(timescale)
  if rotationDegrees != 0 {
    input.transform = CGAffineTransform(rotationAngle: CGFloat(rotationDegrees) * .pi / 180)
  }
  let adaptor = AVAssetWriterInputPixelBufferAdaptor(
    assetWriterInput: input,
    sourcePixelBufferAttributes: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey as String: frameWidth,
      kCVPixelBufferHeightKey as String: frameHeight,
    ])
  guard writer.canAdd(input) else {
    throw ClipError("Cannot add video input for \(url.lastPathComponent)")
  }
  writer.add(input)
  let date = AVMutableMetadataItem()
  date.identifier = .commonIdentifierCreationDate
  date.value = "2026-12-21T00:00:00Z" as NSString
  writer.metadata = [date]
  guard writer.startWriting() else {
    throw ClipError(
      "Could not start writing \(url.lastPathComponent): \(String(describing: writer.error))")
  }
  writer.startSession(atSourceTime: .zero)
  for frame in frames {
    while !input.isReadyForMoreMediaData {
      Thread.sleep(forTimeInterval: 0.002)
    }
    guard let pool = adaptor.pixelBufferPool else { throw ClipError("No pixel buffer pool") }
    var buffer: CVPixelBuffer?
    let status = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &buffer)
    guard status == kCVReturnSuccess, let pixelBuffer = buffer else {
      throw ClipError("Could not allocate pixel buffer: \(status)")
    }
    try render(index: frame.index, into: pixelBuffer)
    let time = CMTime(value: CMTimeValue(frame.ticks), timescale: CMTimeScale(timescale))
    guard adaptor.append(pixelBuffer, withPresentationTime: time) else {
      throw ClipError("Could not append frame \(frame.index): \(String(describing: writer.error))")
    }
  }
  if interrupt {
    let deadline = Date().addingTimeInterval(5)
    while try !hasUnindexedMedia(url) {
      guard writer.status == .writing && Date() < deadline else {
        throw ClipError("Expected four complete fragments followed by unindexed media")
      }
      Thread.sleep(forTimeInterval: 0.01)
    }
    kill(getpid(), SIGKILL)
    throw ClipError("Failed to interrupt the fixture writer")
  }
  writer.endSession(
    atSourceTime: CMTime(value: CMTimeValue(totalTicks), timescale: CMTimeScale(timescale)))
  input.markAsFinished()
  let semaphore = DispatchSemaphore(value: 0)
  writer.finishWriting { semaphore.signal() }
  semaphore.wait()
  guard writer.status == .completed else {
    throw ClipError(
      "Could not finish \(url.lastPathComponent): \(String(describing: writer.error))")
  }
  if let output {
    guard output.fragments >= 2 else { throw ClipError("Expected multiple movie fragments") }
    try output.data.write(to: url)
  }
}

@main struct Clip {
  static func main() throws {
    let interruptedFrames = timeline(
      durations: Array(repeating: 3000, count: 81), timescale: clipTimescale)
    if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--interrupt" {
      try writeClip(
        to: URL(fileURLWithPath: CommandLine.arguments[2]), fileType: .mp4, codec: .h264,
        rotationDegrees: 0, timescale: clipTimescale, frames: interruptedFrames, totalTicks: 243000,
        interrupt: true)
      return
    }
    let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
    let durations = (0..<48).map { index -> Int in
      if index == 47 { return 3000 }
      if index == 23 { return 45000 }
      if index % 6 == 3 { return 3750 }
      return 3000
    }
    let mainFrames = timeline(durations: durations, timescale: clipTimescale)
    let mainTotal = durations.reduce(0, +)
    let hevcFrames = timeline(durations: Array(repeating: 3000, count: 6), timescale: clipTimescale)
    let hevcTotal = 18000
    let staging = FileManager.default.temporaryDirectory.appendingPathComponent(
      "kumo-clip-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: staging) }
    let jobs: [(String, AVFileType, AVVideoCodecType, Int, [FrameRecord], Int)] = [
      ("clip.mp4", .mp4, .h264, 0, mainFrames, mainTotal),
      ("clip-fragmented.mp4", .mp4, .h264, 0, mainFrames, mainTotal),
      ("clip.mov", .mov, .h264, 0, mainFrames, mainTotal),
      ("clip-rotated.mov", .mov, .h264, 90, mainFrames, mainTotal),
      ("clip-hevc.mov", .mov, .hevc, 0, hevcFrames, hevcTotal),
    ]
    for job in jobs {
      try writeClip(
        to: staging.appendingPathComponent(job.0), fileType: job.1, codec: job.2,
        rotationDegrees: job.3, timescale: clipTimescale, frames: job.4, totalTicks: job.5)
    }
    let interruptedName = "clip-interrupted.mp4"
    let child = Process()
    child.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
    child.arguments = ["--interrupt", staging.appendingPathComponent(interruptedName).path]
    try child.run()
    child.waitUntilExit()
    guard child.terminationReason == .uncaughtSignal && child.terminationStatus == SIGKILL else {
      throw ClipError("Expected interrupted URL writer")
    }
    let spec = ClipSpec(
      width: frameWidth, height: frameHeight,
      files: [
        FileRecord(
          file: "clip.mp4", codec: "avc1", container: "mp4", width: frameWidth,
          height: frameHeight, timeScale: clipTimescale, rotationDegrees: 0, frames: mainFrames),
        FileRecord(
          file: "clip-fragmented.mp4", codec: "avc1", container: "mp4", width: frameWidth,
          height: frameHeight, timeScale: clipTimescale, rotationDegrees: 0, frames: mainFrames),
        FileRecord(
          file: "clip-fragmented-cut.mp4", codec: "avc1", container: "mp4", width: frameWidth,
          height: frameHeight, timeScale: clipTimescale, rotationDegrees: 0,
          frames: Array(mainFrames.dropLast())),
        FileRecord(
          file: interruptedName, codec: "avc1", container: "mp4", width: frameWidth,
          height: frameHeight, timeScale: clipTimescale, rotationDegrees: 0,
          frames: Array(interruptedFrames.prefix(75))),
        FileRecord(
          file: "clip.mov", codec: "avc1", container: "mov", width: frameWidth,
          height: frameHeight, timeScale: clipTimescale, rotationDegrees: 0, frames: mainFrames),
        FileRecord(
          file: "clip-rotated.mov", codec: "avc1", container: "mov", width: frameWidth,
          height: frameHeight, timeScale: clipTimescale, rotationDegrees: 90, frames: mainFrames),
        FileRecord(
          file: "clip-hevc.mov", codec: "hvc1", container: "mov", width: frameWidth,
          height: frameHeight, timeScale: clipTimescale, rotationDegrees: 0, frames: hevcFrames),
      ])
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let json = try encoder.encode(spec)
    try json.write(to: staging.appendingPathComponent("clip.json"), options: .atomic)
    let names = jobs.map { $0.0 } + [interruptedName]
    for name in names + ["clip.json"] {
      let destination = output.appendingPathComponent(name)
      if FileManager.default.fileExists(atPath: destination.path) {
        try FileManager.default.removeItem(at: destination)
      }
      try FileManager.default.moveItem(at: staging.appendingPathComponent(name), to: destination)
    }
    print(
      "Synthetic clips · \(mainFrames.count) frames at \(clipTimescale) ticks/s · hevc \(hevcFrames.count) frames · \(names.joined(separator: ", "))"
    )
  }
}
