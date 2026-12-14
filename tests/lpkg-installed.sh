#!/usr/bin/env bash
# Installed-package smoke test: bash tests/lpkg-installed.sh "$out"
set -eu

[ "$#" -eq 1 ] || { printf 'usage: %s OUT\n' "$0" >&2; exit 64; }
out=$(cd "$1" && pwd -P)
lpkg_bin=$out/bin/lpkg
vm=$out/bin/l
checkout=$(pwd -P)

die() { printf 'lpkg-installed: %s\n' "$*" >&2; exit 1; }

[ -x "$lpkg_bin" ] || die "missing executable $lpkg_bin"
[ -x "$vm" ] || die "missing executable $vm"
[ -d "$out/libexec/lpkg" ] || die "missing $out/libexec/lpkg"
[ -f "$out/share/l/stdlib/stage1/lpkg.l" ] || die "missing bundled stdlib manifest"
[ -f "$out/share/l/stdlib/stage1/io.l" ] || die "missing bundled std.io"

for helper in VERSION lpkg.mjs data.mjs git.mjs lock.mjs source-hash.mjs \
              lpkg.lbc stage1-project-driver.lbc compile_project.mjs; do
  [ -s "$out/libexec/lpkg/$helper" ] || die "missing or empty installed helper: $helper"
done

# Work strictly outside the checkout, with a scrubbed environment: the installed
# wrapper must find its VM, resolver and compiler on its own.
work=$(mktemp -d "${TMPDIR:-/tmp}/lpkg-installed.XXXXXX")
work=$(cd "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
case $work in "$checkout"|"$checkout"/*) die "temp dir inside checkout: $work" ;; esac
cd "$work"

lpkg() {
  env -i PATH=/nonexistent HOME="$work" TMPDIR="$work" "$lpkg_bin" "$@"
}

expected_version="lpkg $(tr -d '\r' < "$out/libexec/lpkg/VERSION")"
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
lpkg check --locked --offline
[ ! -e target ] || die "check created target/ for a local project"
built=$(lpkg build --locked --offline)
[ "$built" = "$work/hello/target/hello.lbc" ] || die "unexpected build path: $built"
[ -f "$built" ] || die "build artifact missing: $built"
"$vm" check "$built"
[ ! -e build ] || die "build/ directory created in cwd"
output=$(lpkg run --locked --offline)
[ "$output" = "lpkg-installed ok" ] || die "unexpected output: $output"

printf 'lpkg-installed: ok\n'
