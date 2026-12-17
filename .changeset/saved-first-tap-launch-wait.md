---
"qaren": patch
---

On Android, a saved block's first Tap now waits for its own stored test id or label while the launch screen is still loading, within the same 15 s launch allowance a freshly walked first Tap gets, instead of re-walking its plan line at once. When the block stored a test id, a control with the same label and another test id is never tapped in its place. The step sends at most one Tap. When the stored target does not appear, the step fails once with `TARGET_NOT_FOUND_AFTER_LAUNCH` and leaves the saved block unchanged; if the quoted text is on another control, the suggestion is to re-record the block. The cost: a blank or out-of-date launch screen now takes up to 15 s to fail rather than re-walking, another surface in front ends the step instead of being dismissed, and a runner that stops during this wait ends the step instead of being restarted.
