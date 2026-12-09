---
"qaren": patch
---

An app nested below its repository root no longer counts its project profile, `.qaren/QA.md`, or its `.qaren/playbooks/*.md` as local changes: writing them during a run no longer ends it `CANDIDATE_DRIFTED`, and their presence no longer makes the candidate dirty.
