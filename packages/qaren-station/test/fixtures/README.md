# Recorded outputs

- `run.json`: the fields the station reads, from the record of a finished `qaren pr` run of the
  Test App. The paths in its command line are replaced.
- `receipt.json`: the answer of `qaren cleanup <unknown-run> --json`. Its home folder is replaced.
- `labeled.json`: a `pull_request` call with the action `labeled`, from GitHub's published webhook
  examples (`@octokit/webhooks-examples` 7.6.1, MIT).

`../fakes/tool.ts` starts from these and changes only the fields a test is about. Its GraphQL
answers have the shape `gh api graphql` returned for the station's two queries.
