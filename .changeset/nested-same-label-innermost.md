---
"qaren": patch
---

A quoted tap on a control nested inside another control with the same label, such as a sheet's close button inside a full-screen backdrop button both labelled "Close", now taps the inner control instead of refusing as `TARGET_AMBIGUOUS`, and the step records which outer match it set aside. Separate same-label controls side by side still refuse. When a later run of the same plan passed after an earlier identical failure, the failure's next action no longer says a re-run is unlikely to differ.
