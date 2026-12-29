#!/usr/bin/env bash
# Verifies and installs the qaren runtime this plugin version vouches for.
#
#   ensure-qaren.sh --print-bin                   offline verification; stdout is empty or one line:
#                                                 the binary path or an install/repair/timeout instruction;
#                                                 other diagnostics go to stderr; always exits 0
#   ensure-qaren.sh --install [--from-file <tgz>] [--link]
#                                                 downloads (or takes) the tarball, verifies its
#                                                 sha256 and length against runner-manifest.json,
#                                                 installs it into $QAREN_HOME/runtime/<v>/ (default ~/.qaren)
#                                                 and links qaren onto PATH; --link writes only $HOME/.local/bin/qaren,
#                                                 replacing install links to another QAREN_HOME or release/dev line;
#                                                 link details and PATH shadow warnings go to stderr;
#                                                 stdout is exactly the binary path; rerun --install after interruption;
#                                                 progress (download, verification, install) goes to stderr as qaren: lines;
#                                                 with QAREN_INSTALL_REPORT naming an existing regular file you own, the
#                                                 install also overwrites it with one JSON object (see write_report)
#   ensure-qaren.sh --check-host                  prints the qaren platform this host runs, or exits non-zero
#                                                 with the reason on stderr; scripts/install-qaren-from-source.sh
#                                                 asks it before building anything
set -euo pipefail

MODE=""
FROM_FILE=""
LINK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --print-bin | --install | --check-host) MODE="$1" ;;
    --link) LINK=1 ;;
    --from-file)
      [ $# -ge 2 ] || { echo "ensure-qaren: --from-file needs a path" >&2; exit 2; }
      FROM_FILE="$2"
      shift
      ;;
    *) echo "ensure-qaren: unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
USAGE="usage: ensure-qaren.sh --print-bin | --check-host | --install [--from-file <tarball>] [--link]"
[ -n "$MODE" ] || { echo "$USAGE" >&2; exit 2; }
[ "$LINK" = 0 ] || [ "$MODE" = --install ] || { echo "$USAGE" >&2; exit 2; }

# node and curl keep their own messages where they are needed.
REQUIRED_TOOLS="uname dirname cat tar gzip shasum wc cut tr head du mktemp mkdir mv cp rm find ls sleep perl"
for tool in $REQUIRED_TOOLS; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    [ "$MODE" = --print-bin ] && { echo "qaren: required tool not found: $tool" >&2; exit 0; }
    echo "ensure-qaren: required tool not found: $tool" >&2
    exit 1
  fi
done

PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MANIFEST="$PLUGIN_ROOT/runner-manifest.json"
RELEASES="https://github.com/Lykhoyda/QaReN/releases/download"
ROOT_ERROR=""
if [ -n "${QAREN_HOME:-}" ]; then
  [[ "$QAREN_HOME" == /?* ]] || ROOT_ERROR="QAREN_HOME is not an absolute path"
  RUNTIME_ROOT="$QAREN_HOME/runtime"
else
  RUNTIME_ROOT="${HOME:-}/.qaren/runtime"
fi
RECORD=".tarball-sha256"
INSTALL_COMMAND="bash $(printf %q "$PLUGIN_ROOT/scripts/ensure-qaren.sh") --install"
# Decompression-bomb ceiling for the unpacked runtime; the manifest digest stays the trust root.
MAX_UNPACKED_BYTES=536870912
MAX_ENTRIES=10000
if [ "${QAREN_TEST_MODE:-}" = 1 ] && [ -n "${QAREN_MAX_UNPACKED_BYTES:-}" ]; then
  MAX_UNPACKED_BYTES="$QAREN_MAX_UNPACKED_BYTES"
fi

# Releases carry no Linux build yet, and only develop's source installer builds one.
SOURCE_INSTALL="git clone --branch develop https://github.com/Lykhoyda/QaReN.git && bash QaReN/scripts/install-qaren-from-source.sh --link"

