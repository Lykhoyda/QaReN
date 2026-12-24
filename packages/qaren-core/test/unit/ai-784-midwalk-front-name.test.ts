import '../helpers/no-adb.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { runPlan } from '../../dist/qa/walker.js';
import { parsePlan } from '../../dist/qa/plan.js';
import { NativeCaptureError } from '../../dist/qa/capture.js';
import { ResolutionError } from '../../dist/qa/resolve.js';
import { ObservedPrivacy } from '../../dist/qa/privacy.js';
import * as androidFront from '../../dist/qa/android-front.js';
import { FOCUS_COMMAND } from '../../dist/runners/play-protect-guard.js';
import { element, screen, scriptedJudge, walker } from './qa/judgment-fixtures.ts';

const app = 'dev.qaren.testapp';
const serial = 'synthetic-serial';
const promptCode = 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT';
const prompt =
  'mCurrentFocus=Window{f021 u0 com.android.vending/dev.qaren.fixture.PlayProtectDialogsActivity}';
const other = 'mCurrentFocus=Window{aff u0 dev.qaren.sentinel/.PrivateWindow}';
const title = 'SYNTHETIC_FOREIGN_TITLE_784';
const stuck = 'mCurrentFocus=Window{6854d5d u0 Application Not Responding: com.android.systemui}';
const stuckCode = 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT';
const stuckWords = 'front: system-dialog; reason: not-responding; process: system-ui';

function fixture(focus = prompt, platform = 'android') {
  const f = walker(
    [screen([element('@save', 'Save')])],
    scriptedJudge(() => ({})),
  );
  f.deps.platform = platform;
  let stills = 0;
  let reads = 0;
  let inputs = 0;
  f.deps.screenshot = async () => {
    stills++;
    return 'failure.png';
  };
  f.deps.failureFront = async (budget) => {
    reads++;
    return androidFront.readAndroidFailureFront?.(serial, app, budget, {
      shell: async (_serial, command) => {
        if (command === FOCUS_COMMAND) return focus + '\n' + title;
        assert.equal(command, androidFront.HOME_COMMAND);
        return 'dev.qaren.home/.Home';
      },
      process: async () => {
        throw new Error('ordinary naming read must not probe process liveness');
      },
      log: () => {
        throw new Error('ordinary naming read must omit raw logs');
      },
    });
  };
  const act = async () => {
    inputs++;
    return { ok: true, proven: true };
  };
  f.deps.press = act;
  f.deps.back = act;
  f.deps.scroll = act;
  f.deps.fill = act;
  return { f, counts: () => ({ stills, reads, inputs }) };
}

async function run(f, plan: string) {
  return runPlan(parsePlan('1. ' + plan).blocks!, f.deps);
}

for (const [row, plan] of [
  ['N1', 'Tap "Save"'],
  ['N2', 'Go back'],
  ['N3', 'Scroll down'],
  ['N4', 'Fill "Save" with "synthetic"'],
]) {
  test(
    row + ' Android read refusal before ' + plan + ' names the prompt and sends nothing',
    async () => {
      const { f, counts } = fixture();
      f.deps.captureScreen = async () => {
        throw new NativeCaptureError();
      };
      const result = await run(f, plan);
      assert.equal(result.verdict, 'REFUSED');
      assert.equal(result.code, promptCode);
      assert.equal(
        result.message,
        'front: system-dialog (com.android.vending); reason: play-protect-prompt',
      );
      assert.deepEqual(counts(), { reads: 1, inputs: 0, stills: 0 });
      assert.doesNotMatch(JSON.stringify(result), new RegExp(title));
    },
  );
}

test('N5 a different app gets the closed word and no failure still or package', async () => {
  const { f, counts } = fixture(other);
  f.deps.captureScreen = async () => {
    throw new ResolutionError({
      refuse: 'SYSTEM_DIALOG_INTERRUPTED',
      reason: 'the current read is blocked',
    });
  };
  const result = await run(f, 'Go back');
  assert.equal(result.code, 'ANDROID_WALK_OTHER_APP_IN_FRONT');
  assert.equal(result.message, 'front: other-app');
  assert.deepEqual(counts(), { reads: 1, inputs: 0, stills: 0 });
  assert.doesNotMatch(JSON.stringify(result), /PrivateWindow|dev\.qaren\.sentinel|failure\.png/);
});

