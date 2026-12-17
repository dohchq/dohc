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
}
