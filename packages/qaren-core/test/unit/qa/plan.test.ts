import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePlan,
  planRequiredApp,
  parseStep,
  planDiagnostics,
  planNeedsJev,
  preparePlan,
  readPreparedPlan,
  slugify,
} from '../../../dist/qa/plan.js';
import { isValidActionId } from '../../../dist/domain/path-safety.js';

test('generated IDs preserve valid slugs and bound overflowing headings deterministically', () => {
  // Saved blocks rely on the same ID even when a long title needs a digest suffix.
  for (const [title, expected] of [
    ['  Hello, World!  ', 'hello-world'],
    ['!!!', 'plan'],
    ['a'.repeat(64), 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
    ['a'.repeat(65), 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-635361c48bb9eab1'],
    ['a'.repeat(4000), 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-82396ec9191a2292'],
  ]) {
    assert.equal(slugify(title), expected);
    assert.ok(isValidActionId(expected));
    for (const heading of ['#', '###']) {
      const markdown = `${heading} ${title}\n1. Tap "A"\n`;
      const parsed = parsePlan(markdown);
      assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
      assert.equal(parsed.blocks[0].slug, expected);
      assert.equal(parsed.blocks[0].title, title.trim());
      assert.deepEqual(
        readPreparedPlan(markdown, preparePlan(markdown, parsed.blocks)),
        parsed.blocks,
      );
    }
  }
});

test('long headings keep full-slug duplicate detection and distinguish equal prefixes', () => {
  const prefix = 'a'.repeat(80);
  const parsed = parsePlan(`### ${prefix} one\n1. Tap "A"\n### ${prefix} two\n1. Tap "B"\n`);
  assert.ok(parsed.blocks);
  assert.notEqual(parsed.blocks[0].slug, parsed.blocks[1].slug);
  const duplicate = parsePlan(`### ${prefix} ONE\n1. Tap "A"\n### ${prefix}---one!\n1. Tap "B"\n`);
  assert.equal(duplicate.blocks, undefined);
  assert.match(duplicate.refused?.[0].reason ?? '', /another block is already named/);
});

test('headings in a non-Latin script get their own names, and only a repeat is refused', () => {
  const slugs = (first: string, second: string) =>
    parsePlan(`### ${first}\n1. Tap "A"\n### ${second}\n1. Tap "B"\n`);
  for (const [first, second] of [
    ['Вхід', 'Оплата'],
    ['ログイン', '設定'],
    ['Вхід checkout', 'Оплата checkout'],
    ['Крок 1', 'Крок 2'],
    ['हिंदी', 'हिंदू'],
  ]) {
    const { blocks, refused } = slugs(first, second);
    assert.ok(blocks, JSON.stringify(refused));
    assert.notEqual(blocks[0].slug, blocks[1].slug);
    for (const { slug } of blocks) assert.ok(isValidActionId(slug), slug);
  }
  for (const [first, second] of [
    ['Оплата', 'ОПЛАТА!'],
    ['Мій профіль', 'Мій профіль'.normalize('NFD')],
  ])
    assert.match(slugs(first, second).refused?.[0].reason ?? '', /another block is already named/);
});

test('Latin headings keep the names their saved blocks already have', () => {
  for (const [title, expected] of [
    ['Café Menü', 'caf-men'],
    ['10 µm² area', '10-m-area'],
    ['Step ١', 'step'],
    ['Step १ login', 'step-login'],
    ['١', 'plan'],
    ['🎉 Party ２', 'party'],
  ])
    assert.equal(slugify(title), expected);
});

test('bounded-ID collisions refuse the whole plan in either order and with a headingless block', () => {
  const long = 'a'.repeat(65);
  const bounded = slugify(long);
  for (const [first, second] of [
    [long, bounded],
    [bounded, long],
  ]) {
    for (const heading of ['#', '###']) {
      const markdown = `${heading} ${first}\n1. Tap "A"\n### ${second}\n1. Tap "B"\n`;
      const parsed = parsePlan(markdown);
      assert.equal(parsed.blocks, undefined);
      assert.match(
        parsed.refused?.[0].reason ?? '',
        /distinct block titles produce the same action ID/,
      );
    }
  }
});

test('every grammar shape parses to its step kind', () => {
  const cases: Array<[string, unknown]> = [
    ['Tap "Save"', { kind: 'press', target: { quoted: 'Save', phrase: 'Save' } }],
    [
      'Press on the "Edit profile" button',
      { kind: 'press', target: { quoted: 'Edit profile', phrase: 'Edit profile button' } },
    ],
    ['Open Settings', { kind: 'press', target: { quoted: undefined, phrase: 'Settings' } }],
    ['Go to "tab-tasks"', { kind: 'press', target: { quoted: 'tab-tasks', phrase: 'tab-tasks' } }],
    // The link refusal must leave a longer control label intact.
    [
      'Tap "Visit https://example.com"',
      {
        kind: 'press',
        target: { quoted: 'Visit https://example.com', phrase: 'Visit https://example.com' },
      },
    ],
    [
      'Type "Anton" into the name field',
      { kind: 'fill', target: { quoted: undefined, phrase: 'name field' }, text: 'Anton' },
    ],
    [
      'Type “Anton” into "wizard-title-input"',
      {
        kind: 'fill',
        target: { quoted: 'wizard-title-input', phrase: 'wizard-title-input' },
        text: 'Anton',
      },
    ],
    [
      'Fill "Email" with "a@b.co"',
      { kind: 'fill', target: { quoted: 'Email', phrase: 'Email' }, text: 'a@b.co' },
    ],
    [
      'Enter "1234" in "otp_code"',
      { kind: 'fill', target: { quoted: 'otp_code', phrase: 'otp_code' }, text: '1234' },
    ],
    ['Scroll down', { kind: 'scroll', direction: 'down' }],
    ['Scroll up', { kind: 'scroll', direction: 'up' }],
    [
      'Scroll until you see "Load more"',
      { kind: 'scroll', direction: 'down', until: { quoted: 'Load more', phrase: 'Load more' } },
    ],
    [
      'Scroll down to "Footer"',
      { kind: 'scroll', direction: 'down', until: { quoted: 'Footer', phrase: 'Footer' } },
    ],
    [
      'Wait for "Welcome" to appear',
      { kind: 'wait', target: { quoted: 'Welcome', phrase: 'Welcome' } },
    ],
    ['Wait until "Done" is visible', { kind: 'wait', target: { quoted: 'Done', phrase: 'Done' } }],
    ['Go back', { kind: 'back' }],
    ['Back', { kind: 'back' }],
    ['Press back', { kind: 'back' }],
    ['Accept the permission dialog', { kind: 'dialog', action: 'accept' }],
    ['Allow the notifications prompt', { kind: 'dialog', action: 'accept' }],
    ['Dismiss the alert', { kind: 'dialog', action: 'dismiss' }],
    ['Deny the location permission', { kind: 'dialog', action: 'dismiss' }],
  ];
  for (const [line, expected] of cases) {
    assert.deepEqual(parseStep(line), expected, line);
  }
});

test('a Double tap is a press that asks for two taps back to back', () => {
  for (const line of [
    'Double tap "Save once"',
    'Double-tap "Save once"',
    'double tap on the "Save once"',
    'Doubletap "Save once"',
  ])
    assert.deepEqual(
      parseStep(line),
      { kind: 'press', target: { quoted: 'Save once', phrase: 'Save once' }, double: true },
      line,
    );
  assert.deepEqual(parseStep('Double tap the like button'), {
    kind: 'press',
    target: { quoted: undefined, phrase: 'like button' },
    double: true,
  });
  assert.equal(
    'double' in (parseStep('Tap "Save once"') as object),
    false,
    'a plain Tap stays a single tap',
  );
  assert.equal(planNeedsJev('## QA\n### Save\n1. Double tap "Save once"'), false);
});

test('a horizontal step names where the content comes from; Swipe names the finger', () => {
  const chip = { quoted: 'chip-e', phrase: 'chip-e' };
  const cases = [
    ['Scroll right until "chip-e"', { kind: 'scroll', direction: 'right', until: chip }],
    ['Scroll left to "chip-e"', { kind: 'scroll', direction: 'left', until: chip }],
    ['Swipe left until "chip-e"', { kind: 'scroll', direction: 'right', until: chip }],
    ['swipe right until you see "chip-e"', { kind: 'scroll', direction: 'left', until: chip }],
  ] as const;
  for (const [line, expected] of cases) assert.deepEqual(parseStep(line), expected, line);
});

test('a horizontal step without an until target is refused with its repair', () => {
  for (const line of ['Scroll right', 'Scroll left', 'Swipe left', 'Swipe right'])
    assert.deepEqual(parseStep(line), { refuse: 'horizontal scroll needs an until target' }, line);
  const parsed = parsePlan('## Chips\n1. Swipe left');
  assert.equal(parsed.blocks, undefined);
  assert.equal(parsed.refused?.[0]?.line, 2);
  assert.deepEqual(planDiagnostics(parsed.refused!), [
    {
      line: 2,
      reason: 'horizontal scroll needs an until target',
      nextAction: 'use Scroll right until "target" or Swipe left until "target"',
    },
  ]);
});

test('lines the grammar cannot read return null', () => {
  assert.equal(parseStep('Frobnicate the widget'), null);
  assert.equal(
    parseStep('Cancel'),
    null,
    'a bare Cancel is a button press only when written as Tap "Cancel"',
  );
});

test('a fill without quoted text refuses with its line number', () => {
  const parsed = parsePlan(
    '## QA\n1. Tap "Settings"\n2. Type your name into the field\n✓ "Saved"\n',
  );
  assert.ok(parsed.refused);
  assert.deepEqual(parsed.refused, [
    { line: 3, text: '2. Type •••', reason: 'fill needs the text in quotes' },
  ]);
});

// A plan can name the release build it was written for. A line the run would not read must be refused, because a
// skipped one lets a wrong build pass.
test('a requires app line names a version, a build or both as exact text', () => {
  for (const [line, expected] of [
    ['requires app version "7.42.0" build "1234"', { version: '7.42.0', build: '1234' }],
    ['Requires app version "7.42.0"', { version: '7.42.0' }],
    ['requires app build “0042”', { build: '0042' }],
  ] as const) {
    for (const plan of [
      `# Pay\n\n## QA\n${line}\n### Pay\n1. Tap "Pay"\n`,
      `## QA\n### Pay\n${line}\n1. Tap "Pay"\n`,
      `${line}\n1. Tap "Pay"\n`,
    ]) {
      const parsed = parsePlan(plan);
      assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
      assert.deepEqual(planRequiredApp(plan), { ...expected, raw: line }, plan);
      assert.deepEqual(
        parsed.blocks.map((b) => b.items.map((i) => i.raw)),
        [['1. Tap "Pay"']],
        plan,
      );
    }
  }
  assert.equal(planRequiredApp('## QA\n1. Tap "Pay"\n'), undefined);
  const commented =
    '<!-- requires app build "1" -->\n## QA\n<!--\nrequires app build "2"\n-->\n1. Tap "Pay"\n';
  assert.ok(parsePlan(commented).blocks);
  assert.equal(planRequiredApp(commented), undefined);
});

test('a requires app line the run would not check is refused with its line number', () => {
  const outside = 'the requires app line is outside the ## QA section, so it would not be checked';
  const late = 'the requires app line must come before the first step and any starts on: line';
  const form =
    'the requires app line must be plain text with a quoted version, a quoted build or both';
  const line = 'requires app version "7.42.0" build "1234"';
  for (const [plan, at, reason] of [
    [`${line}\n\n## QA\n1. Tap "Pay"\n`, 1, outside],
    [`# ${line}\n## QA\n1. Tap "Pay"\n`, 1, outside],
    [`## QA\n## ${line}\n1. Tap "Pay"\n`, 2, outside],
    [`## QA\n1. Tap "Pay"\n## Notes\n${line}\n`, 4, outside],
    [`## QA\n1. Tap "Pay"\n${line}\n`, 3, late],
    [`## QA\nstarts on: "Home"\n${line}\n1. Tap "Pay"\n`, 3, late],
    [
      `## QA\n${line}\nrequires app build "1235"\n1. Tap "Pay"\n`,
      3,
      'the plan already has a requires app line',
    ],
    ['## QA\nrequires app version 7.42.0\n1. Tap "Pay"\n', 2, form],
    ['## QA\nrequires app\n1. Tap "Pay"\n', 2, form],
    ['## QA\nrequires app build "1234" version "7.42.0"\n1. Tap "Pay"\n', 2, form],
    ['## QA\nrequires app build "1234 "\n1. Tap "Pay"\n', 2, form],
    [`## QA\n### ${line}\n1. Tap "Pay"\n`, 2, form],
    [`## QA\n#### ${line}\n1. Tap "Pay"\n`, 2, form],
    ['## QA\n1. requires app build "1234"\n2. Tap "Pay"\n', 2, form],
  ] as const) {
    const { refused } = parsePlan(plan);
    assert.deepEqual(
      refused?.map((r) => [r.line, r.reason]),
      [[at, reason]],
      plan,
    );
    assert.ok(planDiagnostics(refused!)[0].nextAction, plan);
  }
});

test('a plan splits into blocks by ### heading and hashes its item lines', () => {
  const markdown = [
    '# Change profile data',
    '',
    '## QA',
    '### Log in as the test user',
    '1. Tap "login_submit"',
    '### Change profile data',
    'starts on: Profile',
    '1. Open "tab-profile"',
    '2. Tap "profile-edit-btn"',
    '3. Type "Anton" into "profile-name-input"',
    '4. Tap "Save"',
    '✓ The profile header shows "Anton"',
    '✓ The avatar is unchanged',
    '',
    '## Notes',
    'not part of the plan',
  ].join('\n');
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks);
  assert.deepEqual(
    parsed.blocks.map((b) => [b.slug, b.title, b.items.length]),
    [
      ['log-in-as-the-test-user', 'Log in as the test user', 1],
      ['change-profile-data', 'Change profile data', 7],
    ],
  );
  const [, profile] = parsed.blocks;
  assert.deepEqual(
    profile.items.map((i) => [i.line, i.kind, i.source]),
    [
      [7, 'wait', 'grammar'],
      [8, 'press', 'grammar'],
      [9, 'press', 'grammar'],
      [10, 'fill', 'grammar'],
      [11, 'press', 'grammar'],
      [12, 'check', 'grammar'],
      [13, 'check', 'grammar'],
    ],
  );
  const mixed = profile.items[5];
  const phrase = profile.items[6];
  assert.ok(
    mixed.kind === 'check' && !mixed.literal && mixed.text === 'The profile header shows "Anton"',
  );
  assert.ok(
    phrase.kind === 'check' && !phrase.literal && phrase.text === 'The avatar is unchanged',
  );
  assert.match(profile.planHash, /^[0-9a-f]{64}$/);
  assert.notEqual(profile.planHash, parsed.blocks[0].planHash);
  assert.equal(
    profile.planHash,
    parsePlan(markdown.replace('4. Tap "Save"', '4.  Tap  "Save"')).blocks![1].planHash,
  );
});

test('starts on is a leading literal wait for a testID or visible text', () => {
  for (const [raw, value] of [
    ['starts on: Profile', 'Profile'],
    ['starts on: "Profile"', 'Profile'],
    ['Starts on: wizard-title-input', 'wizard-title-input'],
  ]) {
    const parsed = parsePlan(`# Journey\n## QA\n### Continue\n${raw}\n1. Tap "Back"`);
    assert.ok(parsed.blocks);
    assert.deepEqual(parsed.blocks[0].items[0], {
      kind: 'wait',
      precondition: true,
      target: { quoted: value, phrase: value },
      line: 4,
      raw,
      source: 'grammar',
    });
  }
});

test('punctuation after a quoted starts on link cannot turn it into a runnable wait', () => {
  const parsed = parsePlan('starts on: "myapp://home".\n1. Tap "Settings"');
  assert.equal(parsed.refused?.[0].line, 1);
  assert.match(parsed.refused[0].reason, /does not open the link/);
});

test('starts on cannot replace the steps or appear after them', () => {
  assert.match(
    parsePlan('### Continue\nstarts on: Profile').refused?.[0].reason ?? '',
    /this block has no steps/,
  );
  assert.deepEqual(parsePlan('### Continue\n1. Tap "Back"\nstarts on: Profile').refused, [
    { line: 3, text: 'starts on: Profile', reason: "starts on must come before the block's steps" },
  ]);
});

test('a headingless plan is one block named after the title', () => {
  const parsed = parsePlan('# Smoke\n1. Tap "A"\n✓ "B"\n');
  assert.ok(parsed.blocks);
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].slug, 'smoke');
  assert.equal(parsed.blocks[0].items.length, 2);
  assert.equal(slugify('  Hello, World!  '), 'hello-world');
});

