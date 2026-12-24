---
"qaren": patch
---

On Android, a check no longer walks the plan without React data when the app reloads before it answers QaReN's Fast Refresh setting. QaReN now waits for the reloaded app in that case too. If the app never got the setting, QaReN sends it once more. When the reload still cannot be proven, it refuses before step 1 and names the reload instead of the dev menu.
