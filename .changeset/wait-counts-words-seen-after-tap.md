---
"qaren": patch
---

A quoted `Wait for "…" to appear` directly after a Tap now also counts what QaReN read while the Tap settled. A message that showed for two seconds on a screen of about 250 elements could be gone before the Wait first looked: the Wait then failed after 15 s, or the Tap stopped with `ACTION_OUTCOME_UNCERTAIN` when the message was its only effect. The Wait now passes when a reading after the Tap showed the quoted words, neither the phone's list nor React's part of the reading before the Tap held them, and the Wait's own reading no longer lists them on the screen. Its row says `seen 0.8 s after the Tap was sent; no longer seen when this step looked`. Words that were already on screen before the Tap, words still listed under another view, the keyboard or an alert, part of a longer text, and a Wait with a step between it and the Tap behave as before. No device read is added.
