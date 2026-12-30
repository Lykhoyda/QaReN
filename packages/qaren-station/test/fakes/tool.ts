// Stands in for gh, qaren, git and xcrun as separate processes, over one shared folder that plays
// GitHub, the Mac and its simulator. Each behavior copies what the real tool does at the point the
// station depends on; `world.ts` sets it up and reads it back.
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { change, inside, note, push, read, type Behavior, type FakePullRequest } from './world.ts';

const root = process.env.STATION_TEST_WORLD!;
const [tool, ...args] = process.argv.slice(2) as [string, ...string[]];
const at = (name: string) => join(root, name);
const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
const option = (name: string) => args[args.indexOf(name) + 1]!;
const runs = () => join(process.env.QAREN_HOME!, 'runs');
const save = (path: string, text: string, mode?: number) =>
  writeFileSync(inside(root, path), text, { mode });
// Answers only once the test raises `release`, and ends with its test: the folder goes when the
// test does.
const hold = () =>
  new Promise<void>((resolve) => {
    const look = setInterval(() => {
      if (!existsSync(root)) process.exit(1);
      if (!existsSync(at('release'))) return;
      clearInterval(look);
      resolve();
    }, 50);
  });

function receipt(
  verb: string,
  runId: string,
  result: string,
  failure?: Behavior['refuse'],
  outcomes?: Record<string, string>,
): void {
  const answer = { ...fixture('receipt.json'), verb, run_id: runId, result, outcomes };
  if (failure) answer.failure = { ...answer.failure, ...failure };
  else delete answer.failure;
  console.log(JSON.stringify(answer, null, 2));
}

function pullRequest(number: string | undefined): FakePullRequest {
  const found = read(root).pullRequests.find((pr) => pr.number === Number(number));
  if (!found) throw new Error(`no pull request ${number}`);
  return found;
}

// The sign-in goes away at the moment the test chose with a flag.
function loseSignIn(moment: string): void {
  if (!existsSync(at(`lose-sign-in-${moment}`))) return;
  rmSync(at(`lose-sign-in-${moment}`));
  save(at('sign-in-lost'), '');
}

