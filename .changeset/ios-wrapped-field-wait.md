---
"qaren": patch
---

On iOS, `Wait for "<id>"` now finds a text field that an accessible pressable wrapper hides from the native capture, such as a form library's controlled field inside `<id>-pressable`. The Wait counts the wrapper only when its React view holds exactly that one input and the wrapper is visible, and the saved block keeps the wrapper's id so it replays against the same screen. Plans no longer need the `-pressable` variant for these fields.
