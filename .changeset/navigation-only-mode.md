---
"qaren": minor
---

`qaren check --installed-app --navigation-only` tests a TestFlight or production build on iOS without typing, buying or answering prompts: QaReN taps only the testIDs the app's owner lists in `installedApp.navigationTargets`, scrolls and goes back. Other plan lines refuse with `PLAN_NOT_NAVIGATION_ONLY` before any device work. A connected iPhone stays read-only unless this mode is on with listed testIDs. The default stays full interaction.