async function gh(): Promise<number> {
  const lost = existsSync(at('sign-in-lost'));
  // An old account beside the active one fails only the question about all of them.
  const stale = existsSync(at('signed-out')) && !args.includes('--active');
  if (args[0] === 'auth') return lost || stale ? 1 : 0;
  if (lost) {
    note(root, `gh ${args[0]} without sign-in`);
    console.error('To get started with GitHub CLI, please run:  gh auth login');
    return 4;
  }
  if (args[0] === 'api') {
    if (existsSync(at('github-down'))) {
      console.error('error connecting to api.github.com');
      return 1;
    }
    const fields = new Map(
      args.flatMap((arg) => (/^\w+=/.test(arg) ? [arg.split(/=(.*)/s).slice(0, 2)] : [])) as [
        string,
        string,
      ][],
    );
    if (args.some((arg) => arg.endsWith('/activity'))) {
      const pr = pullRequest(fields.get('ref')!.replace('refs/heads/branch-', ''));
      console.log(JSON.stringify(pr.pushes.slice(-1)));
      return 0;
    }
    const labelled = (pr: FakePullRequest) => ({
      labels: { nodes: pr.label ? [{ name: 'needs-qa' }] : [] },
      timelineItems: {
        nodes: [
          { id: 'LE_other', createdAt: '2026-12-01T00:00:00Z', label: { name: 'bug' } },
          ...pr.events.map((e) => ({ ...e, label: { name: 'needs-qa' } })),
        ],
      },
    });
    if (!fields.has('pr')) {
      note(root, 'look');
      const open = read(root).pullRequests.filter((pr) => pr.open && pr.label);
      const nodes = open.map((pr) => ({
        number: pr.number,
        headRefOid: pr.head,
        isCrossRepository: pr.fork === null ? undefined : (pr.fork ?? false),
        author: { login: 'colleague' },
        ...labelled(pr),
      }));
      const pullRequests = { pageInfo: { hasNextPage: false, endCursor: null }, nodes };
      // An answer is as old as its travel time.
      await new Promise((resolve) => setTimeout(resolve, read(root).lookMs));
      console.log(JSON.stringify({ data: { repository: { pullRequests } } }));
      return 0;
    }
    const pr = pullRequest(fields.get('pr'));
    const end = Number(fields.get('before') ?? pr.comments.length);
    const start = Math.max(0, end - 100);
    const answer = {
      state: pr.open ? 'OPEN' : 'CLOSED',
      headRefOid: pr.head,
      headRefName: `branch-${pr.number}`,
      ...labelled(pr),
      comments: {
        pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
        nodes: pr.comments.slice(start, end),
      },
    };
    console.log(JSON.stringify({ data: { repository: { pullRequest: answer } } }));
    if (existsSync(at('github-lost-after-read'))) {
      rmSync(at('github-lost-after-read'));
      save(at('github-down'), '');
    }
    return 0;
  }
  if (args[1] === 'comment') {
    const body = readFileSync(option('--body-file'), 'utf8');
    if (existsSync(at(`comments-refused-${args[2]}`))) {
      note(root, `gh comment ${args[2]} refused`);
      console.error('GraphQL: Unable to create comment because issue is locked');
      return 1;
    }
    note(root, `gh comment ${args[2]} sending`);
    // An upload that is still on its way when its station dies.
    for (const until = Date.now() + read(root).uploadMs; Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const url = `https://github.com/owner/app/pull/${args[2]}#issuecomment-${process.pid}`;
    change(root, (world) => {
      const pr = world.pullRequests.find((p) => p.number === Number(args[2]))!;
      pr.comments.push({ viewerDidAuthor: true, url, body });
    });
    if (existsSync(at(`hold-after-comment-${args[2]}`))) {
      note(root, `gh comment ${args[2]} posted`);
      await hold();
    }
    console.log(url);
    return 0;
  }
  if (args[1] === 'edit') {
    if (existsSync(at(`labels-refused-${args[2]}`))) {
      console.error('GraphQL: Resource not accessible (removeLabelsFromLabelable)');
      return 1;
    }
    change(root, (world) => {
      world.pullRequests.find((p) => p.number === Number(args[2]))!.label = false;
    });
    return 0;
  }
  throw new Error(`gh ${args.join(' ')}`);
}

async function git(): Promise<number> {
  const pull = args.find((arg) => arg.startsWith('refs/pull/'));
  if (pull) {
    const number = pull.split('/')[2];
    if (existsSync(at('hold-planning'))) {
      note(root, `planning ${number}`);
      await hold();
    }
  }
  if (args.includes('cat-file')) return existsSync(at('no-sign-in-block')) ? 1 : 0;
  return 0;
}

function xcrun(): number {
  // A look at the simulators, which changes nothing.
  if (args[0] === 'simctl' && args[1] === 'list') {
    console.log(JSON.stringify(fixture('simctl-list.json')));
    return 0;
  }
  note(root, `xcrun ${args.join(' ')}`);
  if (existsSync(at('shutdown-fails'))) {
    console.error(`Invalid device: ${args[2]}`);
    return 148;
  }
  // Its processes die with the simulator, the driver a killed walk left behind included.
  if (existsSync(at('driver')) && readFileSync(at('driver'), 'utf8') === args[2]) {
    rmSync(at('driver'));
  }
  return 0;
}

// The CLI's lease: one folder for a simulator, which names the run that has it.
const leaseFolder = (udid: string) => at(`locks/device-ios-${udid}-0123abcd`);

function claim(runId: string, udid: string) {
  const lease = { run_id: runId, lock_dir: leaseFolder(udid), holder: `qaren-${runId}` };
  mkdirSync(inside(root, lease.lock_dir), { recursive: true, mode: 0o700 });
  save(
    join(lease.lock_dir, 'holder.json'),
    JSON.stringify({ holder: lease.holder, run_id: runId }),
    0o600,
  );
  return lease;
}

// The CLI reads no holder through a link, or one that others can write.
function holdsLease(record: any): boolean {
  const path = join(record.resources.lease?.lock_dir ?? '', 'holder.json');
  if (existsSync(at('lease-refused')) || !existsSync(path)) return false;
  if (!lstatSync(path).isFile() || statSync(path).mode & 0o022) return false;
  return JSON.parse(readFileSync(path, 'utf8')).run_id === record.run_id;
}

function giveBack(runId: string, record: any): void {
  const folder = record.resources.lease?.lock_dir;
  delete record.resources.lease;
  const holder = join(folder ?? '', 'holder.json');
  if (!folder || !existsSync(holder)) return;
  if (JSON.parse(readFileSync(holder, 'utf8')).run_id !== runId) return;
  rmSync(inside(root, folder), { recursive: true });
}

function saveRun(runId: string, record: any): void {
  if (record.phase === 'cleaned') giveBack(runId, record);
  save(join(runs(), runId, 'run.json'), JSON.stringify(record));
}

async function pr(): Promise<number> {
  const number = args[1]!;
  const commandLine = ['qaren', ...args].join(' ');
  // The CLI writes the UUID in capitals, however it is asked for.
  const udid = option('--device').toUpperCase();
  const held = [at('driver'), at('device-held'), leaseFolder(udid)];
  if (held.some((path) => existsSync(path))) {
    note(root, `busy ${number}`);
    receipt('pr', 'none', 'refused', { code: 'DEVICE_BUSY', phase: 'lease' });
    return 4;
  }
  loseSignIn('before-view');
  if (existsSync(at('sign-in-lost'))) {
    note(root, `signed out ${number}`);
    receipt('pr', 'none', 'refused', { code: 'GITHUB_AUTH_UNAVAILABLE', phase: 'pr' });
    return 4;
  }
  loseSignIn('before-fetch');
  if (existsSync(at('sign-in-lost'))) {
    note(root, `signed out ${number}`);
    receipt('pr', 'none', 'failed', { code: 'PR_UNAVAILABLE', phase: 'pr' });
    return 1;
  }
  let behavior: Behavior = {};
  let count = 0;
  change(root, (world) => {
    behavior = world.behaviors[number]?.shift() ?? {};
    count = world.runs += 1;
  });
  if (behavior.hold === 'preflight') {
    note(root, `preflight ${number}`);
    await hold();
  }
  const tested = pullRequest(number).head;
  if (option('--commit') !== tested) {
    note(root, `other commit ${number}`);
    receipt('pr', 'none', 'refused', { code: 'PR_HEAD_MOVED', phase: 'pr' });
    return 4;
  }
  const runId = `check-20261219T0000${String(count).padStart(2, '0')}Z`;
  note(root, `start ${number} ${tested}`);
  mkdirSync(inside(root, join(runs(), runId)), { recursive: true });
  const record = { ...fixture('run.json'), run_id: runId, phase: 'building', terminal: undefined };
  record.candidate.git_sha = tested;
  record.prepare = { ...record.prepare, pid: process.pid, command: commandLine };
  record.resources.ios_simulator.udid = udid;
  record.resources.lease = claim(runId, udid);
  if (behavior.appStarted || !(behavior.refuse || behavior.hold === 'build')) {
    record.phase = 'walking';
    record.history = [{ at: '2026-12-19T17:29:11Z', phase: 'walking', note: 'walking' }];
  }
  saveRun(runId, record);

  let cancelling = false;
  const cancelled = async () => {
    if (cancelling) return;
    cancelling = true;
    // Teardown takes the real CLI seconds, and the run owns its simulator until it is over.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    rmSync(at('driver'), { force: true });
    const walked = behavior.hold === 'finalize';
    const terminal = walked ? { ...fixture('run.json').terminal, cancelled: true } : undefined;
    giveBack(runId, record);
    if (behavior.worktreeStuck) save(at(`stuck-${runId}`), '');
    saveRun(runId, { ...record, phase: behavior.worktreeStuck ? 'failed' : 'cleaned', terminal });
    note(root, `end ${number}`);
    const phase = walked ? 'finalize' : 'build';
    receipt('pr', runId, 'failed', { code: 'RUN_CANCELLED', phase });
    process.exit(1);
  };
  process.once('SIGTERM', cancelled);
  // The real CLI cancels its own run when its caller is gone.
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && cancelled(), 50).unref();

  if (behavior.hold && behavior.hold !== 'saved') {
    if (behavior.hold === 'walk') save(at('driver'), udid);
    note(root, `${behavior.hold} ${number}`);
    await hold();
  }
  if (behavior.refuse) {
    saveRun(runId, { ...record, phase: behavior.cleanupStuck ? 'failed' : 'cleaned' });
    if (behavior.damaged) save(join(runs(), runId, 'run.json'), '{"run_id":');
    if (behavior.cleanupStuck) save(at(`stuck-${runId}`), '');
    note(root, `end ${number}`);
    receipt('pr', runId, 'failed', behavior.refuse);
    return 1;
  }
  if (behavior.push) {
    change(root, (world) => {
      push(world.pullRequests.find((p) => p.number === Number(number))!, behavior.push!);
    });
  }
  const verdict = behavior.verdict ?? 'PASS';
  const terminal = { ...fixture('run.json').terminal, verdict };
  saveRun(runId, { ...record, phase: 'cleaned', terminal });
  save(join(runs(), runId, 'pr.json'), JSON.stringify({ number: Number(number) }));
  if (behavior.hold === 'saved') {
    // The real CLI samples cancellation for the last time before it writes pr.json.
    process.removeListener('SIGTERM', cancelled);
    note(root, `saved ${number}`);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => existsSync(root) || process.exit(1), 50);
      process.once('SIGTERM', () => {
        clearInterval(wait);
        resolve();
      });
    });
  }
  note(root, `end ${number}`);
  receipt('pr', runId, verdict === 'PASS' ? 'pass' : 'fail');
  return verdict === 'PASS' ? 0 : 1;
}

