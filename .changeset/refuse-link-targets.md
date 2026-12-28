---
"qaren": patch
---

QaReN now refuses a Tap (including `Open`), Double tap or Wait on a whole quoted `scheme://` link, and a `starts on:` link with or without quotes, before the walk. It no longer suggests waiting for a link after a launch miss. This also affects saved plans on their next run, even when the link is the exact text on screen. Quote the control's testID instead, or reach the screen with in-app taps.
