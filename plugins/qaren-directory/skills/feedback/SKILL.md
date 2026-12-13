---
name: feedback
description: Use when the user wants to report a QaReN bug or request a feature. Drafts a sanitized GitHub issue and files it only after the user confirms.
---

# Report a QaReN issue

Draft the issue locally, show it in full, and file it only after the user says yes.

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

Take these fields from that run's receipt (the JSON `qaren check` or `qaren pr` printed):

- `result`
- `run_id`
- `failure.code`
- `failure.next_action`

Include the report at the receipt's `artifacts.report` path when present. Its plan lines come from the walk's privacy-projected rows, not the raw plan file; a failure line can carry tool output, so read it before including it. If it shows a value the user typed, stop and report that as a privacy bug rather than filing the draft.

Never read, quote or attach anything under the run's `logs/` folder.

Never open, quote, summarise or attach `.qaren/QA.md` or a file under `.qaren/playbooks/`, and never carry a sentence from them into the title or body. This holds even when the user asks and even when you read them earlier in this conversation: they describe the user's app, not QaReN. For a report about the profile or the `discover` skill, say what QaReN did and name the section heading; the user can add their own text to the issue after it is filed.

Never include, unless the user explicitly asks for it:

- anything under the run's `media/` or `screenshots/` directories;
- plan text containing typed values;
- values from `.qaren/config.yaml`.

## 3. Show the draft

Write the body to the fixed file `.qaren/feedback-draft.md`, then show the title and the whole file to the user. The body holds a short summary, the steps to reproduce, the expected and actual behaviour, the environment from step 1 and the run fields from step 2.

## 4. File it after an explicit yes

Only after the user confirms the exact draft:

```sh
gh issue create --repo Lykhoyda/QaReN --title "<title>" --body-file .qaren/feedback-draft.md
```

If the user asks for changes, update `.qaren/feedback-draft.md` and show it again before filing. If the user declines, remove `.qaren/feedback-draft.md` and stop.

## 5. Report the issue URL

Print the URL `gh` returns and remove `.qaren/feedback-draft.md`. If `gh` is unavailable or fails without a configured `github_token` plugin option, leave the draft shown in your reply and link the user to `https://github.com/Lykhoyda/QaReN/issues/new` to submit it manually.
