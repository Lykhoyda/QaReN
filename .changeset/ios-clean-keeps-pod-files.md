---
"qaren": patch
---

`qaren check` and `qaren prepare` no longer delete `ios/build` before a clean build of a project that commits its `ios/` folder. `pod install` keeps React Native's generated code and other files there, so the Xcode build failed with exit 65, for example "Build input file cannot be found". If an earlier version already deleted the folder, run `pod install` in `ios/` once.
