import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parsePlan, parseStep } from '../../../dist/qa/plan.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import {
  INPUT_SCREEN_TEXT_WITHHELD,
  MASK,
  ObservedPrivacy,
  captureInputPrivacy,
  emailForms,
  inputCheckSubject,
  isPrivateInput,
  nativeLabelMayBeValue,
} from '../../../dist/qa/privacy.js';
import { join as joinScreen } from '../../../dist/qa/screen.js';
import { applyNativePrivateInputs } from '../../../dist/qa/private-input.js';
import type { FillPrivacyDiagnostic } from '../../../dist/qa/diagnostics.js';
import { cleanDiagnostic } from '../../../dist/qa/diagnostics.js';
import { createJev, JEV_MODEL } from '../../../dist/qa/jev.js';
import { decideScreen } from '../../../dist/qa/resolve.js';
import { describeError, HandlerError } from '../../../dist/qa/adapt.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const EMAIL = 'qa.tester+run7@staging.example.test';
const PASSWORD = 'fake-pass-0000';
const PHONE = '+44 7700 900123';

test('(test-pii) and (non-secret) declare one TEST-PII tier; (secret) states the default', () => {
  const fill = (suffix: string) => parseStep(`Fill "email" with input EMAIL${suffix}`);
  assert.deepEqual(fill(' (test-pii)'), fill(' (non-secret)'));
  assert.equal((fill(' (TEST-PII)') as { sensitivity?: string }).sensitivity, 'non-secret');
  assert.deepEqual(fill(' (secret)'), fill(''));
  assert.deepEqual(parseStep('Fill "email" with input EMAIL (test-pii) (any method)'), {
    ...(fill(' (test-pii)') as object),
    anyMethod: true,
  });
  for (const text of [
    'Fill "field" with "fixture" (test-pii)',
    'Fill "field" with "fixture" (secret)',
    'Type "fixture" into "field" (test-pii)',
    'Expect input EMAIL on screen (test-pii)',
  ])
    assert.ok(parsePlan(`1. ${text}`).refused, text);
  assert.ok(parsePlan('### Login (test-pii)\n1. Tap "Sign in"\n').refused);
  assert.ok(
    parsePlan('1. Fill "a" with input EMAIL (test-pii)\n2. Fill "b" with input EMAIL\n').refused,
  );
  assert.ok(
    parsePlan(
      '1. Fill "a" with input EMAIL (test-pii)\n2. Fill "b" with input EMAIL (non-secret)\n',
    ).blocks,
  );
});

test('derived e-mail forms cover the local part, plus-less local part, domain and encodings', () => {
  const forms = emailForms(EMAIL);
  for (const form of [
    'qa.tester+run7',
    'qa.tester',
    'staging.example.test',
    'qa.tester%2Brun7%40staging.example.test',
    'qa.tester+run7&#64;staging.example.test',
    'qa.tester+run7&commat;staging.example.test',
  ])
    assert.ok(forms.includes(form), form);
  assert.deepEqual(emailForms('not an e-mail'), []);
  assert.deepEqual(emailForms(PASSWORD), []);
  assert.ok(!emailForms('ab@x.io').includes('ab'), 'short parts are not masked alone');
});

const accountScreen = () =>
  screen(
    [
      element('@email', `Signed in as ${EMAIL}`, { kind: 'text' }),
      element('@greeting', 'Hello qa.tester', { kind: 'text' }),
      element('@encoded', 'next=qa.tester%2Brun7%40staging.example.test', { kind: 'text' }),
      element('@phone', `Phone ${PHONE}`, { kind: 'text' }),
    ],
    ['Account'],
  );

function privacyFor(values: Record<string, string>, testPii: string[]) {
  const privacy = new ObservedPrivacy();
  const inputs = new RunInputs(values, Object.keys(values), privacy, testPii);
  return { privacy, inputs };
}