# Prints the qaren platform this host runs, or a reason on stderr: 1 for a system with no build,
# 3 for supported systems on unsupported hardware or C library.
host_platform() {
  local glibc=""
  case "$(uname -s)" in
    Darwin)
      [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ] || { echo "qaren 2.0 supports Apple silicon Macs only" >&2; return 3; }
      echo darwin-arm64
      ;;
    Linux)
      # Root would own the runtime and its machine-wide device claims; QAREN_TEST_EUID stands in for tests.
      local euid=$EUID
      [ "${QAREN_TEST_MODE:-}" = 1 ] && [ -n "${QAREN_TEST_EUID:-}" ] && euid=$QAREN_TEST_EUID
      [ "$euid" != 0 ] || { echo "qaren on Linux runs as a regular user, not root" >&2; return 3; }
      case "$(uname -m)" in
        x86_64) ;;
        aarch64 | arm64) echo "qaren supports x86_64 Linux only; arm64 Linux has no build" >&2; return 3 ;;
        *) echo "qaren supports x86_64 Linux only; this host is $(uname -m)" >&2; return 3 ;;
      esac
      # musl and other C libraries answer nothing here.
      command -v getconf >/dev/null 2>&1 && glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
      [[ "$glibc" =~ ^glibc\ ([0-9]+)\.([0-9]+) ]] \
        || { echo "qaren on Linux needs glibc 2.35 or newer; this host has no glibc (musl is not supported)" >&2; return 3; }
      [ "${BASH_REMATCH[1]}" -gt 2 ] || { [ "${BASH_REMATCH[1]}" = 2 ] && [ "${BASH_REMATCH[2]}" -ge 35 ]; } \
        || { echo "qaren on Linux needs glibc 2.35 or newer; this host has glibc ${BASH_REMATCH[1]}.${BASH_REMATCH[2]}" >&2; return 3; }
      echo linux-x64-gnu
      ;;
    *) echo "qaren runs on Apple silicon Macs and x86_64 Linux; this host is $(uname -s)" >&2; return 1 ;;
  esac
}

# Prints the platform, then the expected asset as four lines: version, name, sha256, bytes.
# Fails (with a reason on stderr) when this plugin carries no tarball for the host.
read_asset() {
  local platform
  platform=$(host_platform) || return $?
  [ -f "$MANIFEST" ] || { echo "this plugin carries no runner-manifest.json" >&2; return 1; }
  command -v node >/dev/null 2>&1 || { echo "qaren needs Node 24 or newer on PATH" >&2; return 1; }
  echo "$platform"
  exec node -e '
    const major = Number(process.versions.node.split(".")[0]);
    if (major < 24) {
      console.error(`qaren needs Node 24 or newer; found ${process.version}`);
      process.exit(3);
    }
    const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const a = (m.assets && m.assets.qaren && m.assets.qaren[process.argv[2]]) || {};
    console.log([m.version, a.name, a.sha256, a.bytes].map((v) => (v === undefined ? "" : v)).join("\n"));
  ' "$MANIFEST" "$platform"
}

# Prints the version, name, sha256, bytes and platform lines of a checked asset.
validate_asset() {
  local out="$1" version name sha bytes platform
  { read -r platform; read -r version; read -r name; read -r sha; read -r bytes; } <<< "$out"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "runner-manifest.json has no release version" >&2; return 1; }
  if [ -z "$name" ] && [ "$platform" = linux-x64-gnu ]; then
    echo "qaren v$version has no Linux build in this release; install from source: $SOURCE_INSTALL" >&2
    return 1
  fi
  [ -n "$name" ] || { echo "qaren v$version has no $platform tarball in runner-manifest.json" >&2; return 1; }
  [ "$name" = "qaren-$version-$platform.tar.gz" ] || { echo "unexpected qaren asset name: $name" >&2; return 1; }
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "qaren asset $name has no sha256" >&2; return 1; }
  [[ "$bytes" =~ ^[1-9][0-9]*$ ]] || { echo "qaren asset $name has no byte length" >&2; return 1; }
  printf '%s\n%s\n%s\n%s\n%s\n' "$version" "$name" "$sha" "$bytes" "$platform"
}

expected_asset() {
  local out
  out=$(read_asset) || return 1
  validate_asset "$out"
}

