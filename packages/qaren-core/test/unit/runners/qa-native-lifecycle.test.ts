import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const native = new URL(
  '../../../../qaren-ios-runner/QarenIosRunner/QarenIosRunnerUITests/',
  import.meta.url,
);
const read = (name: string) =>
  readFileSync(new URL(`QarenIosRunnerTests+${name}.swift`, native), 'utf8');
function section(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing production section ${start}`);
  return source.slice(from, to);
}

test('actual Swift preparation and retry loop cannot activate, retarget or recover QA reads', (t) => {
  const available = spawnSync('swift', ['--version'], { encoding: 'utf8' });
  if (available.error && 'code' in available.error && available.error.code === 'ENOENT')
    return t.skip('Swift toolchain unavailable');
  assert.equal(available.status, 0, available.stderr);
  const source = read('CommandExecution');
  const helpers = source.includes('  private func qaReadOnlyRefusal(')
    ? section(source, '  private func qaReadOnlyRefusal(', '  private func executeOnMainSafely(')
    : '';
  const safe = section(
    source,
    '  private func executeOnMainSafely(',
    '  private func executeOnMain(command:',
  );
  const prepare = section(
    source,
    '  private func executeOnMain(command:',
    '    switch command.command {',
  );
  const result = spawnSync('swift', ['-'], {
    encoding: 'utf8',
    timeout: 90_000,
    input: `
${readFileSync(new URL('SystemAlertInterruption.swift', native), 'utf8')}
${section(readFileSync(new URL('RecoveryGate.swift', native), 'utf8'), 'enum ReaderPrimitive:', 'struct ReaderReceipt:')}
${section(readFileSync(new URL('DispatchGuard.swift', native), 'utf8'), 'enum DispatchGuard {', '  static func hitTest<T>(')}
}
${section(read('Models'), 'enum CommandType:', 'struct Response:')}
${section(read('Models'), 'struct SnapshotRect:', 'struct SnapshotNode:')}
struct ErrorPayload { var code: String? = nil; let message: String; var mutation: String? = nil; var reason: String? = nil }
struct CandidateLabelProvenanceDiagnostics { var outcome: String }
struct DataPayload { var snapshotGeneration: Int? = nil; var hitProbe: String? = nil; var liveCheckReason: String? = nil; var nodes: [Int]? = nil; var labelProvenanceDiagnostics: CandidateLabelProvenanceDiagnostics? = nil }
func runnerPayload(_ payload: DataPayload, appProcessIdentifier: Int?) -> DataPayload { payload }
struct Response { let ok: Bool; var data: DataPayload? = nil; var error: ErrorPayload? = nil }
enum RunnerErrorDomain { static let exception = "exception"; static let general = "general" }
enum RunnerErrorCode { static let objcException = 1; static let commandReturnedNoResponse = 2 }
enum RunnerEnv { static var physical = false; static func isPhysical() -> Bool { physical } }
var activations = 0
var existenceWaits = 0
class XCUIApplication {
  enum State { case runningForeground, runningBackground, notRunning }
  var state: State = .runningForeground
  var exists = true
  init(bundleIdentifier: String = "qa.app") {}
  func activate() { activations += 1; state = .runningForeground; exists = true }
  func waitForExistence(timeout: Double) -> Bool { existenceWaits += 1; return exists }
}
class XCUIElement {}
enum RunnerObjCExceptionCatcher {
  static var failNext = false
  static var onFail: (() -> Void)?
  static func catchException(_ body: () -> Void) -> String? {
    if failNext { failNext = false; onFail?(); return "kAXErrorServerNotFound" }
    body(); return nil
  }
}
class Harness {
  func currentUptimeMs() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }
  let app = XCUIApplication()
  var currentApp: XCUIApplication? = XCUIApplication()
  var currentBundleId: String? = "qa.app"
  var currentSnapshotGeneration = 0
  var lastSnapshotEndedAt: Double? = nil
  let mainThreadExecutionTimeout = 30.0
  let appExistenceTimeout = 1.0
  let retryCooldown = 0.0
  var sleeps = 0
  var reads = 0
  var refuseRead = false
  var throwRead = false
  var appAlertInterruptions = 0
  var gestureIssueRaised = false
  var inGesture = false
  var claimedPrompt: XCUIElement?
  var ledger = GestureLedger()
  var gestureAllowances = 0
  func allowGestures() { gestureAllowances += 1 }
  func systemAlertInterruptionResponse(claimed: XCUIElement) -> Response { Response(ok: false, error: ErrorPayload(code: "SYSTEM_ALERT_INTERRUPTION", message: "a system prompt is open")) }
  static func appAlertInterruptionResponse(singleGesture: Bool = true) -> Response { Response(ok: false) }
  func sleepFor(_ seconds: Double) { sleeps += 1 }
  func shouldRetryException(_ command: Command, message: String) -> Bool { true }
  func shouldRetryCommand(_ command: Command) -> Bool { true }
  func shouldRetryResponse(_ response: Response) -> Bool { !response.ok }
  func isRunnerLifecycleCommand(_ command: CommandType) -> Bool { false }
  func isInteractionCommand(_ command: CommandType) -> Bool { command == .tap }
  func applyInteractionStabilizationIfNeeded() {}
  var actions: [ReaderPrimitive] = []
  func nativeAction(_ kind: ReaderPrimitive, _ body: () -> Void) { actions.append(kind); body() }
  func targetNeedsActivation(_ target: XCUIApplication) -> Bool { target.state != .runningForeground }
  func activateTarget(bundleId: String, reason: String) -> XCUIApplication {
    let target = XCUIApplication(bundleIdentifier: bundleId); target.activate()
    currentApp = target; currentBundleId = bundleId; return target
  }
  func platformPresenceFailure() -> Response { Response(ok: false) }
  func snapshotPlatformPresence(app: XCUIApplication, appId: String, presenceBudgetMs: Int) -> DataPayload { DataPayload() }
  var metadataReads = 0
  func snapshotCandidateLabelProvenance(app: XCUIApplication, indices: [Int], budgetMs: Int) -> DataPayload {
    metadataReads += 1
    precondition(indices == [2] && budgetMs == 777)
    return DataPayload()
  }
  func retainSnapshotTargets(_ nodes: [Int]) {}
  func readHitProbeWithReason(app: XCUIApplication, command: Command) -> (result: String, reason: String?) { ("unavailable", nil) }
  func observedProcessIdentifier(_ target: XCUIApplication) -> Int? { 7 }
  var alertTaps = 0
  func systemAlertTap(label: String?, title: String?) -> Response { alertTaps += 1; return Response(ok: true) }
  var refusalAfter: Int? = nil
  var refusalChecks = 0
  var attemptedChecks = 0
  func physicalCommandRefusal(_ command: Command, attempted: Bool = false) -> Response? {
    refusalChecks += 1
    if attempted { attemptedChecks += 1 }
    guard let after = refusalAfter, refusalChecks > after else { return nil }
    return Response(ok: false, error: ErrorPayload(code: "IOS_OWNER_PROMPT_PRESENT", message: "a system prompt is open"))
  }
