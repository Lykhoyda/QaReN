---
"qaren": patch
---

A plan can now hold several headings in a non-Latin script, such as Ukrainian or Japanese; before, QaReN refused them as the same name. Blocks saved from such headings get a new file name and are recorded again on the next run; if `loginBlock` in `.qaren/config.yaml` names such a block, point it at the new name before you delete the old file. A plan saved in `.qaren/plans` under a non-Latin title also gets a new file name. Names from Latin headings do not change.
