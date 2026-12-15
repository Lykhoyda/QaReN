---
"qaren": patch
---

If QaReN loses the screen after sending an action, it reports progress and stops without asking for another runner restart or repeating the action. For a plan line that sent its action, both `next_action` and `failure.next_action` advise checking the evidence and stopping if the effect is unclear. Android keyboard dismissal stays uncertain when the app process changes, and QaReN reports the confirmed change separately.
