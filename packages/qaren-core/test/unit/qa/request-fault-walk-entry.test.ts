import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parsePlan, preparePlan } from '../../../dist/qa/plan.js';

// The app's debugger connection is scripted; the real entry, walker, request fault session and wire execute.
const walk = new URL('../../../dist/qa/walk.js', import.meta.url).href;
const planModule = new URL('../../../dist/qa/plan.js', import.meta.url).href;
const privacyModule = new URL('../../../dist/qa/privacy.js', import.meta.url).href;
const faultsModule = new URL('../../../dist/qa/request-faults.js', import.meta.url).href;
const fixtures = new URL('./judgment-fixtures.ts', import.meta.url).href;

// unanswered: two final reads get no answer. answer-lost: the first runs in the app but its answer is
// lost. incomplete: the app answers without the unspent next rule. lapsed: the app reports its rules lapsed,
// which no renewal saw first. lapsed-answer-lost: that answer is lost once, and the read again returns it.
type End =
  | 'cleared'
  | 'unanswered'
  | 'answer-lost'
  | 'restarted'
  | 'incomplete'
  | 'lapsed'
  | 'lapsed-answer-lost';

function entry(end: End, root: string) {
  const script = `
    import { mainRequest } from ${JSON.stringify(walk)};
    import { parsePlan, preparePlan } from ${JSON.stringify(planModule)};
    import { ObservedPrivacy } from ${JSON.stringify(privacyModule)};
    import { RequestFaultSession } from ${JSON.stringify(faultsModule)};
    import { element, screen, walker, scriptedJudge } from ${JSON.stringify(fixtures)};
    const end = ${JSON.stringify(end)};
    const root = ${JSON.stringify(root)};
    let key;
    let finishes = 0;
    const counts = (matched, remaining) => [{ key, matched, remaining }];
    const session = new RequestFaultSession(async (expression) => {
      if (expression.includes('S.add(')) {
        key = JSON.parse(expression.match(/"key":("[^"]*")/)[1]);
        return { value: { state: 'ok', counts: counts(0, 1) } };
      }
      if (expression.includes('S.finish(')) {
        finishes += 1;
        if (end === 'unanswered') return { error: 'socket closed' };
        if (end === 'answer-lost') return finishes === 1 ? { error: 'socket closed' } : { value: { state: 'missing' } };
        if (end === 'restarted') return { value: { state: 'missing' } };
        if (end === 'incomplete') return { value: { state: 'ok', counts: [] } };
        if (end === 'lapsed' || (end === 'lapsed-answer-lost' && finishes > 1))
          return { value: { state: 'ok', counts: counts(0, 1), lapsed: true } };
        if (end === 'lapsed-answer-lost') return { error: 'socket closed' };
        return { value: { state: 'ok', counts: counts(1, 0) } };
      }
      if (expression.includes('S.renew(') || expression.includes('S.restore(')) return { error: 'unexpected' };
      return { value: { state: 'ok', fresh: true, fetch: true, fetchCanFail: true, xhr: true, xhrCanFail: true } };
    }, 'run-1', { every: () => () => {} });
    const privacy = new ObservedPrivacy();
    const f = walker([], scriptedJudge(() => { throw new Error('unexpected model call'); }));
    f.deps.privacy = privacy;
    f.deps.videoPolicy = 'non-strict';
    f.deps.captureScreen = async () => screen([element('@save', 'Save')]);
    f.deps.requestFaults = session;
    const plan = '1. Fail the next request to "/save" with status 503';
    const lease = 'synthetic-lease';
    process.env.QAREN_DEVICE_LEASE = lease;
    const request = { runId: 'synthetic-faults', t0: Date.now(), walkBudgetMs: 10000, attachBudgetMs: 10000, plan, prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'ios', appId: 'com.example.synthetic', appRoot: root, runDir: root, lease, videoPolicy: 'non-strict', target: { deviceId: 'synthetic', deviceName: 'Synthetic', metroPort: 8081, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: root } };
    await mainRequest(request, privacy, process.ppid, undefined, async (_request, row) => {
      f.deps.row = row;
      return { deps: f.deps, requestFaults: session, admittedAtMs: request.t0, close: async () => {} };
    });
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, TYPESAFE_API_KEY: '' },
  });
}

const rule = { line: 1, action: 'status', status: 503, scope: 'next', count: 1 };

for (const [end, exit, cleanup] of [
  ['cleared', 0, 'cleared'],
  ['unanswered', 4, 'lapsed'],
  ['answer-lost', 4, 'lapsed'],
  ['restarted', 4, 'reloaded'],
  ['incomplete', 4, 'cleared'],
  ['lapsed', 4, 'cleared'],
  ['lapsed-answer-lost', 4, 'cleared'],
] as const) {
  test(`a walk whose end finds the request fault count ${end} exits ${exit}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'qaren-request-fault-entry-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const child = entry(end, root);
    assert.equal(child.status, exit, child.stderr + child.stdout);
    const result = child.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .at(-1).payload;
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].outcome, 'pass');
    if (end === 'cleared') {
      assert.doesNotMatch(child.stderr, /request faults: .* found a next rule's count unknown/);
      assert.equal(result.verdict, 'PASS');
      assert.deepEqual(result.requestFaults, { rules: [{ ...rule, matched: 1 }], cleanup });
      return;
    }
    assert.equal(result.verdict, 'REFUSED');
    assert.equal(result.lease, 'synthetic-lease');
    if (end === 'lapsed' || end === 'lapsed-answer-lost') {
      assert.equal(result.code, 'REQUEST_FAULT_LAPSED');
      assert.match(result.message, /did not renew the request fault rules within 8 seconds/);
      assert.match(child.stderr, /request faults: the final read found that the rules had lapsed/);
      // A lapse keeps the exact total: no request was shaped before the gap.
      assert.deepEqual(result.requestFaults, {
        rules: [{ ...rule, matched: 0 }],
        cleanup,
        leaseExpired: true,
      });
      return;
    }
    assert.equal(result.code, 'REQUEST_FAULT_COUNT_UNKNOWN');
    assert.equal(result.lease, 'synthetic-lease');
    assert.match(
      result.message,
      end === 'unanswered' || end === 'answer-lost'
        ? /^the app gave no answer to the walk's final read of its counts, so how many requests the rule at line 1 shaped is unknown$/
        : end === 'incomplete'
          ? /^the app answered a count read without the rule, so how many requests the rule at line 1 shaped is unknown$/
          : /^the app's JavaScript restarted during the walk, so how many requests the rule at line 1 shaped is unknown$/,
    );
    // No read during the walk saw the loss; the core log names the final read.
    assert.match(child.stderr, /request faults: the final read found a next rule's count unknown/);
    // No total is given for the rule, so nothing reads it as a rule no request matched.
    assert.deepEqual(result.requestFaults, { rules: [rule], cleanup });
  });
}

