import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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

test('marketplace listings keep the name qaren and describe recording as optional on supported devices', () => {
  // A check returns step evidence even when recording is off or unavailable.
  function checkDescription(text: string, source: string) {
    assert.match(text, devices, source);
    assert.match(text, /step evidence and video when available/, source);
  }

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
    for (const text of texts) checkDescription(text, rel);
    for (const plugin of manifest.plugins ?? []) assert.equal(plugin.name, 'qaren');
  }

  for (const host of ['claude', 'cursor', 'codex']) {
    const file = new URL(
      `../../packages/qaren-plugin/.${host}-plugin/plugin.json`,
      import.meta.url,
    );
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    checkDescription(manifest.description, host);
    if (host === 'codex') checkDescription(manifest.interface.longDescription, host);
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

test('setup resolves static Expo config in order and requires trust before Expo or a smoke build', () => {
  for (const { label, url } of pluginRoots) {
    const skill = readFileSync(new URL('skills/setup/SKILL.md', url), 'utf8');
    const app = skill.split('## 2. App\n')[1]?.split('\n## ')[0] ?? '';
    assert.match(app, /`app\.config\.json` first.*`app\.json` only if/, label);
    assert.match(app, /`expo` object when present, otherwise the root object/, label);
    assert.match(
      app,
      /When it is a list, use `exp\+` plus `slug` if that entry is present; otherwise ask which entry to use/,
      label,
    );
    assert.match(
      app,
      /Run `pnpm exec expo config --type public --json` only after the user explicitly confirms they trust this project/,
      label,
    );
    assert.doesNotMatch(app, /^- Run `pnpm exec expo config/m, label);
    const run = skill.split('## 6. Run\n')[1]?.trimStart() ?? '';
    assert.match(
      run,
      /^Stop here unless the user has explicitly confirmed they trust this project/,
      label,
    );
  }
});

// With addGeneratedScheme disabled the app may register only the Configuration guide's custom scheme.
test('setup writes the selected iOS scheme into its config template', () => {
  for (const { label, url } of pluginRoots) {
    const skill = readFileSync(new URL('skills/setup/SKILL.md', url), 'utf8');
    const config = skill.split('## 3. Config\n')[1]?.split('\n## ')[0] ?? '';
    const template = /```yaml\n([\s\S]*?)\n```/.exec(config)?.[1];
    assert.ok(template, label);
    const yaml = template
      .replace('<bundle identifier>', 'com.example.testapp')
      .replace('<selected scheme>', 'testapp');
    assert.equal(yaml, 'appId: com.example.testapp\ndevClientScheme: "testapp"', label);
  }
});

// Intent: setup reports an unsafe .qaren/config.yaml before doctor or setup reads it, and an unsafe
// .qaren/plans/smoke.md or sign-in.md before setup writes that plan, without exposing where a link leads.
// Through a link at any of these paths, setup once put a file from outside the app in its conversation.
test('setup checks the app config and both plans it writes by type before its first step and never prints where a link leads', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qaren-setup-paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, 'outside');
  writeFileSync(outside, 'appId: com.example.outside\n');

  const targets = [
    { path: '.qaren/config.yaml', before: ['.qaren: directory'] },
    {
      path: '.qaren/plans/smoke.md',
      before: ['.qaren: directory', '.qaren/config.yaml: missing', '.qaren/plans: directory'],
    },
    {
      path: '.qaren/plans/sign-in.md',
      before: [
        '.qaren: directory',
        '.qaren/config.yaml: missing',
        '.qaren/plans: directory',
        '.qaren/plans/smoke.md: missing',
      ],
    },
  ];
  const cases: { name: string; place: (path: string) => void; seen: string }[] = [
    { name: 'link', place: (path) => symlinkSync(outside, path), seen: 'symbolic link' },
    {
      name: 'dangling link',
      place: (path) => symlinkSync(join(root, 'gone'), path),
      seen: 'symbolic link',
    },
    { name: 'folder', place: (path) => mkdirSync(path), seen: 'directory' },
    {
      name: 'regular file',
      place: (path) => writeFileSync(path, 'appId: com.example.testapp\n'),
      seen: 'regular file',
    },
    { name: 'missing', place: () => {}, seen: 'missing' },
  ];

  for (const { label, url } of pluginRoots) {
    const skill = readFileSync(new URL('skills/setup/SKILL.md', url), 'utf8');
    const beforeSteps = skill.split('\n## 1. ')[0] ?? '';
    const check = /```sh\n([\s\S]*?)\n```/.exec(beforeSteps)?.[1];
    assert.ok(check, `${label}: setup has a path check before step 1`);

    for (const { path, before } of targets) {
      for (const { name, place, seen } of cases) {
        const app = mkdtempSync(join(root, 'app-'));
        mkdirSync(join(app, '.qaren/plans'), { recursive: true });
        place(join(app, path));
        const printed = execFileSync('sh', ['-c', check], { cwd: app, encoding: 'utf8' });
        const lines = printed.trimEnd().split('\n');
        const expected = [...before, `${path}: ${seen}`];
        assert.deepEqual(lines.slice(0, expected.length), expected, `${label}: ${path} ${name}`);
        if (seen === 'symbolic link')
          assert.equal(lines.length, expected.length, `${label}: ${path} ${name} ends the check`);
      }
    }
  }
});

// Intent: a check started in a named mock scenario stops with a typed code when the scenario is not
// proven, and every result of it stays marked as mocked, down to the row a case gets in a report.
test('the guides and skills advise on every mock refusal the CLI gives and report cases under its mocked label', () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  const codes = (text: string, pattern: RegExp) =>
    [...new Set([...text.matchAll(pattern)].map((match) => match[1]))].sort();
  const cli = read('packages/qaren-cli/src/mock_scenario.rs');
  const given = codes(cli, /"(MOCK_[A-Z_]+)"/g);
  assert.equal(given.length, 6);
  const directory = 'plugins/qaren-directory/skills/using-qaren/SKILL.md';
  for (const path of [
    'packages/qaren-cli/README.md',
    'apps/docs-site/src/content/docs/troubleshooting.mdx',
    'packages/qaren-plugin/skills/triage/SKILL.md',
    directory,
  ])
    assert.deepEqual(
      codes(read(path), /`(MOCK_[A-Z_]+)`(?: \|[^|\n]+\||:) [^|;\n]{20}/g),
      given,
      path,
    );

  const label = /"(MOCKED .+)"/.exec(cli)?.[1];
  assert.ok(label);
  const row = label.replace('{}', '<scenario>').replace('{}', '<confirmation>');
  for (const path of ['packages/qaren-plugin/skills/report/SKILL.md', directory])
    assert.equal(/`(MOCKED .+?)`/.exec(read(path))?.[1], row, path);
});
