import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { SendLedger, withLedger } from '../../../dist/qa/fixture/send-ledger.js';
import { execFile, spawn } from '../../../dist/domain/cancellation.js';
import { promisify } from 'node:util';
import { execFileSync, spawnSync as runSync } from '../../../dist/device-exec.js';

const dir = () => mkdtempSync(join(tmpdir(), 'recovery-record-'));
const read = (path: string) =>
  readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
const tag = { role: 'after-press', line: 13 } as const;

test('interrupting the writer leaves a parseable prefix and the unmatched send visible', () => {
  const path = join(dir(), 'recovery-sends.jsonl');
  const module = new URL('../../../dist/qa/fixture/send-ledger.js', import.meta.url);
  const writer = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import { SendLedger } from '${module.href}';
    const record = new SendLedger();
    record.deadline('walk',performance.now() + 30000);
    if (!record.arm(process.argv[1],${JSON.stringify(tag)})) process.exit(1);
    record.intent({class:'runner-http',verb:'health',mutation:false})('received');
    record.intent({class:'runner-http',verb:'tap',mutation:true});
    process.kill(process.pid,'SIGKILL');
  `,
    path,
  ]);
  assert.equal(writer.signal, 'SIGKILL');
  const rows = read(path);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['clock', 'deadline', 'intent', 'outcome', 'intent'],
  );
  assert.deepEqual(
    rows.map((row) => row.seq),
    [1, 2, 3, 4, 5],
  );
  assert.equal(rows[3].send, rows[2].seq);
  assert.equal(rows[4].verb, 'tap');
  assert.ok(BigInt(rows[2].hostSend) <= BigInt(rows[3].hostRecv));
  assert.ok(rows[1].perf > 0 && BigInt(rows[1].host) > 0n);
});

test('recovery history never appends to another file or follows a substituted link', () => {
  const root = dir();
  const path = join(root, 'owned');
  writeFileSync(path, 'untouched');
  const link = join(root, 'link');
  symlinkSync(path, link);
  for (const name of [path, link]) assert.equal(new SendLedger().arm(name, tag), false);
  assert.equal(readFileSync(path, 'utf8'), 'untouched');
});

test('device commands see their own intent before running, with a separate outcome even on failure', async () => {
  const root = dir();
  const path = join(root, 'recovery-sends.jsonl');
  const adb = join(root, 'adb');
  const sim = join(root, 'xcrun');
  writeFileSync(
    adb,
    `#!/bin/sh
tail -1 "$HISTORY" | grep -q '"kind":"intent"' || exit 9
[ "$1" != install ] || exit 7
case "$2" in
  input) echo sent > "$HISTORY.sent"; exec /bin/sleep 10 ;;
  terminate) kill -TERM "$$" ;;
