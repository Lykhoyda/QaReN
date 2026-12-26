---
"qaren": patch
---

`qaren check` on iOS now accepts a default Expo SDK 59 development build. Expo SDK 59 puts its dev launcher in a separate framework inside the app, where QaReN did not look, so the check ended with `BUILD_FAILED` after a good build. When QaReN still refuses an app because of its dev launcher, the message now names the file it read and what is wrong, for example that `expo-dev-client` is not installed.