async function publish(): Promise<number> {
  const runId = args[1]!;
  const folder = join(runs(), runId);
  const { number } = JSON.parse(readFileSync(join(folder, 'pr.json'), 'utf8'));
  const tested = JSON.parse(readFileSync(join(folder, 'run.json'), 'utf8')).candidate.git_sha;
  note(root, `publish ${number}`);
  let refusal: Behavior['publishRefusal'];
  change(root, (world) => (refusal = world.publishRefusals.shift()));
  if (refusal) {
    const { result, code, lastRead } = refusal;
    if (lastRead) save(at('github-lost-after-read'), '');
    receipt('publish', runId, result, { code, phase: 'publish' });
    return result === 'refused' ? 4 : 1;
  }
  const mark = `<!-- qaren-run: ${runId} report=0 -->`;
  const own = () => pullRequest(String(number)).comments.find((c) => c.body.startsWith(mark));
  loseSignIn('before-comment');
  if (!own()) {
    if (existsSync(at('hold-before-comment'))) {
      note(root, `publishing ${number}`);
      await hold();
    }
    save(join(folder, 'comment.md'), `${mark}\n## PASS`);
    // Like the CLI, the upload runs in its own process group and outlives a killed publisher.
    const upload = spawn(
      'gh',
      [
        'pr',
        'comment',
        String(number),
        '-R',
        `github.com/${read(root).repository}`,
        '--body-file',
        'comment.md',
      ],
      { cwd: folder, detached: true, stdio: 'ignore' },
    );
    await new Promise((resolve) => upload.on('exit', resolve));
    if (!own()) {
      receipt('publish', runId, 'failed', { code: 'PUBLISH_FAILED', phase: 'publish' });
      return 1;
    }
  }
  loseSignIn('after-comment');
  // The real CLI looks at the pull request only now, to take the label off.
  if (existsSync(at('sign-in-lost'))) {
    receipt('publish', runId, 'refused', { code: 'GITHUB_AUTH_UNAVAILABLE', phase: 'publish' });
    return 4;
  }
  if (existsSync(at('hold-before-unlabel'))) {
    note(root, `posted ${number}`);
    await hold();
  }
  // Decided once for a run: a repeated publish says the same again and leaves GitHub alone.
  const decided = join(folder, 'publication.json');
  if (!existsSync(decided)) {
    let label = 'retained-head-changed';
    change(root, (world) => {
      const found = world.pullRequests.find((p) => p.number === number)!;
      if (found.head !== tested) return;
      label = found.label ? 'removed' : 'absent';
      found.label = false;
    });
    save(decided, JSON.stringify({ label }));
  }
  const { label } = JSON.parse(readFileSync(decided, 'utf8'));
  if (existsSync(at('hold-after-unlabel'))) {
    note(root, `unlabelled ${number}`);
    await hold();
  }
  if (existsSync(at('github-lost-after-publish'))) save(at('github-down'), '');
  receipt('publish', runId, 'published', undefined, { comment: own()!.url, label });
  return 0;
}

