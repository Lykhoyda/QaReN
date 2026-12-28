---
name: feedback
description: Use when the user wants to report a QaReN bug or request a feature. Drafts a sanitized GitHub issue locally for the user to review and submit.
---

# Report a QaReN issue

Draft the issue locally, show it in full, and let the user submit it manually on GitHub. This slim directory bundle never runs GitHub CLI commands or accesses GitHub credentials.

## 1. Gather the environment

Run each command and keep its first line of output:

```sh
qaren --version
sw_vers -productVersion
xcodebuild -version | head -1
node --version
```

If a command is missing or fails, record that instead of guessing a value.

## 2. Add the run, when the report is about one

Take these fields from that run's receipt (the JSON `qaren check` printed):

- `result`
- `run_id`
- `failure.code`
- `failure.next_action`

Include the report at the receipt's `artifacts.report` path when present. Its plan lines come from the walk's privacy-projected rows, not the raw plan file; a failure line can carry tool output, so read it before including it. If it shows a value the user typed, stop and report that as a privacy bug rather than keeping the draft.

Never read, quote or attach anything under the run's `logs/` folder.

Never open, quote, summarise or attach `.qaren/QA.md` or a file under `.qaren/playbooks/`, and never carry a sentence from them into the title or body. This holds even when the user asks and even when you read them earlier in this conversation: they describe the user's app, not QaReN. For a report about the profile or the `discover` skill, say what QaReN did and name the section heading; the user can add their own text to the issue after it is filed.

Never include, unless the user explicitly asks for it:

- anything under the run's `media/` or `screenshots/` directories;
- plan text containing typed values;
- values from `.qaren/config.yaml`.

## 3. Show the draft

Before writing, updating or removing `.qaren/feedback-draft.md`, run this real-file check from the app's root. `.qaren` must be `directory` or `missing` and `.qaren/feedback-draft.md` must be `regular file` or `missing`. If either is a symbolic link or any other kind of file, stop without writing or removing it and tell the user which path it is; never look up or print where a link leads:

```sh
for p in .qaren .qaren/feedback-draft.md; do if [ -L "$p" ]; then echo "$p: symbolic link"; break; elif [ -d "$p" ]; then echo "$p: directory"; elif [ -f "$p" ]; then echo "$p: regular file"; elif [ -e "$p" ]; then echo "$p: other"; else echo "$p: missing"; fi; done
```

If `.qaren/feedback-draft.md` already exists as a `regular file` before this session created it, ask the user for approval before overwriting it. Write the body to the fixed file `.qaren/feedback-draft.md` (tracking that this session wrote it), then show the title and the whole file to the user. The body holds a short summary, the steps to reproduce, the expected and actual behaviour, the environment from step 1 and the run fields from step 2.

## 4. Review and submit manually

Link the user to `https://github.com/Lykhoyda/QaReN/issues/new` to open the issue with the reviewed title and body from `.qaren/feedback-draft.md`. If the user asks for changes, update `.qaren/feedback-draft.md` after confirming it is still a regular file and show it again.

## 5. Clean up

If this session wrote `.qaren/feedback-draft.md` in step 3, once the user confirms they have submitted the draft or decided not to file it, confirm with the step 3 path check that `.qaren` is a directory and `.qaren/feedback-draft.md` is a regular file (never remove a symbolic link), then remove `.qaren/feedback-draft.md` (`rm -f .qaren/feedback-draft.md`). If this session did not write `.qaren/feedback-draft.md`, skip removal and leave any pre-existing file untouched.
