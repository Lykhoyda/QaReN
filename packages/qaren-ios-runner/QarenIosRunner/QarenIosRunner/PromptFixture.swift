//
//  PromptFixture.swift
//  QarenIosRunner
//

#if os(iOS)
import Combine
import CoreLocation
import SwiftUI

// Test-only location prompt, with a counting button centred on a given screen point: a test puts that
// point under one of the prompt's own buttons, so a touch shows whether it hit the prompt or the app.
enum PromptFixture {
  static let launchArgument = "-QarenIosRunnerPromptFixture"
  static let point: CGPoint? = {
    let arguments = ProcessInfo.processInfo.arguments
    guard let index = arguments.firstIndex(of: launchArgument), index + 1 < arguments.count else { return nil }
    let parts = arguments[index + 1].split(separator: ",").compactMap { Double($0) }
    guard parts.count == 2 else { return nil }
    return CGPoint(x: parts[0], y: parts[1])
  }()
}

final class PromptFixtureModel: NSObject, ObservableObject, CLLocationManagerDelegate {
  @Published private(set) var status = "unknown"
  @Published var touches = 0
  private let manager = CLLocationManager()

  override init() {
    super.init()
    manager.delegate = self
  }

  func ask() { manager.requestWhenInUseAuthorization() }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    switch manager.authorizationStatus {
    case .notDetermined: status = "undecided"
    case .denied, .restricted: status = "denied"
    default: status = "allowed"
    }
  }
}

struct PromptFixtureControls: View {
  let point: CGPoint
  @StateObject private var model = PromptFixtureModel()

  var body: some View {
    GeometryReader { geometry in
      let origin = geometry.frame(in: .global).origin
      TouchDownButton(title: "Count touches", identifier: "prompt-fixture-count") { model.touches += 1 }
        .frame(width: 200, height: 72)
        .position(x: point.x - origin.x, y: point.y - origin.y)
      VStack(spacing: 8) {
        Button("Ask for location") { model.ask() }
          .accessibilityIdentifier("prompt-fixture-ask")
          .padding(8)
        Text(model.status)
          .accessibilityIdentifier("prompt-fixture-status")
        Text(String(model.touches))
          .accessibilityIdentifier("prompt-fixture-counter")
      }
      .frame(maxWidth: .infinity)
      .padding(.top, 8)
    }
  }
}
#endif
