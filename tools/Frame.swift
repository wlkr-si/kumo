import AVFoundation
import CoreGraphics
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers
import VideoToolbox

struct Failure: Error {
  let code: String
  let message: String
}

struct MovieArguments {
  let input: String
  let value: Int64
  let scale: Int32
  let output: String
  let mimeType: String?
}

struct AnnexBArguments {
  let input: String
  let frame: Int
  let output: String
  let rotation: Int?
}

enum Arguments {
  case movie(MovieArguments)
  case annexB(AnnexBArguments)
}

let containerTypes = ["mp4": "video/mp4", "mov": "video/quicktime"]
let validRotations: Set<Int> = [0, 90, 180, 270]

func parseArguments(_ arguments: [String]) throws -> Arguments {
  var options: [String: String] = [:]
  var index = 0
  let movieFlags: Set<String> = ["--input", "--time-value", "--time-scale", "--type"]
  let annexBFlags: Set<String> = ["--annexb", "--frame", "--rotation"]
  let known = movieFlags.union(annexBFlags).union(["--out"])
  while index < arguments.count {
    let name = arguments[index]
    guard known.contains(name) else {
      throw Failure(code: "invalid_arguments", message: "Unknown argument \(name)")
    }
    guard options[name] == nil else {
      throw Failure(code: "invalid_arguments", message: "\(name) was given more than once")
    }
    guard index + 1 < arguments.count else {
      throw Failure(code: "invalid_arguments", message: "\(name) needs a value")
    }
    options[name] = arguments[index + 1]
    index += 2
  }
  let hasMovie = options.keys.contains { movieFlags.contains($0) }
  let hasAnnexB = options.keys.contains { annexBFlags.contains($0) }
  if hasMovie && hasAnnexB {
    throw Failure(
      code: "invalid_arguments", message: "Cannot combine movie arguments with --annexb arguments")
  }
  if hasAnnexB {
    let required: Set<String> = ["--annexb", "--frame", "--out"]
    for name in required.sorted() where options[name] == nil {
      throw Failure(code: "invalid_arguments", message: "Missing \(name)")
    }
    let frameText = options["--frame"]!
    guard !frameText.isEmpty,
      frameText.utf8.allSatisfy({ $0 >= 48 && $0 <= 57 }),
      let frame = Int(frameText),
      frame >= 0
    else {
      throw Failure(
        code: "invalid_arguments",
        message: "--frame must be a whole number of access units, zero or more")
    }
    guard !options["--annexb"]!.isEmpty, !options["--out"]!.isEmpty else {
      throw Failure(code: "invalid_arguments", message: "--annexb and --out must not be empty")
    }
    var rotation: Int? = nil
    if let text = options["--rotation"] {
      guard !text.isEmpty,
        text.utf8.allSatisfy({ $0 >= 48 && $0 <= 57 }),
        let parsed = Int(text),
        validRotations.contains(parsed)
      else {
        throw Failure(
          code: "invalid_arguments", message: "--rotation must be 0, 90, 180 or 270")
      }
      rotation = parsed
    }
    return .annexB(
      AnnexBArguments(
        input: options["--annexb"]!, frame: frame, output: options["--out"]!, rotation: rotation))
  }
  let required: Set<String> = ["--input", "--time-value", "--time-scale", "--out"]
  for name in required.sorted() where options[name] == nil {
    throw Failure(code: "invalid_arguments", message: "Missing \(name)")
  }
  guard let value = Int64(options["--time-value"]!), value >= 0 else {
    throw Failure(
      code: "invalid_arguments",
      message: "--time-value must be a whole number of ticks, zero or more")
  }
  guard let scale = Int32(options["--time-scale"]!), scale > 0 else {
    throw Failure(
      code: "invalid_arguments", message: "--time-scale must be a whole number from 1 to 2147483647"
    )
  }
  guard !options["--input"]!.isEmpty, !options["--out"]!.isEmpty else {
    throw Failure(code: "invalid_arguments", message: "--input and --out must not be empty")
  }
  var mimeType: String? = nil
  if let type = options["--type"] {
    guard let mime = containerTypes[type] else {
      throw Failure(code: "invalid_arguments", message: "--type must be mp4 or mov")
    }
    mimeType = mime
  }
  return .movie(
    MovieArguments(
      input: options["--input"]!, value: value, scale: scale, output: options["--out"]!,
      mimeType: mimeType))
}

func checkFiles(input: String, output: String) throws {
  var status = stat()
  guard
    stat(input, &status) == 0, (status.st_mode & S_IFMT) == S_IFREG,
    access(input, R_OK) == 0
  else {
    throw Failure(
      code: "unreadable_input", message: "Input is missing, unreadable or not a regular file")
  }
  if FileManager.default.fileExists(atPath: output) {
    throw Failure(code: "output_exists", message: "Output already exists: refusing to overwrite")
  }
}

