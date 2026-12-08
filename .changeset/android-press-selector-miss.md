---
"qaren": patch
---

On Android, the first missed quoted Tap of each operation and pass now writes a value-free `press-selector-miss` note to `logs/core.log`, from the read that decided it: counts, disabled and reach bits, and for a stored testID the authored quote's same-read decision. A `press-selector-report` note pairs that read with the one the failure receipt summarises. Runs with runtime inputs write neither note. Tap eligibility, retries and saved blocks are unchanged.
