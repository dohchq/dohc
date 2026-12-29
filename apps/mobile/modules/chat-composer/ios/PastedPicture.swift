import ImageIO
import UIKit
import UniformTypeIdentifiers

/// A picture taken from the pasteboard on the main thread, to be written as a file off it.
enum PastedPicture {
  /// Its file as the other app gave it.
  case file(Data)
  /// Only an image, from an app that gave no file.
  case image(UIImage)
  /// A picture the pasteboard names but didn't give.
  case unreadable
  /// One that would take the file data held past its limit.
  case overLimit(PictureFile.OverLimit)

  /// The most file data pastes hold until it's saved: above ten pictures, as many as the photo picker takes, each at
  /// the 10 MiB a chat's file may have.
  static let maxHeldBytes = 128 * 1024 * 1024
  /// The file data held now. Only the main thread uses it.
  private static var heldBytes = 0
  /// One paste at a time, in order, so a second one waits and only one large picture is ever decoded.
  private static let queue = DispatchQueue(label: "app.dohc.chat-composer.paste", qos: .userInitiated)
  static let folder = FileManager.default.temporaryDirectory.appendingPathComponent("dohc-paste", isDirectory: true)

  /// The pasteboard's pictures in order, or nil when it has none. Asking for its types reads nothing.
  static func read(_ pasteboard: UIPasteboard, limit: Int = maxHeldBytes) -> [PastedPicture]? {
    let readable = Set(CGImageSourceCopyTypeIdentifiers() as? [String] ?? [])
    let bare = "com.apple.uikit.image"
    var held = heldBytes
    var pictures: [PastedPicture] = []
    for (index, types) in (pasteboard.types(forItemSet: nil) ?? []).enumerated() {
      let files = types.filter { readable.contains($0) && UTType($0)?.conforms(to: .image) == true }
      // A type every reader draws comes before one, such as HEIC, that would have to be converted.
      let type = files.first { PictureFile.kept.contains($0) } ?? files.first
      guard type != nil || types.contains(bare) else { continue }
      let data = type.flatMap { pasteboard.data(forPasteboardType: $0, inItemSet: [index])?.first }
      if let data = data, !data.isEmpty {
        let total = held + data.count
        if total <= limit {
          held = total
          pictures.append(.file(data))
        } else {
          pictures.append(.overLimit(.init(unit: "bytes", actual: total, limit: limit)))
        }
      } else if types.contains(bare),
        let image = pasteboard.values(forPasteboardType: bare, inItemSet: [index])?.first as? UIImage {
        pictures.append(.image(image))
      } else {
        pictures.append(.unreadable)
      }
    }
    return pictures.isEmpty ? pasteboard.images?.map { .image($0) } : pictures
  }

  /// Saves `pictures` off the main thread, then reports back on it: their files, in order, how many couldn't be read,
  /// and the limit each of the others went over. If nothing is `wanted` by then, it deletes the files and reports
  /// nothing.
  static func save(
    _ pictures: [PastedPicture], wanted: @escaping () -> Bool,
    report: @escaping ([URL], Int, [PictureFile.OverLimit]) -> Void
  ) {
    let size = pictures.reduce(0) { total, picture in
      if case .file(let data) = picture { return total + data.count }
      return total
    }
    heldBytes += size
    queue.async {
      try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      var files: [URL] = []
      var tooLarge: [PictureFile.OverLimit] = []
      for picture in pictures {
        do {
          if let file = try autoreleasepool(invoking: picture.save) { files.append(file) }
        } catch {
          if let over = error as? PictureFile.OverLimit { tooLarge.append(over) }
        }
      }
      DispatchQueue.main.async { [files, tooLarge] in
        heldBytes -= size
        guard wanted() else {
          for file in files { try? FileManager.default.removeItem(at: file) }
          return
        }
        report(files, pictures.count - files.count - tooLarge.count, tooLarge)
      }
    }
  }

  /// Writes the picture to a new file, without where it was taken, or returns nil if it can't be read. It throws if it
  /// is over a limit. It can take a second.
  private func save() throws -> URL? {
    let made: (data: Data, type: UTType)?
    switch self {
    case .file(let data): made = try PictureFile.withoutMetadata(data) ?? PictureFile.converted(data)
    case .image(let image):
      if let pixels = image.cgImage {
        try PictureFile.checkSize(width: pixels.width, height: pixels.height, depth: pixels.bitsPerComponent)
      }
      made = image.pngData().map { ($0, .png) }
    case .unreadable: made = nil
    case .overLimit(let over): throw over
    }
    guard let made = made else { return nil }
    let id = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "").prefix(14)
    let ending = made.type == .jpeg ? "jpg" : made.type.preferredFilenameExtension ?? "png"
    let file = Self.folder.appendingPathComponent("image-\(id).\(ending)")
    do {
      try made.data.write(to: file)
      return file
    } catch {
      try? FileManager.default.removeItem(at: file)
      return nil
    }
  }
}
