---
"qaren": patch
---

On an iPhone simulator, `Open link` now answers only the system question that names the app under test. Before, QaReN pressed Open on any system question with that button. When two installed apps took the same link, it could open the other app. QaReN now leaves a question about another app alone, and the link line refuses with `LINK_NOT_DELIVERED` and says to cancel the question and remove that app.
