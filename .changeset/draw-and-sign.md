---
"qaren": minor
---

Add the plan steps `Sign "area"` and `Draw "area"`, which draw a signature or a line on a drawing view, such as a signature pad in a WebView, sending each stroke once and passing only when ink appears or the view changes.

A refused line no longer says it sent an action to the app when the runner attests it blocked that action before any input reached the app, such as a first stroke stopped because another view came in front.
