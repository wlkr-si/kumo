import ARKit
import AVFoundation
import CoreImage
import SwiftUI
import UIKit

final class Scanner: NSObject, ObservableObject, ARSessionDelegate {
  enum Phase: String, Equatable {
    case idle, ready, recording, saving, saved, denied, restricted, unavailable, error
  }
  let session = ARSession()
  @Published var phase = Phase.idle {
    didSet {
      if phase != .ready { armed = false }
      if phase != oldValue { control?.changed() }
    }
  }
  @Published var armed = false
  @Published var mode = CaptureMode.keyframes
  @Published var layer = Layer.mesh
  @Published var guidance = "Aim at a textured surface"
  @Published var detail = ""
  @Published var samples = 0
  @Published var seconds = 0
  @Published var megabytes = 0.0
  @Published var last: URL?
  @Published var library: [URL] = []
  @Published var tracking = false
  @Published var lastError: String?
  var isRunning: Bool { phase == .ready || phase == .recording }
  private(set) var trackingLabel = TrackingLabel(state: "notAvailable", reason: nil)
  private(set) var engine: Engine?
  private(set) var summary: CaptureSummary?
  private(set) var control: Control?
  private(set) var limit: Int?
  private(set) var deadline: CFTimeInterval?
  private(set) var skipped = 0
  private var startedHost: CFTimeInterval = 0
  private var live: Engine?
  private let writer = DispatchQueue(label: "kumo.writer", qos: .userInitiated)
  private let frames = DispatchQueue(label: "kumo.frames", qos: .userInteractive)
  private let context = CIContext(options: [.cacheIntermediates: false])
  private var recording: Recording?
  private var started: TimeInterval = 0
  private var next: TimeInterval = 0
  private var checked: TimeInterval = 0
  private var busy = false
  private var active = false
  private var finishTask = UIBackgroundTaskIdentifier.invalid
  private let hz = 5
  var directory: URL {
    FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
  }
  var recordingName: String? {
    engine?.writer.url.lastPathComponent ?? recording?.url.lastPathComponent
  }
  var canStart: Bool {
    guard phase == .ready, let frame = session.currentFrame else { return false }
    return Self.startable(frame)
  }
  static let waiting = "Starting when tracking is steady"
  var elapsed: Double {
    guard phase == .recording || phase == .saving else { return 0 }
    return CACurrentMediaTime() - startedHost
  }

  static func startable(_ frame: ARFrame) -> Bool {
    guard case .normal = frame.camera.trackingState else { return false }
    return frame.sceneDepth?.confidenceMap != nil
  }

  override init() {
    super.init()
    session.delegateQueue = frames
    session.delegate = self
    refresh()
    control = Control(scanner: self)
  }

