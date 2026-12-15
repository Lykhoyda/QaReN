import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareReader, withFixture } from '../../../dist/qa/fixture/keys.js';
import { ledger } from '../../../dist/qa/fixture/send-ledger.js';

const app = 'com.rndevagent.testapp';
const nonce = randomBytes(32).toString('hex');

// A stray recovery switch must not change anything beyond one bounded Core hello.
for (const mode of [
  'unset',
  'no launch',
  'wrong app',
  'wrong launch',
  'refused',
  'silent',
  'bad mac',
  'oversize',
  'overflow',
  'target changed',
  'valid',
]) {
  test(`reader launch: ${mode}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'recovery-'));
    const path = join(dir, 'recovery-sends.jsonl');
    const sockets = new Set<Socket>();
    let accepts = 0;
    const peer = createServer((socket) => {
      accepts++;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('data', (data) => {
        assert.ok(!data.toString().includes(nonce));
        const hello = JSON.parse(data.toString());
        assert.equal(hello.role, 'core');
        assert.equal(hello.pid, process.pid);
        assert.ok(hello.birth > 0);
        assert.match(hello.c, /^[0-9a-f]{64}$/);
        if (mode === 'silent') return;
        const mac = createHmac('sha256', mode === 'bad mac' ? 'wrong' : nonce)
          .update(hello.instanceId + hello.c + 'core')
          .digest('hex');
        socket.end(
          `${mode === 'oversize' ? ' '.repeat(1024) : ''}${JSON.stringify({ mac, tag: { role: 'after-press', line: 13 } })}\n`,
        );
      });
    });
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      peer.close();
    });
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
    const { port } = peer.address();
    if (mode === 'refused') await new Promise<void>((done) => peer.close(() => done()));
    const value = `${nonce}:${port}`;
    const env = {
      ...(mode === 'unset' ? {} : { QAREN_RECOVERY_FIXTURE: value }),
      QAREN_RECOVERY_LEDGER: path,
      RN_QAREN_FIXTURE: 'stale',
      TEST_RUNNER_RN_QAREN_FIXTURE_PORT: 'stale',
      PATH: '/bin',
    };
    const connects: number[] = [];
    const connect = t.mock.method((await import('node:net')).Socket.prototype, 'connect');
    await withFixture(
      { appId: mode === 'wrong app' ? `${app}.other` : app, runDir: dir },
      async () => {
        assert.deepEqual(env, { PATH: '/bin' });
        assert.equal(accepts, 0);
        if (mode === 'no launch') return;
        if (mode === 'overflow') for (let i = 0; i < 5000; i++) ledger()?.deadline('row', i);
        else ledger()?.deadline('row', 123);
        assert.deepEqual(readdirSync(dir), []);
        const target = mode === 'wrong launch' ? `${app}.other` : app;
        for (let launch = 0; launch < 2; launch++) {
          const started = performance.now();
          const options = await prepareReader(target);
          const elapsed = performance.now() - started;
          connects.push(connect.mock.callCount());
          if (mode === 'silent' && launch === 0) {
            assert.ok(elapsed >= 180 && elapsed < 350, `one 200 ms deadline, observed ${elapsed}`);
          }
          if (mode === 'refused') assert.ok(elapsed < 180);
          if (mode === 'target changed' && launch === 1) {
            assert.equal(await prepareReader(`${app}.other`), undefined);
            assert.equal(await prepareReader(app), undefined);
          } else if (mode === 'valid' || mode === 'target changed') {
            assert.deepEqual(options.android, ['-e', 'RN_QAREN_FIXTURE', value]);
            assert.deepEqual(options.ios, {
              RN_QAREN_FIXTURE: value,
              TEST_RUNNER_RN_QAREN_FIXTURE: value,
            });
          } else assert.equal(options, undefined);
        }
      },
      env,
    );
    const attempted = [
      'silent',
      'bad mac',
      'oversize',
      'target changed',
      'valid',
      'refused',
    ].includes(mode);
    assert.deepEqual(connects, mode === 'no launch' ? [] : attempted ? [1, 1] : [0, 0]);
    assert.equal(accepts, attempted && mode !== 'refused' ? 1 : 0);
    if (mode === 'target changed') {
      const history = readFileSync(path, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.ok(
        !history.some((event) => event.kind === 'end'),
        'a target mismatch cannot certify a partial history',
      );
      return;
    }
    if (mode !== 'valid') return assert.deepEqual(readdirSync(dir), []);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const bytes = readFileSync(path, 'utf8');
    assert.ok(!bytes.includes(nonce));
    const records = bytes
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(records[0].kind, 'clock');
    assert.ok(
      records.some((row) => row.kind === 'deadline' && row.term === 'row' && row.value === 123),
    );
    assert.equal(records.at(-1).kind, 'end');
  });
}
