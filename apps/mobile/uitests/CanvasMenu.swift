import XCTest

// The phone opens on its canvas. The canvas's Menu (testID canvas-menu) opens the platform's action sheet of utilities:
// Chats, Notices, All work for a signed-in account, and others. An entry's label can gain its unread count, so entries
// match by prefix.
extension XCUIApplication {
  var canvasMenu: XCUIElement { buttons["canvas-menu"] }

  /// Waits for the canvas's Menu to be visible and tappable, as it is on the canvas itself.
  func assertOnCanvas(timeout: TimeInterval = 30, _ message: String = "The canvas should show Menu",
                      file: StaticString = #filePath, line: UInt = #line) {
    let menu = canvasMenu
    XCTAssertTrue(menu.waitForExistence(timeout: timeout), message, file: file, line: line)
    XCTAssertEqual(menu.label, "Menu", "The canvas's menu button should be labelled Menu", file: file, line: line)
    XCTAssertTrue(menu.wait(for: \.isHittable, toEqual: true, timeout: 10), "\(message): Menu should be tappable",
                  file: file, line: line)
  }

  /// From the canvas, Menu and then the entry whose label begins with `name`.
  func openFromCanvasMenu(_ name: String, file: StaticString = #filePath, line: UInt = #line) {
    assertOnCanvas(file: file, line: line)
    canvasMenu.tap()
    let sheet = sheets.firstMatch
    XCTAssertTrue(sheet.waitForExistence(timeout: 10), "Menu should open its sheet", file: file, line: line)
    let entry = sheet.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
    XCTAssertTrue(entry.waitForExistence(timeout: 10), "Menu should offer \(name)", file: file, line: line)
    entry.tap()
    XCTAssertTrue(sheet.waitForNonExistence(timeout: 10), "Choosing \(name) should close the sheet", file: file, line: line)
  }

  /// The top of the bottom safe area, where a screen's scrolled content ends now that no tab bar sits below it. The app
  /// marks it with a view pinned to the window's bottom, as tall as the safe area's bottom inset (testID
  /// safe-area-bottom); its frame can be empty on a phone without a bottom inset, which still places its top.
  func safeAreaBottom(file: StaticString = #filePath, line: UInt = #line) -> CGFloat {
    let edge = descendants(matching: .any)["safe-area-bottom"]
    XCTAssertTrue(edge.waitForExistence(timeout: 10), "The app should mark the bottom safe area (safe-area-bottom)",
                  file: file, line: line)
    return edge.frame.minY
  }
}
