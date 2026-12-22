---
"qaren": patch
---

An Android Tap on a control that an open sheet hides is now refused with `FOCUS_TARGET_OCCLUDED`, naming the sheet, instead of pressing the hidden control and passing the step. This covers sheets whose body is a plain view and sheets opened over a raised control such as a tab bar. A plan that passed this way now fails at that Tap: close the sheet first. A sheet's own button that lies over a raised tab bar now takes its Tap; it used to be refused.
