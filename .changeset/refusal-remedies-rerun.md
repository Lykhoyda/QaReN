---
"qaren": patch
---

Refusal messages from the screen layer no longer tell the reader to call tools that QaReN 2.0 does not have, or to reopen a device session. Each now names a remedy that exists: re-run, read the screen again, or update or reinstall the plugin when a re-run cannot rebuild a stale runner. The remedies name no command, because `qaren check` and `qaren pr` show the same messages. The pinned-engine diagnostics no longer name a `qaren doctor` flag that does not exist. Error codes are unchanged, with one exception: an Android runner start that a Play Protect prompt blocks is reported as `ANDROID_PLAY_PROTECT_PROMPT` from every start path, where one path reported `RN_ANDROID_RUNNER_DOWN`.
