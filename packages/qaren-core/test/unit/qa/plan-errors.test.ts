import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { choice, scriptedJudge } from './judgment-fixtures.ts';

const cases = JSON.parse(
  readFileSync(new URL('../../fixtures/plan-errors.json', import.meta.url), 'utf8'),
);

for (const entry of cases) {
  test(`plan diagnostic: ${entry.name}`, async () => {
    const judge = scriptedJudge((questions) =>
      Object.fromEntries(
        Object.entries(questions).map(([id, q]) => [
          id,
          id === 'preflight' ? { type: 'noul', noul: 0.99 } : choice(q, entry.choice),
        ]),
      ),
    );
    const result = await parseInputPreflight(
      {
        v: 1,
        phase: entry.phase ?? 'input-inventory',
        plan: entry.plan,
        platform: 'ios',
        appId: 'com.test',
        inputProtocol: 1,
        inputs: {},
      },
      judge,
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PLAN_UNPARSEABLE');
    assert.ok(
      result.refused.some(
        (r) =>
          r.line === entry.line &&
          r.reason.startsWith(entry.reason) &&
          r.nextAction === entry.nextAction,
      ),
      JSON.stringify(result),
    );
    // The standalone parser reports refused source text as well as the reason.
    if (entry.notInDiagnostic) {
      assert.ok(!JSON.stringify(result).includes(entry.notInDiagnostic));
      assert.ok(!JSON.stringify(parsePlan(entry.plan).refused).includes(entry.notInDiagnostic));
    }
    if (!entry.choice) assert.equal(judge.calls.length, 0);
  });
}

const preflight = (plan: string, asked: object) =>
  parseInputPreflight(
    {
      v: 1,
      phase: 'plan-preflight',
      plan,
      platform: 'ios',
      appId: 'com.test',
      inputProtocol: 1,
      inputs: {},
      ...asked,
    },
    scriptedJudge(() => assert.fail('a requires app line never needs Jev')),
  ) as Promise<Record<string, unknown>>;

const BUILD_PLAN = '## QA\nrequires app version "7.42.0" build "1234"\n1. Tap "Pay"\n';

// The command compares the build only when it asks for the line, and reads a reply without the key as an older core.
test('the preflight reply names the required app only to a command that asks', async () => {
  const asks = { quotedOnly: true, requiredApp: true };
  const named = await preflight(BUILD_PLAN, asks);
  assert.equal(named.ok, true, JSON.stringify(named));
  assert.deepEqual(named.requiredApp, { version: '7.42.0', build: '1234' });
  const buildOnly = await preflight('## QA\nrequires app build "1"\n1. Tap "Pay"\n', asks);
  assert.equal(JSON.stringify(buildOnly.requiredApp), '{"build":"1"}');
  const none = await preflight('## QA\n1. Tap "Pay"\n', asks);
  assert.equal(none.requiredApp, null);
  const silent = await preflight('## QA\n1. Tap "Pay"\n', { quotedOnly: true });
  assert.equal(silent.ok, true);
  assert.equal('requiredApp' in silent, false);
});

test('a run that would not compare the required app refuses its line before Jev', async () => {
  for (const [asked, reason] of [
    [{}, 'the requires app line works only with --installed-app'],
    [
      { quotedOnly: true },
      'this version of the qaren command does not compare the installed app with the requires app line',
    ],
  ] as const) {
    const refused = await preflight(BUILD_PLAN, asked);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'PLAN_UNPARSEABLE');
    const [first] = refused.refused as { line: number; reason: string }[];
    assert.deepEqual([first.line, first.reason], [2, reason]);
  }
});

// Only an installed-app run compares the build, so only there can a misspelt line outside ## QA hide a wrong one.
test('text outside ## QA that resembles the requires app line stops only an installed-app run', async () => {
  for (const prose of [
    'Requires app version 7.40 or later',
    '- requires app version "7.42.0" build "1234"',
    'requires app build 1234',
  ]) {
    const plan = `# Pay\n${prose}\n## QA\n1. Tap "Pay"\n`;
    const development = await preflight(plan, {});
    assert.equal(development.ok, true, JSON.stringify(development));
    const installed = await preflight(plan, { quotedOnly: true, requiredApp: true });
    assert.equal(installed.code, 'PLAN_UNPARSEABLE', prose);
    assert.deepEqual(installed.refused, [
      {
        line: 2,
        reason: 'the requires app line is outside the ## QA section, so it would not be checked',
        nextAction: 'move the line to the top of the ## QA section, or remove or reword it',
      },
    ]);
  }
  const titled = '## QA\n### Requires app version banner\n1. Tap "Pay"\n';
  for (const asked of [{}, { quotedOnly: true, requiredApp: true }])
    assert.equal((await preflight(titled, asked)).ok, true);
});

test('standalone refusals keep secondary problems without echoing a link from any line', () => {
  const parsed = parsePlan(`### Visit myapp://home?x=1
1. Open "myapp://home?x=1"
### Continue
1. Tap "Settings"
starts on: "myapp://home?x=1"
2. Wait for "myapp://home?x=1" within 300 s`);
  assert.ok(parsed.refused);
  const reasons = new Map(parsed.refused.map(({ line, reason }) => [line, reason]));
  assert.match(reasons.get(1) ?? '', /this block has no steps/);
  assert.match(reasons.get(2) ?? '', /no step that opens a link/);
  assert.match(reasons.get(5) ?? '', /starts on must come before/);
  assert.match(reasons.get(6) ?? '', /Wait time limit must lie between/);
  assert.ok(!JSON.stringify(parsed.refused).includes('://'));
});

test('private stdin returns safe plan diagnostics without literal values or source text', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../../../dist/qa/walk.js', import.meta.url)), '--preflight-stdin'],
    {
      input:
        JSON.stringify({
          v: 1,
          phase: 'input-inventory',
          platform: 'ios',
          appId: 'com.test',
          plan: '### private-heading-canary\n1. Type "private-value-canary" into "field"\n### private-heading-canary\n1. Type private-unquoted-canary',
        }) + '\n',
      encoding: 'utf8',
      env: { PATH: process.env.PATH, QAREN_HOME: process.env.QAREN_HOME },
    },
  );
  assert.equal(result.status, 4, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.code, 'PLAN_UNPARSEABLE');
  assert.equal(value.refused[0].line, 3);
  assert.equal(value.refused[1].line, 4);
  assert.ok(value.refused.every((r) => r.nextAction && !('text' in r)));
  assert.ok(!result.stdout.includes('canary'));
});
