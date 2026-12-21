import ARKit
import AVFoundation
import CoreImage
import SwiftUI
import UIKit

final class Scanner: NSObject, ObservableObject, ARSessionDelegate {
  enum Phase: Equatable {
    case idle, ready, recording, saving, saved, denied, restricted, unavailable, error
  }
  let session = ARSession()
  @Published var phase = Phase.idle
  @Published var layer = Layer.mesh
  @Published var guidance = "Aim at a textured surface"
  @Published var detail = ""
  @Published var samples = 0
  @Published var seconds = 0
  @Published var megabytes = 0.0
  @Published var last: URL?
  @Published var library: [URL] = []
  @Published var tracking = false
  var isRunning: Bool { phase == .ready || phase == .recording }
  private let writer = DispatchQueue(label: "kumo.writer", qos: .userInitiated)
  private let context = CIContext(options: [.cacheIntermediates: false])
  private var recording: Recording?
  private var started: TimeInterval = 0
  private var next: TimeInterval = 0
  private var checked: TimeInterval = 0
  private var busy = false
  private var skipped = 0
  private var active = false
  private var finishTask = UIBackgroundTaskIdentifier.invalid
  private let hz = 5
  private var directory: URL {
    FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
  }

  override init() {
    super.init()
    session.delegateQueue = .main
    session.delegate = self
    refresh()
  }

  func refresh() {
    library =
      ((try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil))
      ?? [])
      .filter { $0.pathExtension == "kumo" && $0 != recording?.url }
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
    if phase == .recording { finish("Interrupted") }
    session.pause()
    if phase == .ready { phase = .idle }
    UIApplication.shared.isIdleTimerDisabled = false
  }

  func start() {
    guard phase == .ready, tracking, let frame = session.currentFrame,
      frame.sceneDepth?.confidenceMap != nil
    else { return }
    do {
      let now = ISO8601DateFormatter().string(from: Date())
      let name = now.replacingOccurrences(of: ":", with: "") + "-" + UUID().uuidString.prefix(6)
      var path = directory.appendingPathComponent(String(name)).appendingPathExtension("kumo")
      let info = Preamble(
        source: "arkit",
        device: UIDevice.current.model + " / iOS " + UIDevice.current.systemVersion, created: now,
        hz: hz)
      let output = try Recording(url: path, info: info)
      var flags = URLResourceValues()
      flags.isExcludedFromBackup = true
      try path.setResourceValues(flags)
      recording = output
      if let config = session.configuration {
        session.run(config, options: [.resetSceneReconstruction])
      }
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
      consume(frame)
    } catch { fail(error.localizedDescription) }
  }

  func consume(_ frame: ARFrame) {
    let now = frame.timestamp
    if now - checked >= 0.20 {
      checked = now
      if phase == .recording { seconds = max(0, Int(now - started)) }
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
      let message = hint ?? "Tracking"
      if guidance != message { guidance = message }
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

  func finish(_ reason: String = "Complete") {
    guard phase == .recording, let recording else { return }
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
    writer.async {
      do {
        for anchor in anchors {
          try autoreleasepool { try recording.save(anchor) }
        }
        try recording.close(reason: reason, skipped: missed, elapsed: elapsed)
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

  private func endTask() {
    if finishTask != .invalid {
      UIApplication.shared.endBackgroundTask(finishTask)
      finishTask = .invalid
    }
  }

  func fail(_ message: String) {
    session.pause()
    UIApplication.shared.isIdleTimerDisabled = false
    endTask()
    recording = nil
    refresh()
    detail = message + " Earlier complete frames can be recovered from Recordings."
    phase = .error
  }

  func session(_ session: ARSession, didFailWithError error: Error) {
    if phase == .recording {
      finish("Session error")
    } else if phase == .ready {
      fail(error.localizedDescription)
    }
  }

  func sessionWasInterrupted(_ session: ARSession) {
    if phase == .recording {
      finish("Interrupted")
    } else if phase == .ready {
      session.pause()
      phase = .idle
    }
  }

  func sessionInterruptionEnded(_ session: ARSession) {
    if phase == .idle { prepare() }
  }
}
