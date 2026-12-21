import ARKit
import CoreMedia
import Foundation
import QuartzCore
import VideoToolbox

enum CaptureMode: String, CaseIterable, Identifiable {
  case keyframes, package, mcap
  var id: String { rawValue }
  var format: CaptureFormat? { CaptureFormat(rawValue: rawValue) }
}

enum CaptureEnd: String {
  case complete, stopped, duration, interrupted
  case sessionError = "session error"
  case lowSpace = "low space"
  case timelineOverflow = "timeline overflow"
  var title: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
}

enum CaptureLimits {
  static let encoding = 4
  static let items = 360
  static let bytes = 48 * 1024 * 1024
  static let sensorBytes = 24 * 1024 * 1024
  static let events = 256
  static let eventBytes = 256
  static let space: Int64 = 1_000_000_000
  static let gap: UInt64 = 100_000_000
  static let run: UInt64 = 500_000_000
  static let spaceCheck: UInt64 = 1_000_000_000
  static let keyGap: UInt64 = 1_000_000_000
  static let bitsPerPixel = 0.07
}

struct TrackingLabel: Equatable {
  let state: String
  let reason: String?

  init(state: String, reason: String?) {
    self.state = state
    self.reason = reason
  }

  init(_ value: ARCamera.TrackingState) {
    switch value {
    case .normal: self.init(state: "normal", reason: nil)
    case .notAvailable: self.init(state: "notAvailable", reason: nil)
    case .limited(let cause):
      switch cause {
      case .initializing: self.init(state: "limited", reason: "initializing")
      case .excessiveMotion: self.init(state: "limited", reason: "excessiveMotion")
      case .insufficientFeatures: self.init(state: "limited", reason: "insufficientFeatures")
      case .relocalizing: self.init(state: "limited", reason: "relocalizing")
      @unknown default: self.init(state: "limited", reason: "unknown")
      }
    }
  }

  var text: String { reason.map { state + ":" + $0 } ?? state }
}

struct DropKey: Hashable {
  let stream: CaptureStream
  let reason: String
}

struct DropRun {
  let key: DropKey
  var count: Int
  var first: UInt64
  var last: UInt64
}

struct LedgerState {
  var written: [CaptureStream: Int] = [:]
  var dropped: [DropKey: Int] = [:]
  var lost: [CaptureStream: Int] = [:]
  var items = 0
  var bytes = 0
  var events = 0
  var encoding = 0
  var size = 0
  var first: UInt64?
  var last: UInt64?
  var failure: String?
  var endReason: String?

  var elapsed: Double {
    guard let first, let last, last >= first else { return 0 }
    return Double(last - first) / 1_000_000_000
  }
}

struct StreamTiming {
  var calls = 0
  var totalNs: UInt64 = 0
  var maxNs: UInt64 = 0
}

struct WriterMetrics {
  static let buckets = 10_001
  var timing: [CaptureStream: StreamTiming] = [:]
  var highItems = 0
  var highBytes = 0
  var latency = [Int](repeating: 0, count: WriterMetrics.buckets)
  var latencyCount = 0
  var latencyMaxNs: UInt64 = 0
  var forcedKeyframes = 0
  var targetBitrate = 0
  var encodedFrames = 0
  var encodedBytes = 0
  var encodedFirst: UInt64?
  var encodedLast: UInt64?

  var latencyMedianBucket: Int? {
    guard latencyCount > 0 else { return nil }
    let target = (latencyCount + 1) / 2
    var seen = 0
    for (bucket, count) in latency.enumerated() {
      seen += count
      if seen >= target { return bucket }
    }
    return Self.buckets - 1
  }

