import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const plugin = new URL('../../packages/qaren-plugin/', import.meta.url);

// Intent: the plugin adds a skill every host loads. Codex and Cursor load every
// folder under skills/; Claude Code loads only what its manifest lists.
test('Claude Code lists every skill folder the plugin ships, under the name its front matter gives', () => {
  const folders = readdirSync(new URL('skills/', plugin), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(new URL(`skills/${name}/SKILL.md`, plugin)))
    .sort();

  const manifest = JSON.parse(
    readFileSync(new URL('.claude-plugin/plugin.json', plugin), 'utf8'),
  ) as { skills: string[] };
  const listed = manifest.skills.map((path) => path.replace(/^\.\/skills\//, '')).sort();

  assert.deepEqual(listed, folders);

  for (const folder of folders) {
    const skill = readFileSync(new URL(`skills/${folder}/SKILL.md`, plugin), 'utf8');
    const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
    const field = (key: string): string =>
      new RegExp(`^${key}:[ \\t]*(.*)$`, 'm')
        .exec(frontMatter)?.[1]
        ?.replace(/^"|"$/g, '')
        .trim() ?? '';

    assert.equal(field('name'), folder, `${folder}/SKILL.md front matter name`);
    assert.notEqual(field('description'), '', `${folder}/SKILL.md front matter description`);
  }
});
