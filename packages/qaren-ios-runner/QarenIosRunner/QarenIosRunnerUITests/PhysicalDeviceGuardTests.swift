import XCTest

final class PhysicalDeviceGuardTests: XCTestCase {
  func testAddressesNormalizeAcrossSpellingsBracketsAndScope() {
    XCTAssertEqual(PhysicalDeviceGuard.normalizedAddress("fd00::1"), "fd00::1")
    XCTAssertEqual(PhysicalDeviceGuard.normalizedAddress("FD00:0:0::0001"), "fd00::1")
    XCTAssertEqual(PhysicalDeviceGuard.normalizedAddress("[fd00::1]"), "fd00::1")
    XCTAssertEqual(PhysicalDeviceGuard.normalizedAddress("fe80::1%utun3"), "fe80::1")
    XCTAssertEqual(PhysicalDeviceGuard.normalizedAddress(" 192.168.1.20 "), "192.168.1.20")
    XCTAssertNil(PhysicalDeviceGuard.normalizedAddress("iphone.local"))
    XCTAssertNil(PhysicalDeviceGuard.normalizedAddress(""))
    XCTAssertNil(PhysicalDeviceGuard.normalizedAddress("%en0"))
  }

  func testBindsOnlyToOneOfTheDevicesOwnAddresses() {
    let interfaces = ["127.0.0.1", "::1", "fe80::1%lo0", "fd00:0:0:0:0:0:0:2%utun4", "10.0.0.7"]
    XCTAssertEqual(PhysicalDeviceGuard.localBindAddress("FD00::2", interfaceAddresses: interfaces), "fd00::2")
    XCTAssertEqual(PhysicalDeviceGuard.localBindAddress("10.0.0.7", interfaceAddresses: interfaces), "10.0.0.7")
    XCTAssertNil(PhysicalDeviceGuard.localBindAddress("fd00::1", interfaceAddresses: interfaces))
    XCTAssertNil(PhysicalDeviceGuard.localBindAddress(nil, interfaceAddresses: interfaces))
    XCTAssertNil(PhysicalDeviceGuard.localBindAddress("not-an-address", interfaceAddresses: interfaces))
  }

  func testWildcardIsNeverAcceptedEvenIfAnInterfaceReportsIt() {
    XCTAssertNil(PhysicalDeviceGuard.localBindAddress("::", interfaceAddresses: ["::"]))
    XCTAssertNil(PhysicalDeviceGuard.localBindAddress("0.0.0.0", interfaceAddresses: ["0.0.0.0"]))
  }

  func testThisHostReportsItsLoopbackAddress() {
    let interfaces = PhysicalDeviceGuard.interfaceAddresses()
    XCTAssertEqual(PhysicalDeviceGuard.localBindAddress("127.0.0.1", interfaceAddresses: interfaces), "127.0.0.1")
  }

  func testOwnershipNeedsTheSuppliedPid() {
    XCTAssertTrue(PhysicalDeviceGuard.ownsTarget(expectedPid: 36623, observedPid: 36623))
    XCTAssertFalse(PhysicalDeviceGuard.ownsTarget(expectedPid: 36623, observedPid: 36624))
    XCTAssertFalse(PhysicalDeviceGuard.ownsTarget(expectedPid: 36623, observedPid: nil))
    XCTAssertFalse(PhysicalDeviceGuard.ownsTarget(expectedPid: nil, observedPid: 36623))
    XCTAssertFalse(PhysicalDeviceGuard.ownsTarget(expectedPid: 0, observedPid: 0))
  }

  func testAReplacementProcessIsTerminatedOnlyOnASimulator() {
    XCTAssertTrue(PhysicalDeviceGuard.attachMayTerminateReplacement(
      physical: false, processBefore: 10, processAfter: 11, running: true
    ))
    XCTAssertFalse(PhysicalDeviceGuard.attachMayTerminateReplacement(
      physical: true, processBefore: 10, processAfter: 11, running: true
    ))
    XCTAssertFalse(PhysicalDeviceGuard.attachMayTerminateReplacement(
      physical: false, processBefore: 10, processAfter: 10, running: true
    ))
    XCTAssertFalse(PhysicalDeviceGuard.attachMayTerminateReplacement(
      physical: false, processBefore: 10, processAfter: nil, running: true
    ))
    XCTAssertFalse(PhysicalDeviceGuard.attachMayTerminateReplacement(
      physical: false, processBefore: 10, processAfter: 11, running: false
    ))
  }

  private func decide(
    _ command: CommandType,
    bundle: String? = "com.example.installed",
    latched: Bool = false,
    observed: Int? = 36623,
    onRead: () -> Void = {}
  ) -> PhysicalDeviceGuard.CommandDecision {
    PhysicalDeviceGuard.commandDecision(
      command: command,
      requestedBundleId: bundle,
      appId: "com.example.installed",
      promptLatched: latched,
      expectedPid: 36623,
      observedPid: {
        onRead()
        return observed
      }
    )
  }

