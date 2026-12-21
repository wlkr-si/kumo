import SwiftUI

@main
struct KumoApp: App {
  var body: some Scene {
    WindowGroup { Instrument().preferredColorScheme(.dark) }
  }
}

struct Mark: View {
  var body: some View {
    Canvas { ctx, rect in
      let side = min(rect.width, rect.height) / 9
      for y in 0..<9 {
        for x in 0..<9 where x < 2 || (x >= 2 && abs(y - 4) + 2 <= x && x <= abs(y - 4) + 4) {
          let cell = CGRect(
            x: CGFloat(x) * side, y: CGFloat(y) * side, width: side * 0.82, height: side * 0.82)
          ctx.fill(Path(cell), with: .color(.white))
        }
      }
    }
    .frame(width: 24, height: 24)
    .accessibilityHidden(true)
  }
}

struct Instrument: View {
  @StateObject private var scanner = Scanner()
  @Environment(\.scenePhase) private var scene
  @Environment(\.openURL) private var openURL
  @State private var files = false
  private let mint = Color(red: 0.58, green: 0.99, blue: 0.84)

  var body: some View {
    ZStack {
      Color(white: 0.045).ignoresSafeArea()
      if scanner.isRunning {
        Viewfinder(sensor: scanner).ignoresSafeArea()
        LinearGradient(
          colors: [.black.opacity(0.72), .clear, .clear, .black.opacity(0.88)],
          startPoint: .top, endPoint: .bottom
        ).ignoresSafeArea().allowsHitTesting(false)
      }
      VStack(spacing: 18) {
        HStack(spacing: 10) {
          Mark()
          Text("kumo").font(.system(size: 24, weight: .semibold, design: .monospaced)).tracking(-1)
          Spacer()
          if scanner.phase == .recording {
            Text(String(format: "%02d:%02d", scanner.seconds / 60, scanner.seconds % 60))
              .font(.system(.title3, design: .monospaced)).monospacedDigit()
              .foregroundStyle(mint).frame(minHeight: 48)
          } else {
            Button {
              scanner.refresh()
              files = true
            } label: {
              Image(systemName: "folder").font(.title3).frame(width: 48, height: 48)
            }.disabled(scanner.phase == .saving).accessibilityLabel("Recordings")
          }
        }
        if scanner.isRunning { controls } else { status }
      }.padding(.horizontal, 20).padding(.bottom, 12)
    }
    .tint(.white)
    .onAppear { if scene == .active { scanner.activate() } }
    .onChange(of: scene) { _, phase in
      if phase == .active && !files {
        scanner.activate()
      } else if phase != .active {
        scanner.deactivate()
      }
    }
    .sheet(isPresented: $files, onDismiss: resume) {
      NavigationStack {
        List {
          ForEach(scanner.library, id: \.self) { url in
            ShareLink(item: url) {
              HStack {
                Text(url.deletingPathExtension().lastPathComponent).font(
                  .system(.callout, design: .monospaced))
                Spacer()
                Text(url.pathExtension).font(.system(.caption, design: .monospaced))
                  .foregroundStyle(.secondary)
                Image(systemName: "square.and.arrow.up")
              }.padding(.vertical, 8)
            }
          }
        }
        .overlay {
          if scanner.library.isEmpty {
            ContentUnavailableView("No recordings", systemImage: "square.stack.3d.down.right")
          }
        }
        .navigationTitle("Recordings")
        .toolbar { Button("Done") { files = false } }
      }.onAppear { scanner.deactivate() }
    }
  }

  private func resume() {
    if scene == .active { scanner.activate() }
  }

