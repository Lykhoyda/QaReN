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

// What the iOS runner sends for a screen, joined with what React Native reports for its input fields.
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
        capabilities: { press: false, fill: true },
        inputHostIndices: [i],
        hostIndex: i,
        ...field,
      })),
      verdict: { state: 'ok', path: 'interactive', complete: true },
      hostEvidence: {
        complete: true,
        hosts: fields.map(({ testID }) => ({
          role: null,
          roleSource: 'none',
          capabilities: { fill: true },
          ...(testID ? { testID } : {}),
        })),
      },
    }),
  } as never);
}

// Android reports an input's text, hint or bullets as the node's label, and never a separate value.
function android(natives: Node[]): Screen {
  const nodes = natives.map((native, index) => ({
    ref: `@e${index + 1}`,
    index,
    hittable: true,
    enabled: true,
    visibleToUser: true,
    ...native,
  }));
  return applyNativePrivateInputs(
    join(nodes as never, [], 'app', { native: 'complete', react: 'complete' }),
    nodes as never,
  );
}

const NAMED = { testID: 'login_password', label: 'Password', labelOwn: true };
const iosLogin = (count: number, identifier: string | undefined = 'login_password') =>
  ios(
    [
      node('SecureTextField', 'Password', 100, {
        identifier,
        value: count ? bullets(count) : undefined,
        secure: true,
      }),
      CONTINUE,
    ],
    [identifier ? NAMED : { label: 'Password', labelOwn: true }],
  );
const androidLogin = (count: number, identifier?: string) =>
  android([
    node('android.widget.EditText', count ? bullets(count) : 'Password', 100, {
      identifier,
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
      login: await iosLogin(0, undefined),
      typed: await iosLogin(PASSWORD.length, undefined),
    },
    {
      name: 'Android, by testID',
      platform: 'android' as const,
      login: androidLogin(0, 'login_password'),
      typed: androidLogin(PASSWORD.length, 'login_password'),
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
      privacy.didTypeInto(move.type, shown.elements.filter((element) => element.secure)[index]);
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
