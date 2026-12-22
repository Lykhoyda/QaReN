---
"qaren": patch
---

On iOS, a Wait for an element that is fully visible right above the open keyboard now passes instead of failing with "has its centre covered (overlay)". An element behind the keyboard, or behind an app bar or button above it, still fails.
