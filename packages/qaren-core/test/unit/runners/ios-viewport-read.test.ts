import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { literalEvidence } from '../../../dist/qa/evidence.js';
import { prepareTarget } from '../../../dist/qa/resolve.js';
import { join, type NativeNode } from '../../../dist/qa/screen.js';
import { untitled, untitledScreen, type UntitledNode } from '../../helpers/untitled-alerts.ts';

const native = new URL(
  '../../../../qaren-ios-runner/QarenIosRunner/QarenIosRunnerUITests/',
  import.meta.url,
);

function section(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `missing production section: ${start}`);
  return source.slice(from, to);
}

const runner = readFileSync(new URL('QarenIosRunnerTests.swift', native), 'utf8');

test('text contract: confirmsViewportWithTree is true only inside #if os(iOS)', () => {
  // The iOS branch cannot compile on the macOS host, so the gate is pinned as source text; the executed selection rows below cover its behavior.
  assert.match(
    runner,
    /^#if os\(iOS\)\n[ \t]*let confirmsViewportWithTree = true\n#else\n[ \t]*let confirmsViewportWithTree = false\n#endif$/m,
  );
});

// The runner sends a view without words of its own under the first words up to four levels inside it, so a saved label
// equal to those is not the view's own. The test checks that the reader sends the saved tree again from what is left.
function ownWords(tree: UntitledNode[]): UntitledNode[] {
  const own = tree.map((node) => ({ ...node }));
  const wordsInside = (index: number, level = 1): string | undefined => {
    for (const child of own.filter((node) => node.parentIndex === index)) {
      const words =
        child.label ?? child.value ?? (level < 4 ? wordsInside(child.index, level + 1) : undefined);
      if (words !== undefined) return words;
    }
    return undefined;
  };
  for (const node of own.toReversed())
    if (!['Button', 'StaticText'].includes(node.type) && node.label === wordsInside(node.index))
      delete node.label;
  return own;
}