  var latencyReport: [String: Any] {
    let overflowBucket = Self.buckets - 1
    let overflow = latency[overflowBucket]
    var body: [String: Any] = [
      "samples": latencyCount, "maxMs": Double(latencyMaxNs) / 1_000_000,
      "resolutionMs": 1, "histogramLimitMs": overflowBucket, "overflowSamples": overflow,
    ]
    switch latencyMedianBucket {
    case .none:
      body["medianMs"] = NSNull()
      body["medianOverflow"] = false
    case .some(let bucket) where bucket == overflowBucket:
      body["medianMs"] = NSNull()
      body["medianOverflow"] = true
      body["medianAtLeastMs"] = overflowBucket
    case .some(let bucket):
      body["medianMs"] = bucket
      body["medianOverflow"] = false
    }
    return body
  }

  var encodedBitrate: Int? {
    guard encodedFrames > 1, let first = encodedFirst, let last = encodedLast, last > first
    else { return nil }
    let seconds =
      Double(last - first) / 1_000_000_000 * Double(encodedFrames)
      / Double(encodedFrames - 1)
    return Int(Double(encodedBytes * 8) / seconds)
  }

  var report: [String: Any] {
    let streams = Dictionary(
      uniqueKeysWithValues: CaptureStream.allCases.map { stream -> (String, Any) in
        let value = timing[stream] ?? StreamTiming()
        return (
          stream.rawValue,
          [
            "calls": value.calls, "totalMs": Double(value.totalNs) / 1_000_000,
            "maxMs": Double(value.maxNs) / 1_000_000,
          ] as [String: Any]
        )
      })
    return [
      "writer": streams,
      "queue": ["highItems": highItems, "highBytes": highBytes],
      "imageLatency": latencyReport,
      "encoder": [
        "targetBitrate": targetBitrate, "averageBitrate": encodedBitrate ?? NSNull(),
        "encodedFrames": encodedFrames, "encodedBytes": encodedBytes,
        "forcedKeyframes": forcedKeyframes,
      ] as [String: Any],
    ]
  }
}

final class Ledger {
  enum Lane { case sensor, video, event }
  private let lock = NSLock()
  private var state = LedgerState()
  private var open: [DropKey: DropRun] = [:]
  private var held: [DropKey: DropRun] = [:]
  private var awaitingKey = true
  private var forceKey = false
  private var measures = WriterMetrics()
  private var terminal: (reason: CaptureEnd, message: String)?

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  var snapshot: LedgerState { locked { state } }
  var failed: Bool { locked { state.failure != nil } }

  func seen(_ time: UInt64) {
    locked {
      if state.first == nil { state.first = time }
      state.last = time
    }
  }

  func admit(_ stream: CaptureStream, bytes: Int, lane: Lane, time: UInt64) -> Bool {
    locked {
      guard state.failure == nil else {
        state.lost[stream, default: 0] += 1
        return false
      }
      let fits =
        switch lane {
        case .event: state.events < CaptureLimits.events
        case .video:
          state.items < CaptureLimits.items && state.bytes + bytes <= CaptureLimits.bytes
        case .sensor:
          state.items < CaptureLimits.items && state.bytes + bytes <= CaptureLimits.sensorBytes
        }
      guard fits else {
        record(stream, "queue_full", time)
        return false
      }
      reserve(stream, bytes)
      return true
    }
  }

  func admitVideo(bytes: Int, key: Bool, time: UInt64) -> Bool {
    locked {
      guard state.failure == nil else {
        state.lost[.image, default: 0] += 1
        return false
      }
      if terminal != nil {
        record(.image, "timeline_overflow", time)
        return false
      }
      if awaitingKey && !key {
        record(.image, "awaiting_keyframe", time)
        return false
      }
      guard state.items < CaptureLimits.items, state.bytes + bytes <= CaptureLimits.bytes else {
        record(.image, "queue_full", time)
        awaitingKey = true
        forceKey = true
        return false
      }
      awaitingKey = false
      reserve(.image, bytes)
      return true
    }
  }

