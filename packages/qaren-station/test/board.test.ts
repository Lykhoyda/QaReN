// Intent: the approved station plan's board rows. Everyone the tailnet allows sees what the
// station is doing: waiting, planning, running, reporting and finished-today jobs with number,
// handle, stage, steps, time, verdict, plan source and link, and one health line. The page follows
// the station without a reload, listens on 127.0.0.1 only, changes nothing, and shows no title,
// plan, screen or step text. It never shares the webhook's port, which a tunnel may make public.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseConfig } from '../src/config.ts';
import type { Board } from '../src/board/view.ts';
import { freePort, head, Mac } from './harness.ts';

const watched = JSON.parse(
  readFileSync(new URL('./fixtures/watch.json', import.meta.url), 'utf8'),
) as { steps: { text: string }[] };

async function macWithBoard(t: TestContext, overrides: Record<string, unknown> = {}) {
  const port = await freePort();
  const mac = new Mac(t, { board: { port }, ...overrides });
  return { mac, port };
}

async function board(port: number): Promise<Board> {
  const response = await fetch(`http://127.0.0.1:${port}/board.json`);
  assert.equal(response.status, 200);
  return (await response.json()) as Board;
}

async function boardWhen(mac: Mac, port: number, what: string, met: (b: Board) => boolean) {
  let seen: Board | null = null;
  await mac.until(what, () => {
    void board(port).then(
      (b) => (seen = b),
      () => undefined,
    );
    return seen !== null && met(seen);
  });
  return seen! as Board;
}

test('the board puts each job in its lane with its numbers, and no text from the run', async (t) => {
  const { mac, port } = await macWithBoard(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'), '2026-12-19T10:00:00Z');
  mac.label(13, head('b'), '2026-12-19T10:01:00Z');
  mac.start();

  const live = await boardWhen(
    mac,
    port,
    'a running job with its steps, and the health facts',
    (b) =>
      Boolean(b.lanes.running[0]?.steps) &&
      b.health.simulator !== 'unknown' &&
      b.health.qaren !== null,
  );
  const running = live.lanes.running[0]!;
  assert.equal(running.pr, 12);
  assert.equal(running.author, 'colleague');
  assert.equal(running.planSource, 'default');
  assert.deepEqual(running.steps, {
    total: 3,
    passed: 2,
    failed: 0,
    running: 1,
    stage: 'steps',
  });
  assert.equal(running.endedAt, null);
  assert.equal(running.since, mac.jobs(12)[0]!.attempts[0]!.startedAt);
  assert.deepEqual(
    live.lanes.waiting.map((row) => [row.pr, row.since]),
    [[13, '2026-12-19T10:01:00Z']],
  );
  assert.deepEqual(live.health.simulator, 'booted');
  assert.equal(live.health.qaren, '2.7.0-dev.0123456789ab');
  assert.equal(live.health.lastPollFailed, false);
  assert.ok(live.health.lastPollAt);

  mac.flag('release');
  const after = await boardWhen(
    mac,
    port,
    'both reported, with all their steps',
    (b) =>
      b.lanes.finished.length === 2 &&
      b.lanes.finished.every((row) => row.steps !== null && row.steps.running === 0),
  );
  for (const row of after.lanes.finished) {
    assert.equal(row.outcome, 'PASS');
    assert.deepEqual(row.steps, {
      total: 8,
      passed: 8,
      failed: 0,
      running: 0,
      stage: null,
    });
    assert.equal(row.link, mac.jobs(row.pr)[0]!.reportUrl);
    assert.ok(Date.parse(row.endedAt!) >= Date.parse(row.since));
  }

  const text = JSON.stringify(after);
  for (const step of watched.steps) assert.equal(text.includes(step.text), false, step.text);
  assert.equal(text.includes('Default plan'), false);
});

// Intent: a job's elapsed time counts from when the station began work on it, through planning
// and running alike, so it never jumps back when the run starts.
test('a job keeps the time it entered planning once it runs', async (t) => {
  const { mac, port } = await macWithBoard(t);
  mac.flag('hold-planning');
  mac.label(14, head('c'));
  mac.start();
  await mac.untilEvent('planning 14');
  const planning = await boardWhen(
    mac,
    port,
    'the planning row',
    (b) => b.lanes.planning.length > 0,
  );
  const entered = mac.jobs(14)[0]!.stageSince;
  assert.equal(planning.lanes.planning[0]!.since, entered);
  mac.flag('release');
  const finished = await boardWhen(
    mac,
    port,
    'the finished row',
    (b) => b.lanes.finished.length > 0,
  );
  assert.equal(finished.lanes.finished[0]!.since, entered);
});

test('a note, a report after a refused first run and a paused station read as they are', async (t) => {
  const { mac, port } = await macWithBoard(t);
  mac.behave(12, { refuse: { code: 'BUILD_FAILED', phase: 'build' } });
  mac.behave(13, { refuse: { code: 'CORE_SPAWN_FAILED', phase: 'core' }, appStarted: true }, {});
  mac.label(12, head('a'), '2026-12-19T10:00:00Z');
  mac.label(13, head('b'), '2026-12-19T10:01:00Z');
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.untilStage(13, 'done');
  // The second run's report answers the request, whatever the first run left in the job.
  assert.equal(mac.jobs(13)[0]!.attempts[0]!.refusal?.code, 'CORE_SPAWN_FAILED');

  const ended = await board(port);
  const byPr = new Map(ended.lanes.finished.map((row) => [row.pr, row]));
  assert.equal(byPr.get(12)!.outcome, 'noted');
  assert.equal(byPr.get(12)!.refusalCode, 'BUILD_FAILED');
  assert.equal(byPr.get(12)!.link, mac.jobs(12)[0]!.noteUrl);
  assert.equal(byPr.get(13)!.outcome, 'PASS');
  assert.equal(byPr.get(13)!.refusalCode, null);
  assert.equal(byPr.get(13)!.attempt, 2);

  mac.flag('doctor-fails');
  mac.label(14, head('c'));
  const paused = await boardWhen(mac, port, 'the pause', (b) => b.health.pause !== null);
  assert.equal(paused.health.pause!.cause, 'preflight');
  assert.equal(paused.health.pause!.since, mac.state()!.pause!.since);
  assert.deepEqual(
    paused.lanes.waiting.map((row) => row.pr),
    [14],
  );
});

test('the board changes nothing and answers on 127.0.0.1 only', async (t) => {
  const { mac, port } = await macWithBoard(t);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  const before = readFileSync(join(mac.root, 'state/station.json'), 'utf8');

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const path of ['/', '/board.json']) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: '{}' });
      assert.equal(response.status, 405, `${method} ${path}`);
      assert.equal(response.headers.get('allow'), 'GET, HEAD');
      assert.equal(await response.text(), '');
    }
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/station.json`)).status, 404);
  await mac.settled();
  assert.equal(readFileSync(join(mac.root, 'state/station.json'), 'utf8').length > 0, true);
  assert.deepEqual(
    JSON.parse(readFileSync(join(mac.root, 'state/station.json'), 'utf8')).jobs,
    JSON.parse(before).jobs,
  );

  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  const html = await page.text();
  assert.doesNotMatch(html, /<(form|button|input|select|textarea)\b/i);
  const script = await (await fetch(`http://127.0.0.1:${port}/board.js`)).text();
  assert.doesNotMatch(script, /method\s*:|<(form|button|input)/i);
  assert.match(script, /fetch\('\/board\.json'/);

  const outside = Object.values(networkInterfaces())
    .flat()
    .filter((address) => address && address.family === 'IPv4' && !address.internal);
  for (const address of outside) {
    await assert.rejects(fetch(`http://${address!.address}:${port}/board.json`), address!.address);
  }
});

