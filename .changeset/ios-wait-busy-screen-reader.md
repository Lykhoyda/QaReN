---
"qaren": patch
---

On iOS, a `Wait for` line that runs out of time while QaReN is still reading a slow screen now ends with its real result: an ordinary failure when the element never appeared, or `IOS_OWNER_PROMPT_PRESENT` when a question is open on a physical iPhone. Before, the run could stop with `NATIVE_CAPTURE_UNAVAILABLE` although QaReN's screen reader was working. It needed no special timing: on an iOS Simulator it also happened by chance on a page that took under four seconds to read. QaReN now lets the reader finish the reading that was cut off, for at most 22 seconds from its start, and then reads the screen again. What happens when the reader has really stopped is unchanged: QaReN restarts it or reports it. A lost connection is still noticed at once; a reader that stays silent is noticed up to 22 seconds later than before.
