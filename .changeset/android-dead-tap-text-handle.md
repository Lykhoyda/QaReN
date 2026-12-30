---
"qaren": patch
---

On Android, a Tap that did nothing no longer passes because Android's own text cursor or selection handle left the screen in the meantime. The cursor handle goes by itself a few seconds after a touch in a filled field, and a selection handle goes with its selection. A handle that appears still counts as an effect of the Tap, and so does any change in the app.
