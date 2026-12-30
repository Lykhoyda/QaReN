#!/usr/bin/env node
// Writes install.sh, the one-command installer attached to a release. It carries that release's
// runner-manifest.json and packages/qaren-plugin/scripts/ensure-qaren.sh unchanged, so one download
// holds both the installer and the digest it verifies the archive against.
// Usage: build-release-installer.ts --manifest <json> --installer <sh> --out <install.sh>
// The release workflow and check-public-runner-assets.sh must produce the same bytes from the same
// inputs, so the output depends on nothing else.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const MANIFEST_MARK = 'QAREN_RUNNER_MANIFEST_EOF';
const INSTALLER_MARK = 'QAREN_ENSURE_EOF';

export function releaseInstaller(manifest: string, installer: string): string {
  const { version } = JSON.parse(manifest) as { version?: unknown };
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('the manifest names no release version');
  }
  for (const [text, mark] of [
    [manifest, MANIFEST_MARK],
    [installer, INSTALLER_MARK],
  ]) {
    // A missing final newline would glue the heredoc marker to the last line.
    if (!text.endsWith('\n') || text.split('\n').includes(mark)) {
      throw new Error(`cannot embed: the text must end in a newline and hold no line ${mark}`);
    }
  }
  // The body is one function, and its call is a compound command: bash runs nothing from a download
  // cut off anywhere, where a bare call cut short would run it without its arguments.
  return `#!/usr/bin/env bash
# Installs the qaren command-line tool v${version} for the current user.
#   curl -fsSL https://github.com/Lykhoyda/QaReN/releases/latest/download/install.sh | bash
# Installer options go after "bash -s --"; --link picks ~/.local/bin/qaren and keeps a file
# there that is not a qaren install link.
# Generated for this release: it holds the SHA-256 and length of the download it installs.
qaren_install() {
  set -euo pipefail
  # Takes write access from others without loosening a stricter umask.
  umask go-w
  # Global, so the EXIT trap still sees it after this function returns.
  QAREN_INSTALL_DIR=$(mktemp -d)
  trap 'rm -rf "$QAREN_INSTALL_DIR"' EXIT
  trap 'exit 130' INT TERM HUP
  mkdir "$QAREN_INSTALL_DIR/scripts"
  cat > "$QAREN_INSTALL_DIR/runner-manifest.json" <<'${MANIFEST_MARK}'
${manifest}${MANIFEST_MARK}
  cat > "$QAREN_INSTALL_DIR/scripts/ensure-qaren.sh" <<'${INSTALLER_MARK}'
${installer}${INSTALLER_MARK}
  # Piped into bash, stdin is the rest of this script; the installer must not read it.
  bash "$QAREN_INSTALL_DIR/scripts/ensure-qaren.sh" --install "$@" < /dev/null
}
{ qaren_install "$@"; }
`;
}

// Both sides resolved: the module URL names the real path, argv[1] the one typed, which may be a link.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const { values } = parseArgs({
    options: {
      manifest: { type: 'string' },
      installer: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const { manifest, installer, out } = values;
  if (!manifest || !installer || !out) {
    console.error(
      'usage: build-release-installer.ts --manifest <json> --installer <sh> --out <install.sh>',
    );
    process.exit(2);
  }
  writeFileSync(
    out,
    releaseInstaller(readFileSync(manifest, 'utf8'), readFileSync(installer, 'utf8')),
    {
      mode: 0o755,
    },
  );
}
