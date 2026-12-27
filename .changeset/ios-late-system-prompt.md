---
"qaren": patch
---

On an iOS simulator, a system prompt that opens just before QaReN touches the app is no longer answered by Apple's test framework, which on iOS 27.2 pressed Allow on a notification prompt. QaReN now leaves the prompt alone, sends no touch, declines the prompt and repeats the step. The receipt shows the decline on the step's retry row. Pressing a system prompt's button also reads less of the prompt first, so a slow computer answers sooner. A prompt with no button QaReN can press refuses the run with `SYSTEM_ALERT_UNREADABLE` and says that the touch was not sent. A plan that passed only because the permission was granted this way may now fail at a later step that needs it: add the line `Allow the permission prompt` directly after the step that makes the app ask.
