//
//  FillFixture.swift
//  QarenIosRunner
//

#if os(iOS)
import SwiftUI
import UIKit

// Test-only input that starts with a given text, under a counting button at its right end, where apps draw a clear or
// show-password button. The text the app holds is shown beside it, since a password field reads only as dots. Over a
// covered line the button grows as soon as the line has the focus, as a view that rises with the keyboard does.
enum FillFixture {
  static let launchArgument = "-QarenIosRunnerFillFixture"

  enum Kind: String {
    case line, password, lines, covered
  }

  static let start: (kind: Kind, text: String)? = {
    let arguments = ProcessInfo.processInfo.arguments
    guard let index = arguments.firstIndex(of: launchArgument), index + 2 < arguments.count,
          let kind = Kind(rawValue: arguments[index + 1])
    else { return nil }
    // A line break ends a launch argument, so line breaks come in, and are shown below, written out as \n.
    return (kind, arguments[index + 2].replacingOccurrences(of: "\\n", with: "\n"))
  }()
}

struct FillFixtureControls: View {
  let kind: FillFixture.Kind
  @State var text: String
  @State private var touches = 0
  @FocusState private var focused: Bool

  var body: some View {
    VStack(spacing: 8) {
      Text(String(touches))
        .accessibilityIdentifier("fill-fixture-counter")
      ZStack(alignment: .trailing) {
        input
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
        TouchDownButton(title: "Show", identifier: "fill-fixture-button") { touches += 1 }
          .frame(width: kind == .covered && focused ? 280 : 56)
      }
      .frame(width: 280, height: kind == .lines ? 120 : 44)
      .border(Color.gray)
      Text(text.replacingOccurrences(of: "\n", with: "\\n"))
        .accessibilityIdentifier("fill-fixture-text")
    }
    .padding(.top, 8)
  }

  @ViewBuilder private var input: some View {
    switch kind {
    case .line, .covered:
      TextField("Note", text: $text).focused($focused).accessibilityIdentifier("fill-fixture-input")
    case .password: SecureField("Password", text: $text).accessibilityIdentifier("fill-fixture-input")
    case .lines: MultilineInput(text: $text, identifier: "fill-fixture-input")
    }
  }
}

// React Native draws a multi-line input as a UITextView, so the Fill tests type into one.
struct MultilineInput: UIViewRepresentable {
  @Binding var text: String
  let identifier: String

  func makeCoordinator() -> Coordinator { Coordinator($text) }

  func makeUIView(context: Context) -> UITextView {
    let view = UITextView()
    view.text = text
    view.font = .preferredFont(forTextStyle: .body)
    view.autocapitalizationType = .none
    view.autocorrectionType = .no
    view.accessibilityIdentifier = identifier
    view.delegate = context.coordinator
    return view
  }

  func updateUIView(_ view: UITextView, context: Context) {}

  final class Coordinator: NSObject, UITextViewDelegate {
    private let text: Binding<String>
    init(_ text: Binding<String>) { self.text = text }
    func textViewDidChange(_ view: UITextView) { text.wrappedValue = view.text }
  }
}
#endif
