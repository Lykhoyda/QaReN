---
"qaren": minor
---

Feature QA in the GitHub marketplace plugin now scopes cases by risk, reuses saved plans, explains non-passing runs without blind retries, and reports what the CLI evidence did and did not cover. Plan-only drafts stay outside the tested checkout and leave one-off writes out of automation. Unverified receipts can be summarized without following their pointers or commands, counting them as coverage, or treating them as proof of a defect. The plugin routes requests to run a selected plan once through the same receipt and reporting steps without adding steps or rerunning it.
