import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

// An installed release build: native reads only, React coverage unknown, no optional React step functions.
const nativeOnly = (base: Screen): Screen => ({
  ...base,
  coverage: { native: 'complete', react: 'unknown' },
  captureCoverage: { native: 'complete', react: 'unknown' },
});

test('quoted Tap, Fill and literal check pass on native reads alone; a masked fill is unverified', async () => {
  const start = element('@start', 'Start');
  const email = element('@email', 'Email', { kind: 'input' });
  const welcome = element('@welcome', 'Welcome', { kind: 'text' });
  const f = walker(
    [nativeOnly(screen([start, email, welcome]))],
    scriptedJudge(() => {
      throw new Error('the model is never asked for quoted lines');
    }),
  );
  f.deps.fill = async (ref, text) => {
    f.actions.push(`fill ${ref} ${text}`);
    return { ok: true, proven: false, evidence: 'masked' };
  };
  for (const optional of [
    'reactFocused',
    'fillAlreadySet',
    'blurFocusedInput',
    'typeFocused',
    'setByHandler',
  ] as const)
    assert.equal(f.deps[optional], undefined);
  const ledger = await runPlan(
    parsePlan('1. Tap "Start"\n2. Type "a@b.test" into "Email"\n✓ "Welcome"').blocks!,
    f.deps,
  );
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.steps));
  assert.deepEqual(
    ledger.steps.map((step) => [step.line, step.outcome, step.reactCoverage]),
    [
      [1, 'pass', 'unknown'],
      [2, 'pass', 'unknown'],
      [3, 'pass', 'unknown'],
    ],
  );
  const fill = ledger.steps.find((step) => step.line === 2)!;
  assert.match(fill.reason ?? '', /^UNVERIFIED_FILL: the field's final value reads back masked/);
});

// The result line is where the CLI takes the plan it saves from. A later run of that plan must refuse the same
// wrong build, so the walk entry must hand the requires app line on.
test('the walk entry sends the requires app line back in the plan to save', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qaren-installed-recipe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const line = 'requires app version "7.42.0" build "1234"';
  const script = `
    import { mainRequest } from ${url('../../../dist/qa/walk.js')};
    import { parsePlan, preparePlan } from ${url('../../../dist/qa/plan.js')};
    import { ObservedPrivacy } from ${url('../../../dist/qa/privacy.js')};
    import { element, screen, walker, scriptedJudge } from ${url('./judgment-fixtures.ts')};
    const root = ${JSON.stringify(root)};
    const plan = ${JSON.stringify(`# Greet\n## QA\n${line}\n✓ "Welcome"\n`)};
    const privacy = new ObservedPrivacy();
    const f = walker([], scriptedJudge(() => { throw new Error('unexpected model call'); }));
    f.deps.privacy = privacy;
    f.deps.captureScreen = async () => screen([element('@welcome', 'Welcome', { kind: 'text' })]);
    const lease = process.env.QAREN_DEVICE_LEASE = 'synthetic-lease';
    const request = { runId: 'synthetic-recipe', t0: Date.now(), walkBudgetMs: 10000, attachBudgetMs: 10000, plan, prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'ios', appSource: 'installed', appId: 'com.example.synthetic', appRoot: root, runDir: root, lease, target: { deviceId: 'synthetic', deviceName: 'Synthetic', metroPort: 8081, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: root } };
    await mainRequest(request, privacy, process.ppid, undefined, async (_request, row) => {
      f.deps.row = row;
      return { deps: f.deps, admittedAtMs: request.t0, close: async () => {} };
    });
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, TYPESAFE_API_KEY: '' },
  });
  assert.equal(child.status, 0, child.stderr + child.stdout);
  const result = JSON.parse(child.stdout.trim().split('\n').at(-1)!).payload;
  assert.equal(result.recipe.markdown, `# Greet\n\n## QA\n\n${line}\n\n### Greet\n✓ "Welcome"\n`);
});
