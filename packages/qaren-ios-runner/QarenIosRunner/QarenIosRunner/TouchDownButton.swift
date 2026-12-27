//
//  TouchDownButton.swift
//  QarenIosRunner
//

#if os(iOS)
import SwiftUI
import UIKit

// Counts touch-downs, so a tap, a long press and a drag each count once.
struct TouchDownButton: UIViewRepresentable {
  let title: String
  let identifier: String
  let onTouchDown: () -> Void

  func makeCoordinator() -> Coordinator { Coordinator(onTouchDown) }

  func makeUIView(context: Context) -> UIButton {
    let button = UIButton(type: .custom)
    button.setTitle(title, for: .normal)
    button.backgroundColor = .systemBlue
    button.accessibilityIdentifier = identifier
    button.addTarget(context.coordinator, action: #selector(Coordinator.touched), for: .touchDown)
    return button
  }

  func updateUIView(_ button: UIButton, context: Context) {}

  final class Coordinator: NSObject {
    private let onTouchDown: () -> Void
    init(_ onTouchDown: @escaping () -> Void) { self.onTouchDown = onTouchDown }
    @objc func touched() { onTouchDown() }
  }
}
#endif
