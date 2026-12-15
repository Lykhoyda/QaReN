# QaReN plugin

QaReN teaches Claude Code, Codex and Cursor to check React Native changes with the
`qaren` CLI. Ask your agent to QA a feature or a pull request. It scopes the cases
by risk, reuses or drafts Markdown plans, and runs them in your app. The CLI alone
returns PASS, FAIL or a typed refusal. The agent explains non-passes and reports
which cases the run evidence covers. A pull request run includes video when it
can be captured and safely published.

Start with the [installation guide](../../README.md#install-the-plugin-yourself),
then use the [setup skill](skills/setup/SKILL.md) and
[using-qaren skill](skills/using-qaren/SKILL.md). The optional
[discover skill](skills/discover/SKILL.md) drafts a project QA profile from your app's
source and shows it before it writes or runs anything; in an app that is not set up yet, it
asks before it starts setup. Guided setup prepares an iOS simulator
on an Apple silicon Mac. The [CLI command reference](../qaren-cli/README.md#check-a-plan)
covers Android device support and selection.

## Feature QA

[`using-qaren`](skills/using-qaren/SKILL.md) is the entry point. In the same
session, the agent uses [Scope](skills/scope/SKILL.md) to write a case charter,
[Plan](skills/plan/SKILL.md) to select recipes or draft journeys, then runs the
plans through the CLI. [Triage](skills/triage/SKILL.md) diagnoses non-passes
without blind retries. [Report](skills/report/SKILL.md) joins expected and actual
results to the receipts in one coverage table. For example, a receipt can show
that Tasks reopened from Home while leaving app relaunch not covered because the
run did not witness a new process. A selected plan stays within its requested
scope; a receipt without a charter is reported as plan-only. If a supplied receipt
cannot be tied to a known local run, the report labels its claims as unverified.
The receipt alone supplies no verdict, coverage or defect draft. The agent does
not open its links or run its suggested commands. Reports are local; publishing a
pull request run still requires explicit confirmation.

Plan-only requests still go through Plan's final checks. New drafts stay outside
the tested checkout. If only one write is authorized, the agent leaves that action
out of the executable plan and lists it separately as a manual item.

## Network

These are the network calls used by the plugin and CLI on the paths below. This is
not an exhaustive audit of dependency installers, build tools or your app's own
traffic; those depend on your project and toolchain.

- **Installation from GitHub.** The setup skill runs `scripts/ensure-qaren.sh --install`,
  which downloads the matching `qaren` tarball from
  `https://github.com/Lykhoyda/QaReN/releases/download/` over HTTPS using `curl`.
  Before installation, it verifies the archive's SHA-256 and byte length against
  the plugin's [runner manifest](runner-manifest.json). On iOS, `qaren check` and
  `qaren pr` can also download the matching `qaren-ios-runner-<version>-sim.zip`
  from the same releases URL when no valid runner is cached, verifying its
  SHA-256 against the manifest before use. Set `RN_RUNNER_BUILD=local` to build
  the shipped runner source instead. The SessionStart hook runs `--print-bin`
  to verify the installed binary and adds a reminder to load `qaren:using-qaren`
  before running a selected plan once. It never downloads. See the
  [installation contract](../qaren-cli/README.md#plugin-runtime-installation).
- **npm packages.** If Corepack has not downloaded the required pnpm version,
  prerequisite setup needs one network-enabled pnpm bootstrap. Installing your
  app's dependencies with pnpm can also contact the npm registry
  (`https://registry.npmjs.org`) or the package registries configured by your app.
  Dependency and native build downloads depend on your app and toolchain. See
  [Doctor](../qaren-cli/README.md#doctor) for the bootstrap prerequisite.
- **Pull requests and publication on GitHub.** `qaren pr` reads the pull request
  through GitHub and fetches its head from the repository's `origin`, verifying
  that the fetched commit matches the head GitHub reports. GitHub commands use
  `GH_TOKEN`, `GITHUB_TOKEN` or your `gh auth login` credentials. `qaren publish`
  uploads the publishable video and posts the verdict and evidence in a pull
  request comment. When enabled, it can update the pull request description,
  remove the `needs-qa` label and push a saved block to the pull request branch.
  Review the plan, recording and publication policy before publishing. See
  [Test a pull request](../qaren-cli/README.md#test-a-pull-request).
- **Feedback on GitHub.** The [feedback skill](skills/feedback/SKILL.md) drafts a
  sanitized issue locally, shows the complete draft, and files it in
  `Lykhoyda/QaReN` only after you explicitly confirm that draft. The draft never
  carries text from your project profile or a playbook.
- **Optional Jev help at api.typesafe.ai.** Jev calls go to
  `https://api.typesafe.ai/v1/systemone` only with your own `TYPESAFE_API_KEY`, sent
  as a bearer credential. The JSON request contains the pinned model, screen-state
  evidence and the questions needed to interpret the plan. Plans with only quoted
  targets and literal checks need no key; phrase targets and checks require one
  and run a readiness probe. With a key present, interruption recovery may ask Jev
  for a safety veto even on a literal-only plan. Model-facing evidence uses
  known-value masking: an unknown pre-filled secret echoed as ordinary text can
  still reach the judge. Use test data and read the
  [plan and screen-evidence contract](../qaren-cli/README.md#plan-checks-and-screen-evidence)
  and [input-value masking limits](../qaren-cli/README.md#input-value-masking).

Metro-only Expo starts default to `EXPO_OFFLINE=1` to avoid Expo account lookups;
`EXPO_OFFLINE=0` opts into online account features. Fresh Android preparation via
`expo run:android` retains its inherited Expo environment. See
[iOS simulator lifecycle](../qaren-cli/README.md#ios-simulator-lifecycle).

QaReN's `logs/events.jsonl` stream stays local. Its events are never uploaded or
included by `qaren publish`; see the [CLI guide](../qaren-cli/README.md).
