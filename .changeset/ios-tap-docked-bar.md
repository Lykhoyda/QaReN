---
"qaren": patch
---

On iOS, a Tap on a button of an app's own bar docked on the open keyboard (React Native's `InputAccessoryView`) now presses the button while the bar is up. Before, QaReN closed the keyboard first, which took the bar away, or scrolled the page behind the bar, and the Tap failed. When the iOS runner cannot prove that the button can be touched, a raised view of the bar covers its middle, or something else, such as the development client's floating button, is in front of the app, the Tap fails with that reason and leaves the keyboard open. QaReN also no longer takes a bar that shows one short word or small button for that floating button, which made a check for a field on such a screen fail. A button inside a row of the bar that scrolls and a Double tap on a button near the keyboard still fail as before, and a press whose only effect is a color change is still reported as uncertain.
