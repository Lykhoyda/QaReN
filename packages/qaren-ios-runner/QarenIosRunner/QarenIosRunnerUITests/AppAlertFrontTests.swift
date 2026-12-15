import XCTest

final class AppAlertFrontTests: XCTestCase {
  private let ok = CGRect(x: 57, y: 463, width: 288, height: 48)

  func testTwinsNeedTwoOrMoreEqualSubtrees() {
    XCTAssertEqual(AppAlertFront.twinCount([["alert", "Error", "OK"], ["alert", "Error", "OK"]]), 2)
    XCTAssertEqual(AppAlertFront.twinCount([["a", "OK"], ["a", "OK"], ["a", "OK"]]), 3)
    XCTAssertNil(AppAlertFront.twinCount([["alert", "Error", "OK"]]))
    XCTAssertNil(AppAlertFront.twinCount([[String](), []]))
  }

  func testADifferentMessageOrButtonIsNoTwin() {
    XCTAssertNil(AppAlertFront.twinCount([["alert", "Error", "OK"], ["alert", "Saved", "OK"]]))
    XCTAssertNil(AppAlertFront.twinCount([["alert", "OK"], ["alert", "OK", "Cancel"]]))
  }

  func testTheSoleHittableTwinIsTheFront() {
    let matches = [
      AppAlertFront.LiveMatch(frame: ok, hittable: false),
      AppAlertFront.LiveMatch(frame: ok, hittable: true),
    ]
    XCTAssertEqual(AppAlertFront.frontMatch(matches, twins: 2), 1)
  }

  func testFrontMatchRefusesEveryUnprovenStack() {
    let front = AppAlertFront.LiveMatch(frame: ok, hittable: true)
    let back = AppAlertFront.LiveMatch(frame: ok, hittable: false)
    XCTAssertNil(AppAlertFront.frontMatch([front, front], twins: 2), "two hittable")
    XCTAssertNil(AppAlertFront.frontMatch([back, back], twins: 2), "none hittable")
    XCTAssertNil(AppAlertFront.frontMatch([front, .init(frame: ok, hittable: nil)], twins: 2), "read failed")
    XCTAssertNil(AppAlertFront.frontMatch([front, .init(frame: ok.offsetBy(dx: 0, dy: 60), hittable: false)], twins: 2), "moved")
    XCTAssertNil(AppAlertFront.frontMatch([front, back], twins: 3), "count differs")
    XCTAssertNil(AppAlertFront.frontMatch([front], twins: 1), "no stack")
  }

  func testInsideAlertFollowsParentsToTheAlertTypeOnly() {
    let parents: [Int: Int] = [19: 18, 18: 3, 3: 2, 2: 1, 1: 0]
    let types: [Int: String] = [0: "Application", 1: "Window", 2: "Other", 3: "Element(7)", 18: "Other", 19: "Button"]
    XCTAssertTrue(AppAlertFront.insideAlert(19, parentOf: { parents[$0] }, typeOf: { types[$0] }))
    var sheet = types
    sheet[3] = "Element(5)"
    XCTAssertFalse(AppAlertFront.insideAlert(19, parentOf: { parents[$0] }, typeOf: { sheet[$0] }))
    XCTAssertFalse(AppAlertFront.insideAlert(1, parentOf: { parents[$0] }, typeOf: { types[$0] }))
  }
}
