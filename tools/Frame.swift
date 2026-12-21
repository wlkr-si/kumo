import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct Failure: Error {
  let code: String
  let message: String
}

struct Arguments {
  let input: String
  let value: Int64
  let scale: Int32
  let output: String
  let mimeType: String?
}

let containerTypes = ["mp4": "video/mp4", "mov": "video/quicktime"]

func parseArguments(_ arguments: [String]) throws -> Arguments {
  var options: [String: String] = [:]
  var index = 0
  let required: Set<String> = ["--input", "--time-value", "--time-scale", "--out"]
  let known = required.union(["--type"])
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
  return Arguments(
    input: options["--input"]!, value: value, scale: scale, output: options["--out"]!,
    mimeType: mimeType)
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

func decode(_ arguments: Arguments) async throws -> [String: Any] {
  var status = stat()
  guard
    stat(arguments.input, &status) == 0, (status.st_mode & S_IFMT) == S_IFREG,
    access(arguments.input, R_OK) == 0
  else {
    throw Failure(
      code: "unreadable_input", message: "Input is missing, unreadable or not a regular file")
  }
  if FileManager.default.fileExists(atPath: arguments.output) {
    throw Failure(code: "output_exists", message: "Output already exists: refusing to overwrite")
  }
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
      finish(try await decode(arguments), status: 0)
    } catch let problem as Failure {
      finish(failure(problem.code, problem.message), status: 2)
    } catch {
      finish(failure("decode_failed", error.localizedDescription), status: 2)
    }
  }
}