func rotationDegrees(_ transform: CGAffineTransform) -> Int {
  let degrees = atan2(Double(transform.b), Double(transform.a)) * 180 / .pi
  let rounded = Int(degrees.rounded())
  return ((rounded % 360) + 360) % 360
}

func encodePNG(_ image: CGImage) throws -> Data {
  let data = NSMutableData()
  guard
    let destination = CGImageDestinationCreateWithData(
      data, UTType.png.identifier as CFString, 1, nil)
  else {
    throw Failure(code: "decode_failed", message: "Could not create a PNG encoder")
  }
  CGImageDestinationAddImage(destination, image, nil)
  guard CGImageDestinationFinalize(destination) else {
    throw Failure(code: "decode_failed", message: "Could not encode the frame as PNG")
  }
  return data as Data
}

func writeExclusive(_ data: Data, to path: String) throws {
  let descriptor = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  if descriptor < 0 {
    if errno == EEXIST {
      throw Failure(code: "output_exists", message: "Output already exists: refusing to overwrite")
    }
    throw Failure(
      code: "decode_failed", message: "Could not create output: \(String(cString: strerror(errno)))"
    )
  }
  if fchmod(descriptor, 0o600) != 0 {
    close(descriptor)
    unlink(path)
    throw Failure(code: "decode_failed", message: "Could not set output permissions")
  }
  var written = 0
  var failed = false
  data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
    while written < buffer.count {
      let count = write(descriptor, buffer.baseAddress! + written, buffer.count - written)
      if count < 0 {
        failed = true
        return
      }
      written += count
    }
  }
  let closed = close(descriptor)
  if failed || closed != 0 {
    unlink(path)
    throw Failure(code: "decode_failed", message: "Could not write the output file")
  }
}

func timeObject(_ time: CMTime) -> [String: Any] {
  ["value": time.value, "scale": time.timescale]
}

func decodeMovie(_ arguments: MovieArguments) async throws -> [String: Any] {
  try checkFiles(input: arguments.input, output: arguments.output)
  let asset = AVURLAsset(
    url: URL(fileURLWithPath: arguments.input),
    options: arguments.mimeType.map { [AVURLAssetOverrideMIMETypeKey: $0] })
  let tracks: [AVAssetTrack]
  do {
    guard try await asset.load(.isReadable) else {
      throw Failure(code: "unreadable_input", message: "AVFoundation cannot read this file")
    }
    tracks = try await asset.loadTracks(withMediaType: .video)
  } catch let failure as Failure {
    throw failure
  } catch {
    throw Failure(
      code: "unreadable_input",
      message: "AVFoundation cannot read this file: \(error.localizedDescription)")
  }
  guard let track = tracks.first else {
    throw Failure(code: "no_video_track", message: "The file has no video track")
  }
  let transform = (try? await track.load(.preferredTransform)) ?? .identity
  let requested = CMTime(value: arguments.value, timescale: arguments.scale)
  let generator = AVAssetImageGenerator(asset: asset)
  generator.requestedTimeToleranceBefore = .zero
  generator.requestedTimeToleranceAfter = .zero
  generator.appliesPreferredTrackTransform = true
  let image: CGImage
  let actual: CMTime
  do {
    (image, actual) = try await generator.image(at: requested)
  } catch {
    if (error as? AVError)?.code == .noImageAtTime {
      throw Failure(
        code: "exact_frame_unavailable",
        message:
          "No frame is presented at \(requested.value)/\(requested.timescale): outside the video or inside a gap"
      )
    }
    throw Failure(
      code: "decode_failed",
      message: "Could not decode a frame at the requested time: \(error.localizedDescription)")
  }
  guard CMTimeCompare(actual, requested) == 0 else {
    throw Failure(
      code: "exact_frame_unavailable",
      message:
        "No frame is presented at exactly \(requested.value)/\(requested.timescale); nearest is \(actual.value)/\(actual.timescale)"
    )
  }
  try writeExclusive(try encodePNG(image), to: arguments.output)
  return [
    "width": image.width,
    "height": image.height,
    "requested": timeObject(requested),
    "actual": timeObject(actual),
    "rotation": rotationDegrees(transform),
    "transformApplied": true,
  ]
}

struct NALUnit {
  let refIdc: UInt8
  let type: UInt8
  let bytes: [UInt8]
}

struct SPSInfo {
  let id: Int
  let separateColourPlane: Bool
  let log2MaxFrameNum: Int
  let picOrderCntType: Int
  let log2MaxPocLsb: Int
  let deltaPicOrderAlwaysZero: Bool
  let frameMbsOnly: Bool
}

struct PPSInfo {
  let id: Int
  let spsId: Int
  let bottomFieldPicOrderPresent: Bool
  let redundantPicCntPresent: Bool
}