for (const labelSource of ['none', 'value', 'descendant'] as const) {
  for (const tier of ['test-pii', 'secret', 'secret-alias'] as const) {
    test(`a readable native ${tier} Fill with ${labelSource} label privacy uses its declared tier`, async () => {
      const nodes = [
        {
          ref: '@email',
          type: 'TextField',
          identifier: 'email',
          ...(labelSource === 'none' ? {} : { label: EMAIL }),
          value: '',
          secure: false,
          hittable: true,
          enabled: true,
          rect: { x: 10, y: 20, width: 200, height: 40 },
        },
      ];
      const login = applyNativePrivateInputs(
        joinScreen(nodes, [], 'app', { native: 'complete', react: 'complete' }, undefined, {
          source: 'xcui-live',
          nodes: [{ status: 'observed', labelSource }],
        }),
        nodes,
      );
      const target = login.elements[0];
      assert.equal(target.secure, false);
      assert.equal(inputCheckSubject(target), 'supported');
      assert.equal(nativeLabelMayBeValue(target), true);
      assert.equal(isPrivateInput(target), true);
      const f = walker(
        [login],
        scriptedJudge(() => assert.fail('model-free')),
      );
      const { privacy, inputs } = privacyFor(
        tier === 'secret-alias' ? { EMAIL, SECRET: EMAIL } : { EMAIL },
        tier === 'secret' ? [] : ['EMAIL'],
      );
      f.deps.privacy = privacy;
      f.deps.videoPolicy = 'non-strict';
      const events: FillPrivacyDiagnostic[] = [];
      f.deps.fillPrivacy = (event) => events.push(event);
      let privateFill: boolean | undefined;
      f.deps.fill = async (_ref, _text, _context, privateValue) => {
        privateFill = privateValue;
        return { ok: true, proven: true };
      };
      const result = await withInputs(inputs, () =>
        runPlan(
          parsePlan(`1. Fill "email" with input EMAIL${tier === 'secret' ? '' : ' (test-pii)'}`)
            .blocks!,
          f.deps,
        ),
      );
      assert.equal(result.verdict, 'PASS');
      assert.equal(
        result.nonStrictPublication,
        tier === 'test-pii' ? 'eligible' : 'withheld-secret',
      );
      assert.equal(
        privateFill,
        tier !== 'test-pii',
        'only readable TEST-PII without a SECRET collision may reach host readback',
      );
      assert.equal(inputs.hasStrictInputs, tier !== 'test-pii');
      assert.deepEqual(events, [
        {
          kind: 'fill-privacy',
          line: 1,
          cause: 'label-may-be-value',
          privateValue: tier !== 'test-pii',
        },
      ]);
      assert.equal(privacy.canScreenshot(), false);
      assert.ok(!JSON.stringify({ result, rows: f.rows }).includes(EMAIL));
    });
  }
}

