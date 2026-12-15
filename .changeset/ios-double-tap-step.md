---
"qaren": minor
---

Add the iOS plan step `Double tap "<target>"`, which sends two taps back to back in one runner command, about a third of a second apart with no screen read between them, and passes only when the runner confirms it sent two taps. The line is one ledger row with `taps: 2`, saves as `doubleTapOn` and replays as a double tap; an Android plan with the line refuses at preflight, and an iOS double tap the runner cannot send or confirm refuses without being sent again.