struct SliceKey: Equatable {
  let refIdcZero: Bool
  let isIDR: Bool
  let idrPicId: Int
  let frameNum: Int
  let ppsId: Int
  let colourPlaneId: Int
  let fieldPicFlag: Bool
  let bottomFieldFlag: Bool
  let pocType: Int
  let pocLsb: Int
  let deltaPocBottom: Int
  let deltaPoc0: Int
  let deltaPoc1: Int
  let firstMBInSlice: Int
  let redundantPicCnt: Int
}

struct AccessUnit {
  let isIDR: Bool
  let parameterSetsChanged: Bool
  let spsList: [[UInt8]]
  let ppsList: [[UInt8]]
  let payloadNALs: [[UInt8]]
}

struct BitReader {
  private let bytes: [UInt8]
  private var bitOffset = 0

  init(unescaped bytes: [UInt8]) {
    self.bytes = bytes
  }

  var bitsRemaining: Int {
    bytes.count * 8 - bitOffset
  }

  mutating func readBit() throws -> Int {
    guard bitOffset < bytes.count * 8 else {
      throw Failure(code: "invalid_stream", message: "Unexpected end of H.264 header")
    }
    let byte = bytes[bitOffset >> 3]
    let shift = 7 - (bitOffset & 7)
    bitOffset += 1
    return Int((byte >> shift) & 1)
  }

  mutating func readBits(_ count: Int) throws -> Int {
    guard count >= 0, count <= 31, bitsRemaining >= count else {
      throw Failure(code: "invalid_stream", message: "Unexpected end of H.264 header")
    }
    var value = 0
    for _ in 0..<count {
      value = (value << 1) | (try readBit())
    }
    return value
  }

  mutating func readUE() throws -> Int {
    var zeros = 0
    while try readBit() == 0 {
      zeros += 1
      if zeros > 30 {
        throw Failure(code: "invalid_stream", message: "Invalid Exp-Golomb code in H.264 header")
      }
    }
    let suffix = zeros == 0 ? 0 : try readBits(zeros)
    return (1 << zeros) - 1 + suffix
  }

  mutating func readSE() throws -> Int {
    let code = try readUE()
    return (code & 1) == 1 ? (code + 1) >> 1 : -(code >> 1)
  }
}

func unescapeRBSP(_ bytes: [UInt8], startIndex: Int = 1, maxBytes: Int? = nil) -> [UInt8] {
  var result: [UInt8] = []
  let limit = maxBytes ?? (bytes.count - startIndex)
  if limit > 0 {
    result.reserveCapacity(min(limit, bytes.count - startIndex))
  }
  var zeros = 0
  var index = startIndex
  while index < bytes.count && result.count < limit {
    let byte = bytes[index]
    index += 1
    if zeros >= 2 && byte == 0x03 {
      zeros = 0
      continue
    }
    result.append(byte)
    zeros = byte == 0x00 ? zeros + 1 : 0
  }
  return result
}

func skipScalingList(_ reader: inout BitReader, size: Int) throws {
  var lastScale = 8
  var nextScale = 8
  for _ in 0..<size {
    if nextScale != 0 {
      let delta = try reader.readSE()
      nextScale = ((lastScale + delta) % 256 + 256) % 256
    }
    lastScale = nextScale == 0 ? lastScale : nextScale
  }
}

func parseSPS(_ nal: [UInt8]) throws -> SPSInfo {
  var reader = BitReader(unescaped: unescapeRBSP(nal))
  let profileIdc = try reader.readBits(8)
  _ = try reader.readBits(8)
  _ = try reader.readBits(8)
  let spsId = try reader.readUE()
  guard spsId <= 31 else {
    throw Failure(code: "invalid_stream", message: "Invalid SPS ID \(spsId)")
  }
  let highProfiles: Set<Int> = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]
  var separateColourPlane = false
  if highProfiles.contains(profileIdc) {
    let chromaFormatIdc = try reader.readUE()
    guard chromaFormatIdc <= 3 else {
      throw Failure(code: "invalid_stream", message: "Invalid chroma format in SPS")
    }
    if chromaFormatIdc == 3 {
      separateColourPlane = (try reader.readBit()) == 1
    }
    _ = try reader.readUE()
    _ = try reader.readUE()
    _ = try reader.readBit()
    if try reader.readBit() == 1 {
      let listCount = chromaFormatIdc != 3 ? 8 : 12
      for i in 0..<listCount {
        if try reader.readBit() == 1 {
          try skipScalingList(&reader, size: i < 6 ? 16 : 64)
        }
      }
    }
  }
  let log2MaxFrameNumMinus4 = try reader.readUE()
  guard log2MaxFrameNumMinus4 <= 12 else {
    throw Failure(code: "invalid_stream", message: "Invalid log2_max_frame_num in SPS")
  }
  let picOrderCntType = try reader.readUE()
  guard picOrderCntType <= 2 else {
    throw Failure(code: "invalid_stream", message: "Invalid pic_order_cnt_type in SPS")
  }
  var log2MaxPocLsbMinus4 = 0
  var deltaPicOrderAlwaysZero = false
  if picOrderCntType == 0 {
    log2MaxPocLsbMinus4 = try reader.readUE()
    guard log2MaxPocLsbMinus4 <= 12 else {
      throw Failure(code: "invalid_stream", message: "Invalid log2_max_pic_order_cnt_lsb in SPS")
    }
  } else if picOrderCntType == 1 {
    deltaPicOrderAlwaysZero = (try reader.readBit()) == 1
    _ = try reader.readSE()
    _ = try reader.readSE()
    let cycleCount = try reader.readUE()
    guard cycleCount <= 255 else {
      throw Failure(code: "invalid_stream", message: "Invalid POC cycle count in SPS")
    }
    for _ in 0..<cycleCount {
      _ = try reader.readSE()
    }
  }
  _ = try reader.readUE()
  _ = try reader.readBit()
  _ = try reader.readUE()
  _ = try reader.readUE()
  let frameMbsOnly = (try reader.readBit()) == 1
  return SPSInfo(
    id: spsId,
    separateColourPlane: separateColourPlane,
    log2MaxFrameNum: log2MaxFrameNumMinus4 + 4,
    picOrderCntType: picOrderCntType,
    log2MaxPocLsb: log2MaxPocLsbMinus4 + 4,
    deltaPicOrderAlwaysZero: deltaPicOrderAlwaysZero,
    frameMbsOnly: frameMbsOnly)
}

