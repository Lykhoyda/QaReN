//
//  QarenIosRunnerTests.swift
//  QarenIosRunnerUITests
//
//  Created by Michał Pierzchała on 30/01/2026.
//

import XCTest
import Network
#if canImport(UIKit)
import UIKit
typealias RunnerImage = UIImage
#elseif canImport(AppKit)
import AppKit
typealias RunnerImage = NSImage
#endif

func runnerListenerWaitFailure(
  listenerError: String?,
  waitResult: XCTWaiter.Result
) -> String? {
  if let listenerError {
    return "runner listener failed to start: \(listenerError)"
  }
  if waitResult != .completed {
    return "runner wait ended with \(waitResult)"
  }
  return nil
}

class QarenIosRunnerTests: XCTestCase {
  enum RunnerErrorDomain {
    static let general = "QarenIosRunner"
    static let exception = "QarenIosRunner.NSException"
  }

  enum RunnerErrorCode {
    static let noResponseFromMainThread = 1
    static let commandReturnedNoResponse = 2
    static let mainThreadExecutionTimedOut = 3
    static let attachOnlyTargetUnavailable = 4
    static let bindAddressNotLocal = 5
    static let objcException = 1
  }

  static let springboardBundleId = "com.apple.springboard"
  var listener: NWListener?
  let commandJournal = CommandJournal()
  let gate = RecoveryGate(instance: RunnerEnv.instanceId())
  let ownerPromptLatch = OwnerPromptLatch()
  var doneExpectation: XCTestExpectation?
  let app = XCUIApplication()
  lazy var springboard = XCUIApplication(bundleIdentifier: Self.springboardBundleId)
  var currentApp: XCUIApplication?
  var currentBundleId: String?
  private let wedgeLock = NSLock()
  private var runnerWedged = false
  private let listenerFailureLock = NSLock()
  private var listenerStartupFailure: String?
#if RN_FAST_RUNNER_TEST_FAULTS
  var testFaultConsumed = false
  var beforeNextGesture: (() -> Void)?
  // Replaces a coordinate drag's XCTest call with a reader of the value it would receive.
  var coordinateDragStep: ((CoordinateDrag) -> Void)?
#endif
  let maxRequestBytes = 2 * 1024 * 1024
  let maxSnapshotElements = 600
  let fastSnapshotLimit = 600
#if os(iOS)
  let confirmsViewportWithTree = true
#else
  let confirmsViewportWithTree = false
#endif
  let mainThreadExecutionTimeout: TimeInterval = 30
  let appExistenceTimeout: TimeInterval = 30
  let retryCooldown: TimeInterval = 0.2
  let postSnapshotInteractionDelay: TimeInterval = 0.2
  let firstInteractionAfterActivateDelay: TimeInterval = 0.25
  let scrollInteractionIdleTimeoutDefault: TimeInterval = 1.0
  // System uptime when the latest snapshot ended; nil until one has been taken.
  var lastSnapshotEndedAt: TimeInterval?
  var currentSnapshotGeneration = 0
  var retainedFastSnapshotOptions: SnapshotOptions?
  var retainedSnapshotTargets: [Int: RetainedSnapshotTarget] = [:]
  // Set only by the latest live target check that proved movement.
  var lastMovedFrames: (
    retained: CGRect, live: CGRect,
    retainedIdentity: DispatchGuard.NodeIdentity, liveIdentity: DispatchGuard.NodeIdentity?
  )?
  // The live element the latest target check resolved with the retained frame.
  var lastLiveTarget: XCUIElement?
  // Why the last live target check was unavailable, for a strict tap's refusal.
  var lastLiveCheckUnavailable: String?
  // Identical stacked app alerts the latest live target check bound through to the front one.
  var lastAppAlertTwins: Int?
  // Open app alerts the latest tap anchor read, just before dispatch.
  var lastAppAlertsBeforeDispatch: Int?
  var appAlertInterruptions = 0
  var servingCommands = false
  var containedIssues = 0
  var gestureIssueRaised = false
  var inGesture = false
  // A system prompt this command left untouched; once it is set, the command sends no further gesture.
  var claimedPrompt: XCUIElement?
  var ledger = GestureLedger()
  private var endedRetries = false
  var lastExactTypeTarget: RecordedExactTypeTarget?
  // System uptime when activateTarget last activated the target app.
  var lastTargetActivatedAt: TimeInterval?
  let interactiveTypes: Set<XCUIElement.ElementType> = [
    .button,
    .cell,
    .checkBox,
    .collectionView,
    .link,
    .menuItem,
    .picker,
    .searchField,
    .segmentedControl,
    .slider,
    .stepper,
    .switch,
    .tabBar,
    .textField,
    .secureTextField,
    .textView
  ]
  // Keep blocker actions narrow to avoid false positives from generic hittable containers.
  let actionableTypes: Set<XCUIElement.ElementType> = [
    .button,
    .cell,
    .link,
    .menuItem,
    .checkBox,
    .switch
  ]

  func markRunnerWedged() {
    wedgeLock.lock()
    runnerWedged = true
    wedgeLock.unlock()
  }

