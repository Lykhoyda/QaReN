# Recorded outputs

- `run.json`: the fields the station reads, from the record of a finished `qaren pr` run of the
  Test App. The paths in its command line and the simulator's UUID are replaced.
- `receipt.json`: the answer of `qaren cleanup <unknown-run> --json`. Its home folder is replaced.
- `labeled.json`: a `pull_request` call with the action `labeled`, from GitHub's published webhook
  examples (`@octokit/webhooks-examples` 7.6.1, MIT).
- `watch.json`: the answer of `qaren watch <run-id> --json` for a finished `qaren check` of the
  Test App, step text included, so a test can show that none of it reaches the board.
- `simctl-list.json`: one device of `xcrun simctl list devices --json`, with its UUID, name and
  paths replaced.

`../fakes/tool.ts` starts from these and changes only the fields a test is about. While a run holds
its simulator, it adds `resources.lease` and the `holder.json` that this names, as the CLI's
`src/lease.rs` writes them. A shutdown that fails answers as `xcrun simctl shutdown` of Xcode 27.3
did for a simulator it does not know. Its GraphQL answers have the shape `gh api graphql` returned
for the station's two queries.
