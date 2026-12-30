import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CaptureDeadline, NativeCaptureError } from '../../../dist/qa/capture.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import type { Front, Screen } from '../../../dist/qa/screen.js';
import {
  fieldFrame,
  fieldId,
  fieldNode,
  fieldScreen,
  fieldTypes,
  guardFieldText,
} from './field-fixtures.ts';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const types = fieldTypes.android;
const input = () => fieldNode(types.input);
const field = `Expect field "${fieldId}" on screen`;
const fixedAbsent =
  "quote the control's testID exactly, or add a step before this line that opens the screen that shows it";
const fixedNotControl =
  'quote the testID of the control itself; QaReN found no proof that this testID names a control';

function exercise(screens: Screen[], source = `1. ${field}`, line = 1, checkBoundary = true) {
  const judge = scriptedJudge(() => assert.fail('literal field assertions do not ask Jev'));
  const f = walker(screens, judge);
  let armed = false;
  let guardReads = 0;
  let active: number | undefined;
  const screenshots: (number | undefined)[] = [];
  const started: number[] = [];
  for (const screen of new Set(screens))
    guardFieldText(screen, (key) => {
      if (armed && checkBoundary) throw new Error(`value-bearing ${key} read after the boundary`);
      if (active === line) guardReads++;
    });
  f.deps.platform = 'android';
  f.deps.start = (step) => {
    active = step.line;
    started.push(step.line);
  };
  f.deps.timing = (event) => {
    if (event.stage === 'capture') {
      if (event.edge === 'start') armed = false;
      if (event.edge === 'end' && event.line === line) armed = true;
    }
  };
  const row = f.deps.row;
  f.deps.row = (r) => {
    row(r);
    if (r.line === line && r.outcome === 'pass') armed = false;
  };
  f.deps.screenshot = async (name) => {
    screenshots.push(active);
    return name;
  };
  return {
    ...f,
    screenshots,
    started,
    guardReads: () => guardReads,
    async run() {
      const parsed = parsePlan(source);
      assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
      const result = await runPlan(parsed.blocks, f.deps);
      assert.ok(!screenshots.includes(line), 'the field line does not request a screenshot');
      assert.equal(judge.calls.length, 0);
      for (const step of result.steps.filter((row) => row.line === line))
        assert.equal(step.selector, undefined);
      return result;
    },
  };
}

const budgetMatch = /reads=(\d+); elapsed_ms=(\d+); budget_ms=15000$/;

test('field presence reads without acting, and admits a control on the first or a later poll', async () => {
  for (const delayed of [false, true]) {
    const present = fieldScreen([input()]);
    const f = exercise(delayed ? [fieldScreen([]), present] : [present]);
    const result = await f.run();
    assert.equal(result.verdict, 'PASS');
    assert.deepEqual(
      result.steps.map((r) => [r.outcome, r.implicitWaitMs]),
      [['pass', delayed ? 500 : undefined]],
    );
    assert.deepEqual(f.actions, []);
    assert.ok(f.guardReads() > 0, 'the ordinary capture ran the privacy guard');
  }
});

test('field presence distinguishes absence, keyboard cover and a static label at the deadline', async () => {
  const keyboard = fieldNode('Keyboard', {
    ref: '@keyboard',
    identifier: undefined,
    parentIndex: 1,
    rect: { x: 0, y: 800, width: 720, height: 800 },
  });
  const cases = [
    [fieldScreen([]), 'FIELD_ABSENT: no control has this testID', 'step', fixedAbsent],
    [
      fieldScreen([fieldNode(types.input, { rect: { ...fieldFrame, y: 900 } }), keyboard]),
      'FIELD_PRESENCE_UNSURE: under-keyboard',
      undefined,
      'add a step before this line that brings the control into view',
    ],
    [
      fieldScreen([fieldNode(types.text)]),
      'FIELD_PRESENCE_UNSURE: not-control; kind=text',
      undefined,
      fixedNotControl,
    ],
  ] as const;
  for (const [screen, reason, kind, suggestion] of cases) {
    const f = exercise([screen]);
    const result = await f.run();
    assert.equal(result.verdict, 'FAIL');
    assert.equal(result.steps[0].reason, `${reason}; reads=30; elapsed_ms=15000; budget_ms=15000`);
    assert.equal(result.failure?.seen, result.steps[0].reason);
    assert.equal(result.failure?.kind, kind);
    assert.equal(result.failure?.suggestion, suggestion);
    assert.equal(result.failure?.screen, undefined);
    assert.equal(f.deps.now(), 15000);
    assert.deepEqual(f.actions, []);
  }
});

