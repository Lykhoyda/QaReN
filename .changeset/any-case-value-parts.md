---
"qaren": patch
---

QaReN now hides a part of a runtime input or typed password in any letter case. When an app shows `SCHMIDT` or `Anna` for `anna.schmidt@example.com`, reports, logs and model requests print `•••`, as they already did for `schmidt`. More ordinary words are hidden with it: an address ending in `.com` now also hides `Company`. Saved blocks, the choice to withhold a picture or video and the iOS check for text drawn cut off still compare parts as typed. The failure codes QaReN reads back, such as `UNVERIFIED_FILL`, stay readable when they only share letters with a value.