test('duplicate headings, empty declared blocks and multiline comments are handled', () => {
  const dup = parsePlan('### Login\n1. Tap "A"\n### Login\n1. Tap "B"\n');
  assert.deepEqual(dup.refused, [
    { line: 3, text: '### Login', reason: 'another block is already named "login"' },
  ]);
  const empty = parsePlan('### Login\n### Create\n1. Tap "A"\n');
  assert.deepEqual(empty.refused?.[0], {
    line: 1,
    text: '### Login',
    reason:
      'this block has no steps (reusing a saved block by heading arrives with blocks in a later phase)',
  });
  const commented = parsePlan('<!--\nthis is\nignored -->\n1. Tap "A"\n<!-- one line -->\n✓ "B"\n');
  assert.ok(commented.blocks);
  assert.equal(commented.blocks[0].items.length, 2);
  const indented = parsePlan('## QA\n1. Tap "A"\n   ## Notes\nprose here\n');
  assert.ok(indented.blocks, JSON.stringify(indented.refused));
});

test('prose inside the plan and an empty plan are refused with a line number', () => {
  const prose = parsePlan('## QA\n1. Tap "A"\nthen wait a bit\n');
  assert.deepEqual(prose.refused, [
    { line: 3, text: 'then wait a bit', reason: 'not a numbered step or a ✓ line' },
  ]);
  const unknown = parsePlan('1. Frobnicate the widget\n');
  assert.equal(unknown.refused?.[0].line, 1);
  assert.match(unknown.refused?.[0].reason ?? '', /no verb the grammar knows/);
  assert.equal(parsePlan('# Only a title\n').refused?.[0].reason, 'the plan has no steps');
});

