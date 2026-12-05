import AppKit
import Foundation
import SafariServices

/// Answers the web extension's native messages:
///   {type: "open-settings"} -> opens the app, which opens Safari's settings at
///                              this extension (website access is granted there;
///                              Safari shows no prompt for it). Replies {opened}.
/// Anything else gets an empty reply.
final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
  func beginRequest(with context: NSExtensionContext) {
    let item = context.inputItems.first as? NSExtensionItem
    let message = item?.userInfo?[SFExtensionMessageKey] as? [String: Any] ?? [:]
    var reply: [String: Any] = [:]
    if message["type"] as? String == "open-settings", let url = URL(string: "sessionrecorder://safari-settings") {
      reply = ["opened": NSWorkspace.shared.open(url)]
    }
    let response = NSExtensionItem()
    response.userInfo = [SFExtensionMessageKey: reply]
    context.completeRequest(returningItems: [response], completionHandler: nil)
  }
}