test("N17 Android's own not-responding dialog is the cause before a send and only added after one", async () => {
  const before = fixture(stuck);
  before.f.deps.captureScreen = async () => {
    throw new NativeCaptureError();
  };
  const refused = await run(before.f, 'Tap "Save"');
  assert.equal(refused.verdict, 'REFUSED');
  assert.equal(refused.code, stuckCode);
  assert.equal(refused.message, stuckWords);
  assert.deepEqual(before.counts(), { reads: 1, inputs: 0, stills: 0 });

  const after = fixture(stuck);
  let sends = 0;
  after.f.deps.press = async (_target, context) => {
    context.authorize();
    sends++;
    context.refuse('ACTION_OUTCOME_UNCERTAIN', 'context-unverified');
  };
  const uncertain = await run(after.f, 'Tap "Save"');
  assert.equal(uncertain.verdict, 'FAIL');
  assert.equal(uncertain.failure?.subreason, 'context-unverified');
  assert.ok(uncertain.failure?.seen?.includes(`ACTION_OUTCOME_UNCERTAIN; ${stuckWords}`));
  assert.equal(sends, 1);
  assert.doesNotMatch(JSON.stringify([refused, uncertain]), /com\.android\.systemui|6854d5d/);
});

for (const reason of ['dispatch-unconfirmed', 'context-unverified', 'deadline-expired']) {
  test('N6 preserves ' + reason + ' after the only send', async () => {
    const { f, counts } = fixture();
    let sends = 0;
    f.deps.back = async (context) => {
      context.authorize();
      sends++;
      if (sends > 1) throw Error('repeated Back');
      context.refuse('ACTION_OUTCOME_UNCERTAIN', reason);
    };
    const result = await run(f, 'Go back');
    assert.equal(result.verdict, 'FAIL');
    assert.equal(result.failure?.subreason, reason);
    assert.match(result.failure?.seen ?? '', /ACTION_OUTCOME_UNCERTAIN; front: system-dialog/);
    assert.deepEqual(counts(), { reads: 1, inputs: 0, stills: 0 });
    assert.equal(sends, 1);
  });
}

test('N7 unclassified focus keeps the complete original outcome and iOS makes no read', async () => {
  const miss = async (focus: string, platform: string, disabled: boolean) => {
    const { f, counts } = fixture(focus, platform);
    if (disabled) delete f.deps.failureFront;
    f.deps.captureScreen = async () => {
      throw new NativeCaptureError();
    };
    return { result: await run(f, 'Go back'), counts: counts() };
  };
  const baseline = await miss('', 'android', true);
  for (const focus of ['', 'mCurrentFocus=null', `mCurrentFocus=Window{aa u0 ${app}/.Main}`]) {
    const checked = await miss(focus, 'android', false);
    assert.deepEqual(checked.result, baseline.result);
  }
  assert.deepEqual((await miss(prompt, 'ios', false)).counts, { reads: 0, inputs: 0, stills: 0 });
});

test('N8 a failed or timed-out focus read leaves no word and never resolves HOME', async () => {
  const { f: baseline } = fixture();
  delete baseline.deps.failureFront;
  baseline.deps.captureScreen = async () => {
    throw new NativeCaptureError();
  };
  const original = await run(baseline, 'Go back');
  for (const result of ['throws', 'timeout']) {
    const { f } = fixture();
    f.deps.captureScreen = baseline.deps.captureScreen;
    let calls = 0;
    f.deps.failureFront = () =>
      androidFront.readAndroidFailureFront?.(serial, app, 15, {
        async shell(_serial, command) {
          assert.equal(command, FOCUS_COMMAND);
          calls++;
          if (result === 'throws') throw new Error('offline: private command detail');
          return new Promise(() => {});
        },
        process: async () => false,
        log: () => {},
      });
    assert.deepEqual(await run(f, 'Go back'), original);
    assert.equal(calls, 1);
  }
});

test('N10 a dialog first found by recovery does not rename an ordinary target miss', async () => {
  const { f, counts } = fixture();
  const error = new ResolutionError({
    refuse: 'TARGET_NOT_FOUND',
    reason: 'original app-side miss',
  });
  let captures = 0;
  f.deps.hideDevMenu = async () => {
    throw Error('unexpected dev menu');
  };
  f.deps.captureScreen = async () => {
    if (++captures === 1) throw error;
    return { ...screen([]), front: 'dialog' };
  };
  const result = await run(f, 'Tap "Save"\n2. Dismiss the system dialog');
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.failure?.seen ?? '', /original app-side miss/);
  assert.equal(captures, 2);
  assert.equal(counts().reads, 0);
  assert.equal(counts().inputs, 0);
});