for (const tier of ['test-pii', 'secret'] as const)
  for (const policy of ['non-strict', 'strict'] as const)
    test(`an unreadable ${tier} target under ${policy} video keeps its declared tier`, async () => {
      const target = () => {
        const field = element('@email', 'Email', { kind: 'input', testID: 'email' });
        captureInputPrivacy(field, {
          checkSubject: 'unknown',
          nativeLabelMayBeValue: false,
          values: [],
        });
        return field;
      };
      const form = () => screen([target(), element('@next', 'Next', { testID: 'next' })]);
      let account = false;
      const f = walker(
        [form()],
        scriptedJudge(() => assert.fail('model-free')),
      );
      f.deps.captureScreen = async () => (account ? accountScreen() : form());
      f.deps.videoPolicy = policy;
      const { privacy, inputs } = privacyFor({ EMAIL }, tier === 'test-pii' ? ['EMAIL'] : []);
      f.deps.privacy = privacy;
      const events: FillPrivacyDiagnostic[] = [];
      f.deps.fillPrivacy = (event) => events.push(event);
      let privateFill: boolean | undefined;
      f.deps.fill = async (_ref, _text, _context, privateValue) => {
        privateFill = privateValue;
        return { ok: true, proven: true };
      };
      f.deps.press = async () => {
        account = true;
        return { ok: true, proven: true };
      };
      const result = await withInputs(inputs, () =>
        runPlan(
          parsePlan(
            `1. Fill "email" with input EMAIL (${tier})\n2. Tap "next"\n✓ "Account"\n3. Wait for "Billing address"`,
          ).blocks!,
          f.deps,
        ),
      );
      const relaxed = tier === 'test-pii';
      assert.equal(result.verdict, 'FAIL');
      assert.equal(result.failure?.step, 4);
      assert.equal(privateFill, !relaxed);
      assert.equal(inputs.hasStrictInputs, !relaxed);
      assert.deepEqual(events, [
        {
          kind: 'fill-privacy',
          line: 1,
          cause: 'unreadable-check-subject',
          privateValue: !relaxed,
        },
      ]);
      assert.equal(result.nonStrictPublication, relaxed ? 'eligible' : 'withheld-secret');
      const account_ = result.steps.find((step) => step.line === 3)!;
      assert.equal(Boolean(account_.screenshot), relaxed && policy === 'non-strict');
      if (policy === 'non-strict')
        assert.equal(result.mediaWithheld?.video?.reason, relaxed ? undefined : 'concealed-fill');
      else assert.notEqual(result.videoPublication, 'eligible');
      const seen = result.failure?.seen ?? '';
      assert.equal(seen.includes(INPUT_SCREEN_TEXT_WITHHELD), !relaxed, seen);
      if (relaxed) assert.ok(seen.includes('Signed in as'), seen);
      const durable = JSON.stringify({ result, rows: f.rows });
      for (const leaked of [EMAIL, 'qa.tester', 'staging.example.test'])
        assert.ok(!durable.includes(leaked), `leaked ${leaked}`);
    });

for (const native of [{ type: 'TextField', secure: true }, { type: 'SecureTextField' }]) {
  test(`TEST-PII cannot override native secure evidence ${JSON.stringify(native)}`, async () => {
    const login = joinScreen(
      [
        {
          ...native,
          ref: '@code',
          identifier: 'code',
          label: 'Code',
          hittable: true,
          enabled: true,
          rect: { x: 10, y: 20, width: 200, height: 40 },
        },
      ],
      [],
      'app',
      { native: 'complete', react: 'complete' },
      undefined,
      { source: 'xcui-live', nodes: [{ status: 'observed', labelSource: 'direct' }] },
    );
    assert.equal(login.elements[0].secure, true);
    const f = walker(
      [login],
      scriptedJudge(() => assert.fail('model-free')),
    );
    const { privacy, inputs } = privacyFor({ CODE: PASSWORD }, ['CODE']);
    f.deps.privacy = privacy;
    const events: FillPrivacyDiagnostic[] = [];
    f.deps.fillPrivacy = (event) => events.push(event);
    let fills = 0;
    f.deps.fill = async (_ref, _text, _context, privateValue) => {
      assert.equal(privateValue, true);
      fills++;
      return { ok: true, proven: true };
    };
    const result = await withInputs(inputs, () =>
      runPlan(parsePlan('1. Fill "code" with input CODE (test-pii)').blocks!, f.deps),
    );
    assert.equal(result.verdict, 'PASS');
    assert.equal(fills, 1);
    assert.deepEqual(events, [
      { kind: 'fill-privacy', line: 1, cause: 'secure-field', privateValue: true },
    ]);
    assert.equal(inputs.hasStrictInputs, true);
    assert.ok(!JSON.stringify({ result, rows: f.rows }).includes(PASSWORD));
  });
}

