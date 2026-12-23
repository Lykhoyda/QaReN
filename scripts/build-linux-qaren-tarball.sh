#!/usr/bin/env bash
# Builds the linux-x64-gnu qaren tarball of this checkout inside an ubuntu:22.04 container, so the
# binary needs glibc 2.35, not the newer glibc of the machine that runs this script.
# The toolchain is installed as root; the build runs as an unprivileged user with the caller's
# uid, so the checkout and the output stay owned by the caller.
#
# Run: bash scripts/build-linux-qaren-tarball.sh --version <release>-dev.<commit> --out-dir <dir>
# stdout is the builder's name=, sha256= and bytes= lines; everything else goes to stderr.
set -euo pipefail

# ubuntu:22.04 (glibc 2.35), pinned by its multi-platform index digest.
IMAGE=ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f
NODE_VERSION=24.24.0
NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
RUSTUP_VERSION=1.29.4
RUSTUP_SHA256=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13

usage() { echo "usage: build-linux-qaren-tarball.sh --version <release>-dev.<commit> --out-dir <dir>" >&2; exit 2; }

if [ "${1:-}" = --inside ]; then
  # In the container, as root: toolchain only, then the build as the caller's uid.
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >&2
  apt-get install -y -qq --no-install-recommends ca-certificates curl git gcc libc6-dev xz-utils >&2
  curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz"
  echo "$NODE_SHA256  /tmp/node.tar.xz" | sha256sum -c - >&2
  mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1
  curl -fsSLo /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/x86_64-unknown-linux-gnu/rustup-init"
  echo "$RUSTUP_SHA256  /tmp/rustup-init" | sha256sum -c - >&2
  chmod 755 /tmp/rustup-init
  RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo /tmp/rustup-init -y -q --no-modify-path --profile minimal --default-toolchain stable >&2
  chmod -R a+rX /opt/rustup /opt/cargo
  PATH="/opt/node/bin:/opt/cargo/bin:$PATH"
  corepack enable --install-directory /opt/node/bin >&2
  groupadd -o -g "$BUILD_GID" builder
  useradd -o -m -u "$BUILD_UID" -g "$BUILD_GID" builder
  exec setpriv --reuid="$BUILD_UID" --regid="$BUILD_GID" --init-groups env -i \
    HOME=/home/builder PATH="$PATH" RUSTUP_HOME=/opt/rustup CARGO_HOME=/home/builder/.cargo \
    CARGO_TARGET_DIR=/home/builder/target COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    ${SOURCE_DATE_EPOCH:+SOURCE_DATE_EPOCH="$SOURCE_DATE_EPOCH"} \
    bash -euo pipefail -c '
      umask 022
      git config --global --add safe.directory /qaren
      cd /qaren
      echo "builder: uid $(id -u), $(ldd --version | head -1), node $(node --version), $(rustc --version)" >&2
      corepack yarn install --immutable >&2
      node scripts/build-qaren-tarball.ts --version "$0" --platform linux-x64-gnu --local-android-runner --out-dir /out
    ' "$VERSION"
fi

VERSION=""; OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || usage; VERSION=$2; shift 2 ;;
    --out-dir) [ $# -ge 2 ] || usage; OUT=$2; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$VERSION" ] && [ -n "$OUT" ] || usage
[ "$(id -u)" != 0 ] || { echo "build-linux-qaren-tarball: run as an unprivileged user" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "build-linux-qaren-tarball: docker is required" >&2; exit 1; }
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd -P)
exec docker run --rm \
  -v "$ROOT:/qaren" -v "$OUT:/out" \
  -e VERSION="$VERSION" -e BUILD_UID="$(id -u)" -e BUILD_GID="$(id -g)" \
  -e NODE_VERSION="$NODE_VERSION" -e NODE_SHA256="$NODE_SHA256" \
  -e RUSTUP_VERSION="$RUSTUP_VERSION" -e RUSTUP_SHA256="$RUSTUP_SHA256" \
  ${SOURCE_DATE_EPOCH:+-e SOURCE_DATE_EPOCH="$SOURCE_DATE_EPOCH"} \
  "$IMAGE" bash /qaren/scripts/build-linux-qaren-tarball.sh --inside
