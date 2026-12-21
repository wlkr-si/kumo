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

@main struct Fixture {
  static func main() throws {
    let url = Foundation.URL(fileURLWithPath: CommandLine.arguments[1])
    let output = try Recording(
      url: url,
      info: Preamble(
        source: "synthetic", device: "Kumo reference office", created: "2026-12-21T00:00:00Z", hz: 5
      ))
    let objects = room()
    let w = 160
    let h = 120
    let focal: Float = 122
    for i in 0..<18 {
      let angle = Float(i) * 0.133 - 0.65
      let eye = V(2.52 * sin(angle), 1.62 + Float(i % 3) * 0.33, 2.55 * cos(angle))
      let aim = V(Float(i % 3 - 1) * 0.44, 0.8, -0.47)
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
    try output.close(reason: "Complete", skipped: 0, elapsed: 3.6)
    print(
      "Synthetic office · \(output.frames) frames · \(output.meshes) mesh sections · \(output.bytes) bytes"
    )
  }
}
