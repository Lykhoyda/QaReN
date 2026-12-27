---
"qaren": patch
---

`qaren check` now gives the app's verdict when a Git submodule in the checkout, such as a local Expo module kept as its own repository, holds changed or untracked files. Before, it refused with `CANDIDATE_PATH_INVALID` until the submodule was clean, and Gradle's output inside it was enough to cause that. If a file in the submodule changes while the check runs, the failure names that file.
