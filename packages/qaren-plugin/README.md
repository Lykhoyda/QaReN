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

## Reproduce a review finding

Give your agent a review comment, its pull request and the fix commit. The agent writes
one plan that checks the correct behavior, runs it at the commit the comment was made on
and again at the fix, each in its own worktree, and compares the two:

| Before | After | What it means |
|---|---|---|
| FAIL at the planned check | PASS | Reproduced, and fixed for this case |
| FAIL at the planned check | FAIL at the same check | Reproduced, and still there |
| PASS | any | Not reproduced; you keep the plan |
| REFUSED, or a FAIL somewhere else | any | Undetermined, with the reason |

For example, a reviewer says the Home screen of the public Test App shows the wrong
subtitle. The plan checks the right one, so it fails on line 12 before the fix and
passes after it:

```markdown
# Home subtitle review

Start on onboarding after a fresh install.

## QA

### Paired review Home subtitle

1. Tap "onboarding-skip"
2. Tap "onboarding-done"
3. Wait for "Welcome" to appear
✓ "Your sample tasks at a glance"
```

- **What it needs.** A review comment on a line of code records its original commit. For
  any other finding, give the full commit ID. After a force-push the pull request may no
  longer hold that commit; the agent then stops and offers other ways to plan.
- **What it costs.** Two checks, one after the other, on one simulator. The first can
  include a full native build; the second reuses that build when the native inputs are
  the same. This example reinstalls the app, so the agent asks before it removes the
  app's data. Both sides use your reviewed config, including its video policy.
- **Clips.** Each check records a clip when your video policy allows it. The clips stay
  on your Mac, and nothing is posted. A withheld or missing clip is reported with its
  reason.
- **Cut-off or covered text.** A text check can pass on it, so the agent judges the
  screenshots and clips for such a finding instead of the PASS alone.
- **Made-up server answers.** An `Answer` line can give the app a response from a file, when
  the same file is committed in the app's `.qaren/fixtures/` at both commits. Such a check
  keeps no pictures or clip and withholds the screen's text. A failure counts only when an
  earlier passed line proves the right screen and the failed check's own sentence shows the
  problem. The agent does not run it for a finding that sentence cannot show, such as one
  only a picture can show.
- **What it cannot show yet.** A request that reaches the server and fails afterwards, and a
  second tap before the screen settles when no request can be delayed to hold that moment
  open. The agent names the gap instead of running something else. Slow, failed and
  answered requests need an iOS simulator development build.
- **Afterwards.** The agent offers the plan for regression runs and a short lesson for
  your project profile. You decide on both.

The [`using-qaren` skill](skills/using-qaren/SKILL.md#reproduce-a-review-finding) has the
full procedure. The skills-only packages do not include it.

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
- **Installation without the plugin.** You can instead run a release's `install.sh`
  yourself. `curl` downloads it from the same releases URL over HTTPS, and it
  installs the tarball it names with the same installer and checks. Only GitHub
  over HTTPS vouches for the script itself.
- **npm packages.** If Corepack has not downloaded the required pnpm version,
  prerequisite setup needs one network-enabled pnpm bootstrap. Installing your
  app's dependencies with pnpm or npm can also contact the npm registry
  (`https://registry.npmjs.org`) or the package registries configured by your app.
  For an npm app, `qaren check` and `qaren pr` run that install themselves with
  `npm ci`.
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
  known-value masking, and no screen goes to Jev once a secure field shows
  [a value the run did not type](../qaren-cli/README.md#secure-values-the-run-did-not-type).
  Use test data and read the
  [plan and screen-evidence contract](../qaren-cli/README.md#plan-checks-and-screen-evidence)
  and [input-value masking limits](../qaren-cli/README.md#input-value-masking).

Metro-only Expo starts default to `EXPO_OFFLINE=1` to avoid Expo account lookups;
`EXPO_OFFLINE=0` opts into online account features. Fresh Android preparation via
`expo run:android` retains its inherited Expo environment. See
[iOS simulator lifecycle](../qaren-cli/README.md#ios-simulator-lifecycle).

QaReN's `logs/events.jsonl` stream stays local. Its events are never uploaded or
included by `qaren publish`; see the [CLI guide](../qaren-cli/README.md).
