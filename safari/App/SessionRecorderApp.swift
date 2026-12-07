import SafariServices
import SwiftUI

/// The app exists to carry the Safari extension. Recording happens in Safari
/// (the extension's recorder window); this app is only a setup screen: the
/// steps while the extension is off, and a short "you're set" with a way back
/// to Safari once it is on. It also says when a newer version is out.
@main
struct SessionRecorderApp: App {
  @NSApplicationDelegateAdaptor private var delegate: AppDelegate

  var body: some Scene {
    WindowGroup {
      SetupView()
        .frame(width: 480)
        // One window: links from the extension reuse it.
        .handlesExternalEvents(preferring: ["*"], allowing: ["*"])
    }
    .handlesExternalEvents(matching: ["*"])
    .windowResizability(.contentSize)
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

enum AppInfo {
  static let extensionID = Bundle.main.object(forInfoDictionaryKey: "SRExtensionBundleID") as? String
    ?? "sh.proofline.session-recorder.extension"
  static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
  static let website = URL(string: "https://proofline.sh/session-recorder-chrome-extension/")!
  static let repository = URL(string: "https://github.com/prooflinedev/session-recorder-chrome-extension")!
  static let releases = URL(string: "https://github.com/prooflinedev/session-recorder-chrome-extension/releases/latest")!
}

@MainActor
final class SetupModel: ObservableObject {
  enum State: Equatable { case checking, on, off, unknown(String) }
  @Published var state: State = .checking
  @Published var update: UpdateCheck.Result?

  private var retry: Task<Void, Never>?

  /// Ask Safari whether the extension is on. Right after the app is installed
  /// or updated, Safari hasn't registered the extension yet and answers with
  /// SFErrorDomain error 1 (no extension found): keep showing what we had and
  /// ask again, every 2 s for half a minute, before saying so.
  func refresh() {
    retry?.cancel()
    retry = Task { @MainActor in
      for attempt in 0..<15 {
        if attempt > 0 {
          try? await Task.sleep(for: .seconds(2))
          if Task.isCancelled { return }
        }
        if let enabled = await Self.readState() {
          state = enabled ? .on : .off
          return
        }
      }
      if state == .checking { state = .unknown("Safari doesn't list the extension yet.") }
    }
  }

  private static func readState() async -> Bool? {
    await withCheckedContinuation { done in
      SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: AppInfo.extensionID) { state, _ in
        done.resume(returning: state?.isEnabled)
      }
    }
  }

  /// Bring Safari forward, where recording happens, and step aside.
  func openSafariAndQuit() {
    if let safari = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Safari") {
      NSWorkspace.shared.openApplication(at: safari, configuration: NSWorkspace.OpenConfiguration()) { _, _ in
        Task { @MainActor in NSApp.terminate(nil) }
      }
    } else {
      NSApp.terminate(nil)
    }
  }

  func openSafariSettings() {
    SFSafariApplication.showPreferencesForExtension(withIdentifier: AppInfo.extensionID) { _ in
      Task { @MainActor in self.refresh() }
    }
  }

  func checkForUpdate() async {
    update = await UpdateCheck.latest(current: AppInfo.version)
  }
}

struct SetupView: View {
  @StateObject private var model = SetupModel()
  @Environment(\.openURL) private var openURL

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      if model.state == .on { ready } else { setup }

      if case .available(let version, let url) = model.update {
        HStack {
          Image(systemName: "arrow.down.circle")
          Text("Version \(version) is available.")
          Spacer()
          Button("Download") { openURL(url) }
        }
        .padding(10)
        .background(.blue.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
      }

      Divider()
      HStack {
        Text("Version \(AppInfo.version)").foregroundStyle(.secondary)
        Spacer()
        Link("Help", destination: AppInfo.website)
        Link("GitHub", destination: AppInfo.repository)
      }
      .font(.callout)
    }
    .padding(24)
    .fixedSize(horizontal: false, vertical: true)
    .onAppear { model.refresh() }
    // sessionrecorder://safari-settings, from the extension's site-access banner.
    .onOpenURL { url in
      if url.host == "safari-settings" { model.openSafariSettings() }
    }
    .task { await model.checkForUpdate() }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
      model.refresh()
    }
  }

  /// The extension is on: nothing to do here but go back to Safari.
  private var ready: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 14) {
        Image(nsImage: NSApp.applicationIconImage)
          .resizable()
          .frame(width: 56, height: 56)
        VStack(alignment: .leading, spacing: 4) {
          Text("You're set").font(.title2.weight(.semibold))
          Label {
            Text("Session Recorder is on in Safari.")
          } icon: {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
          }
          .font(.callout)
        }
      }
      Text("In Safari, click the Session Recorder button in the toolbar to open the recorder, then press Record. Your recordings are listed there.")
        .fixedSize(horizontal: false, vertical: true)
      HStack {
        Button("Open Safari") { model.openSafariAndQuit() }
          .keyboardShortcut(.defaultAction)
          .controlSize(.large)
        Spacer()
        Button("Extension Settings") { model.openSafariSettings() }
          .buttonStyle(.link)
      }
    }
  }

  /// The extension is off, or Safari hasn't answered yet: how to turn it on.
  private var setup: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 14) {
        Image(nsImage: NSApp.applicationIconImage)
          .resizable()
          .frame(width: 56, height: 56)
        VStack(alignment: .leading, spacing: 4) {
          Text("Turn on Session Recorder").font(.title2.weight(.semibold))
          Text("Record steps to reproduce a bug with screenshots, console logs and network requests.")
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      status

      VStack(alignment: .leading, spacing: 10) {
        Step(number: 1, text: "In Safari Settings > Extensions, turn on Session Recorder.")
        Step(number: 2, text: "Click Edit Websites… and allow it on all websites (or allow single sites when Safari asks).")
      }

      HStack {
        Button("Open Safari Extension Settings") { model.openSafariSettings() }
          .keyboardShortcut(.defaultAction)
        Button("Check Again") { model.refresh() }
      }
    }
  }

  @ViewBuilder private var status: some View {
    HStack(spacing: 8) {
      switch model.state {
      case .checking:
        ProgressView().controlSize(.small)
        Text("Checking Safari…")
      case .on:
        EmptyView()
      case .off:
        Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange)
        Text("The extension is off.")
      case .unknown(let reason):
        Image(systemName: "questionmark.circle").foregroundStyle(.secondary)
        Text("\(reason) If Session Recorder isn't in Safari Settings > Extensions, quit Safari and open it again.")
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .font(.callout)
  }
}

private struct Step: View {
  let number: Int
  let text: String
  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Text("\(number)")
        .font(.callout.weight(.semibold))
        .frame(width: 20, height: 20)
        .background(.quaternary, in: Circle())
      Text(text).fixedSize(horizontal: false, vertical: true)
    }
  }
}
