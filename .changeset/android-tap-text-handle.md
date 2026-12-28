---
"qaren": patch
---

On Android, a Tap on a control under the open keyboard no longer stops with `ACTION_CONTEXT_CHANGED` when Android's own text cursor or selection handle goes away as QaReN closes the keyboard. If any of the app's own content goes away, QaReN still refuses the Tap.
