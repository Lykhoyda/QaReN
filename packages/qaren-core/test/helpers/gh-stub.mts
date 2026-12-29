#!/usr/bin/env node
// A gh(1) test double for workflow-step simulations. It keeps releases (with
// draft/target/tag state), pull requests, check runs and ci.yml runs in a JSON state file,
// records every invocation, and answers --json/--jq queries by running the REAL
// jq over the projected records, so a workflow's own filter is exercised rather
// than re-implemented here.
//
// Env:
//   GH_STUB_STATE            directory holding state.json, calls.jsonl, assets/
//   GH_STUB_FAIL             comma-separated "<group> <sub>" pairs to fail
//   GH_STUB_GIT_DIR          fixture repository the stub resolves refs against

import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

const stateDir = process.env.GH_STUB_STATE;
if (!stateDir) die('gh stub: GH_STUB_STATE is not set');
const statePath = join(stateDir, 'state.json');
const assetsDir = join(stateDir, 'assets');

const argv = process.argv.slice(2);
const callsPath = join(stateDir, 'calls.jsonl');
confine(callsPath);
appendFileSync(callsPath, JSON.stringify(argv) + '\n');

// Operands only: a flag that takes a value consumes it, so `--match-head-commit
// <sha> <number>` still leaves the PR number as the operand.
const BOOLEAN_FLAGS = new Set([
  '--draft',
  '--yes',
  '--squash',
  '--merge',
  '--rebase',
  '--auto',
  '--disable-auto',
  '--clobber',
  '--paginate',
  '--admin',
  '--latest',
  '--prerelease',
  '--verify-tag',
]);
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('-')) positional.push(a);
  else if (!a.includes('=') && !BOOLEAN_FLAGS.has(a)) i++;
}
const command = positional.slice(0, 2).join(' ');
const injected = (process.env.GH_STUB_FAIL ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (injected.some((f) => command.startsWith(f))) {
  // gh prints an API error's body on stdout as well as failing.
  if (process.env.GH_STUB_FAIL_BODY) process.stdout.write(process.env.GH_STUB_FAIL_BODY);
  die(`gh stub: injected failure for \`gh ${command}\``);
}

// Follows links before a write; a dangling one has no real path and throws.
function confine(target) {
  const real = lstatSync(target, { throwIfNoEntry: false })
    ? realpathSync(target)
    : join(realpathSync(dirname(target)), basename(target));
  const root = process.env.GH_STUB_WRITE_ROOT;
  if (!root || !real.startsWith(root + sep))
    die(`gh stub: refusing to write ${target} outside its fixture folder`);
}

function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function readState() {
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

function writeState(state) {
  confine(statePath);
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function flag(name) {
  const i = argv.indexOf(name);
  if (i !== -1) return argv[i + 1];
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  return inline === undefined ? undefined : inline.slice(name.length + 1);
}

function flags(name) {
  return argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
}

function has(name) {
  return argv.includes(name) || argv.some((a) => a.startsWith(`${name}=`));
}

// The workflow's own --jq filter is applied by real jq; the stub only decides
// what records exist, never what a filter means.
function emit(value) {
  const filter = flag('--jq') ?? flag('-q');
  const json = JSON.stringify(value);
  if (!filter) {
    process.stdout.write(json + '\n');
    return;
  }
  const jq = spawnSync('jq', ['-r', filter], { input: json, encoding: 'utf8' });
  if (jq.error) die(`gh stub: jq is required to answer --jq queries (${jq.error.message})`);
  if (jq.status !== 0) die(`gh stub: jq failed: ${jq.stderr}`);
  process.stdout.write(jq.stdout);
}

function project(record, fieldSpec) {
  const fields = (fieldSpec ?? '').split(',').filter(Boolean);
  return Object.fromEntries(fields.map((f) => [f, record[f]]));
}

function assetPath(tag, name) {
  return join(assetsDir, tag.replace(/[^\w.-]/g, '_'), name);
}

function gitDir() {
  return process.env.GH_STUB_GIT_DIR;
}

function git(...args) {
  const result = spawnSync('git', ['--git-dir', gitDir(), ...args], { encoding: 'utf8' });
  if (result.status !== 0) die(`gh stub: git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function notFound(message) {
  process.stdout.write(JSON.stringify({ message: 'Not Found', status: '404' }));
  die(`gh: ${message} (HTTP 404)`);
}

const state = readState();
state.tags ??= {};
state.checks ??= {};
state.runs ??= {};
const [group, sub] = argv;

function releaseAssetRecords(release) {
  return Object.keys(release.assets).map((name) => ({ name }));
}

function prRecord(pr) {
  const headRefOid =
    pr.headRefOid ??
    (gitDir() && pr.headRepo == null ? git('rev-parse', `refs/heads/${pr.headRefName}`) : null);
  return {
    number: pr.number,
    url: `https://github.com/${process.env.GH_REPO ?? 'owner/repo'}/pull/${pr.number}`,
    state: pr.state,
    mergeable: pr.mergeable ?? 'MERGEABLE',
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    headRefOid,
    isCrossRepository: pr.headRepo != null,
    autoMergeRequest: pr.autoMerge ? { mergeMethod: pr.autoMerge.toUpperCase() } : null,
    mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
  };
}

function findPr(ref) {
  return state.prs.find((p) => String(p.number) === String(ref));
}

if (group === 'release' && sub === 'view') {
  const tag = positional[2];
  const release = state.releases[tag];
  // gh(1)'s own wording for an absent release; drafts ARE resolved by gh.
  if (!release) die('release not found');
  if (has('--json')) {
    emit(
      project(
        {
          isDraft: release.draft === true,
          targetCommitish: release.target ?? 'main',
          tagName: tag,
          assets: releaseAssetRecords(release),
        },
        flag('--json'),
      ),
    );
  } else process.stdout.write(`${tag}\n`);
} else if (group === 'release' && sub === 'create') {
  const tag = positional[2];
  if (state.releases[tag]) die(`a release with tag ${tag} already exists`);
  const draft = has('--draft');
  const target = flag('--target') ?? 'main';
  state.releases[tag] = { assets: {}, draft, target };
  if (!draft && !state.tags[tag]) state.tags[tag] = target;
  writeState(state);
  process.stdout.write(
    `https://github.com/${process.env.GH_REPO ?? 'owner/repo'}/releases/${tag}\n`,
  );
} else if (group === 'release' && sub === 'edit') {
  const tag = positional[2];
  const release = state.releases[tag];
  if (!release) die('release not found');
  if (flag('--draft') === 'false') {
    release.draft = false;
    // Publishing creates the tag at target_commitish unless it already exists.
    if (!state.tags[tag]) state.tags[tag] = release.target ?? 'main';
  }
  writeState(state);
} else if (group === 'release' && sub === 'delete') {
  const tag = positional[2];
  if (!state.releases[tag]) die('release not found');
  if (!has('--yes')) die('gh stub: refusing to delete without --yes');
  delete state.releases[tag];
  const tagDir = join(assetsDir, tag.replace(/[^\w.-]/g, '_'));
  confine(tagDir);
  rmSync(tagDir, { recursive: true, force: true });
  writeState(state);
} else if (group === 'release' && sub === 'download') {
  const tag = positional[2];
  const release = state.releases[tag];
  if (!release) die(`release not found: ${tag}`);
  const patterns = flags('--pattern');
  const wanted = patterns.filter((p) => release.assets[p]);
  if (wanted.length === 0) die(`no assets match the given patterns: ${patterns.join(', ')}`);
  const out = flag('--output');
  const dir = flag('--dir');
  if (out && wanted.length > 1) die('--output can only be used with a single asset');
  for (const name of wanted) {
    const target = out ?? (dir ? join(dir, name) : name);
    if (existsSync(target) && !has('--clobber') && !out) die(`${target} already exists`);
    confine(target);
    copyFileSync(assetPath(tag, name), target);
  }
} else if (group === 'release' && sub === 'upload') {
  const tag = positional[2];
  const release = state.releases[tag];
  if (!release) die(`release not found: ${tag}`);
  const files = positional.slice(3);
  for (const file of files) {
    const name = basename(file);
    if (release.assets[name] && !has('--clobber')) {
      die(`an asset called ${name} already exists — pass --clobber to replace it`);
    }
    const target = assetPath(tag, name);
    confine(dirname(target));
    mkdirSync(dirname(target), { recursive: true });
    confine(target);
    copyFileSync(file, target);
    release.assets[name] = { uploads: (release.assets[name]?.uploads ?? 0) + 1 };
  }
  writeState(state);
} else if (group === 'api') {
  const endpoint = (positional[1] ?? '').replace(
    '{owner}/{repo}',
    process.env.GH_REPO ?? 'owner/repo',
  );
  const [path, query] = endpoint.split('?');
  if (/^repos\/[^/]+\/[^/]+\/releases$/.test(path)) {
    const condensed = Object.entries(state.releases).map(([tag, release]) => ({
      tag_name: tag,
      draft: release.draft === true,
      target_commitish: release.target ?? 'main',
      assets: releaseAssetRecords(release),
    }));
    const pageSize = Number(new URLSearchParams(query ?? '').get('per_page') ?? 30);
    emit(condensed.slice(0, pageSize));
    if (has('--paginate')) {
      for (let offset = pageSize; offset < condensed.length; offset += pageSize) {
        emit(condensed.slice(offset, offset + pageSize));
      }
    }
  } else if (/^repos\/[^/]+\/[^/]+\/releases\/tags\/.+$/.test(path)) {
    // A by-tag lookup answers 404 the way the REST API does — also for a
    // draft, which has no tag yet — with the error body on stdout so a caller
    // reads `.status` instead of parsing a CLI message.
    const tag = path.slice(path.lastIndexOf('/') + 1);
    const release = state.releases[tag];
    // A transient API failure: the lookup cannot be read that many times.
    if (release?.unreadableLookups) {
      release.unreadableLookups--;
      writeState(state);
      die('gh: Server Error (HTTP 502)');
    }
    // A draft seeded with publishesAfterLookups stays a draft for that many
    // reads before the fixture models manual publication.
    if (release?.draft && release.publishesAfterLookups !== undefined) {
      if (release.publishesAfterLookups > 0) release.publishesAfterLookups--;
      else {
        release.draft = false;
        delete release.publishesAfterLookups;
        if (!state.tags[tag]) state.tags[tag] = release.target ?? 'main';
      }
      writeState(state);
    }
    // By tag a draft answers 404. listsDraft models a credential that is shown
    // the draft instead: the same lookup then succeeds with draft: true.
    if (release?.draft && !release.listsDraft) notFound('Not Found');
    if (!release) notFound('Not Found');
    emit({
      tag_name: tag,
      draft: release.draft === true,
      target_commitish: release.target ?? 'main',
      assets: releaseAssetRecords(release),
    });
  } else if (/^repos\/[^/]+\/[^/]+\/contents\/.+$/.test(path)) {
    const file = path.slice(path.indexOf('/contents/') + '/contents/'.length);
    const ref = new URLSearchParams(query ?? '').get('ref') ?? 'main';
    const blob = spawnSync('git', [
      '--git-dir',
      gitDir(),
      'show',
      `${state.tags[ref] ?? ref}:${file}`,
    ]);
    if (blob.status !== 0) notFound('Not Found');
    // Without the raw media type the REST API wraps the file in JSON.
    if (flags('-H').some((header) => header === 'Accept: application/vnd.github.raw+json'))
      process.stdout.write(blob.stdout);
    else emit({ encoding: 'base64', content: blob.stdout.toString('base64') });
  } else if (/^repos\/[^/]+\/[^/]+\/git\/ref\/tags\/.+$/.test(path)) {
    const tag = path.slice(path.lastIndexOf('/') + 1);
    if (!state.tags[tag]) notFound('Not Found');
    emit({ ref: `refs/tags/${tag}`, object: { sha: state.tags[tag], type: 'commit' } });
  } else if (/^repos\/[^/]+\/[^/]+\/git\/ref\/heads\/.+$/.test(path)) {
    const branch = path.slice(path.indexOf('/git/ref/heads/') + '/git/ref/heads/'.length);
    emit({
      ref: `refs/heads/${branch}`,
      object: { sha: git('rev-parse', `refs/heads/${branch}`) },
    });
  } else if (/^repos\/[^/]+\/[^/]+\/compare\/[^/]+\.\.\.[^/]+$/.test(path)) {
    const [base, head] = path.slice(path.lastIndexOf('/') + 1).split('...');
    emit({
      ahead_by: Number(git('rev-list', '--count', `refs/heads/${base}..refs/heads/${head}`)),
    });
  } else if (/^repos\/[^/]+\/[^/]+\/commits\/[^/]+\/check-runs$/.test(path)) {
    const sha = path.split('/').at(-2);
    const params = new URLSearchParams(query ?? '');
    const name = params.get('check_name');
    // A transient API failure: the check list cannot be read that many times.
    if (state.unreadableCheckLists?.[sha]) {
      state.unreadableCheckLists[sha]--;
      writeState(state);
      die('gh: Server Error (HTTP 502)');
    }
    // A maintainer approving a parked run while a job polls: after the seeded
    // number of check-list reads the parked run is replaced by a finished one
    // and CI reports its checks.
    const approval = state.approveAfterReads?.[sha];
    if (approval) {
      if (approval.reads > 0) approval.reads--;
      else {
        state.runs[sha] = (state.runs[sha] ?? []).map((run) =>
          run.conclusion === 'action_required' ? { ...run, conclusion: 'success' } : run,
        );
        state.checks[sha] = approval.checks;
        delete state.approveAfterReads[sha];
      }
      writeState(state);
    }
    let runs = (state.checks[sha] ?? []).filter((run) => !name || run.name === name);
    // filter=latest (the API default) keeps only the newest run per name;
    // seeded arrays are in creation order.
    if ((params.get('filter') ?? 'latest') === 'latest') {
      runs = [...new Map(runs.map((run) => [run.name, run])).values()];
    }
    emit({ total_count: runs.length, check_runs: runs });
  } else if (/^repos\/[^/]+\/[^/]+\/actions\/workflows\/ci\.yml\/runs$/.test(path)) {
    // Runs of ci.yml by head commit, newest first; seeded arrays are in
    // creation order. A run parked for approval is completed/action_required.
    const params = new URLSearchParams(query ?? '');
    const event = params.get('event');
    const runs = (state.runs[params.get('head_sha') ?? ''] ?? [])
      .filter((run) => !event || run.event === event)
      .reverse();
    emit({
      total_count: runs.length,
      workflow_runs: runs.slice(0, Number(params.get('per_page') ?? 30)),
    });
  } else if (/^repos\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/runs$/.test(path)) {
    // Runs of another workflow, newest first, narrowed by the query filters the
    // REST API applies; `status` also matches a conclusion.
    const params = new URLSearchParams(query ?? '');
    const branch = params.get('branch');
    const event = params.get('event');
    const status = params.get('status');
    const runs = (state.workflowRuns?.[path.split('/').at(-2)] ?? [])
      .filter(
        (run) =>
          (!branch || run.head_branch === branch) &&
          (!event || run.event === event) &&
          (!status || run.status === status || run.conclusion === status),
      )
      .reverse();
    emit({
      total_count: runs.length,
      workflow_runs: runs.slice(0, Number(params.get('per_page') ?? 30)),
    });
  } else if (/^repos\/[^/]+\/[^/]+\/actions\/runs\/\d+\/artifacts$/.test(path)) {
    const params = new URLSearchParams(query ?? '');
    const artifacts = state.artifacts?.[path.split('/').at(-2)] ?? [];
    emit({
      total_count: artifacts.length,
      artifacts: artifacts.slice(0, Number(params.get('per_page') ?? 30)),
    });
  } else {
    die(`gh stub: unsupported api endpoint: ${endpoint}`);
  }
} else if (group === 'pr' && sub === 'list') {
  const head = flag('--head');
  const base = flag('--base');
  const wantState = (flag('--state') ?? 'open').toUpperCase();
  const matches = state.prs.filter(
    (pr) =>
      (!head || pr.headRefName === head) &&
      (!base || pr.baseRefName === base) &&
      (wantState === 'ALL' || pr.state === wantState),
  );
  emit(
    matches
      .slice(0, Number(flag('--limit') ?? 30))
      .map((pr) => project(prRecord(pr), flag('--json'))),
  );
} else if (group === 'pr' && sub === 'create') {
  state.nextPr ??= 1;
  while (state.prs.some((p) => p.number === state.nextPr)) state.nextPr++;
  const pr = {
    number: state.nextPr++,
    headRefName: flag('--head'),
    baseRefName: flag('--base'),
    title: flag('--title'),
    state: 'OPEN',
    autoMerge: null,
    createdWith: process.env.GH_TOKEN ?? null,
  };
  // GitHub's rule for a pull request opened from a workflow, modelled only when
  // a test seeds ciOnOpen. Opened with the workflow's own token, its CI run is
  // parked for approval and reports no check. Opened with the App token, a CI
  // run exists and reports the seeded checks. Any other credential is refused.
  if (state.ciOnOpen && gitDir()) {
    const head = git('rev-parse', `refs/heads/${pr.headRefName}`);
    const run = { event: 'pull_request', html_url: 'https://github.com/x/actions/runs/7' };
    if (pr.createdWith === state.ciOnOpen.workflowToken) {
      (state.runs[head] ??= []).push({
        ...run,
        status: 'completed',
        conclusion: 'action_required',
      });
    } else if (pr.createdWith === state.ciOnOpen.appToken) {
      (state.runs[head] ??= []).push({ ...run, status: 'completed', conclusion: 'success' });
      state.checks[head] = state.ciOnOpen.checks;
    } else {
      die('gh: Bad credentials (HTTP 401)');
    }
  }
  state.prs.push(pr);
  writeState(state);
  // GH_STUB_CREATE_LOST: GitHub opened the pull request, but its answer never reached gh.
  if (process.env.GH_STUB_CREATE_LOST) die('gh: connection reset before the response arrived');
  process.stdout.write(`${prRecord(pr).url}\n`);
} else if (group === 'pr' && sub === 'view') {
  const pr = findPr(positional[2]);
  if (!pr) die(`no pull requests found for "${positional[2]}"`);
  emit(project(prRecord(pr), flag('--json')));
} else if (group === 'pr' && sub === 'merge') {
  const pr = findPr(positional[2]);
  if (!pr || pr.state !== 'OPEN') die(`no open pull request found for "${positional[2] ?? ''}"`);
  if (has('--admin')) die('gh stub: --admin is not available to this token');
  if (has('--disable-auto')) {
    if (!pr.autoMerge) die('gh stub: auto-merge is not enabled for this pull request');
    pr.autoMerge = null;
    writeState(state);
    process.stdout.write(`✓ Auto-merge disabled for pull request #${pr.number}\n`);
  } else if (has('--auto')) {
    pr.autoMerge = has('--squash') ? 'squash' : 'merge';
    writeState(state);
    process.stdout.write(
      `✓ Pull request #${pr.number} will be automatically merged when all requirements are met\n`,
    );
  } else {
    const expected = flag('--match-head-commit');
    const head = prRecord(pr).headRefOid;
    if (expected && expected !== head) {
      die(`gh stub: head commit ${head} does not match the expected ${expected}`);
    }
    // The base branch requires three checks from GitHub Actions: GitHub refuses
    // the merge until each has completed with success on the head commit.
    for (const required of ['Build & Test', 'Lint & format', 'Require changeset']) {
      const check = (state.checks[head] ?? [])
        .filter((run) => run.name === required && run.app?.slug === 'github-actions')
        .at(-1);
      if (!check || check.status !== 'completed' || check.conclusion !== 'success') {
        die(`gh stub: the base branch requires all checks to pass (${required})`);
      }
    }
    pr.state = 'MERGED';
    pr.mergedWith = process.env.GH_TOKEN ?? null;
    pr.mergeCommit = `merge-of-${head.slice(0, 12)}`;
    pr.mergeMethod = has('--squash') ? 'squash' : has('--rebase') ? 'rebase' : 'merge';
    writeState(state);
    process.stdout.write(`✓ Merged pull request #${pr.number} (${pr.mergeMethod})\n`);
  }
} else {
  die(`gh stub: unsupported invocation: gh ${argv.join(' ')}`);
}