// Intent: the board answers only the names a browser uses for it, 127.0.0.1, localhost and
// Tailscale's `.ts.net` names, so a page that points its own name at 127.0.0.1 cannot read it.
test('the board answers only 127.0.0.1, localhost and Tailscale names', async (t) => {
  const { mac, port } = await macWithBoard(t);
  mac.start();
  await boardWhen(mac, port, 'the board', () => true);
  const ask = (host: string, path = '/board.json') =>
    new Promise<{ status: number; body: string; connection: string | undefined }>((done, fail) => {
      const request = get({ host: '127.0.0.1', port, path, headers: { host } }, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () =>
          done({ status: response.statusCode!, body, connection: response.headers.connection }),
        );
      });
      request.on('error', fail);
    });
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, 'station.tail1234.ts.net:9443']) {
    const answer = await ask(host);
    assert.equal(answer.status, 200, host);
    assert.equal(JSON.parse(answer.body).schema, 'qaren-station-board/1', host);
    assert.equal(answer.connection, 'close', host);
  }
  for (const host of ['evil.example', 'station.ts.net.evil.example', 'ts.net']) {
    const answer = await ask(host);
    assert.deepEqual([answer.status, answer.body], [421, ''], host);
  }
  assert.deepEqual([(await ask(`127.0.0.1:${port}`, '/favicon.ico')).status], [204]);
});

test("the webhook's port answers no board path", async (t) => {
  const port = await freePort();
  const { mac, port: boardPort } = await macWithBoard(t);
  const secretFile = join(mac.root, 'webhook-secret');
  writeFileSync(secretFile, 'a-shared-secret-of-enough-length-0123456789\n', { mode: 0o600 });
  const config = JSON.parse(readFileSync(mac.config, 'utf8'));
  config.webhook = { port, path: '/github', secretFile };
  writeFileSync(mac.config, JSON.stringify(config));
  mac.start();
  await mac.until('the listener', () => mac.state()?.webhook?.listening === true);
  await board(boardPort);

  for (const path of ['/', '/board.json', '/board.js', '/board.css']) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(response.status, 404, path);
    assert.equal(await response.text(), '');
  }
});

test('a board on the webhook port is refused before the station starts', () => {
  const base = {
    repository: 'owner/app',
    app: '/station/app',
    qarenConfig: '/station/app.yaml',
    qaren: '/station/qaren',
    qarenHome: '/station/home',
    device: '00000000-0000-4000-8000-000000000001',
    state: '/station/state',
    defaultPlan: '/station/default.md',
    webhook: { port: 8787, path: '/github', secretFile: '/station/secret' },
  };
  assert.throws(() => parseConfig({ ...base, board: { port: 8787 } }), /differ from webhook/);
  assert.equal(parseConfig({ ...base, board: { port: 8788 } }).board?.port, 8788);
});
