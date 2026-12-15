import XCTest

extension QarenIosRunnerTests {
  static let bindAddressNotLocalMarker = "bind-address-not-local"

  static let ownerPromptPresentResponse = Response(ok: false, error: ErrorPayload(
    code: "IOS_OWNER_PROMPT_PRESENT",
    message: "IOS_OWNER_PROMPT_PRESENT: a system prompt is open on the device; it was left for the owner and no command was performed.",
    mutation: "none"
  ))

  static let physicalReadOnlyResponse = Response(ok: false, error: ErrorPayload(
    code: "IOS_PHYSICAL_READ_ONLY",
    message: "IOS_PHYSICAL_READ_ONLY: QaReN only reads a physical iPhone's screen; the command was not performed.",
    mutation: "none"
  ))

  static let physicalOwnershipMismatchResponse = Response(ok: false, error: ErrorPayload(
    code: "RUNNER_OWNERSHIP_MISMATCH",
    message: "RUNNER_OWNERSHIP_MISMATCH: the app process is not the one this run attached to; no command was performed.",
    mutation: "none"
  ))

  static func attachOnlyOwnershipError(_ detail: String) -> NSError {
    NSError(
      domain: RunnerErrorDomain.general,
      code: RunnerErrorCode.attachOnlyTargetUnavailable,
      userInfo: [NSLocalizedDescriptionKey: "RUNNER_OWNERSHIP_MISMATCH: \(detail)"]
    )
  }

  // XCTest runs the most recently added monitor first, so this one sees only what the target-app
  // monitor declined. It claims the prompt untouched: a declined prompt reaches XCTest's default
  // handler, which presses its cancel button, and on the phone the owner answers it, not the run.
  func addOwnerPromptLatchMonitor() {
    addUIInterruptionMonitor(withDescription: "qaren-ios-runner owner prompt latch") { [weak self] element in
      guard let self, !self.isTargetAppAlert(element) else { return false }
      if !self.ownerPromptLatch.isLatched {
        NSLog("RN_FAST_RUNNER_OWNER_PROMPT_LATCHED")
      }
      self.ownerPromptLatch.latch()
      return true
    }
  }

  func observedAttachedProcessIdentifier(bundleId: String) -> Int? {
    var processIdentifier: Int?
    _ = RunnerObjCExceptionCatcher.catchException({
      let target = (self.currentBundleId == bundleId ? self.currentApp : nil)
        ?? XCUIApplication(bundleIdentifier: bundleId)
      guard runnerAttachOnlyTargetIsRunning(target.state) else { return }
      processIdentifier = self.observedProcessIdentifier(target)
    })
    return processIdentifier
  }

  func physicalCommandRefusal(_ command: Command) -> Response? {
    let appId = RunnerEnv.appId()
    let decision = PhysicalDeviceGuard.commandDecision(
      command: command.command,
      requestedBundleId: command.appBundleId,
      appId: appId,
      promptLatched: ownerPromptLatch.isLatched,
      expectedPid: RunnerEnv.appPid(),
      observedPid: { appId.flatMap { self.observedAttachedProcessIdentifier(bundleId: $0) } }
    )
    switch decision {
    case .proceed:
      return nil
    case .readOnly:
      NSLog("RN_FAST_RUNNER_PHYSICAL_READ_ONLY command=%@", command.command.rawValue)
      return Self.physicalReadOnlyResponse
    case .ownerPromptPresent:
      return Self.ownerPromptPresentResponse
    case .ownershipMismatch:
      NSLog("RN_FAST_RUNNER_OWNERSHIP_MISMATCH command=%@", command.command.rawValue)
      return Self.physicalOwnershipMismatchResponse
    }
  }
}
