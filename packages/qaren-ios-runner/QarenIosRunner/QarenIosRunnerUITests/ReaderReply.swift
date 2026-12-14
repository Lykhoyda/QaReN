import Foundation

// Keep admission with the connection across partial reads. A retained result has no receipt of its own.
struct ReaderReply {
  private let gate: RecoveryGate
  private let received: UInt64?

  init(gate: RecoveryGate, authorized: Bool) {
    self.gate = gate
    let tick = gate.receive(authorized: authorized)
    received = authorized ? tick : nil
  }

  func httpResponse(status: Int, body: String) -> Data {
    let receipt = received.map { gate.reply(to: $0).header } ?? gate.rejectedReply()
    let headers = [
      "HTTP/1.1 \(status) OK",
      "Content-Type: application/json",
      "Content-Length: \(body.utf8.count)",
      "Qaren-Receipt: \(receipt)",
      "Connection: close",
      "",
      body
    ].joined(separator: "\r\n")
    return Data(headers.utf8)
  }
}
