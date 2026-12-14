import XCTest

// A reader must not change a command verdict or disclose the active generation before admission.
final class ReaderReceiptTests: XCTestCase {
  func testEarlyResponsesAreFramedExactlyOnce() throws {
    let id = UUID().uuidString.lowercased()
    let gate = RecoveryGate(instance: id)
    let body = #"{"ok":false,"error":{"message":"invalid json"}}"#
    for status in [401, 413, 400, 200, 500] {
      let authorized = status != 401 && status != 413
      let reply = ReaderReply(gate: gate, authorized: authorized)
      let bytes = reply.httpResponse(status: status, body: body)
      let parts = String(decoding: bytes, as: UTF8.self).components(separatedBy: "\r\n\r\n")
      XCTAssertEqual(parts.count, 2)
      XCTAssertEqual(parts.last, body)
      let headers = parts[0].components(separatedBy: "\r\n")
      XCTAssertTrue(headers.contains("Content-Length: \(body.utf8.count)"))
      let receipts = headers.filter { $0.hasPrefix("Qaren-Receipt:") }
      XCTAssertEqual(receipts.count, 1)
      let receipt = try XCTUnwrap(receipts.first)
      if authorized {
        XCTAssertTrue(receipt.hasPrefix("Qaren-Receipt: 1;g=\(id);p=\(getpid());b="))
        XCTAssertTrue(receipt.contains(";x=2;"))
        XCTAssertFalse(receipt.contains("invalid json"))
      } else {
        XCTAssertEqual(receipt, "Qaren-Receipt: 1;rejected;p=0")
      }
    }
  }

  func testRejectionPreventsSealingBeforeTheErrorBodyIsReady() {
    let gate = RecoveryGate(instance: UUID().uuidString)
    let last = gate.reply(to: gate.receive())
    let denied = ReaderReply(gate: gate, authorized: false)
    XCTAssertFalse(gate.seal(last))
    let overlap = gate.reply(to: gate.receive())
    XCTAssertTrue(overlap.header.contains(";s=3;r=2;d=0;t=0;x=1;"))
    let bytes = denied.httpResponse(status: 401, body: #"{"ok":false}"#)
    XCTAssertTrue(String(decoding: bytes, as: UTF8.self).contains("Qaren-Receipt: 1;rejected;p=0\r\n"))
  }

  func testAllCountersFitEvenAtFullWidth() {
    let maximum = ReaderReceipt.Counts(intent: .max, ok: .max, fail: .max)
    let receipt = ReaderReceipt(
      generation: UUID().uuidString, pid: .max, birth: .max, started: .max, replied: .max,
      declines: .max, timeouts: .max, rejected: .max, received: .max, now: .max,
      counts: Dictionary(uniqueKeysWithValues: ReaderPrimitive.allCases.map { ($0, maximum) })
    )
    XCTAssertLessThanOrEqual(receipt.header.utf8.count, 1024)
    for kind in ReaderPrimitive.allCases {
      XCTAssertTrue(receipt.header.contains(";\(kind.rawValue)="))
    }
  }

  func testStatusSupersedesTheCommandAsTheLastLiveReceipt() throws {
    let gate = RecoveryGate(instance: UUID().uuidString)
    XCTAssertNil(gate.receipt())
    let command = ReaderReply(gate: gate, authorized: true)
    _ = try gate.counted(.tap) { true }
    _ = command.httpResponse(status: 200, body: #"{"ok":true}"#)
    let earlier = try XCTUnwrap(gate.receipt())
    let probe = ReaderReply(gate: gate, authorized: true)
    let bytes = probe.httpResponse(status: 200, body: #"{"ok":true,"data":{"state":"unknown"}}"#)
    let live = try XCTUnwrap(gate.receipt())
    XCTAssertTrue(String(decoding: bytes, as: UTF8.self).contains("Qaren-Receipt: \(live.header)\r\n"))
    XCTAssertTrue(live.header.contains(";s=2;r=2;"))
    XCTAssertTrue(live.header.contains(";tap=1,1,0"))
    XCTAssertFalse(gate.seal(earlier))
    XCTAssertTrue(gate.seal(live))
    gate.unseal()
    XCTAssertNil(gate.receipt())
  }

  func testJournalOriginIsBesideTheUnchangedResultOnly() throws {
    let journal = CommandJournal()
    let commandID = UUID().uuidString
    XCTAssertNil(journal.statusData(commandID)["fromJournal"])
    let result = #"{"ok":true,"data":{"tapped":true}}"#
    journal.record(commandId: commandID, command: "tap", ok: true, body: Data(result.utf8))
    let data = journal.statusData(commandID)
    XCTAssertEqual(data["fromJournal"] as? Bool, true)
    let original = try JSONSerialization.jsonObject(with: Data(result.utf8)) as? NSDictionary
    XCTAssertEqual(try XCTUnwrap(data["result"] as? NSDictionary), original)
    journal.record(commandId: commandID, command: "snapshot", ok: true, body: Data(result.utf8))
    XCTAssertNil(journal.statusData(commandID)["fromJournal"])
  }
}