function swiftHarness(): string {
  const source = readFileSync(new URL('QarenIosRunnerTests+Snapshot.swift', native), 'utf8');
  const models = readFileSync(new URL('QarenIosRunnerTests+Models.swift', native), 'utf8');
  const predicates = readFileSync(new URL('SnapshotPredicates.swift', native), 'utf8');
  const fastSnapshotLimit = /^  let fastSnapshotLimit = (\d+)$/m.exec(runner)?.[1];
  assert.ok(fastSnapshotLimit);
  // Compile the iOS filtering policy on macOS as well as on Linux.
  const iosPredicates = predicates
    .slice(predicates.indexOf('// GH #395'))
    .replace('#if os(macOS)', '#if false');
  // AppAlertFront.swift imports CoreGraphics unguarded; Linux Swift has none, and Foundation carries CGRect there.
  return `
import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif
${readFileSync(new URL('AppAlertFront.swift', native), 'utf8').replace(/^import CoreGraphics$/m, '')}
${section(models, 'enum SnapshotViewportSource:', 'struct DataPayload:')}
${section(models, 'struct SnapshotRect:', 'struct SystemModalDiagnostic:')}
${section(models, 'struct PlatformPresenceCapture:', 'struct RecordedExactTypeTarget')}
${models.slice(models.indexOf('struct SnapshotOptions {'))}
${iosPredicates}
${source.slice(source.indexOf('final class PresenceCaptureTiming'))}

// XCTest stand-ins. Live windows share the app's log and persist their last scripted value.
final class ReadLog {
  var calls: [String] = []
  var visitedTrees: [String] = []
}

enum Unavailable: Error { case read }

final class XCUIElementSnapshot {
  static var onLabelRead: () -> Void = {}
  let elementType: XCUIElement.ElementType
  let identifier: String
  private let words: String
  var label: String { Self.onLabelRead(); return words }
  let value: Any?
  let frame: CGRect
  let isEnabled = true
  var onSelectionRead: () -> Void = {}
  var isSelected: Bool { onSelectionRead(); return false }
  let children: [XCUIElementSnapshot]

  init(_ type: XCUIElement.ElementType, _ frame: CGRect, id: String = "", label: String = "",
       value: String? = nil, children: [XCUIElementSnapshot] = []) {
    elementType = type; self.frame = frame; identifier = id; words = label
    self.value = value; self.children = children
  }
}

class XCUIElement {
  // XCTest's own values: the runner names an alert and a sheet by them.
  enum ElementType: UInt {
    case any = 0, other = 1, application = 2, window = 4, sheet = 5, alert = 7, button = 9, checkBox = 12,
      navigationBar = 21, tabBar = 22, toolbar = 24, table = 26, collectionView = 32, slider = 33,
      segmentedControl = 37, picker = 38, \u0060switch\u0060 = 40, link = 42, image = 43, searchField = 45,
      scrollView = 46, staticText = 48, textField = 49, secureTextField = 50, textView = 52, menuItem = 54,
      cell = 75, stepper = 79
  }

  let tag: String
  let log: ReadLog
  private var existence: [Bool]
  private var frames: [CGRect]
  private var trees: [XCUIElementSnapshot?]

  init(_ tag: String, _ log: ReadLog, exists: [Bool] = [true], frames: [CGRect] = [],
       trees: [XCUIElementSnapshot?] = []) {
    self.tag = tag; self.log = log; existence = exists; self.frames = frames; self.trees = trees
  }

  var exists: Bool {
    log.calls.append(tag + ".exists")
    let value = existence[0]
    if existence.count > 1 { existence.removeFirst() }
    return value
  }

  var frame: CGRect {
    log.calls.append(tag + ".frame")
    let value = frames[0]
    if frames.count > 1 { frames.removeFirst() }
    return value
  }

  func snapshot() throws -> XCUIElementSnapshot {
    log.calls.append("fetch:" + (trees.isEmpty ? "unexpected" : trees[0]?.identifier ?? "throw"))
    precondition(!trees.isEmpty, "unexpected fetch on " + tag)
    guard let root = trees.removeFirst() else { throw Unavailable.read }
    return root
  }

  func descendants(matching type: ElementType) -> Query { Query() }
  var isHittable: Bool { true }
}

struct NSPredicate {
  let identifier: String
  let label: String
  init(format: String, _ identifier: String, _ label: String) {
    self.identifier = identifier; self.label = label
  }
}

struct Query {
  var allElementsBoundByIndex: [XCUIElement] = []
  var allElementsBoundByAccessibilityElement: [XCUIElement] { allElementsBoundByIndex }
  var count: Int { allElementsBoundByIndex.count }
  var descriptors: [XCUIElementSnapshot] = []
  func matching(_ predicate: NSPredicate) -> Query {
    Query(allElementsBoundByIndex: descriptors.filter {
      $0.identifier == predicate.identifier && $0.label == predicate.label
    }.map { XCUIElement("descriptor", ReadLog(), trees: [$0, $0]) })
  }
}

final class XCUIApplication: XCUIElement {
  enum State { case runningForeground }
  let state = State.runningForeground
  var alerts: Query {
    Query(allElementsBoundByIndex: descendants(matching: .alert).descriptors.map {
      XCUIElement("alert", ReadLog(), trees: [$0])
    })
  }
  let sheets = Query()
  let scopedRoot: XCUIElement?
  private var enumerations: [[XCUIElement]]
  private var latestTree: XCUIElementSnapshot?

  init(_ log: ReadLog, windows: [[XCUIElement]], appFrame: CGRect,
       trees: [XCUIElementSnapshot?], scopedRoot: XCUIElement? = nil) {
    enumerations = windows; self.scopedRoot = scopedRoot
    super.init("app", log, frames: [appFrame], trees: trees)
  }

  var windows: Query {
    log.calls.append("list")
    let elements = enumerations[0]
    if enumerations.count > 1 { enumerations.removeFirst() }
    return Query(allElementsBoundByIndex: elements)
  }

  override func snapshot() throws -> XCUIElementSnapshot {
    let root = try super.snapshot()
    root.onSelectionRead = { [log, tag = root.identifier] in log.visitedTrees.append(tag) }
    latestTree = root
    return root
  }

  override func descendants(matching type: ElementType) -> Query {
    var matches: [XCUIElementSnapshot] = []
    func visit(_ node: XCUIElementSnapshot) {
      if type == .any || node.elementType == type { matches.append(node) }
      node.children.forEach(visit)
    }
    latestTree?.children.forEach(visit)
    return Query(descriptors: matches)
  }
}

struct DataPayload {
  var nodes: [SnapshotNode]? = nil
  var truncated: Bool? = nil
  var keyboardVisible: Bool? = nil
  var snapshotGeneration: Int? = nil
  var presenceCapture: PlatformPresenceCapture? = nil
  var labelProvenance: [CandidateLabelProvenance]? = nil
  var labelProvenanceDiagnostics: CandidateLabelProvenanceDiagnostics? = nil
  var snapshotDiagnostics: SnapshotDiagnostics? = nil
  var openAlerts: Int? = nil
}
struct Response { let ok: Bool; let error: ErrorPayload }
struct ErrorPayload { let code: String; let message: String }
enum RunnerObjCExceptionCatcher {
  static func catchException(_ work: () -> Void) -> String? { work(); return nil }
}
enum DispatchGuard {
  static func nearestOwner(of: Int, parentOf: (Int) -> Int?, owns: (Int) -> Bool) -> Int? { nil }
}
enum KeyboardGuard {
  static func isKeyboardOwnedButton(type: String, index: Int, parentOf: (Int) -> Int?,
                                   typeOf: (Int) -> String?) -> Bool { false }
}

final class Harness {
  let confirmsViewportWithTree: Bool
  let fastSnapshotLimit = ${fastSnapshotLimit}
  let maxSnapshotElements = ${fastSnapshotLimit}
  let currentSnapshotGeneration = 7
  let springboard = XCUIApplication(ReadLog(), windows: [[]], appFrame: .zero, trees: [])
  var retainedFastSnapshotOptions: SnapshotOptions?
  var retainedSnapshotTargets: [Int: RetainedSnapshotTarget] = [:]
  var now = 1000.0
  let log: ReadLog

  init(_ confirms: Bool, _ log: ReadLog) { confirmsViewportWithTree = confirms; self.log = log }
  func presenceUptimeMs() -> Double { now }
  func sleepFor(_ seconds: Double) { now += seconds * 1000 }
  func blockingSystemAlertSnapshot() -> DataPayload? { nil }
  func withSystemModalDiagnostic(_ payload: DataPayload, app: XCUIApplication) -> DataPayload { payload }
  func isKeyboardVisible(app: XCUIApplication) -> Bool { false }
  func findScopeElement(app: XCUIApplication, scope: String) -> XCUIElement? {
    log.calls.append("scope:" + scope)
    return app.scopedRoot
  }
  private func safeSnapshotElementsQuery(_ fetch: () -> [XCUIElement]) -> [XCUIElement] { fetch() }
  private func appendCollapsedTabFallbackNodes(
    to: inout [SnapshotNode], containerSnapshot: XCUIElementSnapshot,
    resolveElements: () -> [XCUIElement], depth: Int, parentIndex: Int, nodeLimit: Int, viewport: CGRect
  ) -> Bool { false }
  private func snapshotHasFocus(_ snapshot: XCUIElementSnapshot) -> Bool { false }
${section(runner, '  let interactiveTypes:', '  // Keep blocker actions')}
${section(source, '  private static let scrollContainerTypes:', '  // MARK: - Snapshot Entry')}
${section(source, '  func elementTypeName(', '  private struct PresenceDescriptor:')}
${section(source, '  private struct PresenceDescriptor:', '  private func presenceUptimeMs(')}
${section(source, '  private func presenceRead<', '  private func makeSnapshotTraversalContext(')}
${section(source, '  private func makeSnapshotTraversalContext(', '  private func evaluateSnapshot(')}
${section(source, '  private func evaluateSnapshot(', '  private func snapshotViewport(')}
${section(source, '  private func snapshotViewport(', '  func aggregatedLabel(')}
${section(source, '  func aggregatedLabel(', '  private func appendCollapsedTabFallbackNodes(')}
${section(source, '  private func isScrollableContainer(', 'final class PresenceCaptureTiming')}

extension Harness {
  func select(_ app: XCUIApplication, _ options: SnapshotOptions) -> Selection? {
    guard let context = makeSnapshotTraversalContext(app: app, options: options) else { return nil }
    return Selection(tree: context.rootSnapshot.identifier, root: context.queryRoot.tag,
      source: context.viewportSource!, viewport: context.viewport.isInfinite ? nil : snapshotRect(from: context.viewport),
      depth: context.maxDepth == Int.max ? nil : context.maxDepth)
  }
}

struct Selection: Encodable {
  let tree: String
  let root: String
  let source: SnapshotViewportSource
  let viewport: SnapshotRect?
  let depth: Int?
}

struct Sample: Encodable {
  let name: String
  let calls: [String]
  let visitedTrees: [String]
  var context: Selection? = nil
  var nodes: [SnapshotNode]? = nil
  var diagnostics: SnapshotDiagnostics? = nil
  var provenance: [CandidateLabelProvenance]? = nil
  var provenanceDiagnostics: CandidateLabelProvenanceDiagnostics? = nil
  var complete: Bool? = nil
  var keyboardVisible: Bool? = nil
  var openAlerts: Int? = nil
  var truncated: Bool? = nil
  var elapsedMs: Double? = nil
}

func emit(_ sample: Sample) throws {
  print(String(decoding: try JSONEncoder().encode(sample), as: UTF8.self))
}

func rect(_ width: Double, x: Double = 0, y: Double = 0, height: Double = 800) -> CGRect {
  CGRect(x: x, y: y, width: width, height: height)
}
let full = rect(402), narrow = rect(300), empty = rect(0)
func window(_ frame: CGRect) -> XCUIElementSnapshot { XCUIElementSnapshot(.window, frame) }

func tree(_ tag: String, _ witnesses: [XCUIElementSnapshot], wrongIdentity: Bool = false) -> XCUIElementSnapshot {
  let controlFrame = CGRect(x: 340, y: 100, width: 20, height: 44)
  let literal = XCUIElementSnapshot(.other, controlFrame, label: wrongIdentity ? "Changed literal" : "Viewport literal")
  let button = XCUIElementSnapshot(.button, controlFrame.offsetBy(dx: 0, dy: 50), id: "viewport-button",
    value: "Button value")
  let scrollFrame = CGRect(x: 320, y: 220, width: 70, height: 180)
  let scroll = XCUIElementSnapshot(.scrollView, scrollFrame,
    children: [XCUIElementSnapshot(.other, scrollFrame)])
  let content = XCUIElementSnapshot(.other, full, label: "Content", children: [literal, button, scroll])
  return XCUIElementSnapshot(.application, full, id: tag, label: "App", children: witnesses + [content])
}

struct Fixture {
  let log = ReadLog()
  func runner(_ confirms: Bool) -> Harness { Harness(confirms, log) }
  func live(_ tag: String, _ frames: CGRect..., exists: Bool = true) -> XCUIElement {
    XCUIElement(tag, log, exists: [exists], frames: frames)
  }
  func app(_ windows: [[XCUIElement]], _ trees: [XCUIElementSnapshot?],
           frame: CGRect = full, scope: XCUIElement? = nil) -> XCUIApplication {
    XCUIApplication(log, windows: windows, appFrame: frame, trees: trees, scopedRoot: scope)
  }
}

func options(scope: String? = nil, depth: Int? = nil, raw: Bool = false) -> SnapshotOptions {
  SnapshotOptions(interactiveOnly: !raw, compact: false, depth: depth, scope: scope, raw: raw)
}

func selection(_ name: String, _ fixture: Fixture, _ app: XCUIApplication,
               confirms: Bool = true, options: SnapshotOptions = options()) throws {
  let context = fixture.runner(confirms).select(app, options)
  try emit(Sample(name: name, calls: fixture.log.calls, visitedTrees: fixture.log.visitedTrees, context: context))
}

func simple(_ name: String, _ frames: [CGRect], _ first: [XCUIElementSnapshot],
            _ second: CGRect, confirms: Bool = true, depth: Int? = nil) throws {
  let fixture = Fixture()
  let live = XCUIElement("W", fixture.log, frames: frames)
  let app = fixture.app([[live]], [tree("T1", first), tree("T2", [window(second)])])
  try selection(name, fixture, app, confirms: confirms, options: options(depth: depth))
}

func outcome(_ name: String, confirms: Bool) throws {
  let f = Fixture()
  let live: [XCUIElement]
  let witness: CGRect
  switch name {
  case "H2": live = [f.live("W", narrow, full)]; witness = full
  case "H3": live = [f.live("W", empty, full), f.live("V", narrow)]; witness = full
  case "H4": live = [f.live("W", full, empty), f.live("V", narrow)]; witness = narrow
  case "H11-other-window": live = [f.live("W", narrow, full)]; witness = narrow
  case "H11-reversal": live = [f.live("W", narrow, full, full)]; witness = narrow
  case "H11-empty-third": live = [f.live("W", full, full, empty)]; witness = full
  default: fatalError("unknown outcome row")
  }
  let app = f.app([live], [tree("T1", [window(witness)]), tree("T2", [window(witness)])])
  let payload = f.runner(confirms).snapshotFast(app: app, options: options(), includeDiagnostics: true)
  try emit(Sample(name: name + (confirms ? "-candidate" : "-base"), calls: f.log.calls,
    visitedTrees: f.log.visitedTrees, nodes: payload.nodes, diagnostics: payload.snapshotDiagnostics,
    keyboardVisible: payload.keyboardVisible))
}

try simple("H1", [full], [window(full)], full, depth: 3)
try simple("H2", [narrow, full], [window(full)], full)
do {
  let f = Fixture()
  try selection("H3", f, f.app([[f.live("W", empty, full), f.live("V", narrow)]],
    [tree("T1", [window(full)]), tree("T2", [window(full)])]))
}
do {
  let f = Fixture()
  try selection("H4", f, f.app([[f.live("W", full, empty), f.live("V", narrow)]],
    [tree("T1", [window(narrow)]), tree("T2", [window(narrow)])]))
}
for (name, witness) in [
  ("missing", []),
  ("nested", [XCUIElementSnapshot(.other, full, children: [window(full)])]),
  ("fractional-width", [window(rect(402.3))]),
  ("later-match", [window(narrow), window(full)]),
  ("x", [window(rect(402, x: 0.25))]),
  ("y", [window(rect(402, y: 1))]),
  ("height", [window(rect(402, height: 801))]),
] { try simple("H5-" + name, [full], witness, full) }
try simple("H6", [narrow, rect(350), rect(350), rect(380)], [window(full)], rect(420))
for fallback in [false, true] {
  let f = Fixture()
  try selection(fallback ? "H7-fallback" : "H7-first", f,
    f.app([[f.live("W", narrow)]], fallback ? [tree("T1", [window(full)]), nil] : [nil]))
}
do {
  let f = Fixture()
  let windows = [f.live("missing", exists: false), f.live("null", .null), f.live("empty", empty), f.live("W", full)]
  try selection("H8", f, f.app([windows], [tree("T1", [window(.null), window(empty), window(full)])]))
}
for (name, frame) in [("app", full), ("unbounded", empty)] {
  let f = Fixture()
  try selection("H9-" + name, f, f.app([[f.live("W", .null)]], [tree("T1", [])], frame: frame))
}
do {
  let f = Fixture()
  try selection("H9-reenumerate", f,
    f.app([[f.live("W", .null)], [f.live("V", narrow)]], [tree("T1", [window(full)])]))
}
do {
  let f = Fixture()
  let scoped = XCUIElement("scoped", f.log, trees: [tree("S1", [])])
  try selection("H10-scoped", f, f.app([[f.live("W", full)]], [], scope: scoped),
    options: options(scope: "region", depth: 2))
}
try simple("H10-disabled", [full], [window(full)], full, confirms: false)
try simple("H11-other-window", [narrow, full], [window(narrow), window(full)], full)
try simple("H11-reversal", [narrow, full, full], [window(narrow)], full)
try simple("H11-empty-third", [full, full, empty], [window(full)], full)

for name in ["H2", "H3", "H4", "H11-other-window", "H11-reversal", "H11-empty-third"] {
  for confirms in [false, true] { try outcome(name, confirms: confirms) }
}

for raw in [false, true] {
  for path in ["base", "confirmed", "fallback"] {
    let f = Fixture()
    let app = f.app([[f.live("W", full)]], [tree("T1", [window(path == "fallback" ? narrow : full)]), tree("T2", [window(full)])])
    let runner = f.runner(path != "base")
    let payload = raw ? runner.snapshotRaw(app: app, options: options(raw: true))
      : runner.snapshotFast(app: app, options: options())
    try emit(Sample(name: (raw ? "raw" : "fast") + "-" + path,
      calls: f.log.calls, visitedTrees: f.log.visitedTrees, nodes: payload.nodes))
  }
}

for path in ["base", "confirmed", "fallback"] {
  let baseline = Fixture()
  let app = baseline.app([[baseline.live("W", full)]], [tree("baseline", [window(full)])])
  let h = baseline.runner(path != "base")
  let payload = h.snapshotFast(app: app, options: options())
  let nodes = payload.nodes!
  h.retainSnapshotTargets(nodes)
  let indices = nodes.filter { $0.label == "Viewport literal" || $0.identifier == "viewport-button" }.map { $0.index }
  precondition(indices.count == 2 && payload.snapshotGeneration == h.currentSnapshotGeneration)
  baseline.log.calls.removeAll(); baseline.log.visitedTrees.removeAll()
  let wrong = { (tag: String) in tree(tag, [window(narrow)], wrongIdentity: true) }
  let right = { (tag: String) in tree(tag, [window(full)]) }
  let trees = path == "fallback" ? [wrong("T1"), right("T2"), wrong("T3"), right("T4")] : [right("T1"), right("T2")]
  let current = baseline.app([[baseline.live("W", full)]], trees)
  let result = h.snapshotCandidateLabelProvenance(app: current, indices: indices, budgetMs: 2000)
  try emit(Sample(name: "provenance-" + path, calls: baseline.log.calls,
    visitedTrees: baseline.log.visitedTrees, provenance: result.labelProvenance,
    provenanceDiagnostics: result.labelProvenanceDiagnostics))
}

do {
  let f = Fixture()
  // Presence prepares six stable samples at 100 ms intervals, then revalidates once.
  let app = f.app([[]], Array(repeating: tree("presence", [window(full)]), count: 7))
  let payload = f.runner(true).snapshotPlatformPresence(app: app, appId: "viewport-fixture", presenceBudgetMs: 2000)
  try emit(Sample(name: "platform-presence", calls: f.log.calls, visitedTrees: f.log.visitedTrees,
    nodes: payload.nodes, complete: payload.presenceCapture?.complete))
}

// The words sit too deep for the runner to name the alert or sheet by them.
func page(_ overlay: XCUIElement.ElementType) -> XCUIElementSnapshot {
  let frame = CGRect(x: 60, y: 300, width: 280, height: 160)
  var inner = XCUIElementSnapshot(.staticText, frame, label: "Booking confirmed")
  for _ in 0..<5 { inner = XCUIElementSnapshot(.other, frame, children: [inner]) }
  return tree("page", [window(full), XCUIElementSnapshot(.window, full,
    children: [XCUIElementSnapshot(overlay, frame, children: [inner])])])
}

for (name, overlay) in [("alert", XCUIElement.ElementType.alert), ("sheet", .sheet), ("view", .other)] {
  for read in ["fast", "raw", "presence", "scoped"] {
    let f = Fixture()
    let scoped = XCUIElement("scoped", f.log, trees: [page(overlay)])
    let app = f.app([[f.live("W", full)]], Array(repeating: page(overlay), count: 7),
      scope: read == "scoped" ? scoped : nil)
    let runner = f.runner(true)
    let payload: DataPayload
    switch read {
    case "raw": payload = runner.snapshotRaw(app: app, options: options(raw: true))
    case "presence": payload = runner.snapshotPlatformPresence(app: app, appId: "viewport-fixture", presenceBudgetMs: 2000)
    case "scoped": payload = runner.snapshotFast(app: app, options: options(scope: "region"))
    default: payload = runner.snapshotFast(app: app, options: options())
    }
    try emit(Sample(name: "open-" + name + "-" + read, calls: f.log.calls,
      visitedTrees: f.log.visitedTrees, nodes: payload.nodes, openAlerts: payload.openAlerts))
  }
}

for alertFirst in [true, false] {
  let f = Fixture()
  let rows = XCUIElementSnapshot(.window, full, children: (0..<700).map {
    XCUIElementSnapshot(.staticText, rect(402, y: Double($0), height: 1), label: "Row \\($0)")
  })
  let alert = page(.alert).children[1]
  let root = XCUIElementSnapshot(.application, full, id: "long", children: alertFirst ? [rows, alert] : [alert, rows])
  let payload = f.runner(true).snapshotFast(app: f.app([[f.live("W", full)]], [root]), options: options())
  try emit(Sample(name: "long-alert-" + (alertFirst ? "first" : "last"), calls: f.log.calls,
    visitedTrees: f.log.visitedTrees, nodes: payload.nodes, openAlerts: payload.openAlerts,
    truncated: payload.truncated))
}

// Each alert holds its message before many views without words, too deep for the runner to name it by that message.
func alerts(_ messages: [String], views: Int) -> XCUIElementSnapshot {
  let frame = CGRect(x: 60, y: 300, width: 280, height: 160)
  return tree("alerts", [window(full)] + messages.map { message in
    var inner = XCUIElementSnapshot(.other, frame, children:
      [XCUIElementSnapshot(.staticText, frame, label: message)]
        + (0..<views).map { _ in XCUIElementSnapshot(.other, frame) })
    for _ in 0..<5 { inner = XCUIElementSnapshot(.other, frame, children: [inner]) }
    return XCUIElementSnapshot(.alert, frame, children: [inner])
  })
}

do {
  let f = Fixture()
  let app = f.app([[f.live("W", full)]], [alerts(["Booking ended", "Card expired", "Card expired"], views: 700)])
  let payload = f.runner(true).snapshotFast(app: app, options: options())
  try emit(Sample(name: "oversized-alerts", calls: [], visitedTrees: [], nodes: payload.nodes,
    openAlerts: payload.openAlerts, truncated: payload.truncated))
}

do {
  let f = Fixture()
  let root = alerts(["Booking ended"], views: 500)
  let app = f.app([[f.live("W", full)]], [root, root])
  let runner = f.runner(true)
  runner.retainSnapshotTargets(runner.snapshotFast(app: app, options: options()).nodes!)
  XCUIElementSnapshot.onLabelRead = { runner.now += 1 }
  let started = runner.now
  let result = runner.snapshotCandidateLabelProvenance(app: app, indices: [1], budgetMs: 100)
  XCUIElementSnapshot.onLabelRead = {}
  try emit(Sample(name: "alert-past-the-deadline", calls: [], visitedTrees: [],
    provenanceDiagnostics: result.labelProvenanceDiagnostics, elapsedMs: runner.now - started))
}

struct SavedNode: Decodable {
  struct Rect: Decodable { let x, y, width, height: Double }
  let index: Int
  let parentIndex: Int?
  let type: String
  let label, identifier, value: String?
  let rect: Rect
}

let elementTypes = Dictionary(uniqueKeysWithValues: (0...82).compactMap { XCUIElement.ElementType(rawValue: $0) }
  .map { (snapshotTypeName($0), $0) })

func savedTree(_ nodes: [SavedNode], at index: Int = 0) -> XCUIElementSnapshot {
  let node = nodes[index]
  return XCUIElementSnapshot(elementTypes[node.type]!,
    CGRect(x: node.rect.x, y: node.rect.y, width: node.rect.width, height: node.rect.height),
    id: node.identifier ?? "", label: node.label ?? "", value: node.value,
    children: nodes.filter { $0.parentIndex == index }.map { savedTree(nodes, at: $0.index) })
}

let saved = try JSONDecoder().decode([String: [SavedNode]].self, from: Data(#"""
${JSON.stringify(Object.fromEntries(untitled.map((name) => [name, ownWords(untitledScreen(name).tree)])))}
"""#.utf8))
for (name, nodes) in saved.sorted(by: { $0.key < $1.key }) {
  let f = Fixture()
  let app = f.app([[f.live("W", savedTree(nodes).children[0].frame)]], Array(repeating: savedTree(nodes), count: 4))
  let runner = f.runner(true)
  let raw = runner.snapshotRaw(app: app, options: options(raw: true))
  try emit(Sample(name: name + "-tree", calls: [], visitedTrees: [], nodes: raw.nodes))
  let payload = runner.snapshotFast(app: app, options: options())
  runner.retainSnapshotTargets(payload.nodes!)
  let labels = name == "untitled-sheet" ? nil
    : runner.snapshotCandidateLabelProvenance(app: app, indices: [11, 13], budgetMs: 2000)
  try emit(Sample(name: name + "-listed", calls: [], visitedTrees: [], nodes: payload.nodes,
    provenance: labels?.labelProvenance, provenanceDiagnostics: labels?.labelProvenanceDiagnostics,
    openAlerts: payload.openAlerts))
}
`;
}

