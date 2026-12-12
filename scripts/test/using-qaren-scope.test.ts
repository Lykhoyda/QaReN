import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import test from 'node:test';

const entry = new URL('../../packages/qaren-plugin/skills/using-qaren/SKILL.md', import.meta.url);
const plan = new URL('../plan/SKILL.md', entry);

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