test('field presence does not pass behind an iOS app alert outside the field centre', async () => {
  const title = fieldNode(fieldTypes.ios.input, { label: 'Title' });
  const alert = fieldNode('Element(7)', {
    ref: '@discard-alert',
    identifier: undefined,
    label: 'Discard changes?',
    rect: { x: 120, y: 680, width: 480, height: 240 },
  });
  const covered = exercise([fieldScreen([title, alert])]);
  covered.deps.platform = 'ios';
  const failure = await covered.run();
  assert.equal(failure.verdict, 'FAIL');
  assert.equal(
    failure.steps[0].reason,
    'FIELD_PRESENCE_UNSURE: covered; reads=30; elapsed_ms=15000; budget_ms=15000',
  );
  assert.deepEqual(covered.actions, []);

  const closes = exercise([fieldScreen([title, alert]), fieldScreen([title])]);
  closes.deps.platform = 'ios';
  const success = await closes.run();
  assert.equal(success.verdict, 'PASS');
  assert.equal(success.steps[0].implicitWaitMs, 500);
  assert.deepEqual(closes.actions, []);
});

test('field presence refuses a React-only inner testID even when its native wrapper passes', async () => {
  const wrapper = 'login_email_wrapper';
  const current = () =>
    fieldScreen(
      [fieldNode(types.view, { identifier: wrapper })],
      [
        { role: 'button', testID: wrapper, capabilities: { press: true, fill: false } },
        { role: 'textinput', testID: fieldId },
      ],
    );
  const native = exercise([current()], `1. Expect field "${wrapper}" on screen`);
  assert.equal((await native.run()).verdict, 'PASS');
  assert.deepEqual(native.actions, []);

  const inner = exercise([current()]);
  const result = await inner.run();
  assert.equal(result.verdict, 'FAIL');
  assert.equal(
    result.steps[0].reason,
    'FIELD_PRESENCE_UNSURE: react-only; reads=30; elapsed_ms=15000; budget_ms=15000',
  );
  assert.deepEqual(inner.actions, []);
});

test('field presence preserves incomplete snapshot and unavailable capture refusals', async () => {
  for (const error of [new NativeSnapshotIncomplete(100, ['node-cap']), new NativeCaptureError()]) {
    const f = exercise([fieldScreen([input()])]);
    f.deps.captureScreen = async () => {
      throw error;
    };
    f.deps.recoverFront = async () =>
      assert.fail('the read-only branch never recovers the app front');
    const result = await f.run();
    assert.equal(result.verdict, 'REFUSED');
    assert.equal(result.code, error.code);
    assert.deepEqual(f.actions, []);
    assertRefusedOwnLine(result);
  }
});

test('field presence refuses with the window Android has in front when no read came back', async () => {
  const refusal = {
    code: 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT',
    message: 'front: system-dialog; reason: not-responding; process: system-ui',
  };
  for (const fault of ['unavailable', 'incomplete', 'deadline'] as const) {
    for (const platform of ['android', 'ios'] as const) {
      const f = exercise([fieldScreen([input()])]);
      f.deps.platform = platform;
      f.deps.captureScreen = async () => {
        if (fault === 'incomplete') throw new NativeSnapshotIncomplete(100, ['node-cap']);
        if (fault === 'unavailable') throw new NativeCaptureError();
        await f.deps.sleep(15000);
        throw new CaptureDeadline();
      };
      const asked: number[] = [];
      f.deps.failureFront = async (budgetMs) => {
        asked.push(budgetMs);
        return { refusal, clause: `; ${refusal.message}` };
      };
      const result = await f.run();
      assert.deepEqual(f.actions, []);
      if (platform === 'ios') {
        assert.notEqual('code' in result && result.code, refusal.code);
        assert.deepEqual(asked, []);
        continue;
      }
      assert.equal(result.verdict, 'REFUSED', fault);
      assert.equal(result.code, refusal.code);
      assert.equal(result.message, refusal.message);
      assert.equal(result.failure?.seen, refusal.message);
      assert.equal(asked.length, 1);
      assert.ok(asked[0]! > 0, 'the spent allowance still leaves the front read its own time');
      assertRefusedOwnLine(result);
    }
  }
});

