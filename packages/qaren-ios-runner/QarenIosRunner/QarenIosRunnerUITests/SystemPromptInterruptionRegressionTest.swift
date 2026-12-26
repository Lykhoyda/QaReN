//
//  SystemPromptInterruptionRegressionTest.swift
//  QarenIosRunnerUITests
//

import XCTest

#if os(iOS) && RN_FAST_RUNNER_TEST_FAULTS
// A system prompt that opens after the runner's last check and before its touch stays unanswered, and the touch is
// not sent. Every touch aims at the prompt's "Don't Allow" button, which lies over the fixture's counting button:
// the permission then shows a touch that hit the prompt, and the counter shows one that hit the app.
final class SystemPromptInterruptionRegressionTest: QarenIosRunnerTests {
  private static let bundleId = "dev.lykhoyda.rndevagent.fastrunner"
  // The client gives up on a tap, drag or back after 10 s.
  private static let replyLimit: TimeInterval = 8
  private static let decline = NSPredicate(format: "label IN %@", ["Don’t Allow", "Don't Allow"])
  // The centre of the prompt's "Don't Allow", read once from a real prompt.
  private static var aim: CGPoint?

  // When the running command's wait began: at the hook's end, or at the command's start without a hook.
  private var waitStartedAt: TimeInterval = 0
  private var statusBeforeGesture: String?

  private enum Gesture: String, CaseIterable {
    case tap, longPress, drag, dragWithEndHold
  }

  private struct Facts: Equatable, CustomStringConvertible {
    let status: String
    let promptOpen: Bool
    let counter: String

    static let withheld = Facts(status: "undecided", promptOpen: true, counter: "0")
    static func withheld(afterTouches touches: Int) -> Facts {
      Facts(status: "undecided", promptOpen: true, counter: String(touches))
    }
    var description: String { "status=\(status) promptOpen=\(promptOpen) counter=\(counter)" }
  }

  override func testCommand() throws {}

  override func tearDown() {
    beforeNextGesture = nil
    if declineButton.exists { declineButton.tap() }
    super.tearDown()
  }

  // MARK: - Fixture

  private var declineButton: XCUIElement {
    springboard.alerts.buttons.matching(Self.decline).firstMatch
  }

  private func waitUntil(_ timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
    let deadline = ProcessInfo.processInfo.systemUptime + timeout
    while !condition() {
      if ProcessInfo.processInfo.systemUptime >= deadline { return false }
      Thread.sleep(forTimeInterval: 0.05)
    }
    return true
  }

  @MainActor
  private func launchFixture(at point: CGPoint) {
    // Resetting ends the app, so it comes before the launch.
    app.resetAuthorizationStatus(for: .location)
    app.launchArguments = ["-QarenIosRunnerPromptFixture", "\(point.x),\(point.y)"]
    app.launch()
    currentApp = app
    currentBundleId = Self.bundleId
    XCTAssertTrue(waitForStatus("undecided"), "the location permission should start undecided")
  }

  private func waitForStatus(_ expected: String) -> Bool {
    waitUntil(10) { app.staticTexts["prompt-fixture-status"].label == expected }
  }

  // XCTest answers no interruption here: the prompt opens after this tap is sent.
  private func openPrompt() {
    app.buttons["prompt-fixture-ask"].tap()
    XCTAssertTrue(
      waitUntil(10) { declineButton.exists && declineButton.isHittable },
      "no location prompt opened; run through scripts/test-native-ios.sh, which gives the host app its usage text"
    )
  }

  @MainActor
  private func launchAimed() throws -> CGPoint {
    if let aim = Self.aim {
      launchFixture(at: aim)
      return aim
    }
    launchFixture(at: CGPoint(x: 200, y: 600))
    openPrompt()
    let frame = declineButton.frame
    let aim = CGPoint(x: frame.midX.rounded(), y: frame.midY.rounded())
    try XCTSkipIf(frame.isEmpty, "the prompt's button has no frame")
    note("prompt button frame \(frame)")
    Self.aim = aim
    declineButton.tap()
    launchFixture(at: aim)
    return aim
  }

