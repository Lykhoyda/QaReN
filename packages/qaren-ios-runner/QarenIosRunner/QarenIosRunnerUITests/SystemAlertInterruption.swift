import Foundation

// Pure decisions for a system prompt that XCTest reports while the runner sends a touch.
enum SystemAlertInterruption {
  enum Kind { case alert, sheet, other }

  // A claimed prompt is left untouched. One that is not claimed goes to XCTest's own handler, which presses a
  // button, so a prompt not known to be the app's own is claimed.
  static func claims(
    isPhysical: Bool, inGesture: Bool, inTouchActivation: Bool, kind: Kind, isAppOwned: Bool
  ) -> Bool {
    // On a phone the owner prompt latch claims instead, and its rule differs.
    guard !isPhysical, inGesture || inTouchActivation, kind != .other else { return false }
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
  private(set) var started = 0
  private(set) var withheld = 0
  private var open: (touch: Bool, claimed: Bool)?

  mutating func begin(touch: Bool) {
    started += 1
    open = (touch, false)
  }

  mutating func claim() { open?.claimed = true }

  mutating func end(issue: Bool) {
    if let open, open.touch, open.claimed, issue { withheld += 1 }
    open = nil
  }

  var mutation: String { started == withheld ? "none" : "possible" }
}
