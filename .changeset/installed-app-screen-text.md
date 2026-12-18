---
"qaren": minor
---

`qaren check --installed-app` no longer copies the app's screen text, labels and testIDs into stderr, the receipt, `report.md`, `ledger.json` or diagnostics when a step fails, on a physical iPhone, an iOS simulator and an Android emulator. A withheld passage says so, and failure codes, plan lines and the words the plan quotes stay. The new config key `installedApp.screenContent` chooses the rule: `hide-text` (the default, simulator and emulator screenshots stay), `hide-all` (no screenshots either) or `show` (the earlier behavior). The receipt records it as `screen_content_policy` with `screen_content_policy_source`. A command that runs with an older core refuses before any device work instead of showing the text.
