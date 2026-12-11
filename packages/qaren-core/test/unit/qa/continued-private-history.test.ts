import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import {
  CONTINUED_SCREEN_TEXT_WITHHELD,
  MASK,
  ObservedPrivacy,
  capturePrivateScreen,
  mentionsPrivateValue,
} from '../../../dist/qa/privacy.js';
import { screenNow, targetMissDiagnostic } from '../../../dist/qa/target-miss.js';
import { withheldJudge } from '../../../dist/qa/questions.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { parsePrivateRequest } from '../../../dist/qa/wire.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const EMAIL = 'qa.tester+run7@staging.example.test';
const LEARNED = 'account-4477-private';

const doneScreen = () => screen([element('@done', 'Done', { kind: 'text' })]);
const welcomeScreen = () =>
  screen([element('@welcome', `Welcome ${LEARNED}`, { kind: 'text' }), element('@done', 'Done')]);

function requestLine(extra: Record<string, unknown>): string {
  const payload = {
    runId: 'check-1',
    t0: 1770000000000,
    walkBudgetMs: 300000,
    attachBudgetMs: 120_000,
    plan: '1. Wait for "Done"\n',
    platform: 'ios',
    appId: 'com.test',
    appRoot: '/tmp/app',
    runDir: '/tmp/runs/check-1',
    lease: 'check-1:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: 'UDID',
      deviceName: 'iPhone',
      metroPort: 8791,
      metroUrlForDevice: 'http://127.0.0.1:8791',
      worktree: '/tmp/app',
    },
    ...extra,
  };
  return JSON.stringify({ v: 1, runId: 'check-1', seq: 1, type: 'request', payload });
}

