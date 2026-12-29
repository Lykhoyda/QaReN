---
name: setup
description: "Set up QaReN in this app: verify the qaren CLI on PATH, write .qaren/config.yaml, pick the simulator and guide the first literal smoke check. Use for /qaren:setup, first use in an app, or when qaren is not found."
---

# Set up QaReN

Run these steps in order from the app's root directory. Each step names when to stop; when you stop, tell the user the one reason and the fix.

Before step 1, and before any other command touches `.qaren`, run this check. It prints what each path is, never where a link leads, and stops at the first symbolic link, so nothing is looked up through one:

```sh
for p in .qaren .qaren/config.yaml .qaren/plans .qaren/plans/smoke.md .qaren/plans/sign-in.md; do if [ -L "$p" ]; then echo "$p: symbolic link"; break; elif [ -d "$p" ]; then echo "$p: directory"; elif [ -f "$p" ]; then echo "$p: regular file"; elif [ -e "$p" ]; then echo "$p: other"; else echo "$p: missing"; fi; done
```

`.qaren` and `.qaren/plans` must be `directory` or `missing`, and `.qaren/config.yaml`, `.qaren/plans/smoke.md` and `.qaren/plans/sign-in.md` must be `regular file` or `missing`. For anything else, stop and tell the user which path it is and what it is instead, such as a symbolic link or a file. Never look up or print where a link leads: run no `ls -l`, `readlink` or other command that shows it. Setup writes inside these folders, and a link there can send what it writes outside the app.

