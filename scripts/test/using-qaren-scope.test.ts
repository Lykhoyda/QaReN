import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const entry = new URL('../../packages/qaren-plugin/skills/using-qaren/SKILL.md', import.meta.url);
const plan = new URL('../plan/SKILL.md', entry);
const scope = new URL('../scope/SKILL.md', entry);

test('the staged QA entry links to each shipped stage skill', () => {
  const router = readFileSync(entry, 'utf8');
  const links = Array.from(
    router.matchAll(/\[[^\]\n]+\]\((\.\.\/[^)\s]+\/SKILL\.md)\)/g),
    (match) => match[1],
  );
  for (const stage of ['scope', 'plan', 'triage', 'report']) {
    const path = `../${stage}/SKILL.md`;
    assert.ok(links.includes(path), `Missing route to ${stage}`);
    assert.ok(
      statSync(new URL(path, entry), { throwIfNoEntry: false })?.isFile(),
      `Missing ${path}`,
    );
  }
});

test('the published drafting instructions put the three edge cases in priority order', () => {
  const steps = Array.from(
    readFileSync(plan, 'utf8').matchAll(/^\d+\. \*\*([^*]+)\*\*/gm),
    (match) => match[1],
  );
  assert.deepEqual(
    steps.filter((name) => /^(leave and reopen|spelling variants|request count)$/i.test(name)),
    ['Leave and reopen', 'Spelling variants', 'Request count'],
  );
});

test('saved plan selection retains requested scope and drafts missing journeys outside the plan book', () => {
  const selection =
    readFileSync(plan, 'utf8').split('## Saved plans\n')[1]?.split('\n## ')[0] ?? '';
  assert.match(
    selection,
    /explicitly selected plan[^.]*smoke-only[^.]*exact rerun[^.]*keep the requested scope/i,
  );
  assert.match(selection, /compare[^.]*steps[^.]*coverage/i);
  assert.match(selection, /missing journeys[^.]*temporary[^.]*outside `\.qaren\/plans\/`/i);
});

