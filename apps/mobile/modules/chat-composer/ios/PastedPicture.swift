import ImageIO
import UIKit
import UniformTypeIdentifiers

/// A picture taken from the pasteboard on the main thread, for `save` to write as a file on `queue`.
enum PastedPicture {
  /// Its file as the other app gave it.
  case file(Data)
  /// Only an image, from an app that gave no file iOS can read.
  case image(UIImage)

  /// One paste at a time, in order, so a second one waits and only one large picture is ever decoded.
  static let queue = DispatchQueue(label: "app.dohc.chat-composer.paste", qos: .userInitiated)

  /// The pasteboard's pictures in order, or nil when it has none. Asking for its types reads nothing.
  static func read(_ pasteboard: UIPasteboard) -> [PastedPicture]? {
    let readable = Set(CGImageSourceCopyTypeIdentifiers() as? [String] ?? [])
    var pictures: [PastedPicture] = []
    for (index, types) in (pasteboard.types(forItemSet: nil) ?? []).enumerated() {
      let files = types.filter { readable.contains($0) && UTType($0)?.conforms(to: .image) == true }
      // A type every reader draws comes before one, such as HEIC, that `save` would have to convert.
      if let type = files.first(where: { PictureFile.kept.contains($0) }) ?? files.first {
        guard let data = pasteboard.data(forPasteboardType: type, inItemSet: [index])?.first, !data.isEmpty else {
          return images(pasteboard)
        }
        pictures.append(.file(data))
      } else if types.contains("com.apple.uikit.image") {
        return images(pasteboard)
      }
    }
    return pictures.isEmpty ? images(pasteboard) : pictures
  }

  private static func images(_ pasteboard: UIPasteboard) -> [PastedPicture]? {
    pasteboard.images?.map { .image($0) }
  }

  /// Writes the picture to a new file in `folder`, without where it was taken, or returns nil. It can take a second.
  func save(in folder: URL) -> URL? {
    autoreleasepool {
      let made: (data: Data, type: UTType)?
      switch self {
      case .file(let data): made = PictureFile.withoutMetadata(data) ?? PictureFile.converted(data)
      case .image(let image): made = image.pngData().map { ($0, .png) }
      }
      guard let made = made else { return nil }
      let id = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "").prefix(14)
      let ending = made.type == .jpeg ? "jpg" : made.type.preferredFilenameExtension ?? "png"
      let file = folder.appendingPathComponent("image-\(id).\(ending)")
      do {
        try made.data.write(to: file)
        return file
      } catch {
        try? FileManager.default.removeItem(at: file)
        return nil
      }
    }
  }
}