${helpers}
${safe}
${prepare}
    reads += 1
    if throwRead { throw NSError(domain: "read", code: 1) }
    return Response(ok: !refuseRead, error: refuseRead ? ErrorPayload(message: "app is not available") : nil)
  }
  func run(_ command: Command) throws -> Response { try executeOnMainSafely(command: command) }
}
let decoder = JSONDecoder()
func command(_ verb: String, qa: Bool = true, bundle: String = "qa.app") throws -> Command {
  try decoder.decode(Command.self, from: Data("{\\"command\\":\\"\\(verb)\\",\\"appBundleId\\":\\"\\(bundle)\\",\\"qaReadOnly\\":\\(qa)}".utf8))
}
for verb in ["snapshot", "verifyInput", "isScreenStatic"] {
  for state in ["missing", "background", "changed", "gone", "stopped"] {
    let h = Harness()
    let original = h.currentApp
    if state == "missing" { h.currentApp = nil }
    if state == "background" { h.currentApp!.state = .runningBackground }
    if state == "stopped" { h.currentApp!.state = .notRunning }
    if state == "changed" { h.currentBundleId = "other.app" }
    if state == "gone" { h.currentApp!.exists = false }
    let before = activations
    let result = try h.run(command(verb))
    precondition(!result.ok && result.error?.code == "ACTION_CONTEXT_CHANGED", "QA read admitted \\(verb) \\(state)")
    precondition((result.error?.reason == "app-not-running") == (state == "stopped"), "app-not-running \\(verb) \\(state)")
    precondition(activations == before && h.sleeps == 0 && h.reads == 0)
    if state != "missing" { precondition(h.currentApp === original) }
  }
  for failure in ["exception", "swift", "response"] {
    let h = Harness(); let original = h.currentApp
    RunnerObjCExceptionCatcher.failNext = failure == "exception"
    h.throwRead = failure == "swift"; h.refuseRead = failure == "response"
    let result = try h.run(command(verb))
    precondition(!result.ok && result.error?.code == "ACTION_CONTEXT_CHANGED" && result.error?.reason == nil)
    precondition(h.currentApp === original && h.currentBundleId == "qa.app" && h.sleeps == 0 && h.reads <= 1)
  }
  let h = Harness()
  let admitted = try h.run(command(verb))
  precondition(admitted.ok)
  precondition(h.reads == 1)
}
for generation in [0, 1] {
  let h = Harness(); let original = h.currentApp; let before = activations
  let request = try decoder.decode(Command.self, from: Data("{\\"command\\":\\"snapshot\\",\\"qaReadOnly\\":true,\\"appBundleId\\":\\"qa.app\\",\\"platformPresence\\":true,\\"presenceBudgetMs\\":777,\\"snapshotGeneration\\":\\(generation),\\"labelProvenance\\":[2]}".utf8))
  let response = try h.run(request)
  precondition(response.ok && h.metadataReads == (generation == 0 ? 1 : 0))
  precondition(h.currentSnapshotGeneration == 0 && h.currentApp === original && activations == before)
}
let wrong = Harness()
let rejected = try wrong.run(command("tap"))
precondition(!rejected.ok)
let legacy = Harness(); legacy.currentApp = nil
let before = activations
let legacyResult = try legacy.run(command("snapshot", qa: false))
precondition(legacyResult.ok)
precondition(activations == before + 1)
// The unbound app still needs activation, and the reader must account for that action exactly once.
let unbound = Harness(); unbound.app.state = .runningBackground
let unboundResult = try unbound.run(command("tap", qa: false, bundle: ""))
precondition(unboundResult.ok && unbound.actions == [.activate] && activations == before + 2)
existenceWaits = 0
let present = Harness()
let presentTap = try present.run(command("tap", qa: false))
precondition(presentTap.ok && existenceWaits == 0, "a present app must not pay an existence wait")
let alert = Harness(); alert.currentApp!.state = .runningBackground
let beforeAlert = activations
let alertResult = try alert.run(command("systemAlertTap", qa: false))
precondition(alertResult.ok && alert.alertTaps == 1 && activations == beforeAlert && alert.reads == 0, "a system alert tap must never select or activate the app")
let gone = Harness(); gone.currentApp!.exists = false; gone.app.exists = false
_ = try gone.run(command("tap", qa: false))
precondition(existenceWaits > 0, "a missing app must still be waited for")
// An Objective-C exception skips the end of monitorGesture. Left on, XCTest's setting would refuse every later gesture.
let cut = Harness()
var allowancesAtFailure = 0
RunnerObjCExceptionCatcher.onFail = { allowancesAtFailure = cut.gestureAllowances }
RunnerObjCExceptionCatcher.failNext = true
_ = try cut.run(command("snapshot"))
RunnerObjCExceptionCatcher.onFail = nil
precondition(allowancesAtFailure == 1, "a command must allow gestures before it starts")
precondition(cut.gestureAllowances == 2, "a command must allow gestures again after an exception")
// On a phone, a prompt latched during the call ends it as the prompt, never as a failed or retried read.
RunnerEnv.physical = true
for failure in ["exception", "swift", "response"] {
  for qa in [true, false] {
    let h = Harness(); h.refusalAfter = 1
    RunnerObjCExceptionCatcher.failNext = failure == "exception"
    h.throwRead = failure == "swift"; h.refuseRead = failure == "response"
    let result = try h.run(command("snapshot", qa: qa))
    precondition(!result.ok && result.error?.code == "IOS_OWNER_PROMPT_PRESENT", "prompt hidden by \\(failure) qa=\\(qa)")
    precondition(h.sleeps == 0 && h.reads <= 1, "prompt retried after \\(failure) qa=\\(qa)")
    precondition(h.refusalChecks == 2 && h.attemptedChecks == 1, "only the check after the attempt says so")
  }
}
let latched = Harness(); latched.refusalAfter = 0
let latchedResult = try latched.run(command("snapshot"))
precondition(latchedResult.error?.code == "IOS_OWNER_PROMPT_PRESENT" && latched.reads == 0)
let clean = Harness()
let cleanResult = try clean.run(command("snapshot"))
precondition(cleanResult.ok && clean.refusalChecks == 1)
RunnerEnv.physical = false
`,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});

test('an interaction waits only what is left of each quiet window', (t) => {
  const available = spawnSync('swift', ['--version'], { encoding: 'utf8' });
  if (available.error && 'code' in available.error && available.error.code === 'ENOENT')
    return t.skip('Swift toolchain unavailable');
  assert.equal(available.status, 0, available.stderr);
  const lifecycle = read('Lifecycle');
  const runner = readFileSync(new URL('QarenIosRunnerTests.swift', native), 'utf8');
  const result = spawnSync('swift', ['-'], {
    encoding: 'utf8',
    timeout: 90_000,
    input: `
