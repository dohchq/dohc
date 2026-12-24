import XCTest

// Cards whose file changed since this person last looked (`-dohcDemo canvas-changes`). The sample's budget and journal
// change three seconds after the canvas first asks, so the next look at the canvas shows both.
final class CanvasChangesTests: XCTestCase {
  @MainActor
  func testAReturnToTheCanvasSaysWhatChangedAndATapStillOpensIt() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcDemo", "canvas-changes"]
    app.launch()
    app.assertOnCanvas(timeout: 45)
    let budget = app.buttons["budget"]
    XCTAssertTrue(budget.waitForExistence(timeout: 20), "The first look should mark nothing")

    Thread.sleep(forTimeInterval: 3.5)
    app.openFromCanvasMenu("Chats")
    XCTAssertTrue(app.canvasMenu.waitForNonExistence(timeout: 10), "Chats should cover the canvas")
    let back = app.buttons["Back"].firstMatch
    XCTAssertTrue(back.waitForExistence(timeout: 10), "Chats should show Back")
    back.tap()
    app.assertOnCanvas()

    let changed = app.buttons["budget, Changed by Nova"]
    XCTAssertTrue(changed.waitForExistence(timeout: 10), "The budget should name the agent that changed it")
    XCTAssertTrue(app.buttons["journal, Changed"].exists, "A change with no recorded author should name no one")
    keep(app, "canvas-changes")

    changed.tap()
    XCTAssertTrue(app.canvasMenu.waitForNonExistence(timeout: 10), "A tap should open the page itself")
  }

  // Leaving the app used to close the Library, and the web page over it with it. The canvas then took the page to be
  // open still, and counted nothing as seen until the app started again.
  @MainActor
  func testAWebPageOverTheLibraryOutlastsAnAppSwitchAndChangesThenCountAsSeen() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcDemo", "canvas-changes"]
    app.launch()
    app.assertOnCanvas(timeout: 45)
    XCTAssertTrue(app.buttons["budget"].waitForExistence(timeout: 20), "The first look should mark nothing")
    openLibrary(app)
    app.buttons["On this canvas"].tap()
    let page = app.buttons["Lisbon, en.wikipedia.org"].firstMatch
    XCTAssertTrue(page.waitForExistence(timeout: 10), "The Library should list the web page")
    page.tap()
    let done = app.buttons.matching(NSPredicate(format: "label IN %@", ["Done", "Close"])).firstMatch
    XCTAssertTrue(done.waitForExistence(timeout: 20), "The web page should open over the Library")

    switchAway(app)
    XCTAssertTrue(done.waitForExistence(timeout: 10), "The web page should still be open")
    done.tap()
    XCTAssertTrue(page.waitForExistence(timeout: 10) && page.wait(for: \.isHittable, toEqual: true, timeout: 10),
                  "The Library should still be open under it")
    app.buttons["Back"].firstMatch.tap()
    app.buttons["Cancel"].firstMatch.tap()
    let changed = app.buttons["budget, Changed by Nova"]
    XCTAssertTrue(changed.waitForExistence(timeout: 10), "The canvas should say what changed meanwhile")
    keep(app, "after-web-page")
    // Half a second for the sheet, then the card settles and counts as seen.
    Thread.sleep(forTimeInterval: 2)

    switchAway(app)
    XCTAssertTrue(app.buttons["budget"].waitForExistence(timeout: 10), "A change that was seen should be gone")
    XCTAssertFalse(changed.exists, "A change that was seen should be gone")
    keep(app, "after-second-look")
  }

  @MainActor
  func testTheLibraryStillClosesOnAnAppSwitch() {
    let app = XCUIApplication()
    app.launch()
    app.assertOnCanvas(timeout: 45)
    openLibrary(app)
    switchAway(app)
    XCTAssertTrue(app.buttons["On this canvas"].waitForNonExistence(timeout: 10), "The Library should close")
    app.assertOnCanvas()
  }

  @MainActor
  private func openLibrary(_ app: XCUIApplication) {
    app.buttons["Library"].firstMatch.tap()
    XCTAssertTrue(app.buttons["On this canvas"].waitForExistence(timeout: 10), "The Library should open")
  }

  @MainActor
  private func switchAway(_ app: XCUIApplication) {
    XCUIDevice.shared.press(.home)
    XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state == .runningBackgroundSuspended,
                  "The app should go to the background")
    Thread.sleep(forTimeInterval: 3)
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), "The app should come back")
  }

  @MainActor
  private func keep(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }
}
