import CoreMedia
import Foundation
import simd

enum CaptureStream: String, CaseIterable {
  case image, pose, calibration, tracking, depth, confidence, mesh, events
}

enum CaptureFormat: String, CaseIterable {
  case package, mcap
}

enum CaptureClock {
  static func nanoseconds(_ seconds: TimeInterval) -> UInt64 {
    UInt64((max(0, seconds) * 1_000_000_000).rounded())
  }
}

struct CaptureInfo {
  let source: String
  let device: String
  let created: String
  let format: CaptureFormat
  let coordinates = "ARKit camera to world, column-major, metres, Y up, -Z forward"
}

struct PoseSample {
  let time: UInt64
  let transform: simd_float4x4
}

struct CalibrationSample {
  let time: UInt64
  let fx: Float
  let fy: Float
  let cx: Float
  let cy: Float
  let width: Int
  let height: Int
}

struct TrackingSample {
  let time: UInt64
  let state: String
  let reason: String?
}

struct DepthSample {
  let time: UInt64
  let width: Int
  let height: Int
  let metres: Data
}

struct ConfidenceSample {
  let time: UInt64
  let width: Int
  let height: Int
  let levels: Data
}

struct MeshSection {
  let time: UInt64
  let pose: simd_float4x4
  let vertices: Int
  let faces: Int
  let positions: Data
  let indices: Data
  let classes: Data
}

struct CaptureEvent {
  let time: UInt64
  let kind: String
  let stream: CaptureStream?
  let count: Int
  let detail: [String: String]
}

protocol CaptureWriter: AnyObject {
  var url: URL { get }
  var bytes: Int { get }
  func video(_ sample: CMSampleBuffer, time: UInt64) throws
  func pose(_ sample: PoseSample) throws
  func calibration(_ sample: CalibrationSample) throws
  func tracking(_ sample: TrackingSample) throws
  func depth(_ sample: DepthSample) throws
  func confidence(_ sample: ConfidenceSample) throws
  func mesh(_ section: MeshSection) throws
  func event(_ event: CaptureEvent) throws
  func finish(reason: String, time: UInt64) throws
  func preservePartial()
}
