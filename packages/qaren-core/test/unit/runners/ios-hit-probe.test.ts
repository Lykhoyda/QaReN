import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const native = new URL(
  '../../../../qaren-ios-runner/QarenIosRunner/QarenIosRunnerUITests/',
  import.meta.url,
);
const read = (name: string) => readFileSync(new URL(name, native), 'utf8');
function section(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing production section: ${start}`);
  return source.slice(from, to);
}

test('the read-only Swift hit probe binds the retained generation and restores dispatch bookkeeping', (t) => {
  if (process.platform !== 'darwin') return t.skip('requires the macOS Swift toolchain');
  const interaction = read('QarenIosRunnerTests+Interaction.swift');
  const models = read('QarenIosRunnerTests+Models.swift');
  const execution = read('QarenIosRunnerTests+CommandExecution.swift');
  const result = spawnSync('swift', ['-'], {
    encoding: 'utf8',
    timeout: 90_000,
    input: `
import Foundation
import CoreGraphics
${read('DispatchGuard.swift')}
${read('AppAlertFront.swift')}
${section(read('RecoveryGate.swift'), 'enum ReaderPrimitive:', 'struct ReaderReceipt:')}
${section(models, 'enum CommandType:', 'struct Response:')}
${section(models, 'struct SnapshotRect:', 'struct SnapshotNode:')}
${section(models, 'struct RetainedSnapshotTarget', 'struct RecordedExactTypeTarget')}
struct ErrorPayload { var code: String? = nil; let message: String; var mutation: String? = nil; var reason: String? = nil }
struct DataPayload: Codable {
  var message: String? = nil
  var gestureStartUptimeMs: Double? = nil
  var gestureEndUptimeMs: Double? = nil
  var x: Double? = nil; var y: Double? = nil
  var referenceWidth: Double? = nil; var referenceHeight: Double? = nil
  var keyboardGuard: String? = nil; var keyboardGuardMs: Double? = nil
  var handledMs: Double? = nil; var liveCheckMs: Double? = nil
  var snapshotGeneration: Int? = nil; var hitProbe: String? = nil
  var occlusionCheck: String? = nil
  var liveCheckReason: String? = nil
  var taps: Int? = nil
  var appAlertTwins: Int? = nil
  var appAlertsBeforeDispatch: Int? = nil
  var appAlertsAfterDispatch: Int? = nil
}
struct Response { let ok: Bool; var data: DataPayload? = nil; var error: ErrorPayload? = nil }
struct QuiescenceStatus { var capabilities: [String] = []; static func current() -> Self { Self() } }
let capabilities = ${section(read('QarenIosRunnerTests+Transport.swift'), 'QuiescenceStatus.current().capabilities', ',\n            commands:')}
precondition(capabilities.contains("LIVE_HIT_PROBE_V1"))
precondition(CommandType(rawValue: "hitProbe") != nil)
final class XCUIElement {
  var label = "Row"
  var identifier = "row"
  var elementType = "Other"
  var frame = CGRect(x: 20, y: 20, width: 300, height: 40)
  var hit = true
  var delay = 0.0
  var focused = false
  var taps = 0
  func tap() { taps += 1; focused = true }
  var isHittable: Bool { Thread.sleep(forTimeInterval: delay); return hit }
}
struct FakeQuery {
  var allElementsBoundByIndex: [XCUIElement]
  var count: Int { allElementsBoundByIndex.count }
  func matching(_ predicate: NSPredicate) -> FakeQuery {
    FakeQuery(allElementsBoundByIndex: allElementsBoundByIndex.filter {
      predicate.evaluate(with: ["identifier": $0.identifier, "label": $0.label])
    })
  }
}
enum FakeType { case any }
enum AppState { case runningForeground, runningBackground, notRunning }
final class XCUIApplication {
  var state: AppState = .runningForeground
  var exists = true
  var nodes: [XCUIElement] = []
  var alerts = FakeQuery(allElementsBoundByIndex: [])
  var queryDelays: [Double] = []
  func descendants(matching: FakeType) -> FakeQuery {
    if !queryDelays.isEmpty { Thread.sleep(forTimeInterval: queryDelays.removeFirst()) }
    return FakeQuery(allElementsBoundByIndex: nodes)
  }
}
enum RunnerObjCExceptionCatcher {
  static var fail = false
  static var failOn = 0
  static var calls = 0
  static func catchException(_ read: () -> Void) -> String? {
    calls += 1
    if fail || calls == failOn { return "exception" }
    read(); return nil
  }
}
enum TypeTargetOutcome { case failure(Response); case bound(XCUIElement, Int, String) }
enum RunnerInteractionOutcome { case performed; case unsupported(String) }
enum RunnerEnv { static var physical = false; static func isPhysical() -> Bool { physical } }
enum KeyboardGuardAction {
  case targetStale, dismissFailed, relayoutRequired
  case keyboardTarget(XCUIElement, CGPoint)
  case proceed(String)
}
final class Harness {
  static let occludedDispatchMessage = "occluded"
  var resolutionDelay = 0.0
  var typed = 0
  var guardEnabled: Bool?
  var coordinateTaps = 0
  var coordinateDoubleTaps = 0
  var tapAnchors: [XCUIElement?] = []
  var forbidCoordinates = false
  func withTemporaryScrollIdleTimeoutIfSupported(_ app: XCUIApplication, _ operation: () -> Void) { operation() }
  func resolveTypeCommandTarget(app: XCUIApplication, command: Command) -> TypeTargetOutcome {
    Thread.sleep(forTimeInterval: resolutionDelay)
    return .bound(app.nodes[0], 0, "exact")
  }
  func isExactInputFocused(app: XCUIApplication, element: XCUIElement) -> Bool { element.focused }
  func waitForExactInputFocus(app: XCUIApplication, element: XCUIElement, timeoutMs: Int) -> Bool { element.focused }
  func keyboardFrameIfVisible(app: XCUIApplication) -> CGRect? { nil }
  func tapAt(app: XCUIApplication, x: Double, y: Double, anchor: XCUIElement? = nil) -> RunnerInteractionOutcome {
    precondition(!forbidCoordinates, "strict focus must never use coordinates")
    coordinateTaps += 1
    tapAnchors.append(anchor)
    return .performed
  }
  func doubleTapAt(app: XCUIApplication, x: Double, y: Double) -> RunnerInteractionOutcome {
    coordinateDoubleTaps += 1
    return .performed
  }
  func findElement(app: XCUIApplication, text: String) -> XCUIElement? { app.nodes.first }
  func activateElement(app: XCUIApplication, element: XCUIElement, action: String) -> RunnerInteractionOutcome { element.tap(); return .performed }
  func resolvedTouchVisualizationFrame(app: XCUIApplication, x: Double, y: Double) -> (x: Double, y: Double, referenceWidth: Double, referenceHeight: Double) { (x, y, 400, 800) }
  func applyKeyboardGuard(app: XCUIApplication, tapX: Double, tapY: Double, command: Command, enabled: Bool) -> KeyboardGuardAction { guardEnabled = enabled; return .proceed("no_keyboard") }
  func activateKeyboardTarget(app: XCUIApplication, retained: XCUIElement, point: CGPoint) -> Bool { retained.tap(); return true }
  func coordinateAnchor(app: XCUIApplication, point: CGPoint, liveTarget: XCUIElement?) -> (decision: DispatchGuard.TapAnchor, element: XCUIElement?) { (.liveTarget, liveTarget) }
  static func appAlertInterruptionResponse() -> Response { Response(ok: false) }
${section(execution, '  private func currentUptimeMs()', '  private func executeFocusedType(')}
  func tap(_ command: Command) -> Response {
    let activeApp = currentApp!
${section(execution, '    let handlingStart = currentUptimeMs()', '    if command.command == .hitProbe')}
${section(execution, '    case .tap:', '    case .mouseClick:').slice('    case .tap:'.length)}
  }
  func gesture(_ kind: ReaderPrimitive, _ operation: () -> Void) { operation() }
  func movedDispatchResponse() -> Response {
    Response(ok: false, error: ErrorPayload(code: "TARGET_MOVED_BEFORE_DISPATCH", message: "moved", mutation: "none"))
  }
  func executeFocusedType(app: XCUIApplication, text: String, replace: Bool, prepareReplacement: Bool, deleteCount: Int, handlingStartedAt: Double? = nil) -> Response {
    typed += 1; return Response(ok: true)
  }
  func type(_ command: Command) -> Response {
    let activeApp = currentApp!
${section(execution, '    let handlingStart = currentUptimeMs()', '    if command.command == .hitProbe')}
${section(section(execution, '    case .type:', '    case .verifyInput:'), '      guard let text = command.text else {', '      var keyboardWait:')}
    typed += 1
    return Response(ok: true)
  }
  var currentBundleId: String? = "dev.fixture"
  var currentApp: XCUIApplication?
  func execute(_ command: Command) -> Response { executeHitProbe(command: command) }
${section(execution, '  private func qaReadOnlyRefusal(', '  // Reads the cached')}
${section(execution, '  private func qaReadOnlyTarget(command:', '  private func gestureIssueResponse')}
${section(execution, '  private func executeHitProbe(', '  private func executeOnMain(')}
  var currentSnapshotGeneration = 7
  var retainedSnapshotTargets: [Int: RetainedSnapshotTarget] = [:]
  var lastLiveTarget: XCUIElement?
  var lastLiveCheckUnavailable: String?
  var lastAppAlertTwins: Int?
  var lastAppAlertsBeforeDispatch: Int?
  var openTwins: Int?
  func liveAppAlertTwins(app: XCUIApplication) -> Int? { openTwins }
  func retainedInsideAppAlert(_ index: Int) -> Bool { openTwins != nil }
  func appAlertsAfterDispatch(app: XCUIApplication, before: Int) -> Int? { nil }
  var lastMovedFrames: (retained: CGRect, live: CGRect, retainedIdentity: DispatchGuard.NodeIdentity?, liveIdentity: DispatchGuard.NodeIdentity?)?
  func elementTypeName(_ type: String) -> String { type }
${section(interaction, '  func boundedHittable(', '  func movedDispatchResponse()')}
}
let decoder = JSONDecoder()
func command(_ generation: Int = 7) -> Command {
  try! decoder.decode(Command.self, from: Data("{\\"command\\":\\"hitProbe\\",\\"qaReadOnly\\":true,\\"appBundleId\\":\\"dev.fixture\\",\\"snapshotGeneration\\":\\(generation),\\"snapshotNodeIndex\\":6}".utf8))
}
let h = Harness()
let app = XCUIApplication()
h.currentApp = app
let target = XCUIElement()
let old = XCUIElement()
app.nodes = [target]
func retain(_ identifier: String? = "row", _ label: String? = "Row", _ generation: Int = 7) {
  h.retainedSnapshotTargets[6] = RetainedSnapshotTarget(
    generation: generation, index: 6, type: "Other", label: label, identifier: identifier,
    rect: SnapshotRect(x: 20, y: 20, width: 300, height: 40)
  )
}
h.lastLiveTarget = old
h.lastLiveCheckUnavailable = "original"
h.lastMovedFrames = (CGRect.zero, CGRect.zero, nil, nil)
h.lastAppAlertTwins = 3
func probe(_ expected: String, _ generation: Int = 7) {
  precondition(h.readHitProbe(app: app, command: command(generation)) == expected)
  precondition(h.lastLiveTarget === old)
  precondition(h.lastLiveCheckUnavailable == "original")
  precondition(h.lastMovedFrames?.retained == CGRect.zero)
  precondition(h.lastAppAlertTwins == 3)
}
retain(); probe("hittable")
precondition(h.execute(command()).data?.hitProbe == "hittable")
precondition(h.lastLiveTarget === old)
var unsafe = command(); unsafe.qaReadOnly = false
precondition(!h.execute(unsafe).ok)
h.currentBundleId = "different"
precondition(!h.execute(command()).ok)
h.currentBundleId = "dev.fixture"
app.state = .runningBackground
precondition(!h.execute(command()).ok)
app.state = .runningForeground
target.hit = false; probe("not-hittable"); target.hit = true
retain(nil); probe("hittable")
retain(nil, nil); probe("unavailable")
retain(); probe("unavailable", 6)
retain("row", "Row", 8); probe("unavailable")
retain(); app.nodes = [target, XCUIElement()]; probe("unavailable")
app.nodes = []; probe("unavailable")
app.nodes = [target]; target.frame.origin.y = 25; probe("moved")
target.frame.origin.y = 20
RunnerObjCExceptionCatcher.fail = true; probe("unavailable"); RunnerObjCExceptionCatcher.fail = false
target.delay = 0.32; probe("unavailable"); target.delay = 0
func reason(_ expected: String?, _ generation: Int = 7) {
  let payload = h.execute(command(generation)).data
  precondition(payload?.hitProbe == (expected == nil ? "hittable" : "unavailable"))
  precondition(payload?.liveCheckReason == expected, "\\(String(describing: expected))")
  precondition(h.lastLiveCheckUnavailable == "original")
}
retain(); reason(nil)
retain(nil, nil); reason("no-identity")
retain(); reason("expired", 6)
app.nodes = [target, XCUIElement()]; reason("ambiguous")
app.nodes = []; reason("absent")
app.nodes = [target]; target.delay = 0.4; reason("deadline"); target.delay = 0
retain()
precondition(h.liveTargetCheck(app: app, command: command(), deadline: 0) == .unavailable)
func ordinaryTap(_ generation: Int = 7) -> Response {
  h.coordinateTaps = 0; target.taps = 0; RunnerObjCExceptionCatcher.calls = 0
  return h.tap(try! decoder.decode(Command.self, from: Data(#"{"command":"tap","x":40,"y":40,"snapshotGeneration":\\#(generation),"snapshotNodeIndex":6}"#.utf8)))
}
func sent(_ scenario: String, word: String?, check: String, generation: Int = 7) {
  let reply = ordinaryTap(generation)
  precondition(reply.ok, "ordinary tap refused \\(scenario)")
  precondition(h.coordinateTaps == 1 && target.taps == 0, "ordinary tap \\(scenario) was not one coordinate tap")
  let encoded = try! JSONSerialization.jsonObject(with: JSONEncoder().encode(reply.data!)) as! [String: Any]
  precondition(encoded["occlusionCheck"] as? String == check, "\\(scenario): occlusionCheck \\(String(describing: encoded["occlusionCheck"]))")
  precondition(encoded["liveCheckReason"] as? String == word, "\\(scenario): liveCheckReason \\(String(describing: encoded["liveCheckReason"]))")
}
func reset() {
  app.nodes = [target]; target.hit = true; target.delay = 0; target.frame.origin.y = 20; retain()
  RunnerObjCExceptionCatcher.fail = false; RunnerObjCExceptionCatcher.failOn = 0
}
reset(); sent("hittable", word: nil, check: "hit-tested")
reset(); app.nodes = [target, XCUIElement()]; sent("two matches", word: "ambiguous", check: "unavailable")
reset(); app.nodes = []; sent("no match", word: "absent", check: "unavailable")
reset(); retain(nil, nil); sent("no identity", word: "no-identity", check: "unavailable")
reset(); sent("another generation", word: "expired", check: "unavailable", generation: 6)
reset(); RunnerObjCExceptionCatcher.fail = true; sent("search threw", word: "exception", check: "unavailable")
reset(); RunnerObjCExceptionCatcher.failOn = 2; sent("frame read threw", word: "read-failed", check: "unavailable")
reset(); RunnerObjCExceptionCatcher.failOn = 3; sent("hit read threw", word: "read-failed", check: "unavailable")
reset(); target.delay = 0.32; sent("deadline", word: "deadline", check: "unavailable")
reset(); h.coordinateTaps = 0; h.coordinateDoubleTaps = 0; h.tapAnchors = []; target.taps = 0
let double = h.tap(try! decoder.decode(Command.self, from: Data(#"{"command":"tap","x":40,"y":40,"doubleTap":true,"snapshotGeneration":7,"snapshotNodeIndex":6}"#.utf8)))
precondition(double.ok && double.data?.taps == 2, "a double tap must read back two taps")
precondition(h.coordinateTaps == 2 && h.coordinateDoubleTaps == 0 && target.taps == 0, "a double tap is two taps, never XCTest's own double-tap gesture")
precondition(h.tapAnchors.count == 2 && h.tapAnchors[0] === target && h.tapAnchors[1] == nil, "the second tap must not reuse an anchor the first tap may have removed")
reset(); h.coordinateTaps = 0; h.coordinateDoubleTaps = 0; h.tapAnchors = []; target.taps = 0
let strictDouble = h.tap(try! decoder.decode(Command.self, from: Data(#"{"command":"tap","x":40,"y":40,"doubleTap":true,"requireLiveHit":true,"snapshotGeneration":7,"snapshotNodeIndex":6}"#.utf8)))
precondition(strictDouble.ok && strictDouble.data?.taps == 2, "a live-hit double tap must read back two taps")
precondition(target.taps == 1 && h.coordinateTaps == 1 && h.coordinateDoubleTaps == 0, "a live-hit double tap activates the target once, then taps its point")
precondition(h.tapAnchors.count == 1 && h.tapAnchors[0] == nil, "a live-hit double tap's second tap must not re-resolve the target")
reset(); target.hit = false
let occluded = ordinaryTap()
precondition(!occluded.ok && occluded.error?.code == "FOCUS_TARGET_OCCLUDED" && h.coordinateTaps == 0 && target.taps == 0)
reset(); target.frame.origin.y = 25
let movedTap = ordinaryTap()
precondition(!movedTap.ok && movedTap.error?.code == "TARGET_MOVED_BEFORE_DISPATCH" && h.coordinateTaps == 0 && target.taps == 0)
// Intent: a Tap on identical stacked alerts was refused only because its second query outlasted 0.3 s.
// Hosted simulators took up to 0.48 s for it; past the strict limit the refusal names the reason.
reset()
let behind = XCUIElement(); behind.hit = false
app.nodes = [behind, target]; app.alerts = FakeQuery(allElementsBoundByIndex: [behind, target]); h.openTwins = 2
app.queryDelays = [0, 0.48]
let slowStack = ordinaryTap()
precondition(slowStack.ok, "a stacked tap proven after 0.48 s was refused: \\(String(describing: slowStack.error?.message))")
precondition(target.taps == 1 && behind.taps == 0 && h.coordinateTaps == 0, "a stacked tap must activate the front alert's button only")
app.queryDelays = [0, 1.1]
let lateStack = ordinaryTap()
precondition(!lateStack.ok && lateStack.error?.code == "LIVE_HIT_UNPROVEN" && lateStack.error?.mutation == "none")
precondition(lateStack.error!.message.hasPrefix("LIVE_HIT_UNPROVEN: deadline;"), lateStack.error!.message)
precondition(target.taps == 0 && behind.taps == 0 && h.coordinateTaps == 0, "an unproven stacked tap must send nothing")
h.openTwins = nil; app.alerts = FakeQuery(allElementsBoundByIndex: [])
reset()
h.forbidCoordinates = true
func typeCommand(focused: Bool = false) -> Command {
  try! decoder.decode(Command.self, from: Data("{\\"command\\":\\"type\\",\\"text\\":\\"x\\",\\"snapshotGeneration\\":7,\\"snapshotNodeIndex\\":6,\\"requireLiveHit\\":true,\\"focused\\":\\(focused)}".utf8))
}
for scenario in ["negative", "unavailable", "moved", "late", "ambiguous", "focused-mode"] {
  app.nodes = [target]; target.hit = true; target.delay = 0; target.focused = false; target.taps = 0
  target.frame.origin.y = 20; h.typed = 0; retain()
  if scenario == "negative" { target.hit = false }
  if scenario == "unavailable" { retain(nil, nil) }
  if scenario == "moved" { target.frame.origin.y = 25 }
  if scenario == "late" { target.delay = 0.32 }
  if scenario == "ambiguous" { app.nodes.append(XCUIElement()) }
  let result = h.type(typeCommand(focused: scenario == "focused-mode"))
  precondition(!result.ok, "strict focus admitted \\(scenario)")
  precondition(target.taps == 0 && h.typed == 0, "strict refusal mutated \\(scenario)")
}
app.nodes = [target]; target.hit = true; target.delay = 0; target.focused = false; target.taps = 0
h.typed = 0; h.resolutionDelay = 0.35; retain()
precondition(h.type(typeCommand()).ok, "strict focus needs a fresh post-resolution deadline")
precondition(target.taps == 1 && h.typed == 1)
h.resolutionDelay = 0; target.taps = 0; h.typed = 0; target.focused = true
precondition(h.type(typeCommand()).ok)
precondition(target.taps == 0 && h.typed == 1)
let tap = try! decoder.decode(Command.self, from: Data(#"{"command":"tap","x":40,"y":40,"snapshotGeneration":7,"snapshotNodeIndex":6,"requireLiveHit":true}"#.utf8))
let reply = h.tap(tap)
precondition(reply.ok)
let payload = reply.data!
precondition(payload.liveCheckMs! >= 0 && payload.handledMs! >= 0)
precondition(h.guardEnabled == true, "a simulator tap may hide the keyboard covering its target")
// Intent: a run on someone's own phone sends the listed tap and no keyboard gesture of its own.
RunnerEnv.physical = true
precondition(h.tap(tap).ok && h.guardEnabled == false, "a phone tap must not hide the keyboard")
RunnerEnv.physical = false
precondition(payload.handledMs! >= payload.gestureEndUptimeMs! - payload.gestureStartUptimeMs!)
let encoded = try! JSONSerialization.jsonObject(with: JSONEncoder().encode(payload)) as! [String: Any]
precondition(encoded["liveCheckMs"] != nil && encoded["handledMs"] != nil)
// A phone's read passed 0.3 s and its tap was refused; only a strict tap waits longer.
target.taps = 0; target.delay = 0.32
precondition(h.tap(tap).ok && target.taps == 1, "a strict tap proven after 0.32 s must be sent")
target.taps = 0; target.delay = 1.1
let late = h.tap(tap)
precondition(!late.ok && late.error?.code == "LIVE_HIT_UNPROVEN" && target.taps == 0)
precondition(late.error!.message.hasPrefix("LIVE_HIT_UNPROVEN: unavailable;"), late.error!.message)

`,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});
