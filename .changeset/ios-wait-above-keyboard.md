---
"qaren": patch
---

On iOS, a Wait for an element that is fully visible right above the open keyboard now passes instead of failing with "has its centre covered (overlay)", and an Expect field line reads such a field as on screen. An element behind the keyboard, or behind an app bar or button above it, still fails.
