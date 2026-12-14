#!/usr/bin/env bash
# Installed-package smoke test: bash tests/lpkg-installed.sh "$out"
set -eu

[ "$#" -eq 1 ] || { printf 'usage: %s OUT\n' "$0" >&2; exit 64; }
out=${1%/}
lpkg_bin=$out/bin/lpkg
vm=$out/bin/l
checkout=$(pwd -P)

die() { printf 'lpkg-installed: %s\n' "$*" >&2; exit 1; }

[ -x "$lpkg_bin" ] || die "missing executable $lpkg_bin"
[ -x "$vm" ] || die "missing executable $vm"
[ -d "$out/libexec/lpkg" ] || die "missing $out/libexec/lpkg"
[ -f "$out/share/l/stdlib/stage1/lpkg.l" ] || die "missing bundled stdlib manifest"
[ -f "$out/share/l/stdlib/stage1/io.l" ] || die "missing bundled std.io"

shopt -s nullglob
helpers=("$out/libexec/lpkg"/*)
shopt -u nullglob
[ "${#helpers[@]}" -gt 0 ] || die "empty $out/libexec/lpkg"

# Work strictly outside the checkout, with a scrubbed environment: the installed
# wrapper must find its VM, resolver and compiler on its own.
work=$(mktemp -d "${TMPDIR:-/tmp}/lpkg-installed.XXXXXX")
work=$(cd "$work" && pwd -P)
case $work in "$checkout"|"$checkout"/*) die "temp dir inside checkout: $work" ;; esac
cd "$work"

lpkg() {
  env -i PATH="$PATH" HOME="${HOME:-$work}" TMPDIR="$work" "$lpkg_bin" "$@"
}

version_file=
for candidate in VERSION bootstrap/lpkg/VERSION \
                 "$out/share/lpkg/VERSION" "$out/share/l/VERSION" \
                 "$out/VERSION" "$out/libexec/lpkg/VERSION"; do
  if [ -f "$candidate" ]; then version_file=$candidate; break; fi
done
[ -n "$version_file" ] || die "no VERSION file found"
expected_version="lpkg $(tr -d '\r' < "$version_file")"
actual_version=$(lpkg --version)
[ "$actual_version" = "$expected_version" ] ||
  die "--version: expected '$expected_version', got '$actual_version'"

[ ! -e build ] || die "unexpected build/ directory in cwd"
lpkg new hello
cd hello
[ ! -e build ] || die "unexpected build/ directory in package cwd"

cat > src/main.l <<'L'
module hello.main;
import std.io as io;

pub let main = fn(): int => do {
    io::write_string("lpkg-installed ok\n");
    return 0;
};
L

lpkg add "$out/share/l/stdlib/stage1"
lpkg lock
lpkg check
built=$(lpkg build)
[ -f "$built" ] || die "build artifact missing: $built"
[ ! -e build ] || die "build/ directory created in cwd"
output=$(lpkg run)
[ "$output" = "lpkg-installed ok" ] || die "unexpected output: $output"

printf 'lpkg-installed: ok\n'