  private static let reads: [CommandType] = [
    .status, .uptime, .shutdown, .snapshot, .findText, .readText, .hitProbe,
    .interactionFrame, .verifyInput, .screenshot, .isScreenStatic,
  ]

  func testWithoutAListOnlyReadsAreAdmittedAndEveryOtherCommandIsRefusedBeforeAnyPidRead() {
    for command in CommandType.allCases where !Self.reads.contains(command) {
      var reads = 0
      for latched in [false, true] {
        XCTAssertEqual(
          decide(command, latched: latched, onRead: { reads += 1 }), .readOnly, command.rawValue
        )
      }
      XCTAssertEqual(decide(command, bundle: "com.example.other"), .readOnly, command.rawValue)
      XCTAssertEqual(reads, 0, command.rawValue)
    }
    for command in Self.reads {
      XCTAssertTrue(PhysicalDeviceGuard.isReadOnly(command), command.rawValue)
      XCTAssertEqual(decide(command), .proceed, command.rawValue)
    }
  }

  func testLatchedPromptRefusesEveryReadButStatusUptimeAndShutdown() {
    for command in Self.reads {
      let expected: PhysicalDeviceGuard.CommandDecision =
        [.status, .uptime, .shutdown].contains(command) ? .proceed : .ownerPromptPresent
      XCTAssertEqual(decide(command, latched: true), expected, command.rawValue)
    }
  }

  func testPidIsRecheckedBeforeEveryAppCommand() {
    XCTAssertEqual(decide(.snapshot), .proceed)
    XCTAssertEqual(decide(.snapshot, observed: 36624), .ownershipMismatch)
    XCTAssertEqual(decide(.findText, observed: nil), .ownershipMismatch)
    XCTAssertEqual(decide(.findText, bundle: "com.example.other"), .ownershipMismatch)
    XCTAssertEqual(decide(.snapshot, bundle: nil), .proceed)
  }

  func testLifecycleCommandsNeverReadTheAppProcess() {
    var reads = 0
    for command in [CommandType.status, .uptime, .shutdown] {
      XCTAssertEqual(decide(command, observed: 1, onRead: { reads += 1 }), .proceed)
    }
    XCTAssertEqual(reads, 0)
    XCTAssertEqual(decide(.snapshot, onRead: { reads += 1 }), .proceed)
    XCTAssertEqual(reads, 1)
  }

  // Intent: on someone's own iPhone a run taps only the testIDs it listed, scrolls, and goes back.
  private static let generation = 7

  private static func node(
    _ index: Int, _ type: String, _ identifier: String?, generation: Int = 7, keyboardOwned: Bool = false,
    parent: Int? = nil
  ) -> RetainedSnapshotTarget {
    RetainedSnapshotTarget(
      generation: generation, index: index, type: type, label: "Continue", identifier: identifier,
      rect: SnapshotRect(x: 0, y: 0, width: 80, height: 48), keyboardOwned: keyboardOwned, parentIndex: parent
    )
  }

  private static let screen: [Int: RetainedSnapshotTarget] = Dictionary(uniqueKeysWithValues: [
    node(0, "Application", nil),
    node(1, "Button", "tab-tasks", parent: 0),
    node(2, "Button", "buy-now", parent: 0),
    node(3, "Button", nil, parent: 0),
    node(4, "NavigationBar", "Detail", parent: 0),
    node(5, "Button", "BackButton", parent: 4),
    node(6, "Button", "BackButton", parent: 0),
    node(7, "Other", "BackButton", parent: 4),
    node(8, "Key", "tab-tasks", parent: 0),
    node(9, "Button", "tab-tasks", keyboardOwned: true, parent: 0),
    node(10, "Button", "tab-tasks", generation: 6, parent: 0),
  ].map { ($0.index, $0) })

  private func admits(_ json: String, targets: Set<String> = ["tab-tasks"]) throws -> Bool {
    let command = try JSONDecoder().decode(Command.self, from: Data(json.utf8))
    return PhysicalDeviceGuard.admitsNavigation(
      command, targets: targets, generation: Self.generation, node: { Self.screen[$0] }
    )
  }

  private func tap(_ index: Int, _ extra: String = "") -> String {
    #"{"command":"tap","x":40,"y":24,"requireLiveHit":true,"snapshotGeneration":7,"snapshotNodeIndex":\#(index)\#(extra)}"#
  }