test('N11 a named foreign front preserves due privacy withholding without calling the still writer', async () => {
  for (const policy of ['strict', 'non-strict'] as const) {
    const { f, counts } = fixture();
    const privacy = new ObservedPrivacy();
    privacy.concealFallback('synthetic-field-value');
    f.deps.privacy = privacy;
    f.deps.videoPolicy = policy;
    f.deps.captureScreen = async () => {
      throw new ResolutionError({
        refuse: 'SYSTEM_DIALOG_INTERRUPTED',
        reason: 'native read refused',
      });
    };
    const result = await run(f, 'Go back');
    assert.equal(result.code, promptCode);
    assert.equal(result.steps.at(-1)?.screenshotWithheld, 'concealed-fill');
    assert.equal(result.mediaWithheld?.screenshots?.count, 1);
    assert.equal(counts().stills, 0);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-field-value/);
  }
});

test('N12 both readers wired select only AI-786 after a lost Back context', async () => {
  const { f, counts } = fixture();
  let backs = 0;
  let backReads = 0;
  f.deps.back = async (context) => {
    context.authorize();
    backs++;
    context.invalidate();
  };
  f.deps.frontAfterBack = async () => {
    backReads++;
    return { front: 'launcher', homePackage: 'dev.qaren.home', appAlive: true };
  };
  const result = await run(f, 'Go back');
  assert.equal(result.failure?.subreason, 'back-left-app');
  assert.equal(backs, 1);
  assert.equal(backReads, 1);
  assert.equal(counts().reads, 0);
});

test('N15 the existing dialog-in-front refusal before Back names that read', async () => {
  const { f, counts } = fixture();
  f.deps.captureScreen = async () => ({ ...screen([]), front: 'dialog' });
  f.deps.hideDevMenu = async () => {
    throw Error('unexpected dev menu');
  };
  const result = await run(f, 'Go back\n2. Dismiss the system dialog');
  assert.equal(result.code, promptCode);
  assert.deepEqual(counts(), { reads: 1, inputs: 0, stills: 0 });
});

test('N16 a named no-input result does not retain the old scroll band', async () => {
  const refusesScroll = async (named: boolean) => {
    const { f } = fixture();
    if (!named) delete f.deps.failureFront;
    let attempts = 0;
    f.deps.scroll = async (_direction, context) => {
      attempts++;
      context.invalidate();
    };
    const result = await run(f, 'Scroll down');
    assert.equal(attempts, 1);
    return result;
  };
  const original = await refusesScroll(false);
  assert.ok(original.steps.at(-1)?.scrollBand);
  const named = await refusesScroll(true);
  assert.equal(named.code, promptCode);
  assert.equal(named.steps.at(-1)?.scrollBand, undefined);
});

