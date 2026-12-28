---
"qaren": minor
---

A plan can now answer an app request from a file: `Answer the next GET request to "/policies" with fixture "held-three.json"`, with an optional `with status 404`. The app gets the JSON from its `.qaren/fixtures/` folder through `fetch` or `XMLHttpRequest`, and every other request stays real, so a plan can show a list or an empty state the test account cannot hold and change it mid-walk. It works on iOS simulator development builds. A missing or invalid file refuses `REQUEST_FIXTURE_INVALID` before any device is chosen. A run with an `Answer` line keeps no screenshots or video, withholds screen text and tool output (as does a check continued from it), and never sends anything to Jev; the receipt names the file and plan line only, and no block or recipe is saved. `qaren pr` reads the files from the pull request's commit.