  private func reserve(_ stream: CaptureStream, _ bytes: Int) {
    state.items += 1
    state.bytes += bytes
    if stream == .events { state.events += 1 }
    measures.highItems = max(measures.highItems, state.items)
    measures.highBytes = max(measures.highBytes, state.bytes)
  }

  var metrics: WriterMetrics { locked { measures } }

  func timed(_ stream: CaptureStream, _ nanoseconds: UInt64) {
    locked {
      var value = measures.timing[stream] ?? StreamTiming()
      value.calls += 1
      value.totalNs += nanoseconds
      value.maxNs = max(value.maxNs, nanoseconds)
      measures.timing[stream] = value
    }
  }

  func latency(_ nanoseconds: UInt64) {
    locked {
      let bucket = min(Int(nanoseconds / 1_000_000), WriterMetrics.buckets - 1)
      measures.latency[bucket] += 1
      measures.latencyCount += 1
      measures.latencyMaxNs = max(measures.latencyMaxNs, nanoseconds)
    }
  }

  func encoded(bytes: Int, time: UInt64) {
    locked {
      measures.encodedFrames += 1
      measures.encodedBytes += bytes
      if measures.encodedFirst == nil { measures.encodedFirst = time }
      measures.encodedLast = time
    }
  }

  func forced() { locked { measures.forcedKeyframes += 1 } }

  func target(_ bitrate: Int) { locked { measures.targetBitrate = bitrate } }

  private func unreserve(_ stream: CaptureStream, _ bytes: Int) {
    state.items -= 1
    state.bytes -= bytes
    if stream == .events { state.events -= 1 }
  }

  func done(_ stream: CaptureStream, bytes: Int, size: Int) {
    locked {
      unreserve(stream, bytes)
      state.written[stream, default: 0] += 1
      state.size = size
    }
  }

  func lose(_ stream: CaptureStream, bytes: Int) {
    locked {
      unreserve(stream, bytes)
      state.lost[stream, default: 0] += 1
    }
  }

  func count(_ stream: CaptureStream, _ amount: Int, size: Int) {
    locked {
      state.written[stream, default: 0] += amount
      state.size = size
    }
  }

  func drop(_ stream: CaptureStream, _ reason: String, _ time: UInt64) {
    locked { record(stream, reason, time) }
  }

  func discard(_ stream: CaptureStream, bytes: Int, time: UInt64, reason: String) {
    locked {
      unreserve(stream, bytes)
      record(stream, reason, time)
      if stream == .image && terminal == nil { awaitingKey = true }
    }
  }

  func endVideo(_ reason: CaptureEnd, _ message: String) {
    locked {
      if terminal == nil { terminal = (reason, message) }
      forceKey = false
    }
  }

  var videoTerminal: CaptureEnd? { locked { terminal?.reason } }

  func ended(_ reason: CaptureEnd) { locked { state.endReason = reason.rawValue } }

  private func record(_ stream: CaptureStream, _ reason: String, _ time: UInt64) {
    if stream == .image && terminal == nil { forceKey = true }
    let key = DropKey(stream: stream, reason: reason)
    state.dropped[key, default: 0] += 1
    if var run = open[key], time <= run.last + CaptureLimits.run {
      run.count += 1
      run.last = max(run.last, time)
      open[key] = run
    } else {
      if let run = open[key] { hold(run) }
      open[key] = DropRun(key: key, count: 1, first: time, last: time)
    }
  }

  private func hold(_ run: DropRun) {
    guard var kept = held[run.key] else {
      held[run.key] = run
      return
    }
    kept.count += run.count
    kept.first = min(kept.first, run.first)
    kept.last = max(kept.last, run.last)
    held[run.key] = kept
  }

  func claim(before time: UInt64?) -> [DropRun] {
    locked {
      for (key, run) in open where time.map({ run.last + CaptureLimits.run < $0 }) ?? true {
        hold(run)
        open[key] = nil
      }
      var ready: [DropRun] = []
      for run in held.values.sorted(by: { $0.first < $1.first }) {
        if time != nil {
          guard state.failure == nil, state.events < CaptureLimits.events else { break }
          reserve(.events, CaptureLimits.eventBytes)
        }
        ready.append(run)
        held[run.key] = nil
      }
      return ready
    }
  }