test('Fill privacy diagnostics retain only fixed causes, a line and a protection flag', () => {
  const event = { kind: 'fill-privacy', line: 1, cause: 'secure-field', privateValue: true };
  assert.deepEqual(cleanDiagnostic({ ...event, value: EMAIL, label: PASSWORD }), event);
  for (const patch of [
    { cause: EMAIL },
    { cause: '' },
    { line: 0 },
    { line: -1 },
    { line: 1.5 },
    { line: Number.MAX_SAFE_INTEGER + 1 },
    { privateValue: 'true' },
  ])
    assert.equal(cleanDiagnostic({ ...event, ...patch }), undefined);
});

test('SECRET value collisions protect TEST-PII fills regardless of slot name', () => {
  for (const [secret, alias] of [
    ['same-value', 'same-value'],
    ['café-value', 'cafe\u0301-value'],
    ['left"right', 'left\\"right'],
    ['123456', '12-34 56'],
  ]) {
    const { inputs } = privacyFor({ SECRET: secret, ALIAS: alias, FIXTURE: EMAIL }, [
      'ALIAS',
      'FIXTURE',
    ]);
    assert.equal(inputs.protectFill('ALIAS'), true);
    assert.equal(inputs.protectFill('SECRET'), true);
    assert.equal(inputs.protectFill('FIXTURE'), false);
  }
});

test('a secure fill also protects another TEST-PII slot with the same value', () => {
  const { inputs } = privacyFor({ CODE: PASSWORD, ALIAS: PASSWORD }, ['CODE', 'ALIAS']);
  assert.equal(inputs.protectFill('ALIAS'), false);
  assert.equal(inputs.protectFill('CODE', true), true);
  assert.equal(inputs.protectFill('ALIAS'), true);
});

