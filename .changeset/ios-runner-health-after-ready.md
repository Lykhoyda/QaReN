---
"qaren": patch
---

iOS: when QaReN's own runner reports ready but then misses its first health checks, as on a busy machine, QaReN asks again for up to 10 seconds. If the runner still does not answer, QaReN stops it and starts it once more within the attach budget. Before, `qaren check` ended at once with `RN_FAST_RUNNER_DOWN` and the message "did not become ready after auto-spawn", though a re-run passed. A start that still does not answer refuses with `RN_FAST_RUNNER_START_TIMEOUT`, and its message names the health check and the seconds waited.
