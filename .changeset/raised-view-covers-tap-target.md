---
"qaren": patch
---

A Tap or Fill is no longer sent to an element under a view that React Native draws over it because of a `zIndex`, even when plain views hold that view, or because the element has `position: 'static'`. Where QaReN reads React's own drawing order for such a step, it now follows React Native's rule. On iOS that is a Tap just above the open keyboard, whose failure now names the covering view, and a Tap on a button found by words hidden from accessibility. On Android it is a Tap or Fill on a target described in words. A Wait just above the iOS keyboard no longer fails because of a raised view that a holder with `overflow: 'hidden'`, a transform or a press handler keeps under the element.