// Intent: the ask that a fixture's content never leaves a run that answers from it, in either privacy mode. The real
// stdin reader, fixture table, walker, privacy and wire run; only the app's debugger and screen are scripted.
// A continued run answers nothing itself, but its app already shows the fixture's row.
for (const videoPolicy of ['strict', 'non-strict', 'continued'] as const)
  test(`a ${videoPolicy} run whose app holds a fixture lets none of it out`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'qaren-request-fixture-entry-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const marker = 'PRIVATE-MARKER-ALPHA';
    const continued = videoPolicy === 'continued';
    const plan = `1. ${continued ? 'Tap "Save"' : 'Answer the next request to "/items" with fixture "a.json"'}\n2. Tap "Save"\n✓ "Never shown"`;
    const script = `
      import { existsSync, writeFileSync } from 'node:fs';
      import { runWalkStdin, makeRequestFaultSession } from ${JSON.stringify(walk)};
      import { element, screen, walker, scriptedJudge } from ${JSON.stringify(fixtures)};
      await runWalkStdin(undefined, async (request, row, _start, _close, privacy) => {
        let text = ${JSON.stringify(continued ? JSON.stringify({ title: marker }) : undefined)};
        if (text) process.stderr.write('app says ' + text + '\\n');
        const session = makeRequestFaultSession(request, async (expression) => {
          if (expression.includes('S.add(')) {
            text = JSON.parse(expression.match(/"text":("(?:[^"\\\\]|\\\\.)*")/)[1]);
            process.stderr.write('app says ' + text + '\\n');
            return { value: { state: 'ok', counts: [] } };
          }
          return { value: { state: 'ok', counts: [], fresh: true, fetch: true, fetchCanFail: true, xhr: true, xhrCanFail: true } };
        });
        const f = walker([], scriptedJudge(() => { throw new Error('unexpected model call'); }));
        f.deps.row = row;
        f.deps.privacy = privacy;
        f.deps.videoPolicy = request.videoPolicy;
        f.deps.requestFaults = session;
        f.deps.screenshot = async (name) => { writeFileSync(request.runDir + '/' + name, 'pixels'); return name; };
        f.deps.captureScreen = async () => screen([element('@save', 'Save'), ...(text ? [element('@row', JSON.parse(text).title)] : [])]);
        return { deps: f.deps, requestFaults: session, admittedAtMs: request.t0, close: async () => { throw new Error('close ' + text); } };
      });
    `;
    const lease = 'synthetic-lease';
    const payload = {
      runId: 'synthetic-fixture',
      t0: Date.now(),
      walkBudgetMs: 10000,
      attachBudgetMs: 10000,
      plan,
      prepared: preparePlan(plan, parsePlan(plan).blocks!),
      platform: 'ios',
      appId: 'com.example.synthetic',
      appRoot: root,
      runDir: root,
      lease,
      videoPolicy: continued ? 'non-strict' : videoPolicy,
      target: {
        deviceId: 'synthetic',
        deviceName: 'Synthetic',
        metroPort: 8081,
        metroUrlForDevice: 'http://127.0.0.1:8081',
        worktree: root,
      },
      ...(continued
        ? { privateHistory: true, answeredRequests: true }
        : { requestFixtures: { 'a.json': JSON.stringify({ title: marker }) } }),
    };
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      input: `${JSON.stringify({ v: 1, runId: payload.runId, seq: 1, type: 'request', payload })}\n`,
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, TYPESAFE_API_KEY: '', QAREN_DEVICE_LEASE: lease },
    });
    const lines = child.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    // The step after the rule passed on the filled screen, so the marker did reach the walk.
    const rows = lines.filter((line) => line.type === 'row').map((line) => line.payload);
    assert.equal(rows.find((row) => row.line === 2)?.outcome, 'pass', child.stderr + child.stdout);
    assert.match(child.stderr, /private output withheld/);
    assert.equal((child.stdout + child.stderr).includes(marker), false, child.stdout);
    assert.deepEqual(readdirSync(root), []);
    const result = lines.at(-1).payload;
    // The scripted close failed with the fixture's text in its error; only the fixed refusal leaves.
    assert.equal(result.message, 'private run teardown refused');
    if (!continued) assert.equal(result.requestFaults.rules[0].fixtureFile, 'a.json');
  });