  func refresh() {
    let current = [recording?.url, engine?.writer.url].compactMap { $0 }
    library =
      ((try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil))
      ?? [])
      .filter { ["kumo", "kumoc", "mcap"].contains($0.pathExtension) && !current.contains($0) }
      .sorted { $0.lastPathComponent > $1.lastPathComponent }
  }

  func activate() {
    active = true
    guard !isRunning, phase != .saving, phase != .saved else { return }
    prepare()
  }

  func prepare() {
    guard active, !isRunning, phase != .saving else { return }
    guard ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth),
      ARWorldTrackingConfiguration.supportsSceneReconstruction(.mesh)
    else {
      phase = .unavailable
      return
    }
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
      let config = ARWorldTrackingConfiguration()
      config.frameSemantics = .sceneDepth
      config.sceneReconstruction =
        ARWorldTrackingConfiguration.supportsSceneReconstruction(.meshWithClassification)
        ? .meshWithClassification : .mesh
      config.worldAlignment = .gravity
      tracking = false
      guidance = "Move slowly to start tracking"
      checked = 0
      session.run(config, options: [.resetTracking, .removeExistingAnchors])
      phase = .ready
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .video) { [weak self] _ in
        DispatchQueue.main.async { self?.prepare() }
      }
    case .restricted: phase = .restricted
    default: phase = .denied
    }
  }

  func deactivate() {
    active = false
    if phase == .recording {
      engine?.note("interruption", ["cause": "app_inactive"])
      finish(.interrupted)
    }
    session.pause()
    if phase == .ready { phase = .idle }
    UIApplication.shared.isIdleTimerDisabled = false
  }

  enum StartResult { case notReady, started, failed }

  @discardableResult
  func startIfReady(_ chosen: CaptureMode? = nil, for duration: Int? = nil) -> StartResult {
    guard phase == .ready, let frame = session.currentFrame, Self.startable(frame) else {
      return .notReady
    }
    return start(chosen, for: duration, on: frame) ? .started : .failed
  }

  @discardableResult
  func start(_ chosen: CaptureMode?, for duration: Int?, on frame: ARFrame) -> Bool {
    guard phase == .ready, Self.startable(frame) else { return false }
    let selected = chosen ?? mode
    do {
      let now = ISO8601DateFormatter().string(from: Date())
      let name = now.replacingOccurrences(of: ":", with: "") + "-" + UUID().uuidString.prefix(6)
      let device = UIDevice.current.model + " / iOS " + UIDevice.current.systemVersion
      if let format = selected.format {
        let info = CaptureInfo(source: "arkit", device: device, created: now, format: format)
        let output = try makeCaptureWriter(
          format: format, directory: directory, name: String(name), info: info)
        var path = output.url
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try path.setResourceValues(flags)
        let capture = Engine(
          mode: selected, writer: output, frames: frames,
          fps: session.configuration?.videoFormat.framesPerSecond ?? 60,
          begin: CaptureClock.nanoseconds(frame.timestamp))
        capture.onEnd = { [weak self] reason, message in
          if let message { self?.lastError = message }
          self?.finish(reason)
        }
        capture.onFail = { [weak self] message in self?.fail(message) }
        engine = capture
      } else {
        var path = directory.appendingPathComponent(String(name)).appendingPathExtension("kumo")
        let info = Preamble(source: "arkit", device: device, created: now, hz: hz)
        let output = try Recording(url: path, info: info)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try path.setResourceValues(flags)
        recording = output
      }
      if let config = session.configuration {
        session.run(config, options: [.resetSceneReconstruction])
      }
      mode = selected
      limit = duration
      startedHost = CACurrentMediaTime()
      deadline = duration.map { startedHost + Double($0) }
      summary = nil
      lastError = nil
      started = frame.timestamp
      next = started
      samples = 0
      seconds = 0
      skipped = 0
      megabytes = 0
      detail = ""
      last = nil
      phase = .recording
      UIApplication.shared.isIdleTimerDisabled = true
      if let engine {
        frames.async { [self] in live = engine }
      } else {
        consume(frame)
      }
      return true
    } catch {
      fail(error.localizedDescription)
      return false
    }
  }

  func record() {
    guard phase == .ready else { return }
    if armed {
      armed = false
      guidance = tracking ? "Tracking" : "Move slowly to start tracking"
    } else if startIfReady() == .notReady {
      armed = true
      guidance = Self.waiting
    }
  }

  func pulse() {
    guard phase == .recording, let engine else { return }
    let state = engine.ledger.snapshot
    let count = state.written[.image] ?? 0
    if samples != count { samples = count }
    megabytes = Double(state.size) / 1_000_000
  }

  func consume(_ frame: ARFrame) {
    let now = frame.timestamp
    if now - checked >= 0.20 {
      checked = now
      if phase == .recording { seconds = max(0, Int(now - started)) }
      let label = TrackingLabel(frame.camera.trackingState)
      if label != trackingLabel { trackingLabel = label }
      var hint: String?
      switch frame.camera.trackingState {
      case .normal:
        if frame.sceneDepth?.confidenceMap == nil { hint = "Waiting for depth" }
      case .limited(.excessiveMotion): hint = "Slow down"
      case .limited(.insufficientFeatures): hint = "Aim at a textured surface"
      case .limited(.relocalizing): hint = "Return to the last scanned area"
      default: hint = "Move slowly to start tracking"
      }
      if tracking != (hint == nil) { tracking = hint == nil }
      let message = armed ? Self.waiting : hint ?? "Tracking"
      if guidance != message { guidance = message }
    }
    if armed, phase == .ready, Self.startable(frame) {
      start(nil, for: nil, on: frame)
      return
    }
    guard phase == .recording, let recording, now >= next else { return }
    next = now + 1.0 / Double(hz) - 0.002
    guard case .normal = frame.camera.trackingState, frame.sceneDepth?.confidenceMap != nil, !busy
    else {
      skipped += 1
      return
    }
    busy = true
    let offset = now - started
    writer.async { [context] in
      do {
        try autoreleasepool { try recording.save(frame, at: offset, context: context) }
        let count = recording.frames
        let size = Double(recording.bytes) / 1_000_000
        DispatchQueue.main.async {
          self.busy = false
          self.samples = count
          self.megabytes = size
        }
      } catch {
        recording.preservePartial()
        DispatchQueue.main.async {
          self.busy = false
          self.fail(error.localizedDescription)
        }
      }
    }
  }

  func finish(_ reason: CaptureEnd = .complete, detail extra: [String: String] = [:]) {
    guard phase == .recording else { return }
    if let engine {
      finish(engine, reason, extra)
      return
    }
    guard let recording else { return }
    deadline = nil
    phase = .saving
    UIApplication.shared.isIdleTimerDisabled = false
    finishTask = UIApplication.shared.beginBackgroundTask(withName: "Save Kumo recording") {
      [weak self] in
      self?.endTask()
    }
    let frame = session.currentFrame
    session.pause()
    let anchors = frame?.anchors.compactMap { $0 as? ARMeshAnchor } ?? []
    let elapsed = (frame?.timestamp ?? started) - started
    let missed = skipped
    let title = reason.title
    writer.async {
      do {
        for anchor in anchors {
          try autoreleasepool { try recording.save(anchor) }
        }
        try recording.close(reason: title, skipped: missed, elapsed: elapsed)
        DispatchQueue.main.async {
          self.endTask()
          self.recording = nil
          self.last = recording.url
          self.refresh()
          guard self.phase == .saving else { return }
          self.megabytes = Double(recording.bytes) / 1_000_000
          self.detail = "\(recording.frames) frames · \(recording.meshes) mesh sections"
          self.phase = .saved
        }
      } catch {
        recording.preservePartial()
        DispatchQueue.main.async { self.fail(error.localizedDescription) }
      }
    }
  }

  private func finish(_ capture: Engine, _ reason: CaptureEnd, _ extra: [String: String]) {
    phase = .saving
    UIApplication.shared.isIdleTimerDisabled = false
    finishTask = UIApplication.shared.beginBackgroundTask(withName: "Save Kumo recording") {
      [weak self] in
      self?.endTask()
    }
    deadline = nil
    let frame = session.currentFrame
    session.pause()
    let anchors = frame?.anchors.compactMap { $0 as? ARMeshAnchor } ?? []
    defer { frames.async { [self] in if live === capture { live = nil } } }
    capture.stop(reason, detail: extra, meshes: anchors) { result in
      DispatchQueue.main.async {
        guard self.engine === capture else { return }
        switch result {
        case .success(let outcome):
          self.endTask()
          self.engine = nil
          self.summary = outcome
          self.last = outcome.url
          self.refresh()
          guard self.phase == .saving else { return }
          let state = outcome.state
          let images = state.written[.image] ?? 0
          let drops = state.dropped.values.reduce(0, +)
          self.samples = images
          self.megabytes = Double(state.size) / 1_000_000
          self.detail =
            "\(images) video frames · \(state.written[.depth] ?? 0) depth · "
            + "\(state.written[.mesh] ?? 0) mesh sections · \(drops) dropped"
          self.phase = .saved
        case .failure(let error):
          self.fail(error.localizedDescription)
        }
      }
    }
  }

  private func endTask() {
    if finishTask != .invalid {
      UIApplication.shared.endBackgroundTask(finishTask)
      finishTask = .invalid
    }
  }

  func fail(_ message: String) {
    session.pause()
    if let engine {
      summary = engine.summary
      engine.cancel()
      frames.async { [self] in if live === engine { live = nil } }
    }
    engine = nil
    deadline = nil
    UIApplication.shared.isIdleTimerDisabled = false
    endTask()
    recording = nil
    refresh()
    lastError = message
    detail = message + " Earlier complete frames can be recovered from Recordings."
    phase = .error
  }

  func session(_ session: ARSession, didUpdate frame: ARFrame) {
    live?.ingest(frame)
  }

  func session(_ session: ARSession, didFailWithError error: Error) {
    let message = error.localizedDescription
    DispatchQueue.main.async {
      if self.phase == .recording {
        self.finish(.sessionError, detail: ["cause": "session_error", "error": message])
      } else if self.phase == .ready {
        self.fail(message)
      }
    }
  }

  func sessionWasInterrupted(_ session: ARSession) {
    DispatchQueue.main.async {
      if self.phase == .recording {
        self.engine?.note("interruption", ["cause": "session_interrupted"])
        self.finish(.interrupted)
      } else if self.phase == .ready {
        session.pause()
        self.phase = .idle
      }
    }
  }

  func sessionInterruptionEnded(_ session: ARSession) {
    DispatchQueue.main.async {
      if self.phase == .idle { self.prepare() }
    }
  }
}