  func beginEncode() -> Bool {
    locked {
      guard state.encoding < CaptureLimits.encoding else { return false }
      state.encoding += 1
      return true
    }
  }

  func endEncode() { locked { state.encoding -= 1 } }

  func takeForceKey() -> Bool {
    locked {
      defer { forceKey = false }
      return forceKey
    }
  }

  func fail(_ message: String) -> Bool {
    locked {
      guard state.failure == nil else { return false }
      state.failure = message
      return true
    }
  }
}

struct CaptureSummary {
  let url: URL
  let mode: CaptureMode
  let ledger: Ledger
  var state: LedgerState { ledger.snapshot }
}

private struct Absence {
  var first: UInt64
  var last: UInt64
  var count: Int
}

final class Engine {
  let mode: CaptureMode
  let writer: CaptureWriter
  let ledger = Ledger()
  let fps: Int
  let begin: UInt64
  var onEnd: ((CaptureEnd, String?) -> Void)?
  var onFail: ((String) -> Void)?
  private let frames: DispatchQueue
  private let output = DispatchQueue(label: "kumo.capture.output", qos: .userInitiated)
  private var encoder: VTCompressionSession?
  private var bitrate = 0
  private var running = true
  private var origin: UInt64?
  private var lastImage: UInt64?
  private var previous: UInt64 = 0
  private var latest: UInt64 = 0
  private var observed: TrackingLabel?
  private var track: TrackingLabel?
  private var missing: [CaptureStream: Absence] = [:]
  private var checked: UInt64 = 0
  private var spaceLow = false
  private var videoBlocked = true

  init(mode: CaptureMode, writer: CaptureWriter, frames: DispatchQueue, fps: Int, begin: UInt64) {
    self.mode = mode
    self.writer = writer
    self.frames = frames
    self.fps = max(1, fps)
    self.begin = begin
  }

  var summary: CaptureSummary { CaptureSummary(url: writer.url, mode: mode, ledger: ledger) }

  func ingest(_ frame: ARFrame) {
    guard running, !ledger.failed else { return }
    let time = CaptureClock.nanoseconds(frame.timestamp)
    guard time >= begin else { return }
    let camera = frame.camera
    let size = camera.imageResolution
    if origin == nil {
      origin = time
      bitrate = Self.bitrate(width: Int(size.width), height: Int(size.height), fps: fps)
      ledger.target(bitrate)
      event(
        time, "start", nil, 0,
        [
          "format": mode.rawValue, "fps": String(fps), "bitrate": String(bitrate),
          "thermal": Self.thermal(ProcessInfo.processInfo.thermalState),
        ])
    } else {
      guard time > previous else { return }
      if time - previous > CaptureLimits.gap {
        event(
          previous, "gap", .image, 0,
          ["from": String(previous), "to": String(time), "cause": "no_camera_frames"])
      }
    }
    previous = time
    latest = max(latest, time)
    ledger.seen(time)
    let label = TrackingLabel(camera.trackingState)
    if label != observed {
      if label.reason == "relocalizing", observed?.reason != "relocalizing" {
        event(time, "reset", .pose, 0, ["cause": "relocalizing"])
      } else if label.state == "notAvailable", let observed, observed.state != "notAvailable" {
        event(time, "reset", .pose, 0, ["cause": "tracking_lost"])
      }
      observed = label
    }
    if label != track {
      let sample = TrackingSample(time: time, state: label.state, reason: label.reason)
      if submit(.tracking, bytes: 96, time: time, { try $0.tracking(sample) }) { track = label }
    }
    if label.state == "notAvailable" {
      absent(.pose, time)
    } else {
      present(.pose, time)
      let transform = camera.transform
      submit(.pose, bytes: 128, time: time) {
        try $0.pose(PoseSample(time: time, transform: transform))
      }
    }
    let k = camera.intrinsics
    let calibration = CalibrationSample(
      time: time, fx: k[0][0], fy: k[1][1], cx: k[2][0], cy: k[2][1], width: Int(size.width),
      height: Int(size.height))
    submit(.calibration, bytes: 128, time: time) { try $0.calibration(calibration) }
    encode(frame.capturedImage, time: time)
    if let scene = frame.sceneDepth {
      present(.depth, time)
      copyDepth(scene.depthMap, time: time)
      if let levels = scene.confidenceMap {
        present(.confidence, time)
        copyConfidence(levels, time: time)
      } else {
        absent(.confidence, time)
      }
    } else {
      absent(.depth, time)
      absent(.confidence, time)
    }
    for run in ledger.claim(before: time) { write(run) }
  }

