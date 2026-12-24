import UIKit
import UniformTypeIdentifiers

/// Keeps the text or web link another app shares, and says so once it is safely on the phone. It reads nothing else,
/// knows no account, server or home, and sends nothing: dohc asks where it goes when it is next opened.
@objc(ShareViewController)
final class ShareViewController: UIViewController {
  private var started = false

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    // It appears again when something over it closes.
    if started { return }
    started = true
    Task { @MainActor in
      let words = await keep()
      let alert = UIAlertController(title: words.title, message: words.message, preferredStyle: .alert)
      alert.addAction(UIAlertAction(title: "Done", style: .default) { _ in
        self.extensionContext?.completeRequest(returningItems: nil)
      })
      present(alert, animated: true)
    }
  }

  private func keep() async -> (title: String, message: String) {
    let failed = (title: "Not kept", message: "dohc could not keep this. Try sharing it again.")
    guard let folder = SharedFolder() else { return failed }
    do {
      // Whose it is, as the person shares it. The other app can take its time to hand it over.
      let generation = try await Task.detached { try folder.generation() }.value
      let (text, title) = await shared()
      guard !text.isEmpty else {
        return ("Not kept", "dohc can take text and web links, and found none here.")
      }
      try await Task.detached { try folder.keep(text: text, title: title, for: generation) }.value
      return ("Kept", "Open dohc to add it to a home.")
    } catch SharedFolder.Refusal.signedOut {
      return ("Not kept", "Open dohc and sign in, then share this again.")
    } catch SharedFolder.Refusal.tooLong(let bytes) {
      return ("Not kept", "This is \((bytes + 1023) / 1024) KiB. dohc can take up to \(SharedFolder.maxBytes / 1024) KiB of shared text.")
    } catch SharedFolder.Refusal.full {
      // MAX_KEPT_SHARES in keptShares.ts.
      return ("Not kept", "50 shares are already waiting in dohc, the most it keeps. Open dohc and add or discard one first.")
    } catch {
      return failed
    }
  }

  /// Every text and the first web link shared, and what the other app calls them. Never a file, even a text one.
  private func shared() async -> (text: String, title: String) {
    var texts: [String] = []
    var link: String?
    var title = ""
    for case let item as NSExtensionItem in extensionContext?.inputItems ?? [] {
      for provider in item.attachments ?? []
      where !provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
        if link == nil, provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
          let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL,
          ["http", "https"].contains(url.scheme?.lowercased() ?? "")
        {
          link = url.absoluteString
        } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
          let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String
        {
          texts.append(trimmed(text))
        }
      }
      for name in [item.attributedTitle, item.attributedContentText] where title.isEmpty {
        title = trimmed(name?.string ?? "")
      }
    }
    texts.removeAll { $0.isEmpty }
    // An app that shares only text often repeats it as the title.
    if title == link || texts.contains(title) { title = "" }
    // Text with nowhere else to go, or too long for a title, is the note.
    if title.utf16.count > 240 || (texts.isEmpty && link == nil) {
      texts.insert(title, at: 0)
      title = ""
    }
    if let link, !texts.contains(where: { $0.contains(link) }) { texts.append(link) }
    return (texts.joined(separator: "\n\n"), title)
  }

  private func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
}
