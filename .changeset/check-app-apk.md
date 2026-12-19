---
"qaren": minor
---

Add `qaren check --platform android --app <path.apk>` to run a check on a development APK you already have instead of building one. QaReN reads the file's package, debuggable flag, ABIs and link schemes with `aapt2` from the Android SDK build-tools before borrowing a device, and refuses with `APP_FILE_UNSUITABLE` (exit 4) before changing the device when the file is not a development build of the configured `appId` for the device's ABI, cannot be read, or changes during the run. It installs a verified copy from the run folder, skips the install when the same APK is already installed, and never changes the named file or the native cache. The receipt's build records `source: supplied`, the file's SHA-256 and `native_source_proof: none`, and a run that fails after installing the file says that an APK built from older native code can cause the failure. `--app` is a usage error with `qaren pr`, iOS, `--installed-app` and `--continue-from`.
