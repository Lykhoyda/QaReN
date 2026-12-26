import CoreGraphics
import XCTest

// MARK: - Wire Models

enum CommandType: String, Codable, CaseIterable {
  case tap
  case hitProbe
  case mouseClick
  case tapSeries
  case longPress
  case interactionFrame
  case drag
  case dragSeries
  case remotePress
  case type
  case verifyInput
  case swipe
  case findText
  case readText
  case snapshot
  case screenshot
  case back
  case backInApp
  case backSystem
  case home
  case rotate
  case appSwitcher
  case keyboardDismiss
  case systemAlertTap
  case pinch
  case isScreenStatic
  case uptime
  case status
  case shutdown
}

struct Command: Codable {
  let command: CommandType
  let commandId: String?
  let appBundleId: String?
  let text: String?
  // The exact title of the only system alert that systemAlertTap may tap.
  var alertTitle: String? = nil
  let delayMs: Int?
  let clearFirst: Bool?
  let action: String?
  let x: Double?
  let y: Double?
  let button: String?
  let remoteButton: String?
  let count: Double?
  let intervalMs: Double?
  let doubleTap: Bool?
  let pauseMs: Double?
  let pattern: String?
  let x2: Double?
  let y2: Double?
  let durationMs: Double?
  let direction: String?
  let orientation: String?
  let scale: Double?
  let interactiveOnly: Bool?
  let compact: Bool?
  let depth: Int?
  let scope: String?
  let raw: Bool?
  var platformPresence: Bool? = nil
  var qaReadOnly: Bool? = nil
  var presenceBudgetMs: Int? = nil
  var labelProvenance: [Int]? = nil
  let fullscreen: Bool?
  var guardKeyboard: Bool? = nil
  var targetBounds: SnapshotRect? = nil
  var snapshotGeneration: Int? = nil
  var snapshotNodeIndex: Int? = nil
  var snapshotElementType: String? = nil
  var snapshotLabel: String? = nil
  var snapshotIdentifier: String? = nil
  var keyboardStateAtSnapshot: Bool? = nil
  // Declared exact-input focus point and bounded focus wait.
  var focusX: Double? = nil
  var focusY: Double? = nil
  var focusWaitMs: Int? = nil
  var focused: Bool? = nil
  // Tap or focus only when the live hit read proves the target hittable.
  var requireLiveHit: Bool? = nil
  var prepareReplacement: Bool? = nil
  var replacementDeleteCount: Int? = nil
  var operationToken: String? = nil
  // A drag asking an end hold ends at rest: it moves slowly, then holds still this long before lifting.
  var endHoldMs: Double? = nil
}

extension Command {
  static let maxDragEndHold: TimeInterval = 2

  // Only a drag asking a positive end hold gets one, at most two seconds.
  var dragEndHold: TimeInterval? {
    guard command == .drag, let endHoldMs, endHoldMs > 0 else { return nil }
    return min(endHoldMs / 1000.0, Self.maxDragEndHold)
  }
}

// What the last step before XCTest receives for one coordinate drag.
struct CoordinateDrag {
  let x: Double
  let y: Double
  let x2: Double
  let y2: Double
  let holdDuration: TimeInterval
  let endHold: TimeInterval?

  static let restingPointsPerSecond: Double = 100
  static let maxRestingMove: TimeInterval = 4

  // XCTest lifts with the move's speed even after the hold, so a drag ending at rest moves slowly;
  // a long one speeds up only enough to finish its move within four seconds.
  var restingVelocity: Double {
    max(Self.restingPointsPerSecond, hypot(x2 - x, y2 - y) / Self.maxRestingMove)
  }
}

struct Response: Codable {
  let ok: Bool
  let v: Int
  let reason: String?
  let protocolVersion: Int?
  let runnerVersion: String?
  let capabilities: [String]?
  let commands: [String]?
  let instanceId: String?
  let sessionId: String?
  let claimEpoch: Int?
  let deviceId: String?
  let appId: String?
  let data: DataPayload?
  let error: ErrorPayload?

