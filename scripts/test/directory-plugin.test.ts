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

interface DirectoryPluginManifest {
  name?: string;
  description?: string;
  license?: string;
  keywords?: string[];
  hooks?: unknown;
  mcpServers?: unknown;
  userConfig?: unknown;
}

// Intent: plugins/qaren-directory is a slim, skills-only literal-local Claude
// Plugin Directory bundle for an unverified organization, so it declares no
// hooks, MCP servers, inert userConfig options, or competing-tool keywords.
// Skill-list completeness is owned by plugin-skills.test.ts and version sync
// is owned by scripts/sync-versions.sh.
test('directory plugin manifest declares literal-only metadata with no hooks, MCP servers, or inert userConfig', () => {
  const manifestPath = join(pluginRoot, '.claude-plugin', 'plugin.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DirectoryPluginManifest;

  assert.equal(manifest.name, 'qaren');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.hooks, undefined);
  assert.equal(manifest.mcpServers, undefined);
  assert.equal(manifest.userConfig, undefined);

  const keywords = manifest.keywords ?? [];
  assert.ok(keywords.length > 0, 'manifest must declare keywords');
  for (const keyword of keywords) {
    assert.doesNotMatch(keyword, /maestro/i, 'first-party framing forbids competing tool names');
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
// only to symlink-checked fixed file names, promise literal-only local checks
// without reading local credentials, document a user-run CLI install route, and
// ask users up front to run cold setup/tour checks in their own terminal.
test('directory plugin text files enforce path, credential, literal-only, install-route, cold-run, and symlink-guard contracts', () => {
  const forbiddenPatterns: Array<{ label: string; pattern: RegExp }> = [
    { label: 'parent path traversal (..)', pattern: /\.\./ },
    { label: 'dynamic mktemp directory', pattern: /\bmktemp\b/ },
    { label: 'detached sh -c subshell', pattern: /\bnohup\b|\bsh -c\b/ },
    { label: 'removed hooks.json reference', pattern: /hooks\.json/ },
    {
      label: 'installer script name in bundle',
      pattern: /ensure-qaren\.sh|install-qaren-from-source\.sh/,
    },
    { label: 'plugin-root script invocation', pattern: /CLAUDE_PLUGIN_ROOT|<plugin root>/ },
    {
      label: 'local GitHub token env read',
      pattern: /\bGH_TOKEN\b|\bGITHUB_TOKEN\b|gh auth login/,
    },
    { label: 'local TYPESAFE_API_KEY env read', pattern: /\bTYPESAFE_API_KEY\b/ },
    {
      label: 'inert userConfig option reference',
      pattern: /\btypesafe_api_key\b|\bgithub_token\b/,
    },
    { label: 'local password manager prompt', pattern: /password manager/i },
    { label: 'GitHub CLI command in skills-only bundle', pattern: /\bgh (pr|issue)\b/ },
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

  const releaseInstallUrl = 'https://github.com/Lykhoyda/QaReN#install-the-cli-from-a-release-tag';
  const rootReadme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  assert.match(rootReadme, /^### Install the CLI from a release tag$/m);
  assert.match(rootReadme, /git clone --depth 1 --branch v<version>/);

  const readme = readFileSync(join(pluginRoot, 'README.md'), 'utf8');
  const readmeWithoutCodeBlocks = readme.replace(/```[\s\S]*?```/g, ' ');
  const wordCount = readmeWithoutCodeBlocks.trim().split(/\s+/).filter(Boolean).length;
  assert.ok(wordCount >= 40, `README.md must have at least 40 non-code words (got ${wordCount})`);
  assert.match(readme, /full GitHub marketplace plugin/i);
  assert.match(readme, /\/plugin install qaren --marketplace Lykhoyda\/QaReN/);
  assert.ok(
    readme.includes(releaseInstallUrl),
    'bundle README must link to root release-tag CLI install section',
  );

  const setupSkill = readFileSync(join(pluginRoot, 'skills', 'setup', 'SKILL.md'), 'utf8');
  assert.ok(
    setupSkill.includes(releaseInstallUrl),
    'setup skill must link to root release-tag CLI install section',
  );
  assert.match(setupSkill, /do not start the cold first build in a host tool command/i);
  assert.match(setupSkill, /in their own terminal/i);

  const discoverSkill = readFileSync(join(pluginRoot, 'skills', 'discover', 'SKILL.md'), 'utf8');
  assert.ok(
    discoverSkill.includes(releaseInstallUrl),
    'discover skill must link to root release-tag CLI install section',
  );
  assert.match(discoverSkill, /ask the user up front to run this command/i);

  const usingSkill = readFileSync(join(pluginRoot, 'skills', 'using-qaren', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(usingSkill, /\bqaren (pr|publish)\b/);

  const fixedWriteGuards: Array<{ skill: string; fixedPath: string }> = [
    { skill: 'using-qaren', fixedPath: '.qaren/draft-plan.md' },
    { skill: 'discover', fixedPath: '.qaren/discover-tour.md' },
    { skill: 'feedback', fixedPath: '.qaren/feedback-draft.md' },
    { skill: 'setup', fixedPath: '.qaren/config.yaml' },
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
