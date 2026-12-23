---
"qaren": patch
---

On macOS, cancelling a run while QaReN builds its own Android runner now stops that build and frees its lock as soon as the build's processes are gone. Before, the stop always waited 30 seconds and kept the lock, or gave up early and left the build running when the Mac was slow to answer. Another run that needs the same Android runner also no longer refuses with `ANDROID_RUNNER_APK_LOCK_UNPROVEN` while the run before it is shutting down.
