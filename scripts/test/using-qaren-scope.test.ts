import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

function column(table: string, name: string): string[] {
  const rows = table.split('\n').filter((line) => line.startsWith('|'));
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
