import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const EXPO = 'expo > @expo/cli > @expo/metro';
export const CLI = 'react-native > @react-native/community-cli-plugin';
// The public Test App's versions, on which QaReN holds the debugger.
export const HELD_APP: Record<string, string | undefined> = {
  'react-native': '0.85.3',
  [CLI]: '0.85.3',
  [`${CLI} > metro`]: '0.84.4',
  expo: '56.0.24',
  'expo > @expo/cli': '56.1.27',
  [EXPO]: '56.0.2',
  [`${EXPO} > metro`]: '0.84.5',
};

// An app folder with these packages, each inside the one that depends on it.
export function appFolder(packages: Record<string, string | undefined>): string {
  const root = mkdtempSync(join(tmpdir(), 'qaren-hold-'));
  writeFileSync(join(root, 'package.json'), '{}');
  for (const [path, version] of Object.entries(packages)) {
    const dir = join(root, ...path.split(' > ').flatMap((name) => ['node_modules', name]));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
  }
  return root;
}
