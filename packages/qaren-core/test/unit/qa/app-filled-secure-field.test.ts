import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { createJev } from '../../../dist/qa/jev.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import {
  MASK,
  ObservedPrivacy,
  UNREAD_SECURE_SCREEN_TEXT_WITHHELD,
} from '../../../dist/qa/privacy.js';
import { applyNativePrivateInputs } from '../../../dist/qa/private-input.js';
import { join, type Screen } from '../../../dist/qa/screen.js';
import { runPlan, type ActResult } from '../../../dist/qa/walker.js';
import { runnerStartOutput } from '../../../dist/runners/runner-text.js';
import { element, screen, walker } from './judgment-fixtures.ts';
import { nativeCapture } from './platform-presence-fixtures.ts';

// Intent, for the whole file: a password the app put in a secure field reads back only as bullets, so QaReN cannot mask
// it. It must never reach the judgment service, report text or published media when a later screen shows it as plain
// text, and a check that typed the password itself must keep phrase steps.

const PASSWORD = 'maple-Otter-4821';
const bullets = (count: number): string => '•'.repeat(count);

type Node = Record<string, unknown>;
const node = (type: string, label: string | undefined, y: number, extra: Node = {}): Node => ({
  type,
  label,
  identifier: undefined,
  rect: { x: 20, y, width: 300, height: 44 },
  ...extra,
});
const CONTINUE = node('Button', 'Continue', 300, { identifier: 'login_continue' });

// What the iOS runner sends for a screen, joined with what React Native reports for its input fields. React Native gives
// every TextInput its own press handler.
function ios(natives: Node[], fields: Node[] = [], keyboardVisible = false): Promise<Screen> {
  const base = nativeCapture();
  const nodes = [
    base.nodes[0],
    ...natives.map((native, i) => ({
      ...base.nodes[1],
      ...native,
      ref: `@e${i + 1}`,
      index: i + 1,
      presence: { ...base.nodes[1].presence, nodeIndex: i + 1 },
    })),
  ];
  return captureScreen({
    requirePrivateInputs: true,
    appId: 'com.test',
    native: async () => ({
      ...base,
      keyboardVisible,
      nodes,
      snapshotVerdict: { ...base.snapshotVerdict, nodeCount: nodes.length },
    }),
    react: async () => ({
      interactive: fields.map((field, i) => ({
        role: 'textinput',
        capabilities: { press: true, fill: true },
        inputHostIndices: [i],
        hostIndex: i,
        ...field,
      })),
      verdict: { state: 'ok', path: 'interactive', complete: true },
      hostEvidence: {
        complete: true,
        // An entry that names a host shares the one an earlier entry brought.
        hosts: fields
          .filter(({ hostIndex }) => hostIndex === undefined)
          .map(({ testID }) => ({
            role: null,
            roleSource: 'none',
            capabilities: { press: true, fill: true },
            ...(testID ? { testID } : {}),
          })),
      },
    }),
  } as never);
}

// Android reports an input's text, hint or bullets as the node's label, and never a separate value.
function android(natives: Node[], fields: Node[] = []): Screen {
  const nodes = natives.map((native, index) => ({
    ref: `@e${index + 1}`,
    index,
    hittable: true,
    enabled: true,
    visibleToUser: true,
    ...native,
  }));
  return applyNativePrivateInputs(
    join(nodes as never, fields as never, 'app', { native: 'complete', react: 'complete' }),
    nodes as never,
  );
}

const TEST_ID = { identifier: 'login_password' };
const NAMED = { testID: 'login_password', label: 'Password', labelOwn: true };
// `null` gives a field without a testID; `undefined` would fall back to the default one.
const iosLogin = (count: number, identifier: string | null = 'login_password') =>
  ios(
    [
      node('SecureTextField', 'Password', 100, {
        identifier: identifier ?? undefined,
        value: count ? bullets(count) : undefined,
        secure: true,
      }),
      CONTINUE,
    ],
    [identifier ? NAMED : { label: 'Password', labelOwn: true }],
  );
// The Android runner sends the accessibilityLabel of a field without a testID as its identifier, and says so.
const LABELLED = { identifier: 'Password', identifierIsLabel: true };
const androidLogin = (count: number, identity: Node = {}, hint = 'Password') =>
  android([
    node('android.widget.EditText', count ? bullets(count) : hint, 100, {
      ...identity,
      secure: true,
    }),
    node('android.widget.Button', 'Continue', 300, { identifier: 'login_continue' }),
  ]);
const iosAccount = () =>
  ios([
    node('StaticText', 'Your account', 100),
    node('StaticText', `Recovery word ${PASSWORD}`, 160),
    node('Button', 'Done', 300, { identifier: 'account_done' }),
  ]);

// The real client against a local recorder in place of the service: `bodies` is every request that would have left.
function recorder() {
  const bodies: string[] = [];
  const judge = createJev({
    apiKey: 'made-up-key',
    fetch: (async (_url: unknown, init: { body: string }) => {
      bodies.push(init.body);
      const { questions, model } = JSON.parse(init.body) as {
        questions: Record<string, unknown>;
        model: string;
      };
      return Response.json({
        model,
        answers: Object.fromEntries(
          Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.99 }]),
        ),
        usage: { input_tokens: 1 },
      });
    }) as never,
  });
  return { bodies, judge };
}

// An app that shows `login`, then `typed` once a fill reached it, then `account` once Continue was tapped.
function signIn(shown: {
  login: Screen;
  typed?: Screen;
  account: Screen;
  fill?: ActResult;
  platform?: 'ios' | 'android';
}) {
  const { bodies, judge } = recorder();
  let current = shown.login;
  const f = walker([], judge);
  f.deps.platform = shown.platform ?? 'ios';
  f.deps.captureScreen = async () => current;
  f.deps.fill = async () => {
    if (shown.typed) current = shown.typed;
    return shown.fill ?? { ok: true, proven: true };
  };
  f.deps.press = async () => {
    current = shown.account;
    return { ok: true, proven: true };
  };
  return { ...f, bodies };
}

const PHRASE = '### Account\n1. Tap "Continue"\n✓ the account page is open';