test('an aliased SECRET fill reaches the host as private and retains value-free evidence', async () => {
  const login = screen([element('@code', 'Code', { kind: 'input', testID: 'code' })]);
  const f = walker(
    [login],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const { privacy, inputs } = privacyFor({ SECRET: PASSWORD, ALIAS: PASSWORD }, ['ALIAS']);
  f.deps.privacy = privacy;
  let fills = 0;
  f.deps.fill = async (_ref, _text, _context, privateValue) => {
    assert.equal(privateValue, true, 'host must not read back an aliased SECRET');
    fills += 1;
    return { ok: true, proven: true };
  };
  const result = await withInputs(inputs, () =>
    runPlan(parsePlan('1. Fill "code" with input ALIAS (test-pii)').blocks!, f.deps),
  );
  assert.equal(fills, 1);
  assert.equal(result.verdict, 'PASS');
  assert.equal(privacy.canScreenshot(), false);
  assert.ok(!JSON.stringify({ result, rows: f.rows }).includes(PASSWORD));
  assert.equal(privacy.redact(`typed ${PASSWORD}`), `typed ${MASK}`);
});

test('screen text is withheld only when the run holds a SECRET input', () => {
  const shown = accountScreen();
  const secret = privacyFor({ EMAIL, PASSWORD }, ['EMAIL']);
  assert.deepEqual(secret.privacy.screenText(shown), [INPUT_SCREEN_TEXT_WITHHELD]);
  assert.equal(secret.inputs.hasStrictInputs, true);

  const strictEmail = privacyFor({ EMAIL }, []);
  assert.equal(strictEmail.privacy.textWithheld(shown), INPUT_SCREEN_TEXT_WITHHELD);

  const testPii = privacyFor({ EMAIL }, ['EMAIL']);
  assert.equal(testPii.inputs.hasStrictInputs, false);
  assert.equal(testPii.inputs.hasInputs, true);
  assert.equal(testPii.privacy.textWithheld(shown), undefined);
  const text = testPii.privacy.screenText(shown).join(' | ');
  for (const leaked of [EMAIL, 'qa.tester', 'staging.example.test', '%40staging'])
    assert.ok(!text.includes(leaked), `${leaked} in ${text}`);
  assert.ok(text.includes('Signed in as'), text);
  assert.ok(text.includes(PHONE), 'undeclared on-screen data is not covered by value redaction');
  assert.equal(testPii.privacy.canScreenshot(), false, 'media stays withheld');
});

test('a re-cased TEST-PII e-mail is still redacted from retained screen text', () => {
  const declared = 'QATESTER@EXAMPLE.TEST';
  const { privacy } = privacyFor({ EMAIL: declared }, ['EMAIL']);
  const shown = screen(
    [
      element('@email', 'Signed in as qatester@example.test', { kind: 'text' }),
      element('@name', 'Welcome back, Qatester', { kind: 'text' }),
    ],
    ['Account'],
  );
  assert.equal(privacy.textWithheld(shown), undefined);
  const text = privacy.screenText(shown).join(' | ');
  for (const leaked of ['qatester@example.test', 'Qatester', 'example.test'])
    assert.ok(!text.includes(leaked), `${leaked} in ${text}`);
  assert.ok(text.includes('Signed in as'), text);
});

test('derived and re-cased inputs mask without asserting full-value equality', async () => {
  const declared = 'qa.tester@example.test';
  const { privacy } = privacyFor({ EMAIL: declared }, ['EMAIL']);
  const mask = privacy.maskForModel(privacy.modelValues(), []);
  assert.equal(mask.apply(declared), mask.tokens[0]);
  for (const observed of [...emailForms(declared), declared.toUpperCase()]) {
    assert.equal(mask.apply(observed), MASK, observed);
    assert.equal(privacy.redact(observed), MASK, observed);
    for (const [expected, actual] of [
      [declared, observed],
      [observed, declared],
    ]) {
      const judge = scriptedJudge(() => assert.fail('unequal private forms must stay unsure'));
      const shown = screen([element('@account', `Signed in as ${actual}`, { kind: 'text' })]);
      for (const kind of ['check', 'wait', 'scroll'] as const) {
        const claim = `${expected} is visible`;
        const decision = await decideScreen(
          shown,
          judge,
          kind === 'check' ? { kind, text: claim, literal: false, line: 1 } : undefined,
          kind === 'wait'
            ? { kind, target: { phrase: claim }, line: 1 }
            : kind === 'scroll'
              ? { kind, direction: 'down', until: { phrase: claim }, line: 1 }
              : undefined,
          privacy.modelValues(),
          privacy,
        );
        assert.equal(kind === 'check' ? decision.check : decision.visibility?.verdict, 'unsure');
      }
      assert.equal(judge.requests.length, 0);
    }
  }
  const judge = scriptedJudge((questions) =>
    Object.fromEntries(Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.99 }])),
  );
  const decision = await decideScreen(
    screen([element('@account', `Signed in as ${declared}`, { kind: 'text' })]),
    judge,
    { kind: 'check', text: `${declared} is visible`, literal: false, line: 1 },
    undefined,
    privacy.modelValues(),
    privacy,
  );
  assert.equal(decision.check, 'pass');
  assert.equal(judge.requests.length, 1);
});

