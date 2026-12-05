import SafariServices
import SwiftUI

/// The app exists to carry the Safari extension: it explains how to turn the
/// extension on, shows whether it is on, and says when a newer version is out.
@main
struct SessionRecorderApp: App {
  @NSApplicationDelegateAdaptor private var delegate: AppDelegate

  var body: some Scene {
    WindowGroup {
      SetupView()
        .frame(minWidth: 520, idealWidth: 560, minHeight: 520)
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

  func refresh() {
    SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: AppInfo.extensionID) { state, error in
      Task { @MainActor in
        if let state { self.state = state.isEnabled ? .on : .off }
        else { self.state = .unknown(error?.localizedDescription ?? "Safari did not answer.") }
      }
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
      HStack(spacing: 14) {
        Image(nsImage: NSApp.applicationIconImage)
          .resizable()
          .frame(width: 64, height: 64)
        VStack(alignment: .leading, spacing: 4) {
          Text("Session Recorder for Safari").font(.title2.weight(.semibold))
          Text("Record steps to reproduce a bug with screenshots, console logs and network requests.")
            .foregroundStyle(.secondary)
        }
      }

      status

      VStack(alignment: .leading, spacing: 10) {
        Step(number: 1, text: "Turn on Session Recorder in Safari Settings > Extensions.")
        Step(number: 2, text: "In the same pane, allow it on all websites, or allow single sites when Safari asks.")
        Step(number: 3, text: "Click the Session Recorder button in Safari's toolbar to open the recorder window, then press Record.")
      }

      HStack {
        Button("Open Safari Extension Settings") { model.openSafariSettings() }
          .keyboardShortcut(.defaultAction)
        Button("Check Again") { model.refresh() }
      }

      if case .available(let version, let url) = model.update {
        HStack {
          Image(systemName: "arrow.down.circle")
          Text("Version \(version) is available.")
          Button("Download") { openURL(url) }
        }
        .padding(10)
        .background(.blue.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
      }

      Spacer(minLength: 0)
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

  @ViewBuilder private var status: some View {
    HStack(spacing: 8) {
      switch model.state {
      case .checking:
        ProgressView().controlSize(.small)
        Text("Checking Safari…")
      case .on:
        Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
        Text("The extension is on in Safari.")
      case .off:
        Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange)
        Text("The extension is off. Turn it on in Safari's settings.")
      case .unknown(let reason):
        Image(systemName: "questionmark.circle").foregroundStyle(.secondary)
        Text("Couldn't read the extension's state: \(reason)")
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