  func testATapNeedsAListedIdentifierFromTheRunnersOwnSnapshot() throws {
    XCTAssertTrue(try admits(tap(1)))
    XCTAssertFalse(try admits(tap(2)), "an unlisted testID")
    XCTAssertFalse(
      try admits(tap(2, #","snapshotIdentifier":"tab-tasks""#)), "the host's name does not override the snapshot"
    )
    XCTAssertFalse(try admits(tap(3), targets: ["Continue"]), "a label is not a testID")
    XCTAssertFalse(try admits(tap(8)), "a key")
    XCTAssertFalse(try admits(tap(9)), "a button on the keyboard")
    XCTAssertFalse(try admits(tap(10)), "a node of an older snapshot")
    XCTAssertFalse(try admits(tap(99)), "no such node")
    XCTAssertFalse(try admits(tap(1), targets: []), "an empty list admits nothing")
  }

  func testOnlyTheNavigationBarsOwnBackButtonIsAdmittedUnlisted() throws {
    XCTAssertTrue(try admits(tap(5)))
    XCTAssertFalse(try admits(tap(6)), "outside a navigation bar")
    XCTAssertFalse(try admits(tap(7)), "not a button")
    XCTAssertFalse(try admits(tap(5), targets: []), "an empty list admits nothing")
  }

  func testATapWithoutALiveHitProofOrWithAnotherFormIsRefused() throws {
    XCTAssertFalse(try admits(#"{"command":"tap","x":40,"y":24,"snapshotGeneration":7,"snapshotNodeIndex":1}"#))
    XCTAssertFalse(try admits(#"{"command":"tap","x":40,"y":24,"requireLiveHit":true}"#))
    XCTAssertFalse(try admits(#"{"command":"tap","x":40,"y":24,"requireLiveHit":true,"snapshotGeneration":6,"snapshotNodeIndex":1}"#))
    XCTAssertFalse(try admits(tap(1, #","doubleTap":true"#)))
    XCTAssertFalse(try admits(tap(1, #","text":"Continue""#)))
  }

  func testADragIsAdmittedOnlyAsAScroll() throws {
    let drag = { (x2: Int, y2: Int, ms: Int) in
      #"{"command":"drag","x":200,"y":600,"x2":\#(x2),"y2":\#(y2),"durationMs":\#(ms)}"#
    }
    XCTAssertTrue(try admits(drag(200, 300, 300)))
    XCTAssertTrue(try admits(drag(100, 600, 300)))
    XCTAssertFalse(try admits(drag(200, 300, 300), targets: []), "an empty list admits nothing")
    XCTAssertFalse(try admits(drag(200, 600, 300)), "no travel is a tap")
    XCTAssertFalse(try admits(drag(200, 590, 300)), "ten points is a tap")
    XCTAssertFalse(try admits(drag(200, 300, 900)), "a held press picks the item up")
    XCTAssertFalse(try admits(drag(100, 300, 300)), "a diagonal stroke is no scroll")
  }

  func testEveryOtherCommandStaysRefusedWithAList() throws {
    for command in CommandType.allCases where command != .tap && command != .drag {
      let json = #"{"command":"\#(command.rawValue)","x":40,"y":24,"requireLiveHit":true,"snapshotGeneration":7,"snapshotNodeIndex":1}"#
      XCTAssertFalse(try admits(json), command.rawValue)
    }
  }

  func testAnAdmittedGestureStillStopsForAPromptAnotherProcessOrAnotherApp() {
    func gesture(
      bundle: String? = "com.example.installed", latched: Bool = false, observed: Int? = 36623
    ) -> PhysicalDeviceGuard.CommandDecision {
      PhysicalDeviceGuard.commandDecision(
        command: .tap, navigates: true, requestedBundleId: bundle, appId: "com.example.installed",
        promptLatched: latched, expectedPid: 36623, observedPid: { observed }
      )
    }
    XCTAssertEqual(gesture(), .proceed)
    XCTAssertEqual(gesture(latched: true), .ownerPromptPresent)
    XCTAssertEqual(gesture(observed: 36624), .ownershipMismatch)
    XCTAssertEqual(gesture(bundle: "com.example.other"), .ownershipMismatch)
    XCTAssertEqual(gesture(bundle: nil), .ownershipMismatch)
  }

  func testOnlyAListOfNamesOpensTheRunner() {
    XCTAssertEqual(RunnerEnv.navigationTargets(#"["tab-tasks","tab-home"]"#), ["tab-tasks", "tab-home"])
    for raw in [nil, "", "tab-tasks", "[]", #"["tab-tasks"," "]"#, #"["tab-tasks",1]"#, #"{"tab-tasks":true}"#] {
      XCTAssertEqual(RunnerEnv.navigationTargets(raw), [], raw ?? "unset")
    }
  }

  func testLatchHoldsOnceSet() {
    let latch = OwnerPromptLatch()
    XCTAssertFalse(latch.isLatched)
    latch.latch()
    latch.latch()
    XCTAssertTrue(latch.isLatched)
  }
}
