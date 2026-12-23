import XCTest

// The open questions Nova asked, answered one after another from Notices, in the sample build's notices-answer demo: a
// poll, then a question without choices. The sample's outbox saves an answer 1.6 s after it keeps it.
final class NeedsYouTests: XCTestCase {
  private func openStack() -> XCUIApplication {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "notices", "-dohcDemo", "notices-answer"]
    app.launch()
    let entry = app.buttons["2 questions need you"]
    XCTAssertTrue(entry.waitForExistence(timeout: 45), "Notices never said how many questions wait")
    entry.tap()
    XCTAssertTrue(app.buttons["19:52"].waitForExistence(timeout: 15), "The first question never showed its choices")
    return app
  }

  private func shot(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  private func answerPoll(_ app: XCUIApplication) {
    app.buttons["19:52"].tap()
    app.buttons["Send answer"].tap()
  }

  private func answerQuestion(_ app: XCUIApplication) {
    let field = app.textViews["Answer Nova"]
    XCTAssertTrue(field.waitForExistence(timeout: 15), "The question's field didn't show")
    field.tap()
    field.typeText("Lisbon and Porto, 2026")
    let send = app.buttons["Send message"]
    let keyboard = app.keyboards.firstMatch
    let ready = XCTNSPredicateExpectation(
      predicate: NSPredicate { _, _ in
        send.exists && send.isEnabled && send.isHittable
          && (!keyboard.exists || send.frame.maxY <= keyboard.frame.minY + 0.5)
      }, object: nil)
    XCTAssertEqual(XCTWaiter().wait(for: [ready], timeout: 15), .completed, "Send can't be reached over the keyboard")
    send.tap()
  }

  @MainActor
  func testAnswersOneAfterAnotherToAllClear() {
    let app = openStack()
    shot(app, "1 the poll")
    XCTAssertFalse(app.textViews["Answer Nova"].exists, "Only one question shows at a time")
    answerPoll(app)
    XCTAssertTrue(app.textViews["Answer Nova"].waitForExistence(timeout: 15), "The next question didn't follow")
    shot(app, "2 the next question")
    XCTAssertFalse(app.staticTexts["All clear"].exists)
    answerQuestion(app)
    // The answer saves 1.6 s after it's kept, and the list is read after that.
    XCTAssertFalse(app.staticTexts["All clear"].exists, "All clear showed while an answer was on its way")
    XCTAssertTrue(app.staticTexts["All clear"].waitForExistence(timeout: 20), "Two saved answers never reached All clear")
    shot(app, "3 all clear")
  }

  @MainActor
  func testASkippedQuestionKeepsItsDraftAndHoldsBackAllClear() {
    let app = openStack()
    app.buttons["21:07"].tap()
    app.buttons["Skip"].tap()
    XCTAssertTrue(app.textViews["Answer Nova"].waitForExistence(timeout: 15), "Skip didn't bring the next question")
    answerQuestion(app)
    XCTAssertTrue(app.staticTexts["You skipped 1 question."].waitForExistence(timeout: 20))
    shot(app, "skipped")
    // Long enough for the answer to save, which mustn't clear the one skipped.
    Thread.sleep(forTimeInterval: 4)
    XCTAssertFalse(app.staticTexts["All clear"].exists, "All clear showed over a skipped question")
    app.buttons["Show skipped"].tap()
    let choice = app.buttons["21:07"]
    XCTAssertTrue(choice.waitForExistence(timeout: 15), "The skipped question didn't come back")
    XCTAssertTrue(choice.isSelected, "The skipped question lost its draft")
    app.buttons["Send answer"].tap()
    XCTAssertTrue(app.staticTexts["All clear"].waitForExistence(timeout: 20))
  }

  @MainActor
  func testASwipeSkipsAndAWrittenDraftComesBack() {
    let app = openStack()
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Which return train'"))
      .firstMatch.swipeLeft()
    let field = app.textViews["Answer Nova"]
    XCTAssertTrue(field.waitForExistence(timeout: 15), "A swipe left didn't bring the next question")
    field.tap()
    field.typeText("Lisbon")
    app.buttons["Skip"].tap()
    let show = app.buttons["Show skipped"]
    XCTAssertTrue(show.waitForExistence(timeout: 15))
    XCTAssertTrue(app.staticTexts["You skipped 2 questions."].exists)
    XCTAssertFalse(app.staticTexts["All clear"].exists)
    show.tap()
    XCTAssertTrue(app.buttons["19:52"].waitForExistence(timeout: 15))
    app.buttons["Skip"].tap()
    XCTAssertTrue(field.waitForExistence(timeout: 15))
    let holds = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == 'Lisbon'"), object: field)
    XCTAssertEqual(XCTWaiter().wait(for: [holds], timeout: 10), .completed, "The skipped question lost its text")
  }
}
