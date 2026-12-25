---
name: setup
description: "Set up QaReN in this app: install the qaren CLI onto PATH, write .qaren/config.yaml, pick the simulator and run a first smoke check. Use for /qaren:setup, first use in an app, or when qaren is not found."
---

# Set up QaReN

Run these steps in order from the app's root directory. Each step names when to stop; when you stop, tell the user the one reason and the fix.

Before step 1, and before any other command touches `.qaren`, run this check. It prints what each path is, never where a link leads, and stops at the first symbolic link, so nothing is looked up through one:

```sh
for p in .qaren .qaren/config.yaml .qaren/plans .qaren/plans/smoke.md .qaren/plans/sign-in.md; do if [ -L "$p" ]; then echo "$p: symbolic link"; break; elif [ -d "$p" ]; then echo "$p: directory"; elif [ -f "$p" ]; then echo "$p: regular file"; elif [ -e "$p" ]; then echo "$p: other"; else echo "$p: missing"; fi; done
```

`.qaren` and `.qaren/plans` must be `directory` or `missing`, and `.qaren/config.yaml`, `.qaren/plans/smoke.md` and `.qaren/plans/sign-in.md` must be `regular file` or `missing`. For anything else, stop and tell the user which path it is and what it is instead, such as a symbolic link or a file. Never look up or print where a link leads: run no `ls -l`, `readlink` or other command that shows it. `qaren doctor` in step 1 and setup in step 3 read the config, and a link there can bring what a file outside the app holds into this conversation. Setup writes inside these folders, the smoke plan in step 5 and the sign-in plan in step 7 included, and a link at any of these paths can send what it writes outside the app.

QaReN 2.0 needs an Apple silicon Mac with Xcode, Node 24 or newer, the app's package manager (pnpm or npm), and an Expo app that uses `expo-dev-client`. This setup prepares an iOS simulator; for Android (a booted emulator or one USB-connected phone), see the CLI README's [Check a plan](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan).

## 1. CLI

The plugin root is two directories above this skill's base directory. Resolve one absolute qaren path and use it for every later `qaren` command in this session. Read `version` from `<plugin root>/.claude-plugin/plugin.json`; QaReN home is `$QAREN_HOME` (`~/.qaren` when unset):

