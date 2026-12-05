import Foundation
import SafariServices

/// The web extension uses no native messaging. Safari requires a handler, so
/// this one answers any message with an empty reply.
final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
  func beginRequest(with context: NSExtensionContext) {
    let response = NSExtensionItem()
    response.userInfo = [SFExtensionMessageKey: [String: Any]()]
    context.completeRequest(returningItems: [response], completionHandler: nil)
  }
}