func parsePPS(_ nal: [UInt8]) throws -> PPSInfo {
  var reader = BitReader(unescaped: unescapeRBSP(nal))
  let ppsId = try reader.readUE()
  guard ppsId <= 255 else {
    throw Failure(code: "invalid_stream", message: "Invalid PPS ID \(ppsId)")
  }
  let spsId = try reader.readUE()
  guard spsId <= 31 else {
    throw Failure(code: "invalid_stream", message: "Invalid SPS ID referenced by PPS")
  }
  _ = try reader.readBit()
  let bottomFieldPicOrderPresent = (try reader.readBit()) == 1
  let numSliceGroupsMinus1 = try reader.readUE()
  if numSliceGroupsMinus1 > 0 {
    let sliceGroupMapType = try reader.readUE()
    if sliceGroupMapType == 0 {
      for _ in 0...numSliceGroupsMinus1 {
        _ = try reader.readUE()
      }
    } else if sliceGroupMapType == 2 {
      for _ in 0..<numSliceGroupsMinus1 {
        _ = try reader.readUE()
        _ = try reader.readUE()
      }
    } else if sliceGroupMapType == 3 || sliceGroupMapType == 4 || sliceGroupMapType == 5 {
      _ = try reader.readBit()
      _ = try reader.readUE()
    } else if sliceGroupMapType == 6 {
      let picSizeInMapUnitsMinus1 = try reader.readUE()
      var bits = 0
      var span = numSliceGroupsMinus1
      while span > 0 {
        bits += 1
        span >>= 1
      }
      for _ in 0...picSizeInMapUnitsMinus1 {
        _ = try reader.readBits(bits)
      }
    } else {
      throw Failure(code: "invalid_stream", message: "Invalid slice group map type in PPS")
    }
  }
  _ = try reader.readUE()
  _ = try reader.readUE()
  _ = try reader.readBit()
  _ = try reader.readBits(2)
  _ = try reader.readSE()
  _ = try reader.readSE()
  _ = try reader.readSE()
  _ = try reader.readBit()
  _ = try reader.readBit()
  let redundantPicCntPresent = (try reader.readBit()) == 1
  return PPSInfo(
    id: ppsId,
    spsId: spsId,
    bottomFieldPicOrderPresent: bottomFieldPicOrderPresent,
    redundantPicCntPresent: redundantPicCntPresent)
}

