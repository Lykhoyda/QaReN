---
"qaren": patch
---

On Android 10 and later, a Tap no longer ends as `ACTION_OUTCOME_UNCERTAIN` when the permission prompt it raises appears only after the first readback and the plan's next step answers that prompt. QaReN goes on to that step once two reads in a row show the same prompt in a window of Android's own permission controller. It still sends one Tap. Other late Android dialogs, such as those of Google Play services, still leave the Tap uncertain, as does a late permission prompt on Android 9 and older. iOS is unchanged.
