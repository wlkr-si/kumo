import Foundation
import QuartzCore
import UIKit

struct LaunchRequest {
  let mode: CaptureMode
  let seconds: Int?

  static func parse(_ arguments: [String]) -> Result<LaunchRequest?, LaunchError> {
    func value(_ flag: String) -> String?? {
      guard let index = arguments.firstIndex(of: flag) else { return .none }
      let next = arguments.index(after: index)
      return .some(next < arguments.endIndex ? arguments[next] : nil)
    }
    let record = value("-kumo-record")
    let seconds = value("-kumo-seconds")
    guard let record else {
      return seconds == nil ? .success(nil) : .failure(.secondsWithoutRecord)
    }
    guard let name = record, let mode = CaptureMode(rawValue: name) else {
      return .failure(.unknownMode(record ?? ""))
    }
    guard let seconds else { return .success(LaunchRequest(mode: mode, seconds: nil)) }
    guard let text = seconds, let count = Int(text), (1...3600).contains(count) else {
      return .failure(.badSeconds(seconds ?? ""))
    }
    return .success(LaunchRequest(mode: mode, seconds: count))
  }
}

enum LaunchError: Error {
  case unknownMode(String)
  case badSeconds(String)
  case secondsWithoutRecord

  var message: String {
    switch self {
    case .unknownMode(let value):
      "Unknown -kumo-record value '\(value)'. Use package, mcap or keyframes."
    case .badSeconds(let value):
      "Invalid -kumo-seconds value '\(value)'. Use a whole number from 1 to 3600."
    case .secondsWithoutRecord:
      "-kumo-seconds needs -kumo-record package, mcap or keyframes."
    }
  }
}

private func orNull(_ value: Any?) -> Any { value ?? NSNull() }

final class Control {
  enum RequestState: String {
    case pending, started, finished, failed, cancelled
  }

  static let stopName = "kumo.capture.stop"
  static let patience: TimeInterval = 45
  private weak var scanner: Scanner?
  private var request: LaunchRequest?
  private var requestState: RequestState?
  private let launched = CACurrentMediaTime()
  private var written = Date.distantPast
  private var timer: Timer?
  private var thermalObserver: NSObjectProtocol?
  let status: StatusFile
  var url: URL { status.url }