  func note(_ kind: String, _ detail: [String: String]) {
    let time = CaptureClock.nanoseconds(CACurrentMediaTime())
    frames.async { [self] in
      guard running else { return }
      event(time, kind, nil, 0, detail)
    }
  }

  func cancel() {
    if ledger.fail("cancelled") {
      output.async { [self] in writer.preservePartial() }
    }
    frames.async { [self] in
      running = false
      if let encoder { VTCompressionSessionInvalidate(encoder) }
      encoder = nil
    }
  }

  func stop(
    _ reason: CaptureEnd, detail: [String: String], meshes: [ARMeshAnchor],
    completion: @escaping (Result<CaptureSummary, Error>) -> Void
  ) {
    let requested = CaptureClock.nanoseconds(CACurrentMediaTime())
    frames.async { [self] in
      running = false
      let end = max(previous, latest, requested)
      for stream in missing.keys.sorted(by: { $0.rawValue < $1.rawValue }) {
        present(stream, end)
      }
      let info = detail
      let pending = encoder
      encoder = nil
      output.async { [self] in
        if let pending {
          VTCompressionSessionCompleteFrames(pending, untilPresentationTimeStamp: .invalid)
        }
        output.async { [self] in
          if let pending { VTCompressionSessionInvalidate(pending) }
          completion(
            Result {
              try close(reason, detail: info, meshes: meshes, end: end)
            })
        }
      }
    }
  }

  private func close(
    _ reason: CaptureEnd, detail: [String: String], meshes: [ARMeshAnchor], end: UInt64
  ) throws -> CaptureSummary {
    if let failure = ledger.snapshot.failure {
      throw NSError(
        domain: "kumo.capture", code: 1, userInfo: [NSLocalizedDescriptionKey: failure])
    }
    do {
      for anchor in meshes {
        let payload: MeshPayload?
        do {
          payload = try autoreleasepool(invoking: { try MeshPayload(anchor) })
        } catch CaptureFault.layout {
          ledger.drop(.mesh, "unsupported_layout", end)
          continue
        }
        guard let payload else { continue }
        let section = MeshSection(
          time: end, pose: anchor.transform, vertices: payload.vertices, faces: payload.faces,
          positions: payload.positions, indices: payload.indices, classes: payload.classes)
        try settle(.mesh, end) { try $0.mesh(section) }
      }
      if !detail.isEmpty {
        let note = CaptureEvent(
          time: end, kind: "interruption", stream: nil, count: 0, detail: detail)
        try settle(.events, end) { try $0.event(note) }
      }
      if let metrics = metricsEvent(end) {
        try settle(.events, end) { try $0.event(metrics) }
      }
      for _ in 0..<2 {
        for run in ledger.claim(before: nil) {
          let value = dropEvent(run)
          try settle(.events, end) { try $0.event(value) }
        }
      }
      let final = ledger.videoTerminal ?? reason
      try writer.finish(reason: final.rawValue, time: end)
      ledger.count(.events, 1, size: writer.bytes)
      ledger.ended(final)
      return summary
    } catch {
      _ = ledger.fail(error.localizedDescription)
      writer.preservePartial()
      throw error
    }
  }

