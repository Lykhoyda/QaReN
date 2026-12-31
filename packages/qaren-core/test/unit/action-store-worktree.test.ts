import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assertOwnedActionCorpus,
  assertReadableActionOperationUnchanged,
  captureOwnedActionPathIdentity,
  openReadableActionLoadContext,
  ownedActionPathIdentityMatches,
  resolveReadableActionCorpus,
} from '../../dist/domain/action-store.js';
import { atomicWriter } from '../../dist/domain/atomic-writer.js';
import { loadBlock, serializeBlock, writeBlock } from '../../dist/qa/blocks.js';
import { parseInputPreflight } from '../../dist/qa/input-preflight.js';
import { parsePlan, preparePlan } from '../../dist/qa/plan.js';
import { scriptedJudge } from './qa/judgment-fixtures.ts';

function repository(t: TestContext, bare = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-action-worktree-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, 'main');
  const linked = join(root, 'linked');
  mkdirSync(main);
  mkdirSync(linked);
  execFileSync('git', ['init', '-q', ...(bare ? ['--bare'] : []), main]);
  const common = bare ? main : join(main, '.git');
  const gitdir = join(common, 'worktrees', 'linked');
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/linked\n');
  writeFileSync(join(gitdir, 'commondir'), '../..\n');
  writeFileSync(join(gitdir, 'gitdir'), `${linked}/.git\n`);
  writeFileSync(join(linked, '.git'), `gitdir: ${gitdir}\n`);
  const mainApp = join(main, 'apps', 'example');
  const linkedApp = join(linked, 'apps', 'example');
  mkdirSync(join(mainApp, '.qaren', 'actions'), { recursive: true });
  mkdirSync(join(linkedApp, '.qaren'), { recursive: true });
  assert.equal(
    execFileSync('git', ['-C', linkedApp, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    }).trim(),
    linked,
  );
  return { root, mainApp, linkedApp };
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

const yaml =
  'appId: com.example.app\n---\n# id: welcome\n# intent: Welcome\n# status: experimental\n- tapOn: Welcome\n';

for (const scenario of ['accepted', 'other-clone', 'bare'] as const) {
  test(`main-copy link fixture parity: ${scenario}`, (t) => {
    const { root, mainApp, linkedApp } = repository(t, scenario === 'bare');
    let target = join(mainApp, '.qaren', 'actions');
    if (scenario === 'other-clone') {
      const other = join(root, 'other');
      execFileSync('git', ['clone', '-q', join(root, 'main'), other], { stdio: 'pipe' });
      target = join(other, 'apps', 'example', '.qaren', 'actions');
      mkdirSync(target, { recursive: true });
    }
    writeFileSync(join(target, 'welcome.yaml'), yaml);
    symlinkSync(target, join(linkedApp, '.qaren', 'actions'));
    assert.equal(
      resolveReadableActionCorpus(linkedApp).status,
      scenario === 'accepted' ? 'owned-directory' : 'refused',
    );
    if (scenario === 'accepted') assert.equal(loadBlock(linkedApp, 'welcome'), yaml);
    else assert.throws(() => loadBlock(linkedApp, 'welcome'), /Refusing/);
  });
}

