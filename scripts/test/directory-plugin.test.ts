import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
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
  displayName?: string;
  description?: string;
  license?: string;
  keywords?: string[];
  hooks?: unknown;
  mcpServers?: unknown;
  userConfig?: unknown;
  documentationUrl?: string;
  supportUrl?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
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
  assert.equal(manifest.displayName, 'QaReN');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.hooks, undefined);
  assert.equal(manifest.mcpServers, undefined);
  assert.equal(manifest.userConfig, undefined);
  assert.match(
    manifest.description ?? '',
    /iOS simulator, an Android emulator, or a USB-connected Android phone/,
  );
  assert.match(manifest.description ?? '', /Desktop only/);
  assert.doesNotMatch(manifest.description ?? '', /typesafe/i);
  assert.doesNotMatch(manifest.description ?? '', /iPhone/);
  assert.equal(manifest.documentationUrl, 'https://qaren-agent.vercel.app/');
  assert.equal(manifest.supportUrl, 'https://github.com/Lykhoyda/QaReN/issues');
  assert.equal(manifest.privacyPolicyUrl, 'https://qaren-agent.vercel.app/privacy/');
  assert.equal(manifest.termsOfServiceUrl, 'https://github.com/Lykhoyda/QaReN/blob/main/LICENSE');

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
// Braced parameter expansions are the directory validator's credential-env read,
// and GitHub doc links stay on main so a later directory update is not refused.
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
    { label: 'marketplace reference', pattern: /marketplace/i },
    { label: 'another-plugin install command', pattern: /\/plugin install/i },
    { label: 'TypeSafe domain or brand reference', pattern: /typesafe/i },
    { label: 'local password manager prompt', pattern: /password manager/i },
    { label: 'GitHub CLI command in skills-only bundle', pattern: /\bgh (pr|issue)\b/ },
    { label: 'unquoted --plan-file placeholder', pattern: /--plan-file\s+<[^>]+>/ },
    {
      label: 'unquoted qaren status/cleanup run-id placeholder',
      pattern: /\bqaren (?:status|cleanup)\s+<[^>]+>/,
    },
    { label: 'unquoted --device placeholder', pattern: /--device\s+<[^>]+>/ },
    { label: 'unquoted --mock-scenario placeholder', pattern: /--mock-scenario\s+<[^>]+>/ },
    {
      label: 'braced parameter expansion the directory validator reads as a credential',
      pattern: /\$\{/,
    },
    { label: 'GitHub doc link pinned to the develop branch', pattern: /blob\/develop\// },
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
  assert.match(
    rootReadme,
    /d=\$\(mktemp -d\) &&\s+git clone --depth 1 --branch v<version> https:\/\/github\.com\/Lykhoyda\/QaReN\.git "\$d\/QaReN" &&\s+bash "\$d\/QaReN\/packages\/qaren-plugin\/scripts\/ensure-qaren\.sh" --install &&\s+rm -rf "\$d"/,
  );

  const readme = readFileSync(join(pluginRoot, 'README.md'), 'utf8');
  const readmeWithoutCodeBlocks = readme.replace(/```[\s\S]*?```/g, ' ');
  const wordCount = readmeWithoutCodeBlocks.trim().split(/\s+/).filter(Boolean).length;
  assert.ok(wordCount >= 40, `README.md must have at least 40 non-code words (got ${wordCount})`);
  assert.ok(
    readme.includes(
      'Natural-language phrase steps, pull request runs and automatic feedback filing are not part of this bundle.',
    ),
    'bundle README must state which workflows are outside this bundle',
  );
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
  assert.doesNotMatch(setupSkill, /ask the user for [^.\n]*the Android package/i);
  assert.match(setupSkill, /stop if [^.\n]* is a symbolic link/i);

  const discoverSkill = readFileSync(join(pluginRoot, 'skills', 'discover', 'SKILL.md'), 'utf8');
  assert.ok(
    discoverSkill.includes(releaseInstallUrl),
    'discover skill must link to root release-tag CLI install section',
  );
  assert.match(discoverSkill, /ask the user up front to run this command/i);

  const usingSkill = readFileSync(join(pluginRoot, 'skills', 'using-qaren', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(usingSkill, /\bqaren (pr|publish)\b/);
  assert.ok(
    usingSkill.includes(
      'Natural-language phrase steps, GitHub pull request runs and publication, and reproducing a review finding before and after its fix are not supported by this directory bundle.',
    ),
    'using-qaren skill must state unsupported workflows without directing users to install another plugin',
  );
  assert.match(usingSkill, /--plan-file '<plan-path>'/);
  assert.match(usingSkill, /Refuse to run any saved plan whose basename starts with `-`/);

  const fixedWriteGuards: Array<{ skill: string; fixedPath: string }> = [
    { skill: 'using-qaren', fixedPath: '.qaren/draft-plan.md' },
    { skill: 'using-qaren', fixedPath: '.qaren/case-sheet.md' },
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

  const sessionOwnedTempFiles: Array<{ skill: string; fixedPath: string }> = [
    { skill: 'discover', fixedPath: '.qaren/discover-tour.md' },
    { skill: 'using-qaren', fixedPath: '.qaren/draft-plan.md' },
    { skill: 'using-qaren', fixedPath: '.qaren/case-sheet.md' },
    { skill: 'feedback', fixedPath: '.qaren/feedback-draft.md' },
  ];
  for (const { skill, fixedPath } of sessionOwnedTempFiles) {
    const body = readFileSync(join(pluginRoot, 'skills', skill, 'SKILL.md'), 'utf8');
    assert.match(
      body,
      /before this session created it, ask the user for approval before overwriting it/i,
      `${skill}/SKILL.md must require approval before overwriting a pre-existing ${fixedPath}`,
    );
    assert.match(
      body,
      /if this session wrote/i,
      `${skill}/SKILL.md must remove ${fixedPath} only if this session wrote it`,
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

// Intent: the published commit blob-read command in using-qaren/SKILL.md must
// print only a regular file at exactly the requested app-relative path (at the
// repository root or inside a subfolder app, including non-ASCII filenames) and
// refuse folders, trailing slashes, symlinks, and unreadable commits.
test('using-qaren commit blob command verifies exact path at repo root and subfolder apps and rejects folders, symlinks, and unreadable commits', () => {
  const skill = readFileSync(join(pluginRoot, 'skills', 'using-qaren', 'SKILL.md'), 'utf8');
  const match = /```sh\n(c='<commit>' p='<path>';[^\n]+)\n```/.exec(skill);
  assert.ok(match, 'using-qaren/SKILL.md must include the commit blob-read command');
  const template = match[1];

  const dir = mkdtempSync(join(tmpdir(), 'qaren-dir-blob-'));
  try {
    const git = (args: string[]): string =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      });
    git(['init', '-q']);
    mkdirSync(join(dir, '.qaren', 'playbooks', 'topic'), { recursive: true });
    writeFileSync(join(dir, '.qaren', 'QA.md'), 'profile body\n');
    writeFileSync(join(dir, '.qaren', 'playbooks', 'topic', 'notes.md'), 'child body\n');
    writeFileSync(join(dir, '.qaren', 'playbooks', 'café.md'), 'unicode root body\n');
    symlinkSync('/etc/hosts', join(dir, '.qaren', 'link.md'));

    const subApp = join(dir, 'apps', 'mobile');
    mkdirSync(join(subApp, '.qaren', 'playbooks', 'topic'), { recursive: true });
    writeFileSync(join(subApp, '.qaren', 'QA.md'), 'mobile profile body\n');
    writeFileSync(join(subApp, '.qaren', 'playbooks', 'topic', 'notes.md'), 'mobile child body\n');
    writeFileSync(join(subApp, '.qaren', 'playbooks', 'café.md'), 'mobile unicode body\n');
    symlinkSync('/etc/hosts', join(subApp, '.qaren', 'link.md'));

    git(['add', '.qaren', 'apps']);
    git(['commit', '-q', '-m', 'init']);

    const runBlobCmd = (pathArg: string, commitArg = 'HEAD', cwd = dir): string => {
      const cmd = template
        .replace("c='<commit>'", `c='${commitArg}'`)
        .replace("p='<path>'", `p='${pathArg}'`);
      return execFileSync('sh', ['-c', cmd], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    };

    // Repository-root app cases
    assert.equal(runBlobCmd('.qaren/QA.md'), 'profile body\n');
    assert.equal(runBlobCmd('.qaren/playbooks/topic/notes.md'), 'child body\n');
    assert.equal(runBlobCmd('.qaren/playbooks/café.md'), 'unicode root body\n');
    assert.equal(
      runBlobCmd('.qaren/playbooks/topic/'),
      '.qaren/playbooks/topic/: not a regular file in that commit\n',
    );
    assert.equal(
      runBlobCmd('.qaren/playbooks/topic'),
      '.qaren/playbooks/topic: not a regular file in that commit\n',
    );
    assert.equal(runBlobCmd('.qaren/link.md'), '.qaren/link.md: symbolic link in that commit\n');
    assert.equal(runBlobCmd('.qaren/missing.md'), '.qaren/missing.md: not in that commit\n');
    assert.throws(
      () => runBlobCmd('.qaren/playbooks/topic/', 'no-such-commit'),
      (err: unknown) => {
        const res = err as { status?: number; stdout?: string };
        return (
          res.status === 1 &&
          res.stdout === '.qaren/playbooks/topic/: that commit could not be read\n'
        );
      },
    );

    // Subfolder app (monorepo) cases
    assert.equal(runBlobCmd('.qaren/QA.md', 'HEAD', subApp), 'mobile profile body\n');
    assert.equal(
      runBlobCmd('.qaren/playbooks/topic/notes.md', 'HEAD', subApp),
      'mobile child body\n',
    );
    assert.equal(runBlobCmd('.qaren/playbooks/café.md', 'HEAD', subApp), 'mobile unicode body\n');
    assert.equal(
      runBlobCmd('.qaren/playbooks/topic/', 'HEAD', subApp),
      '.qaren/playbooks/topic/: not a regular file in that commit\n',
    );
    assert.equal(
      runBlobCmd('.qaren/link.md', 'HEAD', subApp),
      '.qaren/link.md: symbolic link in that commit\n',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Intent: the release-tag CLI install snippet in root README.md must clone into
// a freshly created directory and halt on clone failure so an untrusted
// pre-existing QaReN/ directory in the current working directory can never be
// executed.
test('root README release-tag CLI install snippet stops on clone failure and ignores a pre-existing QaReN directory', () => {
  const rootReadme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  const section = rootReadme
    .slice(rootReadme.indexOf('### Install the CLI from a release tag'))
    .split('### Install from source')[0];
  // Selected by content: the section also holds the one-command install, which reaches the network.
  const cloneBlock = [...section.matchAll(/```sh\n([\s\S]*?)\n```/g)]
    .map((match) => match[1])
    .find((block) => block.includes('git clone'));
  assert.ok(cloneBlock, 'README.md must keep the release-tag clone block for older releases');

  const dir = mkdtempSync(join(tmpdir(), 'qaren-readme-install-'));
  try {
    const scratchTmp = join(dir, 'tmp');
    const decoyScript = join(
      dir,
      'QaReN',
      'packages',
      'qaren-plugin',
      'scripts',
      'ensure-qaren.sh',
    );
    const marker = join(dir, 'decoy-ran');
    mkdirSync(scratchTmp, { recursive: true });
    mkdirSync(join(dir, 'QaReN', 'packages', 'qaren-plugin', 'scripts'), { recursive: true });
    writeFileSync(decoyScript, `#!/usr/bin/env bash\ntouch "${marker}"\n`);

    const missingRemote = `file://${join(dir, 'no-such-remote.git')}`;
    const cmd = cloneBlock
      .replace('https://github.com/Lykhoyda/QaReN.git', missingRemote)
      .replace('v<version>', 'v0.0.0');

    assert.throws(
      () =>
        execFileSync('sh', ['-c', cmd], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, TMPDIR: scratchTmp },
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      (err: unknown) => {
        const res = err as { status?: number };
        return typeof res.status === 'number' && res.status !== 0;
      },
    );
    assert.equal(
      existsSync(marker),
      false,
      'pre-existing QaReN/ ensure-qaren.sh must never run when git clone fails',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
