---
"qaren": patch
---

The first check of a fresh Expo app no longer fails because Expo's native setup rewrote the android and ios scripts in package.json. QaReN puts the file back and says so in the receipt. pnpm 11 no longer installs again during a run, which could rewrite pnpm-lock.yaml and fail the check.
