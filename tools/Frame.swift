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
}

func parseArguments(_ arguments: [String]) throws -> Arguments {
  var options: [String: String] = [:]
  var index = 0
  let known: Set<String> = ["--input", "--time-value", "--time-scale", "--out"]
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
  for name in known.sorted() where options[name] == nil {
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
  return Arguments(
    input: options["--input"]!, value: value, scale: scale, output: options["--out"]!)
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
  var isDirectory: ObjCBool = false
  guard
    FileManager.default.fileExists(atPath: arguments.input, isDirectory: &isDirectory),
    !isDirectory.boolValue, FileManager.default.isReadableFile(atPath: arguments.input)
  else {
    throw Failure(code: "unreadable_input", message: "Input is missing, unreadable or a directory")
  }
  if FileManager.default.fileExists(atPath: arguments.output) {
    throw Failure(code: "output_exists", message: "Output already exists: refusing to overwrite")
  }
  let asset = AVURLAsset(url: URL(fileURLWithPath: arguments.input))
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

@main struct Frame {
  static func main() async {
    do {
      let arguments = try parseArguments(Array(CommandLine.arguments.dropFirst()))
      emit(try await decode(arguments))
    } catch let failure as Failure {
      FileHandle.standardError.write(Data("kumo-frame: \(failure.code): \(failure.message)\n".utf8))
      emit(["error": ["code": failure.code, "message": failure.message]])
      exit(2)
    } catch {
      FileHandle.standardError.write(Data("kumo-frame: \(error)\n".utf8))
      emit(["error": ["code": "decode_failed", "message": error.localizedDescription]])
      exit(2)
    }
  }
}
