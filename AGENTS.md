# Repository Guide For Agents

This file is for coding agents working in this repository. Keep it current and
practical. Do not paste session memory, issue histories, or one-off debugging
notes here.

## Where the repository is

The repository develops QaReN: a Rust CLI that owns the run and spawns a
TypeScript child that reads the screen. `main` carries QaReN 2.0;
rn-dev-agent 1.x is preserved on `rn-dev-agent-1.0`. See the
[README](README.md) for product usage and migration guidance.

The package cut, literal `qaren check`, Jev seam, Phase 4 blocks, and PR run/publication commands are implemented. For saved-block replay, persistence, recovery and action inspection, read the [saved-block contract](packages/qaren-cli/README.md#saved-blocks); for `qaren pr` and `qaren publish`, the [CLI README](packages/qaren-cli/README.md#test-a-pull-request). Live model and device acceptance are separate from hermetic tests; [Packaging](packages/qaren-cli/README.md#plugin-runtime-installation) is implemented; `qaren listen` is not implemented.

## Repository Map

- Root workspace: Yarn 4 workspace, managed by `package.json` and `yarn.lock`.
  Use `corepack yarn ...` from the repository root. The Rust crate is driven
  with `cargo` directly.
- `packages/qaren-cli/`: Rust CLI, library and binary `qaren`, `publish = false`. `src/run.rs` orchestrates `check`; the prototype debug verbs remain. Device lease root selection follows the [lock-root contract](packages/qaren-cli/README.md#ios-admission-and-cleanup). Run evidence follows the [run storage contract](packages/qaren-cli/README.md#ios-admission-and-cleanup). `check` reclaims a lease whose holder is proven dead by running that run's own cleanup (`commands/cleanup.rs`), except where the [iOS cleanup contract](packages/qaren-cli/README.md#ios-admission-and-cleanup) says otherwise; a live or unprovable holder still refuses `DEVICE_BUSY`. For runner-host ownership and lease retention, follow the [iOS cleanup contract](packages/qaren-cli/README.md#ios-admission-and-cleanup). An external `qaren cleanup` refuses run-owned cleanup without signaling its processes or saving its records while the run records a core, runner driver, device lease or native build lock and its recorded qaren owner is proven alive. A signal or a vanished caller ends the run as `RUN_CANCELLED` after normal teardown (`src/cancel.rs`). `src/exec/log.rs` owns redaction before durable subprocess logging, including detached debug runs. `observe/` is the Observe SPA (Vite); `target/` and `observe/dist/` are ignored.
- `packages/qaren-core/`: TypeScript screen child, entered through `src/qa/walk.ts`. The `qa/` module owns parsing, judgments, screen projections, walking and the ledger, using the kept handlers, CDP helpers, native runners and learned-action domain. `corepack yarn build:core` generates uncommitted `dist/`; entries run as `node packages/qaren-core/dist/<entry>.js`. The package is private; `scripts/build-qaren-tarball.ts` bundles its spawned entries into the CLI tarball.
- `packages/qaren-station/`: private TypeScript service, run by Node without a build, that turns the `needs-qa` label into `qaren pr` and `qaren publish` on an unattended Mac. It is a client of the CLI and owns only requests, jobs, attempts and order; see its [README](packages/qaren-station/README.md). Not part of the released package.
- `packages/qaren-plugin/`: the multi-host plugin package. Claude, Cursor and Codex
  manifests (`.claude-plugin/`, `.cursor-plugin/`, `.codex-plugin/`), a
  SessionStart-only `hooks/hooks.json`, and `skills/`. `setup` (`/qaren:setup`),
  `using-qaren` routes feature QA through `scope`, `plan`, `triage` and
  `report`; `discover` and `feedback` are separate routes. Its `package.json`
  is the version source for changesets and `qaren` is the only released package.
- `plugins/qaren-directory/`: slim skills-only Claude Plugin Directory bundle for literal-only local checks (no hooks, no scripts, no `userConfig`, `.claude-plugin/icon.png`), kept in version sync with `packages/qaren-plugin/package.json` by `scripts/sync-versions.sh` and `scripts/sync-plugin-manifest.mjs`, and pinned by `scripts/test/plugin-skills.test.ts` and `scripts/test/directory-plugin.test.ts`.
- `plugins/qaren-codex/`: skills-only desktop package for the OpenAI plugin directory shared by ChatGPT and Codex. Root `plugin.json` uses the Agent Plugins schema and sets `extensions.com.openai.requires_local_executor`. No MCP server and no hooks. `skills/` is a byte copy of `plugins/qaren-directory/skills/` and stays unedited. Version follows `packages/qaren-plugin/package.json` through the same sync scripts. Pinned by `scripts/test/codex-plugin.test.ts`.
- `packages/qaren-ios-runner/` (package `qaren-ios-runner`) and
  `packages/qaren-android-runner/` (package `qaren-android-runner`): native
  runner sources.
- `apps/docs-site/` (package `qaren-docs`): standalone Bun documentation site, outside the Yarn workspace.
- Engineering processes, audits and research live in the workspace
  [`docs/`](https://github.com/Lykhoyda/qaren-workspace/tree/main/docs/). Approved
  architecture plans, story records and ADRs live in
  [`qaren-factory/architect`](https://github.com/Lykhoyda/qaren-factory/tree/main/architect)
  (requires repository access). Link to the owning repository instead of copying;
  never add a top-level `docs/` tree here.

## Editing Rules

- Use first-party framing in code, docs, comments, tests, changesets, issue/PR
  descriptions, review replies, and shipped artifacts: never name, quote, link
  to, cite, or present behavior as copied from competing repositories or
  implementation approaches.
- Outside the [locked design mirror](packages/qaren-design/README.md), new
  source and test code must be TypeScript (`.ts`/`.tsx`) or Rust. The
  grandfathered `.js`/`.mjs` files are listed in
  `scripts/js-migration-baseline.txt`; do not grow that baseline casually.
  Native runner code under `packages/qaren-ios-runner` (Swift) and
  `packages/qaren-android-runner` (Kotlin) is outside this rule, and so is
  the one Gradle init script `packages/qaren-cli/src/adapters/native_cap.gradle.in`,
  because Gradle reads init scripts only in Groovy or Kotlin.
- In `packages/qaren-core` the names are final and have no alias: `QAREN_*`
  for every new environment variable, `.qaren/` in the app repository (`.qaren/actions` is
  the action corpus, a real directory or a Git-proven direct link that Git does not track, to the same
  app-relative corpus in this repository's main copy, which a `qaren pr` run never follows
  in its own worktree; other corpus symlinks and per-file symlinks are refused by `src/domain/action-store.ts`), the [QaReN home contract](packages/qaren-cli/README.md#release-and-source-builds-side-by-side) for the
  installed runtime and per-user state, `__QAREN` for the
  injected global. Do not reintroduce an old name there or add a shim for one.
  `RN_*` names the core passes to the native runners are their launch protocol.
  The old name remains on purpose in the codesign
  identifier of the committed darwin process-birth helper until CI rebuilds it.
- Do not commit generated artifacts: `packages/qaren-core/dist/`,
  `packages/qaren-cli/target/`, `packages/qaren-cli/observe/dist/`, simulator
  screenshots, temporary logs, or proof captures.
- Do not add or restore `BUGS.md`. Bugs are tracked in GitHub Issues; QaReN
  migration work is tracked in Linear.
- The SessionStart hook must never download. It reminds the host to load
  `qaren:using-qaren` before running a selected plan once. For runtime verification,
  `hooks/hooks.json` runs `scripts/ensure-qaren.sh --print-bin`, which always exits 0;
  its output contract is documented in the script header. `maestro-runner-pin`
  no longer has an `install` subcommand.
- Do not create compatibility symlinks or shims for removed paths and names.
- The injected helper program (`src/runtime/legacy.program.txt` plus the
  typed ES2015 fragment rooted at `src/runtime/index.ts`, spliced into
  `src/injected-helpers.bundle.ts` by `node scripts/build-injected-helpers.ts`;
  CI runs it with `--check`) and the
  scripts left in `src/injected-helpers.ts` are evaluated via CDP inside an
  already-bundled Metro/Hermes runtime: `require('<package-name>')` throws
  there. Prove "is X bundled?" with Metro's dev registry
  (`globalThis.__r.getModules()`, per-module `verboseName`) or fiber/render
  evidence, bounded and fail-closed.

## Product reliability

- QaReN must reach the app and give a verdict about the app. Failures along the
  way that are not caused by the app's behavior or the plan belong to QaReN.
- Prevent in preflight, recover automatically within bounds on owned resources,
  or refuse early with the real cause and a next step. Always account for cleanup.
- Read [QaReN reliability](.agents/skills/qaren-reliability/SKILL.md) for product
  rules and [QaReN device runs](.agents/skills/qaren-device-run/SKILL.md) for refusals and cleanup.

## Architecture Rules

- All nontrivial code architecture must follow Domain-Driven Design. Define
  explicit domain language and bounded contexts before implementation.
- Domain models own domain invariants and lifecycle transitions. Application
  layers orchestrate use cases; infrastructure, handlers, runners, transports,
  UI, and platform modules implement adapters, with dependencies directed
  inward toward the domain.
- Adapters, handlers, runners, transports, and UI or platform modules must not
  become competing owners of domain policy or authority. Trivial mechanical
  code does not need new layers or types, but it must reuse established domain
  boundaries and must not bypass or duplicate them.
- The CLI owns the run, the device lease and Metro; the core child owns the
  screen. The wire between them is one JSON object per line, and the result
  line must agree with the exit code (0 PASS, 1 FAIL, 4 typed refusal).

## Where To Make Changes

- Core screen layer: edit `packages/qaren-core/src/`, then
  `corepack yarn build:core`. Unit tests import `dist/`; the package's test
  scripts rebuild it automatically before running them.
- CLI: edit `packages/qaren-cli/src/`, then
  `cargo test --manifest-path packages/qaren-cli/Cargo.toml --locked`.
- Host surface: edit `packages/qaren-plugin/` in place for the multi-host package
  (no generated host copy). Carry edits to `packages/qaren-plugin/skills/` into the
  hand-maintained skills-only copy in `plugins/qaren-directory/skills/`, preserving
  its directory-bundle rules (no hooks, no scripts, no `..` paths, symlink-checked
  fixed write paths, literal-only local checks and no local credential reads).
- Native runners: edit `packages/qaren-ios-runner/` or
  `packages/qaren-android-runner/`.
- Docs site: edit `apps/docs-site/`, then `corepack yarn build:docs`.

Doctrine for the kept handlers, each with one owner:

- Native runner launches require `QAREN_DEVICE_LEASE`; `runners/lease-env.ts` adapts the CLI lease to the runners' internal protocol.
- Jev decisions use `qa/questions.ts` thresholds and `qa/resolve.ts` policy; `qa/jev.ts` owns HTTP only. Keep observed identities and local literal assertions separate from outbound masking in `qa/privacy.ts`; generated masks are never assertion evidence.
- What QaReN may send to an installed app is owned by `qa/interaction-policy.ts` and enforced in `qa/walker.ts` `mutate()`; `PhysicalDeviceGuard.swift` holds the phone's own copy of the rule.
- When changing private QA capture, follow the [capture and privacy contract](packages/qaren-cli/README.md#check-a-plan). `beginQaCapture`/`readQaCapture` use the context-pinned `qa/react-capture.ts` adapter; `qa/private-input.ts` owns native privacy admission, `qa/private-input-limits.ts` bounds React host evidence, and `qa/privacy.ts` owns masking history and sensitive screenshot withholding. Keep raw facts out of public tree envelopes, async result slots and logs.
- Saved actions compile to `rn-flow/1` plans in one place,
  `flow/compile.ts` (`dist/qa/walk.js --compile`). Change semantics
  there, never per action; regenerate the goldens under
  `test/fixtures/rn-flow-1/plans/` with `UPDATE_GOLDEN=1` and review the diff.
- Learned-action compatibility is diagnosed read-only by
  `diagnoseLearnedActions` (`domain/action-engine-compat.ts`), also reachable
  as `node packages/qaren-core/dist/maestro-runner-pin.js diagnose-actions --root <app> [--json]`,
  pinned by `test/unit/action-engine-diagnose.test.ts`.

## Validation Commands

Use the smallest relevant set first, then broaden before pushing. This is the
local set; `ci.yml` is the authority on what `Build & Test` runs.

```bash
corepack yarn format:check
corepack yarn lint
bash scripts/check-typescript-only.sh
bash scripts/sync-versions.sh
corepack yarn build && corepack yarn test
corepack yarn test:integration
corepack yarn workspace qaren-core test:contract
corepack yarn test:station
node scripts/test-tmp-guard.mts -- cargo test --manifest-path packages/qaren-cli/Cargo.toml --locked
bash scripts/check-public-runner-assets.sh
(for t in scripts/test/*.test.sh; do bash "$t" || exit 1; done)
node --test scripts/test/*.test.ts
corepack yarn build:docs
```

The `scripts/test/*.test.ts` line needs the core build above it and, like `build:docs`, the Bun version pinned in `apps/docs-site/package.json` on `PATH`.

Jev unit tests are hermetic. `corepack yarn jev:evals` requires `TYPESAFE_API_KEY` and makes live calls; run it before changing the pinned model. The device-bound `gate:qaren-check` follows the [plan readiness contract](packages/qaren-cli/README.md#check-a-plan) and uninstalls the selected test app through `qaren check --fresh-install` under the CLI's device lease; coordinate external device ownership before running it. It accepts `--plan-file` for the phrase fixture under `packages/qaren-core/test/fixtures/plans/`.

For a shutdown iOS target, explicitly pass `check --boot-device --device <UUID>`; the existing lease and durable record precede strict admission, boot and exact-target readiness readback. Default selection remains booted-only, and cleanup keeps the borrowed simulator. The gate forwards this opt-in with `QAREN_BOOT_DEVICE=1` alongside `QAREN_DEVICE_UDID`.

A physical iPhone is reached only through `check --installed-app --device <iPhone UDID> --team <TEAMID>` and `doctor --device <iPhone UDID>`; follow the [phone contract](packages/qaren-cli/README.md#on-a-physical-iphone). Phone plans are read-only except in [navigation-only mode](packages/qaren-cli/README.md#navigation-only-mode) with listed testIDs, and QaReN never installs, replaces or terminates the app under test there. Hermetic tests script `devicectl` with the fixtures in `packages/qaren-cli/tests/fixtures/devicectl/`; a live phone run signs QaReN's runner with a real team, so coordinate with the phone's owner first.

CLI-owned iOS builds require `devClientScheme`; use the default app-local Expo generic-build route or explicitly configure `ios.build` with an existing workspace and Xcode scheme for older Expo CLIs (see `packages/qaren-cli/README.md`, including native-dependency preparation limits). Both routes verify a finite simulator bundle before exact-device installation. Workspace builds bind route and selection into the native cache and retire run-local outputs only after verified publication and proven build-group shutdown; unknown cleanup retains the build lock and device lease for `qaren cleanup`.

Saved-action and saved-block writes go through the proven-identity action write
lock (`src/domain/atomic-writer.ts`); `qaren check` keeps run evidence in its own
ledger. A shell that cannot execute setuid `/bin/ps` or read
`kern.bootsessionuuid` makes `probeProcessBirth` return `unknown`, so those
writes throw. Run the affected tests from an unsandboxed shell before treating
that as a regression.

Before you start a program you built yourself under `lldb` on a Mac, or attach `lldb` or
`debugserver` to it, sign it with the `com.apple.security.get-task-allow` entitlement. Without it,
and with Developer Mode off (`DevToolsSecurity -status`), macOS asks for a password. On a locked
screen nobody sees that window, and while it stays open it blocks all sampling and every iOS
simulator app launch on that Mac. To recognise the hang, run `sleep 60 & sample $! 1` and allow it
10 seconds. Normally `sample` returns within seconds; during the hang it never does.

Local native iOS checks use the developer-only suite owner, which acquires the same device lease as `qaren check`, proves strict admission, and sets one exact destination with parallel workers disabled:

```bash
corepack yarn build:core
cargo run --manifest-path packages/qaren-cli/Cargo.toml --locked --example native-ios-suite -- run --device <UDID>
corepack yarn test:native:android
```

Suite records and redacted logs live in `native-suites/<run-id>` under the [QaReN home](packages/qaren-cli/README.md#release-and-source-builds-side-by-side). Unknown cleanup retains the lease; use the same example with `recover --run-id <run-id>` after the owner exits, rather than deleting locks. Recovery proves the owned group and exact-simulator runner hosts absent, not global admission, and preserves the original test verdict. Admission's controller classification requires kernel identity plus exact argv; an attested unscoped MCP controller is not itself a device conflict, but the scan cannot exclude uncooperative in-process automation. The wrapper neither shuts down nor deletes the borrowed simulator; re-read its state before subsequent app work. Isolated CI still invokes `corepack yarn test:native:ios` directly.

## Changesets And Versions

- A changeset must land in the same PR as the change it describes
  (`scripts/require-changeset.sh` watches `packages/qaren-core/src`,
  `packages/qaren-cli/src`, `packages/qaren-plugin/{commands,skills,hooks,scripts}`
  and `plugins/qaren-directory/skills`).
  The frontmatter key is `qaren`; `qaren-core`, `qaren-station` and both runners
  are ignored in `.changeset/config.json`.
- `packages/qaren-plugin/package.json` is the version source.
  `corepack yarn version-packages` runs `changeset version`,
  `scripts/sync-plugin-manifest.mjs` and `scripts/sync-versions.sh --fix`,
  which keeps the three manifests, both marketplaces, `Cargo.toml` and the
  `qaren` entry in `Cargo.lock` on that version with a GNU/BSD-portable
  in-place edit and re-checks itself (`scripts/test/sync-versions.test.sh`).
- Docs, tests, CI-only changes, and generated-artifact cleanup do not need a
  changeset unless they alter shippable behavior.

## Branches, CI And Release

- Branch from `develop` and open ordinary pull requests against `develop`, not `main`.
- `main` is protected and its only required check is `Build & Test`
  (`ci.yml`), which now requires `cargo-test` as well. Nothing reaches `main`
  except a PR carrying that check green.
- `ci.yml`, `codeql.yml` and `native-tests.yml` trigger on `main` and
  `develop`; `release.yml` and `deploy-docs.yml` trigger on `main` only, so
  nothing releases or deploys from `develop`.
- `linux-android.yml` (develop pushes, runtime-path pull requests, manual runs of up to ten
  emulator jobs) builds the Linux archive in a pinned `ubuntu:22.04` container and checks the
  Expo compat fixture on a job-owned emulator. It is not a required check.
- On a `main` push, `release.yml` stages and verifies a draft with the exact
  candidate's runner zips, Apple silicon `qaren` tarball, trust root and `install.sh`. Follow
  the [Release workflow](.github/workflows/release.yml) handoff and partial-draft
  recovery. Publication, the Version Packages merge and the `main` → `develop`
  sync merge each need separate manual approval. Do not rerun historical
  Release runs; they use the old automation. On the Version Packages PR,
  `scripts/check-public-runner-assets.sh` checks both the exact tag commit and
  the public bytes. A published release is never rebuilt, clobbered or retagged.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
