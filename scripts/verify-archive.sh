#!/bin/sh
# Verifies a release archive the way an installer uses it: plain files only, the exact file
# list, a matching SHA256SUMS.txt, and a working server unpacked with no node_modules,
# also when started through a symlink.
# Usage: scripts/verify-archive.sh release/pill-dia-mcp-vX.Y.Z.tar.gz
set -eu
archive="$1"
here="$(cd "$(dirname "$0")" && pwd)"
[ -f "$archive" ] || { echo "verify-archive: no archive at $archive" >&2; exit 1; }

sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
digest="$(sha "$archive")"
sums="$(dirname "$archive")/SHA256SUMS.txt"
if [ -f "$sums" ]; then
  grep -q "^$digest  $(basename "$archive")\$" "$sums" || { echo "verify-archive: SHA256SUMS.txt does not match $digest" >&2; exit 1; }
fi

listing="$(tar -tvzf "$archive")"
if printf '%s\n' "$listing" | grep -q '^[lh]'; then
  echo "verify-archive: archive holds links" >&2; printf '%s\n' "$listing" >&2; exit 1
fi
files="$(tar -tzf "$archive" | grep -v "/$" | LC_ALL=C sort | tr '\n' ' ')"
expected="pill-dia-mcp/LICENSE pill-dia-mcp/bin/dia-ensure-debug pill-dia-mcp/bin/pill-dia-mcp pill-dia-mcp/dist/log-launcher.mjs pill-dia-mcp/dist/log-rollup.mjs pill-dia-mcp/dist/server.mjs pill-dia-mcp/package.json "
[ "$files" = "$expected" ] || { echo "verify-archive: unexpected files: $files" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/unpacked" "$work/bin"
tar -xzf "$archive" -C "$work/unpacked"
if find "$work" -name node_modules | grep -q .; then echo "verify-archive: node_modules present" >&2; exit 1; fi
bin="$work/unpacked/pill-dia-mcp/bin/pill-dia-mcp"
[ -x "$bin" ] && [ -x "$work/unpacked/pill-dia-mcp/bin/dia-ensure-debug" ] || { echo "verify-archive: bin scripts not executable" >&2; exit 1; }
ln -s "$bin" "$work/bin/pill-dia-mcp"

want="$(tar -xOzf "$archive" pill-dia-mcp/package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version))')"
got="$("$bin" --version)"
linked="$("$work/bin/pill-dia-mcp" --version)"
[ "$got" = "$want" ] && [ "$linked" = "$want" ] || { echo "verify-archive: --version gave '$got' / '$linked', want '$want'" >&2; exit 1; }
"$work/bin/pill-dia-mcp" --help | grep -q 'pill-dia-mcp' || { echo "verify-archive: --help failed" >&2; exit 1; }

cd "$work"
DIA_AUTO_HEAL=0 DIA_STATE_DIR="$work/state" DIA_TOOL_LOG_DIR="$work/logs" \
  node "$here/smoke-stdio.mjs" --expect-tools 17 --expect-version "$want" -- "$work/bin/pill-dia-mcp" > "$work/smoke.json"
cat "$work/smoke.json"
# Read-only promise on the archive itself: no heal, no launch, private 0600 screenshots.
node "$here/probe-read-only.mjs" "$work/bin/pill-dia-mcp" > "$work/probe.json" || { cat "$work/probe.json"; echo "verify-archive: read-only probe failed" >&2; exit 1; }
cat "$work/probe.json"
echo "verify-archive: OK $(basename "$archive") sha256 $digest"
