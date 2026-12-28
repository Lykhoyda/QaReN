---
"qaren": patch
---

A saved block now scopes an absence check by the same Wait line as a fresh run. Before, a Wait whose stored testID contained the absent text was skipped on replay, so the check could cite an older screen or pass on the wrong one.