esac
echo observed
`,
    { mode: 0o700 },
  );
  symlinkSync(adb, sim);
  const opts = { env: { HISTORY: path, PATH: '/usr/bin:/bin' }, encoding: 'utf8' as const };
  const record = new SendLedger();
  assert.ok(record.arm(path, tag));
  await withLedger(record, async () => {
    assert.equal(
      execFileSync(sim, ['simctl', 'launch', 'private-device', 'private-app'], opts),
      'observed\n',
    );
    // Read before an Open link line; as a send it would say the app may have been changed.
    const appinfo = ['simctl', 'appinfo', 'private-device', 'private-app'];
    assert.equal(runSync(sim, appinfo, opts).status, 0);
    assert.equal(runSync(adb, ['shell', 'monkey', 'private-app'], opts).status, 0);
    assert.equal(
      (
        await promisify(execFile)(
          adb,
          ['-s', 'private-device', 'shell', 'pidof', 'private-app'],
          opts,
        )
      ).stdout,
      'observed\n',
    );
    await assert.rejects(promisify(execFile)(adb, ['install', 'private-file'], opts), { code: 7 });
    assert.deepEqual(await once(spawn(adb, ['forward', '--remove', 'tcp:9000'], opts), 'close'), [
      0,
      null,
    ]);
    // The device can receive input before its caller times out waiting for an exit status.
    assert.throws(
      () => execFileSync(adb, ['shell', 'input', 'tap', '10', '20'], { ...opts, timeout: 250 }),
      { code: 'ETIMEDOUT' },
    );
    assert.equal(readFileSync(`${path}.sent`, 'utf8'), 'sent\n');
    const terminate = ['simctl', 'terminate', 'private-device', 'private-app'];
    assert.equal(runSync(sim, terminate, opts).signal, 'SIGTERM');
    assert.deepEqual(await once(spawn(sim, terminate, opts), 'close'), [null, 'SIGTERM']);
    await assert.rejects(promisify(execFile)(sim, terminate, opts), { signal: 'SIGTERM' });
    const missing = join(root, 'missing', 'adb');
    const launchError = runSync(missing, ['devices'], opts).error;
    assert.ok(launchError && 'code' in launchError && launchError.code === 'ENOENT');
    assert.throws(() => execFileSync(missing, ['devices'], opts), { code: 'ENOENT' });
  });
  record.finish();
  const rows = read(path);
  assert.deepEqual(
    rows.filter((r) => r.kind === 'intent').map((r) => [r.verb, r.mutation]),
    [
      ['launch', true],
      ['appinfo', false],
      ['monkey', true],
      ['pidof', false],
      ['install', true],
      ['forward-remove', true],
      ['input', true],
      ['terminate', true],
      ['terminate', true],
      ['terminate', true],
      ['devices', false],
      ['devices', false],
    ],
  );
  assert.deepEqual(
    rows.filter((r) => r.kind === 'outcome').map((r) => r.outcome),
    [
      'ok',
      'ok',
      'ok',
      'ok',
      'failed',
      'ok',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'failed',
      'failed',
    ],
  );
  assert.ok(!JSON.stringify(rows).includes('private-'));
});

test('a late callback is still attributed to the item that started it, not the next step', async () => {
  const path = join(dir(), 'recovery-sends.jsonl');
  const record = new SendLedger();
  assert.ok(record.arm(path, tag));
  await withLedger(record, async () => {
    const startup = record.intent({ class: 'runner-http', verb: 'health', mutation: false });
    record.reads.enter(2, 13, false);
    const late = Promise.resolve().then(() =>
      record.intent({ class: 'runner-http', verb: 'snapshot', mutation: false })('received'),
    );
    record.reads.enter(3, 15, false);
    startup('received');
    await late;
    record.mark('next');
  });
  record.finish();
  const history = read(path);
  assert.deepEqual(
    history.filter((r) => r.kind === 'outcome').map((r) => [r.operation, r.line]),
    [
      [undefined, undefined],
      [2, 13],
    ],
  );
  assert.deepEqual(
    history
      .filter((r) => r.verb === 'snapshot' || r.kind === 'next')
      .map((r) => [r.operation, r.line]),
    [
      [2, 13],
      [3, 15],
    ],
  );
});

test('the walk origin, unreserved end and positive-row sample survive a refused session on iOS', () => {
  const root = dir();
  const path = join(root, 'recovery-sends.jsonl');
  const mod = (name: string) => new URL(`../../../dist/qa/${name}.js`, import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { SendLedger, withLedger } from '${mod('fixture/send-ledger')}';
    import { mainRequest, openSession } from '${mod('walk')}';
    import { parsePlan, preparePlan } from '${mod('plan')}';
    import { ObservedPrivacy } from '${mod('privacy')}';
    const record = new SendLedger();
    record.arm(process.argv[2],${JSON.stringify(tag)});
    process.on('exit',()=>record.finish());
    const plan = '1. Tap "Tasks"';
    const root=process.argv[1];
    const lease = process.env.QAREN_DEVICE_LEASE = 'test-walk:0123456789abcdef0123456789abcdef';
    const request = {runId:'test-walk',t0:Date.now()-4000,walkBudgetMs:60000,attachBudgetMs:10000,plan,prepared:preparePlan(plan,parsePlan(plan).blocks),platform:'ios',appSource:'installed',appId:'com.rndevagent.testapp',appRoot:root,runDir:root,lease,target:{deviceId:'reader',deviceName:'Simulator',metroPort:8081,metroUrlForDevice:'http://127.0.0.1:8081',worktree:root}};
    await withLedger(record,()=>mainRequest(request,new ObservedPrivacy(),process.ppid,undefined,async (...args)=>{
      args[1]({line:12,attempt:1,kind:'step',outcome:'pass',t:4100,block:'Tasks',text:'Open'});
      return openSession(...args,undefined,()=>async()=>{throw new Error('device reached')}, async()=>({active:true}));
    }));
  `,
      root,
      path,
    ],
    { encoding: 'utf8', timeout: 10000 },
  );
  assert.equal(child.status, 4, child.stderr);
  assert.equal(
    JSON.parse(child.stdout.trimEnd().split('\n').at(-1)!).payload.code,
    'BUSY_FOREIGN_FLOW',
  );
  const deadlines = read(path).filter((r) => r.kind === 'deadline');
  assert.deepEqual(
    deadlines.map((r) => r.term),
    ['walk', 'row', 'origin'],
  );
  const [walk, row, origin] = deadlines;
  assert.ok(origin.runOffset >= 4000 && origin.value > 0);
  assert.ok(
    walk.value - walk.perf <= 56001 && walk.value - walk.perf >= 60000 - origin.runOffset - 1,
  );
  assert.ok(row.value >= walk.perf && row.value <= origin.value);
  assert.equal(row.line, 12);
});