test('a commented-out ## heading inside the QA section does not end the section', () => {
  const parsed = parsePlan(
    '## QA\n1. Tap "A"\n<!--\n## old heading\n2. Tap "old"\n-->\n2. Tap "B"\n✓ "Done"\n',
  );
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  assert.equal(parsed.blocks.length, 1);
  assert.deepEqual(
    parsed.blocks?.[0].items.map((i) => [i.line, i.kind]),
    [
      [2, 'press'],
      [7, 'press'],
      [8, 'check'],
    ],
  );
});

test('a comment opened mid-line and a commented-out ## QA are both ignored', () => {
  const parsed = parsePlan(
    '<!-- ## QA -->\n## QA\n1. Tap "A" <!--\n## obsolete\n-->\n2. Tap "B"\n',
  );
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  assert.deepEqual(
    parsed.blocks[0].items.map((i) => [i.line, i.raw]),
    [
      [3, '1. Tap "A"'],
      [6, '2. Tap "B"'],
    ],
  );
});

test('a comment opened on the ## QA line itself hides the following steps until it closes', () => {
  const parsed = parsePlan('## QA <!--\n1. Tap "commented"\n-->\n1. Tap "A"\n');
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  assert.deepEqual(
    parsed.blocks[0].items.map((i) => [i.line, i.raw]),
    [[4, '1. Tap "A"']],
  );
});

