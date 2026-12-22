---
"qaren": minor
---

A `Fail` line can now hold the request before it fails: `Fail the next PATCH request to "/address" with status 500 after 10 seconds`, or `with a network error after 10 seconds` (up to 60 seconds). The app's request is never sent, so a plan can tap Save, go back, and wait for what the app does when the save fails after the screen is gone. It works for `fetch` and `XMLHttpRequest` on iOS simulator development builds. The receipt, report and stderr line name the wait, for example `held to fail with 500 after 10000 ms`. A walk that ends while such a request is still held refuses `REQUEST_FAULT_UNAVAILABLE` instead of passing, and so does one where the app reloads while a held failure, or one set for every request, could be lost. Existing `Fail` and `Delay` lines work as before.
