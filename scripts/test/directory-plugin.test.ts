import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const pluginRoot = join(repoRoot, 'plugins', 'qaren-directory');

function listAllFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listAllFiles(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

interface UserConfigField {
  type?: string;
  title?: string;
  description?: string;
  sensitive?: boolean;
  required?: boolean;
}

interface DirectoryPluginManifest {
  name?: string;
  version?: string;
  description?: string;
  license?: string;
  keywords?: string[];
  skills?: string[];
  hooks?: unknown;
  mcpServers?: unknown;
  userConfig?: Record<string, UserConfigField>;
}

// Intent: plugins/qaren-directory is the slim skills-only Claude Plugin Directory
// bundle for an unverified organization, so it must carry valid metadata, every
// listed skill folder, sensitive userConfig entries, and zero hooks or MCP servers.
test('directory plugin manifest declares synced version, all skills, sensitive userConfig, and no hooks or MCP servers', () => {
  const manifestPath = join(pluginRoot, '.claude-plugin', 'plugin.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DirectoryPluginManifest;
  const sourcePkg = JSON.parse(
    readFileSync(join(repoRoot, 'packages', 'qaren-plugin', 'package.json'), 'utf8'),
  ) as { version: string };

  assert.equal(manifest.name, 'qaren');
  assert.equal(manifest.version, sourcePkg.version);
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.hooks, undefined);
  assert.equal(manifest.mcpServers, undefined);

  const keywords = manifest.keywords ?? [];
  assert.ok(keywords.length > 0, 'manifest must declare keywords');
  for (const keyword of keywords) {
    assert.doesNotMatch(keyword, /maestro/i, 'first-party framing forbids competing tool names');
  }

  const folders = readdirSync(join(pluginRoot, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(pluginRoot, 'skills', name, 'SKILL.md')))
    .sort();
  assert.ok(folders.length > 0, 'directory plugin must ship at least one skill');

  const listed = (manifest.skills ?? []).map((entry) => {
    assert.match(
      entry,
      /^\.\/skills\/[a-z0-9-]+$/,
      `skill path must stay under ./skills/: ${entry}`,
    );
    return entry.replace(/^\.\/skills\//, '');
  });
  assert.deepEqual([...listed].sort(), folders);

  for (const folder of folders) {
    const skill = readFileSync(join(pluginRoot, 'skills', folder, 'SKILL.md'), 'utf8');
    const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
    const field = (key: string): string =>
      new RegExp(`^${key}:[ \\t]*(.*)$`, 'm')
        .exec(frontMatter)?.[1]
        ?.replace(/^"|"$/g, '')
        .trim() ?? '';

    assert.equal(field('name'), folder, `${folder}/SKILL.md front matter name`);
    assert.notEqual(field('description'), '', `${folder}/SKILL.md front matter description`);
  }

  const userConfig = manifest.userConfig ?? {};
  const configKeys = Object.keys(userConfig);
  assert.ok(
    configKeys.includes('typesafe_api_key'),
    'typesafe_api_key userConfig must be declared',
  );
  for (const key of configKeys) {
    const option = userConfig[key];
    assert.equal(option.type, 'string', `userConfig.${key}.type`);
    assert.equal(option.sensitive, true, `userConfig.${key}.sensitive`);
    assert.equal(option.required, false, `userConfig.${key}.required`);
    assert.ok((option.title ?? '').length > 0, `userConfig.${key}.title`);
    assert.ok((option.description ?? '').length > 0, `userConfig.${key}.description`);
  }
});

// Intent: unverified organizations cannot ship hooks, scripts, package-manager
// files, symlinks, or oversized changelogs in the directory bundle.
test('directory plugin ships skills and metadata only, with no hooks, scripts, package configs, or symlinks', () => {
  assert.equal(existsSync(join(pluginRoot, 'hooks')), false, 'hooks/ must be absent');
  assert.equal(existsSync(join(pluginRoot, 'scripts')), false, 'scripts/ must be absent');
  assert.equal(existsSync(join(pluginRoot, 'package.json')), false, 'package.json must be absent');
  assert.equal(existsSync(join(pluginRoot, '.yarnrc.yml')), false, '.yarnrc.yml must be absent');
  assert.equal(existsSync(join(pluginRoot, 'yarn.lock')), false, 'yarn.lock must be absent');
  assert.equal(existsSync(join(pluginRoot, 'CHANGELOG.md')), false, 'CHANGELOG.md must be omitted');

  const forbiddenExtensions = new Set([
    '.sh',
    '.bash',
    '.zsh',
    '.js',
    '.mjs',
    '.cjs',
    '.ts',
    '.py',
  ]);
  for (const full of listAllFiles(pluginRoot)) {
    const rel = relative(pluginRoot, full);
    const lstat = lstatSync(full);
    assert.equal(lstat.isSymbolicLink(), false, `symlink forbidden in bundle: ${rel}`);
    assert.equal(
      lstat.mode & 0o111,
      0,
      `executable file bit forbidden in skills-only bundle: ${rel}`,
    );
    assert.equal(
      forbiddenExtensions.has(extname(full).toLowerCase()),
      false,
      `script file forbidden in bundle: ${rel}`,
    );
  }
});

// Intent: directory bundle content must stay inside ${CLAUDE_PLUGIN_ROOT}, write
// only to fixed file names, and never instruct reading local machine credentials.
test('directory plugin text files contain no parent-path traversal, dynamic redirects, or local credential reads', () => {
  const forbiddenPatterns: Array<{ label: string; pattern: RegExp }> = [
    { label: 'parent path traversal (..)', pattern: /\.\./ },
    { label: 'dynamic mktemp directory', pattern: /\bmktemp\b/ },
    { label: 'detached sh -c subshell', pattern: /\bnohup\b|\bsh -c\b/ },
    { label: 'removed ensure-qaren script', pattern: /ensure-qaren\.sh/ },
    { label: 'removed hooks.json reference', pattern: /hooks\.json/ },
    {
      label: 'local GitHub token env read',
      pattern: /\bGH_TOKEN\b|\bGITHUB_TOKEN\b|gh auth login/,
    },
    { label: 'local TYPESAFE_API_KEY env read', pattern: /\bTYPESAFE_API_KEY\b/ },
    { label: 'local password manager prompt', pattern: /password manager/i },
  ];

  const textFiles = listAllFiles(pluginRoot).filter(
    (full) => extname(full).toLowerCase() !== '.png',
  );
  for (const full of textFiles) {
    const rel = relative(pluginRoot, full);
    const content = readFileSync(full, 'utf8');
    for (const { label, pattern } of forbiddenPatterns) {
      assert.doesNotMatch(content, pattern, `${rel} must not contain ${label}`);
    }
  }

  const readme = readFileSync(join(pluginRoot, 'README.md'), 'utf8');
  const readmeWithoutCodeBlocks = readme.replace(/```[\s\S]*?```/g, ' ');
  const wordCount = readmeWithoutCodeBlocks.trim().split(/\s+/).filter(Boolean).length;
  assert.ok(wordCount >= 40, `README.md must have at least 40 non-code words (got ${wordCount})`);
  assert.match(readme, /full GitHub marketplace plugin/i);
  assert.match(readme, /\/plugin install qaren --marketplace Lykhoyda\/QaReN/);

  const fixedWriteGuards: Array<{ skill: string; fixedPath: string }> = [
    { skill: 'using-qaren', fixedPath: '.qaren/draft-plan.md' },
    { skill: 'discover', fixedPath: '.qaren/discover-tour.md' },
    { skill: 'feedback', fixedPath: '.qaren/feedback-draft.md' },
    { skill: 'setup', fixedPath: '.qaren/plans/smoke.md' },
    { skill: 'setup', fixedPath: '.qaren/plans/sign-in.md' },
  ];
  for (const { skill, fixedPath } of fixedWriteGuards) {
    const body = readFileSync(join(pluginRoot, 'skills', skill, 'SKILL.md'), 'utf8');
    const escapedPath = fixedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      body,
      new RegExp(`for p in [^;]*${escapedPath}[^;]*; do if \\[ -L "\\$p" \\]`),
      `${skill}/SKILL.md must symlink-check ${fixedPath} before writing`,
    );
  }

  const pluginLicense = readFileSync(join(pluginRoot, 'LICENSE'), 'utf8');
  const rootLicense = readFileSync(join(repoRoot, 'LICENSE'), 'utf8');
  assert.equal(pluginLicense, rootLicense);
});

// Intent: the Claude Plugin Directory requires a square PNG icon at
// .claude-plugin/icon.png between 512 and 2048 px on each side and under 2 MB.
test('directory plugin icon is a square PNG between 512 and 2048 px and under 2 MB', () => {
  const iconPath = join(pluginRoot, '.claude-plugin', 'icon.png');
  assert.equal(existsSync(iconPath), true, '.claude-plugin/icon.png must exist');

  const stats = statSync(iconPath);
  assert.ok(
    stats.size > 0 && stats.size < 2 * 1024 * 1024,
    `icon size must be < 2 MB (${stats.size} bytes)`,
  );

  const bytes = readFileSync(iconPath);
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(
    bytes.subarray(0, 8).equals(pngSignature),
    true,
    'icon.png must have a valid PNG signature',
  );
  assert.equal(
    bytes.subarray(12, 16).toString('ascii'),
    'IHDR',
    'PNG must start with an IHDR chunk',
  );

  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  assert.equal(width, height, `icon.png must be square (got ${width}x${height})`);
  assert.ok(width >= 512 && width <= 2048, `icon.png dimension must be 512-2048 px (got ${width})`);
});