test('after a password only the app filled, no later screen reaches the judgment service, a report or a picture', async () => {
  const shown = { login: await iosLogin(PASSWORD.length), account: await iosAccount() };
  const phrase = signIn(shown);
  const refused = await runPlan(parsePlan(PHRASE).blocks!, phrase.deps);
  assert.deepEqual(phrase.bodies, []);
  assert.equal(refused.verdict, 'REFUSED');
  assert.equal(refused.code, 'JEV_WITHHELD');
  // Source: the ask that this refusal prints its code once. The CLI puts the code before this message.
  assert.equal(
    refused.message,
    'a secure field held a value this run did not type, so no screen is sent to the judgment service; use literal steps',
  );
  assert.match(refused.failure?.seen ?? '', /a secure field held a value this run did not type/u);

  const literal = signIn(shown);
  const failed = await runPlan(
    parsePlan('### Account\n1. Tap "Continue"\n✓ "Order shipped"').blocks!,
    literal.deps,
  );
  assert.equal(failed.verdict, 'FAIL', 'a literal check still gives a verdict about the app');
  assert.ok(
    failed.failure?.seen.includes(UNREAD_SECURE_SCREEN_TEXT_WITHHELD),
    failed.failure?.seen,
  );

  for (const [result, rows] of [
    [refused, phrase.rows],
    [failed, literal.rows],
  ] as const) {
    assert.ok(!JSON.stringify([result, rows]).includes(PASSWORD));
    assert.equal(result.privateHistory, true, 'a check that continues this one withholds too');
    assert.equal(result.videoPublication, 'withheld-privacy');
    assert.equal(result.nonStrictPublication, 'withheld-secret');
    assert.equal(rows.at(-1)?.screenshot, undefined);
  }
});

// Source: a Tap written in words ends refused, as the CLI README says, when a field's press capability is unknown, and a
// password only the app filled is the reason named first. A field without a testID has no proven press.
test('a Tap in words beside a password field refuses, and names a filled one first', async () => {
  for (const { name, platform, login } of [
    {
      name: 'iOS',
      platform: 'ios' as const,
      login: (count: number) => iosLogin(count, null),
    },
    {
      name: 'Android',
      platform: 'android' as const,
      login: async (count: number) => androidLogin(count),
    },
  ])
    for (const [count, code, reason] of [
      [PASSWORD.length, 'JEV_WITHHELD', /a secure field held a value this run did not type/u],
      [
        0,
        'SCREEN_EVIDENCE_INCOMPLETE',
        /^(React observations lack|an observation has unknown press).*; write the Tap with the control's label or testID in quotes/u,
      ],
    ] as const) {
      const f = signIn({ login: await login(count), account: await iosAccount(), platform });
      const result = await runPlan(parsePlan('1. Tap the continue button').blocks!, f.deps);
      const where = `${name}, ${count} bullets: ${result.failure?.seen}`;
      assert.equal(result.verdict, 'REFUSED', where);
      assert.equal(result.code, code, where);
      assert.match(result.message ?? '', reason, where);
      assert.equal(result.refusedPlanLine, 1, where);
      assert.equal(result.refusedLineSent, undefined, 'nothing was tapped');
      assert.deepEqual(f.bodies, [], where);
    }
});

// Two text fields that share a testID and have no onChangeText, as React Native 0.85.3 renders them and QaReN's reader
// lists them: each input, and apart from it the press handler of the same host.
const TWIN_LABELS = ['Email', 'Second email'];
const twinInputs = TWIN_LABELS.map((label) => ({
  testID: 'f_email',
  label,
  capabilities: { press: false, fill: true },
}));
const twinHandlers = TWIN_LABELS.map((label, hostIndex) => ({
  role: 'button',
  testID: 'f_email',
  label,
  capabilities: { press: true, fill: false },
  inputHostIndices: [hostIndex],
  hostIndex,
}));
const twinNatives = (type: string) =>
  TWIN_LABELS.map((label, i) => node(type, label, 160 + i * 60, { identifier: 'f_email' }));

// Source: the ask that a Tap in words ends refused, with the advice to quote its target, when React items share a testID,
// and names a password only the app filled first. The advice must hold, so the quoted Tap runs on the same screen.
test('a Tap in words where React items share a testID refuses, names a filled password first, and works in quotes', async () => {
  const cases = [
    {
      platform: 'ios' as const,
      login: (count: number) =>
        ios(
          [
            ...twinNatives('TextField'),
            node('SecureTextField', 'Password', 100, {
              identifier: 'login_password',
              value: count ? bullets(count) : undefined,
              secure: true,
            }),
            CONTINUE,
          ],
          [...twinInputs, NAMED, ...twinHandlers],
        ),
    },
    {
      platform: 'android' as const,
      login: async (count: number) =>
        android(
          [
            ...twinNatives('android.widget.EditText'),
            node('android.widget.EditText', count ? bullets(count) : 'Password', 100, {
              identifier: 'login_password',
              secure: true,
            }),
            node('android.widget.Button', 'Continue', 300, { identifier: 'login_continue' }),
          ],
          [...twinInputs.map((input) => ({ role: 'textinput', ...input })), ...twinHandlers],
        ),
    },
  ];
  for (const { platform, login } of cases)
    for (const [count, code, reason] of [
      [PASSWORD.length, 'JEV_WITHHELD', /a secure field held a value this run did not type/u],
      [
        0,
        'AMBIGUOUS_REFS',
        /^screen references are not unique; write the Tap with the control's label or testID in quotes/u,
      ],
    ] as const) {
      const shown = { login: await login(count), account: await iosAccount(), platform };
      const f = signIn(shown);
      const result = await runPlan(parsePlan('1. Tap the continue button').blocks!, f.deps);
      const where = `${platform}, ${count} bullets: ${result.failure?.seen}`;
      assert.equal(result.verdict, 'REFUSED', where);
      assert.equal(result.code, code, where);
      assert.match(result.message ?? '', reason, where);
      assert.equal(result.refusedPlanLine, 1, where);
      assert.equal(result.refusedLineSent, undefined, 'nothing was tapped');
      assert.deepEqual(f.bodies, [], where);

      const quoted = signIn(shown);
      const tapped = await runPlan(parsePlan('1. Tap "Continue"').blocks!, quoted.deps);
      assert.equal(tapped.verdict, 'PASS', `${platform}, ${count} bullets, in quotes`);
    }
});