func parseSliceKey(
  _ nal: NALUnit,
  spsTable: [Int: SPSInfo],
  ppsTable: [Int: PPSInfo]
) throws -> SliceKey {
  var reader = BitReader(unescaped: unescapeRBSP(nal.bytes, startIndex: 1, maxBytes: 64))
  let firstMB = try reader.readUE()
  _ = try reader.readUE()
  let ppsId = try reader.readUE()
  guard let pps = ppsTable[ppsId] else {
    throw Failure(code: "invalid_stream", message: "Slice references missing PPS \(ppsId)")
  }
  guard let sps = spsTable[pps.spsId] else {
    throw Failure(
      code: "invalid_stream", message: "PPS \(ppsId) references missing SPS \(pps.spsId)")
  }
  let colourPlaneId = sps.separateColourPlane ? try reader.readBits(2) : 0
  let frameNum = try reader.readBits(sps.log2MaxFrameNum)
  var fieldPicFlag = false
  var bottomFieldFlag = false
  if !sps.frameMbsOnly {
    fieldPicFlag = (try reader.readBit()) == 1
    if fieldPicFlag {
      bottomFieldFlag = (try reader.readBit()) == 1
    }
  }
  let isIDR = nal.type == 5
  let idrPicId = isIDR ? try reader.readUE() : -1
  var pocLsb = 0
  var deltaPocBottom = 0
  var deltaPoc0 = 0
  var deltaPoc1 = 0
  if sps.picOrderCntType == 0 {
    pocLsb = try reader.readBits(sps.log2MaxPocLsb)
    if pps.bottomFieldPicOrderPresent && !fieldPicFlag {
      deltaPocBottom = try reader.readSE()
    }
  } else if sps.picOrderCntType == 1 && !sps.deltaPicOrderAlwaysZero {
    deltaPoc0 = try reader.readSE()
    if pps.bottomFieldPicOrderPresent && !fieldPicFlag {
      deltaPoc1 = try reader.readSE()
    }
  }
  let redundantPicCnt = pps.redundantPicCntPresent ? try reader.readUE() : 0
  return SliceKey(
    refIdcZero: nal.refIdc == 0,
    isIDR: isIDR,
    idrPicId: idrPicId,
    frameNum: frameNum,
    ppsId: ppsId,
    colourPlaneId: colourPlaneId,
    fieldPicFlag: fieldPicFlag,
    bottomFieldFlag: bottomFieldFlag,
    pocType: sps.picOrderCntType,
    pocLsb: pocLsb,
    deltaPocBottom: deltaPocBottom,
    deltaPoc0: deltaPoc0,
    deltaPoc1: deltaPoc1,
    firstMBInSlice: firstMB,
    redundantPicCnt: redundantPicCnt)
}

func isNewPicture(previous: SliceKey, current: SliceKey) -> Bool {
  if previous.frameNum != current.frameNum
    || previous.ppsId != current.ppsId
    || previous.fieldPicFlag != current.fieldPicFlag
    || previous.bottomFieldFlag != current.bottomFieldFlag
    || previous.refIdcZero != current.refIdcZero
    || previous.isIDR != current.isIDR
    || previous.colourPlaneId != current.colourPlaneId
  {
    return true
  }
  if current.isIDR && previous.idrPicId != current.idrPicId {
    return true
  }
  if previous.pocType == 0 && current.pocType == 0
    && (previous.pocLsb != current.pocLsb || previous.deltaPocBottom != current.deltaPocBottom)
  {
    return true
  }
  if previous.pocType == 1 && current.pocType == 1
    && (previous.deltaPoc0 != current.deltaPoc0 || previous.deltaPoc1 != current.deltaPoc1)
  {
    return true
  }
  if previous.redundantPicCnt == 0 && current.redundantPicCnt == 0 && current.firstMBInSlice == 0 {
    return true
  }
  return false
}

func parseAnnexBNALUnits(_ data: Data) throws -> [NALUnit] {
  let bytes = [UInt8](data)
  let count = bytes.count
  guard count >= 4 else {
    throw Failure(code: "invalid_stream", message: "Annex B stream is empty or truncated")
  }
  var i = 0
  while i < count && bytes[i] == 0 {
    i += 1
  }
  guard i >= 2, i < count, bytes[i] == 0x01 else {
    throw Failure(
      code: "invalid_stream", message: "Stream does not start with an Annex B start code")
  }
  var units: [NALUnit] = []
  while i < count {
    let nalStart = i + 1
    var j = nalStart
    var nextStart: Int? = nil
    while j + 2 < count {
      if bytes[j] == 0 && bytes[j + 1] == 0 && bytes[j + 2] == 1 {
        nextStart = j
        break
      }
      j += 1
    }
    var nalEnd = nextStart ?? count
    if nextStart != nil && nalEnd > nalStart && bytes[nalEnd - 1] == 0 {
      nalEnd -= 1
    }
    guard nalEnd > nalStart else {
      throw Failure(code: "invalid_stream", message: "Empty NAL unit in Annex B stream")
    }
    let header = bytes[nalStart]
    guard (header & 0x80) == 0 else {
      throw Failure(
        code: "invalid_stream", message: "Invalid NAL header: forbidden zero bit is set")
    }
    let nalType = header & 0x1F
    guard nalType >= 1 && nalType <= 23 else {
      throw Failure(
        code: "invalid_stream", message: "Unsupported or invalid H.264 NAL type \(nalType)")
    }
    units.append(
      NALUnit(
        refIdc: (header >> 5) & 0x03,
        type: nalType,
        bytes: Array(bytes[nalStart..<nalEnd])))
    guard let found = nextStart else {
      break
    }
    i = found + 2
  }
  guard !units.isEmpty else {
    throw Failure(code: "invalid_stream", message: "Annex B stream contains no NAL units")
  }
  return units
}

