---
"qaren": patch
---

A repeat Android check after untracked-file cleanup reuses the verified APK: the native-cache folder now ignores itself, and a lost cache state is rebuilt from the record kept beside the APK.