  private var controls: some View {
    VStack(spacing: 17) {
      HStack(spacing: 8) {
        Circle().fill(scanner.tracking ? mint : Color.orange).frame(width: 7, height: 7)
        Text(scanner.guidance).font(.system(.footnote, design: .monospaced))
      }.padding(.vertical, 9).padding(.horizontal, 13).background(
        .black.opacity(0.65), in: Capsule())
      Spacer()
      Group {
        if scanner.phase == .recording {
          Text("\(scanner.samples) frames  /  \(scanner.megabytes, specifier: "%.1f") MB")
        } else {
          switch scanner.layer {
          case .mesh: Text("Live surface mesh")
          case .depth: Text("Near · orange     Far · blue")
          case .confidence: Text("High · mint     Low · red")
          case .color: Text("Camera")
          }
        }
      }.font(.system(.footnote, design: .monospaced)).monospacedDigit().shadow(radius: 3)
      HStack(spacing: 0) {
        ForEach(Layer.allCases) { layer in
          Button {
            scanner.layer = layer
          } label: {
            Text(layer.title).font(.system(.subheadline, design: .monospaced)).minimumScaleFactor(
              0.72
            )
            .lineLimit(1).frame(maxWidth: .infinity, minHeight: 44)
            .foregroundStyle(scanner.layer == layer ? .black : .white)
            .background(scanner.layer == layer ? Color.white : Color.clear, in: Capsule())
          }
          .accessibilityAddTraits(scanner.layer == layer ? .isSelected : [])
        }
      }.padding(4).background(.black.opacity(0.68), in: Capsule())
      let recording = scanner.phase == .recording
      modes(recording)
      Button {
        if recording { scanner.finish() } else { scanner.record() }
      } label: {
        ZStack {
          Circle().stroke(.white, lineWidth: 3).frame(width: 78, height: 78)
          RoundedRectangle(cornerRadius: recording ? 7 : 34)
            .fill(recording ? Color(red: 1, green: 0.34, blue: 0.25) : mint)
            .frame(width: recording ? 32 : 66, height: recording ? 32 : 66)
            .opacity(scanner.armed ? 0.45 : 1)
            .scaleEffect(scanner.armed ? 0.86 : 1)
        }.frame(width: 90, height: 90)
          .animation(.easeOut(duration: 0.16), value: scanner.armed)
      }
      .disabled(!recording && !scanner.armed && !scanner.tracking)
      .opacity(recording || scanner.armed || scanner.tracking ? 1 : 0.45)
      .accessibilityLabel(
        recording ? "Stop and save" : scanner.armed ? "Cancel waiting to record" : "Record"
      )
      .sensoryFeedback(.impact(weight: .light), trigger: recording)
    }
  }

  private func modes(_ recording: Bool) -> some View {
    HStack(spacing: 28) {
      ForEach([CaptureMode.keyframes, .package]) { option in
        let chosen = (scanner.mode == .keyframes) == (option == .keyframes)
        Button {
          scanner.mode = option
        } label: {
          Text(option == .keyframes ? "Keyframes" : "Continuous")
            .font(.system(.footnote, design: .monospaced).weight(chosen ? .semibold : .regular))
            .foregroundStyle(chosen ? mint : .white.opacity(0.62))
            .frame(minWidth: 44, minHeight: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(recording && !chosen ? 0 : 1)
        .disabled(recording)
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityHint(
          option == .keyframes
            ? "Records depth keyframes five times a second"
            : "Records continuous video with every available sensor sample")
      }
    }
    .shadow(radius: 3)
    .animation(.easeOut(duration: 0.16), value: scanner.mode)
    .animation(.easeOut(duration: 0.16), value: recording)
  }

  private var status: some View {
    VStack(alignment: .leading, spacing: 18) {
      Spacer()
      switch scanner.phase {
      case .saved:
        Text(scanner.detail).font(.system(.footnote, design: .monospaced)).foregroundStyle(mint)
        Text(
          scanner.samples > 0
            ? "Scan saved" : scanner.mode == .keyframes ? "No depth frames" : "No video frames"
        ).font(.largeTitle.bold())
        if let url = scanner.last {
          Text(url.lastPathComponent).foregroundStyle(.secondary).font(
            .system(.footnote, design: .monospaced))
          Text("Includes camera images. AirDrop to your Mac and open in Kumo.").foregroundStyle(
            .secondary)
          ShareLink(item: url) {
            Label("Share recording", systemImage: "square.and.arrow.up").frame(maxWidth: .infinity)
          }
          .buttonStyle(.borderedProminent).tint(mint).foregroundStyle(.black).controlSize(.large)
        }
        Button("New scan") { scanner.prepare() }.buttonStyle(.bordered).controlSize(.large)
      case .unavailable:
        Text("LiDAR required").font(.largeTitle.bold())
        Text("Use a LiDAR-equipped iPhone to capture depth.").foregroundStyle(.secondary)
      case .restricted:
        Text("Camera restricted").font(.title.bold())
        Text("This iPhone’s restrictions prevent camera capture. Saved files are still available.")
          .foregroundStyle(.secondary)
      case .denied:
        Text("Camera access is off").font(.title.bold())
        Text(
          "Kumo needs the rear camera for color and depth. Kumo saves recordings in Files on this iPhone."
        ).foregroundStyle(.secondary)
        Button("Open Settings") {
          if let link = URL(string: UIApplication.openSettingsURLString) { openURL(link) }
        }.buttonStyle(.bordered)
      case .error:
        Text("Capture stopped").font(.title.bold())
        Text(scanner.detail).foregroundStyle(.secondary)
        Button("Try again") { scanner.prepare() }.buttonStyle(.bordered)
      case .saving: ProgressView("Saving geometry…")
      default: ProgressView()
      }
      Spacer()
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}
