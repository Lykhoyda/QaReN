---
"qaren": minor
---

A plan can now open one of the app's own links while the app is open: `Open link "myapp://orders/42"`. QaReN sends the link once the app shows text, answers the iOS question whether to open it, ends the check when that question comes only after the line has passed, shows only the scheme in its output, and hides the link's values where the app shows them. An `http` or `https` link still refuses. On iOS a development build needs Expo SDK 56 or newer. In a run with `--pace`, the line waits its turn like a Tap.