  func isRunnerWedged() -> Bool {
    wedgeLock.lock()
    defer { wedgeLock.unlock() }
    return runnerWedged
  }

  private func recordListenerStartupFailure(_ message: String) {
    listenerFailureLock.lock()
    listenerStartupFailure = message
    listenerFailureLock.unlock()
  }

  private func currentListenerStartupFailure() -> String? {
    listenerFailureLock.lock()
    defer { listenerFailureLock.unlock() }
    return listenerStartupFailure
  }

  // MARK: - XCTest Entry

  override func setUp() {
    continueAfterFailure = true
    if RunnerEnv.isPhysical() {
      addOwnerPromptLatchMonitor()
    }
    // Claim target-app alerts untouched so XCTest's default handler never presses their cancel button.
    addUIInterruptionMonitor(withDescription: "qaren-ios-runner target app alert") { [weak self] element in
      guard let self else { return false }
      guard self.isTargetAppAlert(element) else {
        if self.claimsSystemPrompt(element) {
          self.claimedPrompt = element
          self.ledger.claim()
          return true
        }
        // A later XCTest handler may press a button that this reader cannot observe.
        self.gate.decline()
        return false
      }
      self.appAlertInterruptions += 1
      return true
    }
  }

  // XCTest interrupts the test after a UI automation issue even with continueAfterFailure, ending the listener.
  override func record(_ issue: XCTIssue) {
    guard servingCommands else { return super.record(issue) }
    containedIssues += 1
    if inGesture {
      gestureIssueRaised = true
      ledger.issue(at: ProcessInfo.processInfo.systemUptime)
      if claimedPrompt != nil { endGestureRetries() }
    }
    NSLog("RN_FAST_RUNNER_ISSUE_CONTAINED=%ld", issue.type.rawValue)
  }

  // XCTest asks for its own property before it tries a failed gesture again, and sets it when it handles an issue
  // itself. Containing the issue skips that, so a claimed gesture would be tried twice more, and a prompt that
  // closed in between would let the touch through.
  private func endGestureRetries() {
    let supported = responds(to: NSSelectorFromString("setShouldHaltWhenReceivesControl:"))
    if supported, !endedRetries {
      setValue(true, forKey: "shouldHaltWhenReceivesControl")
      endedRetries = true
    }
    NSLog("RN_FAST_RUNNER_GESTURE_RETRIES_ENDED=%d", supported ? 1 : 0)
  }

  // Left on, it makes XCTest refuse every later gesture. Callers use no `defer`: an Objective-C exception skips it.
  func allowGestures() {
    guard endedRetries else { return }
    setValue(false, forKey: "shouldHaltWhenReceivesControl")
    endedRetries = false
  }

  @discardableResult
  func nativeAction(_ kind: ReaderPrimitive, _ body: () -> Void) -> Bool {
    let before = containedIssues
    return (try? gate.counted(kind) {
      body()
      return containedIssues == before
    }) ?? false
  }

  @discardableResult
  func gesture(_ kind: ReaderPrimitive, _ body: () -> Void) -> Bool {
    monitorGesture(touch: kind != .text) { _ = nativeAction(kind, body) }
  }

  // Typing passes touch false: no test shows that XCTest withholds keys, so typing never counts as withheld.
  @discardableResult
  func monitorGesture(touch: Bool = true, _ body: () -> Void) -> Bool {
    // While commands are served XCTest's issues are contained, so the command's code runs on after a claimed
    // prompt and would send its next gesture to that prompt.
    if claimedPrompt != nil { return true }
#if RN_FAST_RUNNER_TEST_FAULTS
    if let fault = beforeNextGesture {
      beforeNextGesture = nil
      fault()
    }
#endif
    let before = containedIssues
    inGesture = true
    ledger.begin(touch: touch)
    body()
    allowGestures()
    ledger.end(at: ProcessInfo.processInfo.systemUptime)
    inGesture = false
    return containedIssues != before
  }

  private func claimsSystemPrompt(_ element: XCUIElement) -> Bool {
    var kind = SystemAlertInterruption.Kind.other
    _ = RunnerObjCExceptionCatcher.catchException({
      switch element.elementType {
      case .alert: kind = .alert
      case .sheet: kind = .sheet
      default: break
      }
    })
    return SystemAlertInterruption.claims(
      isPhysical: RunnerEnv.isPhysical(), inGesture: inGesture, kind: kind,
      isAppOwned: kind == .sheet && isTargetAppSheet(element)
    )
  }

  func isTargetAppSheet(_ element: XCUIElement) -> Bool {
    var owned = false
    _ = RunnerObjCExceptionCatcher.catchException({
      guard element.elementType == .sheet else { return }
      let frame = element.frame
      owned = (self.currentApp ?? self.app).sheets.allElementsBoundByIndex.contains { $0.frame == frame }
    })
    return owned
  }

  func isTargetAppAlert(_ element: XCUIElement) -> Bool {
    var owned = false
    _ = RunnerObjCExceptionCatcher.catchException({
      guard element.elementType == .alert else { return }
      let frame = element.frame
      owned = (self.currentApp ?? self.app).alerts.allElementsBoundByIndex.contains { $0.frame == frame }
    })
    return owned
  }

