import ARKit
import CoreImage
import Foundation
import UIKit

func packedPixels(
  _ buffer: CVPixelBuffer, width: Int, height: Int, bytes: Int, format: OSType
) throws -> Data {
  guard CVPixelBufferGetPixelFormatType(buffer) == format, CVPixelBufferGetWidth(buffer) == width,
    CVPixelBufferGetHeight(buffer) == height,
    CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess
  else { throw CaptureFault.layout }
  defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
  guard let base = CVPixelBufferGetBaseAddress(buffer) else { throw CaptureFault.layout }
  let stride = CVPixelBufferGetBytesPerRow(buffer)
  var result = Data(capacity: width * height * bytes)
  for y in 0..<height {
    result.append(
      base.advanced(by: y * stride).assumingMemoryBound(to: UInt8.self), count: width * bytes)
  }
  return result
}

struct MeshPayload {
  let vertices: Int
  let faces: Int
  let positions: Data
  let indices: Data
  let classes: Data

  init?(_ anchor: ARMeshAnchor) throws {
    let geo = anchor.geometry
    let v = geo.vertices
    let f = geo.faces
    guard v.count > 0, f.count > 0 else { return nil }
    guard v.format == .float3, f.indexCountPerPrimitive == 3, [2, 4].contains(f.bytesPerIndex)
    else { throw CaptureFault.layout }
    var points = Data(capacity: v.count * 12)
    let base = v.buffer.contents().advanced(by: v.offset)
    for i in 0..<v.count {
      points.append(
        base.advanced(by: i * v.stride).assumingMemoryBound(to: UInt8.self), count: 12)
    }
    let ptr = f.buffer.contents()
    if f.bytesPerIndex == 4 {
      indices = Data(bytes: ptr, count: f.count * 12)
    } else {
      let p = ptr.assumingMemoryBound(to: UInt16.self)
      indices = (0..<(f.count * 3)).map { UInt32(p[$0]) }.withUnsafeBytes { Data($0) }
    }
    var labels = Data(count: f.count)
    if let c = geo.classification, c.count == f.count {
      let data = c.buffer.contents().advanced(by: c.offset).assumingMemoryBound(to: UInt8.self)
      for i in 0..<f.count { labels[i] = data[i * c.stride] }
    }
    vertices = v.count
    faces = f.count
    positions = points
    classes = labels
  }
}

extension Recording {
  func save(_ sample: ARFrame, at time: Double, context: CIContext) throws {
    guard let map = sample.sceneDepth, let confidence = map.confidenceMap else {
      throw CaptureFault.layout
    }
    if frames.isMultiple(of: 10) {
      let free = try url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
      if let available = free.volumeAvailableCapacityForImportantUsage, available < 1_000_000_000 {
        throw CaptureFault.space
      }
    }
    let w = CVPixelBufferGetWidth(map.depthMap)
    let h = CVPixelBufferGetHeight(map.depthMap)
    let depth = try packedPixels(
      map.depthMap, width: w, height: h, bytes: 4, format: kCVPixelFormatType_DepthFloat32)
    let conf = try packedPixels(
      confidence, width: w, height: h, bytes: 1, format: kCVPixelFormatType_OneComponent8)
    let image = CIImage(cvPixelBuffer: sample.capturedImage)
    let color = CGColorSpace(name: CGColorSpace.sRGB)!
    let sx = CGFloat(w) / image.extent.width
    let sy = CGFloat(h) / image.extent.height
    let small = image.transformed(by: CGAffineTransform(scaleX: sx, y: sy))
    var rgba = Data(count: w * h * 4)
    rgba.withUnsafeMutableBytes { dst in
      context.render(
        small, toBitmap: dst.baseAddress!, rowBytes: w * 4,
        bounds: CGRect(x: 0, y: 0, width: w, height: h), format: .RGBA8, colorSpace: color)
    }
    guard
      let jpeg = context.jpegRepresentation(
        of: image, colorSpace: color,
        options: [
          CIImageRepresentationOption(
            rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.92
        ])
    else { throw CaptureFault.layout }
    let k = sample.camera.intrinsics
    let calibration = [k[0][0], k[1][1], k[2][0], k[2][1]]
    let entry = ImageSample(
      time: time, width: w, height: h, imageWidth: Int(image.extent.width),
      imageHeight: Int(image.extent.height), intrinsics: calibration,
      pose: sample.camera.transform.packed,
      jpegBytes: jpeg.count)
    try frame(entry, depth: depth, confidence: conf, rgba: rgba, jpeg: jpeg)
  }

  func save(_ anchor: ARMeshAnchor) throws {
    guard let payload = try MeshPayload(anchor) else { return }
    try mesh(
      Surface(vertices: payload.vertices, faces: payload.faces, pose: anchor.transform.packed),
      positions: payload.positions, triangles: payload.indices, categories: payload.classes)
  }
}
