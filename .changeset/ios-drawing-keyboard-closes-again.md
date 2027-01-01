---
"qaren": patch
---

On iOS, `Sign` and `Draw on` no longer pass a blank area as ink when the keyboard opens after the last stroke and soon closes again, or when an app's own bar on the keyboard changes its colour or still slides in. Strokes now stay clear of such a bar. A limit remains: a blank area that reaches behind an app's scrolling bar can still pass when that bar appears or goes away after the first stroke, together with the keyboard or while the keyboard stays open.
