//
//  FillFixture.swift
//  QarenIosRunner
//

#if os(iOS)
import SwiftUI

// Test-only input that starts with a given text, under a counting button at its right end, where apps draw a clear or
// show-password button. The text the app holds is shown beside it, since a password field reads only as dots.
enum FillFixture {
  static let launchArgument = "-QarenIosRunnerFillFixture"

  enum Kind: String {
    case line, password, lines
  }

  static let start: (kind: Kind, text: String)? = {
    let arguments = ProcessInfo.processInfo.arguments
    guard let index = arguments.firstIndex(of: launchArgument), index + 2 < arguments.count,
          let kind = Kind(rawValue: arguments[index + 1])
    else { return nil }
    return (kind, arguments[index + 2])
  }()
}

struct FillFixtureControls: View {
  let kind: FillFixture.Kind
  @State var text: String
  @State private var touches = 0

  var body: some View {
    VStack(spacing: 8) {
      Text(String(touches))
        .accessibilityIdentifier("fill-fixture-counter")
      ZStack(alignment: .trailing) {
        input
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .accessibilityIdentifier("fill-fixture-input")
        TouchDownButton(title: "Show", identifier: "fill-fixture-button") { touches += 1 }
          .frame(width: 56)
      }
      .frame(width: 280, height: kind == .lines ? 120 : 44)
      .border(Color.gray)
      Text(text)
        .accessibilityIdentifier("fill-fixture-text")
    }
    .padding(.top, 8)
  }

  @ViewBuilder private var input: some View {
    switch kind {
    case .line: TextField("Note", text: $text)
    case .password: SecureField("Password", text: $text)
    case .lines: TextEditor(text: $text)
    }
  }
}
#endif
