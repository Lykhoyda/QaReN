---
"qaren": minor
---

`qaren check --mock-scenario <name>` starts a development build on an iOS simulator or a booted Android emulator in a mock scenario the app itself implements. QaReN walks the plan only once the app has confirmed the scenario, refuses with a typed code when it does not, and marks the receipt, report, `qaren status` and `qaren watch` as mocked.
