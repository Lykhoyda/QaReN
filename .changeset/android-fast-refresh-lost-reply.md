---
"qaren": patch
---

On Android, a check no longer walks the plan without React data when the app reloads before it answers QaReN's Fast Refresh setting. QaReN now waits for the reloaded app in that case too, and when the reload cannot be proven it refuses before step 1 and names the reload instead of the dev menu.
