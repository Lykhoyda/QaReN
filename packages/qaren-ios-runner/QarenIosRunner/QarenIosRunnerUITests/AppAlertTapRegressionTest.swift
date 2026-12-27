//
//  AppAlertTapRegressionTest.swift
//  QarenIosRunnerUITests
//

import XCTest

// An app alert in its own window must never be answered by XCTest's default interruption handler.
final class AppAlertTapRegressionTest: QarenIosRunnerTests {
  override func testCommand() throws {}

  private func command(_ json: String) throws -> Command {
    try JSONDecoder().decode(Command.self, from: Data(json.utf8))
  }

  @MainActor
  private func presentFixtureAlert() throws -> XCUIElement {
#if !os(iOS)
    throw XCTSkip("the alert fixture is iOS only")
#else
    app.launchArguments = ["-QarenIosRunnerAlertFixture"]
    app.launch()
    currentApp = app
    currentBundleId = nil
    app.buttons["alert-fixture-open"].tap()
    let alert = app.alerts["Discard changes?"]
    XCTAssertTrue(alert.waitForExistence(timeout: 10), "fixture alert should be presented")
    return alert
#endif
  }

  // UIKit runs an alert action's handler only after the dismissal finishes.
  private func waitForFixtureResult(_ expected: String) -> Bool {
    let changed = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "label == %@", expected),
      object: app.staticTexts["alert-fixture-result"]
    )
    return XCTWaiter.wait(for: [changed], timeout: 5) == .completed
  }

  @MainActor
  func testSnapshotTapOnDestructiveButtonFiresItsHandler() throws {
    _ = try presentFixtureAlert()
    let snapshot = try execute(command: command(#"{"command":"snapshot","compact":true}"#))
    guard let generation = snapshot.data?.snapshotGeneration,
          let discard = snapshot.data?.nodes?.first(where: { $0.type == "Button" && $0.label == "Discard" })
    else { return XCTFail("snapshot should contain the Discard button; error=\(String(describing: snapshot.error?.message))") }
    let x = discard.rect.x + discard.rect.width / 2
    let y = discard.rect.y + discard.rect.height / 2
    let response = try execute(command: command(
      #"{"command":"tap","x":\#(x),"y":\#(y),"snapshotNodeIndex":\#(discard.index),"snapshotGeneration":\#(generation)}"#
    ))
    XCTAssertTrue(response.ok, "tap should succeed; error=\(String(describing: response.error?.message))")
    XCTAssertTrue(waitForFixtureResult("discarded"), "the destructive handler should fire")
  }

  @MainActor
  func testCoordinateTapBehindAlertNeverPressesAnAlertButton() throws {
    let alert = try presentFixtureAlert()
    let tap = try execute(command: command(#"{"command":"tap","x":40,"y":120}"#))
    XCTAssertEqual(tap.error?.code, "APP_ALERT_INTERRUPTION")
    XCTAssertEqual(tap.error?.mutation, "none")
    // Other gestures reach the interruption monitor; XCTest records that it stayed unhandled.
    var press: Response?
    XCTExpectFailure("XCTest reports the claimed alert as still interrupting") {
      press = try? execute(command: command(#"{"command":"longPress","x":40,"y":120,"durationMs":100}"#))
    }
    XCTAssertEqual(press?.error?.code, "APP_ALERT_INTERRUPTION")
    XCTAssertEqual(press?.error?.mutation, "none")
    XCTAssertTrue(alert.exists, "no alert button may be pressed on the caller's behalf")
    alert.buttons["Discard"].tap()
    XCTAssertTrue(waitForFixtureResult("discarded"), "only the explicit Discard tap may answer the alert")
  }

  // As in a real run: XCTest's issues are contained, so XCTest does not end the command at a stopped gesture.
  private func serve(_ json: String) throws -> Response {
    let command = try self.command(json)
    servingCommands = true
    defer { servingCommands = false }
    return try execute(command: command)
  }

  // README "Double tap": the reply never says that nothing was sent once the first tap went out.
  @MainActor
  func testDoubleTapStoppedByTheAlertItsFirstTapOpenedSaysATapMayHaveRun() throws {
#if !os(iOS)
    throw XCTSkip("the alert fixture is iOS only")
#else
    app.launchArguments = ["-QarenIosRunnerAlertFixture"]
    app.launch()
    currentApp = app
    currentBundleId = nil
    let button = app.buttons["alert-fixture-open-top"]
    let point = CGPoint(x: button.frame.midX, y: button.frame.midY)
    let response = try serve(#"{"command":"tap","doubleTap":true,"x":\#(point.x),"y":\#(point.y)}"#)
    let alert = app.alerts.firstMatch
    XCTAssertFalse(alert.frame.contains(point), "the second tap should meet the alert as an interruption")
    alert.buttons["Keep editing"].tap()
    XCTAssertEqual(button.value as? String, "1", "only the first tap should reach the app")
    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.mutation, "possible")
#endif
  }

  private static let bundleId = "dev.lykhoyda.rndevagent.fastrunner"

  @MainActor
  private func presentErrorAlerts(_ button: String, count: Int) throws {
#if !os(iOS)
    throw XCTSkip("the alert fixture is iOS only")
#else
    app.launchArguments = ["-QarenIosRunnerAlertFixture"]
    app.launch()
    currentApp = app
    currentBundleId = Self.bundleId
    app.buttons[button].tap()
    let shown = XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == %d", count), object: app.alerts)
    XCTAssertEqual(XCTWaiter.wait(for: [shown], timeout: 10), .completed, "\(count) fixture alerts should be presented")
    // The front alert's presentation animation must settle before its frame is read.
    let settled = XCTNSPredicateExpectation(predicate: NSPredicate { [app] _, _ in
      app.alerts.buttons.allElementsBoundByIndex.contains { $0.label == "OK" && $0.isHittable }
    }, object: nil)
    XCTAssertEqual(XCTWaiter.wait(for: [settled], timeout: 5), .completed)
#endif
  }

  // The fast snapshot the core takes before a tap, and the OK button in it.
  private func snapshotOK() throws -> (generation: Int, node: SnapshotNode) {
    let snapshot = try execute(command: command(#"{"command":"snapshot","appBundleId":"\#(Self.bundleId)"}"#))
    let generation = try XCTUnwrap(snapshot.data?.snapshotGeneration, "error=\(String(describing: snapshot.error?.message))")
    let ok = try XCTUnwrap(snapshot.data?.nodes?.first(where: { $0.type == "Button" && $0.label == "OK" }), "snapshot should contain the OK button")
    return (generation, ok)
  }

  private func tapOK() throws -> Response {
    let (generation, ok) = try snapshotOK()
    return try execute(command: command(
      #"{"command":"tap","x":\#(ok.rect.x + ok.rect.width / 2),"y":\#(ok.rect.y + ok.rect.height / 2),"snapshotNodeIndex":\#(ok.index),"snapshotGeneration":\#(generation)}"#
    ))
  }

  @MainActor
  func testSnapshotTapOnALoneOKAnswersItsAlert() throws {
    try presentErrorAlerts("alert-fixture-open-error", count: 1)
    let tap = try tapOK()
    XCTAssertTrue(tap.ok, "tap should succeed; error=\(String(describing: tap.error?.message))")
    XCTAssertNil(tap.data?.appAlertTwins)
    XCTAssertEqual(tap.data?.appAlertsBeforeDispatch, 1)
    XCTAssertEqual(tap.data?.appAlertsAfterDispatch, 0)
    XCTAssertTrue(waitForFixtureResult("ok"))
    XCTAssertEqual(app.alerts.count, 0)
  }

  @MainActor
  func testLabelProvenanceReadsThroughIdenticalStackedAlerts() throws {
    try presentErrorAlerts("alert-fixture-open-stacked", count: 2)
    let (generation, ok) = try snapshotOK()
    let read = try execute(command: command(
      #"{"command":"snapshot","platformPresence":true,"presenceBudgetMs":8000,"appBundleId":"\#(Self.bundleId)","snapshotGeneration":\#(generation),"labelProvenance":[\#(ok.index)]}"#
    ))
    XCTAssertEqual(read.data?.labelProvenanceDiagnostics?.outcome, "available")
    XCTAssertEqual(read.data?.labelProvenanceDiagnostics?.appAlertTwins, 2)
    XCTAssertEqual(read.data?.labelProvenance?.map(\.index), [ok.index])
    XCTAssertEqual(app.alerts.count, 2, "a read never answers an alert")
  }

  @MainActor
  func testEachTapOnIdenticalStackedAlertsAnswersOnlyTheFrontOne() throws {
    try presentErrorAlerts("alert-fixture-open-stacked", count: 2)
    let first = try tapOK()
    XCTAssertTrue(first.ok, "first tap should succeed; error=\(String(describing: first.error?.message))")
    XCTAssertEqual(first.data?.appAlertTwins, 2)
    XCTAssertEqual(first.data?.appAlertsBeforeDispatch, 2)
    XCTAssertEqual(first.data?.appAlertsAfterDispatch, 1)
    XCTAssertTrue(waitForFixtureResult("ok1"), "the newest alert is in front")
    let one = XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == 1"), object: app.alerts)
    XCTAssertEqual(XCTWaiter.wait(for: [one], timeout: 5), .completed, "one alert stays open")
    let second = try tapOK()
    XCTAssertTrue(second.ok, "second tap should succeed; error=\(String(describing: second.error?.message))")
    XCTAssertNil(second.data?.appAlertTwins)
    XCTAssertEqual(second.data?.appAlertsBeforeDispatch, 1)
    XCTAssertEqual(second.data?.appAlertsAfterDispatch, 0)
    XCTAssertTrue(waitForFixtureResult("ok0"))
    XCTAssertEqual(app.alerts.count, 0)
  }
}
