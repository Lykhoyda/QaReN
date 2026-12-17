import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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
    [new URL('../../../dist/qa/walk.js', import.meta.url).pathname, '--preflight-stdin'],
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
      env: { PATH: process.env.PATH },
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
