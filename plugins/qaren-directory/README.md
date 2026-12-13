# QaReN Claude Plugin Directory bundle

QaReN teaches Claude Code to check React Native changes on an iOS simulator or Android device using the `qaren` CLI. Ask your agent to QA a feature or a pull request; it writes or selects a Markdown plan and runs it in your app. Each run ends in PASS, FAIL or a typed refusal with step-by-step evidence, and a pull request run includes video when it can be captured and safely published.

This directory bundle ships skills only: no command hooks and no bundled scripts.

## Install

Install this skills-only bundle from the Claude Plugin Directory.

If you prefer the full GitHub marketplace plugin instead (which includes the SessionStart check hook and bundled CLI installer), install it in Claude Code with:

```sh
/plugin install qaren --marketplace Lykhoyda/QaReN
```

Install the `qaren` CLI before running your first check by following the [QaReN setup guide](https://github.com/Lykhoyda/QaReN#set-up-qaren).

## Included skills

- [setup](skills/setup/SKILL.md) (`/qaren:setup`): verifies `qaren` on `PATH`, runs `qaren doctor`, writes `.qaren/config.yaml` and `.qaren/plans/smoke.md`, selects a simulator and runs the first smoke check.
- [using-qaren](skills/using-qaren/SKILL.md) (`/qaren:using-qaren`): writes or selects a Markdown QA plan, runs `qaren check` or `qaren pr`, and reports the receipt and evidence.
- [discover](skills/discover/SKILL.md) (`/qaren:discover`): reads your app's navigators and screens to draft an optional `.qaren/QA.md` profile and shows every draft in full before writing or running anything.
- [feedback](skills/feedback/SKILL.md) (`/qaren:feedback`): drafts a sanitized bug report or feature request for `Lykhoyda/QaReN`, shows the complete draft and files it only after you explicitly confirm.

Guided setup prepares an iOS simulator on an Apple silicon Mac. For Android device support and CLI details, see the [CLI command reference](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan).

## Optional plugin configuration

Both `userConfig` options in `.claude-plugin/plugin.json` are optional and marked `sensitive: true`:

- `typesafe_api_key`: optional key for natural-language phrase steps and checks via `https://api.typesafe.ai/v1/systemone`. Leave unset for literal-only plans (quoted targets and literal `✓` checks).
- `github_token`: optional GitHub token for `qaren pr`, `qaren publish` and `/qaren:feedback`.

This plugin uses Claude's built-in plugin configuration rather than reading credential files from your machine.

## Network

- **Optional phrase checks at `api.typesafe.ai`.** Sent only when `typesafe_api_key` is configured and a plan uses natural-language steps or checks. Use non-production test data and review the [plan checks and screen evidence contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#plan-checks-and-screen-evidence).
- **Pull requests and feedback on GitHub.** `qaren pr` reads the pull request and fetches its head commit; `qaren publish` posts the verdict and publishable video only when you explicitly ask. `/qaren:feedback` files an issue in `Lykhoyda/QaReN` only after you confirm the full sanitized draft.
- **App dependencies and builds.** Dependency installation and native builds contact only the package registries and tools configured by your own React Native project.

QaReN's `logs/events.jsonl` stream stays local and is never uploaded by `qaren publish`.