test('a fill preposition is only stripped as a whole word', () => {
  const step = parseStep('type "hello" input');
  assert.deepEqual(step, {
    kind: 'fill',
    target: { quoted: undefined, phrase: 'input' },
    text: 'hello',
  });
  const topic = parseStep('type "hello" into topic');
  assert.deepEqual(topic, {
    kind: 'fill',
    target: { quoted: undefined, phrase: 'topic' },
    text: 'hello',
  });
});

test('named input grammar is declarative and malformed reserved forms never become literals', () => {
  for (const name of ['A', 'SLOT_A', 'A' + '_'.repeat(31)]) {
    const parsed = parseStep(`Fill "slot-field" with input ${name}`);
    assert.deepEqual(parsed, {
      kind: 'fill',
      target: { quoted: 'slot-field', phrase: 'slot-field' },
      input: name,
    });
    const source = `# Sign in\n1. Fill "slot-field" with input ${name}`;
    const plan = parsePlan(source);
    assert.ok(plan.blocks);
    const prepared = preparePlan(source, plan.blocks);
    assert.deepEqual(readPreparedPlan(source, prepared), plan.blocks);
    const extra = structuredClone(prepared);
    extra.blocks[0].items[0].text = 'invented';
    assert.equal(readPreparedPlan(source, extra), undefined);
  }
  for (const name of ['', 'slot_a', '_PASS', 'A'.repeat(33), 'PASS extra', '${PASS}']) {
    assert.ok('refuse' in parseStep(`Fill "slot-field" with input ${name}`));
  }
  assert.equal(parseStep('Fill "slot-field" with "input SLOT_A"').text, 'input SLOT_A');
  assert.equal(
    parseStep('Fill "note" with "remember with input BAR"').text,
    'remember with input BAR',
  );
  assert.equal(parseStep('Type "with input BAR" into "note"').text, 'with input BAR');
});

test('a declared input echo parses as its own step and refuses every malformed form', () => {
  for (const line of ['Expect input EMAIL on screen', 'expect input EMAIL on this screen']) {
    assert.deepEqual(parseStep(line), { kind: 'echo', input: 'EMAIL' });
  }
  const reason = 'expect input needs a declared input name and "on screen"';
  for (const line of [
    'Expect input "qa@example.test" on screen',
    'Expect input email on screen',
    'Expect input EMAIL',
    'Expect input EMAIL on the sheet',
    'Expect input ${EMAIL} on screen',
  ]) {
    assert.deepEqual(parseStep(line), { refuse: reason });
    const plan = parsePlan(`# Sign in\n1. Fill "email" with input EMAIL\n2. ${line}\n`);
    assert.deepEqual(
      plan.refused?.map((r) => [r.line, r.reason]),
      [[3, reason]],
    );
  }
  assert.deepEqual(
    parsePlan(
      '# Sign in\n1. Fill "email" with input EMAIL\n2. Expect input OTP on screen\n',
    ).refused?.map((r) => [r.line, r.reason]),
    [[3, 'expect input names an input no fill step in this plan uses']],
  );
  const source =
    '# Sign in\n1. Fill "email" with input EMAIL\n2. Expect input EMAIL on screen\n3. Tap "submit"\n';
  const plan = parsePlan(source);
  assert.ok(plan.blocks);
  assert.deepEqual(
    plan.blocks[0].items.map((item) => item.kind),
    ['fill', 'echo', 'press'],
  );
  assert.deepEqual(readPreparedPlan(source, preparePlan(source, plan.blocks)), plan.blocks);
  assert.equal(planNeedsJev(source), false);
  const without = parsePlan(source.replace('2. Expect input EMAIL on screen\n', ''));
  assert.notEqual(without.blocks![0].planHash, plan.blocks[0].planHash);
});

