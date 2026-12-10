import XCTest

// The sample's #planning as a build without phone writes shows it (`-dohcDemo read-only`): its messages, with no
// composer, Reply or reaction to add. It reaches no server.
final class ConversationReadOnlyTests: XCTestCase {
  @MainActor
  func testAChatWithoutWritesShowsItsMessagesAndNoComposer() {
    let app = XCUIApplication()
    app.launchArguments += ["-dohcTestRoute", "chat", "-dohcDemo", "read-only"]
    app.launch()
    let message = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "19:52 works for me")).firstMatch
    XCTAssertTrue(message.waitForExistence(timeout: 45), "#planning's messages should show")
    XCTAssertTrue(app.staticTexts["#planning"].exists, "The header should name the chat")
    XCTAssertFalse(app.textViews["Message #planning"].exists, "A chat without writes should have no composer")
    XCTAssertFalse(app.buttons["Reply"].exists, "A chat without writes should offer no Reply")
    XCTAssertFalse(app.buttons["Add reaction"].exists, "A chat without writes should offer no reaction to add")
  }
}
