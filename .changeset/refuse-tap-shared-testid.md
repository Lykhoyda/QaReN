---
"qaren": patch
---

A Tap written in words now ends refused, with exit code 4 and `AMBIGUOUS_REFS`, on a screen where React controls share a testID and QaReN cannot tell them apart, for example two text fields with the same testID and no `onChangeText`. It ended as a failed step of the app, `PLAN_STEP_FAILED`, before. The refusal says to put the control's label or testID in quotes. When a password field holds a value the run did not type, the refusal names that reason, `JEV_WITHHELD`, instead.
