---
"qaren": patch
---

When another control opens over the target of an Android Tap, the failure now names that control and keeps `FOCUS_TARGET_OCCLUDED` instead of ending as `TARGET_MOVED_BEFORE_DISPATCH` after a scroll that could not help. `TARGET_MOVED_BEFORE_DISPATCH` now says which check stopped the action: moved, missing, covered, front blocked, not hittable or unproven. Plans that put `if it appears`, `if visible` or `(optional)` after a step's target are refused before the run, because QaReN ran those steps unconditionally; this also affects saved plans on their next run. Remove the condition, or leave the step out.
