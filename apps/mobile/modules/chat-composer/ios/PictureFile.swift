import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Takes what a picture file says about itself, such as where it was taken, out of it, and leaves the picture as it is.
///
/// ImageIO's own lossless copy (`CGImageDestinationCopyImageSource`) can't do this. Asked to leave out GPS, it reports
/// success but keeps the location in a PNG or HEIC and loses a JPEG's orientation, and it copies whatever follows a
/// JPEG's picture, such as an HDR photo's second image with its own metadata. So each format here is copied part by
/// part, only the parts that draw the picture, and a file with anything unexpected in it returns nil, to be converted.
enum PictureFile {
  /// The types every reader of a chat draws. Anything else is converted.
  static let kept: Set<String> = Set([UTType.jpeg, .png, .gif, .webP].map(\.identifier))

  /// The same compressed picture without its metadata, or nil if it isn't one of the `kept` types or doesn't parse.
  static func withoutMetadata(_ data: Data) -> (data: Data, type: UTType)? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let type = (CGImageSourceGetType(source) as String?).flatMap({ UTType($0) }), kept.contains(type.identifier)
    else { return nil }
    let orientation = orientation(source, 0)
    // Only a JPEG's orientation is written back; another type that has one is rare, and is converted.
    guard type == .jpeg || orientation == 1 else { return nil }
    let bytes = [UInt8](data)
    let copy: Data?
    switch type {
    case .jpeg: copy = jpeg(bytes, orientation: UInt8(orientation))
    case .png: copy = png(bytes)
    case .gif: copy = gif(bytes)
    default: copy = webP(bytes)
    }
    return copy.map { ($0, type) }
  }

  /// The picture decoded and encoded again: as a PNG if it has transparency or was lossless, or else as a JPEG.
  static func converted(_ data: Data) -> (data: Data, type: UTType)? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    let index = CGImageSourceGetPrimaryImageIndex(source)
    guard let image = CGImageSourceCreateImageAtIndex(source, index, nil) else { return nil }
    let from = (CGImageSourceGetType(source) as String?).flatMap { UTType($0) }
    let opaque = [.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo)
    let lossless = from.map { [UTType.png, .tiff, .bmp, .gif].contains($0) } ?? false
    let type: UTType = opaque && !lossless ? .jpeg : .png
    let encoded = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(encoded, type.identifier as CFString, 1, nil) else {
      return nil
    }
    let options: [CFString: Any] = [
      kCGImagePropertyOrientation: orientation(source, index), kCGImageDestinationLossyCompressionQuality: 0.9,
    ]
    CGImageDestinationAddImage(destination, image, options as CFDictionary)
    return CGImageDestinationFinalize(destination) ? (encoded as Data, type) : nil
  }

  private static func orientation(_ source: CGImageSource, _ index: Int) -> Int {
    let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any]
    let value = properties?[kCGImagePropertyOrientation] as? Int ?? 1
    return (1...8).contains(value) ? value : 1
  }

  /// The big-endian number in the `count` bytes at `at`, which must be there.
  private static func number(_ bytes: [UInt8], _ at: Int, _ count: Int) -> Int {
    bytes[at..<at + count].reduce(0) { $0 << 8 | Int($1) }
  }

  /// The text in the `count` bytes at `at`, or in as many of them as there are.
  private static func name(_ bytes: [UInt8], _ at: Int, _ count: Int) -> String {
    String(decoding: bytes[min(at, bytes.count)..<min(at + count, bytes.count)], as: UTF8.self)
  }

  private static func jpeg(_ bytes: [UInt8], orientation: UInt8) -> Data? {
    guard bytes.starts(with: [0xff, 0xd8]) else { return nil }
    var out = Data(capacity: bytes.count)
    out += [0xff, 0xd8]
    if orientation != 1 {
      // An EXIF segment that says only the orientation.
      out += [0xff, 0xe1, 0, 34] + Array("Exif\0\0MM".utf8) + [0, 42, 0, 0, 0, 8, 0, 1]
      out += [0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]
    }
    var at = 2
    while at + 4 <= bytes.count {
      guard bytes[at] == 0xff else { return nil }
      let marker = bytes[at + 1]
      if marker == 0xff {
        at += 1
        continue
      }
      let end = at + 2 + number(bytes, at + 2, 2)
      guard (0xc0...0xfe).contains(marker), !(0xd0...0xd9).contains(marker), end >= at + 4, end <= bytes.count else {
        return nil
      }
      let draws: Bool
      switch marker {
      case 0xe0: draws = name(bytes, at + 4, 5) == "JFIF\0"
      case 0xe2: draws = name(bytes, at + 4, 12) == "ICC_PROFILE\0"
      case 0xee: draws = name(bytes, at + 4, 5) == "Adobe"
      default: draws = marker < 0xe0
      }
      if draws { out += bytes[at..<end] }
      at = end
      guard marker == 0xda else { continue }
      // The compressed picture runs to the next marker that isn't a stuffed zero or a restart.
      let start = at
      while at + 1 < bytes.count, bytes[at] != 0xff || bytes[at + 1] == 0 || (0xd0...0xd7).contains(bytes[at + 1]) {
        at += 1
      }
      guard at + 1 < bytes.count else { return nil }
      out += bytes[start..<at]
      // What follows the end is another picture or a phone's own data.
      if bytes[at + 1] == 0xd9 { return out + [0xff, 0xd9] }
    }
    return nil
  }

  private static func png(_ bytes: [UInt8]) -> Data? {
    let draws: Set<String> = [
      "IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "cICP", "mDCV", "cLLI", "sBIT", "bKGD",
      "pHYs", "acTL", "fcTL", "fdAT",
    ]
    guard bytes.count > 8 else { return nil }
    var out = Data(capacity: bytes.count)
    out += bytes[..<8]
    var at = 8
    while at + 12 <= bytes.count {
      let chunk = name(bytes, at + 4, 4)
      let end = at + 12 + number(bytes, at, 4)
      guard end <= bytes.count else { return nil }
      if draws.contains(chunk) {
        out += bytes[at..<end]
      } else if bytes[at + 4] & 0x20 == 0 {
        // A chunk the picture can't be read without, such as the one in Xcode's own PNGs.
        return nil
      }
      if chunk == "IEND" { return out }
      at = end
    }
    return nil
  }

  private static func gif(_ bytes: [UInt8]) -> Data? {
    func table(_ flags: UInt8) -> Int { flags & 0x80 == 0 ? 0 : 3 << (Int(flags & 7) + 1) }
    guard bytes.count > 13 else { return nil }
    var at = 13 + table(bytes[10])
    guard at < bytes.count else { return nil }
    var out = Data(capacity: bytes.count)
    out += bytes[..<at]
    while at < bytes.count, bytes[at] != 0x3b {
      let start = at
      var draws = true
      switch bytes[at] {
      case 0x21:
        // Timing and plain text draw. Of the applications' own blocks, only the ones that loop it or color it do.
        let label = name(bytes, at + 3, 11)
        guard at + 2 < bytes.count else { return nil }
        draws = [0xf9, 0x01].contains(bytes[at + 1])
          || (bytes[at + 1] == 0xff && ["NETSCAPE2.0", "ANIMEXTS1.0", "ICCRGBG1012"].contains(label))
        at += 2
      case 0x2c:
        guard at + 10 < bytes.count else { return nil }
        at += 11 + table(bytes[at + 9])
      default: return nil
      }
      while at < bytes.count, bytes[at] != 0 { at += 1 + Int(bytes[at]) }
      at += 1
      guard at <= bytes.count else { return nil }
      if draws { out += bytes[start..<at] }
    }
    return out + [0x3b]
  }

  private static func webP(_ bytes: [UInt8]) -> Data? {
    let draws: Set<String> = ["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]
    func size(_ at: Int) -> Int { number(Array(bytes[at..<at + 4].reversed()), 0, 4) }
    guard bytes.count > 20 else { return nil }
    let last = 8 + size(4)
    guard last <= bytes.count else { return nil }
    var chunks = Data(capacity: bytes.count)
    var at = 12
    while at + 8 <= last {
      let chunk = name(bytes, at, 4)
      let end = at + 8 + (size(at + 4) + 1) / 2 * 2
      guard end <= last else { return nil }
      if draws.contains(chunk) {
        var part = Array(bytes[at..<end])
        // The header's flags no longer promise EXIF or XMP.
        if chunk == "VP8X", part.count > 8 { part[8] &= ~0x0c }
        chunks += part
      }
      at = end
    }
    guard at == last, !chunks.isEmpty else { return nil }
    let length = UInt32(chunks.count + 4)
    return Data("RIFF".utf8) + withUnsafeBytes(of: length.littleEndian) { Data($0) } + Data("WEBP".utf8) + chunks
  }
}
