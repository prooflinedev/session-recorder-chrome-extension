import Foundation

/// Asks GitHub for the latest release. The app is downloaded from the
/// Proofline website, not the App Store, so nothing updates it automatically.
enum UpdateCheck {
  enum Result: Equatable {
    case upToDate
    case available(version: String, url: URL)
  }

  static let api = URL(string: "https://api.github.com/repos/prooflinedev/session-recorder-chrome-extension/releases/latest")!

  static func latest(current: String, session: URLSession = .shared) async -> Result? {
    var request = URLRequest(url: api, timeoutInterval: 10)
    request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
    guard let (data, response) = try? await session.data(for: request),
          (response as? HTTPURLResponse)?.statusCode == 200,
          let release = try? JSONDecoder().decode(Release.self, from: data)
    else { return nil }
    return result(current: current, release: release)
  }

  struct Release: Decodable {
    struct Asset: Decodable {
      let name: String
      let browser_download_url: URL
    }
    let tag_name: String
    let html_url: URL
    let assets: [Asset]
  }

  /// The DMG asset if the release has one, else the release page.
  static func result(current: String, release: Release) -> Result {
    let version = release.tag_name.hasPrefix("v") ? String(release.tag_name.dropFirst()) : release.tag_name
    guard isNewer(version, than: current) else { return .upToDate }
    let dmg = release.assets.first { $0.name.hasSuffix(".dmg") }?.browser_download_url
    return .available(version: version, url: dmg ?? release.html_url)
  }

  /// Compares dotted numeric versions ("0.10.0" > "0.9.3").
  static func isNewer(_ a: String, than b: String) -> Bool {
    let pa = a.split(separator: ".").map { Int($0) ?? 0 }
    let pb = b.split(separator: ".").map { Int($0) ?? 0 }
    for i in 0..<max(pa.count, pb.count) {
      let x = i < pa.count ? pa[i] : 0, y = i < pb.count ? pb[i] : 0
      if x != y { return x > y }
    }
    return false
  }
}
