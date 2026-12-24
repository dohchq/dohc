import XCTest

// What a chat's row and a canvas's Room card say of the agents in them, in the sample build's agents-live demo.
final class AgentStatesTests: XCTestCase {
  private func open(_ route: String?) -> XCUIApplication {
    let app = XCUIApplication()
    if let route { app.launchArguments += ["-dohcTestRoute", route] }
    app.launchArguments += ["-dohcDemo", "agents-live"]
    app.launch()
    return app
  }

  private func shot(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  @MainActor
  func testChatRowsSayWhatTheirAgentsDo() {
    let app = open("chats")
    XCTAssertTrue(app.buttons["food, unread, Scout is working"].waitForExistence(timeout: 45), "No row said Scout is working")
    for row in [
      "general, Replied", "announcements, Didn't finish", "Nova, agent, unread, 1 new, Needs you",
      "Scout, connected agent, Working",
    ] {
      XCTAssertTrue(app.buttons[row].exists, "Missing \(row)")
    }
    // A chat dohc knows nothing of says nothing.
    XCTAssertTrue(app.buttons["photos, muted"].exists)
    shot(app, "chats")
  }

  @MainActor
  func testRoomCardSaysNovaIsWorking() {
    let app = open(nil)
    XCTAssertTrue(app.buttons["Room, Nova is working"].waitForExistence(timeout: 45), "The Room card didn't say Nova is working")
    shot(app, "canvas")
    // Arranging hides the card that follows its agents, and closing it brings the card back.
    app.buttons["Arrange widgets"].tap()
    XCTAssertTrue(app.buttons["Room, Nova is working"].waitForNonExistence(timeout: 15), "Arrange didn't open")
    XCTAssertEqual(app.state, .runningForeground)
    shot(app, "arranging")
  }
}
