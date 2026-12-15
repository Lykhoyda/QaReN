import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const pluginRoot = join(repoRoot, 'plugins', 'qaren-codex');
const directorySkills = join(repoRoot, 'plugins', 'qaren-directory', 'skills');

const CATEGORIES = [
  'Productivity',
  'Creativity',
  'Developer Tools',
  'Business & Operations',
  'Data & Analytics',
  'Communication',
  'Education & Research',
  'Security',
  'Finance',
  'Healthcare',
  'Travel',
  'Entertainment',
  'Other',
];

const ROOT_KEYS = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
]);

function listFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const stat = lstatSync(full);
    assert.equal(stat.isSymbolicLink(), false, `symlink forbidden: ${relative(repoRoot, full)}`);
    if (stat.isDirectory()) files.push(...listFiles(full));
    else files.push(full);
  }
  return files.sort();
}

function frontField(front: string, key: string): string {
  const match = new RegExp(`^${key}:\\s*(?:"(.*)"|(.*))\\s*$`, 'm').exec(front);
  return (match?.[1] ?? match?.[2] ?? '').trim();
}

function frontMatter(skill: string): { name: string; description: string; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill);
  assert.ok(match, 'SKILL.md must start with closed YAML front matter');
  return {
    name: frontField(match[1], 'name'),
    description: frontField(match[1], 'description'),
    body: match[2],
  };
}