test('field presence names only a quoted testID and never falls back to Jev', () => {
  for (const line of [
    'Expect field "login_email" on screen',
    'expect field “login_email” on this screen',
  ]) {
    assert.deepEqual(parseStep(line), {
      kind: 'field',
      target: { quoted: 'login_email', phrase: 'login_email', exact: 'id' },
    });
    const source = `# Sign in\n1. ${line}\n`;
    const { blocks } = parsePlan(source);
    assert.ok(blocks);
    assert.deepEqual(readPreparedPlan(source, preparePlan(source, blocks)), blocks);
    assert.equal(planNeedsJev(source), false);
  }
  const reason = 'expect field needs a quoted testID and "on screen"';
  for (const line of [
    'Expect field login_email on screen',
    'Expect field "a"',
    'Expect field "a" on the sheet',
    'Expect field EMAIL on screen',
    'Expect field "a" on screen (test-pii)',
  ]) {
    assert.deepEqual(parseStep(line), { refuse: reason });
    assert.equal(planNeedsJev(`# Sign in\n1. ${line}\n`), false);
  }
});

test('named fixture grammar is finite and literal fill shapes remain unchanged', () => {
  assert.deepEqual(parseStep('Fill "code" with input FIXTURE (non-secret)'), {
    kind: 'fill',
    target: { quoted: 'code', phrase: 'code' },
    input: 'FIXTURE',
    sensitivity: 'non-secret',
  });
  assert.deepEqual(parseStep('Fill "code" with input FIXTURE'), {
    kind: 'fill',
    target: { quoted: 'code', phrase: 'code' },
    input: 'FIXTURE',
  });
  assert.equal(parseStep('Type "text with input FIXTURE" into "field"')?.kind, 'fill');
  assert.equal(parseStep('Type "text" into field (optional)')?.kind, 'fill');
  for (const text of [
    'Fill "field" with input "FIXTURE"',
    'Fill "field" with input FIXTURE (non-secert)',
    'Fill "field" with "fixture" (non-secret)',
    'Expect input FIXTURE on screen (non-secret)',
    'Please fill "field" with input FIXTURE (non-secret)',
  ]) {
    assert.ok(parsePlan(`1. ${text}`).refused, text);
    assert.equal(planNeedsJev(`1. ${text}`), false);
  }
});

// QaReN has no optional steps: a condition it silently dropped would run the step unconditionally.
test('a condition or an (optional) note on a step refuses before the walk', () => {
  for (const line of [
    'Tap "Not now" if it appears',
    'Tap "Not now" if visible',
    'Tap “Not now” if it is visible',
    'Tap "Not now" (optional)',
    'Tap the campaign banner if it appears',
    'Wait for "Spring campaign" if it appears',
    'Type "a" into "Notes" (optional)',
    'Scroll down until "Offers" if visible',
    'If visible, tap "Not now"',
  ]) {
    const { refused } = parsePlan(`1. ${line}`);
    assert.match(refused?.[0]?.reason ?? '', /no optional or conditional steps/, line);
    assert.equal(planNeedsJev(`1. ${line}`), false, line);
  }
});