// Source: the same README rule on real device reads, where a promo modal covers a Home screen whose buttons stay mounted.
// Behind the action sheet, two pairs of mounted items share a testID.
test('a Tap in words on a modal over a mounted screen refuses without a tap or a request', async () => {
  for (const [platform, read, code] of [
    ['ios', 'ios-promo-modal/check-first-presence', 'SCREEN_EVIDENCE_INCOMPLETE'],
    ['android', 'android-promo-modal/check-first-presence', 'SCREEN_EVIDENCE_INCOMPLETE'],
    ['ios', 'ios-k3b-action-sheet/tap-first-presence', 'AMBIGUOUS_REFS'],
  ] as const) {
    const saved = JSON.parse(
      readFileSync(new URL(`../../fixtures/${read}.json`, import.meta.url), 'utf8'),
    );
    const a = saved.joinArgs ?? saved;
    const covered = join(
      a.nodes,
      a.digest,
      a.front,
      a.coverage,
      a.reactHostEvidence,
      a.nativePresence,
      a.nativeAcquisition,
    );
    const { bodies, judge } = recorder();
    const f = walker([covered], judge);
    f.deps.platform = platform;
    const result = await runPlan(parsePlan('1. Tap the close button').blocks!, f.deps);
    assert.equal(result.verdict, 'REFUSED', read);
    assert.equal(result.code, code, read);
    assert.match(result.message ?? '', /testID in quotes/u, read);
    assert.deepEqual([f.actions, bodies], [[], []], read);
  }
});

test('media stays withheld when a sign-in before the plan opens the published window', async () => {
  const privacy = new ObservedPrivacy();
  privacy.observe(await iosLogin(PASSWORD.length));
  const account = await iosAccount();
  privacy.observe(account);
  privacy.startWindow();
  privacy.observe(account);
  assert.equal(privacy.windowClean(), false);
  assert.equal(privacy.screenshotLatch('non-strict')?.reason, 'unread-secure');
});

// Source: the limit set for this fix. A sign-in the check types itself is the ordinary journey; without its own proof
// every such check would lose its phrase steps.
test('a check that typed the password itself still asks the judgment service, with the password masked', async () => {
  const account = await iosAccount();
  const cases = [
    { name: 'iOS, by testID', login: await iosLogin(0), typed: await iosLogin(PASSWORD.length) },
    {
      name: 'iOS, by label',
      login: await iosLogin(0, null),
      typed: await iosLogin(PASSWORD.length, null),
    },
    {
      name: 'Android, by testID',
      platform: 'android' as const,
      login: androidLogin(0, TEST_ID),
      typed: androidLogin(PASSWORD.length, TEST_ID),
    },
    {
      name: 'Android, by accessibilityLabel',
      platform: 'android' as const,
      login: androidLogin(0, LABELLED, 'Enter it here'),
      typed: androidLogin(PASSWORD.length, LABELLED),
    },
    {
      name: 'Android, by hint',
      platform: 'android' as const,
      login: androidLogin(0),
      typed: androidLogin(PASSWORD.length),
    },
  ];
  for (const { name, ...shown } of cases)
    for (const fill of [
      `Type "${PASSWORD}" into "Password"`,
      'Fill "Password" with input PASSWORD',
    ]) {
      const f = signIn({ ...shown, account });
      const privacy = new ObservedPrivacy();
      f.deps.privacy = privacy;
      const inputs = new RunInputs({ PASSWORD }, ['PASSWORD'], privacy, ['PASSWORD']);
      const blocks = parsePlan(
        `### Account\n1. ${fill}\n2. Tap "Continue"\n✓ the account page is open`,
      ).blocks!;
      const result = fill.includes('input')
        ? await withInputs(inputs, () => runPlan(blocks, f.deps))
        : await runPlan(blocks, f.deps);
      const where = `${name}, ${fill}`;
      assert.equal(result.verdict, 'PASS', `${where}: ${JSON.stringify(result.failure)}`);
      assert.equal(f.bodies.length, 1, where);
      assert.match(f.bodies[0], /Recovery word \[QAREN_VALUE_\d+\]/u, where);
      assert.ok(!f.bodies[0].includes(PASSWORD), where);
    }
});

test('every way of typing into a field explains the bullets it reads back', async () => {
  // React Native reports the input; iOS shows only the wrapper around it until the keyboard is up.
  const hidden = (keyboardVisible: boolean, shown: Node[] = []) =>
    ios([...shown, CONTINUE], [NAMED], keyboardVisible);
  const wrapped = [node('Other', 'Password', 100, { identifier: 'login_password-pressable' })];
  const typed = await iosLogin(PASSWORD.length);
  const refusal: ActResult = {
    ok: false,
    mutation: 'none',
    error: 'TEXT_ENTRY_UNVERIFIED: the field did not take the text',
  };
  for (const { name, login, focused, type } of [
    { name: 'tapping the wrapper', login: await hidden(false, wrapped) },
    { name: 'proven focus', login: await hidden(true), focused: true },
    { name: 'the change handler', login: await hidden(true), focused: true, type: refusal },
  ]) {
    const f = signIn({ login, account: await iosAccount() });
    const privacy = new ObservedPrivacy();
    f.deps.privacy = privacy;
    let current = login;
    const keyboard = await hidden(true, wrapped);
    f.deps.captureScreen = async () => current;
    f.deps.press = async () => {
      current = keyboard;
      return { ok: true, proven: true };
    };
    if (focused) f.deps.reactFocused = async () => true;
    f.deps.typeFocused = async () => {
      if (!type) current = typed;
      return type ?? { ok: true, proven: true };
    };
    f.deps.setByHandler = async () => {
      current = typed;
      return { ok: true, proven: true };
    };
    const result = await runPlan(
      parsePlan(`1. Type "${PASSWORD}" into "login_password"\n2. Wait for "Continue"`).blocks!,
      f.deps,
    );
    assert.equal(result.verdict, 'PASS', `${name}: ${JSON.stringify(result.failure)}`);
    assert.equal(privacy.screenWithholdCause, undefined, name);
  }
});

