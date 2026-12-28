---
"qaren": patch
---

On iOS, a literal `✓ "text"` check no longer misses a text drawn cut off because QaReN's text reader failed to start on a busy Mac. QaReN gives the start-up check more time and starts the reader up to three times. If the reader still does not work, or a read fails or runs out of time, the run says how many texts were not checked: on stderr, in the receipt's `hints`, in the report and on the pull request.