  init(
    ok: Bool,
    data: DataPayload? = nil,
    error: ErrorPayload? = nil,
    reason: String? = nil,
    protocolVersion: Int? = nil,
    runnerVersion: String? = nil,
    capabilities: [String]? = nil,
    commands: [String]? = nil,
    instanceId: String? = nil,
    sessionId: String? = nil,
    claimEpoch: Int? = nil,
    deviceId: String? = nil,
    appId: String? = nil
  ) {
    self.ok = ok
    self.v = RunnerProtocol.version
    self.reason = reason
    self.data = data
    self.error = error
    self.protocolVersion = protocolVersion
    self.runnerVersion = runnerVersion
    self.capabilities = capabilities
    self.commands = commands
    self.instanceId = instanceId
    self.sessionId = sessionId
    self.claimEpoch = claimEpoch
    self.deviceId = deviceId
    self.appId = appId
  }
}

enum SnapshotViewportSource: String, Codable {
  case firstNonemptyWindow = "first-nonempty-window"
  case app
  case unbounded
}

struct SnapshotDiagnostics: Codable {
  let v: Int
  let viewportSource: SnapshotViewportSource
  let viewport: [Double]?

  init?(viewport frame: CGRect, source: SnapshotViewportSource) {
    v = 1
    viewportSource = source
    if source == .unbounded {
      guard frame == .infinite else { return nil }
      viewport = nil
    } else {
      let coordinates = [frame.origin.x, frame.origin.y, frame.size.width, frame.size.height]
      guard coordinates.allSatisfy({ $0.isFinite }), frame.size.width >= 0, frame.size.height >= 0 else {
        return nil
      }
      viewport = coordinates.map { Double($0.rounded()) }
    }
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(v, forKey: .v)
    try container.encode(viewportSource, forKey: .viewportSource)
    if let viewport {
      try container.encode(viewport, forKey: .viewport)
    } else {
      try container.encodeNil(forKey: .viewport)
    }
  }
}

struct DataPayload: Codable {
  var hitProbe: String? = nil
  let message: String?
  let text: String?
  let found: Bool?
  let items: [String]?
  let nodes: [SnapshotNode]?
  let truncated: Bool?
  let gestureStartUptimeMs: Double?
  let gestureEndUptimeMs: Double?
  let x: Double?
  let y: Double?
  let x2: Double?
  let y2: Double?
  let referenceWidth: Double?
  let referenceHeight: Double?
  let currentUptimeMs: Double?
  let visible: Bool?
  let wasVisible: Bool?
  let dismissed: Bool?
  let orientation: String?
  let keyboardGuard: String?
  let keyboardGuardMs: Double?
  let handledMs: Double?
  let liveCheckMs: Double?
  let keyboardVisible: Bool?
  let snapshotGeneration: Int?
  let snapshotDiagnostics: SnapshotDiagnostics?
  let presenceCapture: PlatformPresenceCapture?
  let via: String?
  let `static`: Bool?
  // Story 10 (#391): typing telemetry — whether the two-burst recipe ran and
  // how long the keyboard-presence wait blocked before the first keystroke.
  let typingBurst: Bool?
  let keyboardWaitMs: Int?
  // GH #581: exact-type observation — how the input was resolved, whether the
  // focus tap ran or was skipped as already-focused, and the secret-free
  // verifyInput verdict/stability pair.
  let inputResolution: String?
  let focusTap: String?
  let verifyVerdict: String?
  let verifyStable: Bool?
  let textEntryRoute: String?
  let occlusionCheck: String?
  var liveCheckReason: String? = nil
  // A double tap's read-back: the taps it sent back to back.
  var taps: Int? = nil
  var appProcessIdentifier: Int? = nil
  var tappedLabel: String? = nil
  var tappedRect: SnapshotRect? = nil
  var alertClosed: Bool? = nil
  // Value-free counts of a tap on an app alert: identical stacked alerts bound through, and open alerts
  // read just before dispatch and once the count settled after it.
  var appAlertTwins: Int? = nil
  var appAlertsBeforeDispatch: Int? = nil
  var appAlertsAfterDispatch: Int? = nil
  // Absent when the read cannot tell, never 0.
  var openAlerts: Int? = nil
  var systemModal: SystemModalDiagnostic? = nil
  var labelProvenance: [CandidateLabelProvenance]? = nil
  var labelProvenanceDiagnostics: CandidateLabelProvenanceDiagnostics? = nil