func groupAccessUnits(_ units: [NALUnit]) throws -> [AccessUnit] {
  var spsInfo: [Int: SPSInfo] = [:]
  var ppsInfo: [Int: PPSInfo] = [:]
  var spsBytes: [Int: [UInt8]] = [:]
  var ppsBytes: [Int: [UInt8]] = [:]
  var activeSPS: [[UInt8]] = []
  var activePPS: [[UInt8]] = []
  var currentPayload: [[UInt8]] = []
  var currentHasVCL = false
  var currentIsIDR = false
  var currentParamChanged = false
  var currentSliceKey: SliceKey? = nil
  var accessUnits: [AccessUnit] = []

  func flushCurrent() {
    guard currentHasVCL else { return }
    accessUnits.append(
      AccessUnit(
        isIDR: currentIsIDR,
        parameterSetsChanged: currentParamChanged,
        spsList: activeSPS,
        ppsList: activePPS,
        payloadNALs: currentPayload))
    currentPayload = []
    currentHasVCL = false
    currentIsIDR = false
    currentParamChanged = false
    currentSliceKey = nil
  }

  for unit in units {
    switch unit.type {
    case 7:
      if currentHasVCL { flushCurrent() }
      let parsed = try parseSPS(unit.bytes)
      spsInfo[parsed.id] = parsed
      if spsBytes[parsed.id] != unit.bytes {
        spsBytes[parsed.id] = unit.bytes
        activeSPS = spsBytes.keys.sorted().compactMap { spsBytes[$0] }
        currentParamChanged = true
      }
    case 8:
      if currentHasVCL { flushCurrent() }
      let parsed = try parsePPS(unit.bytes)
      ppsInfo[parsed.id] = parsed
      if ppsBytes[parsed.id] != unit.bytes {
        ppsBytes[parsed.id] = unit.bytes
        activePPS = ppsBytes.keys.sorted().compactMap { ppsBytes[$0] }
        currentParamChanged = true
      }
    case 6, 9, 13, 14, 15:
      if unit.type != 14 && currentHasVCL {
        flushCurrent()
      }
      if unit.type == 6 || unit.type == 14 {
        currentPayload.append(unit.bytes)
      }
    case 10, 11:
      flushCurrent()
    case 1, 5:
      let key = try parseSliceKey(unit, spsTable: spsInfo, ppsTable: ppsInfo)
      if let previous = currentSliceKey, isNewPicture(previous: previous, current: key) {
        flushCurrent()
      }
      if !currentHasVCL {
        currentHasVCL = true
        currentIsIDR = unit.type == 5
      }
      currentSliceKey = key
      currentPayload.append(unit.bytes)
    case 2, 3, 4:
      currentPayload.append(unit.bytes)
    case 12:
      break
    default:
      break
    }
  }
  flushCurrent()

  guard let first = accessUnits.first else {
    throw Failure(code: "invalid_stream", message: "Annex B stream contains no video pictures")
  }
  guard first.isIDR else {
    throw Failure(
      code: "invalid_stream", message: "Annex B stream must start with an IDR keyframe")
  }
  guard !first.spsList.isEmpty && !first.ppsList.isEmpty else {
    throw Failure(
      code: "invalid_stream",
      message: "Annex B stream must include SPS and PPS before the first frame")
  }
  return accessUnits
}

func makeFormatDescription(spsList: [[UInt8]], ppsList: [[UInt8]]) throws
  -> CMVideoFormatDescription
{
  let sets = spsList + ppsList
  guard !sets.isEmpty else {
    throw Failure(code: "invalid_stream", message: "Missing H.264 parameter sets")
  }
  var format: CMFormatDescription?
  let buffers = sets.map { set -> UnsafeMutableBufferPointer<UInt8> in
    let buf = UnsafeMutableBufferPointer<UInt8>.allocate(capacity: set.count)
    _ = buf.initialize(from: set)
    return buf
  }
  defer {
    for buf in buffers {
      buf.deallocate()
    }
  }
  let pointers: [UnsafePointer<UInt8>] = buffers.map { UnsafePointer($0.baseAddress!) }
  let sizes: [Int] = buffers.map { $0.count }
  let status = pointers.withUnsafeBufferPointer { ptrBuf in
    sizes.withUnsafeBufferPointer { sizeBuf in
      CMVideoFormatDescriptionCreateFromH264ParameterSets(
        allocator: kCFAllocatorDefault,
        parameterSetCount: sets.count,
        parameterSetPointers: ptrBuf.baseAddress!,
        parameterSetSizes: sizeBuf.baseAddress!,
        nalUnitHeaderLength: 4,
        formatDescriptionOut: &format)
    }
  }
  guard status == noErr, let description = format else {
    throw Failure(
      code: "invalid_stream",
      message: "Could not create H.264 format description from parameter sets (status \(status))")
  }
  return description
}

