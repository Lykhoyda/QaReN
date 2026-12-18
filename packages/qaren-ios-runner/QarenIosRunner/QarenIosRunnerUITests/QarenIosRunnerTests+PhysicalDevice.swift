import XCTest

extension QarenIosRunnerTests {
  static let bindAddressNotLocalMarker = "bind-address-not-local"

  static let ownerPromptPresentResponse = Response(ok: false, error: ErrorPayload(
    code: "IOS_OWNER_PROMPT_PRESENT",
    message: "IOS_OWNER_PROMPT_PRESENT: a system prompt is open on the device; it was left for the owner and no command was performed.",
    mutation: "none"
  ))

  // A prompt that arrives with a gesture leaves open whether the gesture reached the app first.
  static let ownerPromptDuringGestureResponse = Response(ok: false, error: ErrorPayload(
    code: "IOS_OWNER_PROMPT_PRESENT",
    message: "IOS_OWNER_PROMPT_PRESENT: a system prompt opened on the device during the gesture, which may have been performed; the prompt was left for the owner.",
    mutation: "possible"
  ))

  static let physicalReadOnlyResponse = Response(ok: false, error: ErrorPayload(
    code: "IOS_PHYSICAL_READ_ONLY",
    message: "IOS_PHYSICAL_READ_ONLY: on a physical iPhone QaReN only reads the screen, scrolls, and taps the testIDs this run listed; the command was not performed.",
    mutation: "none"
  ))

  static let physicalOwnershipMismatchResponse = Response(ok: false, error: ErrorPayload(
    code: "RUNNER_OWNERSHIP_MISMATCH",
    message: "RUNNER_OWNERSHIP_MISMATCH: the app process is not the one this run attached to; no command was performed.",
    mutation: "none"
  ))

  static let ownershipLostDuringGestureResponse = Response(ok: false, error: ErrorPayload(
    code: "RUNNER_OWNERSHIP_MISMATCH",
    message: "RUNNER_OWNERSHIP_MISMATCH: the app process changed during the gesture, which may have been performed.",
    mutation: "possible"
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

  // `attempted` is true after a failed attempt: the gesture was admitted then, and its refusal may no
  // longer claim that nothing was sent.
  func physicalCommandRefusal(_ command: Command, attempted: Bool = false) -> Response? {
    let appId = RunnerEnv.appId()
    let gesture = !PhysicalDeviceGuard.isReadOnly(command.command)
    let navigates = gesture && (attempted || PhysicalDeviceGuard.admitsNavigation(
      command,
      targets: RunnerEnv.navigationTargets(),
      generation: currentSnapshotGeneration,
      node: { self.retainedSnapshotTargets[$0] }
    ))
    let decision = PhysicalDeviceGuard.commandDecision(
      command: command.command,
      navigates: navigates,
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
      return gesture && attempted ? Self.ownerPromptDuringGestureResponse : Self.ownerPromptPresentResponse
    case .ownershipMismatch:
      NSLog("RN_FAST_RUNNER_OWNERSHIP_MISMATCH command=%@", command.command.rawValue)
      return gesture && attempted ? Self.ownershipLostDuringGestureResponse : Self.physicalOwnershipMismatchResponse
    }
  }
}
