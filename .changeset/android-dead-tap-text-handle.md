---
"qaren": patch
---

On Android, a Tap that did nothing no longer passes because Android's own text cursor or selection handle left the screen in the meantime. Android removes that handle a few seconds after a touch in a filled field. A handle that appears still counts as an effect of the Tap, and so does any change in the app.