// A quoted target is looked up by its quoted text alone. QaReN refuses a line whose other words it would drop,
// because the step would then wait for, tap or type something the plan did not ask for.
test('a line whose words beyond the quoted target would be ignored refuses before the walk', () => {
  const gone = /never for it to go away/;
  const end = /never for it to finish or end/;
  const fill = /misread or ignore the other words in this Fill/;
  const other = /would ignore the other words in this line/;
  for (const [line, reason] of [
    ['Wait for "Loading" to disappear', gone],
    ['Wait until "Loading" disappears', gone],
    ['Wait until "Loading" is gone', gone],
    ['Wait until "Loading" is off screen', gone],
    ['Wait until "Spinner" is not visible', gone],
    ['Wait for "Saving" to go away within 10 s', gone],
    ['Wait for "A" or "B"', other],
    ['Wait until "Submit" is enabled', other],
    ['Tap "Next" 3 times', other],
    ['Tap "Next" twice', other],
    ['Tap "Settings" then "Profile"', other],
    ['Tap "Email" and type "me@example.com"', other],
    ['Tap "Save", then wait for "Saved"', other],
    ['Tap "Delete" and accept the dialog', other],
    ['Press and hold "Row"', other],
    ['Tap anything except "Delete"', other],
    ['Tap the second "Save" button', other],
    ['Tap "Save" at the bottom', other],
    ['Select "Red" from "Colors"', other],
    ['Toggle "Dark mode" off', other],
    ['Double tap "Like" and wait', other],
    ['Scroll down until "End" and tap it', other],
    ['Swipe left until "chip-e" or "chip-f"', other],
    ['Fill "Email" with "me@example.com".', fill],
    ['Fill "Email" with "me@example.com" and submit', fill],
    ['Fill the email field with "me@example.com".', fill],
    ['Fill "Email" and "Name" with "x"', fill],
    ['Fill "Email" and "Name" with input EMAIL', fill],
    ['Type "abc" into "Email" and press "Go"', fill],
    ['Enter "123" and press "Submit"', fill],
    ['Type "" into "Email"', fill],
    ['Fill "Email" with the text "me@example.com"', fill],
    ['Fill the "Email" input with the text "x"', fill],
    ['Fill "Email" in the form with the text "x"', fill],
    ['Fill "Email" "x"', fill],
    ['Fill "Email" with ""', fill],
    ['Fill "Email" with me@example.com', fill],
    ['Tap the "Next" twice', other],
    ['Toggle the "Dark mode" off', other],
    ['Wait until the "Submit" enabled', other],
    ['Wait for the "Orders" list to finish loading and tap it', other],
    ['Wait until you don\'t see "Loading"', gone],
    ['Wait for the "Loading" spinner to finish', end],
    ['Wait for the "Orders" list to finish updating', end],
    ['Wait until the "Orders" list has finished updating', end],
    ['Wait for the "Intro" animation to end', end],
    ['Wait until the app stops showing "Loading"', end],
    ['Wait for "Loading" to fade', gone],
    ['Wait until the cart badge shows "3"', other],
    ['Wait until the Wi-Fi switch shows "On"', other],
    ['Wait for the user to open "Settings"', other],
    ['Scroll down until "Submit" is fully visible', other],
    ['Wait until the "Loading" clears', gone],
    ['Wait until the "Loading" vanished', gone],
    ['Wait until the "Upload" completes', end],
    ['Wait until there is no "Loading"', gone],
    ['Wait until the app removes row "Milk"', gone],
    ['Wait until the app hides "Loading"', gone],
    ['Wait for the app to hide "Loading"', gone],
    ['Wait for the "Upload" completion', end],
    ['Wait until the app enables button "Save"', other],
    ['Wait until "Loading" is gone and "Welcome" appears', gone],
    ['Tap the "Edit" under Settings', other],
    ['Tap the second button "Save"', other],
    ['Tap the other button "Save"', other],
    ['Fill "Name" in the form with the name "John"', fill],
    ['Wait until the enabled button "Submit" appears', other],
    ['Wait for the checked checkbox "Terms"', other],
    ['Wait for the selected tab "Orders"', other],
    ['Wait for the active tab "Orders"', other],
    ['Wait for the removed row "Milk"', other],
    ['Scroll down until the expanded section "Details"', other],
  ] as const) {
    const { refused } = parsePlan(`1. ${line}`);
    assert.equal(refused?.length, 1, line);
    assert.match(refused[0].reason, reason, line);
    assert.equal(planNeedsJev(`1. ${line}`), false, line);
  }
  for (const start of ['the "Profile" tab', '"Home" or "Login"'])
    assert.match(
      parsePlan(`starts on: ${start}\n1. Tap "A"`).refused?.[0].reason ?? '',
      other,
      start,
    );
});

