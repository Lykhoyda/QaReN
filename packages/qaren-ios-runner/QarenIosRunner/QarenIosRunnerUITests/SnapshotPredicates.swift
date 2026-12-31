import CoreGraphics
import XCTest

// GH #395: `hittable` means "enabled and its center is on-screen" (plausibly
// tappable), not "verified front-most". Front-most is unrepresentable from
// XCUIElementSnapshot data: RN modals get their own UIWindow (content under
// them is absent from the tree entirely) and same-window full-screen containers
// carry no opacity signal, so the old later-node occlusion loop only ever
// matched transparent wrappers and marked every node non-hittable.
// Viewport bounds are half-open [min, max): a center tap on the max edge lands
// outside the screen, and the explicit check keeps the policy Xcode-independent.
func computeSnapshotHittable(enabled: Bool, frame: CGRect, viewport: CGRect) -> Bool {
  guard enabled else { return false }
  if frame.isNull || frame.isEmpty { return false }
  let center = CGPoint(x: frame.midX, y: frame.midY)
  return center.x >= viewport.minX && center.x < viewport.maxX
    && center.y >= viewport.minY && center.y < viewport.maxY
}

func isAlertOrSheet(_ type: XCUIElement.ElementType) -> Bool {
  type == .alert || type == .sheet
}

// Snapshot inclusion is content/type-based, independent of the tappability hint.
func shouldIncludeSnapshotNode(
  type: XCUIElement.ElementType,
  hasContent: Bool,
  isScrollableContainer: Bool,
  isInteractiveType: Bool,
  visible: Bool,
  compact: Bool,
  interactiveOnly: Bool
) -> Bool {
  if interactiveOnly {
    if isScrollableContainer { return true }
    #if os(macOS)
      if !visible && type != .application { return false }
    #endif
    if isInteractiveType { return true }
    // The window frame anchors visible-screen geometry, so it is kept even without content.
    if type == .window { return true }
    // Only its node tells the words and buttons of an open alert from the page, so it is kept also without a title.
    return hasContent || isAlertOrSheet(type)
  }
  if compact { return hasContent || isAlertOrSheet(type) }
  return true
}

// The app's own alerts and action sheets in a tree already read. Counted apart from the listed nodes, because
// an ordinary listing can leave out an identical alert and can end at its node limit.
func openAlertCount(in root: XCUIElementSnapshot) -> Int {
  var count = 0
  var pending = [root]
  while let snapshot = pending.popLast() {
    if isAlertOrSheet(snapshot.elementType) { count += 1 }
    pending.append(contentsOf: snapshot.children)
  }
  return count
}

struct SnapshotDedupeKey: Hashable {
  let type: XCUIElement.ElementType.RawValue
  let label: String
  let identifier: String
  let value: String?
  let x: CGFloat
  let y: CGFloat
  // Size keeps nested same-origin containers apart, so neither loses its clip.
  let width: CGFloat
  let height: CGFloat
  let wordsInside: [String]
}

func snapshotDedupeKey(
  type: XCUIElement.ElementType,
  label: String,
  identifier: String,
  value: String?,
  frame: CGRect,
  wordsInside: [String] = []
) -> SnapshotDedupeKey {
  SnapshotDedupeKey(
    type: type.rawValue,
    label: label,
    identifier: identifier,
    value: value,
    x: frame.origin.x,
    y: frame.origin.y,
    width: frame.size.width,
    height: frame.size.height,
    wordsInside: wordsInside
  )
}

func snapshotTypeName(_ type: XCUIElement.ElementType) -> String {
  switch type {
  case .application: return "Application"
  case .window: return "Window"
  case .button: return "Button"
  case .cell: return "Cell"
  case .staticText: return "StaticText"
  case .textField: return "TextField"
  case .textView: return "TextView"
  case .secureTextField: return "SecureTextField"
  case .switch: return "Switch"
  case .slider: return "Slider"
  case .link: return "Link"
  case .image: return "Image"
  case .navigationBar: return "NavigationBar"
  case .tabBar: return "TabBar"
  case .collectionView: return "CollectionView"
  case .table: return "Table"
  case .scrollView: return "ScrollView"
  case .searchField: return "SearchField"
  case .toolbar: return "Toolbar"
  case .segmentedControl: return "SegmentedControl"
  case .stepper: return "Stepper"
  case .picker: return "Picker"
  case .checkBox: return "CheckBox"
  case .menuItem: return "MenuItem"
  case .other: return "Other"
  default:
    switch type.rawValue {
    case 19:
      return "Keyboard"
    case 20:
      return "Key"
    default:
      return "Element(\(type.rawValue))"
    }
  }
}