installed_bin() {
  local dest="$RUNTIME_ROOT/$1" sha="$2"
  # A runtime someone else put there is never handed out, whatever its record says.
  [ ! -L "$dest" ] && [ -O "$dest" ] && [ ! -L "$dest/bin" ] && [ ! -L "$dest/bin/qaren" ] \
    && [ -f "$dest/bin/qaren" ] && [ -x "$dest/bin/qaren" ] && [ -O "$dest/bin/qaren" ] \
    && [ ! -L "$dest/$RECORD" ] && [ -f "$dest/$RECORD" ] && [ -O "$dest/$RECORD" ] \
    && (exec 9>&-; perl -e 'open(my $f, "<", $ARGV[0]) or exit 1; read($f, my $record, 66); exit($record eq $ARGV[1] || $record eq "$ARGV[1]\n" ? 0 : 1)' "$dest/$RECORD" "$sha") && echo "$dest/bin/qaren"
}

# runtime_complete <dir> <version>: the tree holds what a qaren build ships besides its binary, a
# VERSION naming this version and the screen child's entry, none of them links and both yours.
# Reuse needs it too, so a runtime with a lost file is reinstalled even when its digest still matches.
runtime_complete() {
  local dir="$1" version="$2" named
  [ ! -L "$dir/VERSION" ] && [ -f "$dir/VERSION" ] && [ -O "$dir/VERSION" ] || return 1
  named=$(exec 9>&-; head -c 256 "$dir/VERSION")
  [ "$named" = "$version" ] || return 1
  [ ! -L "$dir/runtime" ] && [ ! -L "$dir/runtime/qa" ] && [ ! -L "$dir/runtime/qa/walk.js" ] \
    && [ -f "$dir/runtime/qa/walk.js" ] && [ -O "$dir/runtime/qa/walk.js" ]
}

# Staging names are .staging-<version>.<six mktemp characters>; matching exactly six keeps
# 2.0.0-alpha from claiming .staging-2.0.0-alpha.1.XXXXXX.
has_staging() {
  local staging
  for staging in "$RUNTIME_ROOT/.staging-$1".??????; do
    { [ -e "$staging" ] || [ -L "$staging" ]; } && return 0
  done
  return 1
}

# An install killed between moving the old runtime aside and publishing the new one leaves it here.
interrupted_install() {
  local staging
  [ -e "$RUNTIME_ROOT/$1" ] && return 1
  for staging in "$RUNTIME_ROOT/.staging-$1".??????; do
    [ -d "$staging/previous" ] && return 0
  done
  return 1
}

# The QaReN home or its runtime directory may link to other storage you own. Resolve the root once
# and work only on the real directory; returns 1 when it is not a directory, 2 when you do not own
# it or the directory holding it.
real_root() {
  local real
  real=$(cd -P "$RUNTIME_ROOT" 2>/dev/null && pwd -P) || return 1
  [ -O "$real" ] && [ -O "${real%/*}" ] || return 2
  RUNTIME_ROOT="$real"
}

# Creates the missing parts of <QaReN home>/runtime only inside a directory already proven to be yours.
make_root() {
  local parent="${RUNTIME_ROOT%/*}" real_parent
  if [ ! -e "$RUNTIME_ROOT" ] && [ ! -L "$RUNTIME_ROOT" ]; then
    if [ -e "$parent" ] || [ -L "$parent" ]; then
      real_parent=$(cd -P "$parent" 2>/dev/null && pwd -P) || return 1
    else
      real_parent=$(cd -P "${parent%/*}/" 2>/dev/null && pwd -P) || return 1
      [ -O "$real_parent" ] || return 2
      mkdir "$real_parent/${parent##*/}" 2>/dev/null || [ -d "$real_parent/${parent##*/}" ] || return 1
      real_parent="$real_parent/${parent##*/}"
    fi
    [ -O "$real_parent" ] || return 2
    mkdir "$real_parent/${RUNTIME_ROOT##*/}" 2>/dev/null || [ -d "$real_parent/${RUNTIME_ROOT##*/}" ] || return 1
  fi
  real_root
}

check_bin() {
  set +m
  local asset version name sha bytes
  if [ -n "$ROOT_ERROR" ]; then
    echo "qaren: $ROOT_ERROR" >&2
    return 0
  fi
  if [ -e "$RUNTIME_ROOT" ] && ! real_root; then
    echo "qaren: the qaren runtime directory $RUNTIME_ROOT is not a directory you own; inspect it" >&2
    return 0
  fi
  if ! asset=$(expected_asset 2>&1); then
    echo "qaren: ${asset%%$'\n'*}" >&2
    return 0
  fi
  { read -r version; read -r name; read -r sha; read -r bytes; } <<< "$asset"
  installed_bin "$version" "$sha" 2>/dev/null && return 0
  if interrupted_install "$version"; then
    echo "qaren: an interrupted qaren v$version install was found; repair it with: $INSTALL_COMMAND"
    return 0
  fi
  echo "qaren v$version is not installed. Install it with: $INSTALL_COMMAND"
}