test('field presence with a screen read asks nothing about the window in front', async () => {
  const f = exercise([fieldScreen([])]);
  f.deps.failureFront = async () => assert.fail('the app was read');
  assert.match((await f.run()).steps[0].reason ?? '', /^FIELD_ABSENT: /);
});

// The CLI keeps a refusal's failure only when refusedPlanLine names the line whose fail row it is;
// a field line sends nothing, so it never says it sent.
function assertRefusedOwnLine(result: Awaited<ReturnType<typeof runPlan>>, line = 1) {
  assert.equal('refusedPlanLine' in result && result.refusedPlanLine, line);
  assert.ok(!('refusedLineSent' in result));
  assert.equal(result.steps.filter((row) => row.line === line).at(-1)?.outcome, 'fail');
}

test('field presence refuses an app whose process the runner does not report', async () => {
  const f = exercise([fieldScreen([input()])]);
  f.deps.appProcess = {};
  const result = await f.run();
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'APP_PROCESS_UNKNOWN');
  assert.deepEqual(f.actions, []);
  assertRefusedOwnLine(result);
});

// A continued Android walk reads the kept app's pid beside each capture; an unreadable pid keeps that cause, not
// the iOS runner's rebuild advice.
test('field presence keeps the Android cause when the kept app pid cannot be read', async () => {
  const f = exercise([fieldScreen([input()])]);
  f.deps.appProcess = {
    expected: 4242,
    read: async () => {
      throw new Error('adb: device offline');
    },
  };
  const result = await f.run();
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'APP_PROCESS_UNKNOWN');
  const seen = JSON.stringify(result);
  assert.match(seen, /could not read the app's single process on the device/);
  assert.doesNotMatch(seen, /RN_RUNNER_BUILD|iOS runner|device offline/);
  assert.deepEqual(f.actions, []);
  assertRefusedOwnLine(result);
});

test('field read failures and cuts ask the native runner once without spending the read or restart time', async () => {
  // late-unavailable: the runner fails only after holding the read for the whole allowance, so the
  // restarted runner still needs reads of its own before any verdict.
  for (const fault of ['unavailable', 'late-unavailable', 'deadline'] as const) {
    for (const recovery of ['none', 'alive', 'down', 'present', 'absent'] as const) {
      const f = exercise([fieldScreen(recovery === 'present' ? [input()] : [])]);
      const capture = f.deps.captureScreen;
      let asks = 0;
      f.deps.captureScreen = async (options) => {
        if (asks === 0 || recovery === 'alive') {
          if (fault === 'unavailable') throw new NativeCaptureError();
          await f.deps.sleep(15000);
          if (fault === 'late-unavailable') throw new NativeCaptureError();
        }
        return capture(options);
      };
      if (recovery !== 'none')
        f.deps.recoverRunner = async () => {
          asks++;
          if (recovery === 'down' || recovery === 'alive') return recovery;
          await f.deps.sleep(1700);
          return 'relaunched';
        };
      const result = await f.run();
      assert.equal(asks, recovery === 'none' ? 0 : 1);
      assert.deepEqual(f.actions, []);
      if (recovery === 'down') {
        assert.equal(result.verdict, 'REFUSED');
        assert.equal(result.code, 'RN_ANDROID_RUNNER_DOWN');
        assertRefusedOwnLine(result);
      } else if (recovery === 'present' || recovery === 'absent') {
        assert.deepEqual(f.started, [1, 1]);
        assert.deepEqual(
          result.steps.map((r) => [r.attempt, r.outcome]),
          [
            [1, 'retry'],
            [1, recovery === 'present' ? 'pass' : 'fail'],
          ],
        );
        assert.match(result.steps[0].reason ?? '', /runner/i);
        if (recovery === 'present') {
          assert.equal(result.verdict, 'PASS');
          assert.equal(result.steps[1].implicitWaitMs, undefined);
        } else {
          assert.equal(result.verdict, 'FAIL');
          assert.match(result.steps[1].reason ?? '', /^FIELD_ABSENT: /);
          assert.equal(budgetMatch.exec(result.steps[1].reason ?? '')?.[2], '15000');
        }
      } else if (fault === 'deadline') {
        assert.equal(result.verdict, 'FAIL');
        assert.match(result.steps[0].reason ?? '', /^FIELD_PRESENCE_UNSURE: capture; reads=0;/);
      } else {
        assert.equal(result.verdict, 'REFUSED');
        assert.equal(result.code, 'NATIVE_CAPTURE_UNAVAILABLE');
        assertRefusedOwnLine(result);
      }
    }
  }
});

