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
  // The staged QA privacy guard found this selector through both source and saved-action content.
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
