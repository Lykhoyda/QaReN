---
"qaren": patch
---

A failed Wait or literal check now says that the on-screen keyboard covers its target, on iOS as on Android, also when screen text is withheld, when the target is named by its testID, when a later line's target is on the same screen, and when a configured login block could not be loaded. Covered text still fails.
