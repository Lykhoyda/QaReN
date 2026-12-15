import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const pluginRoots = [
  { label: 'packages/qaren-plugin', url: new URL('../../packages/qaren-plugin/', import.meta.url) },
  {
    label: 'plugins/qaren-directory',
    url: new URL('../../plugins/qaren-directory/', import.meta.url),
  },
];

test('SessionStart emits the exact-plan route without changing verify-only output', (t) => {
  const plugin = fileURLToPath(new URL('../../packages/qaren-plugin/', import.meta.url));
  const home = mkdtempSync(join(tmpdir(), 'qaren-session-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: plugin, HOME: home, QAREN_HOME: home };
  const config = JSON.parse(readFileSync(join(plugin, 'hooks/hooks.json'), 'utf8'));
  const command: unknown = config.hooks.SessionStart[0].hooks[0].command;
  assert.ok(typeof command === 'string');
  const options = { env, timeout: 5000 };
  const verifyOnly = execFileSync(
    join(plugin, 'scripts/ensure-qaren.sh'),
    ['--print-bin'],
    options,
  );
  const context = execFileSync('bash', ['-c', command], { ...options, encoding: 'utf8' });
  assert.equal(
    context,
    verifyOnly.toString() +
      'To run a selected QaReN plan once, load qaren:using-qaren before calling qaren check or qaren pr.\n',
  );
  assert.deepEqual(readdirSync(home), []);
});

// Intent: every plugin bundle lists all skill folders Claude Code should load,
// matching each folder's SKILL.md front matter name and non-empty description.
for (const { label, url } of pluginRoots) {
  test(`${label}: Claude Code lists every skill folder the plugin ships, under the name its front matter gives`, () => {
    const folders = readdirSync(new URL('skills/', url), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => existsSync(new URL(`skills/${name}/SKILL.md`, url)))
      .sort();

    const manifest = JSON.parse(
      readFileSync(new URL('.claude-plugin/plugin.json', url), 'utf8'),
    ) as { skills: string[] };
    const listed = manifest.skills
      .map((path) => {
        assert.match(
          path,
          /^\.\/skills\/[a-z0-9-]+$/,
          `${label}: skill path must stay under ./skills/: ${path}`,
        );
        return path.replace(/^\.\/skills\//, '');
      })
      .sort();

    assert.deepEqual(listed, folders);

    for (const folder of folders) {
      const skill = readFileSync(new URL(`skills/${folder}/SKILL.md`, url), 'utf8');
      const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
      const field = (key: string): string =>
        new RegExp(`^${key}:[ \\t]*(.*)$`, 'm')
          .exec(frontMatter)?.[1]
          ?.replace(/^"|"$/g, '')
          .trim() ?? '';

      assert.equal(field('name'), folder, `${label}: ${folder}/SKILL.md front matter name`);
      assert.notEqual(
        field('description'),
        '',
        `${label}: ${folder}/SKILL.md front matter description`,
      );
    }
  });
}