async function qaren(): Promise<number> {
  const runId = args[1]!;
  switch (args[0]) {
    case 'doctor': {
      if (existsSync(at('hold-doctor'))) {
        note(root, 'doctor');
        await hold();
      }
      const status = existsSync(at('doctor-fails')) ? 'fail' : 'pass';
      const checks = [
        { id: 'xcode', status },
        { id: 'ios-lane', status: 'fail' },
      ];
      console.log(JSON.stringify({ checks }));
      return 1;
    }
    case 'pr':
      note(root, `environment ${Object.keys(process.env).sort().join(',')}`);
      note(root, `machine ${process.env.QAREN_MACHINE_NAME}`);
      note(root, `locale ${process.env.LC_ALL ?? process.env.LANG}`);
      note(root, `qaren ${args.join(' ')}`);
      return pr();
    case 'publish':
      return publish();
    case '--version':
      console.log('qaren 2.7.0-dev.0123456789ab');
      return 0;
    case 'watch': {
      // The recorded snapshot of a finished run, or its first steps while the run goes on.
      const record = JSON.parse(readFileSync(join(runs(), runId, 'run.json'), 'utf8'));
      const snapshot = { ...fixture('watch.json'), runId };
      if (!record.terminal) {
        snapshot.state = 'live';
        snapshot.end = null;
        snapshot.steps = snapshot.steps.slice(0, 3);
        snapshot.steps[2].outcome = 'running';
        for (const stage of snapshot.stages) {
          if (stage.name === 'steps') stage.state = 'running';
          if (['steps', 'recording', 'cleanup'].includes(stage.name)) delete stage.ms;
          if (['recording', 'cleanup'].includes(stage.name)) stage.state = 'unobserved';
        }
      }
      console.log(JSON.stringify(snapshot));
      return 0;
    }
    case 'status':
    case 'cleanup': {
      const path = join(runs(), runId, 'run.json');
      if (args[0] === 'cleanup') {
        note(root, `cleanup ${runId}`);
        await new Promise((resolve) => setTimeout(resolve, read(root).cleanupMs));
      }
      let record;
      try {
        record = JSON.parse(readFileSync(path, 'utf8'));
        if (record.run_id !== runId) throw new Error('the record of another run');
        if (record.schema !== fixture('run.json').schema) throw new Error('another schema');
      } catch {
        const result = args[0] === 'cleanup' ? 'refused' : 'unknown';
        receipt(args[0], runId, result, { code: 'RUN_RECORD_INVALID', phase: 'load' });
        return 4;
      }
      let cleaned = record.phase === 'cleaned';
      if (args[0] === 'cleanup') {
        const held = existsSync(at(`stuck-${runId}`)) || existsSync(at('driver'));
        cleaned = !held;
        if (cleaned) {
          record.phase = 'cleaned';
          saveRun(runId, record);
        }
      }
      const failure = { code: cleaned ? 'NONE' : 'CLEANUP_INCOMPLETE', phase: 'cleanup' };
      // The CLI looks at the lease only once a run has reached its walk, and at a `status` only.
      const looks = args[0] === 'status' && record.phase === 'walking';
      const outcomes = { device_lease_held: holdsLease(record) ? 'pass' : 'fail' };
      receipt(
        args[0],
        runId,
        cleaned ? 'cleaned' : 'failed',
        failure,
        looks ? outcomes : undefined,
      );
      return cleaned ? 0 : 1;
    }
    default:
      throw new Error(`qaren ${args.join(' ')}`);
  }
}

const tools: Record<string, () => number | Promise<number>> = { gh, git, xcrun, qaren };
process.exit(await tools[tool]!());