// Intent: QaReN reads an app's Git state only from a checkout.
test('every Git question about a main-copy link reads checkouts only', (t) => {
  const { root, mainApp, linkedApp } = repository(t);
  symlinkSync(join(mainApp, '.qaren', 'actions'), join(linkedApp, '.qaren', 'actions'));
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin');
  const log = join(root, 'git.log');
  mkdirSync(bin);
  // The stand-in writes only into the folder named in it, and stops if that folder or the log is a link.
  const guard = `[ "$(cd -P -- '${root}' && pwd -P)" = '${root}' ] && [ ! -L '${log}' ] || exit 97`;
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\n${guard}\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`,
    {
      mode: 0o755,
    },
  );
  // Intent: a test stand-in never writes outside its own folder.
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-action-elsewhere-')));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  symlinkSync(join(elsewhere, 'git.log'), log);
  assert.equal(spawnSync(join(bin, 'git'), ['--version']).status, 97);
  assert.equal(existsSync(join(elsewhere, 'git.log')), false);
  unlinkSync(log);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });

  assert.equal(resolveReadableActionCorpus(linkedApp).status, 'owned-directory');

  const calls = readFileSync(log, 'utf8').trimEnd().split('\n');
  assert.ok(calls.length >= 5, calls.join('\n'));
  for (const call of calls) assert.match(call, /^-c safe\.bareRepository=explicit /);
});

test('saving a block refuses a main-copy link replaced during lock acquisition', (t) => {
  const { mainApp, linkedApp } = repository(t);
  const mainActions = join(mainApp, '.qaren', 'actions');
  const link = join(linkedApp, '.qaren', 'actions');
  symlinkSync(mainActions, link);
  const withLock = atomicWriter.withLock;
  t.mock.method(atomicWriter, 'withLock', (path: string, operation: () => unknown) => {
    unlinkSync(link);
    mkdirSync(link);
    return withLock(path, operation);
  });
  assert.throws(() => writeBlock(linkedApp, 'welcome', yaml), /changed/);
  assert.equal(existsSync(join(mainActions, 'welcome.yaml')), false);
  assert.equal(existsSync(join(link, 'welcome.yaml')), false);
});

for (const aliased of [false, true]) {
  test(`a linked worktree reads and writes blocks in its repository main app copy (aliased=${aliased})`, (t) => {
    const { root, mainApp, linkedApp } = repository(t);
    const mainActions = join(mainApp, '.qaren', 'actions');
    let target = mainActions;
    if (aliased) {
      const alias = join(root, 'main-alias');
      symlinkSync(join(root, 'main'), alias);
      target = join(alias, 'apps', 'example', '.qaren', 'actions');
    }
    symlinkSync(target, join(linkedApp, '.qaren', 'actions'));
    assert.equal(resolveReadableActionCorpus(linkedApp).status, 'owned-directory');
    assert.doesNotThrow(() => assertOwnedActionCorpus(linkedApp));
    assert.equal(writeBlock(linkedApp, 'welcome', yaml), 'written');
    assert.equal(readFileSync(join(mainActions, 'welcome.yaml'), 'utf8'), yaml);
    assert.equal(loadBlock(linkedApp, 'welcome'), yaml);
    assert.equal(loadBlock(mainApp, 'welcome'), yaml);
  });
}

test('ordinary real action directories remain readable and writable without Git', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-real-actions-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.qaren', 'actions'), { recursive: true });
  assert.equal(writeBlock(root, 'welcome', yaml), 'written');
  assert.equal(readFileSync(join(root, '.qaren', 'actions', 'welcome.yaml'), 'utf8'), yaml);
  assert.equal(loadBlock(root, 'welcome'), yaml);
});

test('saving a block initializes an absent real corpus', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-new-actions-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(writeBlock(root, 'welcome', yaml), 'written');
  assert.equal(loadBlock(root, 'welcome'), yaml);
});

for (const scenario of [
  'foreign-repository',
  'other-clone',
  'wrong-app',
  'chained',
  'dangling',
  'dangling-alias',
] as const) {
  test(`read and owned/write paths refuse a ${scenario} actions link with supported setup advice`, (t) => {
    const { root, mainApp, linkedApp } = repository(t);
    let target = join(mainApp, '.qaren', 'actions');
    if (scenario === 'foreign-repository' || scenario === 'other-clone') {
      const foreign = join(root, 'foreign');
      if (scenario === 'other-clone')
        execFileSync('git', ['clone', '-q', join(root, 'main'), foreign], { stdio: 'pipe' });
      else execFileSync('git', ['init', '-q', foreign]);
      target = join(foreign, 'apps', 'example', '.qaren', 'actions');
      mkdirSync(target, { recursive: true });
    } else if (scenario === 'wrong-app') {
      target = join(root, 'main', 'apps', 'other', '.qaren', 'actions');
      mkdirSync(target, { recursive: true });
    } else if (scenario === 'chained') {
      const real = join(root, 'real-actions');
      mkdirSync(real);
      rmSync(target, { recursive: true });
      symlinkSync(real, target);
    } else {
      rmSync(target, { recursive: true });
      if (scenario === 'dangling-alias') {
        const alias = join(root, 'main-alias');
        symlinkSync(join(root, 'main'), alias);
        target = join(alias, 'apps', 'example', '.qaren', 'actions');
      }
    }
    symlinkSync(target, join(linkedApp, '.qaren', 'actions'));
    const corpus = resolveReadableActionCorpus(linkedApp);
    assert.equal(corpus.status, 'refused');
    if (corpus.status !== 'refused') assert.fail('must refuse');
    assert.match(corpus.reason, /symlink.*Use a real directory.*this repository main copy/);
    if (scenario === 'dangling' || scenario === 'dangling-alias')
      assert.match(corpus.reason, /main copy has no actions directory yet/);
    assert.throws(() => assertOwnedActionCorpus(linkedApp), { message: corpus.reason });
    assert.throws(() => loadBlock(linkedApp, 'welcome'), { message: corpus.reason });
    assert.throws(() => writeBlock(linkedApp, 'welcome', yaml), {
      message: corpus.reason,
    });
  });
}

test('per-file symlinks stay refused inside an accepted main-copy corpus', (t) => {
  const { root, mainApp, linkedApp } = repository(t);
  const mainActions = join(mainApp, '.qaren', 'actions');
  symlinkSync(mainActions, join(linkedApp, '.qaren', 'actions'));
  const foreignFile = join(root, 'foreign.yaml');
  writeFileSync(foreignFile, yaml);
  symlinkSync(foreignFile, join(mainActions, 'welcome.yaml'));
  assert.throws(() => loadBlock(linkedApp, 'welcome'), /Refusing/);
  assert.throws(() => writeBlock(linkedApp, 'welcome', yaml), /Refusing/);
  assert.equal(readFileSync(foreignFile, 'utf8'), yaml);
});

test('read and write snapshots refuse a replaced accepted actions link', (t) => {
  const { root, mainApp, linkedApp } = repository(t);
  const link = join(linkedApp, '.qaren', 'actions');
  symlinkSync(join(mainApp, '.qaren', 'actions'), link);
  writeBlock(linkedApp, 'welcome', yaml);
  const context = openReadableActionLoadContext(linkedApp);
  assert.ok(context);
  const identity = captureOwnedActionPathIdentity(linkedApp);
  const foreign = join(root, 'foreign-actions');
  mkdirSync(foreign);
  unlinkSync(link);
  symlinkSync(foreign, link);
  assert.throws(() => assertReadableActionOperationUnchanged(context.operation), /replaced/);
  assert.equal(ownedActionPathIdentityMatches(identity), false);
});

test('a direct main-copy link refuses a target that escapes the main copy through an ancestor link', (t) => {
  const { root, mainApp, linkedApp } = repository(t);
  const target = join(mainApp, '.qaren', 'actions');
  symlinkSync(target, join(linkedApp, '.qaren', 'actions'));
  const elsewhere = join(root, 'elsewhere');
  renameSync(mainApp, elsewhere);
  symlinkSync(elsewhere, mainApp);
  assert.equal(resolveReadableActionCorpus(linkedApp).status, 'refused');
  assert.throws(() => assertOwnedActionCorpus(linkedApp), /symlink/);
  assert.throws(() => writeBlock(linkedApp, 'welcome', yaml), /symlink/);
});

function refusesTrackedLink(appRoot: string) {
  const corpus = resolveReadableActionCorpus(appRoot);
  assert.equal(corpus.status, 'refused');
  if (corpus.status !== 'refused') assert.fail('must refuse');
  assert.match(corpus.reason, /Git tracks this link/);
  assert.throws(() => assertOwnedActionCorpus(appRoot), { message: corpus.reason });
  assert.throws(() => loadBlock(appRoot, 'welcome'), { message: corpus.reason });
  assert.throws(() => writeBlock(appRoot, 'welcome', `${yaml}- back\n`), {
    message: corpus.reason,
  });
}

// Intent: a link belongs to whoever made it. One that Git tracks came with the branch; one that Git does not track was
// made by hand in this worktree, and only that one leads to the main copy.
test('a link that Git tracks under a name in another letter case is not used', (t) => {
  const { mainApp, linkedApp } = repository(t);
  const link = join(linkedApp, '.qaren', 'actions');
  const tracked = join(linkedApp, '.Qaren', 'actions');
  rmSync(dirname(link), { recursive: true });
  mkdirSync(dirname(tracked));
  symlinkSync(join(mainApp, '.qaren', 'actions'), tracked);
  git(linkedApp, 'add', '.Qaren/actions');
  // Where names in another letter case are other files, a hard link gives the one link both names.
  if (!existsSync(dirname(link))) {
    mkdirSync(dirname(link));
    linkSync(tracked, link);
  }
  refusesTrackedLink(linkedApp);
  assert.deepEqual(readdirSync(join(mainApp, '.qaren', 'actions')), []);
});

for (const [name, value] of [
  ['GIT_INDEX_FILE', 'another-index'],
  ['GIT_LITERAL_PATHSPECS', '1'],
  ['GIT_NOGLOB_PATHSPECS', '1'],
] as const) {
  test(`a tracked link is not used when ${name} is set`, (t) => {
    const { root, mainApp, linkedApp } = repository(t);
    symlinkSync(join(mainApp, '.qaren', 'actions'), join(linkedApp, '.qaren', 'actions'));
    git(linkedApp, 'add', '.qaren/actions');
    const before = process.env[name];
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
    process.env[name] = name === 'GIT_INDEX_FILE' ? join(root, value) : value;
    refusesTrackedLink(linkedApp);
  });
}

test('a main-copy link is refused when Git cannot read the index', (t) => {
  const { mainApp, linkedApp } = repository(t);
  symlinkSync(join(mainApp, '.qaren', 'actions'), join(linkedApp, '.qaren', 'actions'));
  const index = git(linkedApp, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim();
  writeFileSync(index, 'not an index');
  assert.throws(
    () => writeBlock(linkedApp, 'welcome', yaml),
    /symlink.*Use a real directory.*this repository main copy/,
  );
});

test('a main-copy link is refused in a .qaren folder that is a repository of its own', (t) => {
  const { mainApp, linkedApp } = repository(t);
  const folder = join(linkedApp, '.qaren');
  git(folder, 'init', '-q');
  symlinkSync(join(mainApp, '.qaren', 'actions'), join(folder, 'actions'));
  git(folder, 'add', 'actions');
  git(folder, 'commit', '-qm', 'link');
  git(linkedApp, 'add', '.qaren');
  assert.match(git(linkedApp, 'ls-files', '-s'), /^160000 /);
  assert.throws(
    () => writeBlock(linkedApp, 'welcome', yaml),
    /symlink.*Use a real directory.*this repository main copy/,
  );
  assert.deepEqual(readdirSync(join(mainApp, '.qaren', 'actions')), []);
});

for (const scenario of [
  'taken out of the index',
  'beside a link that another app tracks',
  'where Git tracks real blocks',
  'beside a tracked link that is gone',
  'beside a tracked link below a path that is now a file',
] as const) {
  test(`a hand-made main-copy link is used ${scenario}`, (t) => {
    const { mainApp, linkedApp } = repository(t);
    const mainActions = join(mainApp, '.qaren', 'actions');
    const link = join(linkedApp, '.qaren', 'actions');
    if (scenario === 'taken out of the index') {
      symlinkSync(mainActions, link);
      git(linkedApp, 'add', '.qaren/actions');
      git(linkedApp, 'commit', '-qm', 'link');
      git(linkedApp, 'rm', '-q', '--cached', '.qaren/actions');
    } else if (scenario === 'where Git tracks real blocks') {
      mkdirSync(link);
      writeFileSync(join(link, 'welcome.yaml'), yaml);
      git(linkedApp, 'add', '.qaren/actions');
      rmSync(link, { recursive: true });
      symlinkSync(mainActions, link);
    } else {
      const otherApp = join(dirname(linkedApp), 'other');
      mkdirSync(join(otherApp, '.qaren'), { recursive: true });
      symlinkSync(mainActions, join(otherApp, '.qaren', 'actions'));
      git(otherApp, 'add', '.qaren/actions');
      if (scenario !== 'beside a link that another app tracks')
        rmSync(otherApp, { recursive: true });
      if (scenario === 'beside a tracked link below a path that is now a file')
        writeFileSync(otherApp, 'a file\n');
      symlinkSync(mainActions, link);
    }
    assert.equal(resolveReadableActionCorpus(linkedApp).status, 'owned-directory');
    assert.equal(writeBlock(linkedApp, 'welcome', yaml), 'written');
    assert.equal(readFileSync(join(mainActions, 'welcome.yaml'), 'utf8'), yaml);
    assert.equal(loadBlock(linkedApp, 'welcome'), yaml);
  });
}

// Intent: `qaren pr` compares a pull request's inputs with those the checkout it starts from declares. A link that Git
// tracks there counts as no login block.
test('the login inputs of a checkout are read through its main-copy link only while Git does not track it', async (t) => {
  const { mainApp, linkedApp } = repository(t);
  const signIn = parsePlan(
    '### Sign in\n1. Fill "email" with input USERNAME\n2. Fill "password" with input PASSWORD',
  ).blocks![0];
  const saved = serializeBlock(
    signIn,
    ['email', 'password'].map((id, at) => ({
      block: signIn.slug,
      line: at + 2,
      outcome: 'pass' as const,
      selector: { id },
    })),
    { appId: 'com.example.app', platform: 'ios' },
  );
  assert.ok('yaml' in saved, JSON.stringify(saved));
  assert.equal(writeBlock(mainApp, 'sign-in', saved.yaml), 'written');
  symlinkSync(join(mainApp, '.qaren', 'actions'), join(linkedApp, '.qaren', 'actions'));
  const inventory = () =>
    parseInputPreflight(
      {
        v: 1,
        phase: 'input-inventory',
        plan: '1. Tap "Go"',
        platform: 'ios',
        appId: 'com.example.app',
        login: { slug: 'sign-in', source: { kind: 'owned', appRoot: linkedApp } },
      },
      scriptedJudge(() => assert.fail('unexpected model call')),
    );
  const reply = { ok: true, inputProtocol: 1 };
  assert.deepEqual(await inventory(), {
    ...reply,
    requiredInputs: ['PASSWORD', 'USERNAME'],
    loginSnapshot: { slug: 'sign-in', content: saved.yaml },
  });
  git(linkedApp, 'add', '.qaren/actions');
  assert.deepEqual(await inventory(), {
    ...reply,
    requiredInputs: [],
    loginSnapshot: { slug: 'sign-in', content: null },
  });
});

// Intent: a pull request run reads and saves steps only in its own worktree, never through a link. Each fixture is a
// real linked worktree, as `qaren pr` creates one.
for (const linked of ['actions', '.qaren', 'block', 'app'] as const) {
  test(`a pull request run follows no link at its ${linked}, and the main copy keeps its blocks`, (t) => {
    const { mainApp, linkedApp } = repository(t);
    const mainActions = join(mainApp, '.qaren', 'actions');
    const saved = join(mainActions, 'welcome.yaml');
    writeFileSync(saved, yaml);
    const ownActions = join(linkedApp, '.qaren', 'actions');
    if (linked === 'actions') symlinkSync(mainActions, ownActions);
    else if (linked === 'block') {
      mkdirSync(ownActions);
      symlinkSync(saved, join(ownActions, 'welcome.yaml'));
    } else {
      const path = linked === 'app' ? linkedApp : join(linkedApp, '.qaren');
      rmSync(path, { recursive: true });
      symlinkSync(linked === 'app' ? mainApp : join(mainApp, '.qaren'), path);
    }
    const refused = linked === 'block' ? /Refusing/ : /pull request run/;
    assert.throws(() => loadBlock(linkedApp, 'welcome', 'own-checkout'), refused);
    for (const slug of linked === 'block' ? ['welcome'] : ['welcome', 'added'])
      assert.throws(
        () => writeBlock(linkedApp, slug, yaml.replace('tapOn', 'doubleTapOn'), 'own-checkout'),
        refused,
      );
    assert.equal(readFileSync(saved, 'utf8'), yaml);
    assert.deepEqual(readdirSync(mainActions), ['welcome.yaml']);
  });
}

test('a pull request run refuses a link that replaces its own actions directory during a write', (t) => {
  const { mainApp, linkedApp } = repository(t);
  const mainActions = join(mainApp, '.qaren', 'actions');
  const ownActions = join(linkedApp, '.qaren', 'actions');
  assert.equal(writeBlock(linkedApp, 'welcome', yaml, 'own-checkout'), 'written');
  assert.equal(loadBlock(linkedApp, 'welcome', 'own-checkout'), yaml);
  const withLock = atomicWriter.withLock;
  t.mock.method(atomicWriter, 'withLock', (path: string, operation: () => unknown) =>
    withLock(path, () => {
      rmSync(ownActions, { recursive: true });
      symlinkSync(mainActions, ownActions);
      return operation();
    }),
  );
  assert.throws(
    () => writeBlock(linkedApp, 'welcome', `${yaml}- back\n`, 'own-checkout'),
    /changed/,
  );
  assert.deepEqual(readdirSync(mainActions), []);
});

const modules = {
  walk: new URL('../../dist/qa/walk.js', import.meta.url).href,
  wire: new URL('../../dist/qa/wire.js', import.meta.url).href,
  privacy: new URL('../../dist/qa/privacy.js', import.meta.url).href,
  fixtures: new URL('./qa/judgment-fixtures.ts', import.meta.url).href,
};

// The real request, walk and save; only the device session is scripted.
function walkThrough(appRoot: string, words: string, request: Record<string, unknown>) {
  const plan = `### Go\n1. Wait for "${words}"`;
  const payload = {
    runId: 'own-blocks',
    t0: Date.now(),
    walkBudgetMs: 10_000,
    attachBudgetMs: 10_000,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: 'ios',
    appId: 'com.example.app',
    appRoot,
    runDir: appRoot,
    lease: 'synthetic-lease',
    videoPolicy: 'non-strict',
    loginBlock: 'go',
    loginMarker: { text: 'Sign in' },
    target: {
      deviceId: 'synthetic',
      deviceName: 'Synthetic',
      metroPort: 8081,
      metroUrlForDevice: 'http://127.0.0.1:8081',
      worktree: appRoot,
    },
    ...request,
  };
  const line = JSON.stringify({ v: 1, runId: 'own-blocks', seq: 1, type: 'request', payload });
  const script = `
    import { mainRequest } from ${JSON.stringify(modules.walk)};
    import { parsePublicRequest } from ${JSON.stringify(modules.wire)};
    import { ObservedPrivacy } from ${JSON.stringify(modules.privacy)};
    import { element, screen, walker, scriptedJudge } from ${JSON.stringify(modules.fixtures)};
    process.env.QAREN_DEVICE_LEASE = 'synthetic-lease';
    const privacy = new ObservedPrivacy();
    const f = walker([], scriptedJudge(() => { throw new Error('unexpected model call'); }));
    f.deps.privacy = privacy;
    f.deps.videoPolicy = 'non-strict';
    f.deps.captureScreen = async () => screen([element('@save', 'Save'), element('@send', 'Send')]);
    await mainRequest(parsePublicRequest(${JSON.stringify(line)}), privacy, process.ppid, undefined, async (request, row) => {
      f.deps.row = row;
      return { deps: f.deps, admittedAtMs: request.t0, close: async () => {} };
    });
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, TYPESAFE_API_KEY: '' },
  });
  const lines = child.stdout.trim().split('\n');
  assert.equal(child.status, 0, child.stderr + child.stdout);
  return JSON.parse(lines.at(-1)!).payload;
}

test('a pull request run neither replays nor replaces a main-copy step, and an ordinary run still shares it', (t) => {
  const { mainApp, linkedApp } = repository(t);
  const saved = join(mainApp, '.qaren', 'actions', 'go.yaml');
  symlinkSync(join(mainApp, '.qaren', 'actions'), join(linkedApp, '.qaren', 'actions'));
  const ordinary = walkThrough(linkedApp, 'Save', {});
  assert.deepEqual(ordinary.blocksWritten, ['go']);
  const reviewed = readFileSync(saved, 'utf8');
  assert.match(reviewed, /"Save"/);

  for (const words of ['Save', 'Send']) {
    const pullRequest = walkThrough(linkedApp, words, {
      ownBlocksOnly: true,
      loginSnapshot: { slug: 'go', content: null },
    });
    assert.equal(pullRequest.verdict, 'PASS');
    assert.equal(pullRequest.blocks[0].source, 'discovered', words);
    assert.match(pullRequest.blocks[0].unsavable, /pull request run uses only a real/);
    assert.deepEqual(pullRequest.blocksWritten, []);
    assert.equal(readFileSync(saved, 'utf8'), reviewed, words);
  }

  assert.equal(walkThrough(linkedApp, 'Save', {}).blocks[0].source, 'replayed');
});

for (const state of ['staged', 'committed'] as const) {
  test(`an ordinary run walks its plan without saved blocks while its main-copy link is ${state}`, (t) => {
    const { mainApp, linkedApp } = repository(t);
    const mainActions = join(mainApp, '.qaren', 'actions');
    const saved = join(mainActions, 'go.yaml');
    symlinkSync(mainActions, join(linkedApp, '.qaren', 'actions'));
    assert.deepEqual(walkThrough(linkedApp, 'Save', {}).blocksWritten, ['go']);
    const reviewed = readFileSync(saved, 'utf8');
    git(linkedApp, 'add', '.qaren/actions');
    if (state === 'committed') git(linkedApp, 'commit', '-qm', 'link');

    for (const words of ['Save', 'Send']) {
      const run = walkThrough(linkedApp, words, {});
      assert.equal(run.verdict, 'PASS', words);
      assert.equal(run.blocks[0].source, 'discovered', words);
      assert.match(run.blocks[0].unsavable, /Git tracks this link/);
      assert.deepEqual(run.blocksWritten, []);
      assert.equal(readFileSync(saved, 'utf8'), reviewed, words);
    }
    assert.deepEqual(readdirSync(mainActions), ['go.yaml']);

    git(linkedApp, 'rm', '-q', '--cached', '.qaren/actions');
    assert.equal(walkThrough(linkedApp, 'Save', {}).blocks[0].source, 'replayed');
  });
}