test('a fill that never reached the app explains nothing', async () => {
  const f = signIn({
    login: await iosLogin(0),
    typed: await iosLogin(PASSWORD.length),
    account: await iosAccount(),
    fill: { ok: false, mutation: 'none', error: 'NOT_HITTABLE: nothing was sent' },
  });
  const privacy = new ObservedPrivacy();
  f.deps.privacy = privacy;
  await runPlan(parsePlan(`1. Type "${PASSWORD}" into "login_password"`).blocks!, f.deps);
  assert.equal(privacy.screenWithholdCause, 'unread-secure');
});

// One screen with secure fields: [label, bullets shown, testID].
const form = (...fields: [string, string | undefined, string?][]): Promise<Screen> =>
  ios(
    fields.map(([label, value, identifier], i) =>
      node('SecureTextField', label, 100 + 60 * i, { identifier, value, secure: true }),
    ),
    fields.map(([label, , testID]) => ({ label, labelOwn: true, ...(testID ? { testID } : {}) })),
  );
type Move = Screen | { type: string; into: [Screen, number] };
function withheldAfter(...moves: Move[]): boolean {
  const privacy = new ObservedPrivacy();
  for (const move of moves)
    if ('type' in move) {
      const [shown, index] = move.into;
      const inputs = shown.elements.filter((element) => element.nativeKind === 'input');
      privacy.didTypeInto(move.type, inputs[index]);
    } else privacy.observe(move);
  return privacy.screenWithholdCause === 'unread-secure';
}

test('typed text explains only its own field, at its own length', async () => {
  const id = 'login_password';
  const empty = await form(['Password', undefined, id]);
  const full = await form(['Password', bullets(16), id]);
  const typed = { type: PASSWORD, into: [empty, 0] as [Screen, number] };
  assert.equal(withheldAfter(empty, typed, full), false, 'the field it typed into');
  assert.equal(withheldAfter(full, typed, full), true, 'the app had filled the field first');
  const other = await form(['Password', bullets(16), 'settings_password']);
  assert.equal(withheldAfter(empty, typed, full, other), true, 'another field of equal length');
  const longer = await form(['Password', bullets(17), id]);
  assert.equal(withheldAfter(empty, typed, longer), true, 'more than was typed');
  const shorter = await form(['Password', bullets(9), id]);
  assert.equal(withheldAfter(empty, typed, shorter, full), false, 'typing seen halfway');
  assert.equal(withheldAfter(empty, typed, full, shorter), true, 'another value after a whole one');

  // The runners count a mask in graphemes or in UTF-16 units.
  const key = { type: 'maple🔑', into: [empty, 0] as [Screen, number] };
  for (const count of [6, 7])
    assert.equal(withheldAfter(empty, key, await form(['Password', bullets(count), id])), false);
});

test('a typed field without a testID stays explained only while it stays on screen', async () => {
  const empty = await form(['Password', undefined], ['Repeat password', undefined]);
  const first = await form(['Password', bullets(16)], ['Repeat password', undefined]);
  const both = await form(['Password', bullets(16)], ['Repeat password', bullets(16)]);
  const password = { type: PASSWORD, into: [empty, 0] as [Screen, number] };
  const repeat = { type: PASSWORD, into: [first, 1] as [Screen, number] };
  assert.equal(withheldAfter(empty, password, first, repeat, both), false, 'both typed');
  assert.equal(withheldAfter(empty, password, both), true, 'the app filled the second one');
  const account = await iosAccount();
  assert.equal(withheldAfter(empty, password, first, account, first), true, 'it left the screen');
  const alone = await form(['Password', undefined]);
  const typedAlone = { type: PASSWORD, into: [alone, 0] as [Screen, number] };
  const current = await form(['Current password', bullets(16)]);
  assert.equal(withheldAfter(alone, typedAlone, current), true, 'its label names another field');

  const hints = android([
    node('android.widget.EditText', 'Password', 100, { secure: true }),
    node('android.widget.EditText', 'Repeat password', 160, { secure: true }),
  ]);
  const androidFirst = android([
    node('android.widget.EditText', bullets(16), 100, { secure: true }),
    node('android.widget.EditText', 'Repeat password', 160, { secure: true }),
  ]);
  const androidBoth = android([
    node('android.widget.EditText', bullets(16), 100, { secure: true }),
    node('android.widget.EditText', bullets(16), 160, { secure: true }),
  ]);
  const typed = { type: PASSWORD, into: [hints, 0] as [Screen, number] };
  const again = { type: PASSWORD, into: [androidFirst, 1] as [Screen, number] };
  assert.equal(withheldAfter(hints, typed, androidFirst, again, androidBoth), false);
  assert.equal(withheldAfter(hints, typed, androidBoth), true, 'one typed field explains one');

  // A wrong password, then the right one. Android replaces the text of a field whose bullets hide its hint; an app may
  // also clear the field first, which leaves one without a hint nameless again.
  const shows = (...labels: (string | undefined)[]) =>
    android(
      labels.map((label, i) =>
        node('android.widget.EditText', label, 100 + 60 * i, { secure: true }),
      ),
    );
  const types = (type: string, shown: Screen, index = 0) => ({
    type,
    into: [shown, index] as [Screen, number],
  });
  const [hint, blank, wrong, right] = [
    shows('Password'),
    shows(undefined),
    shows(bullets(7)),
    shows(bullets(16)),
  ];
  for (const [name, start, retyped] of [
    ['over its bullets', hint, wrong],
    ['after the app cleared it', blank, blank],
  ] as const) {
    const twice = [start, types('wrong-1', start), wrong, retyped, types(PASSWORD, retyped)];
    assert.equal(withheldAfter(...twice, right), false, `typed twice ${name}`);
    assert.equal(withheldAfter(...twice, shows(bullets(17))), true, `not typed, ${name}`);
  }
  const [none, one, two, changed] = [
    shows(undefined, undefined),
    shows(bullets(16), undefined),
    shows(bullets(16), bullets(16)),
    shows(bullets(16), bullets(7)),
  ];
  const pair = [none, types(PASSWORD, none), one, types(PASSWORD, one, 1), two];
  assert.equal(withheldAfter(...pair), false, 'two fields without any label are two typed fields');
  assert.equal(withheldAfter(...pair, types('wrong-1', two, 1), changed), false, 'the second one');
  assert.equal(
    withheldAfter(...pair, types('wrong-1', two, 1), shows(bullets(7), bullets(7))),
    true,
    'typing into one field explains no change in the other',
  );
});

