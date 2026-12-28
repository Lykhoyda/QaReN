---
"qaren": patch
---

On iOS, a Wait for text or a testID on an app's own bar docked on the open keyboard (React Native's `InputAccessoryView`) now passes when it is in plain view, also in a row of the bar that scrolls, and an `Expect field` line finds a field on such a bar. Before, the Wait failed after its whole limit, although a check for the same text passed. A word that another view of the bar or a panel drawn over the keyboard covers still fails, and so does one whose middle a view of the bar cuts off, and so do the app's words behind the bar, except behind its part more than 48 pt above the keyboard, where a Wait passes as before. A bar that React does not list, such as one built natively, still fails as before. When an app has a view of its own named `inputView`, a failed Wait on text the keyboard hides now names the keyboard as the reason.
