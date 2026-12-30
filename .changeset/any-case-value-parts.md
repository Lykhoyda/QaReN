---
"qaren": patch
---

QaReN now hides a part of a runtime input or typed password in any letter case. When an app shows `SCHMIDT` or `Anna` for `anna.schmidt@example.com`, reports, the screen check's own log lines and model requests print `•••`, as they already did for `schmidt`. Capitals of `ß` and the Turkish `i` count too, for parts and whole values: `WEIẞ` for `Weiß` and `ELİF` for `Elif`. A whole private value shown this way now also withholds the picture or video, as in any other letter case. More ordinary words are hidden with it: an address ending in `.com` now also hides `Company`. Saved blocks, the choice to withhold a picture or video and the iOS check for text drawn cut off still compare parts as typed. The failure codes QaReN reads back, such as `UNVERIFIED_FILL`, stay readable when they only share letters with a value.