// One form on both platforms: inputs without a testID, from the top down, that show Password while empty. On iOS that is
// their label, on Android their hint, and in the last form also their accessibilityLabel. Each holds nothing, bullets, or
// a text the app shows instead of bullets.
const hides = (text: string | undefined): boolean => text === undefined || text.startsWith('•');
const androidPasswords = async (identity: Node, texts: (string | undefined)[]) =>
  android([
    ...texts.map((text, i) =>
      node('android.widget.EditText', text ?? 'Password', 60 + 60 * i, {
        ...identity,
        secure: hides(text),
      }),
    ),
    node('android.widget.Button', 'Continue', 300, { identifier: 'login_continue' }),
    node('android.widget.Button', 'Show or hide', 360, { identifier: 'login_reveal' }),
  ]);
const passwords = {
  ios: (...texts: (string | undefined)[]) =>
    ios(
      [
        ...texts.map((value, i) =>
          node(hides(value) ? 'SecureTextField' : 'TextField', 'Password', 60 + 60 * i, {
            value,
            secure: hides(value),
          }),
        ),
        CONTINUE,
        node('Button', 'Show or hide', 360, { identifier: 'login_reveal' }),
      ],
      texts.map(() => ({ label: 'Password', labelOwn: true })),
    ),
  android: (...texts: (string | undefined)[]) => androidPasswords({}, texts),
  'android, labelled': (...texts: (string | undefined)[]) => androidPasswords(LABELLED, texts),
};
const PLATFORMS = ['ios', 'android', 'android, labelled'] as const;
const FULL = bullets(PASSWORD.length);

// Source: the ask to keep a record for each of two typed fields that share a label and have no testID.
test('two typed fields with one label are told apart by their place', async () => {
  for (const platform of PLATFORMS) {
    const shows = passwords[platform];
    const [empty, first, both] = [
      await shows(undefined, undefined),
      await shows(FULL, undefined),
      await shows(FULL, FULL),
    ];
    const one = [empty, { type: PASSWORD, into: [empty, 0] }, first] satisfies Move[];
    const two = [...one, { type: PASSWORD, into: [first, 1] }] satisfies Move[];
    assert.equal(withheldAfter(...two, both), false, `${platform}: both typed`);
    assert.equal(withheldAfter(...one, both), true, `${platform}: the app filled the second`);
    assert.equal(
      withheldAfter(...two, await shows(bullets(9), FULL)),
      true,
      `${platform}: the app changed the first while the run typed the second`,
    );
  }
});

// Source: the same ask, "while a field the app filled still withholds them". Only a field that kept its place is proven.
test('a typed field without a testID that moved or scrolled away explains nothing', async () => {
  for (const platform of PLATFORMS) {
    const shows = passwords[platform];
    const [empty, first] = [await shows(undefined, undefined), await shows(FULL, undefined)];
    const typed = [empty, { type: PASSWORD, into: [empty, 0] }, first] satisfies Move[];
    assert.equal(
      withheldAfter(...typed, empty, first),
      true,
      `${platform}: the list scrolled to an empty field, and the app filled that one`,
    );
    assert.equal(
      withheldAfter(...typed, await shows(undefined, FULL)),
      true,
      `${platform}: a new field came in ahead of it`,
    );
    const [below, filled] = [await shows('Ada', undefined), await shows('Ada', FULL)];
    assert.equal(
      withheldAfter(
        below,
        { type: PASSWORD, into: [below, 1] },
        filled,
        await shows(undefined),
        filled,
      ),
      true,
      `${platform}: the field above it left, and came back with a filled one below`,
    );
  }

  const shifted = (up: number, email = true) =>
    ios(
      [
        ...(email ? [node('TextField', 'Email', 100 - up, { value: 'ada@example.test' })] : []),
        node('SecureTextField', 'Password', 160 - up, {
          value: up ? FULL : undefined,
          secure: true,
        }),
      ],
      [...(email ? ['Email'] : []), 'Password'].map((label) => ({ label, labelOwn: true })),
      up > 0,
    );
  const rest = await shifted(0);
  const typed = [rest, { type: PASSWORD, into: [rest, 1] }] satisfies Move[];
  const opened = await shifted(150);
  assert.equal(
    opened.elements.find((element) => element.label === 'Email')?.offscreen,
    true,
    'the keyboard pushed the first field off the screen',
  );
  assert.equal(withheldAfter(...typed, opened), false, 'the keyboard shifted the whole form');
  assert.equal(
    withheldAfter(...typed, opened, await shifted(150, false)),
    true,
    'the shifted form no longer lists its first field',
  );
});

// Source: the decision that a typed password is not trusted once the app has shown it, because the app may put in another
// one in the tap that hides it. While the form shows as many other secure fields as the run typed into, the ask to keep
// the run's steps holds.
test('a typed password the app showed is explained again only beside another secure field', async () => {
  const other = 'stored-Other-482';
  assert.equal(other.length, PASSWORD.length);
  for (const platform of PLATFORMS) {
    const shows = passwords[platform];
    const alone = await shows(undefined);
    assert.equal(
      withheldAfter(
        alone,
        { type: PASSWORD, into: [alone, 0] },
        await shows(FULL),
        await shows(PASSWORD),
        await shows(FULL),
      ),
      true,
      `${platform}: the only secure field shown, then a filled one, in the form or on the next page`,
    );

    const [empty, first] = [await shows(undefined, undefined), await shows(FULL, undefined)];
    const shown = [
      empty,
      { type: PASSWORD, into: [empty, 0] },
      first,
      await shows(PASSWORD, undefined),
    ] satisfies Move[];
    assert.equal(
      withheldAfter(...shown, first, { type: PASSWORD, into: [first, 1] }, await shows(FULL, FULL)),
      false,
      `${platform}: a sign-up form shows and hides the first before the second is typed`,
    );
    assert.equal(
      withheldAfter(
        empty,
        { type: PASSWORD, into: [empty, 0] },
        first,
        { type: PASSWORD, into: [first, 1] },
        await shows(PASSWORD, FULL),
        await shows(FULL, FULL),
      ),
      true,
      `${platform}: a sign-up form shows and hides the first after both were typed`,
    );
    assert.equal(
      withheldAfter(...shown, await shows(other, undefined), first),
      true,
      `${platform}: the app replaced it while it was shown`,
    );
    assert.equal(
      withheldAfter(...shown, await shows(bullets(9), undefined)),
      true,
      `${platform}: it came back shorter`,
    );
    const open = await shows('', undefined);
    assert.equal(
      withheldAfter(
        open,
        { type: PASSWORD, into: [open, 0] },
        await shows(PASSWORD, undefined),
        first,
      ),
      true,
      `${platform}: typed while the app was showing it`,
    );
  }
});

