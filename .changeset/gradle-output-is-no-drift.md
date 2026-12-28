---
"qaren": patch
---

`qaren check` on Android no longer fails with `CANDIDATE_DRIFTED` because Gradle built a local Expo module. A module keeps its build output in its own `android/build` and `android/.cxx` folders, which the `.gitignore` Expo creates does not cover, so the first check after a native build failed even when every step passed. QaReN now leaves out what lies in a `build` or `.cxx` folder beside a `build.gradle` or `build.gradle.kts`, whether the module is in `modules/` or linked from another folder. It also leaves out the `.gradle` and `.kotlin` folders beside those scripts or a `settings.gradle` or `settings.gradle.kts`, which Gradle writes for a module that brings its own Gradle plugin. Your own files still count, also in a source package named `build`; only an edit to a file of your own inside one of these output folders goes unnoticed, whether you committed it or not.
