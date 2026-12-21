import Foundation
import simd

struct Preamble: Encodable {
  let kind = "info"
  let source: String
  let device: String
  let created: String
  let hz: Int
  let coordinates = "ARKit camera to world, column-major, metres, Y up, -Z forward"
}

struct ImageSample: Encodable {
  let kind = "frame"
  let time: Double
  let width: Int
  let height: Int
  let imageWidth: Int
  let imageHeight: Int
  let intrinsics: [Float]
  let pose: [Float]
  let jpegBytes: Int
}

struct Surface: Encodable {
  let kind = "mesh"
  let vertices: Int
  let faces: Int
  let pose: [Float]
}

struct Summary: Encodable {
  let kind = "end"
  let reason: String
  let frames: Int
  let meshes: Int
  let skipped: Int
  let elapsed: Double
}

extension simd_float4x4 {
  var packed: [Float] {
    (0..<4).flatMap { col in (0..<4).map { row in self[col][row] } }
  }
}

enum CaptureFault: LocalizedError {
  case create, layout, space
  var errorDescription: String? {
    switch self {
    case .create: "Could not create a recording. Check available space."
    case .layout: "Unsupported sensor data. Saved the earlier samples."
    case .space: "Recording stopped with less than 1 GB free."
    }
  }
}

final class Recording {
  let url: URL
  private let file: FileHandle
  private let encoder = JSONEncoder()
  private(set) var frames = 0
  private(set) var meshes = 0
  private(set) var bytes = 0

  init(url: URL, info: Preamble) throws {
    self.url = url
    try Data("KUMO/1\n".utf8).write(to: url, options: .withoutOverwriting)
    file = try FileHandle(forWritingTo: url)
    try file.seekToEnd()
    bytes = 7
    try append(info, [])
  }

  private func append<T: Encodable>(_ entry: T, _ payloads: [Data]) throws {
    let header = try encoder.encode(entry)
    let size = payloads.reduce(0) { $0 + $1.count }
    guard header.count <= 65536, size <= 64 * 1024 * 1024 else { throw CaptureFault.layout }
    var prefix = Data()
    for count in [header.count, size] {
      withUnsafeBytes(of: UInt32(count).littleEndian) { prefix.append(contentsOf: $0) }
    }
    prefix.append(header)
    try file.write(contentsOf: prefix)
    for payload in payloads { try file.write(contentsOf: payload) }
    bytes += prefix.count + size
  }

  func frame(_ entry: ImageSample, depth: Data, confidence: Data, rgba: Data, jpeg: Data) throws {
    let pixels = entry.width * entry.height
    guard depth.count == pixels * 4, confidence.count == pixels, rgba.count == pixels * 4,
      entry.jpegBytes == jpeg.count, entry.pose.count == 16, entry.intrinsics.count == 4
    else { throw CaptureFault.layout }
    try append(entry, [depth, confidence, rgba, jpeg])
    frames += 1
    if frames.isMultiple(of: 25) { try file.synchronize() }
  }

  func mesh(_ entry: Surface, positions: Data, triangles: Data, categories: Data) throws {
    guard positions.count == entry.vertices * 12, triangles.count == entry.faces * 12,
      categories.count == entry.faces
    else { throw CaptureFault.layout }
    try append(entry, [positions, triangles, categories])
    meshes += 1
  }

  func preservePartial() {
    try? file.synchronize()
    try? file.close()
  }

  func close(reason: String, skipped: Int, elapsed: Double) throws {
    try append(
      Summary(reason: reason, frames: frames, meshes: meshes, skipped: skipped, elapsed: elapsed),
      [])
    try file.synchronize()
    try file.close()
  }
}
