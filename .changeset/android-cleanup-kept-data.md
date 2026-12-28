---
"qaren": patch
---

On Android, `qaren cleanup --remove-app` no longer reports an app as absent while Android still keeps its data after an earlier uninstall or archive. It now refuses, leaves the data alone and names the `adb uninstall` command that deletes it.
