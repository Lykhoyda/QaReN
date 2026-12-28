---
"qaren": minor
---

The pull request comment that `qaren publish` posts now names the plan that ran, using the plan's first `# ` heading. Known secrets, paths and device details are removed from it as from the rest of the comment. Keep private values out of plan titles: everyone who can read the pull request can read them. Plans without that heading and runs recorded by older versions show the comment as before.