  private func openPromptBeforeGesture() {
    beforeNextGesture = { [unowned self] in
      self.openPrompt()
      self.waitStartedAt = ProcessInfo.processInfo.systemUptime
    }
  }

  // MARK: - Commands and facts

  private func note(_ text: String) {
    NSLog("RN_PROMPT_ROW %@ %@", name, text)
    XCTContext.runActivity(named: "RN_PROMPT_ROW \(text)") { _ in }
  }

  private func fields(_ gesture: Gesture, at point: CGPoint) -> [String: Any] {
    var fields: [String: Any] = ["x": point.x, "y": point.y, "appBundleId": Self.bundleId]
    switch gesture {
    case .tap:
      fields["command"] = "tap"
    case .longPress:
      fields["command"] = "longPress"
      fields["durationMs"] = 800
    case .drag, .dragWithEndHold:
      // Both ends stay inside the button.
      fields["command"] = "drag"
      fields["x"] = point.x - 15
      fields["x2"] = point.x + 15
      fields["y2"] = point.y
      fields["durationMs"] = 60
      if gesture == .dragWithEndHold { fields["endHoldMs"] = 300 }
    }
    return fields
  }

  // Assertions run with servingCommands off so their own failures are never contained.
  private func serve(_ fields: [String: Any]) throws -> Response {
    let command = try JSONDecoder().decode(Command.self, from: JSONSerialization.data(withJSONObject: fields))
    waitStartedAt = ProcessInfo.processInfo.systemUptime
    servingCommands = true
    defer { servingCommands = false }
    let response = try execute(command: command)
    let waited = ProcessInfo.processInfo.systemUptime - waitStartedAt
    note("command=\(command.command.rawValue) ok=\(response.ok) code=\(response.error?.code ?? "-") "
      + "mutation=\(response.error?.mutation ?? "-") seconds=\(String(format: "%.2f", waited))")
    XCTAssertLessThan(waited, Self.replyLimit, "the client would have given up on this reply")
    return response
  }

  private func serveOrNote(_ fields: [String: Any]) -> Response? {
    do {
      return try serve(fields)
    } catch {
      note("command threw \(error)")
      XCTFail("the command should reply, not throw: \(error)")
      return nil
    }
  }

  private func facts() -> Facts {
    Facts(
      status: app.staticTexts["prompt-fixture-status"].label,
      promptOpen: declineButton.exists,
      counter: app.staticTexts["prompt-fixture-counter"].label
    )
  }

  // A touch or an answer sent late would show within this second.
  private func factsAfterReply() -> Facts {
    Thread.sleep(forTimeInterval: 1)
    let read = facts()
    note("after the reply: \(read)")
    return read
  }

  private func assertInterrupted(
    _ response: Response?, mutation: String, file: StaticString = #filePath, line: UInt = #line
  ) {
    XCTAssertEqual(response?.error?.code, "SYSTEM_ALERT_INTERRUPTION", file: file, line: line)
    XCTAssertEqual(response?.error?.mutation, mutation, file: file, line: line)
  }

  private func assertRefusedUntouched(
    _ response: Response?, file: StaticString = #filePath, line: UInt = #line
  ) {
    XCTAssertEqual(response?.ok, false, file: file, line: line)
    XCTAssertEqual(response?.error?.mutation, "none", file: file, line: line)
  }