  private func settle(
    _ stream: CaptureStream, _ time: UInt64, _ work: (CaptureWriter) throws -> Void
  ) throws {
    do {
      try call(stream) { try work(writer) }
      ledger.count(stream, 1, size: writer.bytes)
    } catch ContinuousFault.invalidSample {
      ledger.drop(stream, "writer_refused", time)
    }
  }

  private func call(_ stream: CaptureStream, _ work: () throws -> Void) rethrows {
    let start = DispatchTime.now().uptimeNanoseconds
    defer { ledger.timed(stream, DispatchTime.now().uptimeNanoseconds &- start) }
    try work()
  }

  private func metricsEvent(_ end: UInt64) -> CaptureEvent? {
    guard
      let data = try? JSONSerialization.data(
        withJSONObject: ledger.metrics.report, options: [.sortedKeys]),
      let json = String(data: data, encoding: .utf8)
    else { return nil }
    return CaptureEvent(
      time: end, kind: "metrics", stream: nil, count: 0,
      detail: ["schema": "kumo.metrics/1", "metrics": json])
  }

  private func absent(_ stream: CaptureStream, _ time: UInt64) {
    if var run = missing[stream] {
      run.last = time
      run.count += 1
      missing[stream] = run
    } else {
      missing[stream] = Absence(first: time, last: time, count: 1)
    }
  }

  private func present(_ stream: CaptureStream, _ time: UInt64) {
    guard let run = missing.removeValue(forKey: stream) else { return }
    event(
      run.first, "gap", stream, run.count,
      [
        "from": String(run.first), "to": String(run.last), "until": String(time),
        "cause": stream == .pose ? "tracking_not_available" : "not_provided",
      ])
  }

  private func event(
    _ time: UInt64, _ kind: String, _ stream: CaptureStream?, _ count: Int,
    _ detail: [String: String]
  ) {
    latest = max(latest, time)
    let value = CaptureEvent(time: time, kind: kind, stream: stream, count: count, detail: detail)
    submit(.events, bytes: CaptureLimits.eventBytes, time: time, lane: .event) {
      try $0.event(value)
    }
  }

  private func dropEvent(_ run: DropRun) -> CaptureEvent {
    CaptureEvent(
      time: run.first, kind: "drop", stream: run.key.stream, count: run.count,
      detail: ["reason": run.key.reason, "from": String(run.first), "to": String(run.last)])
  }

  private func write(_ run: DropRun) {
    let value = dropEvent(run)
    enqueue(.events, bytes: CaptureLimits.eventBytes, time: run.first) { try $0.event(value) }
  }

  @discardableResult
  private func submit(
    _ stream: CaptureStream, bytes: Int, time: UInt64, lane: Ledger.Lane = .sensor,
    _ work: @escaping (CaptureWriter) throws -> Void
  ) -> Bool {
    guard ledger.admit(stream, bytes: bytes, lane: lane, time: time) else { return false }
    enqueue(stream, bytes: bytes, time: time, work)
    return true
  }

  private func enqueue(
    _ stream: CaptureStream, bytes: Int, time: UInt64,
    _ work: @escaping (CaptureWriter) throws -> Void
  ) {
    output.async { [self] in
      guard !ledger.failed else {
        ledger.lose(stream, bytes: bytes)
        return
      }
      do {
        try call(stream) { try work(writer) }
        ledger.done(stream, bytes: bytes, size: writer.bytes)
        watchSpace(time)
      } catch ContinuousFault.invalidSample {
        ledger.discard(stream, bytes: bytes, time: time, reason: "writer_refused")
      } catch {
        ledger.lose(stream, bytes: bytes)
        fail(error)
      }
    }
  }

