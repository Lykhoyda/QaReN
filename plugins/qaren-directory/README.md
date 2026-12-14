# QaReN Claude Plugin Directory bundle

QaReN teaches Claude Code to check React Native changes on an iOS simulator or Android device using the `qaren` CLI. Ask your agent to QA a feature in your working tree; it writes or selects a literal Markdown plan and helps you run it in your app. Each run ends in PASS, FAIL or a typed refusal with step-by-step local evidence.

This directory bundle ships skills only: no command hooks, no bundled scripts and no plugin credentials. It supports literal-only local checks (`qaren check` with quoted targets and literal `✓` checks) and local sanitized bug-report drafts. Natural-language phrase steps, pull request runs (`qaren pr` / `qaren publish`) and automatic GitHub issue submission are not included in this slim bundle.

## Install

Install this skills-only bundle from the Claude Plugin Directory.

If you want the full GitHub marketplace plugin instead (which includes the SessionStart check hook, bundled CLI installer, phrase steps, pull request checks and automatic feedback filing), install it in Claude Code with:

```sh
/plugin install qaren --marketplace Lykhoyda/QaReN
```

## Install the `qaren` CLI

Because this directory bundle carries no installer script, install the `qaren` CLI yourself in a terminal before running `/qaren:setup`. Match `<version>` to the `version` field in `.claude-plugin/plugin.json`:

```sh
git clone --depth 1 --branch v<version> https://github.com/Lykhoyda/QaReN.git
cd QaReN
bash packages/qaren-plugin/scripts/ensure-qaren.sh --install
```

That release installer downloads the Apple silicon macOS tarball from GitHub Releases, verifies its SHA-256 and byte length against the tag's `runner-manifest.json`, and links `qaren` onto `PATH`. To build from source instead (requires Rust), run `bash scripts/install-qaren-from-source.sh` from that checkout. See the [QaReN setup guide](https://github.com/Lykhoyda/QaReN#set-up-qaren) for full host requirements.

## Included skills

- [setup](skills/setup/SKILL.md) (`/qaren:setup`): verifies `qaren` on `PATH`, runs `qaren doctor`, writes `.qaren/config.yaml` and `.qaren/plans/smoke.md`, selects a simulator and guides you through running the first smoke check in your terminal.
- [using-qaren](skills/using-qaren/SKILL.md) (`/qaren:using-qaren`): writes or selects a literal Markdown QA plan, runs local `qaren check` workflows and reports the receipt and evidence.
- [discover](skills/discover/SKILL.md) (`/qaren:discover`): reads your app's navigators and screens to draft an optional `.qaren/QA.md` profile and shows every draft in full before writing or running anything.
- [feedback](skills/feedback/SKILL.md) (`/qaren:feedback`): drafts a sanitized bug report or feature request locally for you to review and submit on `Lykhoyda/QaReN`.

Guided setup prepares an iOS simulator on an Apple silicon Mac. For Android device support and CLI details, see the [CLI command reference](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan).

## Credentials and network

- This directory bundle declares no credentials, reads no local credential files, makes no calls to `api.typesafe.ai` and runs no GitHub CLI commands.
- App dependency installation and native builds contact only the package registries and tools configured by your own React Native project.
- Installing the `qaren` CLI from GitHub Releases downloads only the release archive you request in your own terminal.

QaReN's `logs/events.jsonl` stream and run artifacts stay local on your machine.