test('field presence never sends to a dialog, dev menu or error overlay', async () => {
  const fronts = ['dialog', 'dev-menu', 'picker', 'dev-redbox'] satisfies Front[];
  for (const [front, readOnly] of [
    ...fronts.map((front) => [front, false] as const),
    ['dev-menu', true] as const,
  ]) {
    const f = exercise([fieldScreen([input()], [], { front })]);
    if (readOnly) f.deps.readOnly = true;
    f.deps.hideDevMenu = async () => assert.fail('never dismisses dev menu');
    f.deps.recoverFront = async () => assert.fail('never recovers front');
    f.deps.recoverRunner = async () => assert.fail('never restarts a runner for a fronted app');
    f.deps.login = { marker: { text: 'Email address' } };
    const result = await f.run();
    assert.deepEqual(f.actions, []);
    if (front === 'dev-redbox') {
      assert.equal(result.verdict, 'REFUSED');
      assert.equal(result.code, 'DEV_REDBOX_NO_SAFE_DISMISS');
      assertRefusedOwnLine(result);
    } else {
      assert.equal(result.verdict, 'FAIL');
      assert.match(
        result.steps[0].reason ?? '',
        new RegExp(`^FIELD_PRESENCE_UNSURE: front; front=${front};`),
      );
      assert.equal(
        result.failure?.suggestion,
        front === 'dialog'
          ? 'add a step before this line that answers or closes what is in front of the app'
          : front === 'picker'
            ? 'return to the app from the picker in front of it, put a Wait for the intended screen before this line, then re-run'
            : readOnly
              ? 'close what is in front of the app before you re-run'
              : 'put a Wait or Tap line before this line; those lines clear what is in front of the app',
      );
    }
  }
});

test('a declared input, secret Fill and read-only field assertion keep values out of the result', async () => {
  const secret = '4821';
  const fill = 'Fill "one_time_code" with input CODE';
  for (const policy of ['strict', 'non-strict'] as const) {
    for (const match of ['input', 'absent', 'text'] as const) {
      const fillTarget = fieldNode(types.input, {
        ref: '@code',
        identifier: 'one_time_code',
        label: 'One-time code',
        focused: true,
      });
      const before = fieldScreen([fillTarget]);
      const after = fieldScreen([{ ...fillTarget, label: secret, value: secret }]);
      const echo = fieldNode(types.text, {
        ref: '@code-echo',
        identifier: 'code_echo',
        label: secret,
        rect: { ...fieldFrame, y: 440 },
      });
      const control = fieldNode(match === 'text' ? types.text : types.input, {
        label: secret,
        value: secret,
      });
      const final = fieldScreen([echo, ...(match === 'absent' ? [] : [control])]);
      const f = exercise(
        [before, after, final],
        `1. Expect input CODE on screen\n2. ${fill}\n3. ${field}`,
        3,
      );
      let filled = false;
      let active = 0;
      const start = f.deps.start;
      f.deps.start = (step) => {
        active = step.line;
        start?.(step);
      };
      const completion = f.deps.fill;
      f.deps.fill = async (ref, value, context) => {
        const result = await completion(ref, value, context);
        filled = true;
        return result;
      };
      f.deps.captureScreen = async () => (active === 3 ? final : filled ? after : before);
      const privacy = new ObservedPrivacy();
      f.deps.privacy = privacy;
      f.deps.videoPolicy = policy;
      const result = await withInputs(new RunInputs({ CODE: secret }, ['CODE'], privacy), f.run);
      assert.deepEqual(
        result.steps.map((r) => r.outcome),
        ['declared', 'pass', match === 'input' ? 'pass' : 'fail'],
      );
      assert.equal(result.verdict, match === 'input' ? 'PASS' : 'FAIL');
      assert.deepEqual(f.actions, [`fill @code ${secret}`]);
      assert.deepEqual(f.screenshots, []);
      const row = result.steps[2];
      assert.doesNotMatch(
        JSON.stringify({ text: row.text, reason: row.reason, failure: result.failure }),
        /4821|One-time code/,
      );
    }
  }
});