type Sample = {
  name: string;
  calls: string[];
  visitedTrees: string[];
  context?: {
    tree: string;
    root: string;
    source: string;
    viewport?: NativeNode['rect'];
    depth?: number;
  };
  nodes?: Array<Omit<NativeNode, 'ref'> & { index: number }>;
  diagnostics?: { viewport: number[]; viewportSource: string };
  provenance?: Array<{ index: number; labelSource: string }>;
  provenanceDiagnostics?: {
    outcome: string;
    sampleCount: number;
    nodeIndex?: number;
    directLabelIndices: number[];
    appAlertTwins?: number;
  };
  complete?: boolean;
  keyboardVisible?: boolean;
  openAlerts?: number;
  truncated?: boolean;
  elapsedMs?: number;
};

const windowSource = 'first-nonempty-window';
const first = ['list', 'W.exists', 'W.frame'];
const legacy = [...first, 'W.frame', 'W.frame'];
const firstFetch = [...first, 'fetch:T1'];
const fallbackFetch = [...firstFetch, ...legacy, 'fetch:T2'];
const thirdReadOfV = ['V.exists', 'V.frame', 'V.frame', 'V.frame'];

function expectedSelection(
  tree: string,
  width?: number,
  source = windowSource,
  root = 'app',
  depth?: number,
): Sample['context'] {
  return {
    tree,
    root,
    source,
    ...(width !== undefined ? { viewport: { x: 0, y: 0, width, height: 800 } } : {}),
    ...(depth === undefined ? {} : { depth }),
  };
}

