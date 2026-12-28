---
"qaren": patch
---

Re-running `qaren publish` after stopping one with Ctrl+C or a kill while its comment upload was still running no longer posts the report twice. The new publish waits up to 10 minutes for that upload to end and adopts the comment it posted; if the upload is still running after that, it fails and asks you to stop the `gh pr comment` process.
