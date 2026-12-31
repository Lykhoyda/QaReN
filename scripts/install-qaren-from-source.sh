#!/usr/bin/env bash
# Installs qaren from this checkout the way a release would: builds the tarball as version
# <release>-dev.<commit>, vouches for it in a temporary copy of the plugin, then installs it through
# ensure-qaren.sh --install, so it never replaces a release runtime.
# --link writes only $HOME/.local/bin/qaren; link details and shadow warnings go to stderr.
# stdout is the installed binary path; PATH linking follows packages/qaren-cli/README.md.
# stderr carries the build tools' output, then ensure-qaren.sh's verification and install lines;
# QAREN_INSTALL_REPORT passes through to ensure-qaren.sh unchanged.
#
# Run: bash scripts/install-qaren-from-source.sh [--link]
set -euo pipefail

LINK=()
case "${1:-}" in
  "") ;;
  --link) LINK=(--link) ;;
  --help | -h)
    echo 'usage: install-qaren-from-source.sh [--link]'
    echo "  --link  Link this build at \$HOME/.local/bin/qaren, replacing a release/dev install link there."
    echo '          Other PATH entries are left alone; shadow warnings and the written link go to stderr.'
    exit 0
    ;;
  *) echo "usage: install-qaren-from-source.sh [--link]" >&2; exit 2 ;;
esac

cd "$(dirname "$0")/.."
# Every Git read and write here, the build's included, stays in the clone this folder belongs to.
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR

need() { echo "install-qaren-from-source: $*" >&2; exit 1; }
# The installer's own host checks (Apple silicon, or x86_64 Linux with glibc 2.35 as a regular
# user) run before anything is built; it prints the reason when the host has no build.
PLATFORM=$(bash packages/qaren-plugin/scripts/ensure-qaren.sh --check-host) || need "this host cannot run qaren"
command -v node >/dev/null 2>&1 || need "Node 24 or newer is required: install it from https://nodejs.org"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || need "Node 24 or newer is required; found $(node --version)"
command -v corepack >/dev/null 2>&1 || need "corepack is required; it ships with Node 24"
command -v cargo >/dev/null 2>&1 || need "Rust is required: install it from https://rustup.rs"

# qaren update (packages/qaren-cli/src/commands/update.rs) derives the same version.
V="$(node -p "require('./packages/qaren-plugin/.claude-plugin/plugin.json').version")-dev.$(git rev-parse --short=12 HEAD)"
echo "qaren: building $V from this checkout: dependencies, qaren-core, release CLI and tarball" >&2
corepack yarn install --immutable >&2
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
TARBALL="$OUT/qaren-$V-$PLATFORM.tar.gz"

# A source build builds its Android runner with the local SDK, JDK and debug signing.
node scripts/build-qaren-tarball.ts --version "$V" --platform "$PLATFORM" --local-android-runner --out-dir "$OUT" >&2
cp -R packages/qaren-plugin "$OUT/plugin"
node scripts/build-runner-manifest.mts --version "$V" "--qaren-$PLATFORM" "$TARBALL" --out "$OUT/plugin/runner-manifest.json" >&2
bash "$OUT/plugin/scripts/ensure-qaren.sh" --install --from-file "$TARBALL" ${LINK[@]+"${LINK[@]}"}
# qaren update builds only from a clone with this mark. The explicit .git keeps a copy without its
# own .git from marking the repository around it.
git --git-dir=.git config --local qaren.sourceInstall true ||
  echo "install-qaren-from-source: could not write the source-install mark (qaren.sourceInstall) that qaren update needs" >&2