  @MainActor
  func testCommand() throws {
    doneExpectation = expectation(description: "qaren-ios-runner command handled")
    // Resolved before attaching so a refused address leaves the owner's app untouched.
    let physicalBindAddress = try RunnerEnv.isPhysical() ? resolvePhysicalBindAddress() : nil
    if RunnerEnv.isPhysical(), !RunnerEnv.attachOnly() || RunnerEnv.appPid() == nil {
      // Launching would start the runner host app on the owner's phone instead of joining their app.
      throw Self.attachOnlyOwnershipError("a physical device runner attaches only to a supplied app process")
    }
    if RunnerEnv.attachOnly() {
      guard let bundleId = RunnerEnv.appId(), !bundleId.isEmpty else {
        throw NSError(
          domain: RunnerErrorDomain.general,
          code: RunnerErrorCode.attachOnlyTargetUnavailable,
          userInfo: [
            NSLocalizedDescriptionKey:
              "RUNNER_OWNERSHIP_MISMATCH: attach-only runner target is unavailable"
          ]
        )
      }
      currentApp = try activateAttachOnlyTarget(bundleId: bundleId)
      currentBundleId = bundleId
    } else {
      nativeAction(.launch) { app.launch() }
      currentApp = app
    }
    let queue = DispatchQueue(label: "qaren-ios-runner.runner")
    let desiredPort = RunnerEnv.resolvePort()
    NSLog("RN_FAST_RUNNER_DESIRED_PORT=%d", desiredPort)
    let quiescence = QuiescenceStatus.current()
    if quiescence == .active {
      let variant = RNQuiescenceGetProbeResult() == .preEvent ? "preEvent" : "classic"
      NSLog("%@=%@", quiescence.startupMarker, variant)
    } else {
      NSLog("%@", quiescence.startupMarker)
    }
    listener = try makeRunnerListener(desiredPort: desiredPort, physicalBindAddress: physicalBindAddress)
    listener?.stateUpdateHandler = { [weak self] state in
      switch state {
      case .ready:
        NSLog("RN_FAST_RUNNER_LISTENER_READY")
        if let listenerPort = self?.listener?.port {
          NSLog("RN_FAST_RUNNER_PORT=%d", listenerPort.rawValue)
        } else {
          NSLog("RN_FAST_RUNNER_PORT_NOT_SET")
        }
      case .failed(let error):
        let detail = String(describing: error)
        self?.recordListenerStartupFailure(detail)
        NSLog("RN_FAST_RUNNER_LISTENER_FAILED=%@", detail)
        self?.doneExpectation?.fulfill()
      default:
        break
      }
    }
    listener?.newConnectionHandler = { [weak self] conn in
      conn.start(queue: queue)
      self?.handle(connection: conn)
    }
    listener?.start(queue: queue)

    guard let expectation = doneExpectation else {
      XCTFail("runner expectation was not initialized")
      return
    }
    NSLog("RN_FAST_RUNNER_WAITING")
    servingCommands = true
    let result = XCTWaiter.wait(for: [expectation], timeout: 24 * 60 * 60)
    servingCommands = false
    NSLog("RN_FAST_RUNNER_WAIT_RESULT=%@", String(describing: result))
    if let failure = runnerListenerWaitFailure(
      listenerError: currentListenerStartupFailure(),
      waitResult: result
    ) {
      XCTFail(failure)
    }
  }

  // No wildcard fallback: on a phone the runner listens only on the address the host proved reachable.
  private func resolvePhysicalBindAddress() throws -> String {
    if let address = PhysicalDeviceGuard.localBindAddress(
      RunnerEnv.bindAddress(),
      interfaceAddresses: PhysicalDeviceGuard.interfaceAddresses()
    ) {
      return address
    }
    let marker = Self.bindAddressNotLocalMarker
    recordListenerStartupFailure(marker)
    NSLog("RN_FAST_RUNNER_LISTENER_FAILED=%@", marker)
    throw NSError(
      domain: RunnerErrorDomain.general,
      code: RunnerErrorCode.bindAddressNotLocal,
      userInfo: [NSLocalizedDescriptionKey: "runner listener failed to start: \(marker)"]
    )
  }

  private func makeRunnerListener(desiredPort: UInt16, physicalBindAddress: String?) throws -> NWListener {
    if let physicalBindAddress {
      let parameters = NWParameters.tcp
      parameters.allowLocalEndpointReuse = true
      parameters.requiredLocalEndpoint = .hostPort(
        host: NWEndpoint.Host(physicalBindAddress),
        port: desiredPort > 0 ? NWEndpoint.Port(rawValue: desiredPort) ?? .any : .any
      )
      return try NWListener(using: parameters)
    }
    if desiredPort > 0, let port = NWEndpoint.Port(rawValue: desiredPort) {
      #if os(macOS)
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: port)
        return try NWListener(using: parameters)
      #else
        return try NWListener(using: .tcp, on: port)
      #endif
    }
    return try NWListener(using: .tcp)
  }
}
