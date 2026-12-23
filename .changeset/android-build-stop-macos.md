---
"qaren": patch
---

On macOS, when the build of QaReN's own Android runner reaches its time limit, QaReN now stops that build and frees its lock as soon as the build's processes are gone. Before, the stop took another 30 seconds and kept the lock, or gave up early and left the build running when the Mac was slow to answer. The stop is faster in the same way when a run is cancelled during that build. Another run that needs the same Android runner also no longer refuses with `ANDROID_RUNNER_APK_LOCK_UNPROVEN` while the run before it is shutting down.
