---
"qaren": minor
---

Add `qaren check --pace <seconds>` for a run a person watches. Before each Tap, Double tap, Scroll, Swipe, Back or dialog step, the run waits until 1 to 10 whole seconds have passed since the last step that acted or waited. Checks and Fills run at once, and nothing waits before the first action, after the last line, or in a saved sign-in. The receipt and the report name the pace, and the report says how long each step waited. The waits count toward `QAREN_WALK_SECONDS`. Without the option a run is unchanged.
