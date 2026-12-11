import CoreGraphics

// An app can stack identical alerts, each in its own window. XCUI then answers a live query with one
// match per alert, while a snapshot may hold only the front one. These rules bind such a query to the
// front alert's control, and only when every alert in the stack reads the same.
enum AppAlertFront {
  struct LiveMatch: Equatable {
    let frame: CGRect
    // nil when the hittability read failed.
    let hittable: Bool?
  }

  // Twins are alerts whose whole subtrees read equal, message included. A stack holding any other
  // alert has no twins; action sheets never count, because the live alert query does not list them.
  static func twinCount<Node: Equatable>(_ subtrees: [[Node]]) -> Int? {
    guard subtrees.count >= 2, let first = subtrees.first, !first.isEmpty,
          subtrees.allSatisfy({ $0 == first }) else { return nil }
    return subtrees.count
  }

  // One match per twin, all at one frame, every hittability read answered, and exactly one hittable:
  // that one belongs to the front alert. Anything else stays ambiguous.
  static func frontMatch(_ matches: [LiveMatch], twins: Int) -> Int? {
    guard twins >= 2, matches.count == twins, let frame = matches.first?.frame,
          matches.allSatisfy({ $0.frame == frame && $0.hittable != nil }) else { return nil }
    let hittable = matches.indices.filter { matches[$0].hittable == true }
    return hittable.count == 1 ? hittable[0] : nil
  }

  // The snapshot sends an app alert as raw element type 7; type 5, the action sheet, is left out.
  static let alertType = "Element(7)"

  static func insideAlert(
    _ index: Int, parentOf: (Int) -> Int?, typeOf: (Int) -> String?, maxHops: Int = 64
  ) -> Bool {
    var current = parentOf(index)
    var hops = 0
    while let candidate = current, candidate != index, hops < maxHops {
      if typeOf(candidate) == alertType { return true }
      current = parentOf(candidate)
      hops += 1
    }
    return false
  }
}
