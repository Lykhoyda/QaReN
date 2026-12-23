---
"qaren": patch
---

On iOS, a Wait for an element that is fully visible right above the open keyboard now passes instead of failing with "has its centre covered (overlay)", and an Expect field line reads such a field as on screen. An element behind the keyboard still fails, and so does one with an app bar, a button or a full-screen backdrop that takes touches over its centre. An element with its own icon, picture, field or button in its middle still fails there too, and so does any element on a React Native screen where QaReN has no React evidence, such as in a release build.
