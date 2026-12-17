---
"qaren": patch
---

On Android, the first missed quoted Tap of each operation and pass now emits a value-free `press-selector-miss` note about the deciding read. A `press-selector-report` note pairs that read with the failure summary for that pass, even if a later repair succeeds. Runs with runtime inputs emit neither note. Privacy filtering can mask prefixes or fields in `logs/core.log` even without runtime inputs, so a missing note does not rule out a miss. Tap eligibility, retries and saved blocks are unchanged.
