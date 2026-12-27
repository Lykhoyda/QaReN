---
"qaren": patch
---

`qaren watch` now says that a check started with `--mock-scenario` is mocked while the check still runs, in the terminal, with `--plain` and with `--json`, and also when the run ends without a final event. Before, only the verdict said so.