// Source: device QA of the first repair. After two typed fields, one filled field on the next page or in a Modal stands
// at the place of the first, and the first repair took its password for the typed one.
test('a screen with fewer secure fields than the run typed into explains none of them', async () => {
  for (const platform of PLATFORMS) {
    const shows = passwords[platform];
    const [empty, first] = [await shows(undefined, undefined), await shows(FULL, undefined)];
    const typed = [
      empty,
      { type: PASSWORD, into: [empty, 0] },
      first,
      { type: PASSWORD, into: [first, 1] },
      await shows(FULL, FULL),
    ] satisfies Move[];
    assert.equal(withheldAfter(...typed, await shows(FULL)), true, `${platform}: one filled field`);
    assert.equal(
      withheldAfter(...typed, await shows(FULL, 'Ada')),
      true,
      `${platform}: one filled and one plain field`,
    );
  }

  const known = (value?: string) => ['Password', value, 'login_password'] as const;
  const [empty, first] = [
    await form([...known()], ['Repeat password', undefined]),
    await form([...known(FULL)], ['Repeat password', undefined]),
  ];
  assert.equal(
    withheldAfter(
      empty,
      { type: PASSWORD, into: [empty, 0] },
      first,
      { type: PASSWORD, into: [first, 1] },
      await form([...known(FULL)], ['Repeat password', FULL]),
      await form([...known(FULL)]),
    ),
    false,
    'a field with a testID neither counts as one of them nor loses its proof with them',
  );
});

// Source: the review of the same repair. Typing again must not lend the proof of one field to a field with another name,
// and a field typed into twice stays one field.
test('typing again explains the same field, never one with another name', async () => {
  const only = {
    ios: (label: string, value?: string) => form([label, value]),
    android: async (label: string, value?: string) =>
      android([node('android.widget.EditText', value ?? label, 100, { secure: true })]),
    'android, labelled': async (label: string, value?: string) =>
      android([
        node('android.widget.EditText', value ?? 'Enter it here', 100, {
          identifier: label,
          identifierIsLabel: true,
          secure: true,
        }),
      ]),
  };
  for (const platform of PLATFORMS) {
    const [empty, wrong, right] = [
      await only[platform]('Password'),
      await only[platform]('Password', bullets(7)),
      await only[platform]('Password', FULL),
    ];
    const cleared = [
      empty,
      { type: 'wrong-1', into: [empty, 0] },
      wrong,
      empty,
      { type: PASSWORD, into: [empty, 0] },
      right,
    ] satisfies Move[];
    assert.equal(withheldAfter(...cleared), false, `${platform}: cleared and typed again`);
    // Android shows no hint on a filled field, so there only an accessibilityLabel names it.
    if (platform !== 'android')
      assert.equal(
        withheldAfter(...cleared, await only[platform]('Vault key', FULL)),
        true,
        `${platform}: then a filled field with another name`,
      );

    const vault = await only[platform]('Vault key');
    assert.equal(
      withheldAfter(
        empty,
        { type: PASSWORD, into: [empty, 0] },
        right,
        vault,
        { type: PASSWORD, into: [vault, 0] },
        right,
      ),
      true,
      `${platform}: typed into a Modal with its own field, then the form is back with a value`,
    );

    const shows = passwords[platform];
    const [start, below] = [await shows(undefined), await shows('Ada', undefined)];
    assert.equal(
      withheldAfter(
        start,
        { type: 'wrong-1', into: [start, 0] },
        await shows(bullets(7)),
        below,
        { type: PASSWORD, into: [below, 1] },
        await shows('Ada', FULL),
      ),
      false,
      `${platform}: the app cleared it and added a field above it`,
    );
  }
});

// Source: the QA of the same repair, which found an app value that fits only the first of two passwords typed into one
// field. A first password that is back in the field looks the same, whether the app refused the second or put it back.
test('after typing again only the newest value is explained', async () => {
  for (const platform of PLATFORMS) {
    const shows = passwords[platform];
    const [empty, long, short] = [
      await shows(undefined, undefined),
      await shows(FULL, undefined),
      await shows(bullets(7), undefined),
    ];
    const again = [
      empty,
      { type: PASSWORD, into: [empty, 0] },
      long,
      { type: 'wrong-1', into: [long, 0] },
    ] satisfies Move[];
    assert.equal(withheldAfter(...again, short, short), false, `${platform}: the new one`);
    for (const [name, ...after] of [
      ['the first, because the app refused the new one', long, long],
      ['the new one, then a value as long as the first', short, long],
      ['the new one as text, then as long as the first', await shows('wrong-1', undefined), long],
      ['nothing, then a value as long as the first', empty, long],
      ['the start of a value as long as the first', await shows(bullets(12), undefined)],
      ['the first, then a value as long as the refused one', long, short],
    ] as [string, ...Screen[]][])
      assert.equal(withheldAfter(...again, ...after), true, `${platform}: ${name}`);
    assert.equal(
      withheldAfter(
        empty,
        { type: 'wrong-1', into: [empty, 0] },
        short,
        { type: PASSWORD, into: [short, 0] },
        short,
      ),
      true,
      `${platform}: a shorter first one is not the start of the longer one the app refused`,
    );
  }
});

// Source: the decision to keep the earlier rule for a field with a testID, because one testID can stand on several fields.
test('with a testID every value typed into the field stays explained', async () => {
  for (const [platform, login] of [
    ['ios', iosLogin],
    ['android', async (count: number) => androidLogin(count, TEST_ID)],
  ] as const) {
    const [empty, long, short, start] = await Promise.all([0, 16, 7, 3].map((n) => login(n)));
    const again = [
      empty,
      { type: PASSWORD, into: [empty, 0] },
      long,
      { type: 'wrong-1', into: [long, 0] },
    ] satisfies Move[];
    assert.equal(withheldAfter(...again, long), false, `${platform}: the first value`);
    assert.equal(withheldAfter(...again, start, short), false, `${platform}: seen halfway`);
  }
});

