import ImageIO
import UniformTypeIdentifiers
import XCTest

// What the message box makes of pictures on the pasteboard: files that no longer say where they were taken, and that
// still look the same. scripts/add-ui-tests.rb compiles the box's own two source files into this target, so nothing
// here opens the app. Each test has a pasteboard of its own, which iOS lets it read without asking.
final class PastedPictureTests: XCTestCase {
  private let secret = "SECRETPLACE"
  private lazy var pasteboard = UIPasteboard.withUniqueName()

  override func tearDown() {
    UIPasteboard.remove(withName: pasteboard.name)
    try? FileManager.default.removeItem(at: PastedPicture.folder)
  }

  /// Noise in Display P3, so a second encoding or a lost color profile shows.
  private func picture(alpha: CGImageAlphaInfo = .noneSkipLast) throws -> CGImage {
    let context = try XCTUnwrap(CGContext(
      data: nil, width: 64, height: 48, bitsPerComponent: 8, bytesPerRow: 256,
      space: XCTUnwrap(CGColorSpace(name: CGColorSpace.displayP3)), bitmapInfo: alpha.rawValue))
    let pixels = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
    for at in 0..<(256 * 48) { pixels[at] = at % 4 == 3 ? 128 : UInt8(truncatingIfNeeded: at &* 31 % 97) }
    return try XCTUnwrap(context.makeImage())
  }

