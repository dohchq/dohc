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
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "canvas-changes"
    shot.lifetime = .keepAlways
    add(shot)

    changed.tap()
    XCTAssertTrue(app.canvasMenu.waitForNonExistence(timeout: 10), "A tap should open the page itself")
  }
}
