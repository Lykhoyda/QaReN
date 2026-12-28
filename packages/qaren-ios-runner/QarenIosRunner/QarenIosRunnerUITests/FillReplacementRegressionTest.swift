import XCTest

// A Fill must not press what the app draws over its field's right end, such as a show-password button, and must
// still replace the text the field held. The tap that gives the field focus puts the caret beside the word it lands
// on, so the texts here reach past the middle of the field: Delete alone then leaves what stands behind the caret.
final class FillReplacementRegressionTest: QarenIosRunnerTests {
  override func testCommand() throws {}

  private static func written(_ text: String) -> String { text.replacingOccurrences(of: "\n", with: "\\n") }

  @MainActor
  private func fill(_ text: String, into input: XCUIElement) throws {
    let json = try JSONSerialization.data(withJSONObject: [
      "command": "type", "text": text, "clearFirst": true, "x": input.frame.midX, "y": input.frame.midY,
    ] as [String: Any])
    let command = try JSONDecoder().decode(Command.self, from: json)
    servingCommands = true
    defer { servingCommands = false }
    let response = try execute(command: command)
    XCTAssertEqual(response.data?.message, "typed", "error=\(String(describing: response.error?.message))")
  }

  @MainActor
  private func launchInput(_ kind: String, holding text: String) throws -> XCUIElement {
#if !os(iOS)
    throw XCTSkip("the fill fixture is iOS only")
#else
    app.launchArguments = ["-QarenIosRunnerFillFixture", kind, Self.written(text)]
    app.launch()
    currentApp = app
    currentBundleId = nil
    let input = app.descendants(matching: .any)["fill-fixture-input"]
    XCTAssertTrue(input.waitForExistence(timeout: 10), "the fixture input should be shown")
    if !text.isEmpty { assertHolds(text) }
    let rightEnd = CGPoint(x: input.frame.maxX - 4, y: input.frame.midY)
    XCTAssertTrue(app.buttons["fill-fixture-button"].frame.contains(rightEnd), "the button should lie over the right end")
    return input
#endif
  }

  @MainActor
  private func assertHolds(_ text: String, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(app.staticTexts["fill-fixture-text"].label, Self.written(text), file: file, line: line)
    assertButtonUntouched(file: file, line: line)
  }

  @MainActor
  private func assertButtonUntouched(file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(
      app.staticTexts["fill-fixture-counter"].label, "0", "the button should not be touched", file: file, line: line
    )
  }

  @MainActor
  func testFillOfAnEmptyFieldLeavesTheButtonAlone() throws {
    let input = try launchInput("line", holding: "")
    try fill("hello", into: input)
    assertHolds("hello")
  }

  @MainActor
  func testFillReplacesWordsOnBothSidesOfTheCaretTwice() throws {
    let input = try launchInput("line", holding: "Water the plants and feed the birds")
    try fill("hello", into: input)
    assertHolds("hello")
    try fill("bye now", into: input)
    assertHolds("bye now")
  }

  @MainActor
  func testFillReplacesTextWiderThanTheField() throws {
    let input = try launchInput("line", holding: "Water the plants today, then call the garden shop about seeds")
    try fill("hello", into: input)
    assertHolds("hello")
  }

  @MainActor
  func testFillReplacesAPasswordAndLeavesTheShowButtonAlone() throws {
    let input = try launchInput("password", holding: "old made-up one")
    try fill("new-made-up", into: input)
    assertHolds("new-made-up")
  }

  // Three taps select a line, not only a sentence or a word between dots.
  @MainActor
  func testFillReplacesSeveralSentencesAndAnAddress() throws {
    for text in ["Water the plants. Feed the birds. Call the shop.", "first.last+garden-shop@mail.example.com"] {
      let input = try launchInput("line", holding: text)
      try fill("hello", into: input)
      assertHolds("hello")
    }
  }

  @MainActor
  func testFillReplacesOneLineInATallField() throws {
    let input = try launchInput("lines", holding: "Water the plants")
    try fill("hello", into: input)
    assertHolds("hello")
  }

  // Lines below the field's middle can stay, as the README says, so only those down to its middle are checked.
  @MainActor
  func testFillOfSeveralLinesReplacesDownToTheMiddleAndLeavesTheButtonAlone() throws {
    let input = try launchInput(
      "lines",
      holding: "Water the plants\nCall the garden shop\nOrder more seeds\nSweep the path\nFeed the birds\nLock the shed"
    )
    try fill("hello", into: input)
    let left = app.staticTexts["fill-fixture-text"].label
    XCTAssertTrue(left.hasPrefix("hello"), left)
    for line in ["plants", "garden", "seeds"] { XCTAssertFalse(left.contains(line), left) }
    assertButtonUntouched()
  }

  @MainActor
  func testFillDoesNotTapAFieldThatGotCoveredWithTheFocus() throws {
    let input = try launchInput("covered", holding: "Water the plants")
    try fill("hello", into: input)
    assertButtonUntouched()
  }
}