test('words that only describe the quoted target or its appearing keep the line runnable', () => {
  for (const [line, kind, quoted] of [
    ['Tap "Save".', 'press', 'Save'],
    ['Tap "Save" once', 'press', 'Save'],
    ['Tap the "Save" button on this screen', 'press', 'Save'],
    ['Tap the button labeled "Save"', 'press', 'Save'],
    ['Tap the element with testID "save-btn"', 'press', 'save-btn'],
    ['Tap testID="save-btn"', 'press', 'save-btn'],
    ['Tap **"Save"**', 'press', 'Save'],
    ['Tap "Save" (button)', 'press', 'Save'],
    ['Tap the "Buy milk" task', 'press', 'Buy milk'],
    ['Select the "Monthly" subscription', 'press', 'Monthly'],
    ['Tap into the "Email" field', 'press', 'Email'],
    ['Tap the login button "login-btn"', 'press', 'login-btn'],
    ['Tap the sign in button "sign-in"', 'press', 'sign-in'],
    ['Tap the more button "more-btn"', 'press', 'more-btn'],
    ['Tap the previous button "prev-btn"', 'press', 'prev-btn'],
    ['Tap the open button "open-btn"', 'press', 'open-btn'],
    ['Tap the left arrow "arrow-left"', 'press', 'arrow-left'],
    ['Tap the time picker "start"', 'press', 'start'],
    ['Tap the stop button "stop"', 'press', 'stop'],
    ['Tap the finish button "finish-btn"', 'press', 'finish-btn'],
    ['Tap the completed tab "done-tab"', 'press', 'done-tab'],
    ['Tap the selected tab "Orders"', 'press', 'Orders'],
    ['Wait for the completed tab "done-tab"', 'wait', 'done-tab'],
    ['Select the "10:00" time', 'press', '10:00'],
    ['Wait for the "Welcome" screen to appear', 'wait', 'Welcome'],
    ['Wait for the "Filters" sheet to open', 'wait', 'Filters'],
    ['Wait for the "Orders" list to finish loading', 'wait', 'Orders'],
    ['Wait until "Orders" has finished loading', 'wait', 'Orders'],
    ['Wait until the "Orders" overview appears', 'wait', 'Orders'],
    ['Wait until you see the "Orders" overview', 'wait', 'Orders'],
    ['Wait until the app shows "Welcome"', 'wait', 'Welcome'],
    ['Wait for the app to show "Welcome"', 'wait', 'Welcome'],
    ['Wait for the page to display "Welcome"', 'wait', 'Welcome'],
    ['Wait for the home screen to open "Welcome"', 'wait', 'Welcome'],
    ['Wait until the next screen says "Welcome"', 'wait', 'Welcome'],
    ['Wait for the sign in screen to show "Email"', 'wait', 'Email'],
    ['Wait until the loading screen shows "Please wait"', 'wait', 'Please wait'],
    ['Wait until it is showing "Welcome"', 'wait', 'Welcome'],
    ['Wait for the "Orders" list to finish rendering', 'wait', 'Orders'],
    ['Wait until the "Orders" list has finished rendering', 'wait', 'Orders'],
    ['Wait until "Orders" is fully loaded', 'wait', 'Orders'],
    ['Wait for "Orders" to become visible', 'wait', 'Orders'],
    ['Wait for the "Promo" banner to fade in', 'wait', 'Promo'],
    ['Wait until the login button "login-btn" is visible', 'wait', 'login-btn'],
    ['Wait until the order summary card "summary" appears', 'wait', 'summary'],
    ['Wait for "Orders" on the screen to appear', 'wait', 'Orders'],
    ['Wait for "Orders" to appear on the screen', 'wait', 'Orders'],
    ['Wait until "Total" on this page is visible', 'wait', 'Total'],
    ['Wait for the close button "icon-x" to appear', 'wait', 'icon-x'],
    ['Wait until you see "Welcome"', 'wait', 'Welcome'],
    ['Wait until "Welcome" is shown on screen within 8 s', 'wait', 'Welcome'],
    ['Wait for "Welcome" to be visible.', 'wait', 'Welcome'],
    ['Fill in the "Email" field with "x"', 'fill', 'Email'],
    ['Fill the "Email" field with input EMAIL (non-secret)', 'fill', 'Email'],
    ['Type the code "1234" into the "otp" field.', 'fill', 'otp'],
    ['Type "x" into the field with testID "email"', 'fill', 'email'],
    ['Type "x" into the email field "login_email"', 'fill', 'login_email'],
    ['Type "x" in the field with the text "Email"', 'fill', 'Email'],
    ['Fill "x" in the field with testID "email"', 'fill', 'email'],
    ['Fill the first name field "first-name" with "x"', 'fill', 'first-name'],
    ['Enter "Buy milk" as the title in "Title"', 'fill', 'Title'],
  ] as const) {
    const step = parseStep(line);
    assert.ok(step && 'target' in step, `${line}: ${JSON.stringify(step)}`);
    assert.deepEqual([step.kind, step.target.quoted], [kind, quoted], line);
  }
  for (const line of [
    'Scroll down until the "Footer" section is visible',
    'Scroll down until "Footer" is in view',
    'Scroll down until "Footer" comes into view',
  ]) {
    const scroll = parseStep(line);
    assert.ok(scroll && 'until' in scroll, `${line}: ${JSON.stringify(scroll)}`);
    assert.equal(scroll.until?.quoted, 'Footer', line);
  }
});

test('a refused Fill keeps its typed value out of every refusal', () => {
  const { refused } = parsePlan(
    '1. Type "hunter2" into "Password" and press "Go"\n2. Frobnicate hunter2',
  );
  assert.equal(refused?.length, 2);
  assert.equal(JSON.stringify(refused).includes('hunter2'), false);
  for (const line of [
    'Fill "Password" with hunter2',
    'Fill "Password" hunter2',
    'Fill "Password" with the text "x" and hunter2',
    'Type hunter2! into the "Password" field and submit',
  ]) {
    const unquoted = parsePlan(`1. ${line}`).refused;
    assert.match(
      unquoted?.[0].reason ?? '',
      /misread or ignore the other words in this Fill/,
      line,
    );
    assert.equal(JSON.stringify(unquoted).includes('hunter2'), false, line);
  }
  // A Fill refused for any other reason hides its words as well.
  for (const [line, reason] of [
    ['1. Type hunter2 into "Password"', /^fill needs a target after the quoted text/],
    ['1. Fill Password with hunter2', /^fill needs the text in quotes/],
    ['1. Type hunter2 into the password field', /^fill needs the text in quotes/],
    ['1. Fill "Password" with input hunter2!', /^fill needs a target and a valid input name/],
    ['1. Fill "Password" with "hunter2" if it appears', /optional/i],
    ['1. Fill "Password" with "hunter2" (secret)', /^invalid runtime input declaration/],
    ['1. Type:hunter2 into the "Password" field', /misread or ignore/],
    ['Fill "Password" with "hunter2"', /^not a numbered step/],
    ['- Type hunter2 into "Password"', /^not a numbered step/],
  ] as const) {
    const other = parsePlan(`1. Tap "Next"\n${line}`).refused;
    assert.equal(other?.length, 1, line);
    assert.match(other[0].reason, reason, line);
    assert.match(other[0].text, /^(?:1\. |- )?(?:Type|Fill) ?•••$/, line);
  }
});

// The value a joined step types may stand anywhere after the first verb, so the record keeps only that verb.
test('a refused line that types something later keeps only its first verb', () => {
  for (const [line, text] of [
    ['1. Tap "Next" and type hunter2 into "Password"', '1. Tap •••'],
    ['1. Tap "Next", then enter "hunter2"', '1. Tap •••'],
    ['1. Tap "Next" with hunter2 typed into "Password"', '1. Tap •••'],
    ['1. Tap "Password" and set it to hunter2', '1. Tap •••'],
    ['1. Wait for "Next" to disappear and type hunter2', '1. Wait •••'],
    ['1. Scroll down until "Next" and fill in hunter2', '1. Scroll •••'],
    ['1. Tap "Next" if visible and type hunter2', '1. Tap •••'],
    ['- Tap "Next" and type hunter2', '- Tap •••'],
    ['1. "Next" then type hunter2', '1. •••'],
  ]) {
    const { refused } = parsePlan(`1. Tap "Home"\n${line}`);
    assert.deepEqual(
      refused?.map((entry) => entry.text),
      [text],
      line,
    );
    assert.equal(JSON.stringify(refused).includes('hunter2'), false, line);
  }
  const { refused } = parsePlan('1. Tap "Next" and type "hunter2"\n2. Frobnicate hunter2');
  assert.deepEqual(
    refused?.map((entry) => entry.text),
    ['1. Tap •••', '2. Frobnicate •••'],
  );
  for (const line of ['1. Tap "Enter code" 3 times', '1. Tap the input "Email" twice'])
    assert.equal(parsePlan(line).refused?.[0].text, line);
});

