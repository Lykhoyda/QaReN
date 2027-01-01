---
"qaren": patch
---

When an iOS `Wait for` runs out of time during a slow screen read, QaReN now reports a missing target or an open iPhone question (`IOS_OWNER_PROMPT_PRESENT`) instead of mistaking a busy reader for an unavailable one (`NATIVE_CAPTURE_UNAVAILABLE`). The health check allows two seconds or the time left in the interrupted read's 22-second budget, whichever is longer. On a physical iPhone, the final read can identify an open question but cannot pass the expired line. QaReN still restarts or reports a stopped reader. It notices a lost connection immediately, but can take longer to detect a silent reader.
