import Foundation

enum ReaderPrimitive: String, CaseIterable {
  case tap, double, back, press, drag, text, focus, dismiss, alert, home, rotate, launch, activate, terminate
}

struct ReaderReceipt: Equatable {
  struct Counts {
    var intent: UInt64 = 0
    var ok: UInt64 = 0
    var fail: UInt64 = 0
  }

  let header: String

  init(generation: String, pid: Int32, birth: Int64, started: UInt64, replied: UInt64,
       declines: UInt64, timeouts: UInt64, rejected: UInt64, received: UInt64, now: UInt64,
       counts: [ReaderPrimitive: Counts]) {
    var header = "1;g=\(generation);p=\(pid);b=\(birth);s=\(started);r=\(replied)"
    header += ";d=\(declines);t=\(timeouts);x=\(rejected);u=\(received);v=\(now)"
    // Base 36 keeps every triple within 1 KiB in aggregate, even at full counter width.
    for kind in ReaderPrimitive.allCases {
      guard let count = counts[kind] else { continue }
      header += ";\(kind.rawValue)=\(String(count.intent, radix: 36)),\(String(count.ok, radix: 36)),\(String(count.fail, radix: 36))"
    }
    self.header = header
  }
}

final class RecoveryGate {
  enum Refusal: Error { case sealed }
  struct Snapshot {
    let active: Int
    let queued: Int
    let sealed: Bool
  }

  private let lock = NSLock()
  private let generation: String
  private let pid = getpid()
  private let birth = RecoveryGate.birthMicros()
  private var active = 0
  private var queuedCount = 0
  private var sealed = false
  private var readerExit = false
  private var counts: [ReaderPrimitive: ReaderReceipt.Counts] = [:]
  private var started: UInt64 = 0
  private var replied: UInt64 = 0
  private var declines: UInt64 = 0
  private var timeouts: UInt64 = 0
  private var rejected: UInt64 = 0
  private var last: ReaderReceipt?

  init(instance: String?) {
    generation = instance.flatMap { UUID(uuidString: $0) }?.uuidString.lowercased() ?? "unknown"
  }

  // Match the process witness's kernel start time, not the creation time of this object.
  private static func birthMicros() -> Int64 {
    var info = kinfo_proc()
    var size = MemoryLayout.size(ofValue: info)
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size == MemoryLayout.size(ofValue: info),
          info.kp_proc.p_pid == getpid() else { return 0 }
    let start = info.kp_proc.p_un.__p_starttime
    return Int64(start.tv_sec) * 1_000_000 + Int64(start.tv_usec)
  }

  private func locked<T>(_ work: () throws -> T) rethrows -> T {
    lock.lock()
    defer { lock.unlock() }
    return try work()
  }

  var snapshot: Snapshot {
    locked { Snapshot(active: active, queued: queuedCount, sealed: sealed) }
  }

  // One critical section admits work or seals. Release the lock before entering XCTest.
  private func admit() throws {
    guard !sealed else {
      declines += 1
      throw Refusal.sealed
    }
    last = nil
  }

  func counted(_ kind: ReaderPrimitive, _ action: () -> Bool) throws -> Bool {
    try locked {
      try admit()
      active += 1
      counts[kind, default: ReaderReceipt.Counts()].intent += 1
    }
    return RunnerObjCExceptionCatcher.performAction(action) { ok in
      self.locked {
        self.active -= 1
        self.last = nil
        if ok { self.counts[kind]!.ok += 1 } else { self.counts[kind]!.fail += 1 }
      }
    }
  }

  // A semaphore timeout ends the caller's wait, not the lifetime of the block on main.
  func queued(_ work: @escaping () -> Void) throws -> () -> Void {
    try locked {
      try admit()
      queuedCount += 1
    }
    return {
      defer { self.locked { self.queuedCount -= 1; self.last = nil } }
      work()
    }
  }

  func decline() { locked { declines += 1 } }
  func timeout() { locked { timeouts += 1 } }

  func receive(authorized: Bool = true) -> UInt64 {
    let tick = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
    locked {
      started += 1
      readerExit = false
      // Disqualify the generation before the error body is built, not only when it is sent.
      if !authorized { rejected += 1 }
    }
    return tick
  }

  func rejectedReply() -> String {
    locked { replied += 1 }
    return "1;rejected;p=0"
  }

  func reply(to received: UInt64) -> ReaderReceipt {
    locked {
      replied += 1
      let now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
      let receipt = ReaderReceipt(
        generation: generation, pid: pid, birth: birth, started: started, replied: replied,
        declines: declines, timeouts: timeouts, rejected: rejected, received: received, now: now, counts: counts
      )
      last = receipt
      return receipt
    }
  }

  func receipt() -> ReaderReceipt? { locked { last } }

  func seal(_ expected: ReaderReceipt, declareReaderExit: Bool = false) -> Bool {
    locked {
      guard !sealed, active == 0, queuedCount == 0, last == expected, started == replied,
            declines == 0, timeouts == 0, rejected == 0, generation != "unknown", birth > 0 else { return false }
      sealed = true
      readerExit = declareReaderExit
      return true
    }
  }

  func allowDeclaredReaderExit() -> Bool {
    locked {
      guard sealed, readerExit, declines == 0, timeouts == 0, rejected == 0, started == replied else { return false }
      readerExit = false
      return true
    }
  }

  func unseal() {
    locked { sealed = false; readerExit = false; last = nil }
  }
}