const selectionRows: Array<[string, Sample['context'], string[]]> = [
  ['H1', expectedSelection('T1', 402, windowSource, 'app', 3), firstFetch],
  ['H2', expectedSelection('T2', 402), fallbackFetch],
  [
    'H3',
    expectedSelection('T2', 402),
    [...first, 'V.exists', 'V.frame', 'fetch:T1', ...legacy, 'fetch:T2'],
  ],
  [
    'H4',
    expectedSelection('T2', 300),
    [...firstFetch, ...first, 'W.frame', ...thirdReadOfV, 'fetch:T2'],
  ],
  ...['missing', 'nested', 'fractional-width', 'later-match', 'x', 'y', 'height'].map(
    (name): [string, Sample['context'], string[]] => [
      `H5-${name}`,
      expectedSelection('T2', 402),
      fallbackFetch,
    ],
  ),
  ['H6', expectedSelection('T2', 380), fallbackFetch],
  ['H7-first', undefined, [...first, 'fetch:throw']],
  ['H7-fallback', undefined, [...firstFetch, ...legacy, 'fetch:throw']],
  [
    'H8',
    expectedSelection('T1', 402),
    [
      'list',
      'missing.exists',
      'null.exists',
      'null.frame',
      'empty.exists',
      'empty.frame',
      'W.exists',
      'W.frame',
      'fetch:T1',
    ],
  ],
  ['H9-app', expectedSelection('T1', 402, 'app'), [...first, ...first, 'app.frame', 'fetch:T1']],
  [
    'H9-unbounded',
    expectedSelection('T1', undefined, 'unbounded'),
    [...first, ...first, 'app.frame', 'fetch:T1'],
  ],
  ['H9-reenumerate', expectedSelection('T1', 300), [...first, 'list', ...thirdReadOfV, 'fetch:T1']],
  [
    'H10-scoped',
    expectedSelection('S1', 402, windowSource, 'scoped', 2),
    [...legacy, 'scope:region', 'fetch:S1'],
  ],
  ['H10-disabled', expectedSelection('T1', 402), [...legacy, 'fetch:T1']],
  ['H11-other-window', expectedSelection('T1', 300), firstFetch],
  ['H11-reversal', expectedSelection('T1', 300), firstFetch],
  ['H11-empty-third', expectedSelection('T1', 402), firstFetch],
];

