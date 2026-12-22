import XCTest

// Notices with its native large title. Scrolling folds the title into the bar, following the finger; scrolling back
// expands it; the last row ends 24 pt above the bottom safe area, past the gap between rows; Mark all read stays put.
// The bar's own frame doesn't follow a collapse on iOS 27, so these read the title's frame instead. Frames are kept for
// review. Notices opens over the canvas, from its Menu, and the canvas's Room opens and comes back the same way.
final class NoticesScrollTests: XCTestCase {
  private func keep(_ app: XCUIApplication, _ name: String) {
    let theme = XCUIDevice.shared.appearance == .dark ? "dark" : "light"
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "\(name)-\(theme)"
    shot.lifetime = .keepAlways
    add(shot)
  }

  private func launch(demo: String? = nil) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "notices"]
    if let demo { app.launchArguments += ["-dohcDemo", demo] }
    app.launch()
    return app
  }

  private func row(_ app: XCUIApplication, _ title: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
  }

  private func waitUntil(_ timeout: TimeInterval, _ condition: @escaping () -> Bool) -> Bool {
    XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in condition() }, object: nil)], timeout: timeout) == .completed
  }

  /// Every "Notices" title the bar exposes, by frame. The bar can hold the large and the small title at once.
  private func titles(_ app: XCUIApplication) -> [CGRect] {
    app.navigationBars.firstMatch.staticTexts.matching(NSPredicate(format: "label == %@", "Notices")).allElementsBoundByIndex
      .map(\.frame).filter { !$0.isEmpty }
  }

  /// The large title at rest: the tallest "Notices" title.
  private func largeTitle(_ app: XCUIApplication) -> CGRect? { titles(app).max { $0.height < $1.height } }

  /// Folded: no title is the large one any more, and one sits in the bar above where the large one was.
  private func folded(_ app: XCUIApplication, from open: CGRect) -> Bool {
    let now = titles(app)
    return !now.isEmpty && now.allSatisfy { $0.height < open.height * 0.75 } && now.contains { $0.maxY < open.minY }
  }

  /// Expanded: a title at the large title's frame again.
  private func expanded(_ app: XCUIApplication, like open: CGRect) -> Bool {
    titles(app).contains { abs($0.height - open.height) <= 1 && abs($0.minY - open.minY) <= 1 }
  }

  @MainActor
  func testDraggingFoldsTheTitleAndScrollingBackExpandsIt() {
    let app = launch(demo: "")
    let last = row(app, "Nova finished updating the packing list")
    let previous = row(app, "Sam Ortiz commented on itinerary/days.md")
    let markAllRead = app.navigationBars.firstMatch.buttons["Mark all read"]
    XCTAssertTrue(last.waitForExistence(timeout: 45), "Notices should list its rows")
    guard let open = largeTitle(app) else { return XCTFail("Notices should show its large title") }
    let button = markAllRead.frame
    keep(app, "07-notices-top")

    for _ in 0..<5 { app.swipeUp() }
    XCTAssertTrue(waitUntil(5) { self.folded(app, from: open) }, "Scrolling should fold the large title into the bar")
    let safeBottom = app.safeAreaBottom()
    XCTAssertTrue(waitUntil(5) { !last.frame.isEmpty && last.frame.maxY <= safeBottom + 2 }, "The last row should end at the bottom safe area")
    let rowGap = last.frame.minY - previous.frame.maxY
    let endGap = safeBottom - last.frame.maxY
    XCTAssertEqual(endGap, rowGap + 24, accuracy: 2, "The list should end 24 pt past the gap between rows, above the bottom safe area")
    XCTAssertEqual(markAllRead.frame.midX, button.midX, accuracy: 1, "Mark all read should stay at the bar's trailing edge")
    keep(app, "07-notices-end-dragged")
    // The element tree after the drag, with every frame, for the record if the title didn't fold.
    print("NOTICES TREE BEGIN\n\(app.debugDescription)\nNOTICES TREE END")
    print("NOTICES END: title \(open) → \(titles(app)); last row ends \(last.frame.maxY); safe area starts \(safeBottom); row gap \(rowGap), end gap \(endGap)")

    for _ in 0..<5 { app.swipeDown() }
    XCTAssertTrue(waitUntil(5) { self.expanded(app, like: open) }, "Scrolling back to the top should expand the large title again")
    keep(app, "07-notices-back-to-top")
  }

  /// No route and no demo, whatever an earlier run left in the settings, so the app opens on its canvas.
  private func launchOnCanvas() -> XCUIApplication {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "", "-dohcDemo", ""]
    app.launch()
    app.assertOnCanvas(timeout: 45, "The app should open on its canvas")
    return app
  }

  // Opened from the canvas's Menu after launch has settled, so its list may have mounted after the screen: the title
  // must still fold on a drag.
  @MainActor
  func testOpeningNoticesLaterStillFoldsTheTitle() {
    let app = launchOnCanvas()
    XCTAssertTrue(app.buttons["Library"].waitForExistence(timeout: 15))
    app.openFromCanvasMenu("Notices")
    XCTAssertTrue(row(app, "Maya Chen mentioned you in #planning").waitForExistence(timeout: 15))
    guard let open = largeTitle(app) else { return XCTFail("Notices should show its large title") }
    for _ in 0..<5 { app.swipeUp() }
    XCTAssertTrue(waitUntil(5) { self.folded(app, from: open) }, "The title should fold after opening Notices later")
  }

  @MainActor
  func testNewCanvasOpensItsOwnRoom() {
    let app = launchOnCanvas()
    let picker = app.buttons["Switch canvas, Travel plans"]
    XCTAssertTrue(picker.waitForExistence(timeout: 15))
    picker.tap()
    let newCanvas = app.buttons["New canvas"]
    XCTAssertTrue(newCanvas.waitForExistence(timeout: 10))
    keep(app, "new-canvas")
    newCanvas.tap()
    XCTAssertTrue(app.buttons["Switch canvas, Canvas"].waitForExistence(timeout: 10))
    let room = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Room")).firstMatch
    XCTAssertTrue(room.waitForExistence(timeout: 10) && room.isHittable)
    keep(app, "created-canvas")
    room.tap()
    XCTAssertTrue(app.navigationBars["Room · #Canvas"].waitForExistence(timeout: 15))
  }

  @MainActor
  func testAddAndUndoCanvasWidget() {
    let app = launchOnCanvas()
    func tap(_ label: String) {
      let button = app.buttons[label].firstMatch
      XCTAssertTrue(button.waitForExistence(timeout: 15) && button.isEnabled, label)
      button.tap()
    }
    tap("Switch canvas, Travel plans")
    tap("New canvas")
    XCTAssertTrue(app.buttons["Switch canvas, Canvas"].waitForExistence(timeout: 10))
    tap("Library")
    tap("packing-list")
    XCTAssertTrue(app.buttons["Undo"].waitForExistence(timeout: 10))
    XCTAssertTrue(waitUntil(10) {
      app.buttons["Switch canvas, Canvas"].isHittable && app.buttons["packing-list"].isHittable
    })
    XCTAssertFalse(app.buttons["Save"].exists)
    keep(app, "added-widget")
    tap("Undo")
    XCTAssertTrue(waitUntil(10) {
      app.buttons["Switch canvas, Canvas"].isHittable && !app.buttons["packing-list"].exists
    })
    tap("Switch canvas, Canvas")
    tap("Travel plans")
    tap("packing-list")
    XCTAssertTrue(app.webViews.firstMatch.staticTexts["packing-list"].waitForExistence(timeout: 45))
  }

  @MainActor
  func testAddAndArrangeCanvasWidget() {
    let app = launchOnCanvas()
    func tap(_ label: String) {
      let button = app.buttons[label].firstMatch
      XCTAssertTrue(button.waitForExistence(timeout: 15) && button.isEnabled, label)
      button.tap()
    }
    tap("Switch canvas, Travel plans")
    tap("New canvas")
    XCTAssertTrue(app.buttons["Switch canvas, Canvas"].waitForExistence(timeout: 10))
    tap("Arrange widgets")
    tap("Add widget")
    tap("packing-list")
    tap("Move right")
    tap("Remove from canvas")
    XCTAssertFalse(app.buttons["Save"].isEnabled)
    tap("Undo")
    keep(app, "arrange-widget")
    tap("Save")
    XCTAssertTrue(app.buttons["Switch canvas, Canvas"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["packing-list"].waitForExistence(timeout: 10))
  }

  @MainActor
  func testDrawAndUndoOnAnEmptyCanvas() {
    let app = launchOnCanvas()
    func tap(_ label: String) {
      let button = app.buttons[label].firstMatch
      XCTAssertTrue(button.waitForExistence(timeout: 15) && button.isEnabled, label)
      button.tap()
    }
    tap("Switch canvas, Travel plans")
    tap("New canvas")
    XCTAssertTrue(app.buttons["Switch canvas, Canvas"].waitForExistence(timeout: 10))
    tap("Arrange widgets")
    let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
    middle.tap()
    tap("Remove from canvas")
    tap("Save")
    tap("Arrange widgets")
    tap("Draw on canvas")
    let end = middle.withOffset(CGVector(dx: 80, dy: -90))
    middle.press(forDuration: 0.2, thenDragTo: end)
    tap("Undo")
    XCTAssertFalse(app.buttons["Save"].isEnabled)
    middle.press(forDuration: 0.2, thenDragTo: end)
    tap("Save")
    tap("Drawing")
    XCTAssertTrue(app.buttons["Draw on canvas"].waitForExistence(timeout: 10))
    keep(app, "canvas-drawing")
  }

  // The sample canvas has one Room widget. It opens the Room on its own screen, and the visible Back returns to the
  // canvas's overview, with Library at hand.
  @MainActor
  func testTheRoomWidgetOpensAndBackReturnsToTheOverview() {
    let app = launchOnCanvas()
    let rooms = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Room"))
    XCTAssertTrue(rooms.firstMatch.waitForExistence(timeout: 30), "The canvas should show its Room widget")
    XCTAssertEqual(rooms.count, 1, "The canvas should show one Room widget")
    rooms.firstMatch.tap()
    let room = app.navigationBars["Room · #Travel plans"]
    XCTAssertTrue(room.waitForExistence(timeout: 15), "The widget should open the verified travel Room")
    XCTAssertFalse(app.canvasMenu.exists && app.canvasMenu.isHittable, "The Room should cover the canvas")
    let back = room.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@", "BackButton", "Back")).firstMatch
    XCTAssertTrue(back.waitForExistence(timeout: 10) && back.isHittable, "The Room should show Back")
    back.tap()
    app.assertOnCanvas(timeout: 10, "Back from the Room should return to the canvas")
    let library = app.buttons["Library"]
    XCTAssertTrue(library.waitForExistence(timeout: 10) && library.isHittable, "The overview should offer Library")
  }
}