  private func watchSpace(_ time: UInt64) {
    guard !spaceLow, time >= checked + CaptureLimits.spaceCheck else { return }
    checked = time
    let folder = writer.url.deletingLastPathComponent()
    let values = try? folder.resourceValues(forKeys: [
      .volumeAvailableCapacityForImportantUsageKey
    ])
    guard let free = values?.volumeAvailableCapacityForImportantUsage, free < CaptureLimits.space
    else { return }
    spaceLow = true
    DispatchQueue.main.async { [weak self] in self?.onEnd?(.lowSpace, nil) }
  }

  private func fail(_ error: Error) {
    let message = error.localizedDescription
    guard ledger.fail(message) else { return }
    writer.preservePartial()
    DispatchQueue.main.async { [weak self] in self?.onFail?(message) }
  }

  private func copyDepth(_ buffer: CVPixelBuffer, time: UInt64) {
    let w = CVPixelBufferGetWidth(buffer)
    let h = CVPixelBufferGetHeight(buffer)
    let size = w * h * 4
    guard ledger.admit(.depth, bytes: size, lane: .sensor, time: time) else { return }
    guard
      let data = try? packedPixels(
        buffer, width: w, height: h, bytes: 4, format: kCVPixelFormatType_DepthFloat32)
    else {
      ledger.lose(.depth, bytes: size)
      ledger.drop(.depth, "unsupported_layout", time)
      return
    }
    enqueue(.depth, bytes: size, time: time) {
      try $0.depth(DepthSample(time: time, width: w, height: h, metres: data))
    }
  }

  private func copyConfidence(_ buffer: CVPixelBuffer, time: UInt64) {
    let w = CVPixelBufferGetWidth(buffer)
    let h = CVPixelBufferGetHeight(buffer)
    let size = w * h
    guard ledger.admit(.confidence, bytes: size, lane: .sensor, time: time) else { return }
    guard
      let data = try? packedPixels(
        buffer, width: w, height: h, bytes: 1, format: kCVPixelFormatType_OneComponent8)
    else {
      ledger.lose(.confidence, bytes: size)
      ledger.drop(.confidence, "unsupported_layout", time)
      return
    }
    enqueue(.confidence, bytes: size, time: time) {
      try $0.confidence(ConfidenceSample(time: time, width: w, height: h, levels: data))
    }
  }

