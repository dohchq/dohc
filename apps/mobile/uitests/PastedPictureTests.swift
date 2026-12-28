import ImageIO
import UniformTypeIdentifiers
import XCTest

// What the message box makes of pictures on the pasteboard: files that no longer say where they were taken, and that
// still look the same. scripts/add-ui-tests.rb compiles the box's own two source files into this target, so nothing
// here opens the app. Each test has a pasteboard of its own, which iOS lets it read without asking.
final class PastedPictureTests: XCTestCase {
  private let secret = "SECRETPLACE"
  private lazy var pasteboard = UIPasteboard.withUniqueName()
  private lazy var folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

  override func setUpWithError() throws {
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    UIPasteboard.remove(withName: pasteboard.name)
    try FileManager.default.removeItem(at: folder)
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

  private func pasted() throws -> [(name: String, data: Data)?] {
    try XCTUnwrap(PastedPicture.read(pasteboard)).map { picture in
      try picture.save(in: folder).map { ($0.pathExtension, try Data(contentsOf: $0)) }
    }
  }

  func testAPhotoLosesItsPlaceAndKeepsItsPictureOrientationAndColors() throws {
    let jpeg = try tagged(.jpeg, orientation: 6)
    // As an HDR photo does, it carries a second picture after its own, with metadata of its own.
    pasteboard.items = [
      [UTType.jpeg.identifier: jpeg + jpeg],
      [UTType.heic.identifier: try tagged(.heic, orientation: 6)],
      [UTType.png.identifier: try tagged(.png)],
      [UTType.png.identifier: try tagged(.png, orientation: 6)],
    ]
    let copies = try pasted().map { try XCTUnwrap($0) }
    XCTAssertEqual(copies.map(\.name), ["jpg", "jpg", "png", "png"])
    for copy in copies {
      XCTAssertFalse(says(copy.data), "A pasted \(copy.name) should not say where it was taken")
      XCTAssertEqual(properties(copy.data)[kCGImagePropertyProfileName] as? String, "Display P3")
    }
    XCTAssertEqual(copies.map { properties($0.data)[kCGImagePropertyOrientation] as? Int ?? 1 }, [6, 6, 1, 6])
    XCTAssertEqual(try frames(copies[0].data), try frames(jpeg), "The JPEG should not be encoded again")
    XCTAssertEqual(try frames(copies[2].data), try frames(tagged(.png)))
  }

  func testAnAnimationKeepsItsFramesAndLosesItsPlace() throws {
    var gif = try tagged(.gif, frames: 3)
    gif.insert(contentsOf: [0x21, 0xfe, UInt8(secret.utf8.count)] + Array(secret.utf8) + [0], at: gif.count - 1)
    let webP = try animatedWebP(xmp: secret)
    pasteboard.items = [[UTType.gif.identifier: gif], [UTType.webP.identifier: webP]]
    let copies = try pasted().map { try XCTUnwrap($0) }
    XCTAssertEqual(copies.map(\.name), ["gif", "webp"])
    XCTAssertFalse(copies.contains { says($0.data) })
    XCTAssertEqual(try frames(copies[0].data), try frames(gif))
    XCTAssertEqual(try frames(copies[0].data).count, 3)
    XCTAssertEqual(copies[1].data, try animatedWebP(xmp: nil))
  }

  func testAnUnreadablePictureCountsAsOneFailureAndTheRestKeepTheirOrder() throws {
    pasteboard.items = [
      [UTType.png.identifier: try tagged(.png)],
      [UTType.jpeg.identifier: Data("not a picture".utf8)],
      [UTType.utf8PlainText.identifier: Data("text".utf8)],
      [UTType.heic.identifier: try tagged(.heic), UTType.jpeg.identifier: try tagged(.jpeg)],
    ]
    XCTAssertEqual(try pasted().map { $0?.name }, ["png", nil, "jpg"])
  }

  func testAnImageWithoutAFileStillPastesWithItsTransparency() throws {
    pasteboard.image = UIImage(cgImage: try picture(alpha: .premultipliedLast))
    print("A copied UIImage offers \(pasteboard.types)")
    let copy = try XCTUnwrap(try pasted().first ?? nil)
    XCTAssertEqual(copy.name, "png")
    XCTAssertEqual(properties(copy.data)[kCGImagePropertyHasAlpha] as? Bool, true)
    let saved = try XCTUnwrap(PastedPicture.image(UIImage(cgImage: picture())).save(in: folder))
    XCTAssertEqual(try frames(Data(contentsOf: saved)).count, 1)
  }
}