test('exact and normalized inputs win over derived forms independent of declaration order', async () => {
  for (const [email, name, observed] of [
    ['alice@example.test', 'alice', 'alice'],
    ['alice@example.test', 'example.test', 'example.test'],
    ['alice@example.test', 'ALICE', 'ALICE'],
    ['café@example.test', 'café', 'cafe\u0301'],
    ['cafe\u0301@example.test', 'cafe\u0301', 'café'],
  ]) {
    for (const values of [
      { EMAIL: email, NAME: name },
      { NAME: name, EMAIL: email },
    ]) {
      const { privacy } = privacyFor(values, ['EMAIL', 'NAME']);
      const mask = privacy.maskForModel(privacy.modelValues(), []);
      const nameToken = mask.apply(name);
      assert.ok(mask.tokens.includes(nameToken));
      assert.equal(mask.apply(observed), nameToken);
      assert.notEqual(nameToken, mask.apply(email));
      assert.equal(privacy.redact(observed), MASK);
      assert.equal(
        mask.describeElement(element('@name', observed, { kind: 'text' }), (e) => e.label ?? ''),
        nameToken,
      );
      assert.equal(mask.applyPlanLine(`1. Tap "${observed}"`), `1. Tap "${nameToken}"`);
      for (const kind of ['check', 'wait', 'scroll'] as const) {
        const judge = scriptedJudge((questions) =>
          Object.fromEntries(
            Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.99 }]),
          ),
        );
        const claim = `${name} is visible`;
        const decision = await decideScreen(
          screen([element('@name', observed, { kind: 'text' })]),
          judge,
          kind === 'check' ? { kind, text: claim, literal: false, line: 1 } : undefined,
          kind === 'wait'
            ? { kind, target: { phrase: claim }, line: 1 }
            : kind === 'scroll'
              ? { kind, direction: 'down', until: { phrase: claim }, line: 1 }
              : undefined,
          privacy.modelValues(),
          privacy,
        );
        assert.equal(
          kind === 'check' ? decision.check : decision.visibility?.verdict,
          kind === 'check' ? 'pass' : 'present',
        );
        assert.equal(judge.requests.length, 1);
      }
    }
  }
});

// Intent: a runtime input is hidden in any letter case, over the exact characters the app showed. The CLI's logs hide
// the same rows (redact.rs).
test('the shared letter-case table redacts original screen and error spans', () => {
  const rows = JSON.parse(
    readFileSync(new URL('../../fixtures/letter-case.json', import.meta.url), 'utf8'),
  ) as { typed: string; text: string; masked: string }[];
  assert.ok(rows.length > 0);
  for (const { typed, text, masked } of rows) {
    const { privacy, inputs } = privacyFor({ ADDRESS: typed }, ['ADDRESS']);
    const name = JSON.stringify({ typed, text });
    assert.equal(privacy.redact(text), masked, name);
    assert.equal(privacy.redactIdentifier(text), masked, name);
    assert.deepEqual(
      privacy.screenText(screen([element('@address', text, { kind: 'text' })])),
      [masked],
      name,
    );
    assert.equal(withInputs(inputs, () => describeError(new Error(text))).message, masked, name);
    const mask = privacy.maskForModel(privacy.modelValues(), []);
    assert.equal(mask.apply(text), masked, name);
    assert.equal(mask.apply(typed), mask.tokens[0], name);
  }
});

test('a TEST-PII run reports failure screen text redacted by the declared value', async () => {
  const f = walker(
    [accountScreen()],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const { privacy, inputs } = privacyFor({ EMAIL }, ['EMAIL']);
  f.deps.privacy = privacy;
  const result = await withInputs(inputs, () =>
    runPlan(parsePlan('1. Wait for "Billing address"').blocks!, f.deps),
  );
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.strictInputs, undefined, 'a TEST-PII run reports no secret tier');
  const seen = result.failure?.seen ?? '';
  assert.ok(!seen.includes(INPUT_SCREEN_TEXT_WITHHELD), seen);
  assert.ok(seen.includes('Signed in as'), seen);
  const durable = JSON.stringify(result);
  for (const leaked of [EMAIL, 'qa.tester', 'staging.example.test'])
    assert.ok(!durable.includes(leaked), `leaked ${leaked}`);
});

