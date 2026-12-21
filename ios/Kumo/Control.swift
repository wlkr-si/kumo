import Foundation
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
  private let launched = Date()
  private var written = Date.distantPast
  private var timer: Timer?
  private var thermalObserver: NSObjectProtocol?
  private let disk = DispatchQueue(label: "kumo.status", qos: .utility)
  let url: URL

  init(scanner: Scanner) {
    self.scanner = scanner
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[
      0
    ]
    .appendingPathComponent("Kumo", isDirectory: true)
    try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
    url = support.appendingPathComponent("status.json")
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
    if scanner.phase == .recording, let limit = scanner.limit, scanner.elapsed >= Double(limit) {
      scanner.finish(.duration)
    }
    if Date().timeIntervalSince(written) >= 1 { publish() }
  }

  private func attempt(_ request: LaunchRequest, _ scanner: Scanner) {
    switch scanner.phase {
    case .ready where scanner.canStart:
      requestState = .started
      scanner.start(request.mode, for: request.seconds)
      if scanner.phase != .recording {
        reject(scanner.lastError ?? "Could not start the capture.", scanner)
      }
    case .denied, .restricted, .unavailable, .error:
      reject("Cannot record while the camera phase is \(scanner.phase.rawValue).", scanner)
    default:
      if Date().timeIntervalSince(launched) > Control.patience {
        reject(
          "Tracking and depth were not ready within \(Int(Control.patience)) s. "
            + "Aim at a textured, well lit surface and launch again.", scanner)
      }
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
    let state: LedgerState
    let name: String
    let format: String
    if let engine = scanner.engine {
      state = engine.ledger.snapshot
      name = engine.writer.url.lastPathComponent
      format = engine.mode.rawValue
    } else if let summary = scanner.summary {
      state = summary.state
      name = summary.url.lastPathComponent
      format = summary.url.pathExtension == "mcap" ? "mcap" : "package"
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
    let counts = Dictionary(
      uniqueKeysWithValues: CaptureStream.allCases.map { ($0.rawValue, state.written[$0] ?? 0) })
    let drops = state.dropped
      .map { ["stream": $0.key.stream.rawValue, "reason": $0.key.reason, "count": $0.value] }
      .sorted { "\($0["stream"]!)\($0["reason"]!)" < "\($1["stream"]!)\($1["reason"]!)" }
    return [
      "name": name, "format": format, "counts": counts, "drops": drops, "bytes": state.size,
      "elapsed": state.elapsed,
      "pending": ["items": state.items, "bytes": state.bytes, "encoding": state.encoding],
      "failure": orNull(state.failure),
    ] as [String: Any]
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
      "request": requestBody,
      "lastError": orNull(scanner.lastError),
      "lastRecording": orNull(scanner.last?.lastPathComponent),
      "stopNotification": Control.stopName,
    ]
    let target = url
    disk.async {
      guard
        let data = try? JSONSerialization.data(
          withJSONObject: body, options: [.prettyPrinted, .sortedKeys])
      else { return }
      try? data.write(to: target, options: .atomic)
    }
  }
}
