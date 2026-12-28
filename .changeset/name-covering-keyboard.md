---
"qaren": patch
---

A failed Wait or literal check now says that the on-screen keyboard covers its target, on iOS as on Android, also when screen text is withheld, when the target is named by its testID, when a saved plan or a saved login block is replayed, when a later line's target is on the same screen, and when a configured login block could not be loaded. When the covered target is itself a field, the next step no longer advises waiting on that field. Covered text still fails.
