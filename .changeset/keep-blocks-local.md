---
"qaren": minor
---

Set `keepBlocksLocal: true` in `.qaren/config.yaml` to keep the blocks a pull request run saves in its run folder. `qaren publish` then posts the report and removes the label as before, but never commits or pushes blocks to the pull request's branch and posts no blocks comment. The default is unchanged. Upgrade every machine that runs QaReN before adding the key; older versions refuse it.
