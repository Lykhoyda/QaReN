import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { recordDecoded, readerFetch } from '../../../dist/runners/reader-fetch.js';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SendLedger, withLedger } from '../../../dist/qa/fixture/send-ledger.js';
import {
  runAndroid,
  _setAndroidRunnerStateForTest,
} from '../../../dist/runners/qaren-android-runner-client.js';
import { runIOS, _setRunnerStateForTest } from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
} from '../../../dist/runners/protocol.js';

// A lost read may recover via status or a new ID, never by tagging a second send.
for (const ios of [true, false]) {
  test(`${ios ? 'iOS' : 'Android'}: correlate health, lost replies, journal hits and resends without storing values`, async (t) => {
    const path = join(mkdtempSync(join(tmpdir(), 'recovery-http-')), 'recovery-sends.jsonl');
    const records = () =>
      readFileSync(path, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
    const sent: {
      command: string;
      commandId?: string;
      qaReadRole?: string;
      qaReadLine?: number;
    }[] = [];
    const prefixes: string[] = [];
    const generation = randomUUID();
    const header = (i: number) =>
      `1;g=${generation};p=123;b=64;s=${i};r=${i};d=0;t=0;x=0;u=100;v=120;tap=1,1,0`;
    let captures = 0;
    const peer = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = body ? JSON.parse(body) : { command: 'health' };
      sent.push(request);
      prefixes.push(records().at(-1)?.verb);
      const n = sent.length;
      if (n !== 1)
        res.setHeader('Qaren-Receipt', n === 4 ? 'not-a-receipt-private-value' : header(n));
      if (request.command === 'health')
        return res.end(
          JSON.stringify({
            ok: true,
            protocolVersion: 2,
            commands: ios ? REQUIRED_IOS_COMMANDS : REQUIRED_ANDROID_COMMANDS,
            capabilities: [
              ...(ios ? REQUIRED_IOS_FEATURES : REQUIRED_ANDROID_FEATURES),
              'QA_READ_ONLY_V1',
            ],
          }),
        );
      const snapshot = { ok: true, v: 2, data: { nodes: [], keyboardVisible: false } };
      if (request.command === 'snapshot' && ++captures <= 2) return res.destroy();
      if (request.command === 'status')
        return res.end(
          JSON.stringify({
            ok: true,
            v: 2,
            data: {
              commandId: request.commandId,
              state: 'completed',
              ...(captures === 1 ? { result: snapshot, fromJournal: true } : {}),
            },
          }),
        );
      res.end(JSON.stringify(snapshot));
    });
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
    t.after(() => {
      _setRunnerStateForTest(null);
      _setAndroidRunnerStateForTest(null);
      peer.closeAllConnections();
      peer.close();
    });
    const { port } = peer.address();
    const app = 'com.rndevagent.testapp';
    const state = {
      pid: process.pid,
      deviceId: 'private-device',
      bundleId: app,
      startedAt: new Date().toISOString(),
      capability: 'private-capability',
    };
    if (ios) _setRunnerStateForTest({ ...state, port });
    else
      _setAndroidRunnerStateForTest({
        ...state,
        hostPort: port,
        devicePort: 22089,
        schemaVersion: 1,
        protocolVersion: 2,
      });
    const record = new SendLedger();
    const tag = { role: 'after-press', line: 13 } as const;
    assert.ok(record.arm(path, tag));
    await withLedger(record, async () => {
      record.reads.enter(1, 13, false);
      record.reads.completed(tag.role);
      for (let i = 0; i < 2; i++) {
        const result = await record.reads.capture(tag.role, () =>
          (ios ? runIOS : runAndroid)({ command: 'snapshot', qaReadOnly: true, bundleId: app }),
        );
        assert.equal(result.isError, undefined);
      }
    });
    record.finish();
    assert.deepEqual(
      sent.map((r) => r.command),
      ['health', 'snapshot', 'status', 'health', 'snapshot', 'status', 'snapshot'],
    );
    assert.equal(sent[1].commandId, sent[2].commandId);
    assert.notEqual(sent[4].commandId, sent[6].commandId);
    assert.deepEqual(
      prefixes,
      sent.map((r) => r.command),
    );
    assert.deepEqual(
      sent.filter((r) => r.qaReadRole).map((r) => [r.qaReadRole, r.qaReadLine, r.commandId]),
      [[tag.role, tag.line, sent[1].commandId]],
    );
    const rows = records();
    assert.equal(rows.filter((r) => r.kind === 'tagged').length, 1);
    const intents = rows.filter((r) => r.kind === 'intent');
    assert.deepEqual(
      intents.map((r) => r.commandId),
      sent.map((r) => r.commandId),
    );
    assert.deepEqual(
      intents.filter((r) => r.resend).map((r) => r.commandId),
      [sent[6].commandId],
    );
    assert.deepEqual(
      rows.filter((r) => r.kind === 'outcome').map((r) => r.receipt),
      ['absent', 'absent', header(3), 'invalid', 'absent', header(6), header(7)],
    );
    assert.deepEqual(
      rows.filter((r) => r.fromJournal).map((r) => r.commandId),
      [sent[1].commandId],
    );
    assert.ok(!JSON.stringify(rows).includes('private-'));
  });
}

test('only a correlated, decodable status result counts as journal evidence', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'status-journal-')), 'recovery-sends.jsonl');
  const record = new SendLedger();
  assert.ok(record.arm(path, { line: 13, role: 'after-press' }));
  const commandId = `c-${randomUUID()}`;
  const body = { command: 'status', commandId };
  await withLedger(record, async () => {
    const data = { state: 'completed', commandId, fromJournal: true, result: { ok: true, v: 2 } };
    recordDecoded(body, { ok: false, data });
    recordDecoded(body, { ok: true, data: { ...data, commandId: `c-${randomUUID()}` } });
    recordDecoded(body, { ok: true, data: { ...data, result: 'private-value' } });
    recordDecoded(body, { ok: true, data: { ...data, state: 'unknown' } });
    recordDecoded(body, {
      ok: true,
      data: { ...data, state: 'failed', result: { ok: false, v: 2 } },
    });
  });
  record.finish();
  const rows = readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    rows.filter((row) => row.kind === 'decoded').map((row) => row.fromJournal),
    [false, false, false, false, true],
  );
});

test('a rejected final keyboard check or prior cancellation leaves no HTTP intent or tag', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'keyboard-check-')), 'recovery-sends.jsonl');
  const record = new SendLedger();
  assert.ok(record.arm(path, { line: 16, role: 'after-blur' }));
  const stop = new Error('admission lost');
  let calls = 0;
  const send = async () => {
    calls++;
    return new Response();
  };
  await withLedger(record, async () => {
    record.reads.enter(1, 16, false);
    record.reads.completed('after-blur');
    await record.reads.capture('after-blur', async () => {
      const body = {
        command: 'snapshot',
        commandId: `c-${randomUUID()}`,
        appBundleId: 'com.rndevagent.testapp',
        qaReadOnly: true,
      };
      for (const signal of [AbortSignal.abort(stop), new AbortController().signal]) {
        await assert.rejects(
          async () =>
            readerFetch(send, 'http://127.0.0.1/command', { signal }, body, false, () => {
              throw stop;
            }),
          stop,
        );
      }
    });
  });
  record.finish();
  assert.equal(calls, 0);
  assert.deepEqual(
    readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line).kind),
    ['clock', 'end'],
  );
});
