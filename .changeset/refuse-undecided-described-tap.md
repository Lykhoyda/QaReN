---
"qaren": patch
---

A Tap written in words now ends refused, with exit code 4 and `SCREEN_EVIDENCE_INCOMPLETE`, when QaReN cannot tell which controls on the screen can be tapped, for example beside a button or text field without a testID, or on a modal over a screen whose buttons stay mounted. It ended as a failed step of the app, `PLAN_STEP_FAILED`, before. The refusal says to put the control's label or testID in quotes. When a password field holds a value the run did not type, the first run names that reason, `JEV_WITHHELD`, instead.
