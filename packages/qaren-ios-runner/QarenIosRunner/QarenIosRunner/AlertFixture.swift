//
//  AlertFixture.swift
//  QarenIosRunner
//

#if os(iOS)
import SwiftUI
import UIKit

// Test-only in-app alerts, each in its own window: the shape of a React Native alert in the field.
enum AlertFixture {
  static let launchArgument = "-QarenIosRunnerAlertFixture"
  static let enabled = ProcessInfo.processInfo.arguments.contains(launchArgument)
  private static var windows: [UIWindow] = []

  static func present(onResult: @escaping (String) -> Void) {
    show(
      title: "Discard changes?", message: nil,
      actions: [("Keep editing", .cancel, "kept"), ("Discard", .destructive, "discarded")],
      animated: false, onResult: onResult
    )
  }

  // One "OK" per alert. A stack shows each next alert after the last one's presentation settles,
  // so the front alert is the newest and the result names which one was answered.
  static func presentErrors(count: Int, onResult: @escaping (String) -> Void) {
    for n in 0..<count {
      DispatchQueue.main.asyncAfter(deadline: .now() + Double(n) * 0.6) {
        show(title: "Error", message: "Something went wrong",
             actions: [("OK", .default, count == 1 ? "ok" : "ok\(n)")], animated: true, onResult: onResult)
      }
    }
  }

  private static func show(
    title: String, message: String?, actions: [(String, UIAlertAction.Style, String)],
    animated: Bool, onResult: @escaping (String) -> Void
  ) {
    guard let scene = UIApplication.shared.connectedScenes
      .compactMap({ $0 as? UIWindowScene })
      .first(where: { $0.activationState == .foregroundActive }) else { return }
    let host = UIWindow(windowScene: scene)
    host.rootViewController = UIViewController()
    host.windowLevel = .alert
    host.makeKeyAndVisible()
    windows.append(host)
    let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
    for (label, style, result) in actions {
      alert.addAction(UIAlertAction(title: label, style: style) { _ in
        host.isHidden = true
        windows.removeAll { $0 === host }
        onResult(result)
      })
    }
    host.rootViewController?.present(alert, animated: animated)
  }
}

// Its place at the top stays outside the open alert, so a second touch at the same point meets the alert as an
// interruption. Its value counts the presses that arrived.
struct AlertFixtureTopControl: View {
  @State private var presses = 0

  var body: some View {
    Button("Open alert from the top") {
      presses += 1
      AlertFixture.present { _ in }
    }
    .accessibilityIdentifier("alert-fixture-open-top")
    .accessibilityValue("\(presses)")
  }
}

struct AlertFixtureControls: View {
  @State private var result = "none"

  var body: some View {
    Button("Open alert fixture") { AlertFixture.present { result = $0 } }
      .accessibilityIdentifier("alert-fixture-open")
    Button("Open error alert") { AlertFixture.presentErrors(count: 1) { result = $0 } }
      .accessibilityIdentifier("alert-fixture-open-error")
    Button("Open two error alerts") { AlertFixture.presentErrors(count: 2) { result = $0 } }
      .accessibilityIdentifier("alert-fixture-open-stacked")
    Text(result)
      .accessibilityIdentifier("alert-fixture-result")
  }
}
#endif
