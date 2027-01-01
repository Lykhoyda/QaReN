# QaReN station

The station is a service for a Mac that nobody sits at. When someone adds the
`needs-qa` label to a pull request, it runs [`qaren pr`](../qaren-cli/README.md#test-a-pull-request)
on that pull request and then `qaren publish`, which posts the report with its
video. It calls the CLI and `gh` as a client and owns only requests, jobs, their
attempts and their order; the CLI keeps the run, the simulator, Metro, the
recording and the report.

It is not part of the released `qaren` package. Run it from a checkout.

## What it does

1. GitHub's [webhook](#let-github-call-the-station) tells it about a new label, and it
   asks GitHub for the open pull requests that carry the label. It also asks every 25
   seconds without a call, so a missed call costs no request. A request is a pull request, its
   head commit and the label event, so adding the label again asks for another run.
2. One job runs at a time, oldest label first. Adding the label again while its commit is
   being tested adds no second run. Removing the label or closing the pull request drops a
   job that has not started.
3. The plan is the one [prepared for this pull request](#prepare-a-plan-for-one-pull-request),
   otherwise the default plan.
   Every run starts from a [fresh install](../qaren-cli/README.md#fresh-install), so
   app data that an earlier pull request's run left is gone and a plan begins at the
   app's first launch. The simulator's keychain is not cleared: an app that keeps its
   sign-in there can start signed in.
4. A walked run is published, pass or fail. A run that failed before the app started,
   or a job that used up its two attempts, ends in one short note with the refusal
   code, and the label is removed. The note never repeats text from a receipt.

A run executes the pull request's code on this Mac, so two kinds of code are not run. The pull
request gets one comment that says why, and the label is removed:

- **A pull request from a fork.** Only people who may push to the repository can have code run.
- **A commit that came after the label.** The label counts for the commit it was put on, and
  every later commit needs a new one. The station compares the label with GitHub's own record
  of pushes to the branch, so this also holds for a push while the station was down. A commit
  that the record does not clearly place before the label, such as one from the same second,
  counts as later.

`qaren pr` gets the commit as `--commit` and runs no other one. It refuses a newer one that GitHub
already names before it fetches anything; one pushed right after that lookup can be fetched, but
is never checked out. A push during a run does not stop the run: its commit was asked for and is
reported, and the label is removed. Add the label again to have the newer commit tested.

The label cannot tell which commit a person was looking at: a push just before they add it
counts as asked for.

A commit without the app's sign-in block is still tested and reported. The state
file says `"signInBlock": "missing"`; the CLI then decides about the video by its
[video publication rules](../qaren-cli/README.md#video-publication).

## Set it up

Requirements: what [`qaren pr` needs](../qaren-cli/README.md#test-a-pull-request),
Node 24 or newer, a checkout of the app's repository, a `gh` sign-in that can comment
and edit labels there, and one simulator that nothing else uses. The station shuts
that simulator down after a run that held it was cut off.

> Testing a pull request installs and builds its code as the macOS user the station
> runs as. Use a separate standard user that holds no other sign-ins, and a GitHub
> identity that reaches only this repository.

Give the app config for the station these keys beside the app's own. Keep the file
outside the checkout:

```yaml
keepBlocksLocal: true   # required: publish never pushes to a pull request's branch
```

Then write `station.json`. Every path is absolute:

```json
{
  "repository": "owner/app",
  "app": "/station/app-checkout",
  "qarenConfig": "/station/app.yaml",
  "qaren": "/station/home/runtime/2.7.0/bin/qaren",
  "qarenHome": "/station/home",
  "device": "00000000-0000-4000-8000-000000000001",
  "state": "/station/state",
  "defaultPlan": "/station/default-plan.md"
}
```

| Key | Default | Meaning |
|---|---|---|
| `repository` | required | `owner/name` on github.com. |
| `app` | required | The app's folder in a checkout whose `origin` is that repository. |
| `qarenConfig` | required | The app config passed to `qaren`. |
| `qaren`, `qarenHome` | required | The CLI, and a [`QAREN_HOME`](../qaren-cli/README.md#release-and-source-builds-side-by-side) that only the station uses. Its parent folder must exist. |
| `device` | required | The UUID of the station's own simulator. |
| `machine` | `null` | Your own name for this Mac, such as `mac-1`: 1 to 32 lowercase letters, digits or hyphens, starting with a letter or digit. The report then ends its tested line with `by mac-1`. This computer's host name or user name holds the queue. Without it the report names no machine. |
| `state` | required | Where the station keeps its state, plans and job folders. |
| `defaultPlan` | required | The plan for pull requests without one of their own. Its title, the first `# ` heading, must say `default`, or the station does not start: the report prints the title, so people see that no plan was prepared. |
| `signIn` | `{"kind": "gh"}` | The account `gh auth login` stored for this user. |
| `webhook` | `null` | Where [GitHub's calls](#let-github-call-the-station) arrive: `port`, `path` and `secretFile`. Without it the station only polls. |
| `board` | `null` | The [board](#show-the-board-on-the-tailnet)'s `port`. It must differ from the webhook's. Without it no board is served. |
| `pollSeconds` | `25` | The time from the start of one look at GitHub to the next. With the look itself, a label is noticed within 30 seconds. |
| `minimumFreeGiB` | `20` | Free disk below this holds the queue. |
| `lastResortSeconds` | `14400` | Ends a `qaren` command that outlived all its own deadlines. Keep it above their sum. |
| `stopGraceSeconds` | `900` | How long a run may take to tear itself down. |
| `publishRetrySeconds` | `[30, 120, 300]` | The waits between tries of a publish that failed in transport. |
| `passEnvironment` | `[]` | Names of environment variables its tools may see, such as `SSH_AUTH_SOCK` or a private registry's token. Everything else is withheld. |

```sh
node packages/qaren-station/src/main.ts check --config /station/station.json
node packages/qaren-station/src/main.ts run --config /station/station.json
```

`check` runs the checks that come before each job and prints `ready` or the first
problem. `run` watches until it gets SIGINT or SIGTERM.

Keep it alive with a launchd agent of a logged-in user, because the simulator needs a
session. Two launchd defaults do not fit the station, so set both keys:

```xml
<key>ProgramArguments</key>
<array>
  <string>/opt/homebrew/bin/node</string>
  <string>/station/qaren/packages/qaren-station/src/main.ts</string>
  <string>run</string>
  <string>--config</string>
  <string>/station/station.json</string>
</array>
<key>KeepAlive</key>
<true/>
<!-- launchd's own PATH misses gh, node and the app's package manager. -->
<key>EnvironmentVariables</key>
<dict>
  <key>PATH</key>
  <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
</dict>
<!-- Seconds from SIGTERM to SIGKILL; launchd's default is about 20. A killed station
     counts the run as a used attempt, so leave room for stopGraceSeconds. -->
<key>ExitTimeOut</key>
<integer>1200</integer>
```

Run `check` with that same `PATH` first.

## Prepare a plan for one pull request

Save a [plan](../qaren-cli/README.md#check-a-plan) as `plans/<number>.md` in the state
folder, for example `/station/state/plans/42.md` for pull request 42. No code, setting or
restart is needed.

- The file is copied when a run starts. Save it before the label goes on; a later change
  counts for the next run.
- The report names the plan by its title, its first `# ` heading. Everyone who can read the
  pull request can read it, so keep private values out of it.
- Without such a file the default plan runs. Its title in the report says so, and
  `planSource` in the state file is `default` instead of `staged`.
- The station never writes a plan itself. A plan with only quoted targets and quoted
  checks needs no API key. Any other plan needs `TYPESAFE_API_KEY` in
  `passEnvironment`; without it the job ends in a note with the CLI's refusal code.
- The file stays until someone removes it, so a later label on the same pull request
  runs it again.

## Let GitHub call the station

Polling alone does the whole job. The webhook makes the station look at once.

1. Make a secret that only the station's user can read:

   ```sh
   (umask 077; openssl rand -hex 32 > /station/webhook-secret)
   ```

2. Add this to `station.json` and restart the station. It listens on 127.0.0.1 only:

   ```json
   "webhook": { "port": 8787, "path": "/github", "secretFile": "/station/webhook-secret" }
   ```

3. Publish that one path at a public HTTPS address, with any tunnel or proxy that keeps
   the path and the body unchanged. Publish nothing else of this Mac there. Some tunnels make
   everything that is served on the same port public, so give the webhook a port of its own.
4. In the repository's settings add a webhook with that address, the content type
   `application/json`, the secret, and only the event "Pull requests".

Anyone can call a public address, so a call carries nothing into the station. It must be
a POST to that path, of at most 1 MiB, with GitHub's `X-Hub-Signature-256` for the secret;
anything else is refused. A correct call only makes the station ask GitHub itself, so a
repeated or replayed one starts nothing new. Pull request code runs as the station's user
and could read the secret; it would gain only that. `webhook` in `status` says whether the
station listens, when the last correct call came and what is wrong. A listener that cannot
start is tried again at every poll interval and holds nothing back.

## Show the board on the tailnet

The board is a read-only page that shows what the station is doing. It lists the jobs that are
waiting, planning, running, reporting and finished today, each with its pull request number,
author handle, stage, step count, elapsed time, verdict, plan source and a link to the report or
note. One line above it shows the last look at GitHub, the simulator's state, the QaReN version
and, while the station is paused, why. The page reads the station again a second after each answer.

It shows no pull request title, plan text, screen or step text, screenshot or video, and it has
no control. It answers only the names `127.0.0.1`, `localhost` and Tailscale's `*.ts.net`; any
other name gets 421, so a web page cannot point its own name at the station to read the board,
and neither can another proxy's name. To those names it answers GET and HEAD, and every other
method gets 405.
Step counts come from
`qaren watch <run-id> --json`, of which only the counts and the stage name are kept.

1. Add the port to `station.json` and restart the station. It listens on 127.0.0.1 only:

   ```json
   "board": { "port": 8790 }
   ```

2. Publish it inside the tailnet with [Tailscale Serve](https://tailscale.com/kb/1312/serve),
   on an HTTPS port that Funnel cannot use (it opens only 443, 8443 and 10000). Serve needs
   HTTPS certificates turned on for the tailnet:

   ```sh
   tailscale serve --bg --https=9443 http://127.0.0.1:8790
   tailscale serve status
   ```

3. Open `https://<this Mac's tailnet name>:9443/` from another device on the tailnet. The
   tailnet's access rules decide who may.

Never publish the board with Funnel, and never on the HTTPS port that Funnel uses for the
webhook: Funnel makes everything served on that port public. `tailscale funnel status` lists what
is public. The station refuses a board port equal to the webhook port, and the webhook's
listener answers no board path. To take the board off the tailnet and leave other routes as
they are, remove its port alone and check what is left:

```sh
tailscale serve --bg --https=9443 off
tailscale serve status
```

## When something goes wrong

The station can be killed at any moment and started again. It writes each stage to
disk before it starts it, and a restart continues there:

- A run that was cut off is cleaned up (its simulator is shut down, then
  `qaren cleanup <run-id>`) and tried once more, whatever it was doing. That simulator is
  the one the run was started for, also when `device` names another by now. It is shut down only
  while `qaren status <run-id>` says that this run still holds it (`device_lease_held`). `qaren`
  2.7.0 and older do not say so for a run cut off during its build, whose simulator then stays up.
  A shutdown that fails, or whose answer is lost because the station is killed, is tried three
  times in all. Then the cleanup goes on without it, and the attempt's `shutdown` in `status` says
  what went wrong.
- A run that failed is tried once more only when the app had started. Before that,
  in preparing, building or installing, it ends in a note at once. The same holds
  for a run that `lastResortSeconds` ended. Two attempts are the limit. The station
  saves that the app started in its own state file, as `appStarted`, when it sees it in
  the run's `run.json`. That still counts when `run.json` is lost or damaged later; with
  no sign of a start, the run counts as failed before it.
- Before it posts, it waits for uploads of its predecessor to end and reads the pull
  request again, so nothing is posted twice.
- A publish that failed in transport is tried three more times, and one that ran into
  `lastResortSeconds` once more. After that the job ends in a note, and the app is not
  tested again. A report that is already posted counts as the result.
- GitHub's answer to a look can arrive late. A look that was asked before a job moved on starts no
  job and withdraws none for that pull request; the next look decides.
- After a report, wait until its label is gone before you add it again for another run of the
  same commit. A label that was replaced earlier is a new request only when the station, back
  from a stop or before another try, sees it beside the report. A publish that is already
  under way can take it off.
- A GitHub sign-in that is lost in the middle of a job pauses the station. The job keeps
  its label and uses no attempt. With the sign-in back, a run that had not started starts,
  and a finished one is published once more without testing the app again.
- Some publish refusals are about the finished run itself, so publishing it again cannot
  help: `CANDIDATE_DRIFTED`, `CANDIDATE_UNAVAILABLE`, `OWNERSHIP_UNPROVEN`,
  `RUN_RECORD_INVALID` and `RUN_RECORD_UNAVAILABLE`. The app is tested once more when the
  job has an attempt left, for `OWNERSHIP_UNPROVEN` only after `qaren cleanup` says
  `cleaned`.

It pauses, and takes no new job, when the Mac is not safe to use:

| Cause in `status` | What lifts it |
|---|---|
| `preflight` | Fix what the detail names, such as a lost GitHub sign-in: checked again at every poll. `gh auth status` must pass for every account of this user. |
| `cleanup-unproven` | `qaren cleanup <run-id>` says `cleaned`. The station tries it at every poll; to see what is left, run `qaren cleanup <run-id> --json` with the station's `QAREN_HOME`. The detail also says why a simulator may still be up. When it calls the run's `run.json` missing, damaged or of another run, put the original back in `runs/<run-id>/` there; when files cannot be read, make them readable; when three tries of `simctl shutdown` did not work, shut that simulator down yourself. When an older version of the station started the run, it did not save the simulator: shut down the one in `device` of `qaren status <run-id> --json` yourself, but only while that says `"device_lease_held": "pass"`. The station goes on at the next poll. When `qaren status` does not say that the run still holds the simulator, leave that simulator alone: another run may be using it. |
| `device-busy` | Nothing to do here: the waiting job is tried at every poll and runs once the simulator is free. Reached after ten polls. |
| `process-still-running` | Nothing to do: lifts when the earlier process ends. |

Each waiting request gets one comment per pause, saying that the station is paused and why.
For `preflight` it comes once the pause has lasted five minutes. When GitHub cannot be
reached during such a pause, the comment comes when the pause is over. The station never deletes a lock and never signals a process it did not start.

```sh
node packages/qaren-station/src/main.ts status --config /station/station.json
```

## Files

`station.json` in the state folder holds the pause, the time of the last look, the
webhook's condition and every job: pull request, author handle, whether it comes from a fork,
or its newest commit came after the label (`moved`), what noticed it, stage, plan source, attempts, verdict and
report link. It holds no title, plan or screen text. `jobs/<job>/attempt-<n>/` holds
the plan that ran and the CLI's own output. A file that belongs to the whole request,
such as a linked ticket, has its place in `jobs/<job>/`.

## Development

The board is `src/board/`: `view.ts` turns the state into what the page may show, `facts.ts` reads
step counts, the simulator and the version lazily while someone looks, `server.ts` serves it, and
`page.ts` is the page's script, which the browser gets with its types erased.

The label is noticed behind one interface, `RequestSource` in `src/requests.ts`: it hands
over pull request, head commit and label event. `Polling` is the only one, and
`src/webhook.ts` only hints it to look now. The GitHub identity is behind `SignIn` in `src/github.ts`.

```sh
corepack yarn test:station
```

The tests start the real station process against scripted `gh`, `qaren`, `git` and
`xcrun` programs and kill it for real. See `test/fixtures/README.md` for what was
recorded.