test('the walk reports private history for text it saw or typed, never for runtime inputs alone', async () => {
  const plain = walker(
    [doneScreen()],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const clean = await runPlan(parsePlan('1. Wait for "Done"').blocks!, plain.deps);
  assert.equal(clean.verdict, 'PASS');
  assert.equal(clean.privateHistory, undefined, 'nothing private was seen');

  const field = screen([
    element('@name', 'Name', { kind: 'input', value: LEARNED }),
    element('@done', 'Done', { kind: 'text' }),
  ]);
  const observed = walker(
    [field],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const seen = await runPlan(parsePlan('1. Wait for "Done"').blocks!, observed.deps);
  assert.equal(seen.verdict, 'PASS');
  assert.equal(seen.privateHistory, true, 'a value an editable field showed');

  const typed = walker(
    [field],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const literal = await runPlan(
    parsePlan('1. Type "fixture-literal" into "Name"\n2. Wait for "Done"').blocks!,
    typed.deps,
  );
  assert.equal(literal.privateHistory, true, 'a literal the plan typed');

  const emailField = screen([
    element('@email', 'Email', { kind: 'input', value: EMAIL }),
    element('@password', 'Password', { kind: 'input', secure: true, value: '••••••••' }),
    element('@done', 'Done', { kind: 'text' }),
  ]);
  const privacy = new ObservedPrivacy();
  const inputs = new RunInputs({ EMAIL }, ['EMAIL'], privacy, ['EMAIL']);
  const own = walker(
    [emailField],
    scriptedJudge(() => assert.fail('model-free')),
  );
  own.deps.privacy = privacy;
  const inputOnly = await withInputs(inputs, () =>
    runPlan(
      parsePlan('1. Fill "Email" with input EMAIL (test-pii)\n2. Wait for "Done"').blocks!,
      own.deps,
    ),
  );
  assert.equal(inputOnly.verdict, 'PASS');
  assert.equal(
    inputOnly.privateHistory,
    undefined,
    'the CLI carries runtime input values itself, and a secure field reports only bullets',
  );

  const shownSecret = screen([
    element('@password', 'Password', { kind: 'input', secure: true, value: LEARNED }),
    element('@done', 'Done', { kind: 'text' }),
  ]);
  const secure = walker(
    [shownSecret],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const exposed = await runPlan(parsePlan('1. Wait for "Done"').blocks!, secure.deps);
  assert.equal(exposed.privateHistory, true, 'a secure field that reports its real value');
});

test('a secure label masked as a possible value marks history unless it equals its own placeholder', () => {
  const learned = (label: string, placeholder: string, extra: { value?: string } = {}) => {
    const password = element('@password', label, { kind: 'input', secure: true, placeholder });
    const other = element('@nickname', 'Nickname', { kind: 'input', ...extra });
    const shown = screen([password, other, element('@done', 'Done', { kind: 'text' })]);
    capturePrivateScreen(shown, [
      { values: [], secure: true, elements: [password], associationUnique: true },
      ...(extra.value
        ? [{ values: [extra.value], secure: false, elements: [other], associationUnique: true }]
        : []),
    ]);
    const privacy = new ObservedPrivacy();
    privacy.observe(shown);
    assert.equal(mentionsPrivateValue(shown, label), true, 'the label is still masked');
    return privacy.learnedPrivate;
  };
  assert.equal(learned('Password', 'Password'), false, 'an empty field reads as its placeholder');
  assert.equal(learned('Password', 'Enter your password'), true, 'a label unlike the placeholder');
  assert.equal(
    learned('Password', 'Password', { value: 'Password' }),
    true,
    'the same text read as another field value',
  );
});

test('a continued check masks every control identifier in its failure screen', () => {
  const shown = screen([
    element('@account', 'Account', { testID: LEARNED }),
    element('@done', 'Done', { testID: 'done_button' }),
  ]);
  const target = { phrase: 'Account', quoted: 'Account', exact: 'text' as const };
  const fresh = new ObservedPrivacy();
  fresh.observe(shown);
  assert.deepEqual(
    screenNow(shown, target, 0, false, fresh, 'press').controls.map((control) => control.id),
    [LEARNED, 'done_button'],
    'a fresh check knows no private identifier',
  );
  const privacy = new ObservedPrivacy();
  privacy.inheritHistory();
  privacy.observe(shown);
  const now = screenNow(shown, target, 0, false, privacy, 'press');
  assert.deepEqual(
    now.controls.map((control) => control.id),
    [MASK, MASK],
  );
  const miss = targetMissDiagnostic(
    { phrase: 'account', quoted: 'account', exact: 'id' as const },
    shown,
    1,
    false,
    privacy,
    'press',
  );
  assert.ok(miss.candidates.length > 0, JSON.stringify(miss));
  assert.ok(!JSON.stringify([now, miss]).includes(LEARNED), JSON.stringify([now, miss]));
});

test('an inherited history withholds media and screen text on every screen and keeps the flag', () => {
  const privacy = new ObservedPrivacy();
  assert.equal(privacy.learnedPrivate, false);
  privacy.inheritHistory();
  for (const shown of [welcomeScreen(), doneScreen()]) {
    privacy.observe(shown);
    privacy.startWindow();
    assert.equal(privacy.windowClean(), false);
    assert.equal(privacy.canScreenshot(), false);
    assert.equal(privacy.screenshotLatch('non-strict')?.reason, 'continued-private');
    assert.equal(privacy.secretWindowLatched()?.reason, 'continued-private');
    assert.deepEqual(privacy.screenText(shown), [CONTINUED_SCREEN_TEXT_WITHHELD]);
  }
  assert.equal(privacy.learnedPrivate, true, 'a check continuing from this one inherits it');
});

test('inherited history names the withholding even after runtime inputs marked it first', () => {
  const privacy = new ObservedPrivacy();
  privacy.classifyInputs([EMAIL]);
  assert.equal(privacy.latched()?.reason, 'runtime-input');
  privacy.inheritHistory();
  privacy.observe(doneScreen());
  privacy.startWindow();
  for (const latch of [
    privacy.latched(),
    privacy.windowLatched(),
    privacy.screenshotLatch('strict'),
    privacy.screenshotLatch('non-strict'),
    privacy.secretWindowLatched(),
  ])
    assert.equal(latch?.reason, 'continued-private');
});

test('a continued walk with private history asks Jev nothing and refuses a phrase step', async () => {
  const privacy = new ObservedPrivacy();
  privacy.inheritHistory();
  const literal = walker([welcomeScreen()], withheldJudge);
  literal.deps.privacy = privacy;
  const passed = await runPlan(parsePlan('1. Wait for "Done"').blocks!, literal.deps);
  assert.equal(passed.verdict, 'PASS', 'literal steps need no judgment');
  assert.equal(passed.privateHistory, true);

  const phrase = walker([welcomeScreen()], withheldJudge);
  const inherited = new ObservedPrivacy();
  inherited.inheritHistory();
  phrase.deps.privacy = inherited;
  const refused = await runPlan(
    parsePlan('1. Tap the button that finishes setup').blocks!,
    phrase.deps,
  );
  assert.equal(refused.verdict, 'REFUSED');
  assert.equal((refused as { code?: string }).code, 'JEV_WITHHELD');
  assert.ok(!JSON.stringify(refused).includes(LEARNED), JSON.stringify(refused));
  assert.equal(withheldJudge.calls.length, 0);
});

test('the request accepts private history only as true on iOS', () => {
  assert.equal(
    parsePrivateRequest(requestLine({ privateHistory: true })).request.privateHistory,
    true,
  );
  assert.equal(parsePrivateRequest(requestLine({})).request.privateHistory, undefined);
  for (const bad of [
    { privateHistory: false },
    { privateHistory: 'yes' },
    { privateHistory: true, platform: 'android' },
  ])
    assert.throws(() => parsePrivateRequest(requestLine(bad)), JSON.stringify(bad));
});
