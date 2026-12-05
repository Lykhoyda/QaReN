import XCTest

final class RunnerLifecycleContractTests: XCTestCase {
  func testAttachOnlyAdmitsOnlyAnExistingTarget() {
    XCTAssertTrue(runnerAttachOnlyTargetIsRunning(.runningForeground))
    XCTAssertTrue(runnerAttachOnlyTargetIsRunning(.runningBackground))
    XCTAssertTrue(runnerAttachOnlyTargetIsRunning(.runningBackgroundSuspended))
    XCTAssertFalse(runnerAttachOnlyTargetIsRunning(.notRunning))
    XCTAssertFalse(runnerAttachOnlyTargetIsRunning(.unknown))
  }

  func testMainThreadTimeoutKeepsItsTypedRunnerError() {
    let error = NSError(
      domain: QarenIosRunnerTests.RunnerErrorDomain.general,
      code: QarenIosRunnerTests.RunnerErrorCode.mainThreadExecutionTimedOut,
      userInfo: [NSLocalizedDescriptionKey: "main thread execution timed out"]
    )

    let payload = runnerErrorPayload(error)

    XCTAssertEqual(payload.code, "RUNNER_TIMEOUT")
    XCTAssertEqual(payload.message, "main thread execution timed out")
  }

  func testInteractionDelayIsOnlyWhatIsLeftOfItsWindow() {
    XCTAssertEqual(remainingInteractionDelay(0.2, since: nil, now: 10), 0)
    XCTAssertEqual(remainingInteractionDelay(0.2, since: 10, now: 10), 0.2, accuracy: 1e-9)
    XCTAssertEqual(remainingInteractionDelay(0.2, since: 10, now: 10.15), 0.05, accuracy: 1e-9)
    XCTAssertEqual(remainingInteractionDelay(0.2, since: 10, now: 11), 0)
    XCTAssertEqual(
      remainingInteractionDelay(0.2, since: 10, now: 9),
      0.2,
      "an earlier clock reading never lengthens the window"
    )
  }
}