  init(scanner: Scanner) {
    self.scanner = scanner
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[
      0
    ]
    .appendingPathComponent("Kumo", isDirectory: true)
    try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
    status = StatusFile(url: support.appendingPathComponent("status.json"))
    switch LaunchRequest.parse(ProcessInfo.processInfo.arguments) {
    case .success(let parsed):
      request = parsed
      requestState = parsed == nil ? nil : .pending
    case .failure(let error):
      requestState = .failed
      scanner.lastError = error.message
    }
    CFNotificationCenterAddObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque(),
      { _, observer, _, _, _ in
        guard let observer else { return }
        let control = Unmanaged<Control>.fromOpaque(observer).takeUnretainedValue()
        DispatchQueue.main.async { control.stopRequested() }
      }, Control.stopName as CFString, nil, .deliverImmediately)
    thermalObserver = NotificationCenter.default.addObserver(
      forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main
    ) { [weak self] _ in self?.thermalChanged() }
    let tick = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in self?.tick() }
    RunLoop.main.add(tick, forMode: .common)
    timer = tick
    publish()
  }

  deinit {
    timer?.invalidate()
    if let thermalObserver { NotificationCenter.default.removeObserver(thermalObserver) }
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque())
  }

  func changed() {
    if let scanner, requestState == .started, scanner.phase == .saved || scanner.phase == .error {
      requestState = scanner.phase == .saved ? .finished : .failed
    }
    publish()
  }

  func stopRequested() {
    guard let scanner else { return }
    if scanner.phase == .recording {
      scanner.finish(.stopped)
    } else if requestState == .pending {
      requestState = .cancelled
    }
    publish()
  }

  private func thermalChanged() {
    let state = Engine.thermal(ProcessInfo.processInfo.thermalState)
    scanner?.engine?.note("thermal", ["state": state])
    publish()
  }

  private func tick() {
    guard let scanner else { return }
    scanner.pulse()
    if let request, requestState == .pending { attempt(request, scanner) }
    if scanner.phase == .recording, let deadline = scanner.deadline,
      CACurrentMediaTime() >= deadline
    {
      scanner.finish(.duration)
    }
    if Date().timeIntervalSince(written) >= 1 { publish() }
  }

  private func attempt(_ request: LaunchRequest, _ scanner: Scanner) {
    if CACurrentMediaTime() - launched > Control.patience {
      reject(
        "Tracking and depth were not ready within \(Int(Control.patience)) s. "
          + "Aim at a textured, well lit surface and launch again.", scanner)
      return
    }
    switch scanner.phase {
    case .ready:
      requestState = .started
      switch scanner.startIfReady(request.mode, for: request.seconds) {
      case .notReady: requestState = .pending
      case .started: break
      case .failed: reject(scanner.lastError ?? "Could not start the capture.", scanner)
      }
    case .denied, .restricted, .unavailable, .error:
      reject("Cannot record while the camera phase is \(scanner.phase.rawValue).", scanner)
    default: break
    }
  }

  private func reject(_ message: String, _ scanner: Scanner) {
    requestState = .failed
    scanner.lastError = message
    publish()
  }

  private func freeSpace(_ folder: URL) -> Any {
    let values = try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
    return orNull(values?.volumeAvailableCapacityForImportantUsage)
  }

  private func capture(_ scanner: Scanner) -> Any {
    let summary: CaptureSummary
    if let engine = scanner.engine {
      summary = engine.summary
    } else if let last = scanner.summary {
      summary = last
    } else if scanner.mode == .keyframes,
      let name = scanner.recordingName ?? scanner.last?.lastPathComponent
    {
      return [
        "name": name, "format": "keyframes",
        "counts": ["frames": scanner.samples, "skipped": scanner.skipped],
        "megabytes": scanner.megabytes,
      ] as [String: Any]
    } else {
      return NSNull()
    }
    let state = summary.state
    let counts = Dictionary(
      uniqueKeysWithValues: CaptureStream.allCases.map { ($0.rawValue, state.written[$0] ?? 0) })
    let lost = Dictionary(
      uniqueKeysWithValues: CaptureStream.allCases.map { ($0.rawValue, state.lost[$0] ?? 0) })
    let drops = state.dropped
      .map { ["stream": $0.key.stream.rawValue, "reason": $0.key.reason, "count": $0.value] }
      .sorted { "\($0["stream"]!)\($0["reason"]!)" < "\($1["stream"]!)\($1["reason"]!)" }
    return [
      "name": summary.url.lastPathComponent, "format": summary.mode.rawValue, "counts": counts,
      "drops": drops, "lost": lost, "lostTotal": state.lost.values.reduce(0, +),
      "unwritten": state.items, "bytes": state.size, "evidenceSeconds": state.elapsed,
      "pending": ["items": state.items, "bytes": state.bytes, "encoding": state.encoding],
      "failure": orNull(state.failure), "endReason": orNull(state.endReason),
    ] as [String: Any]
  }

  private func metrics(_ scanner: Scanner) -> Any {
    if let engine = scanner.engine { return engine.ledger.metrics.report }
    if let summary = scanner.summary { return summary.ledger.metrics.report }
    return NSNull()
  }

  func publish() {
    guard let scanner else { return }
    written = Date()
    let info = Bundle.main.infoDictionary
    let version = (info?["CFBundleShortVersionString"] as? String) ?? "unknown"
    let build = (info?["CFBundleVersion"] as? String) ?? "unknown"
    let label = scanner.trackingLabel
    var requestBody: Any = NSNull()
    if let request {
      requestBody =
        [
          "mode": request.mode.rawValue, "seconds": orNull(request.seconds),
          "state": orNull(requestState?.rawValue),
        ] as [String: Any]
    } else if let requestState {
      requestBody = ["state": requestState.rawValue]
    }
    let body: [String: Any] = [
      "schema": "kumo.status/1",
      "updated": ISO8601DateFormatter().string(from: written),
      "app": "\(version) (\(build))",
      "phase": scanner.phase.rawValue,
      "mode": scanner.mode.rawValue,
      "elapsed": scanner.elapsed,
      "limit": orNull(scanner.limit),
      "tracking": ["state": label.state, "reason": orNull(label.reason)],
      "ready": scanner.canStart,
      "thermal": Engine.thermal(ProcessInfo.processInfo.thermalState),
      "freeBytes": freeSpace(scanner.directory),
      "capture": capture(scanner),
      "metrics": metrics(scanner),
      "request": requestBody,
      "lastError": orNull(scanner.lastError),
      "lastRecording": orNull(scanner.last?.lastPathComponent),
      "stopNotification": Control.stopName,
    ]
    guard
      let data = try? JSONSerialization.data(
        withJSONObject: body, options: [.prettyPrinted, .sortedKeys])
    else { return }
    status.store(data)
  }
}

final class StatusFile {
  let url: URL
  let queue = DispatchQueue(label: "kumo.status", qos: .utility)
  private let lock = NSLock()
  private var latest: Data?
  private var scheduled = false

  init(url: URL) { self.url = url }

  func store(_ data: Data) {
    lock.lock()
    latest = data
    let start = !scheduled
    scheduled = true
    lock.unlock()
    guard start else { return }
    queue.async { [self] in drain() }
  }

  private func drain() {
    while true {
      lock.lock()
      guard let data = latest else {
        scheduled = false
        lock.unlock()
        return
      }
      latest = nil
      lock.unlock()
      try? data.write(to: url, options: .atomic)
    }
  }
}