  /// A file of `type` with a place in its GPS, IPTC, comment and maker's data, as far as the type has them.
  private func tagged(_ type: UTType, orientation: Int = 1, frames: Int = 1) throws -> Data {
    let data = NSMutableData()
    let file = try XCTUnwrap(CGImageDestinationCreateWithData(data, type.identifier as CFString, frames, nil))
    let details: [CFString: Any] = [
      kCGImagePropertyOrientation: orientation,
      kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 38.7, kCGImagePropertyGPSLatitudeRef: "N"],
      kCGImagePropertyIPTCDictionary: [kCGImagePropertyIPTCCity: secret],
      kCGImagePropertyExifDictionary: [kCGImagePropertyExifUserComment: secret],
      kCGImagePropertyMakerAppleDictionary: ["17": secret],
    ]
    for _ in 0..<frames { CGImageDestinationAddImage(file, try picture(), details as CFDictionary) }
    XCTAssertTrue(CGImageDestinationFinalize(file))
    XCTAssertTrue(says(data as Data), "The \(type.identifier) should name the place to begin with")
    return data as Data
  }

  private func says(_ data: Data) -> Bool {
    data.range(of: Data(secret.utf8)) != nil || properties(data)[kCGImagePropertyGPSDictionary] != nil
  }

  private func properties(_ data: Data) -> [CFString: Any] {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return [:] }
    return CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
  }

  private func frames(_ data: Data) throws -> [Data] {
    let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
    return try (0..<CGImageSourceGetCount(source)).map {
      try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, $0, nil)?.dataProvider?.data) as Data
    }
  }

  /// Two frames of one pixel each. ImageIO can't write a WebP, so this puts one together.
  private func animatedWebP(xmp: String?) throws -> Data {
    func chunk(_ name: String, _ body: Data) -> Data {
      let size = withUnsafeBytes(of: UInt32(body.count).littleEndian) { Data($0) }
      return Data(name.utf8) + size + body + Data(count: body.count % 2)
    }
    let still = try XCTUnwrap(Data(base64Encoded: "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=="))
    let frame = chunk("ANMF", Data(count: 12) + [100, 0, 0, 0] + still.dropFirst(12))
    var body = Data("WEBP".utf8) + chunk("VP8X", Data([xmp == nil ? 0x02 : 0x06]) + Data(count: 9))
    body += chunk("ANIM", Data(count: 6)) + frame + frame
    if let xmp = xmp { body += chunk("XMP ", Data(xmp.utf8)) }
    return chunk("RIFF", body)
  }

  private typealias Pasted = (files: [(name: String, data: Data)], failed: Int, tooLarge: [PictureFile.OverLimit])

  private func pasted(limit: Int = PastedPicture.maxHeldBytes) throws -> Pasted {
    let done = expectation(description: "The pictures should be saved")
    var saved: (files: [URL], failed: Int, tooLarge: [PictureFile.OverLimit]) = ([], 0, [])
    PastedPicture.save(try XCTUnwrap(PastedPicture.read(pasteboard, limit: limit)), wanted: { true }) {
      saved = ($0, $1, $2)
      done.fulfill()
    }
    wait(for: [done], timeout: 60)
    return (try saved.files.map { ($0.pathExtension, try Data(contentsOf: $0)) }, saved.failed, saved.tooLarge)
  }

  func testAPhotoLosesItsPlaceAndKeepsItsPictureOrientationAndColors() throws {
    // Its header holds a preview, 4 pixels by 1, which in a cropped photo can show what was cropped away.
    let header = Data([0xff, 0xe0, 0, 28]) + Data("JFIF\0".utf8) + [1, 2, 1, 0, 144, 0, 144, 4, 1]
    let preview = header + Data((secret + " ").utf8)
    let photo = try tagged(.jpeg, orientation: 6)
    let jpeg = photo.prefix(2) + preview + photo.dropFirst(2)
    // As an HDR photo does, it carries a second picture after its own, with metadata of its own.
    pasteboard.items = [
      [UTType.jpeg.identifier: jpeg + jpeg],
      [UTType.heic.identifier: try tagged(.heic, orientation: 6)],
      [UTType.png.identifier: try tagged(.png)],
      [UTType.png.identifier: try tagged(.png, orientation: 6)],
    ]
    let copies = try pasted().files
    XCTAssertEqual(copies.map(\.name), ["jpg", "jpg", "png", "png"])
    for copy in copies {
      XCTAssertFalse(says(copy.data), "A pasted \(copy.name) should not say where it was taken")
      XCTAssertEqual(properties(copy.data)[kCGImagePropertyProfileName] as? String, "Display P3")
    }
    XCTAssertEqual(copies.map { properties($0.data)[kCGImagePropertyOrientation] as? Int ?? 1 }, [6, 6, 1, 6])
    XCTAssertEqual(try frames(copies[0].data), try frames(jpeg), "The JPEG should not be encoded again")
    XCTAssertEqual(properties(copies[0].data)[kCGImagePropertyDPIWidth] as? Int, 144)
    XCTAssertEqual(try frames(copies[2].data), try frames(tagged(.png)))
  }

  func testAPictureOverALimitFailsAndSaysWhatItHad() throws {
    // One bit a pixel, so it's quick to make here, but 432 MB once decoded.
    let blank = try XCTUnwrap(CGDataProvider(data: Data(count: 1500 * 9000) as CFData))
    let image = try XCTUnwrap(CGImage(
      width: 12_000, height: 9_000, bitsPerComponent: 1, bitsPerPixel: 1, bytesPerRow: 1500,
      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: [], provider: blank, decode: nil, shouldInterpolate: false,
      intent: .defaultIntent))
    let data = NSMutableData()
    let file = try XCTUnwrap(CGImageDestinationCreateWithData(data, UTType.tiff.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(file, image, nil)
    XCTAssertTrue(CGImageDestinationFinalize(file))
    pasteboard.setData(data as Data, forPasteboardType: UTType.tiff.identifier)
    let copies = try pasted()
    XCTAssertEqual(copies.files.count, 0)
    XCTAssertEqual(copies.failed, 0)
    XCTAssertEqual(copies.tooLarge, [.init(unit: "pixels", actual: 108_000_000, limit: 104_857_600)])

    // The second doesn't fit beside the first.
    let png = try tagged(.png)
    pasteboard.items = [[UTType.png.identifier: png], [UTType.png.identifier: png]]
    let limit = png.count * 2 - 1
    let some = try pasted(limit: limit)
    XCTAssertEqual(some.files.count, 1)
    XCTAssertEqual(some.tooLarge, [.init(unit: "bytes", actual: png.count * 2, limit: limit)])
  }

  func testAPasteLeavesNoFileOnceItsComposerHasGone() throws {
    let left = { try FileManager.default.contentsOfDirectory(atPath: PastedPicture.folder.path).count }
    pasteboard.setData(try tagged(.jpeg), forPasteboardType: UTType.jpeg.identifier)
    let pictures = try XCTUnwrap(PastedPicture.read(pasteboard))
    PastedPicture.save(pictures, wanted: { XCTAssertNotEqual(try? left(), 0); return false }) { _, _, _ in
      XCTFail("Nothing should hear of the pictures")
    }
    // The next paste is saved after it.
    XCTAssertEqual(try pasted().files.count, 1)
    XCTAssertEqual(try left(), 1)
  }

  func testAnAnimationKeepsItsFramesAndLosesItsPlace() throws {
    // As some writers leave it: a stray zero between blocks, and no end.
    var gif = try tagged(.gif, frames: 3).dropLast()
    gif += [0, 0x21, 0xfe, UInt8(secret.utf8.count)] + Array(secret.utf8) + [0]
    let webP = try animatedWebP(xmp: secret)
    pasteboard.items = [[UTType.gif.identifier: gif], [UTType.webP.identifier: webP]]
    let copies = try pasted().files
    XCTAssertEqual(copies.map(\.name), ["gif", "webp"])
    XCTAssertFalse(copies.contains { says($0.data) })
    XCTAssertEqual(try frames(copies[0].data), try frames(gif))
    XCTAssertEqual(try frames(copies[0].data).count, 3)
    XCTAssertEqual(copies[1].data, try animatedWebP(xmp: nil))
  }

  func testEachUnreadablePictureCountsAsAFailureAndTheRestKeepTheirOrder() throws {
    pasteboard.items = [
      [UTType.png.identifier: try tagged(.png)],
      [UTType.jpeg.identifier: Data("not a picture".utf8)],
      [UTType.jpeg.identifier: Data()],
      ["com.apple.uikit.image": UIImage(cgImage: try picture())],
      [UTType.utf8PlainText.identifier: Data("text".utf8)],
      [UTType.heic.identifier: try tagged(.heic), UTType.jpeg.identifier: try tagged(.jpeg)],
    ]
    let copies = try pasted()
    XCTAssertEqual(copies.files.map(\.name), ["png", "png", "jpg"])
    XCTAssertEqual(copies.failed, 2)
  }

  func testAnImageWithoutAFileStillPastesWithItsTransparency() throws {
    pasteboard.image = UIImage(cgImage: try picture(alpha: .premultipliedLast))
    let copy = try XCTUnwrap(try pasted().files.first)
    XCTAssertEqual(copy.name, "png")
    XCTAssertEqual(properties(copy.data)[kCGImagePropertyHasAlpha] as? Bool, true)
  }
}
