import UIKit
import XCTest

// Editing a page the way a finger does: a tap brings up iOS's keyboard and the system's Done, typing reaches the
// page, and Done ends editing. Screenshots are kept in the result bundle for the design review.
final class PageEditingTests: XCTestCase {
  @MainActor
  private func keep(_ app: XCUIApplication, _ name: String) {
    let theme = XCUIDevice.shared.appearance == .dark ? "dark" : "light"
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "\(name)-\(theme)"
    shot.lifetime = .keepAlways
    add(shot)
  }

  @MainActor
  func testTypingShowsDoneAndDoneEndsEditing() {
    let app = XCUIApplication()
    // A short page: a long one makes every XCUITest query snapshot thousands of elements.
    app.launchArguments += ["-dohcTestRoute", "page"]
    app.launch()
    let body = app.webViews.firstMatch.textViews.firstMatch
    XCTAssertTrue(body.waitForExistence(timeout: 45), "The page's editable body should appear")
    // The caret lands in view, so nothing on the page may move when the keyboard comes up.
    let title = app.webViews.firstMatch.staticTexts["packing-list"]
    XCTAssertTrue(title.waitForExistence(timeout: 15))
    let titleBefore = title.frame
    body.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), "A tap should bring up the on-screen keyboard")
    // The header's Done, not a key on the keyboard.
    let done = app.navigationBars.buttons["Done"]
    XCTAssertTrue(done.waitForExistence(timeout: 15), "Done should show while the keyboard is up")
    XCTAssertEqual(title.frame.minY, titleBefore.minY, accuracy: 1, "The page moved when the keyboard came up")
    keep(app, "04-editing-keyboard")
    app.typeText("Typed on the phone. ")
    keep(app, "04-editing-typed")
    done.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 15), "Done should close the keyboard")
    XCTAssertFalse(app.navigationBars.buttons["Done"].exists, "Done shows only while the keyboard is up")
    XCTAssertTrue(app.navigationBars.buttons["Document actions"].exists, "The menu comes back when editing ends")
    XCTAssertEqual(title.frame.minY, titleBefore.minY, accuracy: 1, "The page stayed moved after Done")
    keep(app, "04-editing-done")
  }

  // A tap low on the page puts the caret where the keyboard will be, so the page scrolls just enough to show it.
  @MainActor
  func testTypingNearTheBottomStaysAboveTheKeyboard() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "page"]
    app.launch()
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.textViews.firstMatch.waitForExistence(timeout: 45), "The page's editable body should appear")
    page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.92)).tap()
    let keyboard = app.keyboards.firstMatch
    XCTAssertTrue(keyboard.waitForExistence(timeout: 15), "A tap should bring up the on-screen keyboard")
    app.typeText("Typed near the bottom. ")
    let typed = page.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Typed near the bottom.")).firstMatch
    XCTAssertTrue(typed.waitForExistence(timeout: 15), "The typed text should reach the page")
    XCTAssertLessThanOrEqual(typed.frame.maxY, keyboard.frame.minY, "The caret's line should sit above the keyboard")
    keep(app, "04-editing-bottom")
  }

  // A taller keyboard (emoji) covers more of the page; the line being typed stays above it.
  @MainActor
  func testSwitchingToTheEmojiKeyboardKeepsTheLineAboveIt() throws {
    // Skipped, so this covers nothing until it is re-enabled. Not covered, not passed.
    throw XCTSkip("Not covered: the system's emoji keyboard crashes iMessageAppsViewService in this simulator (iMessageAppsViewService-2026-11-06-015440.ips)")
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "page"]
    app.launch()
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.textViews.firstMatch.waitForExistence(timeout: 45), "The page's editable body should appear")
    page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.92)).tap()
    let keyboard = app.keyboards.firstMatch
    XCTAssertTrue(keyboard.waitForExistence(timeout: 15), "A tap should bring up the on-screen keyboard")
    app.typeText("Typed before the emoji. ")
    let emoji = keyboard.buttons["Emoji"]
    XCTAssertTrue(emoji.waitForExistence(timeout: 15), "The keyboard should offer its emoji key")
    emoji.tap()
    let typed = page.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Typed before the emoji.")).firstMatch
    XCTAssertTrue(typed.waitForExistence(timeout: 15), "The typed text should reach the page")
    // Let the emoji keyboard finish rising before measuring.
    _ = keyboard.wait(for: \.isHittable, toEqual: true, timeout: 3)
    XCTAssertLessThanOrEqual(typed.frame.maxY, keyboard.frame.minY, "The line should sit above the emoji keyboard")
    keep(app, "04-editing-emoji")
  }

  // Emoji are several text units each: a skin tone, a flag and a family reach the page whole. They're pasted through the
  // text menu, so neither the emoji nor the sticker panel opens.
  @MainActor
  func testPastedEmojiReachThePageWhole() {
    let emoji = "Pasted 👋🏽 🇵🇹 👨‍👩‍👧 here."
    UIPasteboard.general.string = emoji
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "page"]
    app.launch()
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.textViews.firstMatch.waitForExistence(timeout: 45), "The page's editable body should appear")
    // The quote sits low on the page, where the keyboard comes up. A tap at its start puts the caret there.
    let quote = page.staticTexts["Sam: bring the adapter. Portugal uses type F."]
    XCTAssertTrue(quote.waitForExistence(timeout: 15))
    quote.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.25)).tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), "A tap should bring up the on-screen keyboard")
    app.typeText("Before the emoji. ")
    // The taps go on the typed text once it sits above the keyboard, not where the tap was, under the keyboard.
    let typed = page.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Before the emoji.")).firstMatch
    XCTAssertTrue(typed.waitForExistence(timeout: 15), "The typed text should reach the page")
    let keyboard = app.keyboards.firstMatch
    let above = NSPredicate { _, _ in typed.frame.maxY <= keyboard.frame.minY }
    XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: above, object: nil)], timeout: 15), .completed,
                   "The typed line should sit above the keyboard")
    // One tap puts the caret in “Before”, and a second on the caret opens the text menu. The simulator's double tap
    // sometimes leaves only a caret and no menu. The keys show capitals only while the caret starts a sentence.
    let word = typed.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.25))
    XCTAssertTrue(app.keys["Q"].waitForExistence(timeout: 15), "The caret should sit after the typed sentence")
    word.tap()
    XCTAssertTrue(app.keys["q"].waitForExistence(timeout: 15), "A tap should move the caret into the typed word")
    word.tap()
    let paste = app.menuItems["Paste"]
    let offered = paste.waitForExistence(timeout: 15)
    // The result bundle's screenshots stay on the runner, so the log says what showed instead.
    if !offered { print("NO PASTE:\n\(app.debugDescription)") }
    XCTAssertTrue(offered, "A tap on the caret should offer Paste")
    paste.tap()
    let pasted = page.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", emoji)).firstMatch
    XCTAssertTrue(pasted.waitForExistence(timeout: 15), "The pasted emoji should reach the page whole")
    keep(app, "04-editing-pasted-emoji")
  }

  // The page's host (modules/page-scroll-top) takes the status-bar tap in place of its web view and scrolls the page's
  // own container to the top.
  @MainActor
  func testStatusBarTapScrollsThePageToTheTop() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "page"]
    app.launch()
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.textViews.firstMatch.waitForExistence(timeout: 45), "The page's editable body should appear")
    let title = page.staticTexts["packing-list"]
    XCTAssertTrue(title.waitForExistence(timeout: 15))
    let top = title.frame.minY
    page.swipeUp()
    XCTAssertLessThan(title.frame.minY, top - 40, "A swipe should scroll the page")
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.005)).tap()
    let back = NSPredicate { _, _ in abs(title.frame.minY - top) <= 1 }
    XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: back, object: nil)], timeout: 15), .completed,
                   "A tap on the status bar should scroll the page back to the top")
  }

  // Others who have the page open show under its title and are read with it, everyone by name. Each read brings one more
  // person, so three after 25 seconds in the background means the phone asked once on coming back and never meanwhile.
  @MainActor
  func testOthersWithThePageOpenShowUnderItsTitle() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "page", "-dohcDemo", "page-people"]
    app.launch()
    func title(_ words: String) -> XCUIElement {
      app.buttons.matching(NSPredicate(format: "label == %@", "packing-list.md, Saved, \(words)")).firstMatch
    }
    XCTAssertTrue(title("Sam has this open").waitForExistence(timeout: 45), "One person should show under the title")
    keep(app, "06-one-other")
    XCTAssertTrue(title("Sam and Maya have this open").waitForExistence(timeout: 20), "A second person should join")
    keep(app, "06-two-others")
    XCUIDevice.shared.press(.home)
    Thread.sleep(forTimeInterval: 25)
    app.activate()
    let three = title("3 people have this open")
    XCTAssertTrue(three.waitForExistence(timeout: 20), "Coming back should ask again")
    keep(app, "06-three-others")
    let value = three.value as? String ?? ""
    XCTAssertTrue(value.hasPrefix("Sam, Maya and someone else have this open."), "The title should name everyone: \(value)")
    three.tap()
    keep(app, "06-everyone")
  }

  // An edit made elsewhere comes in while the person types: its line changes and is tinted for a moment, and their
  // keyboard, caret and words stay as they were. The tint shows only in the screenshots. The line is tapped twice, as
  // the first tap can leave the caret at the top of the page, with or without the tint, which is a bug of its own.
  @MainActor
  func testAnEditFromElsewhereArrivesWithoutInterruptingTyping() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "page", "-dohcDemo", "page-arrivals"]
    app.launch()
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.textViews.firstMatch.waitForExistence(timeout: 45), "The page's editable body should appear")
    let line = page.staticTexts["Walking shoes, already broken in"]
    XCTAssertTrue(line.waitForExistence(timeout: 15))
    let end = line.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5))
    end.tap()
    let keyboard = app.keyboards.firstMatch
    XCTAssertTrue(keyboard.waitForExistence(timeout: 15), "A tap should bring up the on-screen keyboard")
    // Apart enough not to be a double tap, which selects a word.
    Thread.sleep(forTimeInterval: 2)
    end.tap()
    Thread.sleep(forTimeInterval: 1)
    app.typeText(" one")
    let arrived = page.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "a washer and a dryer")).firstMatch
    XCTAssertTrue(arrived.waitForExistence(timeout: 20), "The edit made elsewhere should reach the page")
    keep(app, "05-edit-arrived")
    XCTAssertTrue(keyboard.exists, "The keyboard should stay up when an edit arrives")
    app.typeText(" two")
    let typed = page.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", " one two")).firstMatch
    XCTAssertTrue(typed.waitForExistence(timeout: 15), "Typing should go on where the caret was")
    Thread.sleep(forTimeInterval: 3)
    keep(app, "05-edit-arrived-settled")
  }

  // Dragging a selection handle down onto the keyboard scrolls the page, so a selection can grow past what's in
  // view. The line sits just above the keyboard; its word's end handle is at the bottom of the line.
  @MainActor
  func testDraggingASelectionHandleOntoTheKeyboardScrollsThePage() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "page"]
    app.launch()
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.textViews.firstMatch.waitForExistence(timeout: 45), "The page's editable body should appear")
    let title = page.staticTexts["packing-list"]
    let line = page.staticTexts["Walking shoes, already broken in"]
    XCTAssertTrue(line.waitForExistence(timeout: 15))
    line.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)).tap()
    let keyboard = app.keyboards.firstMatch
    XCTAssertTrue(keyboard.waitForExistence(timeout: 15), "A tap should bring up the on-screen keyboard")
    line.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)).doubleTap()
    keep(app, "04-drag-selected")
    let before = title.frame.minY
    let handle = line.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 1)).withOffset(CGVector(dx: 62, dy: 3))
    let low = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 200, dy: app.frame.maxY - 60))
    handle.press(forDuration: 0.6, thenDragTo: low, withVelocity: .slow, thenHoldForDuration: 2)
    keep(app, "04-drag-onto-keyboard")
    print("DRAG: title \(before) → \(title.frame.minY); keyboard top \(keyboard.frame.minY)")
    XCTAssertLessThan(title.frame.minY, before - 10, "Dragging a selection handle onto the keyboard should scroll the page")
  }
}
