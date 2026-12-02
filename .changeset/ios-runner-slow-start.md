---
"qaren": patch
---

QaReN's iOS runner start now gives each stage its own 30-second window, one for Apple's XCTest to start the runner's test and one for the runner to become ready, and waits inside the session open's attach deadline before refusing, so a slow XCTest start on a busy machine no longer ends the run early. When a window ends and a second start fits before that deadline, QaReN interrupts only the timed-out `xcodebuild`, waits up to 30 seconds for it to exit, and starts the runner once more; when it does not fit, the start in progress keeps waiting until the deadline. QaReN never runs two runner drivers at once, never sends `SIGKILL` and never signals the XCTest helpers. A start that still is not ready refuses with `RN_FAST_RUNNER_START_TIMEOUT`, which names the slow stage and the times measured and gives the next steps, instead of `RN_FAST_RUNNER_DOWN` or a `RUNNER_ADOPTION_REQUIRED` message from a start that had not settled.