function assertOutcome(sample: Sample, width: number, tree: string) {
  assert.deepEqual(sample.diagnostics, {
    v: 1,
    viewport: [0, 0, width, 800],
    viewportSource: windowSource,
  });
  assert.deepEqual(sample.visitedTrees, [tree]);
  assert.ok(sample.nodes);
  assert.equal(sample.nodes[0]?.identifier, tree);
  const nodes = sample.nodes.map((node) => ({ ...node, ref: `@e${node.index}` }));
  assert.equal(nodes.filter((node) => node.label === 'Viewport literal').length, 1);
  assert.equal(sample.keyboardVisible, false);
  const screen = {
    ...join(nodes, [], 'app', { native: 'complete', react: 'complete' }),
    keyboardVisible: sample.keyboardVisible,
  };
  const literal = literalEvidence(screen, 'Viewport literal', 'equals');
  const target = prepareTarget(
    { kind: 'press', target: { phrase: 'viewport-button', quoted: 'viewport-button' } },
    screen,
  );
  const scroll = sample.nodes.filter((node) => node.type === 'ScrollView');
  if (width === 402) {
    assert.deepEqual(literal, { verdict: 'pass', label: true });
    assert.ok('ref' in target);
    assert.equal(target.element.kind, 'button');
    assert.equal(target.element.testID, 'viewport-button');
    assert.equal(scroll.length, 1);
  } else {
    assert.equal(literal.verdict, 'fail');
    assert.ok('refuse' in target);
    assert.equal(target.refuse, 'TARGET_NOT_FOUND');
    assert.equal(scroll.length, 0);
  }
}

