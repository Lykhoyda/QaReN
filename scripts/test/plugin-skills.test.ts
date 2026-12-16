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

const devices = /iOS simulator, an Android emulator, or a USB-connected Android phone/;

test('marketplace listings keep the name qaren and name the devices a check runs on', () => {
  for (const rel of ['.claude-plugin/marketplace.json', '.cursor-plugin/marketplace.json']) {
    const manifest = JSON.parse(readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')) as {
      name?: string;
      description?: string;
      metadata?: { description?: string };
      plugins?: { name?: string; description?: string }[];
    };
    assert.equal(manifest.name, 'qaren');
    const texts = [
      manifest.description,
      manifest.metadata?.description,
      ...(manifest.plugins ?? []).map((plugin) => plugin.description),
    ].filter((text): text is string => typeof text === 'string');
    assert.ok(texts.length > 0, `${rel} must describe the plugin`);
    for (const text of texts) assert.match(text, devices, rel);
    for (const plugin of manifest.plugins ?? []) assert.equal(plugin.name, 'qaren');
  }

  const agents = JSON.parse(
    readFileSync(new URL('../../.agents/plugins/marketplace.json', import.meta.url), 'utf8'),
  ) as { name?: string; plugins?: { name?: string }[] };
  assert.equal(agents.name, 'qaren');
  for (const plugin of agents.plugins ?? []) assert.equal(plugin.name, 'qaren');

  for (const root of ['packages/qaren-plugin', 'plugins/qaren-directory']) {
    const skill = readFileSync(
      new URL(`../../${root}/skills/using-qaren/SKILL.md`, import.meta.url),
      'utf8',
    );
    const description =
      /^description:[ \t]*(.*)$/m.exec(skill)?.[1]?.replace(/^"|"$/g, '').trim() ?? '';
    assert.match(description, devices, `${root} using-qaren description`);
  }
});

test('setup reads static app json and evaluates a dynamic Expo config only after an explicit trust confirmation', () => {
  const trust =
    /Run `pnpm exec expo config --type public --json` only after the user explicitly confirms they trust this project/;
  for (const root of ['packages/qaren-plugin', 'plugins/qaren-directory']) {
    const skill = readFileSync(
      new URL(`../../${root}/skills/setup/SKILL.md`, import.meta.url),
      'utf8',
    );
    assert.match(skill, /Read `app\.json`/, root);
    assert.match(
      skill,
      /When it is a list, use `exp\+` plus `expo\.slug` if that entry is present; otherwise ask which entry to use/,
      root,
    );
    assert.match(skill, trust, root);
    assert.doesNotMatch(skill, /^- Run `pnpm exec expo config/m, root);
  }
});
