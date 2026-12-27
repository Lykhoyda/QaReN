---
"qaren": patch
---

On iOS, a run now takes no more screenshots and offers no video after two more kinds of incomplete screen reading, because such a reading cannot show whether private text was on screen. One is the check of what covers the target of a refused Tap or Fill, so a step that fails this way has no failure picture. The other is the list of every view that QaReN takes for a Wait or an `Expect field` line just above the open keyboard, or for a Tap or Fill that a raised view may cover. As after an incomplete reading in a Wait, QaReN also stops comparing screenshots for the rest of the run. So a Tap that only redraws an option can fail where it passed before, the Tap with the incomplete check included. Nothing else about these lines changes.
