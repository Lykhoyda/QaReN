---
"qaren": patch
---

On iOS, `Tap "Don’t Allow"` on a system permission prompt now taps exactly that button. The step passes only when QaReN's runner proves which button it tapped and that the prompt closed. Before, the prompt could be answered with Allow while the step still passed. The receipt names the tapped button, and this works for every button the prompt shows, in any language, when the plan quotes it as shown. The plan may write the apostrophe straight or curly: `Tap "Don't Allow"` now finds the button too. `Double tap` on a prompt's button is now refused before anything is sent. If a saved block recorded a `Don’t Allow` tap while the permission was really granted, it now denies the permission, so its later steps may fail: delete that block's file in `.qaren/actions` and rerun the plan to record it again.
