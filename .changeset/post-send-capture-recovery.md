---
"qaren": patch
---

A step that already sent its action no longer refuses `NATIVE_CAPTURE_UNAVAILABLE` because QaReN's own iOS or Android runner stopped answering, or reported itself wedged, during the read that follows. The walk restarts the runner once for that step and reads the screen again; it never sends the action a second time. A refusal after steps ran now says how far the walk got. The receipt's `failure.progress` and the end of `failure.detail` give the number of passed steps, the last passed line, and whether the refused line had already sent its action. `report.md` repeats the same sentence.
