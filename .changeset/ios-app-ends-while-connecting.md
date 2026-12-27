---
"qaren": patch
---

On an iOS simulator, a check whose app ends at the very moment QaReN opens the debugger connection now starts the app again and connects. It no longer refuses with `CDP_NOT_CONNECTED` and "Already connecting to Metro...".