  private func encode(_ image: CVPixelBuffer, time: UInt64) {
    if ledger.videoTerminal != nil {
      ledger.drop(.image, "timeline_overflow", time)
      return
    }
    if encoder == nil {
      encoder = makeEncoder(
        width: CVPixelBufferGetWidth(image), height: CVPixelBufferGetHeight(image))
    }
    guard let encoder else {
      ledger.drop(.image, "encoder_unavailable", time)
      return
    }
    guard ledger.beginEncode() else {
      ledger.drop(.image, "encoder_busy", time)
      return
    }
    let resumed = lastImage.map { time - $0 > CaptureLimits.keyGap } ?? false
    let force = ledger.takeForceKey() || resumed
    lastImage = time
    let options: CFDictionary? =
      force ? [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary : nil
    let stamp = CMTime(value: CMTimeValue(time), timescale: 1_000_000_000)
    let status = VTCompressionSessionEncodeFrame(
      encoder, imageBuffer: image, presentationTimeStamp: stamp, duration: .invalid,
      frameProperties: options, infoFlagsOut: nil
    ) { [weak self] status, flags, sample in
      self?.encoded(status, flags, sample, time)
    }
    if status != noErr {
      ledger.endEncode()
      ledger.drop(.image, "encoder_error", time)
    } else if force {
      ledger.forced()
    }
  }

  private func encoded(
    _ status: OSStatus, _ flags: VTEncodeInfoFlags, _ sample: CMSampleBuffer?, _ time: UInt64
  ) {
    ledger.endEncode()
    guard status == noErr, !flags.contains(.frameDropped), let sample else {
      ledger.drop(.image, "encoder_dropped", time)
      return
    }
    let size = CMSampleBufferGetTotalSampleSize(sample)
    ledger.encoded(bytes: size, time: time)
    let key = Self.isKeyframe(sample)
    guard ledger.admitVideo(bytes: size, key: key, time: time) else { return }
    output.async { [self] in
      guard !ledger.failed else {
        ledger.lose(.image, bytes: size)
        return
      }
      if ledger.videoTerminal != nil {
        ledger.discard(.image, bytes: size, time: time, reason: "timeline_overflow")
        return
      }
      if videoBlocked && !key {
        ledger.discard(.image, bytes: size, time: time, reason: "awaiting_keyframe")
        return
      }
      do {
        try call(.image) { try writer.video(sample, time: time) }
        let now = CaptureClock.nanoseconds(CACurrentMediaTime())
        ledger.latency(now > time ? now - time : 0)
        videoBlocked = false
        ledger.done(.image, bytes: size, size: writer.bytes)
        watchSpace(time)
      } catch ContinuousFault.invalidSample {
        videoBlocked = true
        ledger.discard(.image, bytes: size, time: time, reason: "writer_refused")
      } catch ContinuousFault.timelineOverflow(let detail) {
        let message = ContinuousFault.timelineOverflow(detail).localizedDescription
        ledger.endVideo(.timelineOverflow, message)
        ledger.discard(.image, bytes: size, time: time, reason: "timeline_overflow")
        DispatchQueue.main.async { [weak self] in self?.onEnd?(.timelineOverflow, message) }
      } catch {
        ledger.lose(.image, bytes: size)
        fail(error)
      }
    }
  }

  private func makeEncoder(width: Int, height: Int) -> VTCompressionSession? {
    var made: VTCompressionSession?
    let status = VTCompressionSessionCreate(
      allocator: nil, width: Int32(width), height: Int32(height),
      codecType: kCMVideoCodecType_H264, encoderSpecification: nil, imageBufferAttributes: nil,
      compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
      compressionSessionOut: &made)
    guard status == noErr, let made else { return nil }
    if bitrate == 0 {
      bitrate = Self.bitrate(width: width, height: height, fps: fps)
      ledger.target(bitrate)
    }
    let properties: [CFString: Any] = [
      kVTCompressionPropertyKey_RealTime: kCFBooleanTrue as Any,
      kVTCompressionPropertyKey_ProfileLevel: kVTProfileLevel_H264_High_AutoLevel,
      kVTCompressionPropertyKey_AllowFrameReordering: kCFBooleanFalse as Any,
      kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: 1.0,
      kVTCompressionPropertyKey_MaxKeyFrameInterval: fps,
      kVTCompressionPropertyKey_ExpectedFrameRate: fps,
      kVTCompressionPropertyKey_AverageBitRate: bitrate,
      kVTCompressionPropertyKey_DataRateLimits: [bitrate * 3 / 16, 1] as CFArray,
    ]
    guard VTSessionSetProperties(made, propertyDictionary: properties as CFDictionary) == noErr,
      VTCompressionSessionPrepareToEncodeFrames(made) == noErr
    else {
      VTCompressionSessionInvalidate(made)
      return nil
    }
    return made
  }

  static func bitrate(width: Int, height: Int, fps: Int) -> Int {
    let estimate = Int(Double(width * height * fps) * CaptureLimits.bitsPerPixel)
    return min(20_000_000, max(4_000_000, estimate))
  }

  static func isKeyframe(_ sample: CMSampleBuffer) -> Bool {
    guard
      let list = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[CFString: Any]], let first = list.first
    else { return true }
    return !((first[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false)
  }

  static func thermal(_ state: ProcessInfo.ThermalState) -> String {
    switch state {
    case .nominal: "nominal"
    case .fair: "fair"
    case .serious: "serious"
    case .critical: "critical"
    @unknown default: "unknown"
    }
  }
}