test('Scope source search reaches the Test App selector without reading saved actions', (t) => {
  // A selector shared by source and saved actions must match only the source line.
  const root = mkdtempSync(join(tmpdir(), 'qaren-scope-search-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selector = 'tab-tasks';
  const app = join(root, 'test-app');
  const source = 'src/navigation.tsx';
  const files = {
    [`test-app/${source}`]: `export const TasksTab = () => <Tab testID="${selector}" />;\n`,
    'test-app/.qaren/actions/open-tasks.yaml': `steps:\n  - tap: ${selector}\n`,
    'test-app/features/.qaren/actions/open-tasks.yaml': `steps:\n  - tap: ${selector}\n`,
    'other-app/src/navigation.tsx': `export const TasksTab = () => <Tab testID="${selector}" />;\n`,
  };
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['add', '--force', '--', ...Object.keys(files)], { cwd: root });

  const search = readFileSync(scope, 'utf8').match(
    /^git grep -n -I -e '<pattern>' -- \.((?: '[^'\n]+')*)$/m,
  );
  assert.ok(search, 'Scope must give a runnable source-search command');
  const pathspecs = [...search[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const output = execFileSync(
    'git',
    ['grep', '-n', '-I', '-e', selector, '--', '.', ...pathspecs],
    {
      cwd: app,
      encoding: 'utf8',
    },
  );
  assert.deepEqual(output.trimEnd().split('\n'), [
    `${source}:1:export const TasksTab = () => <Tab testID="${selector}" />;`,
  ]);
});

const directoryEntry = new URL(
  '../../plugins/qaren-directory/skills/using-qaren/SKILL.md',
  import.meta.url,
);

function section(text: string, heading: string): string {
  return text.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0] ?? '';
}

// Reads only the first contiguous table, so a later table or fenced example in the
// same section cannot leak into the column.
function column(table: string, name: string): string[] {
  const lines = table.split('\n');
  const start = lines.findIndex((line) => line.startsWith('|'));
  const end = lines.findIndex((line, at) => at > start && !line.startsWith('|'));
  const rows = start < 0 ? [] : lines.slice(start, end < 0 ? undefined : end);
  const header = rows[0]?.split('|').map((cell) => cell.trim()) ?? [];
  const at = header.indexOf(name);
  assert.ok(at > 0, `table has no ${name} column`);
  return rows
    .slice(2)
    .map((row) => row.split('|')[at]?.trim() ?? '')
    .filter((cell) => cell.length > 0)
    .map((cell) => cell.replace(/^`|`$/g, ''));
}

// Intent: Not shown takes only the seven typed reasons the approved charter plan
// names, shared with the receipt coverage work, and both bundles teach the same set.
test('both bundles give Not shown exactly the seven shared typed reasons', () => {
  const shared = [
    'android-request-fault',
    'native-request',
    'needs-fixture',
    'needs-burst-tap',
    'needs-deep-link',
    'ranked-out',
    'outside-qaren',
  ].sort();
  for (const file of [scope, directoryEntry]) {
    const reasons = column(section(readFileSync(file, 'utf8'), 'Not shown reasons'), 'Reason');
    assert.deepEqual([...reasons].sort(), shared, `${file.pathname} reasons`);
  }
});

// Intent: the slim directory bundle derives the same case classes from a diff as
// the staged Scope skill, so a charter means the same thing in either plugin.
test('both bundles derive the same case classes from the diff', () => {
  const classes = [scope, directoryEntry].map((file) =>
    column(section(readFileSync(file, 'utf8'), 'Derive cases from the diff'), 'Class'),
  );
  assert.ok(classes[0].length > 0, 'Scope lists no case classes');
  assert.equal(new Set(classes[0]).size, classes[0].length, 'case classes repeat');
  assert.deepEqual(classes[1], classes[0]);
});

// Intent: every request fault line the skills teach, including the retry-beating
// `the next 2` examples, is one the shipped parser accepts rather than refuses.
test('every taught Fail and Delay line parses as a request fault', async () => {
  const parser = new URL('../../packages/qaren-core/dist/qa/request-faults.js', import.meta.url);
  assert.ok(
    statSync(parser, { throwIfNoEntry: false })?.isFile(),
    'Run corepack yarn build:core before this test',
  );
  const { parseRequestFault } = (await import(parser.href)) as {
    parseRequestFault: (line: string) => { refuse: string } | { count?: number } | null;
  };
  const taught = (file: URL) => {
    const text = readFileSync(file, 'utf8');
    return [
      ...Array.from(text.matchAll(/`((?:Fail|Delay) (?:the next|every)[^`\n]*)`/g), (m) => m[1]),
      ...Array.from(text.matchAll(/^\s*\d+\. ((?:Fail|Delay) [^\n]*)$/gm), (m) => m[1]),
    ];
  };
  // Each bundle that teaches retry sizing must show the one-retry write and read examples itself.
  for (const file of [plan, directoryEntry]) {
    const lines = taught(file);
    for (const method of ['POST', 'GET']) {
      assert.ok(
        lines.some((line) => line.startsWith(`Fail the next 2 ${method} requests`)),
        `${file.pathname} lacks the one-retry ${method} example`,
      );
    }
  }
  for (const line of [entry, plan, scope, directoryEntry].flatMap(taught)) {
    const parsed = parseRequestFault(line);
    assert.ok(parsed && !('refuse' in parsed), `refused or unparsed: ${line}`);
  }
});

// The case sheet check: one awk program both bundles ship inside `## Check the charter`.
const fixtures = new URL('./fixtures/charter/', import.meta.url);
const complete = readFileSync(new URL('complete.md', fixtures), 'utf8');

function checkCommand(file: URL, text = readFileSync(file, 'utf8')): string {
  const command = section(text, 'Check the charter').match(/```sh\n(awk '\n[\s\S]*?)\n```/)?.[1];
  assert.ok(command, `${file.pathname} gives no check command`);
  return command;
}

function program(file: URL, text?: string): string {
  const body = checkCommand(file, text).match(/^awk '\n([\s\S]*?)\n' /)?.[1];
  assert.ok(body, `${file.pathname} check command holds no program`);
  return body;
}

function exampleSheet(file: URL): string {
  const sheet = section(readFileSync(file, 'utf8'), 'Case sheet').match(
    /```markdown\n([\s\S]*?)```/,
  )?.[1];
  assert.ok(sheet, `${file.pathname} shows no example sheet`);
  return sheet;
}

type Checked = { status: number | null; fails: string[]; last: string };

function check(sheet: string, shipped = program(scope)): Checked {
  const run = spawnSync('awk', [shipped, '-'], { input: sheet, encoding: 'utf8' });
  assert.equal(run.error, undefined, 'awk must run');
  const lines = run.stdout.trimEnd().split('\n');
  return {
    status: run.status,
    fails: lines.filter((line) => line.startsWith('FAIL ')).sort(),
    last: lines.at(-1) ?? '',
  };
}

function edit(sheet: string, ...pairs: Array<[string, string]>): string {
  return pairs.reduce((text, [from, to]) => {
    assert.ok(text.includes(from), `fixture lacks: ${from}`);
    return text.replace(from, to);
  }, sheet);
}

test('both bundles ship one check program, free of quotes and parent paths', () => {
  const shipped = program(scope);
  assert.equal(program(directoryEntry), shipped);
  assert.doesNotMatch(shipped, /'|\.\./);
  assert.equal(exampleSheet(directoryEntry), exampleSheet(scope));
});

// Intent: Claude Code replaces $ARGUMENTS, $ARGUMENTS[n] and $n in a skill loaded with
// arguments, so the check program names awk fields as $(n) and must run the same after
// that substitution.
test('the check program runs the same after a host substitutes skill arguments', () => {
  const words = 'plan-only branch round of the review commit against its base'.split(' ');
  const loaded = (file: URL) =>
    readFileSync(file, 'utf8').replace(
      /\$ARGUMENTS\[(\d+)\]|\$(\d+)|\$ARGUMENTS/g,
      (whole, indexed?: string, short?: string) => {
        const index = indexed ?? short;
        return index === undefined ? words.join(' ') : (words[Number(index)] ?? whole);
      },
    );
  for (const file of [scope, directoryEntry]) {
    assert.deepEqual(
      check(complete, program(file, loaded(file))),
      {
        status: 0,
        fails: [],
        last: 'OK. Derived 23, selected 10, waiting 7, Not shown 6. High ranked-out 0, High waiting 1.',
      },
      file.pathname,
    );
  }
});

test('the complete Test App sheet passes with its counts', () => {
  assert.deepEqual(check(complete), {
    status: 0,
    fails: [],
    last: 'OK. Derived 23, selected 10, waiting 7, Not shown 6. High ranked-out 0, High waiting 1.',
  });
});

// Intent: route groups and dynamic segments are part of a file path, so two entries that
// differ only there stay two entries, while backticks and link marks around a path do not count.
test('references keep route folders and drop Markdown marks', () => {
  const routes = edit(
    complete,
    [
      '| R1 | entries | - | - | 2 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40 |',
      '| R1 | entries | - | - | 2 | Save tab app/(tabs)/index.tsx:40, Save sheet [sheet](app/(modal)/index.tsx:40) |',
    ],
    [
      '| C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |',
      '| C11 | High | selected J1 | Save sheet `app/(modal)/index.tsx:40` |',
    ],
  );
  assert.deepEqual([check(routes).status, check(routes).fails], [0, []]);
  const dynamic = edit(routes, [
    'Save tab app/(tabs)/index.tsx:40',
    'Save note app/notes/[id].tsx:66',
  ]);
  assert.deepEqual([check(dynamic).status, check(dynamic).fails], [0, []]);
});

// Intent: Plan sends a journey that needs a later success to Waiting while source does
// not settle the retry count, so the check must accept a wait on the retry policy.
test('a case waiting on an unsettled retry policy passes', () => {
  const sheet = edit(complete, [
    '| C09 | High | waiting: write authorization for a second save |',
    '| C09 | High | waiting: retry policy for POST 5xx |',
  ]);
  assert.deepEqual([check(sheet).status, check(sheet).fails], [0, []]);
});

// Intent: each sheet below is the complete one with one defect seen in a live charter;
// the check must exit 1 and name exactly that defect. Sorted, because awk walks arrays
// in no fixed order.
const liveDefects: Record<string, string[]> = {
  'missing-other-path.md': [
    'FAIL R1: entry src/screens/Home.tsx:40 has no other-path-after-failure case',
    'FAIL R1: no row for other-path-after-failure',
  ],
  'high-ranked-out.md': ['FAIL order: 1 High ranked-out while 1 lower cases are selected'],
  'text-size-ranked-out.md': [
    'FAIL C17: cell 393 pt, XXXL, en needs a setting the set row lacks, so it is waiting',
    'FAIL C18: cell 393 pt, AX-M, en needs a setting the set row lacks, so it is waiting',
    'FAIL C19: cell 420 pt, default, en needs a setting the set row lacks, so it is waiting',
    'FAIL C20: cell 420 pt, XXXL, en needs a setting the set row lacks, so it is waiting',
    'FAIL C21: cell 420 pt, AX-M, en needs a setting the set row lacks, so it is waiting',
  ],
  'grid-without-420.md': [
    'FAIL L1: 2 layout cells, grid says 3',
    'FAIL L1: the grid has no 420 pt width',
  ],
  'reads-without-range.md': ['FAIL E1: reads names no function as path:start-end'],
  'no-network-pair.md': ['FAIL R1: no row for write-and-read-fail network'],
  'bare-waiting.md': [
    'FAIL C09: state "waiting" is not selected J<n>, waiting: <prerequisite>, none or a Not shown reason',
  ],
};

test('the check refuses each live charter defect with exit 1', () => {
  const files = readdirSync(fixtures).filter((name) => name !== 'complete.md');
  assert.deepEqual(files.sort(), Object.keys(liveDefects).sort());
  for (const [name, fails] of Object.entries(liveDefects)) {
    const result = check(readFileSync(new URL(name, fixtures), 'utf8'));
    assert.equal(result.status, 1, name);
    assert.deepEqual(result.fails, [...fails].sort(), name);
    assert.match(result.last, /^NOT READY\. Derived \d+/, name);
  }
});

const structuralDefects: Array<{ name: string; sheet: string; fails: string[] }> = [
  { name: 'empty input', sheet: '', fails: ['FAIL no case rows', 'FAIL no set row'] },
  {
    name: 'a row without a leading pipe',
    sheet: edit(complete, ['| X1 | empty-draft', 'X1 | empty-draft']),
    fails: ['FAIL line 30: not a six-cell sheet row'],
  },
  {
    name: 'text after the last pipe',
    sheet: edit(complete, ['QuickNote.tsx:52 |', 'QuickNote.tsx:52 | note']),
    fails: ['FAIL line 30: not a six-cell sheet row'],
  },
  {
    name: 'an item missing from the inventory',
    sheet: edit(complete, ['L1 X1 |', 'L1 |']),
    fails: ['FAIL X1: not in the items row', 'FAIL X1: not in the items row'],
  },
  {
    name: 'a declared item with no rows',
    sheet: edit(complete, ['L1 X1 |', 'L1 X1 X2 |']),
    fails: ['FAIL X2: no rows'],
  },
  {
    name: 'an unknown item kind',
    sheet: edit(complete, ['L1 X1 |', 'L1 X1 Z1 |'], ['| X1 | empty', '| Z1 | empty']),
    fails: ['FAIL C23: empty-draft cannot be Low', 'FAIL Z1: unknown item kind'],
  },
  {
    name: 'request rows all none',
    sheet: edit(
      complete,
      ['| C01 | High | selected J1 |', '| - | - | none |'],
      ['| C02 | High | selected J2 |', '| - | - | none |'],
      ['| C03 | Medium | ranked-out |', '| - | - | none |'],
    ),
    fails: [
      'FAIL R1 request-network: cannot be none',
      'FAIL R1 request-slow: cannot be none',
      'FAIL R1 request-status 503: cannot be none',
    ],
  },
  {
    name: 'a High class at Medium',
    sheet: edit(complete, ['| C02 | High |', '| C02 | Medium |']),
    fails: ['FAIL C02: request-network cannot be Medium'],
  },
  {
    name: 'Low outside an X item',
    sheet: edit(complete, ['| C03 | Medium |', '| C03 | Low |']),
    fails: ['FAIL C03: request-slow cannot be Low'],
  },
  {
    name: 'waiting with no prerequisite',
    sheet: edit(complete, ['waiting: write authorization for a second save', 'waiting:']),
    fails: [
      'FAIL C09: state "waiting:" is not selected J<n>, waiting: <prerequisite>, none or a Not shown reason',
    ],
  },
  {
    name: 'a state with text after its journey',
    sheet: edit(complete, ['| C01 | High | selected J1 |', '| C01 | High | selected J1 J9 |']),
    fails: [
      'FAIL C01: state "selected J1 J9" is not selected J<n>, waiting: <prerequisite>, none or a Not shown reason',
    ],
  },
  {
    name: 'a Low case selected while a Medium one is ranked-out',
    sheet: edit(complete, ['| C23 | Low | ranked-out |', '| C23 | Low | selected J3 |']),
    fails: ['FAIL order: 3 Medium ranked-out while 1 Low are selected'],
  },
  {
    name: 'a second set row that frees the waiting cells',
    sheet: edit(complete, [
      '| R1 | entries',
      '| sheet | set | - | - | 420 pt, XXXL, AX-M | none |\n| R1 | entries',
    ]),
    fails: [
      'FAIL C17: cell 393 pt, XXXL, en needs no device setting, so it waits only on an input or a write',
      'FAIL C18: cell 393 pt, AX-M, en needs no device setting, so it waits only on an input or a write',
      'FAIL C19: cell 420 pt, default, en needs no device setting, so it waits only on an input or a write',
      'FAIL C20: cell 420 pt, XXXL, en needs no device setting, so it waits only on an input or a write',
      'FAIL C21: cell 420 pt, AX-M, en needs no device setting, so it waits only on an input or a write',
      'FAIL more than one set row',
    ],
  },
  {
    name: 'no set row',
    sheet: edit(complete, [
      '| sheet | set | - | - | 393 pt, default, en | booted simulator; no other setting agreed |\n',
      '',
    ]),
    fails: ['FAIL no set row'],
  },
  {
    name: 'a second grid row',
    sheet: edit(complete, [
      '| L1 | layout-cell | C16',
      '| L1 | grid | - | - | 393 pt, 420 pt x default, XXXL, AX-M x en | app.json:14 |\n| L1 | layout-cell | C16',
    ]),
    fails: ['FAIL L1: more than one grid row'],
  },
  {
    name: 'a repeated cell in a grid of the right size',
    sheet: edit(complete, ['| 420 pt, AX-M, en |', '| 420 pt, XXXL, en |']),
    fails: ['FAIL C21: cell 420 pt, XXXL, en is malformed or repeated'],
  },
  {
    name: 'a free cell waiting on a device setting',
    sheet: edit(complete, ['waiting: input NOTE_TEXT', 'waiting: text size default']),
    fails: [
      'FAIL C16: cell 393 pt, default, en needs no device setting, so it waits only on an input or a write',
    ],
  },
  {
    name: 'entries that are not a count',
    sheet: edit(complete, ['| - | - | 2 | Save button', '| - | - | - | Save button']),
    fails: [
      'FAIL R1: entries is a count of user entries with one path:line each, the changed control first',
    ],
  },
  {
    name: 'more entries than path:line evidence',
    sheet: edit(complete, ['| - | - | 2 | Save button', '| - | - | 3 | Save button']),
    fails: [
      'FAIL R1: entries is a count of user entries with one path:line each, the changed control first',
    ],
  },
  {
    name: 'two entries and other-path none',
    sheet: edit(complete, [
      '| C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |',
      '| - | - | none | src/screens/Home.tsx:40 |',
    ]),
    fails: ['FAIL R1: entry src/screens/Home.tsx:40 has no other-path-after-failure case'],
  },
  {
    name: 'a status outside 400 to 599',
    sheet: edit(
      complete,
      ['request-status 503', 'request-status 302'],
      ['write-and-read-fail 503', 'write-and-read-fail 302'],
    ),
    fails: [
      'FAIL R1 request-status 302: name a status from 400 to 599',
      'FAIL R1 write-and-read-fail 302: name a status from 400 to 599 or network',
    ],
  },
  {
    name: 'a combined failure with no kind',
    sheet: edit(complete, ['write-and-read-fail 503', 'write-and-read-fail']),
    fails: [
      'FAIL R1 write-and-read-fail: name a status from 400 to 599 or network',
      'FAIL R1: no row for write-and-read-fail 503',
    ],
  },
  {
    name: 'an opening with no case row',
    sheet: edit(complete, [
      '| O1 | tap-during-opening clear | C12 | Medium | needs-burst-tap | src/screens/QuickNote.tsx:101 |\n',
      '',
    ]),
    fails: ['FAIL O1: no rows'],
  },
  {
    name: 'a second entries row',
    sheet: edit(
      complete,
      [
        '| R1 | entries | - | - | 2 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40 |',
        '| R1 | entries | - | - | 2 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40 |' +
          '\n| R1 | entries | - | - | 1 | Save src/screens/QuickNote.tsx:66 |',
      ],
      [
        '| R1 | other-path-after-failure | C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |',
        '| R1 | other-path-after-failure | - | - | none | only entry src/screens/QuickNote.tsx:66 |',
      ],
    ),
    fails: [
      'FAIL R1: entry src/screens/Home.tsx:40 has no other-path-after-failure case',
      'FAIL R1: more than one entries row',
    ],
  },
  {
    name: 'one other path counted twice',
    sheet: edit(
      complete,
      [
        '| R1 | entries | - | - | 2 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40 |',
        '| R1 | entries | - | - | 3 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40, Menu src/screens/Menu.tsx:12 |',
      ],
      [
        '| R1 | other-path-after-failure | C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |',
        '| R1 | other-path-after-failure | C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |' +
          '\n| R1 | other-path-after-failure | C24 | High | selected J1 | Home  tile src/screens/Home.tsx:40 |',
      ],
    ),
    fails: [
      'FAIL C24: repeats another other-path case entry src/screens/Home.tsx:40',
      'FAIL R1: entry src/screens/Menu.tsx:12 has no other-path-after-failure case',
    ],
  },
  {
    name: 'a High case waiting on the budget while a Medium case is selected',
    sheet: edit(
      complete,
      ['| C03 | Medium | ranked-out |', '| C03 | Medium | selected J1 |'],
      ['| C06 | High | selected J3 |', '| C06 | High | waiting: ranked-out |'],
    ),
    fails: [
      'FAIL C06: state "waiting: ranked-out" is not selected J<n>, waiting: <prerequisite>, none or a Not shown reason',
    ],
  },
  {
    name: 'a prerequisite outside the named forms',
    sheet: edit(complete, [
      '| C09 | High | waiting: write authorization for a second save |',
      '| C09 | High | waiting: someone to look later |',
    ]),
    fails: [
      'FAIL C09: state "waiting: someone to look later" is not selected J<n>, waiting: <prerequisite>, none or a Not shown reason',
    ],
  },
  {
    name: 'a blank prerequisite',
    sheet: edit(complete, ['| C06 | High | selected J3 |', '| C06 | High | waiting: \t |']),
    fails: [
      'FAIL C06: state "waiting: \t" is not selected J<n>, waiting: <prerequisite>, none or a Not shown reason',
    ],
  },
  {
    name: 'a case row whose item is a dash',
    sheet: edit(
      complete,
      ['| C03 | Medium | ranked-out |', '| C03 | Medium | selected J1 |'],
      [
        '| X1 | empty-draft',
        '| - | leave-during tab | C24 | High | ranked-out | src/screens/QuickNote.tsx:30 |\n| X1 | empty-draft',
      ],
    ),
    fails: ['FAIL -: not in the items row'],
  },
  {
    name: 'a case row named like the header',
    sheet: edit(
      complete,
      ['| C03 | Medium | ranked-out |', '| C03 | Medium | selected J1 |'],
      [
        '| X1 | empty-draft',
        '| Item | Class | C24 | High | ranked-out | src/screens/QuickNote.tsx:30 |\n| X1 | empty-draft',
      ],
    ),
    fails: ['FAIL Item: not in the items row'],
  },
  {
    name: 'a combined failure naming the write with a column number',
    sheet: edit(complete, [
      '| C05 | High | selected J2 | POST src/screens/QuickNote.tsx:95, GET src/screens/QuickNote.tsx:99 |',
      '| C05 | High | selected J2 | POST src/screens/QuickNote.tsx:95:12 |',
    ]),
    fails: [
      'FAIL C05: write-and-read-fail names the write and its follow-up read, a path:line each',
    ],
  },
  {
    name: 'an other path repeated in backticks',
    sheet: edit(complete, [
      '| R1 | other-path-after-failure | C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |',
      '| R1 | other-path-after-failure | C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |' +
        '\n| R1 | other-path-after-failure | C24 | High | selected J1 | Save tile `src/screens/Home.tsx:40` |',
    ]),
    fails: ['FAIL C24: repeats another other-path case entry src/screens/Home.tsx:40'],
  },
  {
    name: 'an other path naming the changed control',
    sheet: edit(
      complete,
      [
        '| R1 | entries | - | - | 2 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40 |',
        '| R1 | entries | - | - | 3 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40, Menu src/screens/Menu.tsx:12 |',
      ],
      [
        '| R1 | other-path-after-failure | C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |',
        '| R1 | other-path-after-failure | C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |' +
          '\n| R1 | other-path-after-failure | C24 | High | selected J1 | Save button src/screens/QuickNote.tsx:66 |',
      ],
    ),
    fails: [
      'FAIL C24: names no other entry from the entries row first',
      'FAIL R1: entry src/screens/Menu.tsx:12 has no other-path-after-failure case',
    ],
  },
  {
    name: 'an entries count below its listed entries',
    sheet: edit(complete, [
      '| R1 | entries | - | - | 2 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40 |',
      '| R1 | entries | - | - | 2 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40, Menu src/screens/Menu.tsx:12 |',
    ]),
    fails: [
      'FAIL R1: entries is a count of user entries with one path:line each, the changed control first',
      'FAIL R1: entry src/screens/Menu.tsx:12 has no other-path-after-failure case',
    ],
  },
  {
    name: 'a combined failure naming one line twice',
    sheet: edit(complete, [
      '| C05 | High | selected J2 | POST src/screens/QuickNote.tsx:95, GET src/screens/QuickNote.tsx:99 |',
      '| C05 | High | selected J2 | POST src/screens/QuickNote.tsx:95, GET `src/screens/QuickNote.tsx:95` |',
    ]),
    fails: [
      'FAIL C05: write-and-read-fail names the write and its follow-up read, a path:line each',
    ],
  },
  {
    name: 'a combined failure naming only the write',
    sheet: edit(complete, [
      '| C05 | High | selected J2 | POST src/screens/QuickNote.tsx:95, GET src/screens/QuickNote.tsx:99 |',
      '| C05 | High | selected J2 | POST src/screens/QuickNote.tsx:95 |',
    ]),
    fails: [
      'FAIL C05: write-and-read-fail names the write and its follow-up read, a path:line each',
    ],
  },
  {
    name: 'a case ID used twice',
    sheet: edit(complete, ['| C02 | High | selected J2 |', '| C01 | High | selected J2 |']),
    fails: ['FAIL R1 request-network: a case needs an ID no other row uses'],
  },
  {
    name: 'a case without an ID',
    sheet: edit(complete, ['| C22 | High | selected J3 |', '| - | High | selected J3 |']),
    fails: ['FAIL X1 happy-path: a case needs an ID no other row uses'],
  },
  {
    name: 'no layout and no set row',
    sheet: edit(complete, ['E1 L1 X1', 'E1 X1'])
      .split('\n')
      .filter((line) => !/^[|] (L1|sheet [|] set) /.test(line))
      .join('\n'),
    fails: ['FAIL no set row'],
  },
];

// Intent: a request item needs every class the derivation table lists; dropping any one
// of them, each in turn, must fail by name.
test('the check names each request class a sheet leaves out', () => {
  const classes = [
    ...new Set(
      complete
        .split('\n')
        .filter((line) => line.startsWith('| R1 |') && !line.startsWith('| R1 | entries |'))
        .map((line) => line.split('|')[2].trim().split(' ')[0]),
    ),
  ];
  assert.equal(classes.length, 10);
  for (const name of classes) {
    const sheet = complete
      .split('\n')
      .filter((line) => !line.startsWith(`| R1 | ${name}`))
      .join('\n');
    const result = check(sheet);
    assert.equal(result.status, 1, name);
    assert.ok(result.fails.includes(`FAIL R1: no row for ${name}`), name);
  }
});

test('the check refuses each structural defect with exit 1', () => {
  for (const { name, sheet, fails } of structuralDefects) {
    const result = check(sheet);
    assert.equal(result.status, 1, name);
    assert.deepEqual(result.fails, [...fails].sort(), name);
    assert.match(result.last, /^NOT READY\. /, name);
  }
});

// Intent: the program's class lists are the derivation and reason tables the skills
// teach, so a class or level changed in one place fails here.
test('the check holds the derivation table harm levels and the seven reasons', () => {
  const text = readFileSync(scope, 'utf8');
  const derive = section(text, 'Derive cases from the diff');
  const items = column(derive, 'Diff item');
  const classes = column(derive, 'Class');
  const harms = column(derive, 'Harm');
  assert.equal(harms.length, classes.length);
  // The table's item rows run request, opening, flag, rule, layout; a blank item cell continues the row above.
  const kinds = derive
    .split('\n')
    .filter((line) => /^\| [^|]*\| `/.test(line))
    .map((line) => line.split('|')[1].trim());
  assert.equal(kinds.filter(Boolean).length, 5);
  assert.equal(items.length, 5);
  let kind = -1;
  const rows: string[] = [];
  let id = 0;
  for (const [at, name] of classes.entries()) {
    if (kinds[at]) kind += 1;
    const item = `${'ROFEL'[kind]}1`;
    const variants =
      name === 'request-status'
        ? [' 503']
        : name === 'write-and-read-fail'
          ? [' 503', ' network']
          : [''];
    for (const variant of variants) {
      id += 1;
      const evidence =
        name === 'layout-cell'
          ? '420 pt, default, en'
          : name === 'other-path-after-failure'
            ? 'src/screens/Home.tsx:40'
            : name === 'write-and-read-fail'
              ? 'POST src/screens/QuickNote.tsx:9, GET src/screens/QuickNote.tsx:12'
              : 'src/screens/QuickNote.tsx:9';
      const state = name === 'layout-cell' ? 'waiting: 420 pt device' : 'selected J1';
      rows.push(`| ${item} | ${name}${variant} | C${id} | ${harms[at]} | ${state} | ${evidence} |`);
    }
  }
  const sheet = (body: string[]) =>
    [
      '| sheet | items | - | - | R1 O1 F1 E1 L1 | main to HEAD |',
      '| sheet | set | - | - | 393 pt, default, en | booted simulator |',
      '| R1 | entries | - | - | 2 | src/screens/QuickNote.tsx:66, src/screens/Home.tsx:40 |',
      '| E1 | reads | - | - | - | src/rules/pinned.ts:10-44 |',
      '| L1 | grid | - | - | 420 pt x default, XXXL, AX-M x en | app.json:14 |',
      ...body,
      '| L1 | layout-cell | C98 | Medium | waiting: text size XXXL | 420 pt, XXXL, en |',
      '| L1 | layout-cell | C99 | Medium | waiting: text size AX-M | 420 pt, AX-M, en |',
    ].join('\n') + '\n';
  const taught = check(sheet(rows));
  assert.deepEqual([taught.status, taught.fails], [0, []]);
  for (const [at, row] of rows.entries()) {
    if (!row.includes('| High |')) continue;
    const lowered = rows.map((line, other) =>
      other === at ? line.replace('| High |', '| Medium |') : line,
    );
    const result = check(sheet(lowered));
    assert.equal(result.status, 1, `lowered ${row}`);
    assert.match(result.fails.join('\n'), /cannot be Medium/, `lowered ${row}`);
  }
  const slow = rows.findIndex((line) => line.includes('| request-slow |'));
  const reasons = column(section(text, 'Not shown reasons'), 'Reason');
  for (const state of [...reasons, 'ranked out', 'skipped']) {
    const result = check(
      sheet(rows.map((line, at) => (at === slow ? line.replace('selected J1', state) : line))),
    );
    assert.equal(result.status, reasons.includes(state) ? 0 : 1, state);
  }
});

test('the example sheet each bundle teaches passes the check as written', () => {
  for (const file of [scope, directoryEntry]) {
    const result = check(exampleSheet(file));
    assert.deepEqual(
      result,
      {
        status: 0,
        fails: [],
        last: 'OK. Derived 19, selected 9, waiting 5, Not shown 5. High ranked-out 0, High waiting 0.',
      },
      file.pathname,
    );
  }
});

// Intent: the directory bundle's sheet holds text from the checkout under test, so the
// check reads it from the fixed file .qaren/case-sheet.md, never as shell source; a sheet
// line can end no heredoc and run no command, and the command runs under sh and zsh.
test('the directory check command reads the sheet as data under sh and zsh', (t) => {
  const command = checkCommand(directoryEntry);
  assert.match(command, /\n' \.qaren\/case-sheet\.md$/);
  const example = exampleSheet(directoryEntry);
  const broken = example.replace('| C09 | High | selected J1 |', '| C09 | High | waiting |');
  const shells = ['sh', 'zsh'].filter(
    (shell) => spawnSync('command', ['-v', shell], { shell: true }).status === 0,
  );
  if (!shells.includes('zsh')) t.diagnostic('zsh is not installed; ran sh only');
  assert.ok(shells.includes('sh'));
  const app = mkdtempSync(join(tmpdir(), 'qaren-case-sheet-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  mkdirSync(join(app, '.qaren'));
  const marker = join(app, 'marker');
  const hostile = example.replace(
    '| X1 | happy-path |',
    `SHEET\ntouch '${marker}'\n| X1 | happy-path |`,
  );
  const run = (shell: string, sheet: string) => {
    writeFileSync(join(app, '.qaren', 'case-sheet.md'), sheet);
    return spawnSync(shell, ['-c', command], { cwd: app, encoding: 'utf8' });
  };
  for (const shell of shells) {
    const pass = run(shell, example);
    assert.equal(pass.status, 0, `${shell}: ${pass.stderr}`);
    assert.match(pass.stdout, /^OK\. Derived 19, /m, shell);
    const fail = run(shell, broken);
    assert.equal(fail.status, 1, `${shell}: ${fail.stderr}`);
    assert.match(fail.stdout, /^FAIL C09: state "waiting"/m, shell);
    const injected = run(shell, hostile);
    assert.equal(injected.status, 1, `${shell}: ${injected.stderr}`);
    assert.match(injected.stdout, /^FAIL line \d+: not a six-cell sheet row$/m, shell);
    assert.equal(spawnSync('test', ['-e', marker]).status, 1, `${shell} ran a sheet line`);
  }
});

// Intent: the checkout under test can ship .qaren or .qaren/case-sheet.md as a link or a
// file of its own; the real-file check the directory bundle runs before writing or
// removing the sheet must name each case, so the skill never writes through a link or
// deletes a file this session did not create.
test('the directory real-file check names a linked or shipped case sheet', (t) => {
  const text = readFileSync(directoryEntry, 'utf8');
  const guard = text.match(/```sh\n(for p in \.qaren \.qaren\/case-sheet\.md; [^\n]*)\n```/)?.[1];
  assert.ok(guard, 'the directory bundle gives no real-file check for the case sheet');
  const outside = mkdtempSync(join(tmpdir(), 'qaren-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'target.md'), 'outside\n');
  const cases: Array<{ name: string; setUp: (app: string) => void; printed: string[] }> = [
    {
      name: 'nothing yet',
      setUp: () => {},
      printed: ['.qaren: missing', '.qaren/case-sheet.md: missing'],
    },
    {
      name: '.qaren as a link',
      setUp: (app) => symlinkSync(outside, join(app, '.qaren')),
      printed: ['.qaren: symbolic link'],
    },
    {
      name: 'case-sheet.md as a link',
      setUp: (app) => {
        mkdirSync(join(app, '.qaren'));
        symlinkSync(join(outside, 'target.md'), join(app, '.qaren', 'case-sheet.md'));
      },
      printed: ['.qaren: directory', '.qaren/case-sheet.md: symbolic link'],
    },
    {
      name: 'a sheet the checkout ships',
      setUp: (app) => {
        mkdirSync(join(app, '.qaren'));
        writeFileSync(join(app, '.qaren', 'case-sheet.md'), 'shipped\n');
      },
      printed: ['.qaren: directory', '.qaren/case-sheet.md: regular file'],
    },
  ];
  for (const { name, setUp, printed } of cases) {
    const app = mkdtempSync(join(tmpdir(), 'qaren-guard-'));
    try {
      setUp(app);
      const run = spawnSync('sh', ['-c', guard], { cwd: app, encoding: 'utf8' });
      assert.equal(run.status, 0, name);
      assert.deepEqual(run.stdout.trimEnd().split('\n'), printed, name);
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  }
  assert.equal(readFileSync(join(outside, 'target.md'), 'utf8'), 'outside\n');
  assert.match(
    text,
    /before this session created it, ask the user for approval before overwriting it\. Then run this check/,
  );
  assert.match(text, /remove `\.qaren\/case-sheet\.md` only if this session wrote it/);
});

// Intent: awk reads an operand that starts with a letter or underscore and holds `=` as an
// assignment, and one that starts with `-` as an option; each bundle's sheet operand starts
// with `.` or `/`, so awk always opens it as a file.
test('each check command names its sheet as a file awk cannot take as an option or assignment', () => {
  const operands = [scope, directoryEntry].map(
    (file) => checkCommand(file).match(/\n' '?([^'\n]+)'?$/)?.[1] ?? '',
  );
  assert.deepEqual(operands, ['<charter folder>/cases.md', '.qaren/case-sheet.md']);
  assert.match(
    readFileSync(scope, 'utf8'),
    /d=\$\(mktemp -d "\$t\/qaren-charter\.XXXXXX"\)/,
    'the charter folder is an absolute path from pwd -P and mktemp',
  );
});

// Intent: Scope reads files of the code under test with `git show '<head>:./<path>'` and
// searches it with `git grep`; a file name from a hostile checkout can hold a quote and a
// command, so each bundle states the `'\''` rule beside those commands and, followed as
// written, the command reads the file and runs nothing.
test('a quoted file name from the checkout reads the file and runs nothing', (t) => {
  const rule = "with every `'` inside written as `'\\''`";
  assert.match(
    section(readFileSync(scope, 'utf8'), 'Search feature source'),
    new RegExp(`git show '<head>:\\./<path>'[^\\n]*${rule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
  );
  assert.ok(
    section(readFileSync(directoryEntry, 'utf8'), 'Derive cases from the diff').includes(rule),
  );
  const app = mkdtempSync(join(tmpdir(), 'qaren-hostile-name-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const marker = join(app, 'marker');
  const name = "a'; touch marker; '.ts";
  writeFileSync(join(app, name), 'export const rule = 1;\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: app,
    });
  git('init', '-q');
  git('add', '--', name);
  git('commit', '-q', '-m', 'fixture');
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const show = spawnSync('sh', ['-c', `git show ${quoted(`HEAD:./${name}`)}`], {
    cwd: app,
    encoding: 'utf8',
  });
  assert.equal(show.status, 0, show.stderr);
  assert.equal(show.stdout, 'export const rule = 1;\n');
  const grep = spawnSync('sh', ['-c', `git grep -n -I -e ${quoted("rule = 1;'")} HEAD -- .`], {
    cwd: app,
    encoding: 'utf8',
  });
  assert.equal(grep.status, 1, grep.stderr);
  assert.equal(spawnSync('test', ['-e', marker]).status, 1, 'a quoted name ran a command');
});

const route = '../using-qaren/SKILL.md#reproduce-a-review-finding';
const reproduce = () => section(readFileSync(entry, 'utf8'), 'Reproduce a review finding');

// Intent: a reviewer can ask to reproduce a finding at the commit it was made on and at its
// fix, and every QA stage hands that request to the one procedure that owns the comparison.
test('review finding: the entry owns one reachable route and the limited bundles only name it', () => {
  const router = readFileSync(entry, 'utf8');
  const rows = router
    .split('\n')
    .filter((line) => /^\| .*\]\(#reproduce-a-review-finding\)/.test(line));
  assert.equal(rows.length, 1, 'the route table sends the request to the procedure once');
  assert.match(rows[0], /^\| reproduce a review finding/);
  assert.ok(
    router.indexOf(rows[0]) < router.indexOf('| test a feature'),
    'the general pull request row would take the request first',
  );
  assert.equal(router.match(/^## Reproduce a review finding$/gm)?.length, 1);
  for (const stage of ['scope', 'plan', 'triage', 'report']) {
    const file = new URL(`../${stage}/SKILL.md`, entry);
    assert.ok(
      readFileSync(file, 'utf8').includes(`](${route})`),
      `${stage} does not link the route`,
    );
    assert.equal(new URL(route, file).pathname, entry.pathname);
  }
  assert.match(reproduce(), /`original_commit_id`[^\n]*Never use `commit_id`/);
  assert.doesNotMatch(readFileSync(scope, 'utf8'), /Such a round never runs/);
  for (const bundle of ['qaren-directory', 'qaren-codex']) {
    const text = readFileSync(
      new URL(`../../plugins/${bundle}/skills/using-qaren/SKILL.md`, import.meta.url),
      'utf8',
    );
    const mentions = text.split('\n').filter((line) => /review finding/i.test(line));
    assert.equal(mentions.length, 1, `${bundle} names the unsupported route once`);
    assert.match(
      mentions[0],
      /reproducing a review finding before and after its fix are not supported by this directory bundle/,
    );
    assert.doesNotMatch(text, /git (worktree|merge-base)|original_commit_id/);
  }
});

// Intent: the published example fails on the wrong Home subtitle itself, on line 12, after an
// ordinary walk to Home; a Wait, a detour or a phrase step would blur what the pair proves.
test('review finding: the published example checks the correct subtitle on line 12 without a model', async () => {
  const parser = new URL('../../packages/qaren-core/dist/qa/plan.js', import.meta.url);
  assert.ok(
    statSync(parser, { throwIfNoEntry: false })?.isFile(),
    'Run corepack yarn build:core before this test',
  );
  const { parsePlan, planJevLines } = (await import(parser.href)) as {
    parsePlan: (text: string) => {
      blocks?: Array<{ items: Array<{ kind: string; line: number }> }>;
      refused?: unknown[];
    };
    planJevLines: (text: string) => unknown[];
  };
  const readme = readFileSync(
    new URL('../../packages/qaren-plugin/README.md', import.meta.url),
    'utf8',
  );
  // The example holds its own `## QA` heading, so section() would cut it short.
  const example = readme
    .split('\n## Reproduce a review finding\n')[1]
    ?.match(/```markdown\n([\s\S]*?)```/)?.[1];
  assert.ok(example, 'the plugin README shows no example plan');
  const parsed = parsePlan(example);
  assert.equal(parsed.refused, undefined);
  assert.deepEqual(planJevLines(example), []);
  assert.deepEqual(
    parsed.blocks?.map((block) => block.items.map((item) => [item.line, item.kind])),
    [
      [
        [9, 'press'],
        [10, 'press'],
        [11, 'wait'],
        [12, 'check'],
      ],
    ],
  );
  const lines = example.split('\n');
  const walked = readFileSync(
    new URL('../../packages/qaren-core/test/fixtures/plans/literal.md', import.meta.url),
    'utf8',
  ).split('\n');
  assert.deepEqual(lines.slice(8, 11), walked.slice(8, 11), 'the walk to Home is the proven one');
  assert.deepEqual(lines.slice(11), ['✓ "Your sample tasks at a glance"', '']);
});

// Intent: each side runs the code of its own commit, only while the pull request still holds
// both commits; after a force-push the shipped check fails instead of testing other code.
test('review finding: the shipped Git commands accept both commits of the pull request and no other', (t) => {
  const scopeText = readFileSync(scope, 'utf8');
  const ancestry = scopeText.match(
    /`git (merge-base --is-ancestor) '<commit>' '<fetched head>'`([^\n]*)/,
  );
  assert.ok(ancestry, 'Scope gives no ancestry check');
  assert.match(ancestry[2], /original commit first/);
  assert.match(
    ancestry[2],
    /When a check fails[^.]*force-push: stop there[^.]*check no other commit/,
  );
  const add = reproduce().match(/^git (worktree add --detach) '<box>\/before' '<original>'$/m);
  assert.ok(add, 'the route gives no command for the original side');
  assert.match(reproduce(), /^git worktree add --detach '<box>\/after' '<fix>'$/m);

  const root = mkdtempSync(join(tmpdir(), 'qaren-review-finding-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['user.name=t', 'user.email=t@example.invalid', 'commit.gpgsign=false'].flatMap(
          (setting) => ['-c', setting],
        ),
        ...args,
      ],
      { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const home = 'HomeScreen.tsx';
  const commit = (subtitle: string) => {
    writeFileSync(join(repo, home), `<Text>${subtitle}</Text>\n`);
    git('add', '--', home);
    git('commit', '-q', '-m', subtitle);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const base = commit('Your sample tasks');
  const original = commit('Sample tasks overview');
  const fix = commit('Your sample tasks at a glance');
  git('checkout', '-q', '--detach', base);
  const replacement = commit('Rewritten pull request');

  const held = (pin: string, head: string) =>
    spawnSync('git', [...ancestry[1].split(' '), pin, head], { cwd: repo }).status;
  assert.deepEqual([held(original, fix), held(fix, fix)], [0, 0]);
  assert.equal(held(original, replacement), 1, 'a force-pushed original must stop the route');
  assert.equal(held('0'.repeat(40), fix), 128, 'a missing original must stop the route');

  for (const [side, pin, subtitle] of [
    ['before', original, 'Sample tasks overview'],
    ['after', fix, 'Your sample tasks at a glance'],
  ]) {
    const tree = join(root, side);
    git(...add[1].split(' '), tree, pin);
    assert.equal(readFileSync(join(tree, home), 'utf8'), `<Text>${subtitle}</Text>\n`, side);
  }
  assert.equal(git('rev-parse', 'HEAD'), replacement, 'the checkout the user works in moved');
});
