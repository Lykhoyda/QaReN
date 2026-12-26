import XCTest

// Intent: a system prompt that opens just before a touch is never answered by XCTest, and "nothing was sent" is
// said only when every gesture of the command was withheld.
final class SystemAlertInterruptionTests: XCTestCase {
  private func claims(
    isPhysical: Bool = false, inGesture: Bool = true, inTouchActivation: Bool = false,
    kind: SystemAlertInterruption.Kind = .alert, isAppOwned: Bool = false
  ) -> Bool {
    SystemAlertInterruption.claims(
      isPhysical: isPhysical, inGesture: inGesture, inTouchActivation: inTouchActivation,
      kind: kind, isAppOwned: isAppOwned
    )
  }

  func testClaimsEveryForeignAlertAndSheetDuringAGesture() {
    XCTAssertTrue(claims())
    XCTAssertTrue(claims(kind: .sheet))
  }

  func testLeavesTheAppsOwnAlertAndSheetToTheirOwnRules() {
    XCTAssertFalse(claims(isAppOwned: true))
    XCTAssertFalse(claims(kind: .sheet, isAppOwned: true))
  }

  func testNeverClaimsABanner() {
    XCTAssertFalse(claims(kind: .other))
  }

  func testNeverClaimsOnAPhone() {
    XCTAssertFalse(claims(isPhysical: true))
    XCTAssertFalse(claims(isPhysical: true, inGesture: false, inTouchActivation: true))
  }

  func testOutsideAGestureClaimsOnlyWhileATouchCommandActivatesTheApp() {
    XCTAssertFalse(claims(inGesture: false))
    XCTAssertTrue(claims(inGesture: false, inTouchActivation: true))
  }

  // Runs the wait on a fake clock; each look costs `lookSeconds` and the last answer repeats.
  private func wait(
    _ answers: [SystemAlertInterruption.Look], lookSeconds: TimeInterval = 0
  ) -> (outcome: SystemAlertInterruption.Outcome, looks: Int, elapsed: TimeInterval) {
    var clock: TimeInterval = 100
    var looks = 0
    let outcome = SystemAlertInterruption.waitUntilUsable(
      timeout: 2, poll: 0.125, now: { clock }, sleep: { clock += $0 },
      look: {
        defer { looks += 1 }
        clock += lookSeconds
        return answers[min(looks, answers.count - 1)]
      }
    )
    return (outcome, looks, clock - 100)
  }

  func testWaitEndsAtTheFirstUsableButton() {
    let atOnce = wait([.usable])
    XCTAssertEqual(atOnce.outcome, .usable)
    XCTAssertEqual(atOnce.elapsed, 0)
    let fourth = wait([.present, .absent, .present, .usable])
    XCTAssertEqual(fourth.outcome, .usable)
    XCTAssertEqual(fourth.looks, 4)
  }

  func testWaitEndsWhenThePromptTurnsOutToBeTheAppsOwn() {
    let result = wait([.present, .appOwned])
    XCTAssertEqual(result.outcome, .appOwned)
    XCTAssertEqual(result.looks, 2)
  }

  func testTheLastLookDecidesAfterTwoSeconds() {
    let unusable = wait([.absent, .present])
    XCTAssertEqual(unusable.outcome, .unusable)
    XCTAssertEqual(unusable.elapsed, 2)
    let gone = wait([.present, .absent])
    XCTAssertEqual(gone.outcome, .gone)
    XCTAssertEqual(gone.elapsed, 2)
  }

  func testASlowLookNeverStartsAnotherPastTheTimeout() {
    let result = wait([.absent, .present, .usable], lookSeconds: 1.5)
    XCTAssertEqual(result.looks, 2)
    XCTAssertEqual(result.outcome, .unusable)
  }

  private func mutation(_ steps: (inout GestureLedger) -> Void) -> String {
    var ledger = GestureLedger()
    steps(&ledger)
    return ledger.mutation
  }

  private func withhold(_ ledger: inout GestureLedger) {
    ledger.begin(touch: true)
    ledger.claim()
    ledger.end(issue: true)
  }

  private func finish(_ ledger: inout GestureLedger) {
    ledger.begin(touch: true)
    ledger.end(issue: false)
  }

  func testNothingWasSentOnlyWhenEveryGestureWasWithheld() {
    XCTAssertEqual(mutation { _ in }, "none")
    XCTAssertEqual(mutation { withhold(&$0) }, "none")
    XCTAssertEqual(mutation { withhold(&$0); withhold(&$0) }, "none")
  }

  func testAGestureThatMayHaveRunIsNeverCalledWithheld() {
    XCTAssertEqual(
      mutation { $0.begin(touch: true); $0.end(issue: true); withhold(&$0) }, "possible",
      "an issue without a claim"
    )
    XCTAssertEqual(
      mutation { $0.begin(touch: true); $0.claim(); $0.end(issue: false) }, "possible",
      "a claimed gesture that finished"
    )
    XCTAssertEqual(mutation { finish(&$0); withhold(&$0) }, "possible", "a finished keyboard hide")
    XCTAssertEqual(
      mutation { $0.begin(touch: false); $0.claim(); $0.end(issue: true) }, "possible",
      "claimed typing"
    )
    XCTAssertEqual(mutation { finish(&$0); $0.claim() }, "possible", "a claim after a finished gesture")
    XCTAssertEqual(
      mutation { $0.begin(touch: true); $0.claim(); withhold(&$0) }, "possible",
      "a gesture still open when the next one began"
    )
  }
}
