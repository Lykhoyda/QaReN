---
"qaren": patch
---

On iOS, a Wait for an element that is fully visible right above the open keyboard now passes instead of failing with "has its centre covered (overlay)", and an Expect field line reads such a field as on screen. An element behind the keyboard still fails, and so does one with an app bar, a button or a full-screen backdrop that takes touches over its centre. An element with an SVG icon of its own in its middle still fails there too, so does one under a view that takes touches but shows nothing, such as one with opacity 0, and so does any element on a React Native screen where QaReN has no React evidence, such as in a release build. A full-screen view that lets touches through does not count as a cover, even where it hides the element.
