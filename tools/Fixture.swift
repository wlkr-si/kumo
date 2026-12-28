import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import simd

typealias V = SIMD3<Float>

struct Cuboid {
  let lo: V
  let hi: V
  let color: V
  let label: UInt8

  init(
    _ x: Float, _ y: Float, _ z: Float, _ w: Float, _ h: Float, _ d: Float, _ hex: Int,
    _ label: UInt8 = 0
  ) {
    lo = V(x, y, z)
    hi = lo + V(w, h, d)
    color = V(Float(hex >> 16), Float((hex >> 8) & 255), Float(hex & 255))
    self.label = label
  }

  func hit(_ eye: V, _ inv: V) -> Float {
    let t0 = (lo - eye) * inv
    let t1 = (hi - eye) * inv
    let entry = simd_min(t0, t1).max()
    let exit = simd_max(t0, t1).min()
    return entry > 0 && entry < exit ? entry : .infinity
  }

  func shade(_ point: V) -> V {
    let edge = simd_min(abs(point - lo), abs(point - hi))
    let light: Float = edge.y < 0.0001 ? 1.1 : edge.z < 0.0001 ? 0.86 : 0.64
    let texture: Float = (label == 2 && Int((point.x + 4) * 5).isMultiple(of: 2)) ? 0.92 : 1
    return simd_clamp(color * light * texture, V.zero, V(repeating: 255))
  }

  func write(_ out: Recording) throws {
    let corners = (0..<8).flatMap { (i: Int) -> [Float] in
      [i & 1 == 0 ? lo.x : hi.x, i & 2 == 0 ? lo.y : hi.y, i & 4 == 0 ? lo.z : hi.z]
    }
    let ids: [UInt32] = [
      0, 2, 3, 0, 3, 1, 4, 5, 7, 4, 7, 6, 0, 4, 6, 0, 6, 2, 1, 3, 7, 1, 7, 5, 0, 1, 5, 0, 5, 4, 2,
      6, 7, 2, 7, 3,
    ]
    try out.mesh(
      Surface(vertices: 8, faces: 12, pose: matrix_identity_float4x4.packed),
      positions: corners.withUnsafeBytes { Data($0) },
      triangles: ids.withUnsafeBytes { Data($0) }, categories: Data(repeating: label, count: 12))
  }
}

func room() -> [Cuboid] {
  var objects = [
    Cuboid(-2.4, -0.06, -1.8, 4.8, 0.06, 3.6, 0xb7ad96, 2),
    Cuboid(-2.4, 0, -1.8, 4.8, 2.7, 0.05, 0xd4d5c9, 1),
    Cuboid(-2.4, 0, -1.75, 0.05, 2.7, 3.55, 0x829b91, 1),
    Cuboid(-1.58, 0.72, -1.57, 2.0, 0.06, 0.82, 0xca8f56, 4),
    Cuboid(-1.35, 1.02, -1.39, 1.33, 0.64, 0.07, 0x17252b),
    Cuboid(-1.33, 1.04, -1.311, 1.29, 0.60, 0.012, 0x42b7ac),
    Cuboid(-0.74, 0.78, -1.39, 0.10, 0.33, 0.10, 0x303e48),
    Cuboid(-0.92, 0.78, -1.0, 0.49, 0.023, 0.16, 0xf3efe4),
    Cuboid(0.07, 0.78, -1.4, 0.24, 0.48, 0.42, 0x343a3b),
    Cuboid(-1.0, 0.44, -0.5, 0.61, 0.11, 0.62, 0xca5328, 5),
    Cuboid(-1.0, 0.50, 0.06, 0.61, 0.62, 0.11, 0xe27032, 5),
    Cuboid(-0.755, 0.04, -0.26, 0.12, 0.41, 0.12, 0x313d3b, 5),
    Cuboid(-1.02, 0, -0.23, 0.65, 0.06, 0.09, 0x303539, 5),
    Cuboid(-0.74, 0, -0.5, 0.09, 0.06, 0.65, 0x303539, 5),
    Cuboid(0.87, 0, -1.68, 0.06, 2.29, 0.46, 0x694631),
    Cuboid(2.09, 0, -1.68, 0.06, 2.29, 0.46, 0x694631),
    Cuboid(-2.345, 0.78, -0.58, 0.03, 1.39, 1.72, 0xabcfe0, 6),
    Cuboid(-2.30, 0.74, -0.65, 0.15, 0.04, 1.86, 0xdcd5bc),
    Cuboid(-2.30, 0.78, 0.26, 0.05, 1.39, 0.045, 0xfefced),
    Cuboid(-1.6, 0.005, -0.57, 2.39, 0.015, 1.89, 0x527076),
  ]
  for x: Float in [-1.51, 0.29] {
    for z: Float in [-1.49, -0.88] {
      objects.append(Cuboid(x, 0, z, 0.07, 0.72, 0.07, 0x383b3f, 4))
    }
  }
  for i in 0..<6 {
    let y = Float(i) * 0.44 + 0.04
    objects.append(Cuboid(0.9, y, -1.68, 1.21, 0.05, 0.46, 0xa1744f))
    if i == 5 { continue }
    let colors = [0xde7133, 0x497b71, 0xd8c979, 0xa39e93, 0x394955, 0xf8e5cb]
    for j in 0..<(i % 2 == 0 ? 9 : 5) {
      let x = 0.96 + Float(j) * 0.1 + Float(i % 2) * 0.54
      objects.append(
        Cuboid(
          x, y + 0.05, -1.59, 0.082, 0.2 + Float((i + j * 3) % 5) * 0.039, 0.29,
          colors[(j + i) % colors.count]))
    }
  }
  return objects
}

