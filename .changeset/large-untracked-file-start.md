---
"qaren": patch
---

`qaren check` no longer stalls silently when the app's checkout holds a very large changed or untracked file, such as a disk image or a recording. QaReN used to read every such file in full before any device work and again at each recheck; it now compares files over 256 MiB by size and modification time. It names the largest one at the start, and any that changed if the run ends in `CANDIDATE_DRIFTED`, and says to move it out of the checkout or add it to `.gitignore`. Smaller files are still compared by content. A file of that size among the native inputs, such as under the app's `assets/`, is still read in full when QaReN decides whether to build, so a run without `--installed-app` stays slow there; the line at the start says so.