function channel(hex: string, offset: number): number {
  const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function contrast(foreground: string, background: string): number {
  const luminance = (hex: string): number =>
    0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

function pngSize(bytes: Buffer): { width: number; height: number } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(bytes.subarray(0, 8).equals(signature), true, 'PNG signature');
  assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

interface CodexManifest {
  $schema: string;
  name: string;
  version: string;
  description: string;
  author: { name: string; email?: string; url: string };
  homepage: string;
  repository: string;
  license: string;
  keywords: string[];
  extensions: {
    'com.openai': {
      requires_local_executor: boolean;
      onboardingSkill: string;
      interface: {
        displayName: string;
        shortDescription: string;
        longDescription: string;
        developerName: string;
        category: string;
        capabilities: string[];
        websiteURL: string;
        supportURL: string;
        privacyPolicyURL?: string;
        termsOfServiceURL?: string;
        defaultPrompt: string[];
        brandColor: string;
        brandColorDark: string;
        composerIcon: string;
        logo: string;
      };
      publication: { release_notes: string };
    };
  };
}

function loadManifest(): CodexManifest {
  return JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')) as CodexManifest;
}

// Intent: plugins/qaren-codex is the skills-only desktop package for the OpenAI
// directory. It reuses the directory skills unchanged, declares desktop-only
// execution, and states that the CLI can send screen evidence to the phrase judge.
test('codex package is a portable skills-only desktop plugin and discloses the phrase judge', () => {
  const manifest = loadManifest();
  const packageVersion = (
    JSON.parse(
      readFileSync(join(repoRoot, 'packages', 'qaren-plugin', 'package.json'), 'utf8'),
    ) as {
      version: string;
    }
  ).version;

  assert.deepEqual(Object.keys(manifest).sort(), [...ROOT_KEYS].sort());
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.name, 'qaren');
  assert.match(manifest.name, /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
  assert.equal(manifest.version, packageVersion);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.description.length > 0 && manifest.description.length <= 1024);
  assert.equal(manifest.author.name, 'Anton Lykhoyda');
  assert.equal(manifest.author.email, undefined);
  assert.match(manifest.author.url, /^https:\/\//);
  assert.match(manifest.homepage, /^https:\/\//);
  assert.match(manifest.repository, /^https:\/\/github\.com\/Lykhoyda\/QaReN$/);
  assert.equal(manifest.license, 'MIT');
  assert.ok(manifest.keywords.length > 0 && manifest.keywords.length <= 25);
  assert.equal(
    manifest.keywords.some((keyword) => /maestro/i.test(keyword)),
    false,
  );

  const openai = manifest.extensions['com.openai'];
  assert.equal(openai.requires_local_executor, true);
  assert.equal(openai.onboardingSkill, './skills/setup/SKILL.md');
  assert.equal(existsFile(join(pluginRoot, 'skills', 'setup', 'SKILL.md')), true);

  const listing = openai.interface;
  assert.equal(listing.displayName, 'QaReN');
  assert.ok(listing.displayName.length <= 30);
  assert.ok(listing.shortDescription.length > 0 && listing.shortDescription.length <= 30);
  assert.equal(listing.shortDescription.includes('\n'), false);
  assert.ok(listing.longDescription.length > 0 && listing.longDescription.length <= 4000);
  assert.ok(listing.developerName.length > 0 && listing.developerName.length <= 80);
  assert.ok(CATEGORIES.includes(listing.category));
  assert.ok(listing.capabilities.length > 0 && listing.capabilities.length <= 20);
  for (const capability of listing.capabilities) {
    assert.ok(capability.length > 0 && capability.length <= 120);
    assert.equal(capability.includes('\n'), false);
  }
  assert.match(listing.websiteURL, /^https:\/\//);
  assert.match(listing.supportURL, /^https:\/\/github\.com\/Lykhoyda\/QaReN\/issues$/);
  assert.equal(listing.privacyPolicyURL, undefined);
  assert.equal(listing.termsOfServiceURL, undefined);
  assert.ok(listing.defaultPrompt.length > 0 && listing.defaultPrompt.length <= 3);
  assert.equal(new Set(listing.defaultPrompt).size, listing.defaultPrompt.length);
  for (const prompt of listing.defaultPrompt) {
    assert.ok(prompt.length > 0 && prompt.length <= 128);
    assert.equal(prompt.includes('@'), false);
    assert.equal(prompt.includes('\n'), false);
  }
  assert.match(listing.brandColor, /^#[0-9A-Fa-f]{6}$/);
  assert.match(listing.brandColorDark, /^#[0-9A-Fa-f]{6}$/);
  assert.ok(contrast(listing.brandColor, '#FFFFFF') >= 2);
  assert.ok(contrast(listing.brandColorDark, '#212121') >= 2);
  assert.equal(listing.composerIcon, './assets/icon.png');
  assert.equal(listing.logo, './assets/logo.png');
  assert.match(openai.publication.release_notes, /api\.typesafe\.ai/);

  const publicText = [
    manifest.description,
    listing.longDescription,
    openai.publication.release_notes,
    readFileSync(join(pluginRoot, 'README.md'), 'utf8'),
  ].join('\n');
  assert.match(publicText, /https:\/\/api\.typesafe\.ai\/v1\/systemone/);
  assert.match(publicText, /TYPESAFE_API_KEY/);
  assert.doesNotMatch(
    publicText,
    /sends no data|send no data|no data leaves|makes no calls|never leaves the machine/i,
  );

  const directoryIcon = readFileSync(
    join(repoRoot, 'plugins', 'qaren-directory', '.claude-plugin', 'icon.png'),
  );
  for (const name of ['icon.png', 'logo.png']) {
    const bytes = readFileSync(join(pluginRoot, 'assets', name));
    assert.ok(bytes.equals(directoryIcon));
    assert.ok(bytes.length < 5 * 1024 * 1024);
    const { width, height } = pngSize(bytes);
    assert.equal(width, height);
    assert.ok(width >= 48 && width <= 4096);
  }

  assert.equal(
    readFileSync(join(pluginRoot, 'LICENSE'), 'utf8'),
    readFileSync(join(repoRoot, 'LICENSE'), 'utf8'),
  );

  const shipped = listFiles(pluginRoot).map((full) => relative(pluginRoot, full));
  assert.deepEqual(shipped, [
    'LICENSE',
    'README.md',
    'assets/icon.png',
    'assets/logo.png',
    'plugin.json',
    'skills/discover/SKILL.md',
    'skills/feedback/SKILL.md',
    'skills/setup/SKILL.md',
    'skills/using-qaren/SKILL.md',
  ]);
  for (const forbidden of ['mcp.json', '.mcp.json', '.app.json', 'hooks', 'scripts']) {
    assert.equal(
      shipped.some((path) => path === forbidden || path.startsWith(`${forbidden}/`)),
      false,
      forbidden,
    );
  }

  const codexSkillFiles = listFiles(join(pluginRoot, 'skills')).map((full) =>
    relative(join(pluginRoot, 'skills'), full),
  );
  const directorySkillFiles = listFiles(directorySkills).map((full) =>
    relative(directorySkills, full),
  );
  assert.deepEqual(codexSkillFiles, directorySkillFiles);
  // Byte copy of plugins/qaren-directory/skills at f85d1077 (PR #1656).
  // This branch's directory tree does not contain that commit yet. Once its
  // setup skill includes the same trust gate, the two trees must match again.
  const skillSha256AtF85d1077: Record<string, string> = {
    'discover/SKILL.md': '7e5dd1dc3ab9fce694ac3eb0db392daaa7ff5519a26bd02f85df12c0797bfa89',
    'feedback/SKILL.md': '6217382f7a87dab871cf23899cc7684cb39641b9eeffe098075b8a9c7403a075',
    'setup/SKILL.md': 'dd1df85763d706c9b3267d7b69c3d62fd91393546672899e57c97fe309464b4f',
    'using-qaren/SKILL.md': '9c73c7bdfd4c12695415859fb24bd666ddc968db1208006d806d31dff6793e17',
  };
  const trustGate = 'only after the user explicitly confirms they trust this project';
  const directoryHasTrustGate = readFileSync(
    join(directorySkills, 'setup', 'SKILL.md'),
    'utf8',
  ).includes(trustGate);
  for (const rel of codexSkillFiles) {
    const bytes = readFileSync(join(pluginRoot, 'skills', rel));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), skillSha256AtF85d1077[rel], rel);
    if (directoryHasTrustGate) {
      assert.ok(bytes.equals(readFileSync(join(directorySkills, rel))), rel);
    }
    const text = bytes.toString('utf8');
    if (rel === 'setup/SKILL.md') {
      assert.match(text, /only after the user explicitly confirms they trust this project/);
      assert.doesNotMatch(text, /^- Run `pnpm exec expo config/m);
    }
    const skill = frontMatter(text);
    const folder = rel.split('/')[0];
    assert.equal(skill.name, folder);
    assert.ok(skill.description.length > 0 && skill.description.length <= 1024);
    assert.ok(skill.body.trim().length > 0);
    assert.ok(`qaren:${skill.name}`.length <= 64);
  }
});

function existsFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

test('codex submission zip is one plugin root of regular files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-codex-zip-'));
  const zipPath = join(dir, 'qaren-codex-plugin.zip');
  execFileSync('zip', ['-r', '-X', '-q', zipPath, '.'], { cwd: pluginRoot });
  const entries = JSON.parse(
    execFileSync(
      'python3',
      [
        '-c',
        `import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
print(json.dumps([
  {
    "name": i.filename,
    "dir": i.is_dir(),
    "mode": (i.external_attr >> 16) & 0o170000,
  }
  for i in z.infolist()
]))`,
        zipPath,
      ],
      { encoding: 'utf8' },
    ),
  ) as Array<{ name: string; dir: boolean; mode: number }>;

  const names = entries.map((entry) => entry.name);
  assert.ok(names.includes('plugin.json'));
  assert.equal(
    names.some((name) => name.startsWith('qaren-codex/')),
    false,
  );
  for (const entry of entries) {
    assert.equal(entry.name.includes('..'), false, entry.name);
    assert.equal(entry.name.startsWith('/'), false, entry.name);
    assert.equal(entry.name.includes('\\'), false, entry.name);
    const segments = entry.name.endsWith('/')
      ? entry.name.slice(0, -1).split('/')
      : entry.name.split('/');
    assert.equal(segments.includes(''), false, entry.name);
    assert.ok(segments.length <= 20, entry.name);
    const symlink = 0o120000;
    assert.notEqual(entry.mode, symlink, entry.name);
    if (!entry.dir) assert.equal(entry.name.endsWith('/'), false);
  }
  assert.equal(
    names.some((name) => name === 'mcp.json' || name === '.mcp.json' || name.endsWith('/mcp.json')),
    false,
  );
  assert.ok(names.includes('skills/using-qaren/SKILL.md'));
});