test('field presence and quoted Wait retain the same privacy latch, with no field screenshot request', async () => {
  for (const policy of ['strict', 'non-strict'] as const) {
    const run = async (step: string, guarded: boolean) => {
      const secure = fieldNode('SecureTextField', {
        secure: true,
        value: 'sample-password',
        visibleToUser: undefined,
      });
      const screen = fieldScreen([secure]);
      const f = exercise([screen], `1. ${step}\n✓ "Email address"`, guarded ? 1 : 0);
      f.deps.platform = 'ios';
      f.deps.videoPolicy = policy;
      const capture = f.deps.captureScreen;
      f.deps.captureScreen = async (options) => {
        const observed = await capture(options);
        if (options?.platformPresence)
          observed.coverage = { native: 'complete', react: 'complete' };
        return observed;
      };
      const result = await f.run();
      assert.equal(result.verdict, 'PASS', JSON.stringify(result));
      assert.deepEqual(f.actions, []);
      return result;
    };
    const asserted = await run(field, true);
    const waited = await run(`Wait for "${fieldId}"`, false);
    const fieldMedia = asserted.mediaWithheld?.screenshots;
    const waitMedia = waited.mediaWithheld?.screenshots;
    assert.ok(fieldMedia && waitMedia);
    assert.deepEqual({ ...fieldMedia, count: fieldMedia.count + 1 }, waitMedia);
    assert.equal(asserted.videoPublication, waited.videoPublication);
    assert.deepEqual(asserted.mediaWithheld?.video, waited.mediaWithheld?.video);
  }
});

for (const shape of ['decline', 'quiet', 'later-wait'] as const) {
  test(`field presence preserves planned press protection: ${shape}`, async () => {
    const open = screen([element('@open', 'Open')]);
    const ready = screen([element('@ready', 'Ready', { kind: 'text' })]);
    const interrupt = screen([element('@skip', 'Skip'), element('@allow', 'Allow')]);
    const page = fieldScreen([
      input(),
      fieldNode(types.text, {
        ref: '@loading',
        identifier: 'loading',
        label: 'Loading',
        rect: { ...fieldFrame, y: 200 },
      }),
    ]);
    if (shape === 'decline') page.elements.push(element('@skip', 'Skip'));
    const tail =
      shape === 'decline'
        ? ''
        : shape === 'quiet'
          ? '\n3. Wait for "Ready" to appear'
          : `\n3. Wait for "${fieldId}"\n4. Wait for "Ready" to appear`;
    const f = exercise(
      [open, page, ready, interrupt],
      `1. Tap "Open"\n2. ${field}${tail}`,
      2,
      shape !== 'quiet',
    );
    // The presence of the dev-menu adapter enables ordinary Wait recovery, even when no menu is shown.
    f.deps.hideDevMenu = async () => assert.fail('the app front never shows a development menu');
    f.deps.platform = undefined;
    let current = open;
    f.deps.captureScreen = async (options) => {
      if (options?.platformPresence) current.coverage = { native: 'complete', react: 'complete' };
      return current;
    };
    const press = f.deps.press;
    f.deps.press = async (ref, context) => {
      await press(ref, context);
      if (ref === '@open') current = page;
      if (ref === '@skip') current = ready;
      return { ok: true, executed: true, proven: false };
    };
    const row = f.deps.row;
    f.deps.row = (r) => {
      row(r);
      if (
        r.outcome === 'pass' &&
        ((shape === 'quiet' && r.line === 2) || (shape === 'later-wait' && r.line === 3))
      )
        current = interrupt;
    };
    const result = await f.run();
    assert.equal(result.steps.find((r) => r.line === 2)?.outcome, 'pass');
    if (shape === 'quiet') {
      assert.equal(result.verdict, 'FAIL');
      assert.equal(result.failure?.step, 3);
      assert.equal(result.failure?.subreason, 'previous-plan-press');
    } else assert.equal(result.verdict, 'PASS');
    assert.deepEqual(
      f.actions,
      shape === 'later-wait' ? ['press @open', 'press @skip'] : ['press @open'],
    );
  });
}