  // The recovery's own two moves: decline the prompt, then send the same gesture again.
  private func assertDeclineThenRepeatReachesTheApp(
    _ command: [String: Any], file: StaticString = #filePath, line: UInt = #line
  ) throws {
    let label = declineButton.label
    let declined = try serve(["command": "systemAlertTap", "text": label])
    XCTAssertTrue(declined.ok, "error=\(String(describing: declined.error?.message))", file: file, line: line)
    XCTAssertTrue(waitForStatus("denied"), "the decline should deny the permission", file: file, line: line)
    let before = facts().counter
    let repeated = try serve(command)
    XCTAssertTrue(repeated.ok, "error=\(String(describing: repeated.error?.message))", file: file, line: line)
    XCTAssertEqual(before, "0", file: file, line: line)
    XCTAssertEqual(facts().counter, "1", "the repeated gesture should reach the app once", file: file, line: line)
  }

  @MainActor
  private func assertLatePromptWithholds(_ gesture: Gesture) throws {
    let command = fields(gesture, at: try launchAimed())
    openPromptBeforeGesture()
    let response = serveOrNote(command)
    XCTAssertNil(beforeNextGesture, "the command should run through the gesture helper")
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertInterrupted(response, mutation: "none")
    try assertDeclineThenRepeatReachesTheApp(command)
  }

  private func countNode() throws -> (generation: Int, node: SnapshotNode) {
    let snapshot = try serve(["command": "snapshot", "appBundleId": Self.bundleId])
    let generation = try XCTUnwrap(snapshot.data?.snapshotGeneration)
    let node = try XCTUnwrap(
      snapshot.data?.nodes?.first { $0.identifier == "prompt-fixture-count" },
      "the snapshot should contain the counting button"
    )
    return (generation, node)
  }

  private func tapFields(_ target: (generation: Int, node: SnapshotNode), at point: CGPoint, requireLiveHit: Bool) -> [String: Any] {
    var command = fields(.tap, at: point)
    command["snapshotGeneration"] = target.generation
    command["snapshotNodeIndex"] = target.node.index
    if requireLiveHit { command["requireLiveHit"] = true }
    return command
  }

  // MARK: - Rows

  // Positive control: each gesture, sent to the prompt itself, can press its button. Without this, an undecided
  // permission would not show that a touch was withheld.
  @MainActor
  func testControlEveryGesturePressesThePromptButton() throws {
    var monitorCalls = 0
    addUIInterruptionMonitor(withDescription: "prompt control") { _ in
      monitorCalls += 1
      return false
    }
    for gesture in Gesture.allCases {
      let point = try launchAimed()
      openPrompt()
      let origin = springboard.coordinate(withNormalizedOffset: .zero)
      let at = { (dx: Double) in origin.withOffset(CGVector(dx: point.x + dx, dy: point.y)) }
      let drag = CoordinateDrag(x: point.x - 15, y: point.y, x2: point.x + 15, y2: point.y, holdDuration: 0.06, endHold: 0.3)
      switch gesture {
      case .tap:
        at(0).tap()
      case .longPress:
        at(0).press(forDuration: 0.8)
      case .drag:
        at(-15).press(forDuration: drag.holdDuration, thenDragTo: at(15))
      case .dragWithEndHold:
        at(-15).press(
          forDuration: drag.holdDuration, thenDragTo: at(15),
          withVelocity: XCUIGestureVelocity(rawValue: drag.restingVelocity), thenHoldForDuration: 0.3
        )
      }
      let denied = waitForStatus("denied")
      note("control \(gesture.rawValue): \(facts()) monitorCalls=\(monitorCalls)")
      XCTAssertTrue(denied, "\(gesture.rawValue) should press the prompt's button")
    }
    XCTAssertEqual(monitorCalls, 0)
  }

  @MainActor
  func testCoordinateTapIsWithheld() throws {
    try assertLatePromptWithholds(.tap)
  }

  @MainActor
  func testElementTapIsWithheld() throws {
    let point = try launchAimed()
    let command = tapFields(try countNode(), at: point, requireLiveHit: true)
    openPromptBeforeGesture()
    let response = serveOrNote(command)
    XCTAssertNil(beforeNextGesture, "the command should run through the gesture helper")
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertInterrupted(response, mutation: "none")
    let label = declineButton.label
    XCTAssertTrue(try serve(["command": "systemAlertTap", "text": label]).ok)
    XCTAssertTrue(waitForStatus("denied"))
    let repeated = try serve(tapFields(try countNode(), at: point, requireLiveHit: true))
    XCTAssertTrue(repeated.ok, "error=\(String(describing: repeated.error?.message))")
    XCTAssertEqual(facts().counter, "1", "the repeated tap should reach the app once")
  }

