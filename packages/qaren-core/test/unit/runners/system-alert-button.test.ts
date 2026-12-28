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
function section(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing production section ${start}`);
  return source.slice(from, to);
}

// Intent: declining an iOS prompt on a slow computer must answer before the client gives up, and must still refuse
// when two elements of any type carry the chosen label.
// Intent: after an Open link line the runner answers only the question that names the app under test.
// The stand-in query cannot show how XCTest itself reads the label; the prompt rows of the native suite do.
test('the prompt press looks only at elements with the chosen label, refuses a duplicate and a prompt with another title', (t) => {
  const available = spawnSync('swift', ['--version'], { encoding: 'utf8' });
  if (available.error && 'code' in available.error && available.error.code === 'ENOENT')
    return t.skip('Swift toolchain unavailable');
  assert.equal(available.status, 0, available.stderr);
  const modal = read('QarenIosRunnerTests+SystemModal.swift');
  // The command is compiled out on macOS, where this test runs.
  const tap = section(
    modal,
    '  func systemAlertTap(label:',
    '  #if !os(macOS) && !os(tvOS)',
  ).replace('#if os(macOS) || os(tvOS)', '#if os(tvOS)');
  const result = spawnSync('swift', ['-'], {
    encoding: 'utf8',
    timeout: 90_000,
    input: `
#if canImport(CoreGraphics)
import CoreGraphics
#endif
${read('SystemAlertTap.swift')}
struct SnapshotRect { let x: Double; let y: Double; let width: Double; let height: Double }
struct ErrorPayload { let code: String; let message: String; let mutation: String }
struct DataPayload { let message: String; var tappedLabel: String?; var tappedRect: SnapshotRect?; var alertClosed: Bool? }
struct Response { let ok: Bool; var data: DataPayload? = nil; var error: ErrorPayload? = nil }
enum RunnerObjCExceptionCatcher {
  static func catchException(_ body: () -> Void) -> String? { body(); return nil }
}
// Linux's Foundation has no format predicates, so this stand-in knows the one format the runner sends.
struct NSPredicate {
  let label: String
  init(format: String, _ label: String) {
    precondition(format == "label == %@", "unknown predicate \\(format)")
    self.label = label
  }
}
struct Query {
  var elements: [XCUIElement]
  func matching(_ predicate: NSPredicate) -> Query { Query(elements: elements.filter { $0.label == predicate.label }) }
  var allElementsBoundByIndex: [XCUIElement] { elements }
}
var looks = 0
var taps: [String] = []
class XCUIElement {
  enum ElementType: Int { case any, other, staticText, button, cell, link, menuItem, checkBox, \`switch\` }
  let elementType: ElementType
  let label: String
  let isHittable: Bool
  let frame: CGRect
  var children: [XCUIElement] = []
  init(_ type: ElementType, _ label: String, y: Double, hittable: Bool = true) {
    elementType = type; self.label = label; isHittable = hittable
    frame = CGRect(x: 60, y: y, width: 270, height: 44)
  }
  var exists: Bool { looks += 1; return true }
  var buttons: Query { descendants(matching: .button) }
  func descendants(matching type: ElementType) -> Query {
    Query(elements: type == .any ? children : children.filter { $0.elementType == type })
  }
  func tap() { taps.append("\\(elementType) \\(label)") }
}
class Harness {
  enum Kind { case alert }
${section(read('QarenIosRunnerTests.swift'), '  let actionableTypes:', '  func markRunnerWedged(')}
  let springboard = 0
  var prompt = XCUIElement(.other, "Location", y: 0)
  var lastExactTypeTarget: Int?
  func firstBlockingSystemModal(in _: Int) -> XCUIElement? { prompt }
  func systemModalSignature(_ modal: XCUIElement) -> SystemAlertTap.Signature? {
    .init(title: modal.label, buttons: modal.buttons.allElementsBoundByIndex.map { $0.label })
  }
  func observeSystemModals() -> SystemAlertTap.Observation { .modals([]) }
  func gesture(_: Kind, _ body: () -> Void) -> Bool { body(); return false }
  func sleepFor(_: Double) {}
${tap}
${section(modal, '  private func safeElementsQuery(', '  private func safeIsBlockingSystemModal(')}
${section(modal, '  private func actionableElements(', '  private func preferredSystemModalTitle(')}
}
func press(_ extra: [XCUIElement], decline: Bool = true) -> (response: Response, looks: Int, taps: [String]) {
  let h = Harness()
  h.prompt.children = (0..<34).map { XCUIElement(.other, "", y: Double($0)) }
    + [XCUIElement(.button, "Allow Once", y: 400), XCUIElement(.button, "Allow While Using App", y: 450)]
    + (decline ? [XCUIElement(.button, "Don’t Allow", y: 500)] : []) + extra
  looks = 0; taps = []
  let response = h.systemAlertTap(label: "Don’t Allow")
  return (response, looks, taps)
}
let plain = press([])
precondition(plain.response.ok && plain.taps == ["button Don’t Allow"], "the chosen button is pressed once")
precondition(plain.looks <= 3, "the press looked at \\(plain.looks) elements of a prompt with one chosen button")
let link = press([XCUIElement(.link, "Don’t Allow", y: 560)])
precondition(link.response.error?.code == "SYSTEM_ALERT_BUTTON_AMBIGUOUS" && link.taps.isEmpty, "a link with the chosen label must refuse the press")
let twin = press([XCUIElement(.button, "Don’t Allow", y: 560)])
precondition(twin.response.error?.code == "SYSTEM_ALERT_BUTTON_AMBIGUOUS" && twin.taps.isEmpty, "a second button with the chosen label must refuse the press")
let only = press([XCUIElement(.link, "Don’t Allow", y: 560)], decline: false)
precondition(only.response.ok && only.taps == ["link Don’t Allow"], "a label that only a link carries is still pressed")
let inert = press([XCUIElement(.staticText, "Don’t Allow", y: 500), XCUIElement(.button, "Don’t Allow", y: 560, hittable: false)])
precondition(inert.response.ok && inert.taps == ["button Don’t Allow"], "a text or a covered button with the label is no second choice")
let missing = press([], decline: false)
precondition(missing.response.error?.code == "SYSTEM_ALERT_BUTTON_NOT_FOUND" && missing.taps.isEmpty, "a missing label must refuse the press")
func answer(_ title: String, expecting expected: String) -> (response: Response, taps: [String]) {
  let h = Harness()
  h.prompt = XCUIElement(.other, title, y: 0)
  h.prompt.children = [XCUIElement(.button, "Cancel", y: 400), XCUIElement(.button, "Open", y: 450)]
  taps = []
  let response = h.systemAlertTap(label: "Open", title: expected)
  return (response, taps)
}
let own = answer("Open in “Shop”?", expecting: "Open in “Shop”?")
precondition(own.response.ok && own.taps == ["button Open"], "the question with the named title is answered")
for title in ["Open in “Shop Two”?", "“Shop” wants to open “Shop Two”", "“Shop Two” wants to open “Shop”", ""] {
  let other = answer(title, expecting: "Open in “Shop”?")
  precondition(other.response.error?.code == "SYSTEM_ALERT_TITLE_MISMATCH" && other.response.error?.mutation == "none" && other.taps.isEmpty, "a tap went to \\(title)")
}
print("done")
`,
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.error ?? ''}`);
  assert.equal(result.stdout.trim(), 'done');
});
