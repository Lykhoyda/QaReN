---
"qaren": patch
---

On iOS, a Wait for text or a testID on an app's own bar docked on the open keyboard (React Native's `InputAccessoryView`) now passes when it is in plain view, also in a row of the bar that scrolls, and an `Expect field` line finds a field on such a bar. Before, the Wait failed after its whole limit, although a check for the same text passed. Within 48 pt above the keyboard, a Wait still fails for a word that another view of the bar or a panel drawn over the keyboard covers, for one whose middle a view of the bar cuts off, and for the app's words behind the bar. Higher up, such as on a bar that stands above iOS's Passwords bar, a Wait for such a word can still pass, as before. A bar that React does not list, such as one built natively, still fails as before. When an app has a view of its own named `inputView`, a failed Wait on text the keyboard hides now names the keyboard as the reason.
