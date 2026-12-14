import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { formatData, parseData } from '../bootstrap/lpkg/data.mjs';

const lpkg = resolve(process.argv[2]);
const vm = resolve(process.argv[3]);
const root = resolve(import.meta.dirname, '..');
const stdlib = resolve(root, 'stdlib/stage1');
const buildDir = resolve(root, 'build');
let checks = 0;

function runProcess(exe, args, { cwd = root, input } = {}) {
  const result = spawnSync(exe, args, { cwd, input, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(result.error);
  return result;
}

function succeed(result, label) {
  assert.equal(result.status, 0, `${label}: expected exit 0, got ${result.status}\n${result.stderr}`);
  assert.equal(result.stderr.length, 0, `${label}: expected empty stderr\n${result.stderr}`);
  checks++;
  return result;
}

function lpkgCommand(pkg, args, input, label) {
  return succeed(
    runProcess(process.execPath, [lpkg, ...args], { cwd: pkg, input }),
    label ?? `lpkg ${args.join(' ')}`,
  );
}

function runViaLpkg(pkg, input, label) {
  return lpkgCommand(pkg, ['run'], input, label).stdout;
}

function runViaVm(artifact, input, label) {
  return succeed(runProcess(vm, ['run', artifact], { input }), label).stdout;
}

function checkBothModes(pkg, artifact, input, expected, label) {
  assert.deepEqual(runViaLpkg(pkg, input, `${label} (lpkg run)`), expected, `${label} (lpkg run)`);
  assert.deepEqual(runViaVm(artifact, input, `${label} (VM)`), expected, `${label} (VM)`);
}

// lpkg only accepts relative local dependencies, so point each copied
// package at the repo's stdlib/stage1 (an absolute path here) by rewriting
// it to a path relative to the copy; other local deps keep their target.
function rewriteDependencies(original, pkg) {
  const manifestPath = join(pkg, 'lpkg.l');
  const manifest = parseData(readFileSync(manifestPath));
  assert.ok(
    manifest && typeof manifest === 'object' && Array.isArray(manifest.dependencies),
    `${manifestPath}: expected a dependencies list`,
  );
  const toLocal = target => relative(pkg, target).split(sep).join('/') || '.';
  manifest.dependencies = manifest.dependencies.map(dep => {
    if (typeof dep !== 'string') return dep; // Git dependency records are unchanged.
    const mentionsStdlib = /(^|\/)stdlib\/stage1(\/|$)/.test(dep.replaceAll('\\', '/'));
    return toLocal(mentionsStdlib ? stdlib : resolve(original, dep));
  });
  writeFileSync(manifestPath, formatData(manifest));
  return manifest;
}

mkdirSync(buildDir, { recursive: true });
const work = mkdtempSync(resolve(buildDir, 'cli-examples.'));

try {
  for (const name of ['rot13', 'wc']) {
    const original = join(root, 'examples/cli', name);
    assert.ok(existsSync(join(original, 'lpkg.l')), `missing example package: ${original}`);
    const pkg = join(work, name);
    cpSync(original, pkg, {
      recursive: true,
      filter: source => {
        const path = relative(original, source);
        return path === '' || path !== 'target' && !path.startsWith(`target${sep}`);
      },
    });
    const manifest = rewriteDependencies(original, pkg);
    const artifact = join(pkg, 'target', `${manifest.name}.lbc`);

    lpkgCommand(pkg, ['lock'], undefined, `${name}: lpkg lock`);
    lpkgCommand(pkg, ['build'], undefined, `${name}: lpkg build`);
    assert.ok(existsSync(artifact), `${name}: missing built artifact ${artifact}`);

    if (name === 'rot13') {
      const built = readFileSync(artifact);
      rmSync(artifact);
      lpkgCommand(pkg, ['build', '--locked', '--offline'], undefined, 'rot13: locked offline rebuild');
      assert.deepEqual(readFileSync(artifact), built, 'rot13: locked offline rebuild changed artifact bytes');

      checkBothModes(pkg, artifact, Buffer.from('Hello, World! 123\n'), Buffer.from('Uryyb, Jbeyq! 123\n'), 'rot13 greeting');
      checkBothModes(pkg, artifact, Buffer.alloc(0), Buffer.alloc(0), 'rot13 empty');

      const allBytes = Buffer.from({ length: 256 }, (_, byte) => byte);
      assert.deepEqual(
        runViaLpkg(pkg, runViaLpkg(pkg, allBytes, 'rot13 all bytes first pass (lpkg run)'), 'rot13 all bytes second pass (lpkg run)'),
        allBytes,
        'rot13 twice (lpkg run)',
      );
      assert.deepEqual(
        runViaVm(artifact, runViaVm(artifact, allBytes, 'rot13 all bytes first pass (VM)'), 'rot13 all bytes second pass (VM)'),
        allBytes,
        'rot13 twice (VM)',
      );
    } else {
      checkBothModes(pkg, artifact, Buffer.from(''), Buffer.from('0 0 0\n'), 'wc empty');
      checkBothModes(pkg, artifact, Buffer.from('hello world\n'), Buffer.from('1 2 12\n'), 'wc one line');
      checkBothModes(pkg, artifact, Buffer.from('one\ttwo  three\n\nfour'), Buffer.from('2 4 20\n'), 'wc mixed whitespace');
    }
  }
  console.log(`cli-examples: ${checks} checks passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
