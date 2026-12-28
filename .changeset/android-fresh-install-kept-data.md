---
"qaren": patch
---

On Android, `qaren check --fresh-install` and `qaren pr --fresh-install` now also remove an app whose data Android kept after an earlier uninstall or archive, so the app no longer opens with old saved settings.
