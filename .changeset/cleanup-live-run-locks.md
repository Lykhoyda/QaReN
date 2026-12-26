---
"qaren": patch
---

`qaren cleanup <run-id>` no longer ends a run that is still working and holds only its device lease or its native build lock, such as an Android check that has not started its walk yet. It freed that device or build for another run and stopped the run's Metro. It now refuses while the run's qaren process is alive, and keeps the lease and the build lock when it cannot tell.
