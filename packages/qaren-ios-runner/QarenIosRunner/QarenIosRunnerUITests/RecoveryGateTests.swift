import XCTest

// A reader may certify a single completed gesture only if no later work can run.
final class RecoveryGateTests: XCTestCase {
  private func makeGate() -> RecoveryGate {
    RecoveryGate(instance: UUID().uuidString)
  }

  private func reply(_ gate: RecoveryGate) -> ReaderReceipt {
    gate.reply(to: gate.receive())
  }

  func testCompletionAndLateActionInvalidateAnEarlierReceipt() throws {
    let gate = makeGate()
    let previous = reply(gate)
    XCTAssertTrue(try gate.counted(.tap) {
      XCTAssertEqual(gate.snapshot.active, 1)
      XCTAssertFalse(gate.seal(previous))
      return true
    })
    XCTAssertFalse(gate.seal(previous))
    XCTAssertFalse(try gate.counted(.back) { false })
    let latest = reply(gate)
    XCTAssertTrue(latest.header.contains(";tap=1,1,0"))
    XCTAssertTrue(latest.header.contains(";back=1,0,1"))
    XCTAssertTrue(gate.seal(latest))
    XCTAssertThrowsError(try gate.counted(.tap) { XCTFail("sealed gesture ran"); return true })
    gate.unseal()
    XCTAssertTrue(try gate.counted(.tap) { true })
  }

  func testMainQueueTimeoutCannotRetireALateBlock() throws {
    let gate = makeGate()
    let before = reply(gate)
    let pending = try gate.queued {
      XCTAssertEqual(gate.snapshot.queued, 1)
      XCTAssertTrue((try? gate.counted(.tap) { true }) == true)
    }
    XCTAssertFalse(gate.seal(before))
    gate.timeout()
    let timeout = reply(gate)
    XCTAssertEqual(gate.snapshot.queued, 1)
    XCTAssertFalse(gate.seal(timeout))
    pending()
    XCTAssertEqual(gate.snapshot.queued, 0)
    let after = reply(gate)
    XCTAssertTrue(after.header.contains(";t=1;"))
    XCTAssertTrue(after.header.contains(";tap=1,1,0"))
    XCTAssertFalse(gate.seal(after))
  }

  func testOnlyADeclaredExitCanPassOnce() {
    let gate = makeGate()
    XCTAssertFalse(gate.allowDeclaredReaderExit())
    XCTAssertTrue(gate.seal(reply(gate)))
    XCTAssertFalse(gate.allowDeclaredReaderExit())
    gate.unseal()
    XCTAssertTrue(gate.seal(reply(gate), declareReaderExit: true))
    XCTAssertTrue(gate.allowDeclaredReaderExit())
    XCTAssertFalse(gate.allowDeclaredReaderExit())
  }

  func testInterveningReplyInvalidatesADeclaredExit() {
    let gate = makeGate()
    XCTAssertTrue(gate.seal(reply(gate), declareReaderExit: true))
    _ = reply(gate)
    XCTAssertFalse(gate.allowDeclaredReaderExit())
  }

  func testLiveReplyDuringAnActionCannotCertifyItsCompletion() throws {
    let gate = makeGate()
    var overlap: ReaderReceipt?
    _ = try gate.counted(.tap) {
      let live = reply(gate)
      XCTAssertTrue(live.header.contains(";tap=1,0,0"))
      XCTAssertFalse(gate.seal(live))
      overlap = live
      return true
    }
    XCTAssertFalse(gate.seal(try XCTUnwrap(overlap)))
    XCTAssertTrue(gate.seal(reply(gate)))
  }

  func testExceptionRetiresThePrimitiveAndKeepsItsFailure() {
    let gate = makeGate()
    let message = RunnerObjCExceptionCatcher.catchException {
      _ = try? gate.counted(.text) {
        NSException(name: .invalidArgumentException, reason: "interrupted").raise()
        return true
      }
    }
    XCTAssertNotNil(message)
    XCTAssertEqual(gate.snapshot.active, 0)
    XCTAssertTrue(reply(gate).header.contains(";text=1,0,1"))
  }

  func testEightSendersRacingASealCannotEnterWhileSealed() {
    let gate = makeGate()
    let previous = reply(gate)
    DispatchQueue.concurrentPerform(iterations: 9) { index in
      if index == 8 {
        _ = gate.seal(previous)
      } else {
        do {
          _ = try gate.counted(.tap) {
            let state = gate.snapshot
            XCTAssertGreaterThan(state.active, 0)
            XCTAssertFalse(state.sealed)
            return true
          }
        } catch { XCTAssertTrue(gate.snapshot.sealed) }
      }
    }
    XCTAssertEqual(gate.snapshot.active, 0)
    let sealed = gate.snapshot.sealed
    if sealed { gate.unseal() }
    let header = reply(gate).header
    XCTAssertEqual(header.contains(";tap=8,8,0"), !sealed)
    XCTAssertEqual(header.contains(";tap="), !sealed)
  }

  func testReceiptBoundRejectionAndDeclinedInterruption() throws {
    let gate = makeGate()
    for kind in ReaderPrimitive.allCases {
      _ = try gate.counted(kind) { true }
    }
    _ = gate.receive(authorized: false)
    _ = gate.rejectedReply()
    let after = reply(gate)
    XCTAssertTrue(after.header.contains(";x=1;"))
    XCTAssertLessThanOrEqual(after.header.utf8.count, 1024)
    XCTAssertTrue(after.header.utf8.allSatisfy { (33...126).contains($0) })
    XCTAssertFalse(gate.seal(after))
    let other = makeGate()
    other.decline()
    let declined = reply(other)
    XCTAssertTrue(declined.header.contains(";d=1;"))
    XCTAssertFalse(other.seal(declined))
  }

  func testConcurrentRequestAndForeignReceiptCannotSeal() {
    let gate = makeGate()
    let previous = reply(gate)
    let open = gate.receive()
    XCTAssertFalse(gate.seal(previous))
    XCTAssertFalse(gate.seal(reply(gate)))
    let last = gate.reply(to: open)
    XCTAssertTrue(last.header.contains(";s=3;r=3;"))
    XCTAssertFalse(makeGate().seal(last))
    XCTAssertTrue(gate.seal(last))
    XCTAssertThrowsError(try gate.queued { XCTFail("sealed block ran") })
  }
}
