import Foundation

// Pure decisions for a runner on someone's own iPhone: it serves only the attached app process,
// listens only on the address the host proved, only reads, and stops while the owner has a prompt open.
enum PhysicalDeviceGuard {
  // Canonical text of an IPv4 or IPv6 literal. Brackets and a scope suffix are dropped, so
  // "[FD00:0::1%utun3]" and "fd00::1" compare equal; a host name is not a literal and gives nil.
  static func normalizedAddress(_ text: String) -> String? {
    var literal = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if literal.hasPrefix("["), literal.hasSuffix("]") {
      literal = String(literal.dropFirst().dropLast())
    }
    if let scope = literal.firstIndex(of: "%") {
      literal = String(literal[..<scope])
    }
    guard !literal.isEmpty else { return nil }
    var v4 = in_addr()
    if inet_pton(AF_INET, literal, &v4) == 1 {
      var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
      guard inet_ntop(AF_INET, &v4, &buffer, socklen_t(buffer.count)) != nil else { return nil }
      return String(cString: buffer)
    }
    var v6 = in6_addr()
    if inet_pton(AF_INET6, literal, &v6) == 1 {
      var buffer = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
      guard inet_ntop(AF_INET6, &v6, &buffer, socklen_t(buffer.count)) != nil else { return nil }
      return String(cString: buffer)
    }
    return nil
  }

  // The normalized bind address when it is one of this device's own interface addresses.
  // A wildcard address is never accepted: it would expose the runner on every network the phone joins.
  static func localBindAddress(_ requested: String?, interfaceAddresses: [String]) -> String? {
    guard let requested, let address = normalizedAddress(requested),
          address != "0.0.0.0", address != "::"
    else { return nil }
    return interfaceAddresses.contains { normalizedAddress($0) == address } ? address : nil
  }

  static func interfaceAddresses() -> [String] {
    var head: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&head) == 0, let first = head else { return [] }
    defer { freeifaddrs(head) }
    var addresses: [String] = []
    for entry in sequence(first: first, next: { $0.pointee.ifa_next }) {
      guard let address = entry.pointee.ifa_addr else { continue }
      let family = Int32(address.pointee.sa_family)
      guard family == AF_INET || family == AF_INET6 else { continue }
      var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      guard getnameinfo(
        address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST
      ) == 0 else { continue }
      addresses.append(String(cString: host))
    }
    return addresses
  }

  static func ownsTarget(expectedPid: Int?, observedPid: Int?) -> Bool {
    guard let expectedPid, expectedPid > 0 else { return false }
    return observedPid == expectedPid
  }

  // A replacement process seen during attach is terminated only on a simulator. On a phone it may be
  // the owner's own launch of their app, so the runner refuses and leaves it running.
  static func attachMayTerminateReplacement(
    physical: Bool, processBefore: Int, processAfter: Int?, running: Bool
  ) -> Bool {
    guard !physical, running, let processAfter else { return false }
    return processAfter != processBefore
  }

  // Commands that never touch the app: the host must still be able to read outcomes and retire the runner.
  static func isAlwaysAdmitted(_ command: CommandType) -> Bool {
    switch command {
    case .status, .uptime, .shutdown:
      return true
    default:
      return false
    }
  }

  // Commands that only read the app or the runner. On a phone QaReN sends nothing else in this slice:
  // the host's mutating-command list (transport-recovery.ts) names every other CommandType, and
  // shutdown, which it lists for resend safety, retires the runner without touching the app.
  static func isReadOnly(_ command: CommandType) -> Bool {
    switch command {
    case .status, .uptime, .shutdown, .snapshot, .findText, .readText, .hitProbe,
         .interactionFrame, .verifyInput, .screenshot, .isScreenStatic:
      return true
    default:
      return false
    }
  }

  enum CommandDecision: Equatable {
    case proceed
    case readOnly
    case ownerPromptPresent
    case ownershipMismatch
  }

  // observedPid is read only when the command would act on the app.
  static func commandDecision(
    command: CommandType,
    requestedBundleId: String?,
    appId: String?,
    promptLatched: Bool,
    expectedPid: Int?,
    observedPid: () -> Int?
  ) -> CommandDecision {
    if isAlwaysAdmitted(command) { return .proceed }
    // Before the latch and the pid read: a gesture or text is refused whatever the app's state.
    if !isReadOnly(command) { return .readOnly }
    if promptLatched { return .ownerPromptPresent }
    let requested = requestedBundleId?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let requested, !requested.isEmpty, requested != appId { return .ownershipMismatch }
    return ownsTarget(expectedPid: expectedPid, observedPid: observedPid())
      ? .proceed
      : .ownershipMismatch
  }
}

// Lock-guarded so a check on any queue sees the interruption monitor's write.
final class OwnerPromptLatch {
  private let lock = NSLock()
  private var latched = false

  var isLatched: Bool {
    lock.lock()
    defer { lock.unlock() }
    return latched
  }

  func latch() {
    lock.lock()
    latched = true
    lock.unlock()
  }
}
