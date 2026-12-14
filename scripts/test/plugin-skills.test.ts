import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const pluginRoots = [
  { label: 'packages/qaren-plugin', url: new URL('../../packages/qaren-plugin/', import.meta.url) },
  {
    label: 'plugins/qaren-directory',
    url: new URL('../../plugins/qaren-directory/', import.meta.url),
  },
];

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
