---
"qaren": patch
---

QaReN now hides a part of a runtime input or typed password in any letter case. When an app shows `SCHMIDT` or `Anna` for `anna.schmidt@example.com`, reports, logs and model requests print `•••`, as they already did for `schmidt`. More ordinary words are hidden with it: an address ending in `.com` now also hides `Company`. Saved blocks and the choice to withhold a picture or video still compare parts as typed. QaReN's own codes, such as `UNVERIFIED_FILL`, stay readable when they only share letters with a value.
