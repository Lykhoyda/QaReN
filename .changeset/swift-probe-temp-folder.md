---
"qaren": patch
---

`qaren doctor` and iOS fingerprinting now read the Swift version in a private temporary folder and remove it afterwards, so on macOS they no longer leave a `TemporaryDirectory.*` folder in the system temp folder each time. If that folder cannot be created or removed, the version is still read and the folder behaves as before.
