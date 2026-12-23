import XCTest

// A [[wikilink]] in a page the desktop wrote opens the page it names, found by the engine's rule.
final class PageLinkTests: XCTestCase {
  @MainActor
  func testAWikilinkOpensThePageItNames() {
    let app = XCUIApplication()
    // The budget, read-only on the phone, links to the packing list by its name alone.
    app.launchArguments += ["-dohcTestRoute", "page-budget"]
    app.launch()
    let link = app.webViews.firstMatch.staticTexts["The packing list"]
    XCTAssertTrue(link.waitForExistence(timeout: 45), "The budget should show its wikilink")
    let theme = XCUIDevice.shared.appearance == .dark ? "dark" : "light"
    let before = XCTAttachment(screenshot: app.screenshot())
    before.name = "05-wikilink-\(theme)"
    before.lifetime = .keepAlways
    add(before)
    // Near the text's start, as a paragraph's element can be wider than its words.
    link.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5)).withOffset(CGVector(dx: 12, dy: 0)).tap()
    XCTAssertTrue(app.webViews.firstMatch.staticTexts["First-aid kit"].waitForExistence(timeout: 45),
                  "A tap on the wikilink should open the packing list")
    let after = XCTAttachment(screenshot: app.screenshot())
    after.name = "05-wikilink-opened-\(theme)"
    after.lifetime = .keepAlways
    add(after)
  }

  // Each page has its own web view: the second opens in the spare the app loaded meanwhile (src/pages/editorPool.ts),
  // takes typing, and leaves the first page as it was.
  @MainActor
  func testAPageOpenedFromAnotherKeepsItsOwnTextAndEdits() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "page-budget"]
    app.launch()
    let page = app.webViews.firstMatch
    let link = page.staticTexts["The packing list"]
    XCTAssertTrue(link.waitForExistence(timeout: 45), "The budget should show its wikilink")
    // Nothing on screen says the spare has loaded, so this gives it time.
    _ = page.staticTexts["Not on any page"].waitForExistence(timeout: 5)
    let openPacking = {
      link.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5)).withOffset(CGVector(dx: 12, dy: 0)).tap()
      XCTAssertTrue(page.textViews.firstMatch.waitForExistence(timeout: 45), "The packing list should open for editing")
    }
    openPacking()
    page.staticTexts["Walking shoes, already broken in"].tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), "A tap should bring up the on-screen keyboard")
    app.typeText("Typed on the second page. ")
    let typed = page.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Typed on the second page.")).firstMatch
    XCTAssertTrue(typed.waitForExistence(timeout: 15), "The typed text should reach the page")
    app.navigationBars.buttons["Done"].tap()
    app.navigationBars.buttons.firstMatch.tap()
    XCTAssertTrue(link.waitForExistence(timeout: 15), "Back should show the budget again")
    XCTAssertFalse(typed.exists, "The budget should not show the packing list's text")
    openPacking()
    XCTAssertTrue(typed.waitForExistence(timeout: 15), "The packing list should keep its edit")
  }
}
