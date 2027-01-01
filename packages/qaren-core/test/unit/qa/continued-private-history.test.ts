import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import {
  CONTINUED_SCREEN_TEXT_WITHHELD,
  INPUT_SCREEN_TEXT_WITHHELD,
  MASK,
  ObservedPrivacy,
  mentionsPrivateValue,
} from '../../../dist/qa/privacy.js';
import { applyNativePrivateInputs } from '../../../dist/qa/private-input.js';
import { join } from '../../../dist/qa/screen.js';
import { screenNow, targetMissDiagnostic } from '../../../dist/qa/target-miss.js';
import { withheldJudge } from '../../../dist/qa/questions.js';
import { loginBlock, runPlan } from '../../../dist/qa/walker.js';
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

  const signIn = (values: Record<string, string>) =>
    screen([
      element('@email', 'Email', { kind: 'input', value: values['@email'] }),
      element('@password', 'Password', {
        kind: 'input',
        secure: true,
        value: values['@password']?.replace(/./gu, '•'),
      }),
      element('@done', 'Done', { kind: 'text' }),
    ]);
  const PASSWORD = 'Synthetic-Pass-7781';
  const privacy = new ObservedPrivacy();
  const inputs = new RunInputs({ EMAIL, PASSWORD }, ['EMAIL', 'PASSWORD'], privacy, ['EMAIL']);
  const own = walker(
    [],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const values: Record<string, string> = {};
  own.deps.captureScreen = async () => signIn(values);
  own.deps.fill = async (ref, text) => {
    values[ref] = text;
    return { ok: true, proven: true };
  };
  own.deps.privacy = privacy;
  const inputOnly = await withInputs(inputs, () =>
    runPlan(
      parsePlan(
        '1. Fill "Email" with input EMAIL (test-pii)\n2. Fill "Password" with input PASSWORD\n3. Wait for "Done"',
      ).blocks!,
      own.deps,
    ),
  );
  assert.equal(inputOnly.verdict, 'PASS');
  assert.equal(
    inputOnly.privateHistory,
    undefined,
    'the CLI carries runtime input values itself, and the password field shows only their bullets',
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

// An Android password field reads back as bullets, in its label, once typed into; those are not text the app showed, so
// the walk records no private history for them, and the typed value never reaches its result.
test('an Android password field that shows only the bullets of a typed input leaves no private history and no value', async () => {
  const PASSWORD = 'Synthetic-Pass-7781';
  const form = (label: string) => {
    const shared = { hittable: true, enabled: true, visibleToUser: true };
    const nodes = [
      {
        ...shared,
        ref: '@password',
        type: 'android.widget.EditText',
        label,
        identifier: 'login_password',
        secure: true,
        rect: { x: 20, y: 100, width: 300, height: 44 },
      },
      {
        ...shared,
        ref: '@done',
        type: 'android.widget.TextView',
        label: 'Done',
        rect: { x: 20, y: 200, width: 300, height: 44 },
      },
    ];
    const digest = [
      {
        role: 'textinput',
        testID: 'login_password',
        placeholder: 'Password',
        capabilities: { press: false, fill: true },
        inputHostIndices: [0],
      },
    ];
    const hosts = {
      hosts: [
        { role: null, roleSource: 'none', capabilities: { fill: true }, testID: 'login_password' },
      ],
      complete: true,
    };
    return applyNativePrivateInputs(
      join(nodes, digest, 'app', { native: 'complete', react: 'complete' }, hosts),
      nodes,
    );
  };
  const privacy = new ObservedPrivacy();
  const inputs = new RunInputs({ PASSWORD }, ['PASSWORD'], privacy, ['PASSWORD']);
  const android = walker(
    [],
    scriptedJudge(() => assert.fail('model-free')),
  );
  let shown = form('Password');
  android.deps.captureScreen = async () => shown;
  android.deps.fill = async (_ref, text) => {
    shown = form('•'.repeat(text.length));
    return { ok: true, proven: true };
  };
  android.deps.platform = 'android';
  android.deps.privacy = privacy;
  const result = await withInputs(inputs, () =>
    runPlan(
      parsePlan('1. Fill "Password" with input PASSWORD\n2. Wait for "Done"').blocks!,
      android.deps,
    ),
  );
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  assert.equal(result.privateHistory, undefined);
  assert.doesNotMatch(JSON.stringify([result, android.rows]), new RegExp(PASSWORD));
});

test('native capture counts a placeholder read as no history only on proof the field is empty, and still masks it', () => {
  const learned = (label: string, value?: string, empty = false, type = 'SecureTextField') => {
    const nodes = [
      {
        ref: '@password',
        type,
        label,
        value,
        identifier: 'login_password',
        hittable: true,
        enabled: true,
        rect: { x: 20, y: 100, width: 300, height: 44 },
      },
    ];
    const digest = [
      {
        role: 'textinput',
        testID: 'login_password',
        placeholder: 'Password',
        ...(empty ? { empty: true } : {}),
        capabilities: { press: false, fill: true },
        inputHostIndices: [0],
      },
    ];
    const hosts = {
      hosts: [
        { role: null, roleSource: 'none', capabilities: { fill: true }, testID: 'login_password' },
      ],
      complete: true,
    };
    const shown = applyNativePrivateInputs(
      join(nodes, digest, 'app', { native: 'complete', react: 'complete' }, hosts),
      nodes,
    );
    assert.equal(shown.elements[0].placeholder, 'Password');
    assert.equal(shown.elements[0].secure, type === 'SecureTextField');
    const privacy = new ObservedPrivacy();
    privacy.observe(shown);
    for (const read of [label, value].filter((text): text is string => !!text))
      assert.equal(mentionsPrivateValue(shown, read), true, 'every read stays masked');
    return privacy.learnedPrivate;
  };
  assert.equal(
    learned('Password'),
    false,
    'an empty secure field reads its placeholder as its label',
  );
  assert.equal(learned('Password', 'Password'), false, 'or as its value');
  assert.equal(learned(LEARNED), true, 'a secure label that is the typed value');
  assert.equal(learned('Password', LEARNED), true, 'a secure field that reports its real value');
  assert.equal(
    learned('Password', '••••••••'),
    true,
    'a filled secure field whose label equals its placeholder may be showing the typed value',
  );
  assert.equal(
    learned('Password', 'Password', false, 'TextField'),
    true,
    'a plain field whose native value equals its placeholder may hold that text',
  );
  assert.equal(
    learned('Password', 'Password', true, 'TextField'),
    false,
    'unless the React tree holds its controlled value as empty',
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

function filesUnder(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(joinPath(root, entry.name))
      : [readFileSync(joinPath(root, entry.name), 'utf8')],
  );
}

test('under inherited history only plan literals leave as a selector, in rows, the ledger and saved blocks', async () => {
  const accountScreen = () =>
    screen([
      element('@account', 'Account', { testID: LEARNED }),
      element('@done', 'Done', { testID: 'done_button' }),
    ]);
  const walk = async (inherited: boolean) => {
    const appRoot = mkdtempSync(joinPath(tmpdir(), 'continued-selectors-'));
    try {
      const f = walker([accountScreen()], withheldJudge);
      const privacy = new ObservedPrivacy();
      if (inherited) privacy.inheritHistory();
      f.deps.privacy = privacy;
      const blocks = parsePlan('### Account\n1. Tap "Account"\n2. Tap "done_button"').blocks!;
      const ledger = await runPlan(blocks, f.deps, [], {
        appRoot,
        appId: 'com.example.app',
        platform: 'ios',
      });
      assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
      return {
        out: JSON.stringify([ledger, f.rows, filesUnder(appRoot)]),
        selectors: ledger.steps.map((row) => row.selector),
        saved: filesUnder(appRoot).length,
      };
    } finally {
      rmSync(appRoot, { recursive: true, force: true });
    }
  };
  const fresh = await walk(false);
  assert.ok(fresh.out.includes(LEARNED), 'a fresh check stores the app identifier it resolved');
  const continued = await walk(true);
  assert.ok(!continued.out.includes(LEARNED), continued.out);
  assert.deepEqual(continued.selectors, [undefined, { id: 'done_button' }]);
});

// Saves the Account block with app identifiers, as a fresh check would, and returns a run that continues from it.
async function savedAccount(
  appRoot: string,
  lines = '1. Tap "Account"\n2. Tap "Done"\n3. Wait for "Saved"',
) {
  const plan = parsePlan(`### Account\n${lines}`).blocks!;
  const store = { appRoot, appId: 'com.example.app', platform: 'ios' as const };
  const shown = (done?: string, saved?: string) =>
    screen([
      element('@account', 'Account', { testID: LEARNED }),
      element('@done', 'Done', done ? { testID: done } : {}),
      element('@saved', 'Saved', { kind: 'text', ...(saved ? { testID: saved } : {}) }),
    ]);
  const first = walker([shown('q7', 'z9')], withheldJudge);
  first.deps.privacy = new ObservedPrivacy();
  const saved = await runPlan(plan, first.deps, [], store);
  assert.equal(saved.verdict, 'PASS', JSON.stringify(saved.failure));
  assert.deepEqual(saved.blocksWritten, ['account']);
  return async (done?: string, saved?: string, inherited = true, inputs: string[] = []) => {
    const continued = walker([shown(done, saved)], withheldJudge);
    const privacy = new ObservedPrivacy();
    if (inherited) privacy.inheritHistory();
    privacy.classifyInputs(inputs);
    continued.deps.privacy = privacy;
    const ledger = await runPlan(plan, continued.deps, [], store);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    return { ledger, out: JSON.stringify([ledger, continued.rows]) };
  };
}

test('a continued replay rewrites its block only with plan words', async () => {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'continued-replay-'));
  try {
    const continued = await savedAccount(appRoot);
    const before = filesUnder(appRoot).join('\n');
    assert.match(before, /tapOn: \{ id: "q7" \}/u);

    // Done lost its id and Saved gained another: line 2 and 3 can store only an app identifier, so nothing is written.
    const kept = await continued('done_v2', 'saved_v2');
    assert.equal(kept.ledger.blocks?.[0]?.source, 'patched', JSON.stringify(kept.ledger.blocks));
    assert.deepEqual(kept.ledger.blocksWritten, []);
    assert.equal(filesUnder(appRoot).join('\n'), before, 'the saved block is untouched');
    for (const id of [LEARNED, 'done_v2', 'saved_v2'])
      assert.ok(!kept.out.includes(id), `${id}: ${kept.out}`);

    // Done and Saved carry no id: the walked lines store the plan's own words in place of the saved ids.
    const rewritten = await continued();
    assert.equal(rewritten.ledger.blocks?.[0]?.source, 'patched');
    assert.deepEqual(rewritten.ledger.blocksWritten, ['account']);
    const after = filesUnder(appRoot).join('\n');
    assert.match(after, /tapOn: \{ text: "Done" \}/u);
    assert.match(after, /visible: \{ text: "Saved" \}/u);
    assert.ok(!after.includes('q7') && !after.includes('z9'), after);
    assert.ok(after.includes(LEARNED), 'the replayed line keeps the selector already saved');
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
});

// A Wait in words is judged by them, and a patched save still writes its line back as it was saved.
for (const [name, saved, inherited] of [
  ['its element has another testID now', 'saved_v2', false],
  ['the run withholds screens', 'z9', true],
] as const)
  test(`a patched save keeps the testID of a Wait in words before the missed line when ${name}`, async () => {
    const appRoot = mkdtempSync(joinPath(tmpdir(), 'continued-replay-'));
    const again = await savedAccount(appRoot, '1. Wait for "Saved"\n2. Tap "Done"');
    const { ledger } = await again(undefined, saved, inherited);
    assert.deepEqual(ledger.blocksWritten, ['account'], JSON.stringify(ledger.blocks));
    const after = filesUnder(appRoot).join('\n');
    assert.match(after, /visible: \{ id: "z9" \}/u);
    assert.match(after, /tapOn: \{ text: "Done" \}/u);
  });

for (const line of ['Wait for "Saved"', 'Scroll down until "Saved"'])
  test(`a patched save is withheld when the saved testID of a line in words is protected now: ${line}`, async () => {
    const appRoot = mkdtempSync(joinPath(tmpdir(), 'continued-replay-'));
    const again = await savedAccount(appRoot, `1. ${line}\n2. Tap "Done"`);
    const before = filesUnder(appRoot);
    const { ledger } = await again(undefined, 'saved_v2', false, ['z9']);
    assert.equal(ledger.blocks?.[0]?.source, 'patched', JSON.stringify(ledger.blocks));
    assert.deepEqual([ledger.blocksWritten, filesUnder(appRoot)], [[], before]);
  });

test('a continued replay withholds a short saved identity from its failure reasons', async () => {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'continued-replay-'));
  try {
    const continued = await savedAccount(appRoot);
    // Saved lost its two-letter id: the Wait finds its words and names no id.
    const wait = (await continued('q7')).out;
    assert.ok(!wait.includes('match the stored'), wait);
    // Done lost its two-letter id: the stored Tap misses at line 2.
    const tap = (await continued()).out;
    assert.ok(tap.includes(`0 eligible elements match the stored testID \\"${MASK}\\"`), tap);
    for (const out of [wait, tap])
      for (const id of ['"q7', '"z9', LEARNED]) assert.ok(!out.includes(id), `${id}: ${out}`);
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('a continued check masks short identifiers in its candidate lists', async () => {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'continued-replay-'));
  try {
    await savedAccount(appRoot);
    const store = { appRoot, appId: 'com.example.app', platform: 'ios' as const };
    const twins = () =>
      screen([
        element('@account', 'Account', { testID: LEARNED }),
        element('@done', 'Done', { testID: 'q7' }),
        element('@done-2', 'Done', { testID: 'q7' }),
        element('@saved', 'Saved', { kind: 'text', testID: 'z9' }),
      ]);
    const reasons = async (inherited: boolean, plan: string) => {
      const f = walker([twins()], withheldJudge);
      const privacy = new ObservedPrivacy();
      if (inherited) privacy.inheritHistory();
      f.deps.privacy = privacy;
      const ledger = await runPlan(parsePlan(plan).blocks!, f.deps, [], store);
      assert.equal(ledger.verdict, 'FAIL', JSON.stringify(ledger));
      return JSON.stringify([ledger, f.rows]);
    };
    const replay = '### Account\n1. Tap "Account"\n2. Tap "Done"\n3. Wait for "Saved"';
    // The saved Tap's id now names two controls; so does the plan's own quote.
    for (const plan of [replay, '1. Tap "Done"']) {
      const fresh = await reasons(false, plan);
      assert.match(fresh, /id=q7[^;]*; [^"]*id=q7/u, 'a fresh check lists both candidates by id');
      const out = await reasons(true, plan);
      assert.match(out, new RegExp(`id=${MASK}[^;]*; [^"]*id=${MASK}`, 'u'), out);
      assert.match(out, /frame=/u, 'counts and frames stay');
      for (const id of ['q7', 'z9', LEARNED]) assert.ok(!out.includes(id), `${id}: ${out}`);
    }
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('a continued check masks the identities a saved login block acts on', async () => {
  const stored = {
    header: { name: 'Sign in', appId: 'com.example.app', platform: 'ios' },
    steps: [{ raw: '1. Tap "Sign in"', kind: 'press', selector: { id: 'signin_9931' } }],
  } as never;
  const masked = async (inherited: boolean) => {
    const f = walker([doneScreen()], withheldJudge);
    const privacy = new ObservedPrivacy();
    if (inherited) privacy.inheritHistory();
    f.deps.privacy = privacy;
    f.deps.login = { marker: { id: 'login-screen' }, block: loginBlock('sign-in', stored) };
    const ledger = await runPlan(parsePlan('1. Tap "Done"').blocks!, f.deps);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    return privacy.redact('the stored testID "signin_9931"');
  };
  assert.equal(await masked(false), 'the stored testID "signin_9931"');
  assert.equal(await masked(true), `the stored testID "${MASK}"`);
});

test('inherited history names the withheld screen text and failure reasons when strict inputs also apply', async () => {
  const privacy = new ObservedPrivacy();
  const inputs = new RunInputs({ EMAIL }, ['EMAIL'], privacy, ['EMAIL']);
  privacy.inheritHistory();
  privacy.observe(welcomeScreen());
  assert.deepEqual(privacy.screenText(welcomeScreen()), [CONTINUED_SCREEN_TEXT_WITHHELD]);
  const f = walker([welcomeScreen()], withheldJudge);
  f.deps.privacy = privacy;
  const failed = await withInputs(inputs, () =>
    runPlan(parsePlan('1. Tap "Missing"').blocks!, f.deps),
  );
  assert.equal(failed.verdict, 'FAIL');
  const out = JSON.stringify(failed);
  assert.ok(out.includes(CONTINUED_SCREEN_TEXT_WITHHELD), out);
  assert.ok(!out.includes(INPUT_SCREEN_TEXT_WITHHELD), out);
  assert.ok(!out.includes(LEARNED), out);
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
  // Source: the ask that this refusal prints its code once. The CLI puts the code before this message.
  assert.equal(
    refused.message,
    'the check this run continues saw private text, so no screen is sent to the judgment service; use literal steps',
  );
  assert.ok(!JSON.stringify(refused).includes(LEARNED), JSON.stringify(refused));
  assert.equal(withheldJudge.calls.length, 0);
});

test('the request accepts private history only as true, on iOS or Android, for an app QaReN built', () => {
  for (const platform of [{}, { platform: 'android' }])
    assert.equal(
      parsePrivateRequest(requestLine({ privateHistory: true, ...platform })).request
        .privateHistory,
      true,
    );
  assert.equal(parsePrivateRequest(requestLine({})).request.privateHistory, undefined);
  assert.equal(
    parsePrivateRequest(requestLine({ appSource: 'installed' })).request.appSource,
    'installed',
  );
  for (const bad of [
    { privateHistory: false },
    { privateHistory: 'yes' },
    { privateHistory: true, appSource: 'installed' },
    { privateHistory: true, platform: 'android', appSource: 'installed' },
  ])
    assert.throws(() => parsePrivateRequest(requestLine(bad)), JSON.stringify(bad));
});
