---
"qaren": patch
---

React Native's LogBox bar no longer covers the app in a plan with a `Fail`, `Delay` or `Answer` line. The bar used to appear over the bottom of the screen when the app logged the forced failure, so it could hide the app's own error view and make a tap on its retry button fail. QaReN now keeps the bar off from the first such line to the end of the walk, then puts the app's own setting back, also when the run dies. After the app's JavaScript restarts with only used-up `next` lines, the bar can show until another such line runs. Crashes and other full-screen errors still stop the run with `DEV_REDBOX`. The receipt, the report and the `request faults:` line count the messages held back and, apart, the unhandled promise rejections among them, never their text.
