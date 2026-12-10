---
"qaren": minor
---

`qaren check --platform android --installed-app` walks the universal release APK already installed on an Android emulator instead of refusing at preflight. QaReN reads the APK in place, refuses a missing app, split APKs, a development APK without an embedded JavaScript bundle and a physical phone with a specific next step, records the APK's version, build and sha256, starts the app from its launcher without building, installing, removing or attaching Metro, and fails the run if the APK changes during the walk.