1. First check whether the plugin root is `packages/qaren-plugin` of a QaReN checkout (two directories up holds `scripts/install-qaren-from-source.sh`). If so, use the checkout build instead of the release installer: get `<commit>` with `git -C <plugin root> rev-parse --short=12 HEAD`, and resolve `<QaReN home>/runtime/<version>-dev.<commit>/bin/qaren`. If its `--version` prints exactly `qaren <version>-dev.<commit>`, use it and continue to doctor. Otherwise offer to run `bash scripts/install-qaren-from-source.sh` from that checkout; it needs Rust (https://rustup.rs) and prints the binary path to use. Stop until that matching build is installed; then continue to doctor.
2. For a packaged plugin, run `bash <plugin root>/scripts/ensure-qaren.sh --print-bin`. If it prints an absolute path ending in `/bin/qaren`, use that plugin-verified binary and continue to doctor.
3. Otherwise run `bash <plugin root>/scripts/ensure-qaren.sh --install`. Use its printed binary path and pass the user any stderr notice about PATH or an existing command. The [CLI installation guide](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#plugin-runtime-installation) owns the verification, PATH-linking and fallback contract.
4. If it refuses because this plugin version carries no qaren tarball, use a matching source install. If `command -v qaren` resolves, through links, under `<QaReN home>/runtime/` and prints `qaren <version>-dev.<commit>`, use that resolved path. Otherwise ask for a checkout of `Lykhoyda/QaReN` matching the plugin's version and offer to run `bash scripts/install-qaren-from-source.sh` there; use the path it prints.
5. Any other refusal: stop and quote the installer's message.

Run `<qaren path> doctor` before setup continues. Stop on a `FAIL` and give its fix, with one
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
in the [host budget](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#host-budget).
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

Use the bundle identifier and the single scheme selected in step 2. If `.qaren/config.yaml` exists, show it next to the detected values and change nothing without the user's consent; if its `appId` or `devClientScheme` differs from the detected values, stop until the user resolves it. Otherwise write exactly:

```yaml
appId: <bundle identifier>
devClientScheme: "<selected scheme>"
```

Read the linked [screenshot and video privacy policy](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#video-publication) and explain its limits. Ask which media policy applies to this checkout. Dev mode uses non-strict rules and is the default when video is absent. Choose video: strict when the app can show real private data. Say that strict does not check ordinary on-screen text, such as a greeting with a name, unless it is listed under privateOnScreen, so a person must watch the clip before sharing it. Write a declaration only after an explicit answer. With no answer, preserve the existing configuration. If the key is absent, say 'No video policy is declared. Dev-mode media rules apply. Set video: strict for strict media withholding.'

If `<qaren path> doctor` named a registry variable in step 1, tell the user that listing it lets the app's npm install and its Expo prebuild read that token, with the install scripts and config plugins they run, and ask whether to list it. With their consent, add `registryAuthEnv: [<that name>]` to the config, or the name to an existing list: the name only, never its value. Without it, stop: the npm install would be refused. Then run `<qaren path> doctor` again before step 4. Treat a further variable it names the same way, and stop on any other `FAIL` and give its fix.

The keys and their validation are owned by the CLI's [`config.rs`](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/src/config.rs).

If the operator supplies custom registry credential environment names, optionally
add `registryAuthEnv: [PRIVATE_REGISTRY_TOKEN]` using names only, never values.
Keep the default configuration above minimal; obtain names from the operator
rather than reading auth stores to detect them. The list exposes inherited
variables to install/prebuild descendants and withholds their output; follow the
[CLI registry-auth policy](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan), including reserved names and the prewarm-fetch exclusion.

## 4. Device

Read the simulator inventory; never boot, shut down or erase a simulator yourself:

```sh
xcrun simctl list devices booted -j
```

- One booted simulator: pass no device flag.
- None booted: choose the newest available iPhone from `xcrun simctl list devices available -j` and pass `--boot-device --device <udid>`; qaren boots it under its device lease.
- Several booted: ask the user which one, then pass `--device <udid>`.

## 5. Smoke plan

Read the app's launch path in source (its root navigator and any auth gate) and pick one static text the user sees on the screen the app opens on; the `✓` check reads visible text, so never use a `testID` there. Never assume the signed-out screen: when a saved sign-in decides where the app opens, an earlier install's session on that simulator survives this run, so pick a text shown on launch both signed in and signed out, or ask the user which screen the app opens on now. Write `.qaren/plans/smoke.md`, quoted targets only:

```markdown
## QA

### First screen

1. Wait for "<text>" to appear
✓ "<text>"
```

This plan needs no `TYPESAFE_API_KEY`.

## 6. Run

Stop here unless the user has explicitly confirmed they trust this project. The build and Metro can evaluate Expo config even with manual values. If trust is undecided, ask. Without confirmation, do not start the check or ask the user to run it.

The first run builds and installs the app; a cold iOS build needs about 10 GiB free on the home and app volumes (`check` refuses `DISK_BUDGET_EXCEEDED` with less) and can take longer than 10 minutes, and Claude Code stops both foreground and background commands at that limit. Start the check detached from the host, with `sh` staying resident as its parent: qaren cancels a run whose calling process exits, so never background `qaren` itself with `&` or `nohup`.

First create the output directory and note the path it prints as `<dir>`:

```sh
mktemp -d "${TMPDIR:-/tmp}/qaren-setup.XXXXXX"
```

Then start the check; this command returns at once:

```sh
nohup sh -c '<qaren path from step 1> check --plan-file .qaren/plans/smoke.md [device flags from step 4] --json > <dir>/receipt.json 2> <dir>/progress.log; echo $? > <dir>/exit' < /dev/null > /dev/null 2>&1 &
```

Within a minute `<dir>/progress.log` contains `▸ watch live: qaren watch <run-id>`; tell the user they can follow the run live with `qaren watch <run-id>` in their own terminal. If `<dir>/exit` appears first, the check refused before its run started, so go to the receipt, or to `<dir>/progress.log` when the receipt is empty. Otherwise follow the run in short calls that each end well within the host's limit, repeating until `<dir>/exit` exists:

```sh
for i in $(seq 20); do [ -s <dir>/exit ] && break; sleep 5; done; tail -n 3 <dir>/progress.log
```

Stopping a poll never affects the run. If `<dir>/exit` never appears, `<qaren path> status <run-id> --json` reports the run's state and its next action.

Once `<dir>/exit` exists, read `<dir>/receipt.json`; if it is empty, report the exit code and the diagnostic from `<dir>/progress.log` and stop. Otherwise report the receipt's `result`, `run_id` and `next_action`. When `result` is not `pass`, quote `failure.code` and `failure.next_action` verbatim if present and stop. One managed native build runs per Mac at a time by default, so a check can wait for another run's build; private lock namespaces are independent, and `qaren cleanup` of a dead holder, run from that holder's home, affects only that holder's proven resources. When a `pass` receipt's `next_action` is a `qaren cleanup` command, teardown was incomplete: offer to run it. On `pass`, continue to step 7.


## 7. Sign-in (optional)

If the launch path read in step 5 has no auth gate, continue to step 8. Otherwise offer to save a reusable sign-in block; if the user declines, continue to step 8. Start it on the sign-in screen; put any sign-out steps in their own block above it. Use visible labels when the app has no testIDs. If `.qaren/plans/sign-in.md` existed before this session, show it with the offer and replace it only with the user's consent. Write the fixed file `.qaren/plans/sign-in.md` with a `### Sign in` block, using names only:

```markdown
### Sign in

1. Fill "<username field>" with input USERNAME
2. Fill "<password field>" with input PASSWORD
3. Tap "<sign-in button>"
✓ "<signed-in text>"
```

For input echoes and optional echo declarations, follow the [runtime-input hash protections](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#runtime-inputs). Ask the user to export `QAREN_INPUT_USERNAME` and `QAREN_INPUT_PASSWORD` from their password manager in their own shell; keep values out of plans, messages and tool output. Ensure the check inherits that shell's inputs. Use the same app configuration and device flags as step 6; for a label-only app, follow the README's [runtime-input prerequisites](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#runtime-inputs).

Run this plan once using step 6's run-and-wait procedure. Read the receipt's `hints` and stderr: when `LOGIN_BLOCK_CANDIDATE` names a likely login block and prints `loginBlock` and `loginMarker`, ask the user to confirm that block signs in, then show those lines and paste them into `.qaren/config.yaml` only with the user's consent, as in step 3. When `LOGIN_MARKER_MISMATCH` appears, confirm with the user that the configured marker is visible only on the sign-in screen, or switch to the printed first selector. When `LOGIN_BLOCK_NO_INPUTS` appears, re-save the block as it says. When `LOGIN_BLOCK_RUN_ONLY` appears, the block exists only in that PR run's evidence: save it with `qaren check` in the main copy before configuring login. If `LOGIN_BLOCK_SIGNS_OUT` appears, split out the sign-out steps and re-save the sign-in block before configuring it. Follow `CORPUS_NOT_SHARED` when working in a linked worktree. If no block was saved, read `blocks_not_saved` and resolve its reason; do not invent a marker or login configuration.

Confirm `<qaren path> doctor` reports the saved login for the selected platform. Every later run needs the configured login block's `QAREN_INPUT_<NAME>` variables. The [worked example](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#reusable-sign-in-example) covers setup, replay and worktrees. Continue to step 8.

## 8. Project profile (optional)

Reach this step only after step 6's smoke check passed and step 7 ended or did not apply. This is setup's last question and it is asked alone. While another question still waits for the user's answer, such as a sign-in block, a media policy or a cleanup, ask only that one and say nothing about the profile; return here once it is answered and its work is done. Then, if `.qaren/QA.md` is absent, offer once to draft a project QA profile with the `discover` skill: it reads the app's source and shows a draft before it writes or runs anything. On yes, run the `discover` skill with the qaren path from step 1. On no, or when the file exists, do not raise it again. QaReN is now set up either way; use `using-qaren` for a feature plan.