print_bin() {
  local result pid watchdog rc=0
  result=$(mktemp 2>/dev/null) || { echo "qaren: cannot create a temporary file" >&2; return 0; }
  # Its own process group lets a timeout kill everything the check started; bash's launch noise is not hook output.
  set -m
  { check_bin > "$result" 2>&3 3>&- & } 3>&2 2>/dev/null
  pid=$!
  {
    (
      set +m
      sleep 1
      kill -KILL -- "-$pid" 2>/dev/null || true
    ) &
  } 2>/dev/null
  watchdog=$!
  set +m
  wait "$pid" 2>/dev/null || rc=$?
  kill -KILL -- "-$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || true
  if [ "$rc" = 137 ]; then
    echo "qaren: the runtime check did not finish in time; run: $INSTALL_COMMAND"
  else
    cat "$result"
  fi
  rm -f "$result"
}

refuse() { echo "ensure-qaren: $*" >&2; exit 1; }

# Progress for a person reading --install; stdout stays the binary path alone.
say() { echo "qaren: $*" >&2; }

# Bytes as KiB below 1 MiB, otherwise MiB with one decimal, without a subprocess while the
# install lock is held.
mib() {
  local tenths
  [ "$1" -ge 1048576 ] || { echo "$(( ($1 + 1023) / 1024 )) KiB"; return; }
  tenths=$(( ($1 * 10 + 524288) / 1048576 ))
  echo "$((tenths / 10)).$((tenths % 10)) MiB"
}

# Facts the install report carries; write_report reads them after linking.
REPORT_STATUS=""
REPORT_VERSION=""
REPORT_NAME=""
REPORT_BYTES=""
REPORT_SHA=""
REPORT_ENTRIES=""
REPORT_UNPACKED=""
LINK_STATUS=none
LINK_PATH=""
LINK_TARGET=""
LINK_NOTICE=""

# Read-only children run with fd 9 closed, so a reader outliving a killed installer never keeps
# the lock. Children that change staging or the runtime keep it until they finish: nobody heals
# while a killed installer's last write is still landing.
nolock() { "$@" 9>&-; }

# QAREN_TEST_MODE=1 with QAREN_TEST_PAUSE_AT=<stage> parks the installer at that stage.
pause_at() {
  [ "${QAREN_TEST_MODE:-}" = 1 ] && [ "${QAREN_TEST_PAUSE_AT:-}" = "$1" ] || return 0
  [ -n "${QAREN_TEST_PAUSE_FILE:-}" ] && : > "$QAREN_TEST_PAUSE_FILE"
  nolock sleep 30
}

# The kernel holds this lock while fd 9 is open and releases it when the installer exits,
# SIGKILL included. The lock file itself is never moved or deleted.
take_lock() {
  local lockfile="$RUNTIME_ROOT/.lock-$1" rc=0
  { [ -L "$lockfile" ] || { [ -e "$lockfile" ] && [ ! -f "$lockfile" ]; }; } \
    && refuse "unexpected install lock at $lockfile; inspect it and remove it if no install is running"
  exec 9>>"$lockfile"
  perl -MFcntl=:flock -e 'open(my $f, "<&=", 9) or exit 2; exit(flock($f, LOCK_EX | LOCK_NB) ? 0 : 1)' || rc=$?
  case "$rc" in
    0) ;;
    1) refuse "another qaren v$1 install is running; retry when it finishes" ;;
    *) refuse "could not take the install lock at $lockfile" ;;
  esac
}

