// Intent: GitHub's own call starts the work at once, polling does it when no call comes, and
// nobody else who finds the public address can make the station do anything.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { head, Mac } from './harness.ts';

const SECRET = 'a-shared-secret-of-enough-length-0123456789';
const PATH = '/github';

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, 'close');
  return port;
}

// Polling looks once at the start and then not again within a test, unless the test says so.
async function macWithWebhook(t: TestContext, overrides: Record<string, unknown> = {}) {
  const port = await freePort();
  const mac = new Mac(t, { pollSeconds: 600, ...overrides });
  const secretFile = join(mac.root, 'webhook-secret');
  writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  const config = JSON.parse(readFileSync(mac.config, 'utf8'));
  config.webhook = { port, path: PATH, secretFile };
  writeFileSync(mac.config, JSON.stringify(config));
  return { mac, port, secretFile };
}

async function listening(mac: Mac): Promise<void> {
  mac.start();
  await mac.until('the listener', () => mac.state()?.webhook?.listening === true);
  await mac.until('the first look', () => Boolean(mac.state()?.lastPollAt));
}

const recorded = readFileSync(new URL('./fixtures/labeled.json', import.meta.url), 'utf8');

const labelCall = (mac: Mac, number: number, label = 'needs-qa'): string => {
  const { repository } = JSON.parse(readFileSync(mac.config, 'utf8'));
  const call = JSON.parse(recorded);
  call.number = call.pull_request.number = number;
  call.pull_request.head.sha = mac.pr(number).head;
  call.label.name = label;
  call.repository.full_name = repository;
  return JSON.stringify(call);
};

const sign = (body: string, secret = SECRET): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

async function call(
  port: number,
  body: string,
  { path = PATH, method = 'POST', signature = sign(body) as string | null } = {},
): Promise<number> {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      ...(signature ? { 'x-hub-signature-256': signature } : {}),
    },
    ...(method === 'POST' ? { body } : {}),
  });
  return answer.status;
}

test('the calls in these tests are signed the way GitHub documents it', () => {
  assert.equal(
    sign('Hello, World!', "It's a Secret to Everybody"),
    'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
  );
});

test("GitHub's call makes the job at once, and calling again makes no second one", async (t) => {
  const { mac, port } = await macWithWebhook(t);
  await listening(mac);
  mac.label(12, head('a'));
  const body = labelCall(mac, 12);
  assert.deepEqual(await Promise.all([call(port, body), call(port, body)]), [202, 202]);
  await mac.untilStage(12, 'done');
  mac.label(13, head('b'));
  assert.equal(await call(port, labelCall(mac, 13)), 202);
  await mac.untilStage(13, 'done');
  assert.equal(await call(port, body), 202);
  await mac.until('the look after the repeated call', () => mac.events('look').length >= 4);

  assert.deepEqual(
    mac.jobs().map((job) => [job.pr, job.noticedBy]),
    [
      [12, 'webhook'],
      [13, 'webhook'],
    ],
  );
  assert.equal(mac.comments(12).length, 1);
});

test('a call that arrives while the station is looking brings another look', async (t) => {
  const { mac, port } = await macWithWebhook(t);
  mac.change((world) => (world.lookMs = 700));
  await listening(mac);
  mac.label(12, head('a'));
  const first = labelCall(mac, 12);
  const looks = mac.events('look').length;
  await call(port, first);
  await mac.untilEvent('look', looks + 1);
  mac.label(13, head('b'));
  await call(port, labelCall(mac, 13));
  await mac.untilStage(13, 'done');
});

test('a call is answered while the state file cannot be written', async (t) => {
  const { mac, port } = await macWithWebhook(t, { pollSeconds: 0.2 });
  await listening(mac);
  // The station writes this name first, so a folder there refuses every save like a full disk.
  const blocked = join(mac.root, 'state/station.json.next');
  mkdirSync(blocked);
  mac.label(12, head('a'));
  assert.equal(await call(port, labelCall(mac, 12)), 202);
  rmSync(blocked, { recursive: true });
  await mac.untilStage(12, 'done');
  assert.equal(mac.comments(12).length, 1);
});

test('a missed call is picked up by the next poll', async (t) => {
  const { mac } = await macWithWebhook(t, { pollSeconds: 0.2 });
  await listening(mac);
  mac.label(12, head('a'));
  await mac.untilStage(12, 'done');
  assert.equal(mac.jobs(12)[0]!.noticedBy, 'poll');
});