function assertProvenance(sample: Sample, trees: string[], calls: string[]) {
  assert.deepEqual(sample.calls, calls);
  assert.deepEqual(sample.visitedTrees, trees);
  assert.equal(sample.provenanceDiagnostics?.outcome, 'available');
  assert.equal(sample.provenanceDiagnostics.sampleCount, 2);
  assert.deepEqual(sample.provenance, [
    { index: 2, labelSource: 'direct' },
    { index: 3, labelSource: 'value' },
  ]);
}

test('production Swift viewport selection and traversal', async (t) => {
  const available = spawnSync('swift', ['--version'], { encoding: 'utf8' });
  if ((available.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT')
    return t.skip('Swift toolchain unavailable');
  assert.equal(available.status, 0, available.stderr);
  const result = spawnSync('swift', ['-'], {
    input: swiftHarness(),
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const samples: Sample[] = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const byName = new Map(samples.map((sample) => [sample.name, sample]));
  assert.equal(byName.size, samples.length);
  const row = (name: string) => {
    const sample = byName.get(name);
    assert.ok(sample, `missing Swift row: ${name}`);
    byName.delete(name);
    return sample;
  };

  for (const [name, context, calls] of selectionRows) {
    const category = name.startsWith('H10') ? 'preservation' : 'selection';
    await t.test(`${category}: ${name}`, () => {
      const sample = row(name);
      assert.deepEqual({ context: sample.context, calls: sample.calls }, { context, calls });
    });
  }
  for (const [name, baseWidth, candidateWidth, candidateTree] of [
    ['H2', 402, 402, 'T2'],
    ['H3', 402, 402, 'T2'],
    ['H4', 300, 300, 'T2'],
    ['H11-other-window', 402, 300, 'T1'],
    ['H11-reversal', 402, 300, 'T1'],
    ['H11-empty-third', 0, 402, 'T1'],
  ] as const) {
    await t.test(`preservation: ${name} legacy traversal outcome`, () => {
      assertOutcome(row(`${name}-base`), baseWidth, 'T1');
    });
    await t.test(`candidate: ${name} traversal outcome`, () => {
      assertOutcome(row(`${name}-candidate`), candidateWidth, candidateTree);
    });
  }
  for (const entry of ['fast', 'raw']) {
    for (const [category, path, tree, calls] of [
      ['preservation', 'base', 'T1', [...legacy, 'fetch:T1']],
      ['candidate', 'confirmed', 'T1', firstFetch],
      ['candidate', 'fallback', 'T2', fallbackFetch],
    ] as const) {
      await t.test(`${category}: ${entry} ${path} tree and reads`, () => {
        const sample = row(`${entry}-${path}`);
        assert.deepEqual(sample.calls, calls);
        assert.deepEqual(sample.visitedTrees, [tree]);
        assert.equal(sample.nodes?.[0]?.identifier, tree);
        assert.ok(sample.nodes?.some((node) => node.identifier === 'viewport-button'));
      });
    }
  }
  await t.test('preservation: provenance retains identity and sources on the legacy path', () => {
    assertProvenance(
      row('provenance-base'),
      ['T1', 'T2'],
      [...legacy, 'fetch:T1', ...legacy, 'fetch:T2'],
    );
  });
  await t.test('candidate: provenance visits the confirmed tree on each iteration', () => {
    assertProvenance(
      row('provenance-confirmed'),
      ['T1', 'T2'],
      [...firstFetch, ...first, 'fetch:T2'],
    );
  });
  await t.test('candidate: provenance visits only the fallback tree on each iteration', () => {
    assertProvenance(
      row('provenance-fallback'),
      ['T2', 'T4'],
      [...fallbackFetch, ...first, 'fetch:T3', ...legacy, 'fetch:T4'],
    );
  });
  await t.test(
    'preservation: platform presence returns its own nodes without a live window list',
    () => {
      const sample = row('platform-presence');
      assert.equal(sample.complete, true);
      assert.deepEqual(sample.calls, Array(7).fill('fetch:presence'));
      assert.deepEqual(sample.visitedTrees, ['presence']);
      assert.equal(sample.nodes?.[0]?.identifier, 'presence');
      assert.ok(sample.nodes?.some((node) => node.identifier === 'viewport-button'));
    },
  );
  // The README: an early reading with an alert in front is not used, also when the alert has no name.
  for (const [overlay, open] of [
    ['alert', 1],
    ['sheet', 1],
    ['view', 0],
  ] as const) {
    await t.test(`open alerts: an unnamed ${overlay} is counted without another read`, () => {
      const [fast, raw, presence, scoped] = ['fast', 'raw', 'presence', 'scoped'].map((read) =>
        row(`open-${overlay}-${read}`),
      );
      assert.deepEqual(
        [fast, raw, presence, scoped].map((sample) => sample!.openAlerts),
        [open, open, open, undefined],
      );
      assert.deepEqual(fast!.calls, [...first, 'fetch:page']);
      assert.deepEqual(raw!.calls, [...first, 'fetch:page']);
      assert.deepEqual(presence!.calls, Array(7).fill('fetch:page'));
      assert.ok(fast!.nodes?.some((node) => node.label === 'Booking confirmed'));
    });
  }
  // The README: while an alert or sheet of the app is open, only its own words count as present, also when it has no
  // title. The core finds an alert only by its node, so the ordinary reading has to list it.
  for (const name of untitled) {
    const saved = untitledScreen(name);
    await t.test(`${name}: the reader sends the saved tree again`, () => {
      assert.deepEqual(row(`${name}-tree`).nodes, saved.tree);
    });
    await t.test(`${name}: the ordinary reading lists what is open`, () => {
      const sample = byName.get(`${name}-listed`);
      assert.deepEqual(sample?.nodes, saved.listed);
      assert.equal(sample?.openAlerts, saved.openAlerts);
    });
  }
  await t.test(
    'untitled alerts: only for identical ones the runner says whose words "OK" are',
    () => {
      // As the runner answered on the device for this screen, one place further on in the list.
      const different = row('untitled-alerts-different-listed');
      assert.equal(different.provenance, undefined);
      assert.deepEqual(different.provenanceDiagnostics, {
        outcome: 'match-count-mismatch',
        nodeIndex: 13,
        directLabelIndices: [13],
        deadlineExpired: false,
        fieldMask: 0,
        sampleCount: 1,
      });
      const identical = row('untitled-alerts-identical-listed');
      assert.equal(identical.provenanceDiagnostics?.outcome, 'available');
      assert.equal(identical.provenanceDiagnostics.appAlertTwins, 2);
      assert.deepEqual(identical.provenance, [
        { index: 11, labelSource: 'descendant' },
        { index: 13, labelSource: 'direct' },
      ]);
    },
  );
  row('untitled-sheet-listed');
  await t.test('an untitled alert past the end of a cut reading is counted and not listed', () => {
    const alerts = (sample: Sample) =>
      sample.nodes?.filter((node) => node.type === 'Element(7)').length;
    const [first, last] = [row('long-alert-first'), row('long-alert-last')];
    assert.deepEqual([first.truncated, first.openAlerts, alerts(first)], [true, 1, 1]);
    assert.deepEqual([last.truncated, last.openAlerts, alerts(last)], [true, 1, 0]);
  });
  // Telling untitled alerts of one size apart keeps to the limits of the reading: 600 views, and the time a label
  // check has.
  await t.test('untitled alerts too large to compare are each listed', () => {
    const { nodes = [], openAlerts, truncated } = row('oversized-alerts');
    const listed = nodes.filter((node) => node.type === 'Element(7)').length;
    assert.deepEqual([listed, openAlerts, truncated], [3, 3, false]);
    for (const words of ['Booking ended', 'Card expired'])
      assert.ok(nodes.some((node) => node.type === 'StaticText' && node.label === words));
  });
  await t.test('a label check stops reading an untitled alert when its time is up', () => {
    const { provenanceDiagnostics, elapsedMs } = row('alert-past-the-deadline');
    assert.equal(provenanceDiagnostics?.outcome, 'deadline');
    assert.ok(elapsedMs! >= 100 && elapsedMs! < 110, `${elapsedMs} ms of 100`);
  });
  assert.deepEqual([...byName.keys()], []);
});
