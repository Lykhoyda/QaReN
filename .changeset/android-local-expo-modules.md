---
"qaren": patch
---

On Android, `qaren check` now rebuilds the app when native code in an Expo local module changes, such as a Kotlin file under `modules/`. Before, an app with a static `app.json` could be checked with its previous APK, so the verdict was about the old native code. QaReN also follows `expo.autolinking.nativeModulesDir`. Editing a module's JavaScript or Swift still reuses the build, except for codegen specs. An app with local modules builds once more on its first Android check after this update.
