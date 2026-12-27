---
"qaren": patch
---

A check on an Expo app now rebuilds after you edit native code that Expo links from outside the app's local modules folder. Before, `qaren check` could reuse the previous build and test the app without the edit. This covers modules in the folders `expo.autolinking.searchPaths` names in `package.json`, and native files in the app folders `experiments.inlineModules.watchedDirectories` names (Expo SDK 56 and later). On iOS it also covers C++ a local module keeps beside its `ios` folder, and every native file of a local module when the app's own Expo fingerprint is not available. In a watched app folder, an iOS check also rebuilds after you edit a file Xcode copies into the app, such as JSON or an image. JavaScript edits still reuse the build. A module or watched folder outside the Git worktree, or a watched folder that holds the app itself, makes every check build. The first check after updating may build once more if your app has such modules or files.