func makeSampleBuffer(
  accessUnit: AccessUnit,
  format: CMVideoFormatDescription,
  index: Int
) throws -> CMSampleBuffer {
  var totalLength = 0
  for nal in accessUnit.payloadNALs {
    totalLength += 4 + nal.count
  }
  guard totalLength > 0 else {
    throw Failure(
      code: "invalid_stream", message: "Access unit \(index) has no decodable NAL units")
  }
  var avcc = Data(capacity: totalLength)
  for nal in accessUnit.payloadNALs {
    var lengthBE = UInt32(nal.count).bigEndian
    withUnsafeBytes(of: &lengthBE) { avcc.append(contentsOf: $0) }
    avcc.append(contentsOf: nal)
  }
  var block: CMBlockBuffer?
  let allocStatus = CMBlockBufferCreateWithMemoryBlock(
    allocator: kCFAllocatorDefault,
    memoryBlock: nil,
    blockLength: totalLength,
    blockAllocator: kCFAllocatorDefault,
    customBlockSource: nil,
    offsetToData: 0,
    dataLength: totalLength,
    flags: kCMBlockBufferAssureMemoryNowFlag,
    blockBufferOut: &block)
  guard allocStatus == kCMBlockBufferNoErr, let blockBuffer = block else {
    throw Failure(code: "decode_failed", message: "Could not allocate sample buffer memory")
  }
  let copyStatus = avcc.withUnsafeBytes { raw in
    CMBlockBufferReplaceDataBytes(
      with: raw.baseAddress!,
      blockBuffer: blockBuffer,
      offsetIntoDestination: 0,
      dataLength: totalLength)
  }
  guard copyStatus == kCMBlockBufferNoErr else {
    throw Failure(code: "decode_failed", message: "Could not copy access unit data into buffer")
  }
  var timing = CMSampleTimingInfo(
    duration: .invalid,
    presentationTimeStamp: CMTime(value: Int64(index), timescale: 1),
    decodeTimeStamp: CMTime(value: Int64(index), timescale: 1))
  var sampleSize = totalLength
  var sample: CMSampleBuffer?
  let sampleStatus = CMSampleBufferCreateReady(
    allocator: kCFAllocatorDefault,
    dataBuffer: blockBuffer,
    formatDescription: format,
    sampleCount: 1,
    sampleTimingEntryCount: 1,
    sampleTimingArray: &timing,
    sampleSizeEntryCount: 1,
    sampleSizeArray: &sampleSize,
    sampleBufferOut: &sample)
  guard sampleStatus == noErr, let sampleBuffer = sample else {
    throw Failure(
      code: "decode_failed", message: "Could not create sample buffer (status \(sampleStatus))")
  }
  if let attachments = CMSampleBufferGetSampleAttachmentsArray(
    sampleBuffer, createIfNecessary: true) as? [NSMutableDictionary],
    let first = attachments.first
  {
    first[kCMSampleAttachmentKey_NotSync] = accessUnit.isIDR ? kCFBooleanFalse : kCFBooleanTrue
    first[kCMSampleAttachmentKey_DependsOnOthers] =
      accessUnit.isIDR ? kCFBooleanFalse : kCFBooleanTrue
  }
  return sampleBuffer
}

func makeDecompressionSession(format: CMVideoFormatDescription) throws -> VTDecompressionSession {
  var session: VTDecompressionSession?
  let status = VTDecompressionSessionCreate(
    allocator: kCFAllocatorDefault,
    formatDescription: format,
    decoderSpecification: nil,
    imageBufferAttributes: nil,
    outputCallback: nil,
    decompressionSessionOut: &session)
  guard status == noErr, let created = session else {
    throw Failure(
      code: "decode_failed",
      message: "Could not create VTDecompressionSession (status \(status))")
  }
  return created
}

func rotateImage(_ image: CGImage, clockwiseDegrees: Int) throws -> CGImage {
  if clockwiseDegrees == 0 {
    return image
  }
  let srcW = image.width
  let srcH = image.height
  let (dstW, dstH) = (clockwiseDegrees == 180) ? (srcW, srcH) : (srcH, srcW)
  let colorSpace = image.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB)!
  let bitmapInfo =
    CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  guard
    let context = CGContext(
      data: nil,
      width: dstW,
      height: dstH,
      bitsPerComponent: 8,
      bytesPerRow: dstW * 4,
      space: colorSpace,
      bitmapInfo: bitmapInfo)
  else {
    throw Failure(code: "decode_failed", message: "Could not create rotation context")
  }
  context.interpolationQuality = .none
  switch clockwiseDegrees {
  case 90:
    context.translateBy(x: 0, y: CGFloat(dstH))
    context.rotate(by: -.pi / 2)
  case 180:
    context.translateBy(x: CGFloat(dstW), y: CGFloat(dstH))
    context.rotate(by: .pi)
  case 270:
    context.translateBy(x: CGFloat(dstW), y: 0)
    context.rotate(by: .pi / 2)
  default:
    break
  }
  context.draw(image, in: CGRect(x: 0, y: 0, width: srcW, height: srcH))
  guard let rotated = context.makeImage() else {
    throw Failure(code: "decode_failed", message: "Could not finalize rotated frame")
  }
  return rotated
}

