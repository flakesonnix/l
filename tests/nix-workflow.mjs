import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const rootPath = fileURLToPath(root);
const flake = readFileSync(new URL('flake.nix', root), 'utf8');
const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
const dynamic = process.argv.includes('--nix');
let checks = 0;

function ok(value, message) { assert.ok(value, message); ++checks; }
function match(text, re, message) { assert.match(text, re, message); ++checks; }
function noMatch(text, re, message) { assert.doesNotMatch(text, re, message); ++checks; }

// Nix is whitespace-flexible; brace matching keeps a section intact after nixfmt.
function matchingBrace(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; ++i) {
    if (text[i] === '{') ++depth;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return -1;
}
function attrsetAt(text, start) {
  const open = text.indexOf('{', start);
  ok(open !== -1, 'flake.nix must contain an attribute set');
  const close = matchingBrace(text, open);
  ok(close !== -1, 'flake.nix must balance braces');
  return text.slice(open, close + 1);
}
function lastIndex(text, pattern) {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  let found = -1, m;
  while ((m = re.exec(text))) found = m.index;
  return found;
}

// Flake outputs: .#lpkg, .#apps.lpkg and checks.lpkg.
const packages = attrsetAt(flake, lastIndex(flake, /\bpackages\s*=/g));
const apps = attrsetAt(flake, lastIndex(flake, /\bapps\s*=/g));
const envChecks = attrsetAt(flake, flake.search(/\bchecks\s*=\s*\{/));
const checksAt = lastIndex(flake, /\bchecks\s*=/g);
const checksOutput = flake.slice(checksAt, flake.indexOf(';', checksAt) + 1);

match(packages, /\blpkg\s*=/, 'packages must expose .#lpkg');
match(packages, /\bdefault\s*=\s*env\.compiler\s*;/, 'default package must remain the Stage 0 compiler');
match(packages, /\bl-stage0\s*=\s*env\.compiler\s*;/, '.#l-stage0 must expose the same compiler');
const defaultAppAt = apps.search(/\bdefault\s*=/);
ok(defaultAppAt !== -1, 'apps must retain the default Stage 0 app');
match(attrsetAt(apps, defaultAppAt), /\bprogram\s*=\s*"[^"]*\/bin\/l"/, 'default app must run the installed bin/l');
const appAt = apps.search(/\blpkg\s*=/);
ok(appAt !== -1, 'apps must expose .#apps.lpkg');
const app = attrsetAt(apps, appAt);
match(app, /\btype\s*=\s*"app"/, 'apps.lpkg must declare type = "app"');
match(app, /\bprogram\s*=\s*"[^"]*\/bin\/lpkg"/, 'apps.lpkg program must call the installed bin/lpkg');
noMatch(app, /\.\/|\bbootstrap\b|\bbuild\//, 'apps.lpkg must not call the source tree at runtime');
match(envChecks, /\blpkg\s*=/, 'checks must expose checks.lpkg');
match(checksOutput, /\benv\.checks\b/, 'top-level checks must pass through the per-system checks');

// `nix flake check` must keep the original compiler checks enabled.
for (const name of ['test', 'coverage', 'sanitize', 'format', 'workflow']) {
  match(envChecks, new RegExp(`\\n\\s*${name}\\s*=`), `checks.${name} must remain enabled`);
}
match(workflow, /\bnix flake check\b/, 'CI must run nix flake check');
noMatch(workflow, /\bnix flake check[^\n]*--(?:match|exclude)\b/, 'nix flake check must not narrow its checked outputs');

// Derivation naming/layout and the installed script call (no source build at runtime).
const derivationAt = flake.search(/\blpkg\s*=\s*[\w.]*(?:mkDerivation|runCommand|symlinkJoin)\s*\{/);
ok(derivationAt !== -1, 'flake.nix must define an lpkg derivation');
const derivation = attrsetAt(flake, derivationAt);
match(derivation, /\b(?:pname|name)\s*=\s*"[^"]*lpkg"|\bmainProgram\s*=\s*"lpkg"/, 'the derivation must be named lpkg');
match(derivation, /\$out\/bin\/lpkg\b/, 'lpkg must install an executable at $out/bin/lpkg');
match(derivation, /\$out\/(?:libexec|share)\/lpkg\b/, 'lpkg must install runtime files under libexec/share lpkg');
// `pkgs.makeWrapper` also appears in nativeBuildInputs; start at the real wrapper command.
const wrapperAt = derivation.search(/\bmakeWrapper\s+\$\{[^}]*nodejs[^}]*\}\/bin\/node\s+"\$out\/bin\/lpkg"/);
ok(wrapperAt !== -1, 'the installed lpkg must be a wrapper calling node on $out/bin/lpkg');
const wrapperTail = derivation.slice(wrapperAt);
const wrapper = wrapperTail.match(/^[^\n]*(?:\n[^\n]*)?--add-flags[^\n]*/);
ok(wrapper, 'the wrapper must pass an installed script via --add-flags');
match(wrapper[0], /\$\{[^}]*nodejs[^}]*\}\/bin\/node/, 'the wrapper must call the pinned Node.js');
match(wrapper[0], /\$out\/(?:libexec|share)\/lpkg\//, 'the wrapper must call files from the installed layout');
noMatch(wrapper[0], /\.\/|\bbootstrap\b|\bbuild\//, 'the installed script must not call the source tree at runtime');
match(derivation, /\binstallCheckPhase\s*=\s*''[\s\S]*?bash tests\/lpkg-installed\.sh "\$out"/,
  'the derivation must exercise the installed package via tests/lpkg-installed.sh');
for (const script of [...derivation.matchAll(/<<-?'?(\w+)'?\n([\s\S]*?)\n\1/g)].map(m => m[2])) {
  if (/\blpkg\b/.test(script)) {
    noMatch(script, /\bmake\b|\bcc\b|\bgcc\b/, 'installed lpkg script must not build from source at runtime');
  }
}

let dynamicChecks = 0;
if (dynamic) {
  // Isolate temporary files and never reach the network: only the local Nix cache is used.
  const temp = mkdtempSync(join(tmpdir(), 'lpkg-nix-'));
  try {
    const flags = ['--extra-experimental-features', 'nix-command flakes', '--offline'];
    const env = { ...process.env, TMPDIR: temp };
    const run = (cmd, args, options = {}) => {
      const result = spawnSync(cmd, args, {
        cwd: rootPath, env, encoding: 'utf8', timeout: 30 * 60 * 1000, ...options,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${cmd} ${args.join(' ')} failed\n${result.stdout}\n${result.stderr}`);
      return result.stdout.trim();
    };
    const nix = args => run('nix', [...flags, ...args]);

    const out = nix(['build', '--no-link', '--print-out-paths', '.#lpkg']);
    assert.match(out, /^\/nix\/store\//, 'nix build must print the lpkg store path');
    ++dynamicChecks;

    const expected = `lpkg ${readFileSync(new URL('bootstrap/lpkg/VERSION', root), 'utf8').trim()}`;
    assert.equal(nix(['run', '.#lpkg', '--', '--version']), expected, 'nix run .#lpkg -- --version mismatch');
    ++dynamicChecks;

    run('bash', ['tests/lpkg-installed.sh', out]);
    ++dynamicChecks;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

console.log(`nix-workflow: ${checks} static checks${dynamic ? ` and ${dynamicChecks} Nix checks` : ''} passed`);
