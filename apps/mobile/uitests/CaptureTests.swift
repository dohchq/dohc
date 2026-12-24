import XCTest

// Capture from a long press on the app icon: a cold launch straight to a note that takes typing, then the capture's
// receipt on the canvas. The sample keeps and sends it through the phone's own queue.
final class CaptureTests: XCTestCase {
  private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

  @MainActor
  private func attach(_ name: String) {
    let theme = XCUIDevice.shared.appearance == .dark ? "dark" : "light"
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = "\(name)-\(theme)"
    shot.lifetime = .keepAlways
    add(shot)
  }

  /// The note's field, which reads its placeholder after its name while it is empty.
  @MainActor
  private func noteField(_ app: XCUIApplication) -> XCUIElement {
    app.textViews.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", "Note", "Note ")).firstMatch
  }

  /// Opens the icon's menu from the Home Screen and picks capture.
  @MainActor
  private func openFromIcon() {
    // Once leaves the app, and once more goes back to the first page.
    XCUIDevice.shared.press(.home)
    XCUIDevice.shared.press(.home)
    let icon = springboard.icons["dohc"].firstMatch
    XCTAssertTrue(icon.waitForExistence(timeout: 15), "The Home Screen should have the app")
    for _ in 0..<4 where !icon.isHittable { springboard.swipeLeft() }
    icon.press(forDuration: 1.2)
    let shortcut = springboard.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Add to Incoming")).firstMatch
    XCTAssertTrue(shortcut.waitForExistence(timeout: 10), "A long press on the icon should offer capture")
    attach("07-capture-shortcut")
    shortcut.tap()
  }

  @MainActor
  func testTheIconOpensANoteToTypeAndSavingItShowsItsReceipt() {
    let app = XCUIApplication()
    app.launch()
    app.assertOnCanvas()
    app.terminate()
    openFromIcon()
    let note = noteField(app)
    XCTAssertTrue(note.waitForExistence(timeout: 30), "The shortcut should open capture from a cold launch")
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), "The note should be ready to type")
    XCTAssertFalse(app.textFields["Title"].exists, "Title should be folded away")
    XCTAssertFalse(app.textFields["Link"].exists, "Link should be folded away")
    XCTAssertTrue(app.staticTexts["To Incoming in Lisbon trip"].exists, "Capture should say where it goes")
    attach("07-capture-open")
    app.typeText("Paper bags")
    app.buttons["Add"].tap()
    XCTAssertTrue(app.staticTexts["Saved to Incoming"].waitForExistence(timeout: 15), "A saved capture should show its receipt")
    XCTAssertTrue(app.staticTexts["Paper bags"].exists, "The receipt should show what was saved")
    attach("07-capture-saved")
    // The receipt fades after a few seconds. Reaching the page also shows that saving closed capture.
    app.buttons["Open"].tap()
    XCTAssertTrue(app.webViews.firstMatch.staticTexts["Paper bags"].waitForExistence(timeout: 45), "Open should show the saved capture")
    app.navigationBars.buttons.firstMatch.tap()
    app.assertOnCanvas()
  }

  @MainActor
  func testAWarmShortcutUnfoldsTitleAndLinkAndKeepsTypedWork() {
    let app = XCUIApplication()
    app.launch()
    app.assertOnCanvas()
    openFromIcon()
    let note = noteField(app)
    XCTAssertTrue(note.waitForExistence(timeout: 15), "The shortcut should open capture in the running app")
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), "The note should be ready to type")
    app.typeText("Stall map")
    app.buttons["Add a title or link"].tap()
    XCTAssertTrue(app.textFields["Title"].waitForExistence(timeout: 5), "Title should unfold")
    XCTAssertTrue(app.textFields["Link"].exists, "Link should unfold")
    XCTAssertFalse(app.buttons["Add a title or link"].exists, "The fields should take the button's place")
    attach("07-capture-details")
    XCTAssertTrue(app.staticTexts["To Incoming in Lisbon trip"].exists, "Capture should still say where it goes")
    // The shortcut again must not lose what is typed.
    openFromIcon()
    XCTAssertTrue(note.waitForExistence(timeout: 15), "Capture should still be open")
    XCTAssertEqual(note.value as? String, "Stall map", "The typed note should stay")
    app.buttons["Cancel"].firstMatch.tap()
    let discard = app.buttons["Discard edits"].firstMatch
    XCTAssertTrue(discard.waitForExistence(timeout: 5), "Leaving typed work should ask first")
    discard.tap()
    app.assertOnCanvas()
  }
}