// Intent: the app shows SCHMIDT for anna.schmidt@example.com, and QaReN prints it nowhere.
test('a part of a TEST-PII address shown in other letter case is absent from the whole result', async () => {
  const f = walker(
    [
      screen([
        element('@name', 'Policy holder SCHMIDT', { kind: 'text' }),
        element('@greeting', 'Hello Anna', { kind: 'text' }),
      ]),
    ],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const { privacy, inputs } = privacyFor({ EMAIL: 'anna.schmidt@example.com' }, ['EMAIL']);
  f.deps.privacy = privacy;
  const result = await withInputs(inputs, () =>
    runPlan(parsePlan('1. Wait for "Billing address"').blocks!, f.deps),
  );
  assert.equal(result.verdict, 'FAIL');
  const seen = result.failure?.seen ?? '';
  assert.ok(seen.includes(`Policy holder ${MASK}`) && seen.includes(`Hello ${MASK}`), seen);
  assert.doesNotMatch(JSON.stringify({ result, rows: f.rows }), /schmidt|anna/i);
});

// Intent: a judge request hides the same parts, and the opaque tokens stay whole so equal values still compare.
for (const [email, shown] of [
  ['karen.schmidt@example.org', 'SCHMIDT'],
  ['KAREN.SCHMIDT@EXAMPLE.ORG', 'Schmidt'],
])
  test(`the judge request for ${email} hides ${shown} and keeps its value tokens`, async () => {
    const { privacy, inputs } = privacyFor({ EMAIL: email }, ['EMAIL']);
    let body = '';
    const judge = createJev({
      apiKey: 'fake-private-credential',
      fetch: async (_url, init) => {
        body = String(init?.body);
        const questions = Object.keys((JSON.parse(body) as { questions: object }).questions);
        return Response.json({
          model: JEV_MODEL,
          answers: Object.fromEntries(questions.map((id) => [id, { type: 'noul', noul: 0.99 }])),
          usage: { input_tokens: 25 },
        });
      },
    });
    const decision = await withInputs(inputs, () =>
      decideScreen(
        screen([
          element('@email', `Signed in as ${email}`, { kind: 'text' }),
          element('@name', `Policy holder ${shown}`, { kind: 'text' }),
        ]),
        judge,
        { kind: 'check', text: `${email} is visible`, literal: false, line: 1 },
        undefined,
        privacy.modelValues(),
        privacy,
      ),
    );
    assert.equal(decision.check, 'pass');
    assert.ok(body.includes('Signed in as [QAREN_VALUE_1]'), body);
    assert.ok(body.includes('[QAREN_VALUE_1] is visible'), body);
    assert.ok(body.includes(`Policy holder ${MASK}`), body);
    assert.doesNotMatch(body, /schmidt/i);
  });

test('a secure TEST-PII Fill promotes the run before typing and withholds later Account evidence', async () => {
  const login = screen([
    element('@code', 'Code', { kind: 'input', testID: 'code', secure: true }),
    element('@continue', 'Continue', { testID: 'continue' }),
  ]);
  const f = walker(
    [login],
    scriptedJudge(() => assert.fail('model-free')),
  );
  const { privacy, inputs } = privacyFor({ CODE: '123456' }, ['CODE']);
  f.deps.privacy = privacy;
  const events: FillPrivacyDiagnostic[] = [];
  f.deps.fillPrivacy = (event) => events.push(event);
  let account = false;
  f.deps.captureScreen = async () => (account ? accountScreen() : login);
  let typed = false;
  f.deps.fill = async (_ref, _text, _context, privateValue) => {
    assert.equal(inputs.hasStrictInputs, true);
    assert.equal(privateValue, true);
    assert.equal(inputs.protectFill('CODE'), true);
    typed = true;
    return { ok: true, proven: true };
  };
  f.deps.press = async () => {
    account = true;
    return { ok: true, proven: true };
  };
  const result = await withInputs(inputs, () =>
    runPlan(
      parsePlan(
        '1. Fill "code" with input CODE (test-pii)\n2. Tap "continue"\n3. Wait for "Billing address"',
      ).blocks!,
      f.deps,
    ),
  );
  assert.equal(typed, true);
  assert.equal(
    result.strictInputs,
    true,
    'the CLI records the promoted tier for a continued check',
  );
  assert.deepEqual(events, [
    { kind: 'fill-privacy', line: 1, cause: 'secure-field', privateValue: true },
  ]);
  assert.equal(account, true);
  assert.equal(result.verdict, 'FAIL');
  assert.ok(result.failure?.seen.includes(INPUT_SCREEN_TEXT_WITHHELD));
  assert.equal(inputs.protectFill('CODE'), true);
  const evidence = JSON.stringify({ result, rows: f.rows });
  for (const text of [PHONE, 'Signed in as', '123456']) assert.ok(!evidence.includes(text), text);
  assert.deepEqual(
    withInputs(inputs, () => describeError(new Error('Account address'))),
    {
      code: 'UNEXPECTED_ERROR',
      message: '[private output withheld]',
    },
  );
});

test('a TEST-PII run redacts handler errors instead of withholding them', () => {
  const error = new Error(`could not type ${EMAIL} into the field`);
  const testPii = privacyFor({ EMAIL }, ['EMAIL']).inputs;
  const described = withInputs(testPii, () => describeError(error));
  assert.ok(described.message.startsWith('could not type'), described.message);
  assert.ok(!described.message.includes('qa.tester'), described.message);
  const secret = privacyFor({ EMAIL, PASSWORD }, ['EMAIL']).inputs;
  assert.equal(withInputs(secret, () => describeError(error)).message, '[private output withheld]');
});

// A failed Tap names why the iOS runner refused it, so a SECRET run keeps QaReN's own reason word and nothing else.
for (const [reason, kept] of [
  ['deadline; native target activation unavailable near Billing address', 'deadline; '],
  ['billing; no tap was performed.', ''],
] as const) {
  test(`a SECRET run keeps "${kept}" of the refusal "${reason}"`, () => {
    const secret = privacyFor({ PASSWORD }, []).inputs;
    const error = new HandlerError('LIVE_HIT_UNPROVEN', `LIVE_HIT_UNPROVEN: ${reason}`);
    assert.deepEqual(
      withInputs(secret, () => describeError(error)),
      { code: 'LIVE_HIT_UNPROVEN', message: `${kept}[private output withheld]` },
    );
  });
}

test('a refused SECRET fill carries its value-free mismatch counts on the failed row', async () => {
  const entryMismatch = { len: 12, exp: 14, prefix: 2, suffix: 10, caseEq: false };
  const field = element('@password', 'Password', { kind: 'input', testID: 'password-field' });
  const f = walker(
    [screen([field], ['Sign in'])],
    scriptedJudge(() => assert.fail('model-free')),
    {
      ok: false,
      proven: false,
      mutation: 'observed',
      error:
        'TEXT_ENTRY_UNVERIFIED: The private input differs from the requested text; not retrying.',
      entryMismatch,
    },
  );
  const { privacy, inputs } = privacyFor({ PASSWORD }, []);
  f.deps.privacy = privacy;
  const result = await withInputs(inputs, () =>
    runPlan(parsePlan('1. Fill "password-field" with input PASSWORD').blocks!, f.deps),
  );
  assert.equal(result.verdict, 'FAIL');
  const failed = f.rows.filter((row) => row.outcome === 'fail');
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].entryMismatch, entryMismatch);
  assert.ok(!JSON.stringify({ result, rows: f.rows }).includes(PASSWORD));
});

test('a TEST-PII run redacts trimmed and Unicode-normalized echoes on the core log stream', async () => {
  const { guardCoreLog } = await import('../../../dist/qa/walk.js');
  const { inputs } = privacyFor({ NAME: ' Café Owner ' }, ['NAME']);
  const original = process.stderr.write;
  const written: string[] = [];
  process.stderr.write = ((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    guardCoreLog(inputs);
    process.stderr.write('Signed in as Café Owner\n');
    process.stderr.write(Buffer.from('Hello Café Owner\n'));
  } finally {
    process.stderr.write = original;
  }
  const text = written.join('');
  for (const leaked of ['Café Owner', 'Café Owner'])
    assert.ok(!text.includes(leaked), `${JSON.stringify(leaked)} in ${JSON.stringify(text)}`);
  assert.ok(text.includes('Signed in as'), text);
});