// Source: the ask and the device QA above, seen from a whole check. The last page shows a password only the app knows as
// plain text, so a run that cannot explain every field must ask nothing about it.
test('a whole check asks about the page after its own sign-in, and never after one it cannot explain', async () => {
  const own = 'cedar-Lantern-29';
  const type = (text: string) => `Type "${text}" into "Password"`;
  const [reveal, go] = ['Tap "Show or hide"', 'Tap "Continue"'];
  const two = [[undefined], [FULL, undefined], [FULL, FULL]];
  for (const [name, platform, forms, steps, explained] of [
    // Two reachable fields with one label name no single target on iOS, so only Android can type both on one screen.
    ['two fields', 'android', two, [type(own), type(own)], true],
    [
      'the first of two shown and hidden',
      'android',
      [[undefined], [FULL, undefined], [own, undefined], [FULL, undefined], [FULL, FULL]],
      [type(own), reveal, reveal, type(own)],
      true,
    ],
    [
      'two fields, then one the app filled',
      'android',
      [...two, [FULL]],
      [type(own), type(own), go],
      false,
    ],
    [
      'one field, then one with its label that the app filled',
      'android, labelled',
      [[undefined], [FULL, FULL]],
      [type(own)],
      false,
    ],
    ...PLATFORMS.map(
      (platform) =>
        [
          'swapped in the tap that hides it',
          platform,
          [[undefined], [FULL], [own], [FULL]],
          [type(own), reveal, reveal],
          false,
        ] as const,
    ),
  ] as const) {
    const screens = [
      ...(await Promise.all(forms.map((texts) => passwords[platform](...texts)))),
      await iosAccount(),
    ];
    const { bodies, judge } = recorder();
    const f = walker([], judge);
    const privacy = new ObservedPrivacy();
    let at = 0;
    const next = async (): Promise<ActResult> => {
      at += 1;
      return { ok: true, proven: true };
    };
    f.deps.platform = platform === 'ios' ? 'ios' : 'android';
    Object.assign(f.deps, { privacy, fill: next, press: next });
    f.deps.captureScreen = async () => screens[at];
    const plan = [...steps, go].map((step, i) => `${i + 1}. ${step}`).join('\n');
    const result = await runPlan(
      parsePlan(`### Account\n${plan}\n✓ the account page is open`).blocks!,
      f.deps,
    );
    const where = `${name}, ${platform}`;
    assert.equal(at, screens.length - 1, `${where}: the run reached the last page`);
    assert.equal(bodies.length, explained ? 1 : 0, `${where}: ${JSON.stringify(result.failure)}`);
    assert.equal(result.code, explained ? undefined : 'JEV_WITHHELD', where);
    assert.ok(!bodies.join().includes(own), where);
  }
});

// Source: the ask that a check which typed the password itself keeps its phrase steps. A described Scroll that finds its
// target decides once more on the screen without the fields that are out of view; those are still in the form.
test('a described Scroll past a field above the typed password keeps the phrase steps', async () => {
  const form = (up: number) =>
    ios(
      [
        node('TextField', 'Email', 100 - up, { value: 'ada@example.test' }),
        node('SecureTextField', 'Password', 160 - up, {
          value: up ? FULL : undefined,
          secure: true,
        }),
        node('StaticText', 'End of the form', 240),
        CONTINUE,
      ],
      ['Email', 'Password'].map((label) => ({ label, labelOwn: true })),
    );
  for (const [up, away] of [
    [150, ['Email']],
    [300, ['Email', 'Password']],
  ] as const) {
    const screens = [await form(0), await form(up), await iosAccount()];
    assert.deepEqual(
      screens[1].elements.filter((element) => element.offscreen).map((element) => element.label),
      away,
    );
    const { bodies, judge } = recorder();
    const f = walker([], judge);
    const privacy = new ObservedPrivacy();
    let at = 0;
    const next = async (): Promise<ActResult> => {
      at += 1;
      return { ok: true, proven: true };
    };
    Object.assign(f.deps, { platform: 'ios', privacy, fill: next, press: next });
    f.deps.captureScreen = async () => screens[at];
    const result = await runPlan(
      parsePlan(
        `### Account\n1. Type "${PASSWORD}" into "Password"\n2. Scroll down until the end of the form\n3. Tap "Continue"\n✓ the account page is open`,
      ).blocks!,
      f.deps,
    );
    const where = `out of view: ${away.join(' and ')}`;
    assert.equal(result.verdict, 'PASS', `${where}: ${JSON.stringify(result.failure)}`);
    assert.equal(privacy.screenWithholdCause, undefined, where);
    assert.equal(bodies.length, 3, `${where}: the Scroll asks twice, the check once`);
  }
});

// Source: the loss the README names. Android does not report a form behind the app's own alert, so only a testID says
// that the field after it is the one before it.
test("after the app's own Android alert, only a field with a testID is still explained", () => {
  const alert = android([
    node('android.widget.TextView', 'Wrong password', 100),
    node('android.widget.Button', 'OK', 300),
  ]);
  for (const identity of [{}, LABELLED, TEST_ID]) {
    const [empty, full] = [androidLogin(0, identity), androidLogin(PASSWORD.length, identity)];
    const typed = { type: PASSWORD, into: [empty, 0] as [Screen, number] };
    assert.equal(
      withheldAfter(empty, typed, full, alert, full),
      identity !== TEST_ID,
      JSON.stringify(identity),
    );
  }
});