QaReN 2.0 needs an Apple silicon Mac with Xcode, Node 24 or newer, the app's package manager (pnpm or npm), and an Expo app that uses `expo-dev-client`. This setup prepares an iOS simulator; for Android (a booted emulator or one USB-connected phone), see the CLI README's [Check a plan](https://github.com/Lykhoyda/QaReN/blob/main/packages/qaren-cli/README.md#check-a-plan).

## 1. CLI

This directory plugin ships skills only and carries no installer script. Verify that `qaren` is installed on `PATH`:

```sh
command -v qaren && qaren --version
```

- If `qaren` is found and prints its version, use that binary for every later `qaren` command in this session.
- If `qaren` is not found, stop and ask the user to install the matching `qaren` CLI release in their own terminal by following [Install the CLI from a release tag](https://github.com/Lykhoyda/QaReN#install-the-cli-from-a-release-tag) (matching `version` in `.claude-plugin/plugin.json`), confirm `qaren --version`, and then rerun `/qaren:setup`. Do not download or execute an installer script from this plugin.

Run `qaren doctor` before setup continues. Stop on a `FAIL` and give its fix, with one
exception: when the only `FAIL` is the `npm` line and its fix says to add a variable the app's
`.npmrc` reads to `registryAuthEnv`, show the user that variable's name, never its value, and
continue; step 3 lists it, and setup runs doctor again there.
Present `ios-toolchain-match` warnings before building.
`DEVELOPER_DIR`, `TOOLCHAINS`, `EXPO_USE_PRECOMPILED_MODULES` and
`RCT_USE_PREBUILT_RNCORE` are inherited. Native source/precompiled switches take
effect at pod installation; changing an export does not change existing Pods.
Follow the returned action and obtain approval before regenerating native files.
Present `host-memory`, `host-devices`, `device-helpers`, `simulator-service` and `host-load` warnings
with their next steps before the smoke run; use the conservative lane recommendation
in the [host budget](https://github.com/Lykhoyda/QaReN/blob/main/packages/qaren-cli/README.md#host-budget).
If memory or CPU is constrained, recommend fewer concurrent lanes and closing
unneeded apps. Ask the owner to shut down an affected borrowed device; restarting
CoreSimulatorService stops every simulator on the machine. Setup never performs
either action. A warning permits setup to continue; an unknown probe is not a healthy host.

## 2. App

- `package.json` must list `expo` and `expo-dev-client`, and the app folder must hold its own lockfile: `pnpm-lock.yaml` or `package-lock.json`. Otherwise stop: "QaReN supports Expo dev-client apps with a pnpm or npm lockfile in the app folder."
- If `node_modules` is absent and the app has a `pnpm-lock.yaml`, ask before running `pnpm install --frozen-lockfile`, which refuses to change the lockfile. Defer installation until the user confirms they trust the project.
- For an npm app, run no `npm ci` or `npm install` yourself: the first run in step 6 installs with `npm ci`, only after it has checked that `registryAuthEnv` lists each variable the app's `.npmrc` reads registry auth from, and while no other QaReN run installs the same app. If that run refuses with `REGISTRY_AUTH_NOT_LISTED`, show the user the variable it names and list it only with the consent step 3 asks for.
- For static config, read `app.config.json` first. Use `app.json` only if `app.config.json` is absent. Stop if the selected file is a symbolic link. Parse it as JSON; never execute it.
- If `app.config.ts`, `app.config.js`, `app.config.mjs`, or `app.config.cjs` exists, the static values are not final. Run `pnpm exec expo config --type public --json` only after the user explicitly confirms they trust this project. For an npm app run the app's installed Expo CLI instead: `node node_modules/expo/bin/cli config --type public --json`. Parse the resolved JSON (status lines may precede it). Without trust, when an npm app has no installed Expo CLI yet, or if resolution fails, use manual input instead of the static values.
- In either JSON document, use the `expo` object when present, otherwise the root object. Set `appId` from `ios.bundleIdentifier`. Select one registered string for `devClientScheme`:
  - Use `scheme` when it is a string. When it is a list, use `exp+` plus `slug` if that entry is present; otherwise ask which entry to use.
  - If `scheme` is absent, use `exp+` plus `slug` only when `slug` is known and `expo-dev-client` has not disabled scheme generation with `addGeneratedScheme: false`.
- For manual input or missing values, ask only for the iOS bundle identifier or registered dev-client scheme you still need. Do not invent values. Supplying them does not grant project trust.

## 3. Config

Use the bundle identifier and the single scheme selected in step 2. If `.qaren/config.yaml` exists, show it next to the detected values and change nothing without the user's consent; if its `appId` or `devClientScheme` differs from the detected values, stop until the user resolves it. Otherwise write the fixed file `.qaren/config.yaml` with:

```yaml
appId: <bundle identifier>
devClientScheme: "<selected scheme>"
```

Read the linked [screenshot and video privacy policy](https://github.com/Lykhoyda/QaReN/blob/main/packages/qaren-cli/README.md#video-publication) and explain its limits. Ask which media policy applies to this checkout. Dev mode uses non-strict rules and is the default when video is absent. Choose `video: strict` when the app can show real private data. Say that strict does not check ordinary on-screen text, such as a greeting with a name, unless it is listed under `privateOnScreen`, so a person must watch the clip before sharing it. Write a declaration only after an explicit answer. With no answer, preserve the existing configuration. If the key is absent, say 'No video policy is declared. Dev-mode media rules apply. Set video: strict for strict media withholding.'

If `qaren doctor` named a registry variable in step 1, tell the user that listing it lets the app's npm install and its Expo prebuild read that token, with the install scripts and config plugins they run, and ask whether to list it. With their consent, add `registryAuthEnv: [<that name>]` to the config, or the name to an existing list: the name only, never its value. Without it, stop: the npm install would be refused. Then run `qaren doctor` again before step 4. Treat a further variable it names the same way, and stop on any other `FAIL` and give its fix.

The keys and their validation are owned by the CLI's [`config.rs`](https://github.com/Lykhoyda/QaReN/blob/main/packages/qaren-cli/src/config.rs). Keep `.qaren/config.yaml` minimal and never read local credential stores or write secrets into the file.

## 4. Device

Read the simulator inventory; never boot, shut down or erase a simulator yourself:

```sh
xcrun simctl list devices booted -j
```

- One booted simulator: pass no device flag.
- None booted: choose the newest available iPhone from `xcrun simctl list devices available -j` and pass `--boot-device --device '<udid>'`; `qaren` boots it under its device lease.
- Several booted: ask the user which one, then pass `--device '<udid>'`.

## 5. Smoke plan

Read the app's launch path in source (its root navigator and any auth gate) and pick one static text the user sees on the screen the app opens on; the `✓` check reads visible text, so never use a `testID` there. Never assume the signed-out screen: when a saved sign-in decides where the app opens, an earlier install's session on that simulator survives this run, so pick a text shown on launch both signed in and signed out, or ask the user which screen the app opens on now. Write the fixed file `.qaren/plans/smoke.md`, quoted targets only:

```markdown
## QA

### First screen

1. Wait for "<text>" to appear
✓ "<text>"
```

This literal-only plan needs no API key.

## 6. Run

Stop here unless the user has explicitly confirmed they trust this project. The build and Metro can evaluate Expo config even with manual values. If trust is undecided, ask. Without confirmation, do not start the check or ask the user to run it.

The first run builds and installs the app; a cold iOS build needs about 10 GiB free on the home and app volumes (`check` refuses `DISK_BUDGET_EXCEEDED` with less) and can take longer than Claude Code's 10-minute command limit. Because `qaren` ends a run as `RUN_CANCELLED` when its calling process exits, do not start the cold first build in a host tool command.

Instead, ask the user up front to run this exact command from the app root in their own terminal (with any device flags from step 4 filled in):

```sh
qaren check --plan-file .qaren/plans/smoke.md --json
```

Tell the user they can follow live progress in another terminal with `qaren watch --latest`, and ask them to reply with the printed JSON receipt or `run_id`. Once they share the `run_id`, you can also read the run's state and next action with:

```sh
qaren status '<run-id>' --json
```

Report the receipt's `result`, `run_id` and `next_action`. When `result` is not `pass`, quote `failure.code` and `failure.next_action` verbatim if present and stop. One managed native build runs per Mac at a time by default, so a check can wait for another run's build; private lock namespaces are independent, and `qaren cleanup` of a dead holder, run from that holder's home, affects only that holder's proven resources. When a `pass` receipt's `next_action` is a `qaren cleanup` command, teardown was incomplete: offer to run it. On `pass`, continue to step 7.

## 7. Sign-in (optional)

If the launch path read in step 5 has no auth gate, continue to step 8. Otherwise offer to save a reusable sign-in block; if the user declines, continue to step 8. Start it on the sign-in screen; put any sign-out steps in their own block above it. Use visible labels when the app has no testIDs. If `.qaren/plans/sign-in.md` existed before this session, show it with the offer and replace it only with the user's consent. Write the fixed file `.qaren/plans/sign-in.md` using named inputs only:

```markdown
## QA

### Sign in

1. Fill "<username field>" with input USERNAME
2. Fill "<password field>" with input PASSWORD
3. Tap "<sign-in button>"
✓ "<signed-in text>"
```

For input echoes and optional echo declarations, follow the [runtime-input hash protections](https://github.com/Lykhoyda/QaReN/blob/main/packages/qaren-cli/README.md#runtime-inputs). Ask the user to supply non-production test account values for `QAREN_INPUT_USERNAME` and `QAREN_INPUT_PASSWORD` in their own shell; never read local credential files, ask for, print or write any value in plans, messages or tool output. Ensure the check inherits that shell's inputs by asking the user to run this command from that same terminal (with step 4's device flags):

```sh
qaren check --plan-file .qaren/plans/sign-in.md --json
```

For a label-only app, follow the README's [runtime-input prerequisites](https://github.com/Lykhoyda/QaReN/blob/main/packages/qaren-cli/README.md#runtime-inputs). Read the receipt's `hints` and stderr (or inspect via `qaren status '<run-id>' --json`): when `LOGIN_BLOCK_CANDIDATE` names a likely login block and prints `loginBlock` and `loginMarker`, ask the user to confirm that block signs in, then show those lines and paste them into `.qaren/config.yaml` only with the user's consent, as in step 3. When `LOGIN_MARKER_MISMATCH` appears, confirm with the user that the configured marker is visible only on the sign-in screen, or switch to the printed first selector. When `LOGIN_BLOCK_NO_INPUTS` appears, re-save the block as it says. When `LOGIN_BLOCK_RUN_ONLY` appears, the block exists only in that run's evidence: save it with `qaren check` in the main copy before configuring login. If `LOGIN_BLOCK_SIGNS_OUT` appears, split out the sign-out steps and re-save the sign-in block before configuring it. Follow `CORPUS_NOT_SHARED` when working in a linked worktree. If no block was saved, read `blocks_not_saved` and resolve its reason; do not invent a marker or login configuration.

Confirm `qaren doctor` reports the saved login for the selected platform. Every later run needs the configured login block's `QAREN_INPUT_<NAME>` test values in the user's shell. The [worked example](https://github.com/Lykhoyda/QaReN/blob/main/packages/qaren-cli/README.md#reusable-sign-in-example) covers setup, replay and worktrees. Continue to step 8.

## 8. Project profile (optional)

Reach this step only after step 6's smoke check passed and step 7 ended or did not apply. This is setup's last question and it is asked alone. While another question still waits for the user's answer, such as a sign-in block, a media policy or a cleanup, ask only that one and say nothing about the profile; return here once it is answered and its work is done. Then, if `.qaren/QA.md` is absent, offer once to draft a project QA profile with the `discover` skill: it reads the app's source and shows a draft before it writes or runs anything. On yes, run the `discover` skill. On no, or when the file exists, do not raise it again. QaReN is now set up either way; use `using-qaren` for a feature plan.