test('polling alone does the work while the listener cannot start, which then starts', async (t) => {
  const { mac, port } = await macWithWebhook(t, { pollSeconds: 0.2 });
  const other = createServer().listen(port, '127.0.0.1');
  t.after(() => other.close());
  await once(other, 'listening');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  assert.equal(mac.state()!.webhook!.listening, false);
  assert.match(mac.state()!.webhook!.error!, /EADDRINUSE/);
  other.close();
  await mac.until('the listener', () => mac.state()!.webhook!.listening);
  assert.equal(mac.state()!.webhook!.error, null);
});

test('a signed call is only a hint: without the label on GitHub nothing starts', async (t) => {
  const { mac, port } = await macWithWebhook(t);
  await listening(mac);
  mac.label(12, head('a'));
  const body = labelCall(mac, 12);
  mac.change(({ pullRequests }) => (pullRequests[0]!.label = false));
  const looks = mac.events('look').length;
  assert.equal(await call(port, body), 202);
  await mac.until('the look', () => mac.events('look').length > looks);
  await mac.kill('SIGTERM');
  assert.deepEqual(mac.jobs(), []);
});

test('every other call is refused and does not even cause a look', async (t) => {
  const { mac, port } = await macWithWebhook(t);
  await listening(mac);
  mac.label(12, head('a'));
  const body = labelCall(mac, 12);
  const large = JSON.stringify({ ...JSON.parse(body), padding: 'x'.repeat(1024 * 1024) });
  const statuses = {
    unsigned: await call(port, body, { signature: null }),
    'signed with another secret': await call(port, body, { signature: sign(body, 'guess') }),
    'signature of another body': await call(port, body, { signature: sign(`${body} `) }),
    'a short signature': await call(port, body, { signature: 'sha256=ab' }),
    'another path': await call(port, body, { path: '/status' }),
    'a longer path': await call(port, body, { path: `${PATH}/x` }),
    'a query': await call(port, body, { path: `${PATH}?x=1` }),
    'another method': await call(port, body, { method: 'GET' }),
    'too large': await announced(port, large.length, sign(large)),
    'too large without saying so': await streamed(port, large, sign(large)),
    'signed but not JSON': await call(port, 'payload=1'),
    // Signed calls about something else are accepted and ignored.
    'another label': await call(port, labelCall(mac, 12, 'bug')),
    'another repository': await call(
      port,
      body.replace(/"full_name":"owner\//, '"full_name":"other/'),
    ),
  };
  assert.deepEqual(statuses, {
    unsigned: 401,
    'signed with another secret': 401,
    'signature of another body': 401,
    'a short signature': 401,
    'another path': 404,
    'a longer path': 404,
    'a query': 404,
    'another method': 405,
    'too large': 413,
    'too large without saying so': 413,
    'signed but not JSON': 400,
    'another label': 202,
    'another repository': 202,
  });
  await mac.kill('SIGTERM');
  assert.equal(mac.events('look').length, 1);
  assert.deepEqual(mac.jobs(), []);
  // One line for a whole minute of strangers.
  assert.equal(mac.output.match(/refused a call/g)!.length, 1);
});

test('the secret is in no log, state file or tool environment', async (t) => {
  const { mac, port } = await macWithWebhook(t);
  await listening(mac);
  mac.label(12, head('a'));
  await call(port, labelCall(mac, 12), { signature: null });
  await call(port, labelCall(mac, 12));
  await mac.untilStage(12, 'done');
  const seen = [mac.output, JSON.stringify(mac.state()), ...mac.events()].join('\n');
  assert.match(seen, /webhook: listening on 127\.0\.0\.1/);
  assert.equal(seen.includes(SECRET), false);
});

test('a secret others can read keeps the listener off, and polling works', async (t) => {
  const { mac, secretFile } = await macWithWebhook(t, { pollSeconds: 0.2 });
  chmodSync(secretFile, 0o644);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  assert.match(mac.state()!.webhook!.error!, /chmod 600/);
  chmodSync(secretFile, 0o600);
  await mac.until('the listener', () => mac.state()!.webhook!.listening);
});

// Names its size and sends nothing: the answer must come before the body.
function announced(port: number, size: number, signature: string): Promise<number> {
  return send(port, { 'content-length': size, 'x-hub-signature-256': signature }, []);
}

function streamed(port: number, body: string, signature: string): Promise<number> {
  return send(port, { 'x-hub-signature-256': signature }, [body]);
}

async function send(
  port: number,
  headers: Record<string, string | number>,
  chunks: string[],
): Promise<number> {
  const call = httpRequest({ host: '127.0.0.1', port, path: PATH, method: 'POST', headers });
  // The station hangs up after its answer; only the answer matters here.
  call.on('error', () => {});
  call.flushHeaders();
  for (const chunk of chunks) call.write(chunk);
  const [answer] = await once(call, 'response');
  answer.resume();
  call.destroy();
  return answer.statusCode;
}