func decodeAnnexB(_ arguments: AnnexBArguments) throws -> [String: Any] {
  try checkFiles(input: arguments.input, output: arguments.output)
  let data: Data
  do {
    data = try Data(contentsOf: URL(fileURLWithPath: arguments.input))
  } catch {
    throw Failure(
      code: "unreadable_input",
      message: "Could not read Annex B input: \(error.localizedDescription)")
  }
  let nalUnits = try parseAnnexBNALUnits(data)
  let accessUnits = try groupAccessUnits(nalUnits)
  guard arguments.frame < accessUnits.count else {
    throw Failure(
      code: "exact_frame_unavailable",
      message:
        "No frame at index \(arguments.frame): stream contains \(accessUnits.count) access units")
  }

  var format = try makeFormatDescription(
    spsList: accessUnits[0].spsList, ppsList: accessUnits[0].ppsList)
  var session = try makeDecompressionSession(format: format)
  defer { VTDecompressionSessionInvalidate(session) }

  var targetBuffer: CVImageBuffer? = nil
  var callbackError: Failure? = nil

  for index in 0...arguments.frame {
    let au = accessUnits[index]
    if index > 0 && au.parameterSetsChanged {
      format = try makeFormatDescription(spsList: au.spsList, ppsList: au.ppsList)
      if !VTDecompressionSessionCanAcceptFormatDescription(
        session, formatDescription: format)
      {
        VTDecompressionSessionInvalidate(session)
        session = try makeDecompressionSession(format: format)
      }
    }
    let sampleBuffer = try makeSampleBuffer(accessUnit: au, format: format, index: index)
    var infoFlags = VTDecodeInfoFlags()
    let status = VTDecompressionSessionDecodeFrame(
      session,
      sampleBuffer: sampleBuffer,
      flags: [],
      infoFlagsOut: &infoFlags
    ) { decodeStatus, _, imageBuffer, pts, _ in
      guard decodeStatus == noErr else {
        callbackError = Failure(
          code: "decode_failed",
          message: "VideoToolbox failed to decode frame \(index) (status \(decodeStatus))")
        return
      }
      if pts.isNumeric && pts.value == Int64(arguments.frame) {
        if let buffer = imageBuffer {
          targetBuffer = buffer
        }
      }
    }
    if let err = callbackError {
      throw err
    }
    guard status == noErr else {
      throw Failure(
        code: "decode_failed",
        message: "VideoToolbox rejected frame \(index) (status \(status))")
    }
  }
  VTDecompressionSessionWaitForAsynchronousFrames(session)
  if let err = callbackError {
    throw err
  }
  guard let pixelBuffer = targetBuffer else {
    throw Failure(
      code: "exact_frame_unavailable",
      message: "Decoder produced no image for frame \(arguments.frame)")
  }
  var cgImageOut: CGImage?
  let imageStatus = VTCreateCGImageFromCVPixelBuffer(
    pixelBuffer, options: nil, imageOut: &cgImageOut)
  guard imageStatus == noErr, let rawImage = cgImageOut else {
    throw Failure(
      code: "decode_failed",
      message: "Could not convert decoded pixel buffer to image (status \(imageStatus))")
  }
  let rotation = arguments.rotation ?? 0
  let transformApplied = arguments.rotation != nil
  let finalImage = try rotateImage(rawImage, clockwiseDegrees: rotation)
  try writeExclusive(try encodePNG(finalImage), to: arguments.output)
  return [
    "width": finalImage.width,
    "height": finalImage.height,
    "requested": ["frame": arguments.frame],
    "actual": ["frame": arguments.frame],
    "rotation": rotation,
    "transformApplied": transformApplied,
    "frames": accessUnits.count,
  ]
}

func emit(_ object: [String: Any]) {
  let data =
    (try? JSONSerialization.data(
      withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]))
    ?? Data(
      "{\"error\":{\"code\":\"decode_failed\",\"message\":\"Could not encode the result\"}}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
}

let gate = NSLock()
let deadlineSeconds = 30

func finish(_ object: [String: Any], status: Int32) -> Never {
  gate.lock()
  if status != 0, let error = object["error"] as? [String: String] {
    FileHandle.standardError.write(
      Data("kumo-frame: \(error["code"] ?? ""): \(error["message"] ?? "")\n".utf8))
  }
  emit(object)
  exit(status)
}

func failure(_ code: String, _ message: String) -> [String: Any] {
  ["error": ["code": code, "message": message]]
}

@main struct Frame {
  static func main() async {
    DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(deadlineSeconds)) {
      finish(
        failure("decode_failed", "Timed out after \(deadlineSeconds) seconds"), status: 2)
    }
    do {
      let arguments = try parseArguments(Array(CommandLine.arguments.dropFirst()))
      switch arguments {
      case .movie(let movie):
        finish(try await decodeMovie(movie), status: 0)
      case .annexB(let annexB):
        finish(try decodeAnnexB(annexB), status: 0)
      }
    } catch let problem as Failure {
      finish(failure(problem.code, problem.message), status: 2)
    } catch {
      finish(failure("decode_failed", error.localizedDescription), status: 2)
    }
  }
}