  @MainActor
  func testLongPressIsWithheld() throws {
    try assertLatePromptWithholds(.longPress)
  }

  @MainActor
  func testDragIsWithheld() throws {
    try assertLatePromptWithholds(.drag)
  }

  @MainActor
  func testDragWithEndHoldIsWithheld() throws {
    try assertLatePromptWithholds(.dragWithEndHold)
  }

  @MainActor
  func testDoubleTapCutBeforeItsSecondTapSaysTheFirstMayHaveRun() throws {
    var command = fields(.tap, at: try launchAimed())
    command["doubleTap"] = true
    beforeNextGesture = { [unowned self] in self.openPromptBeforeGesture() }
    let response = serveOrNote(command)
    XCTAssertEqual(factsAfterReply(), .withheld(afterTouches: 1))
    assertInterrupted(response, mutation: "possible")
  }

  @MainActor
  func testDoubleTapCutBeforeItsFirstTapSendsNeither() throws {
    var command = fields(.tap, at: try launchAimed())
    command["doubleTap"] = true
    openPromptBeforeGesture()
    let response = serveOrNote(command)
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertInterrupted(response, mutation: "none")
  }

  @MainActor
  func testTapWithAnOlderSnapshotUnderAnOpenPromptIsRefused() throws {
    let point = try launchAimed()
    let command = tapFields(try countNode(), at: point, requireLiveHit: false)
    openPrompt()
    let response = serveOrNote(command)
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertRefusedUntouched(response)
  }

  // The runner must bring the app to the front first, and XCTest could answer the prompt there.
  @MainActor
  func testTapThatActivatesTheAppUnderAnOpenPromptIsRefused() throws {
    let command = fields(.tap, at: try launchAimed())
    openPrompt()
    currentApp = nil
    currentBundleId = nil
    beforeNextGesture = { [unowned self] in self.statusBeforeGesture = self.facts().description }
    let response = serveOrNote(command)
    note("before the gesture: \(statusBeforeGesture ?? "not reached")")
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertRefusedUntouched(response)
    let snapshot = try serve(["command": "snapshot", "qaReadOnly": true, "appBundleId": Self.bundleId])
    let labels = snapshot.data?.nodes?.compactMap(\.label) ?? []
    XCTAssertTrue(labels.contains(declineButton.label), "recovery's own read should show the prompt")
  }

  @MainActor
  func testTapUnderAPromptThatIsStillOpeningIsWithheld() throws {
    let command = fields(.tap, at: try launchAimed())
    beforeNextGesture = { [unowned self] in
      self.app.buttons["prompt-fixture-ask"].tap()
      XCTAssertTrue(self.waitUntil(10) { self.springboard.alerts.firstMatch.exists })
      self.waitStartedAt = ProcessInfo.processInfo.systemUptime
    }
    let response = serveOrNote(command)
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertInterrupted(response, mutation: "none")
  }

  // The ordinary tap that makes the app ask must not claim the prompt it opened itself.
  @MainActor
  func testTapThatOpensThePromptItselfSucceeds() throws {
    _ = try launchAimed()
    let ask = app.buttons["prompt-fixture-ask"].frame
    let response = serveOrNote(fields(.tap, at: CGPoint(x: ask.midX, y: ask.midY)))
    XCTAssertEqual(response?.ok, true, "error=\(String(describing: response?.error?.message))")
    XCTAssertTrue(waitUntil(5) { declineButton.exists }, "the tap should open the prompt")
    XCTAssertEqual(factsAfterReply(), .withheld)
  }
}
#endif