function entry(
  stage: 'opening' | 'walk',
  focus: 'named' | 'stuck' | 'unknown' | 'throws' | 'timeout',
  budget: 'ample' | 'near' | 'unavailable' = 'ample',
) {
  const locate = (rel: string) => new URL(rel, import.meta.url).href;
  const script = `
    import { mainRequest } from ${JSON.stringify(locate('../../dist/qa/walk.js'))};
    import { parsePlan, preparePlan } from ${JSON.stringify(locate('../../dist/qa/plan.js'))};
    import { ObservedPrivacy } from ${JSON.stringify(locate('../../dist/qa/privacy.js'))};
    import { HandlerError } from ${JSON.stringify(locate('../../dist/qa/adapt.js'))};
    import { NativeCaptureError } from ${JSON.stringify(locate('../../dist/qa/capture.js'))};
    import * as androidFront from ${JSON.stringify(locate('../../dist/qa/android-front.js'))};
    import { parsePublicRequest } from ${JSON.stringify(locate('../../dist/qa/wire.js'))};
    import { screen, element, scriptedJudge, walker } from ${JSON.stringify(locate('./qa/judgment-fixtures.ts'))};
    const stage = ${JSON.stringify(stage)};
    const focus = ${JSON.stringify(focus)};
    const budget = ${JSON.stringify(budget)};
    let clock = 0;
    Object.defineProperty(performance, 'now', { value: () => clock });
    const plan = stage === 'opening' ? '1. Go back' : ${JSON.stringify('✓ "Ready"\n2. Go back')};
    const lease = 'synthetic-lease';
    process.env.QAREN_DEVICE_LEASE = lease;
    const request = { runId: 'syn-front-name', t0: Date.now(),
      walkBudgetMs: stage === 'opening' && budget === 'near' ? 1500 : 10000,
      ...(budget === 'unavailable' ? {} : { stepBudgetMs: budget === 'near' ? 1500 : 10000 }),
      attachBudgetMs: 10000, plan, prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'android',
      appId: 'dev.qaren.open', appRoot: '/nonexistent-qaren-fixture', runDir: '/nonexistent-qaren-fixture',
      lease, videoPolicy: 'non-strict', target: { deviceId: 'synthetic', deviceName: 'Synthetic',
        metroPort: 8081, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: '/nonexistent-qaren-fixture' } };
    const decoded = parsePublicRequest(JSON.stringify({ v: 1, runId: request.runId, seq: 1, type: 'request', payload: request }));
    await mainRequest(decoded, new ObservedPrivacy(), process.ppid, undefined, async (_request, row) => {
      if (stage === 'opening') {
        clock = 600;
        throw new HandlerError('RN_ANDROID_RUNNER_DOWN', 'SYNTHETIC_OPEN_ERROR', { androidUiReadRefused: true });
      }
      const ready = screen([element('@ready', 'Ready', { kind: 'text' })]);
      const f = walker([ready], scriptedJudge(() => { throw Error('unexpected model'); }));
      f.deps.platform = 'android';
      f.deps.now = () => clock;
      let activeLine = 0;
      f.deps.start = (start) => { activeLine = start.line; };
      f.deps.row = row;
      f.deps.captureScreen = async () => {
        if (activeLine > 1) {
          clock = 600;
          throw new NativeCaptureError();
        }
        return ready;
      };
      return { deps: f.deps, admittedAtMs: request.t0, close: async () => {} };
    }, async (deviceId, appId, remaining) => {
      process.stderr.write(${JSON.stringify('fixture focus read\n')});
      return androidFront.readAndroidFailureFront?.(deviceId, appId, Math.min(20, remaining), {
        async shell() {
          if (focus === 'throws') throw Error('synthetic offline');
          if (focus === 'timeout') return new Promise(() => {});
          if (focus === 'stuck') return ${JSON.stringify(stuck)};
          return focus === 'named' ? ${JSON.stringify(prompt)} : 'mCurrentFocus=null';
        },
        process: async () => false,
        log: () => {},
      });
    });
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(child.status, 4, child.stderr + child.stdout);
  const rows = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const result = rows.at(-1)?.payload;
  const { admittedAtMs: _at, ...comparable } = result;
  return {
    rows,
    result: comparable,
    reads: (child.stderr.match(/fixture focus read/g) ?? []).length,
  };
}

test('N9 the normal opening result names a foreground refusal before row 1', () => {
  const { rows, result, reads } = entry('opening', 'named');
  assert.equal(result.code, promptCode);
  assert.equal(
    rows.some((row) => row.type === 'admitted' || row.type === 'start'),
    false,
  );
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_OPEN_ERROR/);
  assert.equal(reads, 1);
});

test('N18 an opening under a not-responding dialog names the dialog, never the runner', () => {
  const { rows, result, reads } = entry('opening', 'stuck');
  assert.equal(result.code, stuckCode);
  assert.equal(result.message, stuckWords);
  assert.equal(
    rows.some((row) => row.type === 'admitted' || row.type === 'start'),
    false,
  );
  assert.doesNotMatch(JSON.stringify(result), /RN_ANDROID_RUNNER_DOWN|SYNTHETIC_OPEN_ERROR/);
  assert.equal(reads, 1);
});

test('N13 opening throwing and timed-out focus reads keep the original result', () => {
  const original = entry('opening', 'unknown').result;
  for (const focus of ['throws', 'timeout'] as const) {
    const checked = entry('opening', focus);
    assert.deepEqual(checked.result, original);
    assert.equal(checked.reads, 1);
  }
});

test('N14 both watchdogs keep the result reserve and skip naming without headroom', () => {
  const opening = entry('opening', 'unknown').result;
  const nearOpening = entry('opening', 'named', 'near');
  assert.deepEqual(nearOpening.result, opening);
  assert.equal(nearOpening.reads, 0);
  const held = entry('walk', 'unknown');
  assert.equal(held.result.code, 'NATIVE_CAPTURE_UNAVAILABLE');
  assert.equal(held.result.failure.step, 2);
  assert.equal(held.result.steps[0].outcome, 'pass');
  assert.equal(held.reads, 1);
  for (const budget of ['near', 'unavailable'] as const) {
    const constrained = entry('walk', 'named', budget);
    assert.deepEqual(constrained.result, held.result);
    assert.equal(constrained.reads, 0);
  }
  const named = entry('walk', 'named');
  assert.equal(named.result.code, promptCode);
  assert.ok(named.rows.some((row) => row.type === 'admitted'));
  assert.deepEqual(named.result.playProtect.outcomes, [
    {
      phase: 'mid_walk',
      pressed: false,
      declined: false,
      outcome: 'unresolved',
      reason: 'not_recovered',
    },
  ]);
});
