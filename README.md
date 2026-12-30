# QaReN

**QaReN (QA for React Native) is a QA engineer for your coding agent.** Claude Code, Codex or Cursor writes the React
Native change; QaReN tries it in your app on an iOS simulator or Android device and comes back with PASS or FAIL,
and the evidence behind it.

[![CI](https://github.com/Lykhoyda/QaReN/actions/workflows/ci.yml/badge.svg)](https://github.com/Lykhoyda/QaReN/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-qaren--agent.vercel.app-blue)](https://qaren-agent.vercel.app/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![X](https://img.shields.io/badge/X-%40qaren__agent-black?logo=x)](https://x.com/qaren_agent)

Types, lint and unit tests do not show that a screen appears or that a flow finishes. A
coding agent can tap through the app, but that alone does not settle which cases to try,
and the agent is grading its own change. QaReN is the QA engineer on your agent's team:
ask your agent to QA a change, and it scopes the cases, writes plans, has QaReN run them
in the real app and reports what was covered.

- **A verdict, not a summary.** Every run ends in PASS, FAIL or a refusal with a typed
  reason and the next action, as JSON for your agent and an exit code for your scripts.
- **Evidence you can open.** Each run keeps a step-by-step ledger and a readable report.
  On a pull request, `qaren pr` tries to record the screen.
  `qaren check` records the screen only if you pass `--record`.
  Runtime inputs can withhold recording.
  Android recording needs API 34 or newer.
  `qaren check --installed-app` makes no recording.
  When you ask, `qaren publish` posts the result as a pull request comment.
  It attaches the video only if the file is available and the video policy allows it.
- **It tests what you changed.** By default, QaReN builds your working tree or a pull request's
  head, and a change to the code during the walk can never pass. To check the build already on
  an iOS simulator, see [Test an installed release build](packages/qaren-cli/README.md#test-an-installed-release-build).
- **Faster on every run.** Eligible passing blocks are saved and replayed next time by
  the exact elements they used.

Read the [docs](https://qaren-agent.vercel.app/), or [set it up](#set-up-qaren) in your
agent. Follow updates on [X](https://x.com/qaren_agent).

If QaReN saves you time, a star helps other React Native developers find it.

## How it works

QaReN is a QA harness for your coding agent: a staged QA process, a project profile and a
verdict. Your agent runs the process. The `qaren` command-line tool drives the device and
decides PASS, FAIL or a typed refusal. Each stage hands something you can read to the
next:

| Stage | What happens | What you get |
| --- | --- | --- |
| **Discover** | Drafts the project profile and tour plans from your app's source, for you to review. Optional. | `.qaren/QA.md` and tour plans |
| **Scope** | Settles what to test and ranks the cases of a feature or change by harm. | Case charter |
| **Plan** | Reuses saved plans and drafts the missing journeys. | Markdown plans |
| **Run** | `qaren check` or `qaren pr` walks a plan in the real app. | Receipt and evidence |
| **Triage** | Names the supported cause of each non-pass and the next step, or says what is still unknown. | Cause and next step |
| **Report** | Joins the cases to the run evidence and says what was not covered. | QA report |

**The project profile** adapts the process to your app. It is one optional Markdown file,
`.qaren/QA.md`, that holds the journeys worth testing, the names of test inputs, writes
never to run, known screens on the path, edge cases and your lessons. Discover drafts it,
nothing is written until you say yes, and later sessions read it before they plan.
Playbooks in `.qaren/playbooks/` add your own cases and steps. See
[Teach QaReN your app](apps/docs-site/src/content/docs/profile.mdx).

**The QA report** has one row per case with the expected and actual result, the CLI
verdict and the evidence behind it, then lists what is not covered and why. A plan you run
without a charter is labelled plan-only. Nothing in the report is posted; publishing a pull
request run is a separate step you ask for.

Under the hood, QaReN is the `qaren` command-line tool and a plugin that teaches Claude
Code, Codex and Cursor to drive it. `qaren check` borrows a device, walks a plan on the device,
writes evidence at the artifact paths in its receipt and cleans up owned resources. Unless
`--installed-app` is passed, it first builds and installs the app from your working tree and
starts Metro. Failed iOS checks
can keep the reached state for inspection; see the [iOS cleanup contract](packages/qaren-cli/README.md#ios-admission-and-cleanup).
`qaren pr` tests a pull request's head with normal teardown and tries to record the screen; `qaren publish`
comments the result on the pull request and can push saved blocks to its branch. Eligible
passing blocks are saved under `.qaren/actions/` and replayed on later runs.

A plan names what to do and what to check:

```md
## QA

### Skip onboarding

1. Tap "onboarding-skip"
2. Wait for "Welcome" to appear
✓ "Welcome"
```

## See a run

https://github.com/user-attachments/assets/377d31dc-7c06-4a56-97b2-7664352132aa

If the player does not load, [download the clip](https://github.com/user-attachments/assets/377d31dc-7c06-4a56-97b2-7664352132aa) (MP4, 30 s, 0.65 MB).

QaReN recorded this clip when it tested a pull request.

What the clip runs:

- **Plan:** [`examples/readme-demo.plan.md`](examples/readme-demo.plan.md), the reviewed plan the run walked, unchanged.
- **Version and platform:** QaReN 2.3.0 (develop build) on an iOS simulator.
- **Video policy:** `video: strict`.
- **Starting state:** a fresh install that opens on the first onboarding page.
- **Private:** the app's source and the pull request the run tested are not public.

<details>
<summary>Run excerpt: 13 of 13 plan lines passed in 30.2 s</summary>

| Plan line | Outcome | Time (ms) |
| ---: | --- | ---: |
| 19 | PASS | 4,196 |
| 20 | PASS | 433 |
| 21 | PASS | 3,043 |
| 22 | PASS | 415 |
| 23 | PASS | 3,253 |
| 24 | PASS | 682 |
| 25 | PASS | 648 |
| 26 | PASS | 6,460 |
| 27 | PASS | 1,005 |
| 28 | PASS | 1,014 |
| 29 | PASS | 7,236 |
| 30 | PASS | 971 |
| 31 | PASS | 892 |

</details>

## Requirements

- An Apple silicon Mac with full Xcode and an iOS simulator runtime. On x86_64 Linux with glibc 2.35 or newer, QaReN checks Android only and installs from source; see [Run QaReN in Linux CI](apps/docs-site/src/content/docs/linux-ci.mdx).
- Node 24 or newer, with Corepack. If Corepack is missing, `qaren doctor` issues a warning.
- The app's package manager, pnpm or npm, on your `PATH`. See [package managers](packages/qaren-cli/README.md#package-managers) and, for pnpm, [launcher compatibility](packages/qaren-cli/README.md#doctor).
- An Expo app that uses `expo-dev-client`, with its own `pnpm-lock.yaml` or `package-lock.json` beside its `package.json`.
- Claude Code, Codex or Cursor. Other agents are untested.

Android runs also need `ANDROID_HOME` with the Android SDK platform-tools (`adb`), plus a JDK on `PATH`. See the [Android run contract](packages/qaren-cli/README.md#check-a-plan).

QaReN does not work with projects that use only `yarn`, with npm monorepos (an app without its own lockfile), or with bare React Native apps.

Full testing runs on an iOS simulator, an Android emulator, and one USB Android phone. On a physical iPhone, QaReN can run read-only checks of an already-installed app with `qaren check --installed-app --device <UDID> --team <TEAMID>` and `qaren doctor --device <UDID>`. It never installs or terminates the app under test there, and signing needs an Apple team.

## Set up QaReN

Choose an installation option. Guided setup prepares an iOS simulator only.

To run `qaren check` on an Android emulator or one Android phone connected by USB, follow the [Android run contract](packages/qaren-cli/README.md#check-a-plan). For a physical iPhone, follow [On a physical iPhone](packages/qaren-cli/README.md#on-a-physical-iphone).

### Ask your agent to install (recommended)

Open Claude Code, Codex or Cursor in your app and paste this prompt.

```text
Set up QaReN in this app, from the app root, for my current host
(Claude Code, Codex or Cursor).

Check that this is an Apple silicon Mac and an Expo app using
expo-dev-client with its own pnpm-lock.yaml or package-lock.json.
Install missing Node 24 or newer, Corepack and the app's package
manager using user-writable locations. Check that full Xcode
and an iOS simulator runtime are installed and ready. If a prerequisite
needs administrator access, a license agreement or a manual download,
stop and tell me the exact step I need to complete. Do not use sudo.

Install the QaReN plugin for my host using the per-host instructions at
https://github.com/Lykhoyda/QaReN#install-the-plugin-yourself
If the host needs a plugin UI step or a session restart, tell me what to
do and resume setup once the plugin is available.

Run /qaren:setup; if slash commands are unavailable, load and follow the
plugin's setup skill. It owns installing the matching qaren CLI, running
qaren doctor, configuring this app and selecting the iOS simulator.
Follow its source-install fallback only if the release is unavailable.
Use the matching binary path it resolves; preserve any existing qaren
command on PATH and keep the default QaReN home and installer options.

Follow setup through writing .qaren/plans/smoke.md and running the first
smoke check. Read the receipt and report result, run_id and next_action.
If setup or the check stops, report the exact reason and fix; do not
claim success before a passing receipt.
```

### Install the plugin yourself

If the prerequisites above are already installed, use your host's commands:

```sh
# Claude Code
claude plugin marketplace add Lykhoyda/QaReN
claude plugin install qaren@qaren
# Codex
codex plugin marketplace add Lykhoyda/QaReN
codex plugin add qaren@qaren
# Cursor: add the marketplace, then install qaren from /plugin > Marketplace in
# cursor-agent, or from Customize > Plugins in the editor
cursor-agent plugin marketplace add https://github.com/Lykhoyda/QaReN
```

Then, from your app's root, run `/qaren:setup` (in Codex or Cursor, ask it to set up
QaReN). Setup
installs the `qaren` CLI when the matching GitHub release asset is available,
verifying the tarball against the plugin's
[runner manifest](packages/qaren-plugin/runner-manifest.json), runs
`qaren doctor`, writes `.qaren/config.yaml` and a smoke plan, picks a simulator and runs
the first check. The [setup skill](packages/qaren-plugin/skills/setup/SKILL.md) owns
the details. If the installed plugin has no QaReN tarball yet, use the
[source installation](#install-from-source) below.

### Install the CLI from a release tag

The skills-only Claude Plugin Directory bundle ships no installer script, so install the `qaren` CLI in your terminal. One command installs the latest release for your user, without a clone or the full plugin:

```sh
curl -fsSL https://github.com/Lykhoyda/QaReN/releases/latest/download/install.sh | bash
```

It runs on Apple silicon Macs and on x86_64 Linux with glibc 2.35 or newer, each with Node 24 or newer and as a regular user. Releases do not carry a Linux build yet, so on Linux it stops and names the source install. Releases up to and including 2.7.0 have no `install.sh`; use [the clone below](#releases-up-to-270) for those.

- **One exact release**, for CI or to match the plugin's version: `https://github.com/Lykhoyda/QaReN/releases/download/v<version>/install.sh`. In CI, run `set -o pipefail` first, because a failed download otherwise exits 0.
- **Read it first:** download the file, read it, then run `bash install.sh`. Installer options go after `bash -s --` when piping, such as `--link` to link `~/.local/bin/qaren`; a file there that is not a QaReN link is kept.
- **What is verified:** the script holds the SHA-256 and byte length of its release's download and installs nothing that differs. The script itself is vouched for only by GitHub over HTTPS.
- **Confirm** with `qaren --version`. **Update** by running the same command again. An older version's folder stays, and `qaren doctor` names the command that deletes it.
- **Remove** with these two lines, which act on the QaReN home in `QAREN_HOME`, else `~/.qaren`. The first removes only links into that home, so another program's or another home's `qaren` stays. The second deletes every version installed there, source builds included, and keeps run records:

```sh
h=${QAREN_HOME:-$HOME/.qaren} rt=; [[ $h == /?* ]] && rt=$(cd -P "$h/runtime" && pwd -P); [ -n "$rt" ] && for l in "$HOME/.local/bin/qaren" ''; do hash -r; l=${l:-$(command -v qaren)}; case "$(readlink "$l")" in "$rt"/*) rm "$l" ;; esac; done
[ -n "$rt" ] && rm -r "$h/runtime"
```

Neither line removes anything when `QAREN_HOME` is not an absolute path or its `runtime` is not a folder. If `runtime` is itself a link to other storage, the second line removes only that link.

The files land under `~/.qaren/runtime/<version>/` and `qaren` is linked onto `PATH`. See the [installation contract](packages/qaren-cli/README.md#plugin-runtime-installation) for PATH linking and existing-command protection.

#### Releases up to 2.7.0

On an Apple silicon Mac, clone the release's tag. Replace `<version>` with the plugin version (for example `2.5.1`):

```sh
d=$(mktemp -d) &&
  git clone --depth 1 --branch v<version> https://github.com/Lykhoyda/QaReN.git "$d/QaReN" &&
  bash "$d/QaReN/packages/qaren-plugin/scripts/ensure-qaren.sh" --install &&
  rm -rf "$d"
```

The installer verifies the download against the tag's `runner-manifest.json` in the same way, and the last line removes the temporary clone.

### Install from source

To run an unreleased build, install from a checkout's root (needs Rust/Cargo as well):

```sh
bash scripts/install-qaren-from-source.sh
```

The build is versioned `<plugin version>-dev.<commit>`, so it installs beside a released
`qaren` instead of replacing it, builds its runners from source and never relinks a
release's `qaren` with the default installer options. Use the binary path the installer
prints and keep the default QaReN home; see [release and source builds side by side](packages/qaren-cli/README.md#release-and-source-builds-side-by-side).

Load that checkout's plugin with
`claude --plugin-dir /absolute/path/to/checkout/packages/qaren-plugin`. The
[installation contract](packages/qaren-cli/README.md#plugin-runtime-installation) covers
PATH linking and existing-command protection.

## Ask your agent

Once setup has passed, ask your agent in plain words:

- "QA this feature": it ranks the cases by risk, reuses saved plans and drafts temporary
  ones for the journeys they lack, runs them on your working tree and reports what the
  evidence covers.
- "QA PR #12": it runs the plan at the pull request's head, and posts the result to the
  pull request only when you ask, after you confirm the plan and recording may be posted.
- "Follow the run": it follows the latest run live.
- "Report a QaReN bug": it drafts a sanitized GitHub issue about QaReN, shows it in full,
  and files it only after you confirm.

What comes back: a verdict (PASS, FAIL, or a refusal that says what to fix); a run report
with one line per step and screenshots when available; for feature QA, a local QA report
with one row per case and what is not covered; on a pull request you ask to publish, a
comment with the verdict, the tested commit, the plan lines and the video when it can be
published.

The `using-qaren` skill takes a request through the [stages above](#how-it-works). The
optional `discover` skill drafts the project profile.

## Keep it working

Ask your agent to run QaReN's doctor and to update QaReN; the commands are in the reference below.

To update a released install, update the plugin in your host (in Claude Code,
`claude plugin marketplace update qaren` then `claude plugin update qaren@qaren`). Claude
Code's next session prints the command that installs the matching `qaren`; running setup
again installs it too. Outside a marked source install, `qaren update` lists the commands for each host.

<a id="prebuilt-runners"></a>

**Prebuilt iOS runner:** QaReN accepts only artifacts for its exact runtime version,
including the prerelease suffix, downloaded from that version's release tag and matching the
manifest's SHA-256. A matching manifest that names another release's archive refuses with
`RUNNER_VERSION_MISMATCH`. Legacy 1.x release versions always select the shipped source, so an
unreleased QaReN build that still reports a 1.x version cannot download or reuse a published 1.x
runner. A manifest for another version, offline downloads, checksum failures and checkouts
without a runner manifest fall back to building locally. Force local builds with `RN_RUNNER_BUILD=local`.

When an iOS runner launched from a prebuilt lacks required capabilities or commands,
startup attempts to persist a `stale` marker under
`runtime/runners/<plugin-version>/ios/` in the [QaReN home](packages/qaren-cli/README.md#release-and-source-builds-side-by-side) before checking the one-rebuild-per-version
budget. With that marker present, later starts select the local runner without reusing or
downloading that version's prebuilt, including after a process restart; cached products
remain intact and other versions are unaffected. A spent rebuild budget still refuses
the current start. Authority mismatches and stale local runners do not mark the prebuilt.
If the marker cannot be written, the rebuild budget still applies, but persistent
rejection is not guaranteed.

## The `qaren` CLI (reference)

```sh
qaren check --plan-file plan.md --json      # check the working tree
qaren check --mock-scenario <name> --plan-file plan.md --json   # start the app in one of its own mock scenarios
qaren check --installed-app --plan-file plan.md --json   # test the build already installed
qaren check --dry-run --plan-file plan.md --json                   # check a plan without a device
qaren check --installed-app --dry-run --plan-file plan.md --json   # the same for an installed build
qaren check --installed-app --navigation-only --plan-file plan.md --json   # only navigate it
qaren watch --latest                        # follow a run from a second terminal
qaren pr <number|url> --plan-file plan.md --json
qaren publish <run-id> --json
```

`qaren publish` needs an authenticated `gh`. Read
[Test a pull request](packages/qaren-cli/README.md#test-a-pull-request) before running
it: it comments on the pull request, can update its description when opted in, can push saved
blocks to its branch and can remove the `needs-qa` label, and its redaction does not make
private material safe to post.

Run `qaren doctor` to diagnose the host, the install and rn-dev-agent 1.x leftovers; see
[Doctor](packages/qaren-cli/README.md#doctor). A source
install updates with `qaren update` from the root of the clone you installed from, which fast-forwards,
rebuilds and reinstalls, and refuses a checkout with local changes. When the commit is
already installed it skips the build; `qaren update --force` rebuilds it. It builds only in a clone
[marked as a source install](packages/qaren-cli/README.md#update).

The [CLI guide](packages/qaren-cli/README.md) covers
[plans and receipts](packages/qaren-cli/README.md#check-a-plan),
[saved blocks](packages/qaren-cli/README.md#saved-blocks),
[pull requests](packages/qaren-cli/README.md#test-a-pull-request) and
[watching a run](packages/qaren-cli/README.md#watch-a-run).

## Upgrading from rn-dev-agent 1.x

QaReN 2.0 replaces the rn-dev-agent 1.x plugin and its MCP server, with no compatibility
layer: it does not read 1.x configuration, caches or learned actions. Remove 1.x first,
then install 2.0 as a new product; follow
[Upgrading from rn-dev-agent 1.x](packages/qaren-cli/README.md#upgrading-from-rn-dev-agent-1x-1014-to-20).
The 1.x source stays on the
[`rn-dev-agent-1.0`](https://github.com/Lykhoyda/QaReN/tree/rn-dev-agent-1.0) branch.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for reporting issues, setting up a checkout,
checking changes and opening a pull request. The [repository guide](AGENTS.md) covers
package ownership; see [SECURITY.md](SECURITY.md) for vulnerabilities.

QaReN is released under the [MIT License](LICENSE).

For screenshot and video privacy modes, defaults and limits, see [Video publication](packages/qaren-cli/README.md#video-publication).