  init(
    message: String? = nil,
    text: String? = nil,
    found: Bool? = nil,
    items: [String]? = nil,
    nodes: [SnapshotNode]? = nil,
    truncated: Bool? = nil,
    gestureStartUptimeMs: Double? = nil,
    gestureEndUptimeMs: Double? = nil,
    x: Double? = nil,
    y: Double? = nil,
    x2: Double? = nil,
    y2: Double? = nil,
    referenceWidth: Double? = nil,
    referenceHeight: Double? = nil,
    currentUptimeMs: Double? = nil,
    visible: Bool? = nil,
    wasVisible: Bool? = nil,
    dismissed: Bool? = nil,
    orientation: String? = nil,
    keyboardGuard: String? = nil,
    keyboardGuardMs: Double? = nil,
    handledMs: Double? = nil,
    liveCheckMs: Double? = nil,
    keyboardVisible: Bool? = nil,
    snapshotGeneration: Int? = nil,
    snapshotDiagnostics: SnapshotDiagnostics? = nil,
    presenceCapture: PlatformPresenceCapture? = nil,
    via: String? = nil,
    `static`: Bool? = nil,
    typingBurst: Bool? = nil,
    keyboardWaitMs: Int? = nil,
    inputResolution: String? = nil,
    focusTap: String? = nil,
    verifyVerdict: String? = nil,
    verifyStable: Bool? = nil,
    textEntryRoute: String? = nil,
    occlusionCheck: String? = nil
  ) {
    self.message = message
    self.text = text
    self.found = found
    self.items = items
    self.nodes = nodes
    self.truncated = truncated
    self.gestureStartUptimeMs = gestureStartUptimeMs
    self.gestureEndUptimeMs = gestureEndUptimeMs
    self.x = x
    self.y = y
    self.x2 = x2
    self.y2 = y2
    self.referenceWidth = referenceWidth
    self.referenceHeight = referenceHeight
    self.currentUptimeMs = currentUptimeMs
    self.visible = visible
    self.wasVisible = wasVisible
    self.dismissed = dismissed
    self.orientation = orientation
    self.keyboardGuard = keyboardGuard
    self.keyboardGuardMs = keyboardGuardMs
    self.handledMs = handledMs
    self.liveCheckMs = liveCheckMs
    self.keyboardVisible = keyboardVisible
    self.snapshotGeneration = snapshotGeneration
    self.snapshotDiagnostics = snapshotDiagnostics
    self.presenceCapture = presenceCapture
    self.via = via
    self.`static` = `static`
    self.typingBurst = typingBurst
    self.keyboardWaitMs = keyboardWaitMs
    self.inputResolution = inputResolution
    self.focusTap = focusTap
    self.verifyVerdict = verifyVerdict
    self.verifyStable = verifyStable
    self.textEntryRoute = textEntryRoute
    self.occlusionCheck = occlusionCheck
  }
}

struct ErrorPayload: Codable {
  let code: String?
  let message: String
  let mutation: String?
  let reason: String?

  init(code: String? = nil, message: String, mutation: String? = nil, reason: String? = nil) {
    self.code = code
    self.message = message
    self.mutation = mutation
    self.reason = reason
  }
}