import Foundation
${section(lifecycle, 'func remainingInteractionDelay(', '// Free function (not a test-case method)')}
func near(_ actual: TimeInterval, _ expected: TimeInterval) -> Bool { abs(actual - expected) < 1e-9 }
precondition(remainingInteractionDelay(0.2, since: nil, now: 10) == 0)
precondition(near(remainingInteractionDelay(0.2, since: 10, now: 10), 0.2))
precondition(near(remainingInteractionDelay(0.2, since: 10, now: 10.15), 0.05))
precondition(remainingInteractionDelay(0.2, since: 10, now: 11) == 0)
precondition(remainingInteractionDelay(0.2, since: 10, now: 9) == 0.2)
class Harness {
${section(runner, '  let postSnapshotInteractionDelay', '  let scrollInteractionIdleTimeoutDefault')}
  var lastSnapshotEndedAt: TimeInterval?
  var lastTargetActivatedAt: TimeInterval?
  var slept: TimeInterval = 0
  func sleepFor(_ delay: TimeInterval) { slept += max(0, delay) }
${section(lifecycle, '  func applyInteractionStabilizationIfNeeded(', '  func sleepFor(')}
}
func sleptBefore(snapshot: TimeInterval?, activation: TimeInterval?) -> TimeInterval {
  let h = Harness()
  h.lastSnapshotEndedAt = snapshot
  h.lastTargetActivatedAt = activation
  h.applyInteractionStabilizationIfNeeded(now: 10)
  return h.slept
}
precondition(near(sleptBefore(snapshot: nil, activation: nil), 0), "nothing to wait for")
precondition(near(sleptBefore(snapshot: 10, activation: nil), 0.2), "the whole snapshot window")
precondition(near(sleptBefore(snapshot: nil, activation: 10), 0.25), "the whole activation window")
precondition(near(sleptBefore(snapshot: 10, activation: 10), 0.25), "open windows overlap, never add up")
precondition(near(sleptBefore(snapshot: 9.85, activation: nil), 0.05), "only the rest of the snapshot window")
precondition(near(sleptBefore(snapshot: 9, activation: 9), 0), "windows that have passed are not slept again")
`,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});