# With this version's lock held every .staging-<version>.XXXXXX directory belongs to an install
# that has exited. Put back a runtime it had moved aside, then remove it; refuse and touch
# nothing whenever the state is not exactly what this script creates.
heal() {
  local version="$1" dest="$RUNTIME_ROOT/$1" staging
  for staging in "$RUNTIME_ROOT/.staging-$version".??????; do
    [ -e "$staging" ] || [ -L "$staging" ] || continue
    { [ -d "$staging" ] && [ ! -L "$staging" ] && [ -O "$staging" ]; } \
      || refuse "unexpected install state at $staging; inspect it and remove it if it is not needed"
    if [ -e "$staging/previous" ] || [ -L "$staging/previous" ]; then
      { [ -d "$staging/previous" ] && [ ! -L "$staging/previous" ] && [ -O "$staging/previous" ]; } \
        || refuse "unexpected install state at $staging/previous; inspect it and remove it if it is not needed"
      if [ ! -e "$dest" ] && [ ! -L "$dest" ]; then
        mv "$staging/previous" "$dest"
        echo "ensure-qaren: restored the qaren v$version runtime an interrupted install had moved aside" >&2
      fi
    fi
    rm -rf "$staging"
  done
}

install() {
  local asset version name sha bytes platform dest
  asset=$(expected_asset) || exit 1
  { read -r version; read -r name; read -r sha; read -r bytes; read -r platform; } <<< "$asset"
  [[ "${HOME:-}" == /?* ]] || refuse "HOME is not an absolute path"
  [ -z "$ROOT_ERROR" ] || refuse "$ROOT_ERROR"
  local root_rc=0
  make_root || root_rc=$?
  case "$root_rc" in
    0) ;;
    1) refuse "cannot use $RUNTIME_ROOT: it or a parent is a dangling link or not a directory" ;;
    *) refuse "the qaren runtime directory $RUNTIME_ROOT resolves to a directory you do not own, or inside one; point it at storage you own" ;;
  esac
  dest="$RUNTIME_ROOT/$version"
  INSTALLED_BIN="$dest/bin/qaren"
  REPORT_VERSION="$version"
  REPORT_NAME="$name"
  REPORT_BYTES="$bytes"
  REPORT_SHA="$sha"
  REPORT_STATUS=already-installed
  # Leftover staging means a killed install to heal, even when the runtime itself is complete.
  if ! has_staging "$version" && installed_bin "$version" "$sha" > /dev/null \
    && runtime_complete "$dest" "$version"; then
    say "v$version is already installed and verified at $dest"
    return 0
  fi

  take_lock "$version"
  [ -L "$dest" ] && refuse "$dest is a symbolic link; inspect it and remove it before installing"
  heal "$version"
  if installed_bin "$version" "$sha" > /dev/null && runtime_complete "$dest" "$version"; then
    say "v$version is already installed and verified at $dest"
    return 0
  fi
  say "installing v$version ($platform) into $dest"

  STAGING=""
  DEST="$dest"
  # An interrupted replacement puts the previous runtime back before staging goes.
  trap '[ -n "$STAGING" ] && [ -e "$STAGING/previous" ] && [ ! -e "$DEST" ] && mv "$STAGING/previous" "$DEST"; [ -n "$STAGING" ] && rm -rf "$STAGING"' EXIT
  trap 'exit 130' INT TERM HUP
  STAGING=$(mktemp -d "$RUNTIME_ROOT/.staging-$version.XXXXXX")
  local tarball="$STAGING/$name" top="${name%.tar.gz}"

  pause_at download
  if [ -n "$FROM_FILE" ]; then
    say "reading $name ($(mib "$bytes")) from $FROM_FILE"
    cp "$FROM_FILE" "$tarball" || refuse "cannot read $FROM_FILE"
  else
    command -v curl >/dev/null 2>&1 || refuse "curl is required to download $name"
    say "downloading $name ($(mib "$bytes")) from $RELEASES/v$version/"
    # The shell opens the file, so a download stalled after its installer died can never create
    # anything later; only curl drops the lock, because only a network read can stall unbounded.
    # Each attempt reopens and truncates the file, so a retry never appends to a partial transfer.
    local attempt=1
    until nolock curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 "$RELEASES/v$version/$name" > "$tarball"; do
      [ "$attempt" -lt 3 ] || refuse "could not download $RELEASES/v$version/$name"
      attempt=$((attempt + 1))
    done
  fi

  pause_at verify
  local got
  got=$(exec 9>&-; wc -c < "$tarball" | tr -d ' ')
  [ "$got" = "$bytes" ] || refuse "$name is $got bytes, the manifest vouches for $bytes; nothing installed"
  got=$(exec 9>&-; shasum -a 256 "$tarball" | cut -d' ' -f1)
  [ "$got" = "$sha" ] || refuse "$name sha256 $got does not match the manifest $sha; nothing installed"
  # Bound the whole decompressed stream (headers and contents) before tar reads any of it,
  # stopping one byte past the ceiling.
  got=$(exec 9>&-; { gzip -dc "$tarball" 2>/dev/null || true; } | head -c $((MAX_UNPACKED_BYTES + 1)) | wc -c | tr -d ' ')
  [ "$got" -le "$MAX_UNPACKED_BYTES" ] \
    || refuse "$name would unpack to more than $MAX_UNPACKED_BYTES bytes, above the unpacked-size ceiling; nothing installed"
  # Exactly one gzip layer over a tar archive, checked before tar peels any layer itself: the first
  # header must be a checksummed ustar header named for this archive's top directory or a PAX
  # header, which no compressed stream can also be (each begins with its own magic).
  (exec 9>&-; { gzip -dc "$tarball" 2>/dev/null || true; } | head -c 512 | perl -e '
    read STDIN, my $b, 512;
    exit 1 unless length($b) == 512;
    my $start = substr($b, 0, 100);
    exit 1 unless index($start, "$ARGV[0]/") == 0 || index($start, "PaxHeader/") == 0
      || index($start, "./PaxHeaders") == 0;
    exit 1 unless substr($b, 257, 5) eq "ustar";
    (my $sum = substr($b, 148, 8)) =~ s/^ +|[\0 ]+$//g;
    exit 1 unless $sum =~ /^[0-7]+$/;
    my $total = 0;
    $total += ($_ >= 148 && $_ < 156) ? 32 : ord(substr($b, $_, 1)) for 0 .. 511;
    exit($total == oct($sum) ? 0 : 1);
  ' "$top") || refuse "$name is not one gzip layer over a tar archive; nothing installed"

  local entry entries=0
  while IFS= read -r entry; do
    entries=$((entries + 1))
    [ "$entries" -le "$MAX_ENTRIES" ] || refuse "$name carries more than $MAX_ENTRIES entries; nothing installed"
    case "$entry" in
      /* | .. | ../* | */.. | */../*) refuse "$name carries an unsafe path: $entry" ;;
      "$top" | "$top/" | "$top"/*) ;;
      *) refuse "$name carries an entry outside $top/: $entry" ;;
    esac
  done < <(exec 9>&-; tar -tzf "$tarball")
  # Each listed size is the logical size tar will write, sparse holes included. Owners are listed
  # numerically so no name can shift a column; any line outside these two shapes stops the install.
  local size logical=0 frame=0
  local bsd_line='^[-d][rwxsStT-]{9}[@+]?[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+([0-9]+)[[:space:]]'
  local gnu_line='^[-d][rwxsStT-]{9}[[:space:]]+[0-9]+/[0-9]+[[:space:]]+([0-9]+)[[:space:]]'
  while IFS= read -r entry; do
    case "$entry" in
      drwxr-xr-x* | -rwxr-xr-x* | -rw-r--r--*) ;;
      [-d]*) refuse "$name carries an entry with permissions the qaren build never writes: $entry" ;;
      *) refuse "$name carries a link or special file: $entry" ;;
    esac
    if [[ "$entry" =~ $bsd_line ]] || [[ "$entry" =~ $gnu_line ]]; then
      size="${BASH_REMATCH[1]}"
    else
      refuse "$name lists an entry this installer cannot read reliably: $entry"
    fi
    # Twelve digits keep every sum below bash's 64-bit limit; the ceiling check runs per entry.
    [ "${#size}" -le 12 ] || refuse "$name lists an entry size too large to be real: $entry"
    logical=$((logical + 10#$size))
    [ "$logical" -le "$MAX_UNPACKED_BYTES" ] \
      || refuse "$name would unpack to at least $logical bytes, above the unpacked-size ceiling; nothing installed"
    frame=$((frame + 512 + (10#$size + 511) / 512 * 512))
  done < <(exec 9>&-; tar --numeric-owner -tvzf "$tarball")
  frame=$((frame + 1024))
  [ "$got" = "$frame" ] || [ "$got" = $(((frame + 10239) / 10240 * 10240)) ] \
    || refuse "$name has an unsupported tar framing size; nothing installed"
  REPORT_ENTRIES="$entries"
  REPORT_UNPACKED="$logical"
  say "verified bytes ($bytes), sha256 (${sha:0:12}…), archive ($entries entries, $(mib "$logical") unpacked)"

  pause_at extract
  mkdir "$STAGING/x"
  tar -xzf "$tarball" -C "$STAGING/x" --no-same-owner
  got=$(exec 9>&-; du -sk "$STAGING/x" | cut -f1)
  [ $((got * 1024)) -le "$MAX_UNPACKED_BYTES" ] \
    || refuse "$name unpacked to $((got * 1024)) bytes on disk, above the unpacked-size ceiling; nothing installed"
  [ -z "$(exec 9>&-; find "$STAGING/x" ! -type f ! -type d -print -quit)" ] \
    || refuse "$name carries a link or special file; the runtime ships only files and directories"
  [ "$(exec 9>&-; ls -A "$STAGING/x")" = "$top" ] || refuse "$name does not unpack to exactly $top/"
  [ -f "$STAGING/x/$top/bin/qaren" ] && [ -x "$STAGING/x/$top/bin/qaren" ] || refuse "$name carries no executable bin/qaren"
  runtime_complete "$STAGING/x/$top" "$version" \
    || refuse "$name carries no VERSION naming v$version or no runtime/qa/walk.js; nothing installed"
  printf '%s\n' "$sha" > "$STAGING/x/$top/$RECORD"

  pause_at move1
  if [ -e "$dest" ]; then
    mv "$dest" "$STAGING/previous"
  fi
  pause_at move2-before
  mv "$STAGING/x/$top" "$dest"
  pause_at move2-after
  REPORT_STATUS=installed
  say "installed $dest/bin/qaren"
}

# A link notice goes to stderr and into the install report.
notice() {
  echo "qaren: $1" >&2
  LINK_NOTICE="${LINK_NOTICE:+$LINK_NOTICE; }$1"
}

# Automatic linking preserves working links across release and source-build lines.
line_of() { case "$1" in *-dev.*) echo dev ;; *) echo release ;; esac; }

# Explicit linking stays in this HOME; automatic linking considers the first qaren on PATH.
# A link problem is a stderr notice, never a failed install.
link_on_path() {
  local bin="$1" dir="" target tmp candidate pass on_path=false current linked version shadow="" link_hint
  local -a path_dirs
  IFS=: read -r -a path_dirs <<< "$PATH"
  if [ "$LINK" = 1 ]; then
    dir="$HOME/.local/bin"
    for candidate in "${path_dirs[@]}"; do
      [ "${candidate%/}" != "$dir" ] || on_path=true
    done
  else
    # Empty and relative entries resolve against the caller's directory, not a stable bin.
    for candidate in "${path_dirs[@]}"; do
      [[ "$candidate" == /* ]] && { [ -e "$candidate/qaren" ] || [ -L "$candidate/qaren" ]; } || continue
      dir="$candidate"
      on_path=true
      break
    done
    # Prefer a standard user bin; otherwise any writable PATH entry keeps qaren invocable at once.
    [ -n "$dir" ] || for pass in standard any; do
      for candidate in "${path_dirs[@]}"; do
        [[ "$candidate" == /* ]] && [ -d "$candidate" ] && [ -w "$candidate" ] || continue
        if [ "$pass" = standard ]; then
          case "$candidate" in
            "$HOME/.local/bin" | "$HOME/bin" | /opt/homebrew/bin | /usr/local/bin) ;;
            *) continue ;;
          esac
        fi
        dir="$candidate"
        on_path=true
        break 2
      done
    done
    dir="${dir:-$HOME/.local/bin}"
  fi
  target="$dir/qaren"
  LINK_PATH="$target"
  mkdir -p "$dir" 2>/dev/null || { LINK_STATUS=failed; notice "cannot create $dir; run qaren as $bin"; return 0; }
  if [ -e "$target" ] || [ -L "$target" ]; then
    current=$(readlink "$target" 2>/dev/null || true)
    if [ ! -L "$target" ] || [[ "$current" != /*/runtime/*/bin/qaren ]]; then
      LINK_STATUS=kept
      LINK_TARGET="$current"
      notice "$target already exists and is not a qaren install link; run qaren as $bin or replace that file yourself"
      return 0
    fi
    linked="${current%/bin/qaren}"
    linked="${linked##*/}"
    version="${bin%/bin/qaren}"
    version="${version##*/}"
    if [ "$LINK" = 0 ]; then
      link_hint="rerun the install with --link to link $HOME/.local/bin/qaren and put that directory first on PATH"
      [ "$target" != "$HOME/.local/bin/qaren" ] || link_hint="rerun the install with --link to replace it"
      if [[ "$current" != "$RUNTIME_ROOT"/* ]]; then
        LINK_STATUS=kept
        LINK_TARGET="$current"
        notice "$target links qaren $linked from another QAREN_HOME; run qaren as $bin, or $link_hint"
        return 0
      fi
      # A link whose runtime here is gone serves nobody, so only a working one keeps its line.
      if [ -e "$target" ] && [ "$(line_of "$linked")" != "$(line_of "$version")" ]; then
        LINK_STATUS=kept
        LINK_TARGET="$current"
        notice "$target runs qaren $linked, not this $(line_of "$version") build; run qaren as $bin, or $link_hint"
        return 0
      fi
    fi
  fi
  tmp="$dir/.qaren-link.$$"
  # rename(2) swaps the link itself, even when the old one points at a directory.
  if ! { ln -s "$bin" "$tmp" && perl -e "rename(\$ARGV[0], \$ARGV[1]) or exit 1" "$tmp" "$target"; }; then
    rm -f "$tmp"
    LINK_STATUS=failed
    notice "cannot link $target; run qaren as $bin"
    return 0
  fi
  LINK_STATUS=linked
  LINK_TARGET="$bin"
  echo "qaren: linked $target -> $bin" >&2
  if [ "$LINK" = 1 ]; then
    shadow=$(command -v qaren || true)
  fi
  if [ -n "$shadow" ] && ! [ "$shadow" -ef "$target" ]; then
    notice "$shadow may shadow $target on PATH; run this build as $bin, or put $dir first on PATH"
  fi
  if [ "$on_path" = false ]; then
    if [ "$LINK" = 1 ]; then
      notice "$dir is not on PATH; add it: export PATH=\"\$HOME/.local/bin:\$PATH\""
    else
      notice "no writable directory is on PATH; add ~/.local/bin to PATH: export PATH=\"\$HOME/.local/bin:\$PATH\""
    fi
  fi
}

# QAREN_INSTALL_REPORT lets a caller such as qaren update read the verified figures without parsing
# prose. The caller creates the file; a path that is missing, a link or someone else's is left alone.
# Fields: status (installed | already-installed), version, name, bytes, sha256, entries and
# unpacked_bytes (null when nothing was unpacked), binary, link_status (linked | kept | failed |
# none), link_path, link_target, link_notice.
write_report() {
  local report="${QAREN_INSTALL_REPORT:-}"
  [ -n "$report" ] || return 0
  if [ -L "$report" ] || [ ! -f "$report" ] || [ ! -O "$report" ]; then
    echo "qaren: QAREN_INSTALL_REPORT is not a regular file you own; no install report written" >&2
    return 0
  fi
  nolock perl -MJSON::PP -e '
    my %r;
    @r{qw(status version name bytes sha256 entries unpacked_bytes binary link_status link_path link_target link_notice)} = @ARGV;
    for my $k (qw(bytes entries unpacked_bytes)) { $r{$k} = $r{$k} =~ /^[0-9]+$/ ? 0 + $r{$k} : undef }
    for my $k (qw(link_path link_target link_notice)) { $r{$k} = undef if $r{$k} eq "" }
    print JSON::PP->new->canonical->encode(\%r), "\n";
  ' "$REPORT_STATUS" "$REPORT_VERSION" "$REPORT_NAME" "$REPORT_BYTES" "$REPORT_SHA" "$REPORT_ENTRIES" \
    "$REPORT_UNPACKED" "$INSTALLED_BIN" "$LINK_STATUS" "$LINK_PATH" "$LINK_TARGET" "$LINK_NOTICE" > "$report" \
    || echo "qaren: could not write the install report" >&2
}

case "$MODE" in
  --print-bin) print_bin || true ;;
  --check-host) host_platform ;;
  --install)
    install
    link_on_path "$INSTALLED_BIN"
    write_report
    echo "$INSTALLED_BIN"
    ;;
esac