test('the same words inside a quoted target stay an ordinary step', () => {
  for (const label of ['Show if visible', 'Notes (optional)', 'Alert me if it appears'])
    assert.deepEqual(parseStep(`Tap "${label}"`), {
      kind: 'press',
      target: { quoted: label, phrase: label },
    });
});

test('broken markers are comments: a flagged plan parses to the same blocks', () => {
  const plan = '# Login\n\n## QA\n\n### Login\n1. Tap "Sign in"\n✓ "Welcome"\n';
  const shape = (markdown: string) =>
    parsePlan(markdown).blocks?.map(({ slug, title, planHash, items }) => ({
      slug,
      title,
      planHash,
      raw: items.map((item) => item.raw),
    }));
  for (const marker of ['<!-- qaren:broken ios -->', '<!-- qaren:broken -->'])
    assert.deepEqual(shape(`${marker}\n${plan}`), shape(plan));
});

test('(any method) marks a literal or runtime-input fill and composes with (non-secret)', () => {
  assert.deepEqual(parseStep('Fill "email" with "a@b.test" (any method)'), {
    kind: 'fill',
    target: { quoted: 'email', phrase: 'email' },
    text: 'a@b.test',
    anyMethod: true,
  });
  assert.deepEqual(parseStep('Type "a@b.test" into "email" (any method)'), {
    kind: 'fill',
    target: { quoted: 'email', phrase: 'email' },
    text: 'a@b.test',
    anyMethod: true,
  });
  assert.deepEqual(parseStep('Fill "code" with input FIXTURE (non-secret) (any method)'), {
    kind: 'fill',
    target: { quoted: 'code', phrase: 'code' },
    input: 'FIXTURE',
    sensitivity: 'non-secret',
    anyMethod: true,
  });
  assert.equal(parseStep('Fill "email" with "a@b.test"')?.kind, 'fill');
  assert.equal('anyMethod' in (parseStep('Fill "email" with "a@b.test"') ?? {}), false);
  assert.equal(parseStep('Tap "Submit" (any method)')?.kind, 'press');
});

for (const labels of [
  '(always retype)',
  '(any method) (always retype)',
  '(always retype) (any method)',
  '(ALWAYS RETYPE) (ANY METHOD)',
]) {
  for (const body of ['"value"', 'input NAME (secret)', 'input NAME (test-pii)']) {
    test(`Fill parses trailing behaviour labels: ${body} ${labels}`, () => {
      const step = parseStep(`Fill "name" with ${body} ${labels}`);
      assert.ok(step && 'kind' in step && step.kind === 'fill');
      assert.equal(step.alwaysRetype, true);
      assert.equal(step.anyMethod, /any method/i.test(labels) ? true : undefined);
      assert.equal(step.sensitivity, body.includes('test-pii') ? 'non-secret' : undefined);
    });
  }
}

test('quoted and misplaced retype labels stay target text', () => {
  for (const line of [
    'Fill "name (always retype)" with "value"',
    'Type "value" into (always retype) name',
  ]) {
    const step = parseStep(line);
    assert.ok(step && 'kind' in step && step.kind === 'fill');
    assert.equal(step.alwaysRetype, undefined);
    assert.ok(step.target.phrase.includes('(always retype)'));
  }
});

// Intent for the Open link cases: a plan line that opens the app's own link.
test('Open link takes the app link as its author wrote it, with or without a final period', () => {
  for (const [line, url] of [
    ['Open link "rndatest://deeplink?id=1"', 'rndatest://deeplink?id=1'],
    ['Open link "rndatest://deeplink?id=1".', 'rndatest://deeplink?id=1'],
    ['open the link “rndatest://deeplink?id=1&token=a”', 'rndatest://deeplink?id=1&token=a'],
    ['Open link " rndatest://deeplink "', 'rndatest://deeplink'],
    ['Open link "rndatest://"', 'rndatest://'],
  ])
    assert.deepEqual(parseStep(line), { kind: 'link', url }, line);
});

test('a control named like a link stays a Tap', () => {
  for (const [line, quoted] of [
    ['Open link "View terms"', 'View terms'],
    ['Open "Settings"', 'Settings'],
    ['Open link "myapp:path"', 'myapp:path'],
    ['Open link "Note: open"', 'Note: open'],
    ['Open link "Note: on/off"', 'Note: on/off'],
    ['Open link "Q:What is this?"', 'Q:What is this?'],
    ['Tap "https://example.com opens"', 'https://example.com opens'],
    ['Tap "Open link https://example.com"', 'Open link https://example.com'],
  ]) {
    const step = parseStep(line);
    assert.ok(step && 'kind' in step && step.kind === 'press', line);
    assert.equal(step.target.quoted, quoted);
  }
});

test('only text that repeats the whole link stops a plan with an Open link line', () => {
  for (const plan of [
    '1. Open link "rndatest://deeplink?id=1"\n✓ "id=1"\n2. Open link "rndatest://deeplink?id=1"',
    '1. Open link "rndatest://"\n✓ "rndatest://"',
    'Notes on rndatest://a\n## QA\n1. Open link "rndatest://a"',
  ])
    assert.equal(parsePlan(plan).refused, undefined, plan);
});
