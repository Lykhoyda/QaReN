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

  func testOnlyReadsAreAdmittedAndEveryOtherCommandIsRefusedBeforeAnyPidRead() {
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

  func testLatchHoldsOnceSet() {
    let latch = OwnerPromptLatch()
    XCTAssertFalse(latch.isLatched)
    latch.latch()
    latch.latch()
    XCTAssertTrue(latch.isLatched)
  }
}