func runnerErrorPayload(_ error: Error, command: String? = nil) -> ErrorPayload {
  if case RecoveryGate.Refusal.sealed = error {
    return ErrorPayload(code: "RUNNER_FIXTURE_SEALED", message: "reader is sealed", mutation: "none")
  }
  let nativeError = error as NSError
  if nativeError.domain == QarenIosRunnerTests.RunnerErrorDomain.general,
     nativeError.code == QarenIosRunnerTests.RunnerErrorCode.mainThreadExecutionTimedOut
  {
    // Fixed literal (never the platform description — those embed element
    // snapshots); the wedged command may have mutated before timing out.
    return ErrorPayload(
      code: "RUNNER_TIMEOUT",
      message: "main thread execution timed out",
      mutation: "possible"
    )
  }
  // GH #581: XCTest error descriptions embed element snapshots (including
  // field values) — text-surface failures ship a fixed secret-free message.
  if command == CommandType.type.rawValue {
    return ErrorPayload(
      code: "TYPE_OPERATION_FAILED",
      message: "native type operation failed before completion; the field value is unknown — refresh and re-read before any retry",
      mutation: "possible"
    )
  }
  if command == CommandType.verifyInput.rawValue {
    // The preceding type attempt's mutation stands unverified.
    return ErrorPayload(
      code: "VERIFY_OPERATION_FAILED",
      message: "native input verification failed to execute; the fill outcome is unverified",
      mutation: "possible"
    )
  }
  return ErrorPayload(message: "\(error)")
}

struct SnapshotRect: Codable, Equatable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

struct SnapshotNode: Codable {
  let index: Int
  let type: String
  let label: String?
  let identifier: String?
  let value: String?
  let rect: SnapshotRect
  let enabled: Bool
  let focused: Bool?
  let hittable: Bool
  let depth: Int
  let parentIndex: Int?
  let hiddenContentAbove: Bool?
  let hiddenContentBelow: Bool?
  // Only true is sent: the selected trait, e.g. React Native accessibilityState.selected.
  var selected: Bool? = nil
  var presence: PlatformPresenceObservation? = nil
}

struct SystemModalDiagnostic: Codable {
  enum AppState: String, Codable {
    case unknown, notRunning, runningBackgroundSuspended, runningBackground, runningForeground
  }
  struct DescendantType: Codable {
    let type: UInt
    let count: Int
  }
  struct Modal: Codable {
    let exists: Bool
    let frameEmpty: Bool
    let centerInViewport: Bool
    let springboardFrameEmpty: Bool
    let descendantTypes: [DescendantType]
    let hittableDescendantCount: Int
  }
  let appState: AppState
  let alertCount: Int
  let sheetCount: Int
  let modals: [Modal]

  static func make(recognized: Bool, appState: AppState, alertCount: Int, sheetCount: Int,
    modals: [Modal]) -> SystemModalDiagnostic? {
    guard !recognized, alertCount + sheetCount > 0 else { return nil }
    return .init(appState: appState, alertCount: alertCount, sheetCount: sheetCount, modals: modals)
  }
}

struct PlatformPresenceCapture: Codable {
  let version: Int
  let source: String
  let captureId: String
  let appId: String
  let generation: Int
  let startedUptimeMs: Double
  let endedUptimeMs: Double
  let enumeration: String
  let complete: Bool
  let appliedBudgetMs: Int
  var diagnostics: PlatformPresenceDiagnostics? = nil
}

struct PlatformPresenceDiagnostics: Codable {
  enum Phase: String, Codable {
    case initialEligibility = "initial-eligibility"
    case preparation, enumeration, observation
    case finalEligibility = "final-eligibility"
    case revalidation, finalization
  }

  enum Reason: String, Codable {
    case deadline
    case readUnavailable = "read-unavailable"
    case ineligible
    case nodeLimit = "node-limit"
    case enumerationChanged = "enumeration-changed"
  }

  enum Read: String, Codable {
    case appState = "app-state"
    case alerts, sheets
    case rootSnapshot = "root-snapshot"
    case preparationPoll = "preparation-poll"
    case enumeration
    case observationLoop = "observation-loop"
    case observation
    case firstMatch = "first-match"
    case allMatches = "all-matches"
    case candidateSnapshot = "candidate-snapshot"
    case candidateHit = "candidate-hit"
    case postHitSnapshot = "post-hit-snapshot"
    case revalidation, finalization
  }

