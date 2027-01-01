---
"qaren": patch
---

On iOS, a `Wait for` line that runs out of time while QaReN is still reading a slow screen now ends with its real result: an ordinary failure when the element never appeared, or `IOS_OWNER_PROMPT_PRESENT` when a question is open on a physical iPhone. Before, the run could stop with `NATIVE_CAPTURE_UNAVAILABLE` although QaReN's screen reader was working. It needed no special timing: on an iOS Simulator it also happened by chance on a page that took under four seconds to read. QaReN now lets the reader finish first. If the reader has really stopped answering, the run still ends with `NATIVE_CAPTURE_UNAVAILABLE`, up to 20 seconds later than before.
