---
"qaren": minor
---

Add `qaren check --no-build` on iOS and Android: when no stored build matches the app's native inputs, the check refuses with `NATIVE_BUILD_REQUIRED` (exit 4) before the build lock, prebuild, native build or install, naming the build decision, its reason and evidence. A matching stored build runs as usual, and the dependency install still runs. The flag is a usage error with `qaren pr`, `--installed-app` and `--fresh-install`.
