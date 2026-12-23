---
"qaren": patch
---

When a run fails with `CANDIDATE_DRIFTED` because the checkout changed, the failure names the files that changed, up to five, also when the file is a native input such as `app.json` edited while QaReN builds or starts the app. It repeats the advice about very large files only when one of them is what changed. `qaren prewarm` names them too. `qaren complete` reads its handoff from a saved record that holds no file names, so it names the files only when the checkout was clean at the handoff.