// Source: the device QA of an earlier repair. Two password fields with one accessibilityLabel and no testID counted as
// one field, so a value the app put into the other one reached the judgment service.
test('an accessibilityLabel that Android fields share explains only the field the run typed into', () => {
  // One field each: [accessibilityLabel, text, hint, testID]. Text that is not bullets is shown in the open.
  type Field = [string | undefined, string | undefined, string?, string?];
  const page = (...fields: Field[]) =>
    android(
      fields.map(([label, text, hint, testID], i) =>
        node('android.widget.EditText', text ?? hint ?? label, 100 + 60 * i, {
          identifier: testID ?? label,
          identifierIsLabel: !testID && !!label,
          secure: hides(text),
        }),
      ),
    );
  const into = (screen: Screen, index: number): Move => ({ type: PASSWORD, into: [screen, index] });
  const EMAIL: Field = ['Email', 'ada@example.test'];
  const login = page(EMAIL, ['Password', undefined]);
  const signedIn = [login, into(login, 1), page(EMAIL, ['Password', FULL])];
  assert.equal(
    withheldAfter(...signedIn, page(['Password', FULL])),
    true,
    'one the app filled, on a page without the field above it',
  );
  assert.equal(
    withheldAfter(...signedIn, page(EMAIL, ['Card PIN', FULL], ['Password', undefined])),
    true,
    'one with another label at its place',
  );

  const [first, second] = [page(['Password', undefined]), page(['Repeat password', undefined])];
  const pages = [first, into(first, 0), page(['Password', FULL]), second, into(second, 0)];
  assert.equal(
    withheldAfter(...pages, page(['Repeat password', FULL])),
    false,
    'typed on two pages, each with a label of its own',
  );
  assert.equal(
    withheldAfter(first, into(first, 0), page(['Password', FULL], [undefined, FULL])),
    true,
    'one without a label that the app filled beside it',
  );

  const pin: Field = ['Card PIN', undefined];
  const open = page([undefined, undefined, 'Password'], pin);
  const hidden = page([undefined, FULL], pin);
  assert.equal(
    withheldAfter(open, into(open, 0), hidden, page([undefined, PASSWORD], pin), hidden),
    true,
    'a labelled field does not stand in for a typed one without a label that the app shows and hides',
  );
  const mixed = page(EMAIL, [undefined, undefined, 'Password']);
  assert.equal(
    withheldAfter(mixed, into(mixed, 1), page(EMAIL, [undefined, FULL]), page([undefined, FULL])),
    false,
    'a typed field without a label, after a labelled one above it went away',
  );

  const known = (text?: string) =>
    page(['Password', text, 'Choose', 'new'], ['Password', undefined, 'Repeat', 'repeat']);
  const [empty, filled] = [known(), known(FULL)];
  assert.equal(
    withheldAfter(empty, into(empty, 0), filled, page(EMAIL), filled),
    false,
    'a field with a testID is known by that, whatever its label',
  );
});

test("Android's briefly shown last character counts only when it is the typed one", () => {
  const shows = (text: string) =>
    android([node('android.widget.EditText', text, 100, { identifier: 'pin', secure: true })]);
  const empty = shows('PIN');
  const typed = { type: '4821', into: [empty, 0] as [Screen, number] };
  assert.equal(withheldAfter(empty, typed, shows('•••1')), false);
  assert.equal(withheldAfter(empty, typed, shows('•••7')), true);
});

test('bullets that are the placeholder of a field proven empty are not a value', async () => {
  const field = { testID: 'login_password', placeholder: bullets(8) };
  const shown = (extra: Node) =>
    ios(
      [
        node('SecureTextField', undefined, 100, {
          identifier: 'login_password',
          value: bullets(8),
          secure: true,
        }),
      ],
      [{ ...field, ...extra }],
    );
  assert.equal(withheldAfter(await shown({ empty: true })), false);
  assert.equal(withheldAfter(await shown({})), true, 'without the proof it may be a password');
});

const sawAppFilledPassword = async (): Promise<ObservedPrivacy> => {
  const privacy = new ObservedPrivacy();
  privacy.observe(await iosLogin(PASSWORD.length));
  return privacy;
};

test('an interruption is dismissed without asking the judgment service about its screen', async () => {
  const f = signIn({
    login: screen([element('@promo_close', 'Close')]),
    account: screen([element('@settings', 'Settings')]),
  });
  f.deps.privacy = await sawAppFilledPassword();
  f.deps.interruptionVeto = true;
  f.deps.hideDevMenu = async () => {};
  const result = await runPlan(parsePlan('1. Tap "Settings"').blocks!, f.deps);
  assert.deepEqual(f.bodies, []);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  assert.equal(result.recoveries, 1);
});

test('from that field on, a run writes no app identifier and no runner output', async () => {
  const run = async (typed: boolean) => {
    const appRoot = mkdtempSync(joinPath(tmpdir(), 'app-filled-'));
    try {
      const f = signIn({ login: await iosLogin(PASSWORD.length), account: await iosAccount() });
      if (typed) {
        const privacy = new ObservedPrivacy();
        const empty = await iosLogin(0);
        privacy.didTypeInto(PASSWORD, empty.elements.find((element) => element.secure)!);
        f.deps.privacy = privacy;
      }
      const result = await runPlan(
        parsePlan('### Account\n1. Tap "Continue"\n2. Wait for "Done"').blocks!,
        f.deps,
        [],
        { appRoot, appId: 'com.test', platform: 'ios' },
      );
      assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
      const saved = readdirSync(appRoot, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => readFileSync(joinPath(entry.parentPath, entry.name), 'utf8'));
      return JSON.stringify([result, f.rows, saved]);
    } finally {
      rmSync(appRoot, { recursive: true, force: true });
    }
  };
  assert.match(
    await run(true),
    /account_done/u,
    'an ordinary run saves the identifier it resolved',
  );
  assert.doesNotMatch(await run(false), /account_done|login_continue/u);

  const printed = `INSTRUMENTATION_STATUS: text=${PASSWORD}`;
  const output = (privacy: ObservedPrivacy) =>
    withInputs(new RunInputs({}, [], privacy), () => runnerStartOutput('', printed));
  assert.equal(output(new ObservedPrivacy()), printed);
  assert.equal(output(await sawAppFilledPassword()), '[private output withheld]');
});

test('an identity a saved block acts on is masked once the field was seen, not before', async () => {
  const privacy = new ObservedPrivacy();
  privacy.maskStoredIdentities(['signin_9931']);
  assert.equal(
    privacy.redact('the stored testID "signin_9931"'),
    'the stored testID "signin_9931"',
  );
  privacy.observe(await iosLogin(PASSWORD.length));
  assert.equal(privacy.redact('the stored testID "signin_9931"'), `the stored testID "${MASK}"`);
});