func jpeg(_ pixels: Data, _ width: Int, _ height: Int) -> Data {
  let provider = CGDataProvider(data: pixels as CFData)!
  let cg = CGImage(
    width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4,
    space: CGColorSpace(name: CGColorSpace.sRGB)!,
    bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
    provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
  let result = NSMutableData()
  let destination = CGImageDestinationCreateWithData(
    result, UTType.jpeg.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(destination, cg, nil)
  precondition(CGImageDestinationFinalize(destination))
  return result as Data
}

func office(to url: Foundation.URL, walk: Bool = false) throws {
  let output = try Recording(
    url: url,
    info: Preamble(
      source: "synthetic", device: "Kumo reference office",
      created: walk ? "2026-12-21T00:01:00Z" : "2026-12-21T00:00:00Z", hz: 5
    ))
  let objects = room()
  let w = 160
  let h = 120
  let focal: Float = 122
  let frames = walk ? 288 : 18
  for i in 0..<frames {
    let angle = walk ? Float(i) * 0.009 - 1.28 : Float(i) * 0.133 - 0.65
    let level = walk ? 1 + sin(4 * angle) : Float(i % 3)
    let eye = V(2.52 * sin(angle), 1.62 + level * 0.33, 2.55 * cos(angle))
    let aim = V((level - 1) * 0.44, 0.8, -0.47)
    let back = normalize(eye - aim)
    let right = normalize(cross(V(0, 1, 0), back))
    let up = cross(back, right)
    let pose = simd_float4x4(
      columns: (SIMD4(right, 0), SIMD4(up, 0), SIMD4(back, 0), SIMD4(eye, 1)))
    var depth = [Float](repeating: 0, count: w * h)
    var conf = Data(count: w * h)
    var rgba = Data(count: w * h * 4)
    for y in 0..<h {
      for x in 0..<w {
        let u = Float(x - w / 2) / focal
        let v = Float(h / 2 - y) / focal
        let ray = right * u + up * v - back
        let inv = V(repeating: 1) / ray
        var best = Float.infinity
        var index = 0
        for (n, obj) in objects.enumerated() {
          let t = obj.hit(eye, inv)
          if t < best {
            best = t
            index = n
          }
        }
        guard best.isFinite else { continue }
        let rgb = objects[index].shade(eye + best * ray)
        let p = y * w + x
        depth[p] = best
        conf[p] = best > 4.4 ? 1 : ((x + 13 * y + i) % 29 == 0 ? 0 : 2)
        rgba[4 * p] = UInt8(rgb.x)
        rgba[4 * p + 1] = UInt8(rgb.y)
        rgba[4 * p + 2] = UInt8(rgb.z)
        rgba[4 * p + 3] = 255
      }
    }
    let jpg = jpeg(rgba, w, h)
    let entry = ImageSample(
      time: Double(i) / 5, width: w, height: h, imageWidth: w, imageHeight: h,
      intrinsics: [focal, focal, Float(w / 2), Float(h / 2)], pose: pose.packed,
      jpegBytes: jpg.count)
    try output.frame(
      entry, depth: depth.withUnsafeBytes { Data($0) }, confidence: conf, rgba: rgba, jpeg: jpg)
  }
  for obj in objects { try obj.write(output) }
  try output.close(reason: "Complete", skipped: 0, elapsed: Double(frames) / 5)
  print(
    "Synthetic office · \(output.frames) frames · \(output.meshes) mesh sections · \(output.bytes) bytes"
  )
}

typealias View = (eye: V, aim: V)

extension Cuboid {
  init(_ other: Cuboid, movedBy offset: V) {
    lo = other.lo + offset
    hi = other.hi + offset
    color = other.color
    label = other.label
  }
}

struct Thing {
  let name: String
  let kind: String
  let parts: [Cuboid]

  var lo: V { parts.dropFirst().reduce(parts[0].lo) { simd_min($0, $1.lo) } }
  var hi: V { parts.dropFirst().reduce(parts[0].hi) { simd_max($0, $1.hi) } }
  var centre: V { (lo + hi) / 2 }

  func moved(_ offset: V) -> Thing {
    Thing(name: name, kind: kind, parts: parts.map { Cuboid($0, movedBy: offset) })
  }
}

struct Place {
  var degrees: Float = 0
  var origin = V.zero

  private func turn(_ v: V, _ sign: Float) -> V {
    let a = degrees * .pi / 180 * sign
    return V(v.x * cos(a) + v.z * sin(a), v.y, v.z * cos(a) - v.x * sin(a))
  }

  func direction(_ v: V) -> V { turn(v, -1) }
  func point(_ p: V) -> V { turn(p - origin, -1) }

  var toScene: [Float] {
    simd_float4x4(
      columns: (
        SIMD4(turn(V(1, 0, 0), 1), 0), SIMD4(0, 1, 0, 0), SIMD4(turn(V(0, 0, 1), 1), 0),
        SIMD4(origin, 1)
      )
    ).packed
  }
}

struct Cable {
  let name: String
  let colour: Int
  let path: [V]
  let ends: [(at: V, contact: V, joins: String?)]

  var thing: Thing {
    let half = V(repeating: cableHalf)
    return Thing(
      name: name, kind: "cable",
      parts: zip(path, path.dropFirst()).map {
        box(simd_min($0, $1) - half, simd_max($0, $1) + half, colour)
      })
  }

  func reaches(_ contact: V, _ point: V) -> Bool {
    let d = abs(point - contact)
    return length(V(max(d.x - cableHalf, 0), max(d.y - cableHalf, 0), d.z)) < 0.01
  }
}

let cableHalf: Float = 0.0125

struct Scene {
  let space: String
  let created: String
  var place = Place()
  let things: [Thing]
  let views: [View]
  var rooms: [(name: String, lo: V, hi: V)] = []
  var doorways: [(between: [String], centre: V, width: Float, height: Float)] = []
  var cables: [Cable] = []
}

func box(_ lo: V, _ hi: V, _ hex: Int, _ label: UInt8 = 0) -> Cuboid {
  let size = hi - lo
  return Cuboid(lo.x, lo.y, lo.z, size.x, size.y, size.z, hex, label)
}

func thing(_ name: String, _ kind: String, _ parts: Cuboid...) -> Thing {
  Thing(name: name, kind: kind, parts: parts)
}

func table(_ name: String, _ lo: V, _ width: Float, _ depth: Float) -> Thing {
  var parts = [box(lo + V(0, 0.71, 0), lo + V(width, 0.75, depth), 0xca8f56, 4)]
  for x in [0, width - 0.06] {
    for z in [0, depth - 0.06] {
      parts.append(box(lo + V(x, 0, z), lo + V(x + 0.06, 0.71, z + 0.06), 0x383b3f, 4))
    }
  }
  return Thing(name: name, kind: "object", parts: parts)
}

func chair(_ name: String, _ lo: V) -> Thing {
  thing(
    name, "object",
    box(lo + V(0, 0.42, 0), lo + V(0.5, 0.5, 0.5), 0xca5328, 5),
    box(lo + V(0, 0.5, 0.42), lo + V(0.5, 1.0, 0.5), 0xe27032, 5),
    box(lo + V(0.2, 0.06, 0.2), lo + V(0.3, 0.42, 0.3), 0x313d3b, 5),
    box(lo + V(0, 0, 0.2), lo + V(0.5, 0.06, 0.3), 0x303539, 5),
    box(lo + V(0.2, 0, 0), lo + V(0.3, 0.06, 0.5), 0x303539, 5))
}

func poster(_ name: String, _ lo: V, _ hi: V, _ outer: Int, _ inner: Int, face: V) -> Thing {
  let size = hi - lo
  let inset = V(face.x == 0 ? size.x * 0.27 : 0, size.y * 0.27, face.z == 0 ? size.z * 0.27 : 0)
  let lift = face * 0.008
  return thing(
    name, "landmark", box(lo, hi, outer),
    box(lo + inset + simd_min(lift, V.zero), hi - inset + simd_max(lift, V.zero), inner))
}

let skirting = 0xb7ad96

func floor(_ name: String, _ x0: Float, _ z0: Float, _ x1: Float, _ z1: Float) -> Thing {
  thing(name, "floor", box(V(x0, -0.06, z0), V(x1, 0, z1), skirting, 2))
}

func wall(_ name: String, _ x0: Float, _ z0: Float, _ x1: Float, _ z1: Float, _ hex: Int) -> Thing {
  thing(name, "wall", box(V(x0, 0, z0), V(x1, 2.6, z1), hex, 1))
}

func homeThings() -> [Thing] {
  let a = 0xd4d5c9
  let b = 0xc9c4d6
  var all = [
    floor("floor of room A", -4.1, -2.1, -0.05, 2.1),
    floor("floor of room B", -0.05, -1.7, 3.7, 1.7),
    wall("west wall of room A", -4.1, -2.1, -4.0, 2.1, a),
    wall("north wall of room A", -4.0, -2.1, -0.05, -2.0, a),
    wall("south wall of room A", -4.0, 2.0, -0.05, 2.1, a),
    wall("shared wall north of the doorway", -0.05, -2.1, 0.05, -0.48, a),
    wall("shared wall south of the doorway", -0.05, 0.48, 0.05, 2.1, a),
    thing("lintel", "wall", box(V(-0.05, 2.08, -0.48), V(0.05, 2.6, 0.48), a, 1)),
    thing(
      "door frame", "door frame",
      box(V(-0.07, 0, -0.48), V(0.07, 2.08, -0.45), 0x6b4a34, 7),
      box(V(-0.07, 0, 0.45), V(0.07, 2.08, 0.48), 0x6b4a34, 7),
      box(V(-0.07, 2.05, -0.45), V(0.07, 2.08, 0.45), 0x6b4a34, 7)),
    wall("east wall of room B", 3.6, -1.7, 3.7, 1.7, b),
    wall("north wall of room B", 0.05, -1.7, 3.6, -1.6, b),
    wall("south wall of room B", 0.05, 1.6, 3.6, 1.7, b),
    poster(
      "red square picture", V(-0.07, 1.2, -1.15), V(-0.05, 1.6, -0.75), 0xc0392b, 0xf6f1e3,
      face: V(-1, 0, 0)),
    poster(
      "yellow tall picture", V(-0.07, 1.0, 0.78), V(-0.05, 1.7, 1.02), 0xf1c40f, 0x2c3e50,
      face: V(-1, 0, 0)),
    poster(
      "green wide picture", V(0.05, 1.15, -1.3), V(0.07, 1.45, -0.7), 0x1e8449, 0xf5b7b1,
      face: V(1, 0, 0)),
    poster(
      "purple square picture", V(0.05, 1.5, 0.75), V(0.07, 1.9, 1.15), 0x7d3c98, 0xf9e79f,
      face: V(1, 0, 0)),
    thing("blue block", "landmark", box(V(-0.55, 0, 0.6), V(-0.3, 0.35, 0.85), 0x2457c5)),
    thing("pink block", "landmark", box(V(-1.1, 0, -0.9), V(-0.85, 0.2, -0.65), 0xe86aa6)),
    thing("orange post", "landmark", box(V(0.45, 0, -0.95), V(0.65, 0.6, -0.75), 0xe67e22)),
    thing("teal block", "landmark", box(V(0.9, 0, 0.55), V(1.2, 0.25, 0.85), 0x17a2a2)),
    table("table of room A", V(-2.7, 0, -1.95), 1.1, 0.6),
    thing(
      "sofa", "object",
      box(V(-2.3, 0, 1.3), V(-0.9, 0.42, 1.98), 0x56687a, 5),
      box(V(-2.3, 0.42, 1.76), V(-0.9, 0.9, 1.98), 0x465767, 5)),
    thing("cabinet", "object", box(V(2.2, 0, -1.6), V(3.0, 1.1, -1.15), 0x8a5a3b)),
    table("table of room B", V(2.3, 0, 0.9), 0.9, 0.6),
    thing(
      "network entry", "object", box(V(3.56, 0.3, 0.2), V(3.6, 0.45, 0.4), 0xf4f4f0),
      box(V(3.55, 0.35, 0.27), V(3.56, 0.39, 0.33), 0x2980b9)),
  ]
  for (name, z) in [("north", Float(-0.75)), ("south", Float(0.75))] {
    all.append(
      thing(
        "\(name) repeated frame", "repeated",
        box(V(-4.0, 0.6875, z - 0.25), V(-3.96875, 1.1875, z + 0.25), 0x2b2b2b),
        box(V(-3.96875, 0.8125, z - 0.125), V(-3.9609375, 1.0625, z + 0.125), 0xe5e0d0)))
    all.append(
      thing(
        "\(name) repeated block", "repeated",
        box(V(-4.0, 0, z - 0.125), V(-3.75, 0.3125, z + 0.125), 0x9aa0a6)))
  }
  return all
}

func laterHomeThings() -> [Thing] {
  let shift = V(-1.2, 0, 0)
  return homeThings().filter { $0.name != "pink block" }.map {
    $0.name == "table of room A" ? $0.moved(shift) : $0
  } + [
    thing("crate", "object", box(V(-1.0, 0, 0.3), V(-0.6, 0.8, 1.0), 0x6b8e23)),
    thing("closed door", "door", box(V(-0.02, 0, -0.45), V(0.02, 2.05, 0.45), 0x8d6e63, 7)),
  ]
}

func apartThings() -> [Thing] {
  let c = 0xb9cdbb
  return [
    floor("floor of room C", 5.9, -1.5, 8.9, 1.5),
    wall("west wall of room C", 5.9, -1.5, 6.0, 1.5, c),
    wall("east wall of room C", 8.8, -1.5, 8.9, 1.5, c),
    wall("north wall of room C", 6.0, -1.5, 8.8, -1.4, c),
    wall("south wall of room C", 6.0, 1.4, 8.8, 1.5, c),
    thing(
      "bed", "object", box(V(6.0, 0, -1.4), V(7.9, 0.45, -0.5), 0x8e6c8a),
      box(V(6.0, 0.45, -1.4), V(6.45, 0.6, -0.5), 0xf2ede4)),
    thing("wardrobe", "object", box(V(8.25, 0, -1.4), V(8.8, 1.9, -0.6), 0x5d4037)),
    poster(
      "brown picture", V(7.0, 1.2, -1.4), V(7.7, 1.65, -1.38), 0x795548, 0x80deea,
      face: V(0, 0, 1)),
    poster(
      "black picture", V(8.78, 1.1, 0.2), V(8.8, 1.6, 0.6), 0x212121, 0xffab91,
      face: V(-1, 0, 0)),
    thing("lime block", "object", box(V(8.3, 0, 0.8), V(8.6, 0.3, 1.1), 0xaed581)),
  ]
}

let homeRooms: [(name: String, lo: V, hi: V)] = [
  ("room A", V(-4.0, 0, -2.0), V(-0.05, 2.6, 2.0)), ("room B", V(0.05, 0, -1.6), V(3.6, 2.6, 1.6)),
]

let homeDoorways: [(between: [String], centre: V, width: Float, height: Float)] = [
  (["room A", "room B"], V(0, 1.025, 0), 0.9, 2.05)
]

func views(_ rows: [[Float]]) -> [View] {
  rows.map { (V($0[0], $0[1], $0[2]), V($0[3], $0[4], $0[5])) }
}

let firstWalk = views([
  [-3.4, 1.6, 0.9, -1.8, 0.8, -1.4], [-3.3, 1.6, 0.4, -1.4, 0.8, -1.2],
  [-3.0, 1.6, 0.0, 0, 0.9, -1.0], [-2.7, 1.55, -0.3, 0, 0.9, -0.6],
  [-2.3, 1.5, -0.2, 0, 0.8, 0.2], [-2.3, 1.6, 0.5, 0, 1.0, 0.9],
  [-2.0, 1.5, 0.6, -0.4, 0.3, 0.2], [-1.9, 1.4, -0.2, -0.6, 0.3, -0.9],
  [-1.7, 1.55, 0.0, 0.4, 0.8, -0.2], [-1.5, 1.6, -0.3, 0, 1.2, -0.9],
  [-1.5, 1.6, 0.3, 0, 1.2, 0.9], [-1.0, 1.55, 0.0, 1.0, 0.5, -0.5],
  [-0.9, 1.55, 0.0, 1.0, 0.4, 0.5], [-0.4, 1.55, 0.0, 1.4, 0.4, -0.3],
  [0.4, 1.55, 0.0, 2.6, 0.6, -0.9], [0.9, 1.6, 0.0, 3.4, 0.7, 0.2],
  [1.5, 1.6, 0.3, 0, 1.2, -0.9], [1.5, 1.6, -0.3, 0, 1.3, 0.9],
  [1.9, 1.55, 0.0, 0, 0.6, -0.4], [1.9, 1.55, 0.0, 0, 0.6, 0.4],
  [-1.6, 1.5, 0.2, -3.9, 0.8, -0.75], [-1.6, 1.5, -0.2, -3.9, 0.8, 0.75],
])

let secondWalk = views([
  [-1.9, 1.45, 0.7, 0, 1.0, -0.8], [-1.9, 1.45, -0.7, 0, 1.1, 0.8],
  [-1.6, 1.5, 0.0, 0, 0.7, -0.7], [-1.6, 1.5, 0.0, 0, 0.7, 0.7],
  [-1.3, 1.55, -0.2, 0, 1.2, -1.0], [-1.3, 1.55, 0.2, 0, 1.2, 1.0],
  [-1.6, 1.4, -0.1, -0.5, 0.2, 0.7], [-1.9, 1.4, 0.1, -0.9, 0.1, -0.8],
  [-0.7, 1.55, 0.0, 1.0, 0.4, -0.5], [-0.3, 1.55, 0.0, 1.2, 0.4, 0.4],
  [0.3, 1.55, 0.0, 2.6, 0.6, -0.8], [0.7, 1.6, 0.0, 3.6, 0.6, 0.3],
  [1.1, 1.6, -0.3, 2.7, 0.6, 1.3], [1.6, 1.6, 0.3, 2.6, 0.6, -1.4],
  [1.7, 1.55, 0.2, 0, 1.1, -0.9], [1.7, 1.55, -0.2, 0, 1.2, 0.9],
  [2.3, 1.55, 0.0, 0, 0.6, -0.7], [2.3, 1.55, 0.0, 0, 0.6, 0.7],
  [1.2, 1.5, 0.0, 0.3, 0.3, -0.9], [1.2, 1.5, -0.2, 0.3, 0.6, 1.0],
])

let returnWalk = views([
  [-3.2, 1.5, 1.0, -3.3, 0.6, -1.6], [-2.4, 1.55, 0.9, -3.0, 0.6, -1.6],
  [-1.9, 1.5, 0.7, -2.2, 0.6, -1.7], [-2.6, 1.5, 0.3, -1.2, 0.2, -1.2],
  [-2.5, 1.5, 0.0, -1.0, 0.2, -0.8], [-2.3, 1.45, -0.6, -0.9, 0.1, -0.8],
  [-2.6, 1.5, -0.4, 0, 0.9, -0.3], [-2.4, 1.5, 0.1, 0, 1.0, 0.0],
  [-2.5, 1.35, 0.7, -0.6, 0.5, 0.7], [-2.7, 1.35, 0.9, -0.4, 0.6, 0.6],
  [-2.3, 1.5, -0.9, 0, 1.0, -1.2], [-2.6, 1.4, 0.8, -1.0, 0.3, 0.7],
])

let apartWalk = views([
  [7.6, 1.6, 1.0, 6.6, 0.6, -1.2], [7.4, 1.6, 1.0, 7.0, 0.8, -1.3],
  [7.0, 1.6, 1.0, 7.6, 0.8, -1.3], [6.6, 1.6, 0.9, 8.4, 0.8, -1.1],
  [6.4, 1.6, 0.4, 8.7, 0.9, -0.4], [6.4, 1.6, -0.1, 8.7, 0.9, 0.5],
  [6.6, 1.6, -0.3, 8.4, 0.3, 1.0], [7.8, 1.6, 0.9, 6.2, 0.4, -0.6],
])

let unclearWalk = views([
  [-2.6875, 1.25, 0.71875, -4.0, 0.59375, 0.75], [-2.6875, 1.25, 0.75, -4.0, 0.625, 0.75],
  [-2.6875, 1.25, 0.78125, -4.0, 0.59375, 0.75], [-2.65625, 1.21875, 0.71875, -4.0, 0.59375, 0.75],
  [-2.71875, 1.28125, 0.78125, -4.0, 0.59375, 0.75], [-2.71875, 1.21875, 0.75, -4.0, 0.625, 0.75],
])

let repeatShift = V(0, 0, -1.5)

let routerPort = V(0.72, 0.775, -1.3375)
let routerBack = V(0.84, 0.775, -1.5125)
let computerPort = V(-1.0, 0.86, -1.1875)
let socketPoint = V(2.3, 0.5, -1.7675)
let looseYellow = V(1.88, 0.3, -1.775)
let looseStub = V(1.95, 0.22, -1.775)

let equipmentCables = [
  Cable(
    name: "blue cable", colour: 0x1f5fd1,
    path: [
      computerPort, V(-1.0, 0.86, -1.025), V(-1.0, 0.0125, -1.025), V(0.45, 0.0125, -1.025),
      V(0.45, 0.775, -1.025), V(0.72, 0.775, -1.025), routerPort,
    ],
    ends: [
      (computerPort, V(-1.0, 0.86, -1.2), "computer"),
      (routerPort, V(0.72, 0.775, -1.35), "router"),
    ]),
  Cable(
    name: "yellow cable from the router", colour: 0xe8c11c,
    path: [
      routerBack, V(0.84, 0.775, -1.775), V(1.68, 0.775, -1.775), V(1.68, 0.3, -1.775),
      looseYellow,
    ],
    ends: [(routerBack, V(0.84, 0.775, -1.5), "router"), (looseYellow, looseYellow, nil)]),
  Cable(
    name: "yellow cable from the wall socket", colour: 0xe8c11c,
    path: [looseStub, V(2.3, 0.22, -1.775), socketPoint],
    ends: [(socketPoint, V(2.3, 0.5, -1.7875), "wall socket"), (looseStub, looseStub, nil)]),
]

let storageHome = V(1.2, 0.75, -1.55)
let storageLater = V(0.3, 0, -0.75)

func equipmentThings(storage: V) -> [Thing] {
  let walls = 0xd4d5c9
  return [
    floor("floor", -2.5, -1.9, 2.5, 1.9),
    wall("back wall", -2.5, -1.9, 2.5, -1.8, walls),
    wall("left wall", -2.5, -1.8, -2.4, 1.8, 0x829b91),
    wall("right wall", 2.4, -1.8, 2.5, 1.8, 0xa9b7b0),
    wall("front wall", -2.4, 1.8, 2.4, 1.9, walls),
    table("desk", V(-1.2, 0, -1.75), 1.4, 0.7),
    table("side table", V(0.55, 0, -1.75), 1.1, 0.6),
    thing(
      "computer", "object", box(V(-1.1, 0.75, -1.6), V(-0.9, 1.17, -1.2), 0x343a3b),
      box(V(-1.045, 0.83, -1.2), V(-0.955, 0.89, -1.194), 0x101314),
      box(V(-1.02, 1.08, -1.2), V(-0.98, 1.12, -1.194), 0x39e75f)),
    thing(
      "storage box", "object",
      box(V(0, 0, 0), V(0.2, 0.4, 0.38), 0x3a4041)
    ).moved(storage),
    thing(
      "monitor", "object", box(V(-0.72, 1.02, -1.62), V(0.02, 1.46, -1.57), 0x17252b),
      box(V(-0.7, 1.04, -1.57), V(0, 1.44, -1.562), 0x42b7ac),
      box(V(-0.4, 0.75, -1.62), V(-0.3, 1.02, -1.57), 0x303e48)),
    thing("keyboard", "object", box(V(-0.6, 0.75, -1.33), V(-0.18, 0.775, -1.15), 0xf3efe4)),
    thing(
      "router", "object", box(V(0.65, 0.75, -1.5), V(0.89, 0.8, -1.35), 0x1c1f24),
      box(V(0.66, 0.8, -1.5), V(0.68, 0.95, -1.48), 0x1c1f24),
      box(V(0.86, 0.8, -1.5), V(0.88, 0.95, -1.48), 0x1c1f24),
      box(V(0.78, 0.765, -1.35), V(0.8, 0.785, -1.345), 0x39e75f),
      box(V(0.83, 0.765, -1.35), V(0.85, 0.785, -1.345), 0x39e75f)),
    equipmentCables[0].thing,
    equipmentCables[1].thing,
    equipmentCables[2].thing,
    thing("wall socket", "object", box(V(2.24, 0.46, -1.8), V(2.36, 0.58, -1.787), 0xf4f4f0)),
    thing("cabinet", "object", box(V(1.73, 0, -1.76), V(2.1, 0.9, -1.3), 0x694631)),
    thing("adapter", "object", box(V(2.17, 0, -1.72), V(2.33, 0.09, -1.58), 0xd35400)),
    chair("chair", V(-0.75, 0, -0.75)),
    thing(
      "stool", "object", box(V(-2.4, 0.4, -0.1), V(-2.04, 0.46, 0.3), 0x6d4c41),
      box(V(-2.27, 0, 0.05), V(-2.17, 0.4, 0.15), 0x3e2723)),
    thing("printer", "object", box(V(-2.38, 0.46, -0.08), V(-2.06, 0.68, 0.28), 0xcfd2d6)),
    poster(
      "red picture", V(-1.0, 1.65, -1.8), V(-0.6, 2.05, -1.78), 0xc0392b, 0xf6f1e3,
      face: V(0, 0, 1)),
    poster(
      "green picture", V(0.25, 1.35, -1.8), V(0.85, 1.65, -1.78), 0x1e8449, 0xf5b7b1,
      face: V(0, 0, 1)),
    poster(
      "purple picture", V(1.3, 1.5, -1.8), V(1.6, 2.0, -1.78), 0x7d3c98, 0xf9e79f,
      face: V(0, 0, 1)),
    poster(
      "navy picture", V(2.38, 1.1, -0.9), V(2.4, 1.5, -0.4), 0x1a237e, 0xffcc80,
      face: V(-1, 0, 0)),
    poster(
      "left picture", V(-2.4, 1.2, -0.3), V(-2.38, 1.7, 0.4), 0xabcfe0, 0x34495e,
      face: V(1, 0, 0)),
  ]
}

let equipmentWalk = views([
  [-1.6, 1.6, 0.9, -0.6, 0.8, -1.4], [-1.0, 1.7, 1.0, -0.5, 0.8, -1.4],
  [-0.3, 1.6, 1.0, -0.3, 0.8, -1.4], [0.3, 1.7, 1.0, 0.3, 0.7, -1.4],
  [0.9, 1.6, 1.0, 0.8, 0.7, -1.5], [1.5, 1.7, 0.8, 1.0, 0.6, -1.5],
  [1.9, 1.6, 0.4, 0.8, 0.7, -1.4], [-1.9, 1.5, 0.2, -0.6, 0.7, -1.4],
  [-1.3, 1.5, -0.2, -0.9, 0.8, -1.4], [-0.9, 1.4, -0.4, -1.0, 0.9, -1.3],
  [-0.4, 1.5, -0.3, -0.9, 0.8, -1.4], [-0.2, 1.3, 0.3, -0.4, 0.3, -1.1],
  [0.1, 1.5, -0.1, 0.4, 0.2, -1.0], [0.8, 1.4, -0.3, 0.75, 0.75, -1.4],
  [1.2, 1.45, -0.4, 0.8, 0.75, -1.45], [0.4, 1.45, -0.4, 0.9, 0.75, -1.45],
  [1.3, 1.6, -0.2, 1.6, 0.3, -1.7], [2.25, 1.5, -0.3, 1.9, 0.3, -1.7],
  [2.25, 1.6, -0.5, 2.25, 0.1, -1.6], [1.9, 1.5, 0.2, 2.2, 0.3, -1.7],
  [-0.6, 1.7, 0.9, -2.2, 0.7, -0.1], [-0.4, 1.5, 0.3, -2.3, 0.8, 0.2],
  [-1.2, 1.6, 1.3, -2.3, 0.7, 0.0], [0.6, 1.8, 1.3, -0.4, 0.5, -0.8],
  [-0.8, 1.6, 0.8, 2.2, 0.7, -1.2], [0.2, 1.6, 0.5, 2.4, 0.9, -0.8],
])

let laterWalk = views([
  [-0.5, 1.6, 0.8, 0.0, 0.8, -1.4], [-0.2, 1.65, 1.0, 0.3, 0.7, -1.4],
  [0.0, 1.6, 0.8, 0.8, 0.7, -1.5], [-0.3, 1.6, 0.3, 1.2, 0.6, -1.5],
  [0.1, 1.5, 0.0, 0.4, 0.2, -0.8], [-0.1, 1.7, 0.4, 0.9, 0.5, -1.4],
  [-0.6, 1.5, 0.2, -0.3, 0.9, -1.5], [-0.3, 1.45, -0.1, -0.25, 0.9, -1.4],
  [0.2, 1.4, -0.2, 0.9, 0.75, -1.5], [-0.4, 1.7, 0.9, 1.6, 0.8, -1.3],
  [-0.2, 1.5, 0.5, 1.9, 0.6, -1.2], [0.0, 1.55, 0.6, 0.5, 0.1, -0.7],
])

let uncovered = (lo: V(-2.4, -0.05, -1.8), hi: V(-2.0, 2.6, 1.8))

func catalogue(_ name: String) -> Scene? {
  switch name {
  case "home-1":
    return Scene(
      space: "home", created: "2026-12-21T01:00:00Z", things: homeThings(), views: firstWalk,
      rooms: homeRooms, doorways: homeDoorways)
  case "home-2":
    return Scene(
      space: "home", created: "2026-12-21T02:00:00Z",
      place: Place(degrees: 37, origin: V(0.9, -0.14, -0.6)), things: homeThings(),
      views: secondWalk, rooms: homeRooms, doorways: homeDoorways)
  case "home-3":
    return Scene(
      space: "separate room", created: "2026-12-21T03:00:00Z",
      place: Place(degrees: -112, origin: V(7.2, -0.08, 0.5)), things: apartThings(),
      views: apartWalk, rooms: [("room C", V(6.0, 0, -1.4), V(8.8, 2.6, 1.4))])
  case "home-4":
    return Scene(
      space: "home", created: "2026-12-21T04:00:00Z",
      place: Place(degrees: 81, origin: V(-2.7, -0.11, 1.0)), things: homeThings(),
      views: unclearWalk, rooms: homeRooms, doorways: homeDoorways)
  case "home-5":
    return Scene(
      space: "home", created: "2026-12-28T01:00:00Z",
      place: Place(degrees: 128, origin: V(-1.4, -0.21, 0.8)), things: laterHomeThings(),
      views: returnWalk, rooms: homeRooms, doorways: homeDoorways)
  case "equipment-1":
    return Scene(
      space: "equipment room", created: "2026-12-14T00:00:00Z",
      things: equipmentThings(storage: storageHome), views: equipmentWalk,
      rooms: [("equipment room", V(-2.4, 0, -1.8), V(2.4, 2.6, 1.8))], cables: equipmentCables)
  case "equipment-2":
    return Scene(
      space: "equipment room", created: "2026-12-21T05:00:00Z",
      place: Place(degrees: -23, origin: V(0.35, -0.09, 0.7)),
      things: equipmentThings(storage: storageLater), views: laterWalk,
      rooms: [("equipment room", V(-2.4, 0, -1.8), V(2.4, 2.6, 1.8))], cables: equipmentCables)
  default:
    return nil
  }
}

struct Camera {
  let eye: V
  let right: V
  let up: V
  let back: V

  init(_ view: View) {
    eye = view.eye
    back = normalize(view.eye - view.aim)
    right = normalize(cross(V(0, 1, 0), back))
    up = cross(back, right)
  }

  func ray(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ focal: Float) -> V {
    let u = Float(x - w / 2) / focal
    let v = Float(h / 2 - y) / focal
    return right * u + up * v - back
  }

  func sees(_ point: V, _ w: Int, _ h: Int, _ focal: Float) -> Bool {
    let d = point - eye
    let z = -dot(d, back)
    guard z > 0.05 else { return false }
    let x = Float(w / 2) + focal * dot(d, right) / z
    let y = Float(h / 2) - focal * dot(d, up) / z
    return x >= 0 && y >= 0 && x <= Float(w - 1) && y <= Float(h - 1)
  }

  func pose(_ place: Place) -> [Float] {
    simd_float4x4(
      columns: (
        SIMD4(place.direction(right), 0), SIMD4(place.direction(up), 0),
        SIMD4(place.direction(back), 0), SIMD4(place.point(eye), 1)
      )
    ).packed
  }
}

func nearest(_ objects: [Cuboid], _ eye: V, _ ray: V) -> (t: Float, index: Int) {
  let inv = V(repeating: 1) / ray
  var best = Float.infinity
  var index = 0
  for (n, obj) in objects.enumerated() {
    let t = obj.hit(eye, inv)
    if t < best {
      best = t
      index = n
    }
  }
  return (best, index)
}

let imageWidth = 320
let imageHeight = 240
let imageFocal: Float = 244

struct Shot {
  var depth = [Float](repeating: 0, count: imageWidth * imageHeight / 4)
  var owner = [Int](repeating: -1, count: imageWidth * imageHeight / 4)
  var rgba = Data(count: imageWidth * imageHeight)
  var image = Data(count: imageWidth * imageHeight * 4)

  init(_ camera: Camera, _ objects: [Cuboid], _ owners: [Int]) {
    let width = imageWidth / 2
    for y in 0..<imageHeight {
      for x in 0..<imageWidth {
        let ray = camera.ray(x, y, imageWidth, imageHeight, imageFocal)
        let (t, index) = nearest(objects, camera.eye, ray)
        guard t.isFinite else { continue }
        let rgb = objects[index].shade(camera.eye + t * ray)
        let color = [UInt8(rgb.x), UInt8(rgb.y), UInt8(rgb.z), 255]
        image.replaceSubrange(4 * (y * imageWidth + x)..<4 * (y * imageWidth + x + 1), with: color)
        guard x % 2 == 0, y % 2 == 0 else { continue }
        let p = y / 2 * width + x / 2
        depth[p] = t
        owner[p] = owners[index]
        rgba.replaceSubrange(4 * p..<4 * p + 4, with: color)
      }
    }
  }
}

struct Surfaces {
  var positions: [Float] = []
  var triangles: [UInt32] = []
  var categories: [UInt8] = []
  var things: Set<Int> = []
  var welded: [SIMD4<Int32>: UInt32] = [:]

  mutating func add(_ corners: [V], _ thing: Int, _ label: UInt8, _ anchor: V, _ place: Place) {
    for corner in corners {
      let local = place.point(corner) - anchor
      let key = SIMD4<Int32>(
        Int32((corner.x * 2000).rounded()), Int32((corner.y * 2000).rounded()),
        Int32((corner.z * 2000).rounded()), Int32(thing))
      if welded[key] == nil {
        welded[key] = UInt32(positions.count / 3)
        positions += [local.x, local.y, local.z]
      }
      triangles.append(welded[key]!)
    }
    categories.append(label)
    things.insert(thing)
  }
}

let tile: Float = 1.2

func unseenRuns(_ cable: Cable, _ thing: Int, _ scene: Scene, _ objects: [Cuboid], _ owners: [Int])
  -> (length: Float, runs: [(from: V, to: V, length: Float)])
{
  let cameras = scene.views.map { Camera($0) }
  let step: Float = 0.005
  var stations: [(at: V, seen: Bool)] = []
  for (p, q) in zip(cable.path, cable.path.dropFirst()) {
    let along = abs(q - p)
    let axis = along.x > along.y && along.x > along.z ? 0 : along.y > along.z ? 1 : 2
    let count = max(1, Int((distance(p, q) / step).rounded()))
    for i in 0..<count {
      let centre = p + (q - p) * ((Float(i) + 0.5) / Float(count))
      let seen = cameras.contains { camera in
        [1, 2].contains { turn in
          [-cableHalf, cableHalf].contains { offset in
            var point = centre
            point[(axis + turn) % 3] += offset
            guard camera.sees(point, imageWidth, imageHeight, imageFocal) else { return false }
            let ray = point - camera.eye
            let (t, index) = nearest(objects, camera.eye, ray)
            return owners[index] == thing && abs(t - 1) * length(ray) <= 0.013
          }
        }
      }
      stations.append((centre, seen))
    }
  }
  var runs: [(from: V, to: V, length: Float)] = []
  var open: (from: V, length: Float)?
  var total: Float = 0
  var previous = cable.path[0]
  for station in stations {
    total += step
    if !station.seen {
      open = (open?.from ?? station.at, (open?.length ?? 0) + step)
    } else if let run = open {
      runs.append((run.from, previous, run.length))
      open = nil
    }
    previous = station.at
  }
  if let run = open { runs.append((run.from, previous, run.length)) }
  return (total, runs.filter { $0.length >= 0.02 })
}

func reconstruct(_ scene: Scene, _ objects: [Cuboid], _ owners: [Int]) -> [(V, Surfaces)] {
  let cameras = scene.views.map { Camera($0) }
  var sections: [SIMD2<Int32>: Surfaces] = [:]
  func anchor(_ key: SIMD2<Int32>) -> V {
    V((Float(key.x) + 0.5) * tile, 0, (Float(key.y) + 0.5) * tile)
  }
  func seen(_ point: V, _ normal: V) -> Bool {
    cameras.contains { camera in
      let ray = point - camera.eye
      return dot(normal, ray) < 0 && camera.sees(point, imageWidth, imageHeight, imageFocal)
        && nearest(objects, camera.eye, ray).t > 0.9999
    }
  }
  for (n, part) in objects.enumerated() {
    for axis in 0..<3 {
      for side in 0..<2 {
        let b = (axis + 1) % 3
        let c = (axis + 2) % 3
        let across = max(1, Int(((part.hi[b] - part.lo[b]) / 0.15).rounded(.up)))
        let along = max(1, Int(((part.hi[c] - part.lo[c]) / 0.15).rounded(.up)))
        var normal = V.zero
        normal[axis] = side == 0 ? -1 : 1
        func corner(_ i: Int, _ j: Int) -> V {
          var p = V.zero
          p[axis] = side == 0 ? part.lo[axis] : part.hi[axis]
          p[b] =
            i == across
            ? part.hi[b] : part.lo[b] + (part.hi[b] - part.lo[b]) * Float(i) / Float(across)
          p[c] =
            j == along
            ? part.hi[c] : part.lo[c] + (part.hi[c] - part.lo[c]) * Float(j) / Float(along)
          return p
        }
        for i in 0..<across {
          for j in 0..<along {
            let p00 = corner(i, j)
            let p10 = corner(i + 1, j)
            let p11 = corner(i + 1, j + 1)
            let p01 = corner(i, j + 1)
            for var triangle in [[p00, p10, p11], [p00, p11, p01]] {
              let middle = (triangle[0] + triangle[1] + triangle[2]) / 3
              guard seen(middle, normal) else { continue }
              if side == 0 { triangle.swapAt(1, 2) }
              let local = scene.place.point(middle)
              let key = SIMD2(
                Int32((local.x / tile).rounded(.down)), Int32((local.z / tile).rounded(.down)))
              sections[key, default: Surfaces()].add(
                triangle, owners[n], part.label, anchor(key), scene.place)
            }
          }
        }
      }
    }
  }
  return sections.keys.sorted { ($0.x, $0.y) < ($1.x, $1.y) }.map { (anchor($0), sections[$0]!) }
}

func metres(_ value: Float) -> Double { (Double(value) * 10000).rounded() / 10000 }
func metres(_ point: V) -> [Double] { [metres(point.x), metres(point.y), metres(point.z)] }

func record(_ name: String, _ scene: Scene, to url: Foundation.URL) throws -> [String: Any] {
  let output = try Recording(
    url: url,
    info: Preamble(
      source: "synthetic", device: "Kumo reference scene", created: scene.created, hz: 5))
  let objects = scene.things.flatMap(\.parts)
  let owners = scene.things.enumerated().flatMap { n, thing in thing.parts.map { _ in n } }
  let count = scene.things.count
  var pixels = [Int](repeating: 0, count: count)
  var views = [[V]](repeating: [], count: count)
  var framed = [Int](repeating: 0, count: count)
  var floorSeen = [Set<SIMD2<Int32>>](repeating: [], count: scene.rooms.count)
  var ends = scene.cables.map { $0.ends.map { _ in false } }
  var low = 0
  var repeatDepth: Float = 0
  var repeatColour = 0
  let width = imageWidth / 2
  let height = imageHeight / 2
  let focal = imageFocal / 2
  for (i, view) in scene.views.enumerated() {
    let camera = Camera(view)
    let shot = Shot(camera, objects, owners)
    var depth = shot.depth
    var confidence = Data(count: depth.count)
    var hits = [Int](repeating: 0, count: count)
    for y in 0..<height {
      for x in 0..<width {
        let p = y * width + x
        guard shot.owner[p] >= 0 else { continue }
        let n = shot.owner[p]
        let point = camera.eye + shot.depth[p] * camera.ray(x, y, width, height, focal)
        if name == "equipment-2" {
          check(
            simd_reduce_min(point - uncovered.lo) < 0 || simd_reduce_min(uncovered.hi - point) < 0,
            "The later visit reached the uncovered strip in view \(i) at \(point)")
        }
        confidence[p] = shot.depth[p] > 3.5 ? 1 : 2
        if (x + 13 * y + i) % 29 == 0 {
          confidence[p] = 0
          depth[p] *= 1.06
          low += 1
          continue
        }
        hits[n] += 1
        for (r, room) in scene.rooms.enumerated()
        where point.y < 0.005 && point.x > room.lo.x && point.x < room.hi.x && point.z > room.lo.z
          && point.z < room.hi.z
        {
          floorSeen[r].insert(
            SIMD2(Int32((point.x * 10).rounded(.down)), Int32((point.z * 10).rounded(.down))))
        }
        for (c, cable) in scene.cables.enumerated() where cable.name == scene.things[n].name {
          for (e, end) in cable.ends.enumerated() where cable.reaches(end.contact, point) {
            ends[c][e] = true
          }
        }
      }
    }
    for n in 0..<count {
      pixels[n] += hits[n]
      if hits[n] >= 6 { views[n].append(normalize(camera.eye - scene.things[n].centre)) }
      let thing = scene.things[n]
      let corners = (0..<8).map { k in
        V(
          k & 1 == 0 ? thing.lo.x : thing.hi.x, k & 2 == 0 ? thing.lo.y : thing.hi.y,
          k & 4 == 0 ? thing.lo.z : thing.hi.z)
      }
      if (corners + [thing.centre]).contains(where: {
        camera.sees($0, imageWidth, imageHeight, imageFocal)
      }) {
        framed[n] += 1
      }
    }
    if name == "home-4" {
      let twin = Shot(Camera((view.eye + repeatShift, view.aim + repeatShift)), objects, owners)
      repeatDepth = max(repeatDepth, zip(shot.depth, twin.depth).map { abs($0 - $1) }.max()!)
      repeatColour += zip(shot.image, twin.image).filter { $0 != $1 }.count
    }
    let jpg = jpeg(shot.image, imageWidth, imageHeight)
    let entry = ImageSample(
      time: Double(i) / 5, width: width, height: height, imageWidth: imageWidth,
      imageHeight: imageHeight,
      intrinsics: [imageFocal, imageFocal, Float(width), Float(height)],
      pose: camera.pose(scene.place), jpegBytes: jpg.count)
    try output.frame(
      entry, depth: depth.withUnsafeBytes { Data($0) }, confidence: confidence, rgba: shot.rgba,
      jpeg: jpg)
  }
  let sections = reconstruct(scene, objects, owners)
  var faces = [Int](repeating: 0, count: count)
  var parts = [Set<Int>](repeating: [], count: count)
  var mixed = 0
  for (s, (anchor, surface)) in sections.enumerated() {
    var pose = matrix_identity_float4x4
    pose.columns.3 = SIMD4(anchor, 1)
    try output.mesh(
      Surface(
        vertices: surface.positions.count / 3, faces: surface.categories.count, pose: pose.packed),
      positions: surface.positions.withUnsafeBytes { Data($0) },
      triangles: surface.triangles.withUnsafeBytes { Data($0) },
      categories: Data(surface.categories))
    for n in surface.things {
      parts[n].insert(s)
      faces[n] += 1
    }
    let solid = surface.things.filter { !["floor", "wall"].contains(scene.things[$0].kind) }
    if solid.count > 1 { mixed += 1 }
  }
  try output.close(reason: "Complete", skipped: 0, elapsed: Double(scene.views.count) / 5)

  let things: [[String: Any]] = scene.things.enumerated().map { n, thing in
    let spread = views[n].flatMap { a in
      views[n].map { acos(min(1, dot(a, $0))) * 180 / Float.pi }
    }.max()
    return [
      "name": thing.name, "kind": thing.kind, "min": metres(thing.lo), "max": metres(thing.hi),
      "centre": metres(thing.centre), "size": metres(thing.hi - thing.lo),
      "status": pixels[n] > 0 ? "seen" : framed[n] > 0 ? "hidden" : "outside view",
      "depthSamples": pixels[n], "views": views[n].count,
      "viewSpreadDegrees": Int((spread ?? 0).rounded()), "meshSections": parts[n].count,
    ]
  }
  let split = scene.things.indices.filter {
    !["floor", "wall"].contains(scene.things[$0].kind) && parts[$0].count > 1
  }.map { scene.things[$0].name }
  check(!split.isEmpty || name == "home-4", "No object is split across mesh sections")
  check(mixed > 0 || name == "home-4", "No mesh section mixes objects")
  let gaps = scene.cables.map { cable in
    unseenRuns(
      cable, scene.things.firstIndex { $0.name == cable.name }!, scene, objects, owners)
  }
  if name == "equipment-1" {
    check(
      ends[0].allSatisfy { $0 } && gaps[0].runs.isEmpty,
      "The blue cable must be visible from end to end: ends \(ends[0]), unseen \(gaps[0].runs)")
  }
  var truth: [String: Any] = [
    "file": "\(name).kumo", "space": scene.space, "created": scene.created,
    "frames": scene.views.count,
    "toScene": scene.place.toScene.map { metres($0) },
    "yawDegrees": Double(scene.place.degrees), "origin": metres(scene.place.origin),
    "rooms": scene.rooms.enumerated().map { r, room in
      [
        "name": room.name, "min": metres(room.lo), "max": metres(room.hi),
        "floorSeenSquareMetres": Double(floorSeen[r].count) / 100,
      ] as [String: Any]
    },
    "doorways": scene.doorways.map {
      [
        "between": $0.between, "centre": metres($0.centre), "width": metres($0.width),
        "height": metres($0.height),
      ] as [String: Any]
    },
    "things": things,
    "cables": scene.cables.enumerated().map { c, cable in
      [
        "name": cable.name,
        "ends": cable.ends.enumerated().map { e, end in
          [
            "at": metres(end.at), "connectedTo": end.joins ?? NSNull() as Any,
            "visibleInRecording": ends[c][e],
          ] as [String: Any]
        },
        "lengthMetres": metres(gaps[c].length),
        "unseenRuns": gaps[c].runs.map {
          ["from": metres($0.from), "to": metres($0.to), "lengthMetres": metres($0.length)]
            as [String: Any]
        },
      ] as [String: Any]
    },
    "mesh": ["sections": sections.count, "splitObjects": split, "mixedSections": mixed],
    "lowConfidenceSamples": low,
  ]
  if name == "home-4" {
    check(
      repeatDepth < 0.0001 && repeatColour == 0,
      "The ambiguous recording can be told apart: \(repeatDepth) m, \(repeatColour) bytes")
    var other = scene.place
    other.origin += repeatShift
    truth["indistinguishableAlternative"] = [
      "toScene": other.toScene.map { metres($0) }, "origin": metres(other.origin),
      "largestDepthDifferenceMetres": Double(repeatDepth), "differingColourBytes": repeatColour,
    ]
  }
  if name == "home-5" {
    let before = homeThings()
    let status = { (value: String) in
      things.filter {
        $0["status"] as? String == value && !["floor", "wall"].contains($0["kind"] as! String)
      }.map { $0["name"] as! String }
    }
    check(status("hidden").contains("blue block"), "The crate must hide the blue block")
    check(status("seen").contains("crate"), "The crate must be seen")
    truth["changesSince"] = [
      "recording": "home-1",
      "moved": scene.things.compactMap { thing -> [String: Any]? in
        guard let old = before.first(where: { $0.name == thing.name }),
          distance(old.centre, thing.centre) > 0.001
        else { return nil }
        return ["name": thing.name, "from": metres(old.centre), "to": metres(thing.centre)]
      },
      "gone": before.filter { old in !scene.things.contains { $0.name == old.name } }.map {
        ["name": $0.name, "from": metres($0.centre)] as [String: Any]
      },
      "new": scene.things.filter { thing in !before.contains { $0.name == thing.name } }.map {
        ["name": $0.name, "to": metres($0.centre)] as [String: Any]
      },
      "hidden": status("hidden"), "outsideView": status("outside view"),
      "closed": ["the doorway between room A and room B"],
    ]
  }
  if name == "equipment-2" {
    let changed: [[String: Any]] = scene.things.compactMap { thing in
      let before = equipmentThings(storage: storageHome).first { $0.name == thing.name }!
      guard distance(before.centre, thing.centre) > 0.001 else { return nil }
      return ["name": thing.name, "from": metres(before.centre), "to": metres(thing.centre)]
    }
    let status = { (value: String) in
      things.filter {
        $0["status"] as? String == value && !["floor", "wall"].contains($0["kind"] as! String)
      }.map { $0["name"] as! String }
    }
    check(changed.count == 1, "Exactly one object moves")
    check(
      status("hidden").contains("adapter"),
      "The adapter must be hidden: \(things.filter { $0["name"] as? String == "adapter" })")
    check(status("outside view").contains("printer"), "The printer must be outside view")
    truth["changesSince"] = [
      "recording": "equipment-1", "moved": changed, "hidden": status("hidden"),
      "outsideView": status("outside view"),
      "uncovered": ["min": metres(uncovered.lo), "max": metres(uncovered.hi)],
    ]
  }
  print(
    "Synthetic \(name) · \(output.frames) frames · \(output.meshes) mesh sections · \(output.bytes) bytes",
    to: &standardError)
  return truth
}

struct StandardError: TextOutputStream {
  func write(_ string: String) {
    FileHandle.standardError.write(Data(string.utf8))
  }
}

var standardError = StandardError()

func check(_ holds: Bool, _ message: @autoclosure () -> String) {
  guard !holds else { return }
  print(message(), to: &standardError)
  exit(1)
}

@main struct Fixture {
  static func main() throws {
    let arguments = CommandLine.arguments
    let names = "office office-walk home-1 home-2 home-3 home-4 home-5 equipment-1 equipment-2"
    guard arguments.count == 3, names.split(separator: " ").map(String.init).contains(arguments[1])
    else {
      print("Use fixture SCENE OUT.kumo, where SCENE is one of \(names).", to: &standardError)
      exit(2)
    }
    let url = Foundation.URL(fileURLWithPath: arguments[2])
    guard let scene = catalogue(arguments[1]) else {
      return try office(to: url, walk: arguments[1] == "office-walk")
    }
    let truth = try record(arguments[1], scene, to: url)
    let json = try JSONSerialization.data(withJSONObject: truth, options: [.sortedKeys])
    FileHandle.standardOutput.write(json)
  }
}
