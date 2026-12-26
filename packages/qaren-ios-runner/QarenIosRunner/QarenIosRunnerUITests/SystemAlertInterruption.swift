import Foundation

// Pure decisions for a system prompt that XCTest reports while the runner sends a touch.
enum SystemAlertInterruption {
  enum Kind { case alert, sheet, other }

  // A claimed prompt is left untouched. One that is not claimed goes to XCTest's own handler, which presses a
  // button, so a prompt not known to be the app's own is claimed.
  static func claims(
    isPhysical: Bool, inGesture: Bool, kind: Kind, isAppOwned: Bool
  ) -> Bool {
    // On a phone the owner prompt latch claims instead, and its rule differs.
    guard !isPhysical, inGesture, kind != .other else { return false }
    return !isAppOwned
  }

  enum Look { case usable, appOwned, present, absent }
  enum Outcome: String { case usable, appOwned, unusable, gone }

  // The clock is read after each look and no look starts past the timeout, so one slow look never adds another.
  static func waitUntilUsable(
    timeout: TimeInterval, poll: TimeInterval,
    now: () -> TimeInterval, sleep: (TimeInterval) -> Void, look: () -> Look
  ) -> Outcome {
    let deadline = now() + timeout
    while true {
      let seen = look()
      switch seen {
      case .usable: return .usable
      case .appOwned: return .appOwned
      case .present, .absent:
        if now() + poll > deadline { return seen == .present ? .unusable : .gone }
        sleep(poll)
      }
    }
  }
}

// Which of a command's gestures are proven not sent. XCTest's issue alone proves nothing, because a gesture
// may raise one halfway; a claim alone proves nothing either, because the gesture may still have finished.
struct GestureLedger {
  // XCTest pauses 1.0 s before it tries a failed gesture again, and a touch it sends takes about 0.3 s. A gesture
  // that returns sooner after its last issue sent nothing after it.
  static let returnsAtOnce: TimeInterval = 0.25
  private(set) var started = 0
  private(set) var withheld = 0
  private var open: (touch: Bool, claimed: Bool, issueAt: TimeInterval?)?

  mutating func begin(touch: Bool) {
    started += 1
    open = (touch, false, nil)
  }

  // An issue before the first claim may stand for a touch that was sent and then counted as failed.
  mutating func claim() { if open?.issueAt == nil { open?.claimed = true } }

  mutating func issue(at now: TimeInterval) { open?.issueAt = now }

  mutating func end(at now: TimeInterval) {
    if let open, open.touch, open.claimed, let issueAt = open.issueAt, now - issueAt < Self.returnsAtOnce {
      withheld += 1
    }
    open = nil
  }

  var mutation: String { started == withheld ? "none" : "possible" }
}
