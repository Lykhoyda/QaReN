---
"qaren": patch
---

In iOS development builds, QaReN now withholds a Tap or the tap of a Fill under a raised view without a testID when the page has more views than iOS lists. Before, the step could pass although that view took the touch. The failure says where the view lies and what to do.
