---
"qaren": patch
---

On iOS, a Wait for an element that is fully visible right above the open keyboard now passes instead of failing with "has its centre covered (overlay)", and an Expect field line reads such a field as on screen. An element behind the keyboard still fails, and so does one with an app bar, a button or a full-screen backdrop that takes touches over its centre, except behind a cover at least as large as the element that iOS lists before it.
