import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { SendLedger, withLedger } from '../../../dist/qa/fixture/send-ledger.js';
import {
  sendWithTimeout,
  handleMessage,
  CDPRequestTimeoutError,
} from '../../../dist/cdp/transport.js';

test('CDP history precedes the socket send, never assumes an evaluation is a read, and retains uncertainty after timeout', async (t) => {
  const path = join(mkdtempSync(join(tmpdir(), 'recovery-cdp-')), 'recovery-sends.jsonl');
  const rows = () =>
    readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
  const peer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(peer, 'listening');
  const ws = new WebSocket(`ws://127.0.0.1:${peer.address().port}`);
  t.after(() => {
    ws.terminate();
    peer.close();
  });
  const pending = new Map();
  ws.on('message', (data) => handleMessage(data, pending, new Map()));
  const seen: number[] = [];
  peer.on('connection', (socket) =>
    socket.on('message', (data) => {
      const { id } = JSON.parse(data.toString());
      seen.push(rows().at(-1)?.commandId);
      if (id !== 3)
        socket.send(JSON.stringify({ id, result: { result: { type: 'boolean', value: true } } }));
    }),
  );
  await once(ws, 'open');
  const record = new SendLedger();
  assert.ok(record.arm(path, { role: 'after-blur', line: 16 }));
  let id = 0;
  const evaluate = (role?: string) =>
    sendWithTimeout(
      ws,
      pending,
      () => ++id,
      'Runtime.evaluate',
      { expression: 'private-expression' },
      role ? 2000 : 50,
      undefined,
      role,
    );
  await withLedger(record, async () => {
    await evaluate('read');
    await evaluate('blur');
    await assert.rejects(evaluate(), CDPRequestTimeoutError);
    await new Promise<void>((resolve, reject) =>
      setImmediate(() => evaluate('requestFault').then(() => resolve(), reject)),
    );
  });
  record.finish();
  assert.deepEqual(seen, [1, 2, 3, 4]);
  const history = rows();
  assert.deepEqual(
    history.filter((r) => r.kind === 'intent').map((r) => [r.cdpClass, r.mutation]),
    [
      ['read', false],
      ['blur', true],
      ['unclassified', true],
      ['requestFault', true],
    ],
  );
  assert.deepEqual(
    history.filter((r) => r.kind === 'outcome').map((r) => r.outcome),
    ['ok', 'ok', 'unknown', 'ok'],
  );
  assert.ok(!JSON.stringify(history).includes('private-expression'));
});

test('a pre-existing multiplexer cannot forward an unobserved action or put arbitrary method names into history', async (t) => {
  const { CDPMultiplexer } = await import('../../../dist/cdp/multiplexer.js');
  const path = join(mkdtempSync(join(tmpdir(), 'late-forward-')), 'recovery-sends.jsonl');
  const peer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(peer, 'listening');
  const mux = new CDPMultiplexer({ hermesUrl: `ws://127.0.0.1:${peer.address().port}` });
  t.after(async () => {
    await mux.stop();
    for (const client of peer.clients) client.terminate();
    peer.close();
  });
  const arrived: string[] = [];
  peer.on('connection', (socket) =>
    socket.on('message', (data) => {
      const { id, method } = JSON.parse(data.toString());
      arrived.push(method);
      socket.send(JSON.stringify({ id, result: {} }));
    }),
  );
  const port = await mux.start();
  const client = new WebSocket(`ws://127.0.0.1:${port}/${mux.token}`);
  await once(client, 'open');
  const record = new SendLedger();
  assert.ok(record.arm(path, { line: 13, role: 'after-press' }));
  const methods = ['Runtime.evaluate', 'Runtime.UnexpectedPrivateValue'];
  await withLedger(record, async () => {
    for (const method of methods) {
      const answer = once(client, 'message');
      client.send(JSON.stringify({ id: 42, method }));
      assert.equal(JSON.parse((await answer)[0].toString()).id, 42);
    }
  });
  client.terminate();
  record.finish();
  assert.deepEqual(arrived, methods);
  const bytes = readFileSync(path, 'utf8');
  const intents = bytes
    .trimEnd()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((r) => r.kind === 'intent');
  assert.deepEqual(
    intents.map((r) => [r.cdpClass, r.mutation]),
    [
      ['unclassified', true],
      ['consumer', false],
      ['unclassified', true],
      ['consumer', false],
    ],
  );
  assert.equal(intents[0].verb, methods[0]);
  assert.equal(intents[2].verb, 'unknown');
  assert.ok(!bytes.includes('UnexpectedPrivateValue'));
});
