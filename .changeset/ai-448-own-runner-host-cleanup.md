---
'qaren': patch
---

On iOS, `qaren check` and `qaren pr` can stop their own runner host during teardown once QaReN proves ownership, the core and recorded drivers are gone, and driver announcements are accounted for. The device lease and PR worktree can then be released when the remaining cleanup checks pass.

A later run can recover a dead holder using explicit recovery for its recorded drivers and host. If cleanup still needs a manual step, `DEVICE_BUSY` names it. Every host termination path retains the host when driver announcements are unproven. When a terminate reports that the host already left, QaReN verifies absence before completing cleanup.
