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
  // The client gives up on a tap, drag or back after 10 s, and on a snapshot after 35 s.
  private static let replyLimit: TimeInterval = 8
  private static let snapshotReplyLimit: TimeInterval = 30
  // A prompt ignores touches just after it opens, while its button already reads as hittable. The control row, not
  // this number, shows that a prompt takes touches after it; every row shares it.
  private static let settleTime: TimeInterval = 1.0
  private static let declineLabels = ["Don’t Allow", "Don't Allow"]
  private static let decline = NSPredicate(format: "label IN %@", declineLabels)
  // The centre of the prompt's "Don't Allow", read once from a real prompt.
  private static var aim: CGPoint?

  // When the running command's wait began: at the hook's end, or at the command's start without a hook.
  private var waitStartedAt: TimeInterval = 0
  private var factsBeforeGesture: Facts?
  // An assertion inside `beforeNextGesture` is contained like any issue of a served command, so the hook leaves
  // the name of its failed check here and the row fails after the reply.
  private var failedCheck: String?
  // Names the control's pass in front of a failed check.
  private var passName = ""
  // Counts the failures of the late-reply row, which are expected there; nil in every other row.
  private var lateReplies: Int?

  // The fixture was not in the state the row needs, so the row says nothing about the runner.
  private struct NoResult: Error, CustomStringConvertible {
    let check: String
    var description: String { "no result: \(check)" }
  }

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

  override func record(_ issue: XCTIssue) {
    if let count = lateReplies, !servingCommands { lateReplies = count + 1 } else { super.record(issue) }
  }

  override func tearDown() {
    beforeNextGesture = nil
    if let check = closePrompt() { XCTFail("the prompt should be closed after the row: \(check)") }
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

  private func noResult(_ check: String) -> NoResult {
    note("\(passName)no result: \(check)")
    return NoResult(check: check)
  }

  // Each helper below returns the name of the check that failed, or nil.
  private func closePrompt() -> String? {
    guard springboard.alerts.count > 0 else { return nil }
    Thread.sleep(forTimeInterval: Self.settleTime)
    guard declineButton.exists else { return "the open alert has no \"Don't Allow\"" }
    declineButton.tap()
    return waitUntil(10) { springboard.alerts.count == 0 } ? nil : "a declined prompt stayed open"
  }

  @MainActor
  private func launchFixture(at point: CGPoint) throws {
    // A reset and a new launch leave an older prompt open, and the permission still reads undecided then.
    if let check = closePrompt() { throw noResult(check) }
    // Resetting ends the app, so it comes before the launch.
    app.resetAuthorizationStatus(for: .location)
    app.launchArguments = ["-QarenIosRunnerPromptFixture", "\(point.x),\(point.y)"]
    app.launch()
    currentApp = app
    currentBundleId = Self.bundleId
    guard waitForStatus("undecided") else { throw noResult("the permission did not start undecided") }
    guard counter == "0" else { throw noResult("the counter did not start at 0") }
  }

  private var counter: String { app.staticTexts["prompt-fixture-counter"].label }

  private func waitForStatus(_ expected: String) -> Bool {
    waitUntil(10) { app.staticTexts["prompt-fixture-status"].label == expected }
  }

  // With no older prompt open, XCTest answers no interruption here: the prompt opens after this tap is sent.
  private func openPrompt(afterTouches touches: Int = 0) -> String? {
    guard springboard.alerts.count == 0 else { return "an older prompt is open" }
    app.buttons["prompt-fixture-ask"].tap()
    guard waitUntil(10, { declineButton.exists && declineButton.isHittable }) else {
      return "no location prompt opened; run through scripts/test-native-ios.sh, which gives the host app its usage text"
    }
    let seenAt = ProcessInfo.processInfo.systemUptime
    Thread.sleep(forTimeInterval: Self.settleTime)
    guard springboard.alerts.count == 1 else { return "not exactly one alert is open" }
    guard declineButton.isHittable else { return "the prompt's button is not hittable" }
    let frame = declineButton.frame
    guard !frame.isEmpty else { return "the prompt's button has no frame" }
    if let aim = Self.aim, abs(frame.midX - aim.x) > 1 || abs(frame.midY - aim.y) > 1 {
      return "the prompt's button moved away from the aim"
    }
    let read = facts()
    guard read == .withheld(afterTouches: touches) else { return "the settled prompt reads \(read)" }
    note("settled \(String(format: "%.2f", ProcessInfo.processInfo.systemUptime - seenAt)) s after the first hittable look")
    return nil
  }

  @MainActor
  private func launchAimed() throws -> CGPoint {
    if let aim = Self.aim {
      try launchFixture(at: aim)
      return aim
    }
    try launchFixture(at: CGPoint(x: 200, y: 600))
    if let check = openPrompt() { throw noResult(check) }
    let frame = declineButton.frame
    let aim = CGPoint(x: frame.midX.rounded(), y: frame.midY.rounded())
    note("prompt button frame \(frame)")
    Self.aim = aim
    try launchFixture(at: aim)
    return aim
  }

  private func openPromptBeforeGesture(afterTouches touches: Int = 0) {
    beforeNextGesture = { [unowned self] in self.endHook(self.openPrompt(afterTouches: touches)) }
  }

  // The activity log is read from the "hook end" note on, so nothing may follow it here.
  private func endHook(_ check: String?) {
    if let check { failedCheck = noResult(check).check }
    waitStartedAt = ProcessInfo.processInfo.systemUptime
    note("hook end")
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
  private func serve(_ fields: [String: Any], limit: TimeInterval = replyLimit) throws -> Response {
    let command = try JSONDecoder().decode(Command.self, from: JSONSerialization.data(withJSONObject: fields))
    note("start command=\(command.command.rawValue)")
    waitStartedAt = ProcessInfo.processInfo.systemUptime
    servingCommands = true
    let served = Result { try execute(command: command) }
    servingCommands = false
    let response = try served.get()
    let waited = ProcessInfo.processInfo.systemUptime - waitStartedAt
    note("command=\(command.command.rawValue) ok=\(response.ok) code=\(response.error?.code ?? "-") "
      + "mutation=\(response.error?.mutation ?? "-") seconds=\(String(format: "%.2f", waited))")
    XCTAssertLessThan(waited, limit, "the client would have given up on this reply")
    return response
  }

  private func serveOrNote(_ fields: [String: Any]) throws -> Response? {
    var response: Response?
    do {
      response = try serve(fields)
    } catch {
      note("command threw \(error)")
      XCTFail("the command should reply, not throw: \(error)")
    }
    if let failedCheck { throw NoResult(check: failedCheck) }
    return response
  }

  private func facts() -> Facts {
    Facts(
      status: app.staticTexts["prompt-fixture-status"].label,
      promptOpen: declineButton.exists,
      counter: counter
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
    let response = try serveOrNote(command)
    XCTAssertNil(beforeNextGesture, "the command should run through the gesture helper")
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertInterrupted(response, mutation: "none")
    try assertDeclineThenRepeatReachesTheApp(command)
  }

  private func countNode() throws -> (generation: Int, node: SnapshotNode) {
    let snapshot = try serve(["command": "snapshot", "appBundleId": Self.bundleId], limit: Self.snapshotReplyLimit)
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
    // A pass that fails does not hide the others.
    for gesture in Gesture.allCases {
      passName = "control \(gesture.rawValue): "
      do {
        let point = try launchAimed()
        let callsBefore = monitorCalls
        if let check = openPrompt() { throw noResult(check) }
        pressPrompt(gesture, at: point)
        let denied = waitForStatus("denied")
        // A prompt that is closing may still be listed.
        let closed = denied && waitUntil(10) { springboard.alerts.count == 0 }
        let read = facts()
        let calls = monitorCalls - callsBefore
        note("\(passName)\(read) monitorCalls=\(calls)")
        XCTAssertTrue(denied, "\(gesture.rawValue) should press the prompt's button")
        XCTAssertTrue(closed, "\(gesture.rawValue) should close the prompt")
        XCTAssertEqual(read.counter, "0", "\(gesture.rawValue) should not reach the app")
        XCTAssertEqual(calls, 0, "XCTest should not answer the prompt during \(gesture.rawValue)")
      } catch {
        XCTFail("\(passName)\(error)")
      }
    }
  }

  // The served gestures' own point and parameters, sent through SpringBoard.
  private func pressPrompt(_ gesture: Gesture, at point: CGPoint) {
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
    let response = try serveOrNote(command)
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
    beforeNextGesture = { [unowned self] in self.openPromptBeforeGesture(afterTouches: 1) }
    let response = try serveOrNote(command)
    XCTAssertEqual(factsAfterReply(), .withheld(afterTouches: 1))
    assertInterrupted(response, mutation: "possible")
  }

  @MainActor
  func testDoubleTapCutBeforeItsFirstTapSendsNeither() throws {
    var command = fields(.tap, at: try launchAimed())
    command["doubleTap"] = true
    openPromptBeforeGesture()
    let response = try serveOrNote(command)
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertInterrupted(response, mutation: "none")
  }

  @MainActor
  func testTapWithAnOlderSnapshotUnderAnOpenPromptIsRefused() throws {
    let point = try launchAimed()
    let command = tapFields(try countNode(), at: point, requireLiveHit: false)
    if let check = openPrompt() { throw noResult(check) }
    let response = try serveOrNote(command)
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertRefusedUntouched(response)
  }

  // The runner must bring the app to the front first. It claims no prompt there, because XCTest answers none.
  @MainActor
  func testTapThatActivatesTheAppUnderAnOpenPromptIsRefused() throws {
    let command = fields(.tap, at: try launchAimed())
    if let check = openPrompt() { throw noResult(check) }
    currentApp = nil
    currentBundleId = nil
    beforeNextGesture = { [unowned self] in self.factsBeforeGesture = self.facts() }
    let response = try serveOrNote(command)
    note("before the gesture: \(factsBeforeGesture?.description ?? "not reached")")
    if let factsBeforeGesture {
      XCTAssertEqual(factsBeforeGesture, .withheld, "bringing the app to the front should leave the prompt alone")
    }
    XCTAssertEqual(factsAfterReply(), .withheld)
    assertRefusedUntouched(response)
    let shown = try declineLabelInRecoverysRead()
    note("recovery's read shows the prompt: \(shown != nil)")
    XCTAssertNotNil(shown, "recovery's own read should show the prompt")
  }

  private func declineLabelInRecoverysRead() throws -> String? {
    let snapshot = try serve(
      ["command": "snapshot", "qaReadOnly": true, "appBundleId": Self.bundleId], limit: Self.snapshotReplyLimit
    )
    return snapshot.data?.nodes?.compactMap(\.label).first { Self.declineLabels.contains($0) }
  }

  // The prompt gets no time to settle here and may ignore a touch that was sent, so an undecided permission alone
  // proves nothing: only the activity log shows such a touch. The decline is the earliest one the recovery can send.
  @MainActor
  func testTapUnderAPromptThatIsStillOpeningIsWithheld() throws {
    let command = fields(.tap, at: try launchAimed())
    beforeNextGesture = { [unowned self] in self.endHook(self.openPromptWithoutSettling()) }
    let response = try serveOrNote(command)
    let read = facts()
    let shown = try declineLabelInRecoverysRead()
    note("step 2: \(read) shown=\(shown != nil)")
    let declined = try serve(["command": "systemAlertTap", "text": shown ?? Self.declineLabels[0]])
    let closed = declined.data?.alertClosed == true
    let denied = waitForStatus("denied")
    let before = counter
    let repeated = try serve(command)
    let after = counter
    note("step 3: alertClosed=\(closed) denied=\(denied) before=\(before) after=\(after)")
    assertInterrupted(response, mutation: "none")
    XCTAssertEqual(read, .withheld)
    XCTAssertNotNil(shown, "recovery's own read should show the prompt")
    XCTAssertTrue(closed, "the decline should close the prompt")
    XCTAssertTrue(denied, "the decline should deny the permission")
    XCTAssertEqual(before, "0")
    XCTAssertTrue(repeated.ok, "error=\(String(describing: repeated.error?.message))")
    XCTAssertEqual(after, "1", "the repeated tap should reach the app once")
  }

  private func openPromptWithoutSettling() -> String? {
    guard springboard.alerts.count == 0 else { return "an older prompt is open" }
    let askedAt = ProcessInfo.processInfo.systemUptime
    app.buttons["prompt-fixture-ask"].tap()
    guard waitUntil(10, { springboard.alerts.firstMatch.exists }) else { return "no location prompt opened" }
    note("hook returns \(String(format: "%.2f", ProcessInfo.processInfo.systemUptime - askedAt)) s after the ask tap began")
    return nil
  }

  // The ordinary tap that makes the app ask must not claim the prompt it opened itself.
  @MainActor
  func testTapThatOpensThePromptItselfSucceeds() throws {
    _ = try launchAimed()
    let ask = app.buttons["prompt-fixture-ask"].frame
    let response = try serveOrNote(fields(.tap, at: CGPoint(x: ask.midX, y: ask.midY)))
    XCTAssertEqual(response?.ok, true, "error=\(String(describing: response?.error?.message))")
    XCTAssertTrue(waitUntil(5) { declineButton.exists }, "the tap should open the prompt")
    XCTAssertEqual(factsAfterReply(), .withheld)
  }

  // Intent: after an Open link line QaReN answers only the system question that names the app under test.
  @MainActor
  func testAnAnswerThatNamesAnotherTitleLeavesThePromptOpen() throws {
    _ = try launchAimed()
    if let check = openPrompt() { throw noResult(check) }
    let answer = ["command": "systemAlertTap", "text": declineButton.label]
    let title = springboard.alerts.firstMatch.label
    let other = try serve(answer.merging(["alertTitle": "Open in “Another app”?"]) { $1 })
    XCTAssertEqual(factsAfterReply(), .withheld)
    XCTAssertEqual(other.error?.code, "SYSTEM_ALERT_TITLE_MISMATCH")
    XCTAssertEqual(other.error?.mutation, "none")
    let named = try serve(answer.merging(["alertTitle": title]) { $1 })
    XCTAssertTrue(named.ok, "error=\(String(describing: named.error?.message))")
    XCTAssertTrue(waitForStatus("denied"), "the answer that names the prompt should deny the permission")
  }

  // The reply limit of every other row is worth nothing if its failure is contained like a served command's issue.
  @MainActor
  func testAReplyPastItsLimitFailsTheRow() throws {
    try launchFixture(at: CGPoint(x: 200, y: 600))
    var counted = 0
    do {
      lateReplies = 0
      // An error thrown by the command must reach XCTest, so the counting ends before it leaves this scope.
      defer {
        counted = lateReplies ?? 0
        lateReplies = nil
      }
      _ = try serve(["command": "uptime", "appBundleId": Self.bundleId], limit: 0)
    }
    note("late replies counted: \(counted)")
    XCTAssertEqual(counted, 1)
  }
}
#endif