  enum Edge: String, Codable {
    case before, after
  }

  struct Failure: Codable {
    let phase: Phase
    let reason: Reason
    var mismatch: Mismatch? = nil
  }

  struct Mismatch: Codable {
    enum Kind: String, Codable {
      case descriptorCount = "descriptor-count"
      case addedNode = "added-node"
      case missingNode = "missing-node"
      case node
    }

    enum Field: Int {
      case type = 1, identifier = 2, label = 4, value = 8, frame = 16, enabled = 32
      case depth = 64, parentIndex = 128, initialDescriptorUnavailable = 256
    }

    struct Geometry: Codable {
      // Component masks use x=1, y=2, width=4, height=8.
      var changedMask = 0
      var beforeFiniteMask = 0
      var afterFiniteMask = 0
      var deltaFiniteMask = 0
      var dx: Double?
      var dy: Double?
      var dWidth: Double?
      var dHeight: Double?
      let beforeNull: Bool
      let afterNull: Bool
      let beforeInfinite: Bool
      let afterInfinite: Bool
      let beforeInvalidSize: Bool
      let afterInvalidSize: Bool
    }

    let kind: Kind
    var index: Int? = nil
    var fieldMask: Int = 0
    var beforeType: UInt? = nil
    var afterType: UInt? = nil
    var geometry: Geometry? = nil
    var ancestorTypes: [UInt]? = nil
    var ancestorsTruncated: Bool? = nil
  }

  struct Deadline: Codable {
    let phase: Phase
    let read: Read
    let edge: Edge
  }

  var phaseMs: [String: Double]
  var preparationSamples: Int?
  var preparationResets: Int?
  var preparationQuietWindowMs: Double?
  var preparationQuietElapsedMs: Double?
  var failure: Failure?
  var deadline: Deadline?
  // The failure that left the capture incomplete; `failure` keeps only the first one.
  var decisiveFailure: Failure?
}

struct PlatformPresenceObservation: Codable {
  enum Status: String, Codable {
    case observed, unknown
  }

  enum LabelSource: String, Codable {
    case direct, value, descendant, none
  }

  enum UnknownReason: String, Codable {
    case emptyFrame = "empty-frame"
    case clipped
    case ambiguousDescriptor = "ambiguous-descriptor"
    case notHittable = "not-hittable"
    case readUnavailable = "read-unavailable"
    case matchCountMismatch = "match-count-mismatch"
    case postHitMismatch = "post-hit-mismatch"
  }

  let captureId: String
  let generation: Int
  let nodeIndex: Int
  var status: Status
  let labelSource: LabelSource
  var observedUptimeMs: Double? = nil
  var unknownReason: UnknownReason? = nil
}

struct CandidateLabelProvenance: Codable {
  let index: Int
  let labelSource: PlatformPresenceObservation.LabelSource
}

struct CandidateLabelProvenanceDiagnostics: Codable {
  var directLabelIndices: [Int] = []
  var sampleCount = 0
  var nodeIndex: Int? = nil
  var fieldMask = 0
  var deadlineExpired = false
  var outcome = "unavailable"
  // How many identical stacked app alerts the label was read through.
  var appAlertTwins: Int? = nil
}

struct RetainedSnapshotTarget {
  let generation: Int
  let index: Int
  let type: String
  let label: String?
  let identifier: String?
  let rect: SnapshotRect
  // Frame of the nearest same-type, same-label ancestor of a label-only node in the same snapshot.
  var ownerRect: SnapshotRect? = nil
  // A Button with a Keyboard ancestor in the same snapshot, such as an iOS Return key.
  var keyboardOwned: Bool = false
  var parentIndex: Int? = nil
}

struct RecordedExactTypeTarget {
  let operationToken: String?
  let element: XCUIElement
  let generation: Int
  let nodeIndex: Int?
  let attributes: TextInputTarget.CandidateAttributes?
}

struct SnapshotOptions {
  let interactiveOnly: Bool
  let compact: Bool
  let depth: Int?
  let scope: String?
  let raw: Bool
}
