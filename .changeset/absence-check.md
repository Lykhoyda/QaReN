---
"qaren": minor
---

Add the plan check `✓ "<text>" is not on screen` (or `is not visible`), which passes only when complete reads of the intended screen, unchanged for at least 1 s, show the text or testID gone, fails when it is still visible after 15 s, and ends `CHECK_UNSURE` on missing evidence. The line was a Jev phrase check before; it now needs a quoted Wait, `starts on:` or literal check earlier in its block, and a plan without one refuses `PLAN_UNPARSEABLE`.
