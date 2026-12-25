import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const vm = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/stage1-project.'));
const bootstrap = resolve(root, 'bootstrap/stage1');
const driver = resolve(work, 'driver.lbc');
const adapter = resolve(bootstrap, 'compile_project.mjs');
let commands = 0;
let projects = 0;

function run(bin, args, expected, options = {}) {
  const result = spawnSync(bin, args, { timeout: 30_000, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, expected, `${args.join(' ')}\n${result.stderr}`);
  commands++;
  return result;
}

run(vm, ['compile', resolve(bootstrap, 'project_main.l'), '--manifest', resolve(bootstrap, 'package.json'), '-o', driver], 0);

const ownRoots = [{ package: 'app', prefix: 'app', path: 'src' }];
function writeProject(tree, sources, roots, dependencies) {
  mkdirSync(tree, { recursive: true });
  const manifest = resolve(tree, 'package.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, package: 'app', module_roots: roots, dependencies }));
  for (const root of roots) mkdirSync(resolve(tree, root.path), { recursive: true });
  for (const [file, text] of Object.entries(sources)) {
    const path = resolve(tree, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${text}\n`);
  }
  return manifest;
}

// Compare the result or diagnostic class for equivalent programs. Rejections
// must occur at the same phase: compilation or execution of verified bytecode.
function pair(name, modules, {
  value = 42, error, trap, reference = error ?? trap, roots = ownRoots, dependencies = [],
  input, stdout = Buffer.alloc(0), stderr = Buffer.alloc(0),
} = {}) {
  projects++;
  const modern = {};
  const legacy = {};
  for (const [path, [header, newBody, oldBody]] of Object.entries(modules)) {
    modern[path] = `${header}\n${newBody}`;
    legacy[path] = `${header}\n${oldBody}`;
  }
  const stage1Folder = resolve(work, name, 'stage1');
  const stage0Folder = resolve(work, name, 'stage0');
  const manifest = writeProject(stage1Folder, modern, roots, dependencies);
  const legacyManifest = writeProject(stage0Folder, legacy, roots, dependencies);
  const stage1 = run(process.execPath, [adapter, '--vm', vm, '--driver', driver, '--manifest', manifest, 'app.main'], error ? 65 : 0);
  const status = trap ? 70 : value;
  const stage0 = run(vm, ['run', resolve(stage0Folder, 'src/main.l'), '--manifest', legacyManifest], error ? 65 : status, { input });
  if (error) {
    assert.equal(stage1.stdout.length, 0, name);
    assert.equal(stage0.stdout.length, 0, name);
    assert.match(stage1.stderr.toString(), error, name);
    assert.match(stage0.stderr.toString(), reference, name);
  } else {
    assert.equal(stage1.stderr.length, 0, name);
    assert.equal(stage1.stdout.subarray(0, 8).toString('hex'), '4c42430001000b00', name);
    const bytecode = resolve(stage1Folder, 'program.lbc');
    writeFileSync(bytecode, stage1.stdout);
    assert.equal(run(vm, ['check', bytecode], 0).stderr.length, 0, name);
    const result = run(vm, ['run', bytecode], status, { input });
    assert.deepEqual(result.stdout, stage0.stdout, name);
    if (trap) {
      assert.match(result.stderr.toString(), trap, name);
      assert.match(stage0.stderr.toString(), reference, name);
    } else {
      assert.deepEqual(result.stdout, stdout, name);
      assert.deepEqual(result.stderr, stderr, name);
      assert.deepEqual(stage0.stderr, stderr, name);
    }
  }
  return stage1.stdout;
}

const main = (imports, expr) => [`module app.main;\n${imports}`, `pub let main = fn(): int => ${expr};`, `int main(){return ${expr};}`];

function manifestParity() {
  const fixture = resolve(work, 'manifest-parity');
  const tree = resolve(fixture, 'project');
  const manifest = writeProject(tree, {
    'src/legacy.l': 'module app.legacy; import dep.legacy as d; int main(){return d::value();}',
    'src/main.l': 'module app.main; import dep.modern as d; pub let main = fn(): int => d::value();',
  }, ownRoots, []);
  const artifact = resolve(tree, 'program.lbc');
  const stage0 = ['run', resolve(tree, 'src/legacy.l'), '--manifest', manifest];
  const stage1 = [adapter, '--vm', vm, '--driver', driver, '--manifest', manifest, 'app.main'];
  const config = path => JSON.stringify({
    version: 1, package: 'app',
    module_roots: [...ownRoots, { package: 'dep', prefix: 'dep', path }],
    dependencies: [{ from: 'app', to: 'dep' }],
  });
  for (const [dir, value] of [
    ['project/inside-src', 41],
    ['outside-src', 42],
    ['external/direct-src', 43],
    ['through-src', 44],
    ['project/through-src', 45], // Decoy for lexical normalization before realpath.
  ]) {
    const target = resolve(fixture, dir);
    mkdirSync(target, { recursive: true });
    writeFileSync(resolve(target, 'legacy.l'), `module dep.legacy; pub int value(){return ${value};}`);
    writeFileSync(resolve(target, 'modern.l'), `module dep.modern; pub let value = fn(): int => ${value};`);
  }
  mkdirSync(resolve(tree, 'inner'));
  symlinkSync(resolve(fixture, 'external/direct-src'), resolve(tree, 'direct-link'));
  symlinkSync('.', resolve(tree, 'root-link'));

  function reject(text, status, diagnostic) {
    writeFileSync(manifest, text);
    for (const result of [run(vm, stage0, status), run(process.execPath, stage1, status)]) {
      assert.equal(result.stdout.length, 0);
      assert.match(result.stderr.toString(), diagnostic);
    }
    projects++;
  }

  const valid = config('inside-src');
  for (const [key, duplicate] of [
    ['"version":1', '"version":1,"version":1'],
    ['"path":"inside-src"', '"path":"inside-src","path":"inside-src"'],
    ['"to":"dep"', String.raw`"to":"dep","t\u006f":"dep"`],
  ]) {
    reject(valid.replace(key, duplicate), 65, /duplicate .* key/);
  }

  for (const [path, value] of [
    ['inner/../inside-src', 41],
    ['../outside-src', 42],
    ['direct-link', 43],
    ['root-link/../through-src', 44],
    [`${tree}/root-link/../through-src`, 44],
  ]) {
    writeFileSync(manifest, config(path));
    const legacy = run(vm, stage0, value);
    const compiled = run(process.execPath, stage1, 0);
    assert.equal(compiled.stderr.length, 0, path);
    writeFileSync(artifact, compiled.stdout);
    const modern = run(vm, ['run', artifact], value);
    assert.deepEqual(modern.stdout, legacy.stdout, path);
    assert.equal(modern.stderr.length, 0, path);
    assert.equal(legacy.stderr.length, 0, path);
    projects++;
  }
  reject(config('absent/../inside-src'), 74, /cannot canonicalize path/);
}
manifestParity();

const math = ['module app.math;',
  `pub let add = fn(x: int, y: int): int => sum(x, y);
let sum = fn(x: int, y: int): int => x + y;
pub let ready = fn(n: int): bool => n == 42;
let hidden = fn(): int => 42;
let main = fn(x: int): int => x;`,
  `pub int add(int x,int y){return sum(x,y);}
int sum(int x,int y){return x+y;}
pub bool ready(int n){return n==42;}
int hidden(){return 42;}
int main(int x){return x;}`,
];

pair('qualified-and-forward', {
  'src/main.l': main('import app /* trivia */ . math;', 'app :: math :: add(20, 22)'),
  'src/math.l': math,
});
pair('aliased-and-typed', {
  'src/main.l': ['module app.main;\nimport app.math as m;',
    'pub let main = fn(): int => if m::ready(m::add(20, 22)) then 42 else 0;',
    'int main(){if(m::ready(m::add(20,22))) return 42; return 0;}'],
  'src/math.l': math,
});
pair('selective-with-rename', {
  'src/main.l': main('import app.math::{add as sum,};', 'sum(20, 22)'),
  'src/math.l': math,
});
pair('module-local-recursion', {
  'src/main.l': main('import app.rec as r;', 'r::total(6) * 2'),
  'src/rec.l': ['module app.rec;',
    'pub let total = fn(n: int): int => if n == 0 then 0 else n + total(n - 1);',
    'pub int total(int n){if(n==0)return 0;return n+total(n-1);}'],
});

const common = ['module app.common;', 'pub let value = fn(): int => 20;', 'pub int value(){return 20;}'];
const left = ['module app.left; import app.common as c;',
  'pub let result = fn(): int => c::value();', 'pub int result(){return c::value();}'];
const right = ['module app.right; import app.common;',
  'pub let result = fn(): int => app::common::value() + 2;', 'pub int result(){return app::common::value()+2;}'];
for (const [name, imports] of [['diamond', 'import app.left as l; import app.right as r;'],
  ['diamond-reordered', 'import app.right as r; import app.left as l;']]) {
  pair(name, {
    'src/main.l': main(imports, 'l::result() + r::result()'),
    'src/left.l': left,
    'src/right.l': right,
    'src/common.l': common,
  });
}
pair('transitive-not-visible', {
  'src/main.l': main('import app.left;', 'app::common::value()'),
  'src/left.l': left,
  'src/common.l': common,
}, { error: /unknown binding/, reference: /unknown qualified name/ });
pair('qualified-only', {
  'src/main.l': main('import app.math;', 'add(20, 22)'),
  'src/math.l': math,
}, { error: /unknown binding/, reference: /unknown function/ });
pair('alias-hides-original-path', {
  'src/main.l': main('import app.math as m;', 'app::math::add(20, 22)'),
  'src/math.l': math,
}, { error: /unknown binding/, reference: /unknown qualified name/ });
pair('private-qualified', {
  'src/main.l': main('import app.math as m;', 'm::hidden()'),
  'src/math.l': math,
}, { error: /inaccessible symbol.*private/ });
pair('private-selective-even-unused', {
  'src/main.l': main('import app.math::{hidden};', '42'),
  'src/math.l': math,
}, { error: /inaccessible symbol/, reference: /selective import requires pub/ });
pair('wrong-arity', {
  'src/main.l': main('import app.math as m;', 'm::add(42)'),
  'src/math.l': math,
}, { error: /wrong number of arguments/, reference: /no matching function overload/ });
pair('wrong-argument-type', {
  'src/main.l': main('import app.math as m;', 'm::add(true, 42)'),
  'src/math.l': math,
}, { error: /type mismatch/, reference: /no matching function overload/ });
pair('alias-conflict', {
  'src/main.l': main('import app.left as a; import app.right as a;', '42'),
  'src/left.l': left,
  'src/right.l': right,
  'src/common.l': common,
}, { error: /conflicting import binding/, reference: /conflicting module aliases/ });
pair('unused-imported-body-checked', {
  'src/main.l': main('import app.math;', '42'),
  'src/math.l': ['module app.math;', 'let broken = fn(): int => true;', 'int broken(){return true;}'],
}, { error: /math\.l:2:[0-9]+: error: type mismatch/, reference: /math\.l:2:[0-9]+: error:/ });

pair('self-cycle', {
  'src/main.l': main('import app.main;', '42'),
}, { error: /module dependency cycle.*\n\s+app\.main -> app\.main/, reference: /module dependency cycle/i });
pair('two-module-cycle', {
  'src/main.l': main('import app.a;', 'app::a::value()'),
  'src/a.l': ['module app.a; import app.main;',
    'pub let value = fn(): int => app::main::main();', 'pub int value(){return app::main::main();}'],
}, { error: /module dependency cycle.*\n\s+app\.main -> app\.a -> app\.main/, reference: /module dependency cycle/i });
pair('long-cycle', {
  'src/main.l': main('import app.a;', '42'),
  'src/a.l': ['module app.a; import app.b;', '', ''],
  'src/b.l': ['module app.b; import app.c;', '', ''],
  'src/c.l': ['module app.c; import app.a;', '', ''],
}, { error: /c\.l:1:[0-9]+: error: module dependency cycle\n\s+app\.a -> app\.b -> app\.c -> app\.a/, reference: /module dependency cycle/i });

pair('missing-module', {
  'src/main.l': main('import app.missing;', '42'),
}, { error: /cannot resolve import/, reference: /not found|cannot resolve|cannot open/ });
pair('wrong-declaration', {
  'src/main.l': main('import app.math;', '42'),
  'src/math.l': ['module app.other;', '', ''],
}, { error: /math\.l:1:1: error: module declaration does not match/, reference: /does not match/ });
const withDependency = [...ownRoots, { package: 'lib', prefix: 'lib', path: 'dep' }];
const crossPackage = {
  'src/main.l': main('import lib.math as math;', 'math::answer()'),
  'dep/math.l': ['module lib.math;', 'pub let answer = fn(): int => 42;', 'pub int answer(){return 42;}'],
};
pair('registered-package', crossPackage, { roots: withDependency, dependencies: [{ from: 'app', to: 'lib' }] });
pair('missing-package-edge', crossPackage, { roots: withDependency, error: /missing package dependency/ });
pair('longest-root', crossPackage, {
  roots: [...withDependency, { package: 'app', prefix: '', path: 'unused' }],
  dependencies: [{ from: 'app', to: 'lib' }],
});
pair('ambiguous-root', crossPackage, {
  roots: [...withDependency, { package: 'app', prefix: 'lib', path: 'other' }],
  error: /ambiguous module resolution/,
});

const settings = ['module app.settings;',
  `pub let answer: int = base + hidden;
let hidden = 2;
let base: int = 40;
pub let enabled = answer == 42;
pub let twice = fn(n: int): int => n * 2;`,
  `pub const int answer = base + hidden;
const int hidden = 2;
const int base = 40;
pub const bool enabled = answer == 42;
pub int twice(int n){return n*2;}`,
];
pair('qualified-values-and-forward-references', {
  'src/main.l': [
    'module app.main; import app.settings;',
    'let answer = app::settings::answer; pub let main = fn(): int => if app::settings::enabled then answer else 0;',
    'const int answer = app::settings::answer; int main(){if(app::settings::enabled)return answer;return 0;}',
  ],
  'src/settings.l': settings,
});
pair('alias-values', {
  'src/main.l': main('import app.settings as cfg;', 'cfg::twice(cfg::answer / 2)'),
  'src/settings.l': settings,
});
pair('selective-values-and-functions', {
  'src/main.l': main('import app.settings::{answer as result, twice};', 'twice(result / 2)'),
  'src/settings.l': settings,
});
pair('lexical-and-module-shadowing', {
  'src/main.l': [
    'module app.main; import app.settings::{answer as n, twice};',
    `let n = 20;
let extra = fn(n: int): int => twice(n);
pub let main = fn(): int => n + (let n = 11; in extra(n));`,
    `const int n = 20;
int extra(int n){return twice(n);}
int main(){int x=n;{int n=11;return x+extra(n);}}`,
  ],
  'src/settings.l': settings,
});
pair('private-qualified-value', {
  'src/main.l': main('import app.settings as c;', 'c::hidden'),
  'src/settings.l': settings,
}, { error: /inaccessible symbol.*private/ });
pair('private-selective-value', {
  'src/main.l': main('import app.settings::{hidden};', '42'),
  'src/settings.l': settings,
}, { error: /inaccessible symbol/, reference: /selective import requires pub/ });
pair('transitive-value-not-visible', {
  'src/main.l': main('import app.config;', 'app::settings::answer'),
  'src/config.l': ['module app.config; import app.settings;',
    'pub let result = app::settings::answer;', 'pub const int result = app::settings::answer;'],
  'src/settings.l': settings,
}, { error: /unknown binding/, reference: /unknown qualified name/ });
pair('module-values-are-immutable', {
  'src/main.l': main('import app.settings as c;', 'c::answer = 1'),
  'src/settings.l': settings,
}, { error: /cannot assign to a module value/, reference: /const|mutable/ });
pair('module-values-are-not-callable', {
  'src/main.l': main('import app.settings as c;', 'c::answer()'),
  'src/settings.l': settings,
}, { error: /not callable/, reference: /unknown function|not callable/ });
pair('module-value-collides-with-function', {
  'src/main.l': [
    'module app.main;',
    'let x = fn(): int => 0; let x = 42; pub let main = fn(): int => 42;',
    'int x(){return 0;} const int x=42; int main(){return 42;}',
  ],
}, { error: /duplicate binding/, reference: /conflict|duplicate/ });
pair('value-annotation-mismatch-in-unused-dependency', {
  'src/main.l': main('import app.settings;', '42'),
  'src/settings.l': ['module app.settings;', 'let invalid: bool = 1;', 'const bool invalid=1;'],
}, { error: /settings\.l:2:[0-9]+: error: type mismatch/, reference: /settings\.l:2:[0-9]+: error:/ });
pair('constant-dependency-cycle', {
  'src/main.l': main('import app.settings;', '42'),
  'src/settings.l': ['module app.settings;',
    'let a: int = b; let b: int = c; let c: int = a;',
    'const int a=b; const int b=c; const int c=a;'],
}, { error: /settings\.l:2:[0-9]+: error: constant dependency cycle/ });
pair('short-circuit-constant-dependencies', {
  'src/main.l': [
    'module app.main;',
    'let ready: bool = true || ready; let no = false && (1 / 0 == 0); pub let main = fn(): int => if ready != no then 42 else 0;',
    'const bool ready=true||ready; const bool no=false&&(1/0==0); int main(){if(ready!=no)return 42;return 0;}',
  ],
});
pair('unselected-constant-reference-is-resolved', {
  'src/main.l': [
    'module app.main;',
    'let bad: bool = false && missing; pub let main = fn(): int => 42;',
    'const bool bad=false&&missing; int main(){return 42;}',
  ],
}, { error: /unknown binding/, reference: /unknown (?:name|local)/ });
pair('constant-integer-boundaries', {
  'src/main.l': [
    'module app.main;',
    `let min: int = -2147483648;
let max = 2147483647;
let correct = min - min == 0 && max * 1 == max && 0 * min == 0 && (-1073741824) * 2 == min
    && min / 2 == -1073741824 && min % 3 == -2 && (-2147483647) * -1 == max;
pub let main = fn(): int => if correct then 42 else 0;`,
    `const int min=-2147483648;
const int max=2147483647;
const bool correct=min-min==0 && max*1==max && 0*min==0 && (-1073741824)*2==min
    && min/2==-1073741824 && min%3==-2 && (-2147483647)*-1==max;
int main(){if(correct)return 42;return 0;}`,
  ],
});
for (const [name, expression, error] of [
  ['add-overflow', '2147483647 + 1', /integer overflow/],
  ['sub-overflow', '-2147483648 - 1', /integer overflow/],
  ['mul-overflow', '(-2147483648) * -1', /integer overflow/],
  ['neg-overflow', '-(-2147483648)', /integer overflow/],
  ['division-overflow', '(-2147483648) / -1', /integer overflow/],
  ['remainder-overflow', '(-2147483648) % -1', /integer overflow/],
  ['division-by-zero', '1 / 0', /division by zero/],
]) {
  pair(name, {
    'src/main.l': ['module app.main;',
      `let bad: int = ${expression}; pub let main = fn(): int => 42;`,
      `const int bad = ${expression}; int main(){return 42;}`],
  }, { error });
}

const octets = ['module app.octets;',
  `pub let initial: byte = byte(41);
pub let step: fn(byte): byte = fn(n: byte): byte => byte(int(n) + 1);
let hidden = byte(42);`,
  `pub const byte initial = byte(41);
pub byte step(byte n){return byte(int(n)+1);}
const byte hidden = byte(42);`,
];
pair('qualified-byte-imports', {
  'src/main.l': main('import app.octets as o;', 'int(o::step(o::initial))'),
  'src/octets.l': octets,
});
pair('selective-byte-imports', {
  'src/main.l': [
    'module app.main; import app.octets::{initial as seed, step};',
    `let target = byte(int(seed) + 1);
pub let main = fn(): int => let old: byte = seed; in if (old = step(old)) == target then int(old) else 0;`,
    `const byte target=byte(int(seed)+1);
int main(){byte old=seed;if((old=step(old))==target)return int(old);return 0;}`,
  ],
  'src/octets.l': octets,
});
pair('private-byte-import', {
  'src/main.l': main('import app.octets::{hidden};', 'int(hidden)'),
  'src/octets.l': octets,
}, { error: /inaccessible symbol/, reference: /selective import requires pub/ });
pair('wrong-byte-argument', {
  'src/main.l': main('import app.octets as o;', 'int(o::step(41))'),
  'src/octets.l': octets,
}, { error: /type mismatch/, reference: /no matching function overload/ });
pair('wrong-byte-result', {
  'src/main.l': main('import app.octets as o;', 'o::initial'),
  'src/octets.l': octets,
}, { error: /type mismatch/, reference: /expected int, got byte/ });
pair('byte-constant-and-runtime-boundaries', {
  'src/main.l': [
    'module app.main;',
    `let low = byte(0);
let high: byte = byte(255);
let highOk = int(high) == 255 && low != high;
let safe = true || byte(256) == low;
let copy = fn(input: int): byte => byte(input);
pub let main = fn(): int => if highOk == safe then
    (if copy(0) == low then int(copy(255)) - 213 else 0) else 0;`,
    `const byte low=byte(0);
const byte high=byte(255);
const bool highOk=int(high)==255 && low!=high;
const bool safe=true || byte(256)==low;
byte copy(int input){return byte(input);}
int main(){if(highOk==safe && copy(0)==low)return int(copy(255))-213;return 0;}`,
  ],
});
const byteRange = /byte conversion out of range \(0\.\.255\)/;
for (const value of [-2147483648, -1, 256, 2147483647]) {
  pair(`byte-constant-range-${value}`, {
    'src/main.l': main('import app.invalid;', '42'),
    'src/invalid.l': ['module app.invalid;',
      `let invalid: byte = byte(${value});`, `const byte invalid = byte(${value});`],
  }, { error: /invalid constant expression: byte conversion out of range/ });
  pair(`byte-runtime-range-${value}`, {
    'src/main.l': [
      'module app.main;',
      `let narrow = fn(n: int): byte => byte(n); pub let main = fn(): int => int(narrow(${value}));`,
      `byte narrow(int n){return byte(n);} int main(){return int(narrow(${value}));}`,
    ],
  }, { trap: byteRange });
}
pair('byte-runtime-branch-not-taken', {
  'src/main.l': [
    'module app.main;',
    'pub let main = fn(): int => int(if true then byte(42) else byte(256));',
    'int main(){if(true)return int(byte(42));return int(byte(256));}',
  ],
});
for (const [name, expression, expected] of [
  ['bool-narrowing', 'int(byte(true))', /expected int, got bool/],
  ['redundant-narrowing', 'int(byte(byte(42)))', /expected int, got byte/],
  ['redundant-widening', 'int(42)', /expected byte, got int/],
  ['byte-arithmetic', 'int(byte(20) + byte(22))', /expected int, got byte/],
  ['byte-ordering', 'byte(1) < byte(2)', /expected int, got byte/],
]) {
  pair(name, { 'src/main.l': main('', expression) }, { error: /type mismatch/, reference: expected });
}

const greeting = ['module app.greeting;',
  String.raw`pub let text: string = "\x2a\0\xff";
let hidden = "";
pub let choose: fn(string): string = fn(user: string): string => if user == hidden then text else user;`,
  String.raw`pub const string text = "\x2a\0\xff";
const string hidden = "";
pub string choose(string user){if(user==hidden)return text;return user;}`,
];
const stringArtifact = pair('string-import-pooling', {
  'src/main.l': [
    'module app.main; import app.greeting as g;',
    String.raw`let same = "*\x00\xFF";
let count: int = g::text.length;
let first: byte = g::text[0];
let matched: bool = g::text == same;
pub let main = fn(): int => let s: string = g::choose(""); in
    if (if matched then s == same else false) then int(first) + s.length - count else 0;`,
    String.raw`const string same="*\x00\xFF";
const int count=g::text.length;
const byte first=g::text[0];
const bool matched=g::text==same;
int main(){string s=g::choose("");if(matched && s==same)return int(first)+s.length-count;return 0;}`,
  ],
  'src/greeting.l': greeting,
});
assert.equal(stringArtifact.readUInt32LE(28), 2, 'escaped duplicates across modules must share a pool entry');
assert.deepEqual(stringArtifact.subarray(32, 43), Buffer.from('030000002a00ff00000000', 'hex'));
pair('string-selective-imports', {
  'src/main.l': main('import app.greeting::{text as seed, choose};', 'int(choose(seed)[0])'),
  'src/greeting.l': greeting,
});
pair('private-string-qualification', {
  'src/main.l': main('import app.greeting as g;', 'g::hidden.length'),
  'src/greeting.l': greeting,
}, { error: /inaccessible symbol.*private/ });
pair('private-string-selection', {
  'src/main.l': main('import app.greeting::{hidden};', '42'),
  'src/greeting.l': greeting,
}, { error: /inaccessible symbol/, reference: /selective import requires pub/ });
pair('string-equality-after-nul', {
  'src/main.l': [
    'module app.main;',
    String.raw`let diff = "A\0A" != "A\0B";
let different = fn(a: string, b: string): bool => a != b;
pub let main = fn(): int => if (if diff then different("A\0A", "A\0B") else false) then 42 else 0;`,
    String.raw`const bool diff="A\0A" != "A\0B";
bool different(string a,string b){return a!=b;}
int main(){if(diff && different("A\0A","A\0B"))return 42;return 0;}`,
  ],
});
pair('string-index-evaluates-receiver-first', {
  'src/main.l': [
    'module app.main;',
    'pub let main = fn(): int => let s: string = "*"; in int(s[(s = "!").length - 1]);',
    'int main(){string s="*";return int(s[(s="!").length-1]);}',
  ],
});
pair('string-constant-skips-unselected-index', {
  'src/main.l': [
    'module app.main;',
    'let ok = true || ""[0] == byte(0); pub let main = fn(): int => if ok then 42 else 0;',
    'const bool ok=true || ""[0]==byte(0); int main(){if(ok)return 42;return 0;}',
  ],
});
const poolModules = Object.fromEntries(['a', 'b'].map(name => [
  `src/${name}.l`,
  [`module app.${name};`,
    Array.from({ length: 512 }, (_, i) => `let s${i} = "${name}${i}";`).join('\n'),
    Array.from({ length: 512 }, (_, i) => `const string s${i} = "${name}${i}";`).join('\n')],
]));
const largePool = pair('literal-pool-entry-limit', {
  'src/main.l': main('import app.a; import app.b;', '"a42".length + 39'),
  ...poolModules,
});
assert.equal(largePool.readUInt32LE(28), 1024, 'duplicates can reuse a full pool');
pair('literal-pool-entry-limit-exceeded', {
  'src/main.l': main('import app.a; import app.b;', '"another".length'),
  ...poolModules,
}, { error: /compiler string pool limit exceeded/, reference: /too many distinct strings/ });

for (const [name, expression] of [
  ['negative', '"A"[-1]'],
  ['past-end', '"A"[1]'],
  ['empty', '""[0]'],
]) {
  pair(`string-constant-index-${name}`, {
    'src/main.l': [
      'module app.main;',
      `let invalid: byte = ${expression}; pub let main = fn(): int => 42;`,
      `const byte invalid=${expression}; int main(){return 42;}`,
    ],
  }, { error: /invalid constant expression: string index out of bounds/ });
  pair(`string-runtime-index-${name}`, {
    'src/main.l': main('', `int(${expression})`),
  }, { trap: /string index out of bounds/ });
}
for (const [name, expression, error, reference = error] of [
  ['wrong-string-index-type', 'int("A"[byte(0)])', /type mismatch/, /expected int, got byte/],
  ['unknown-string-property', '"abc".size', /string has only a length property/],
  ['string-concatenation-rejected', '("a" + "b").length', /type mismatch/, /expected int, got string/],
  ['invalid-string-escape', String.raw`"\q".length`, /invalid source/, /unsupported string escape/],
]) {
  pair(name, { 'src/main.l': main('', expression) }, { error, reference });
}

const ioDependencies = [{ from: 'app', to: 'stdlib' }];
const ioProject = {
  roots: [...ownRoots, { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib') }],
  dependencies: ioDependencies,
};
const stdout = Buffer.from([0, 42, 0, 255]);
const stderr = Buffer.from('warn\0x');
pair('stream-routing', {
  'src/main.l': [
    'module app.main; import std.io;',
    String.raw`let emit: fn(bool, string): void = fn(to_error: bool, text: string): void =>
    if to_error then std::io::write_error(text) else std::io::write_string(text);
pub let main = fn(): int =>
    let _ = std::io::write_byte(byte(0)); _ = emit(false, "*\0\xff"); _ = emit(true, "warn\0x"); in 42;`,
    String.raw`void emit(bool to_error,string text){if(to_error)std::io::write_error(text);else std::io::write_string(text);}
int main(){std::io::write_byte(byte(0));emit(false,"*\0\xff");emit(true,"warn\0x");return 42;}`,
  ],
}, { ...ioProject, stdout, stderr });
pair('stream-string-output', {
  'src/main.l': [
    'module app.main; import std.io as io;',
    String.raw`pub let main = fn(): int => let _ = io::write_string("*\0\xff"); in 42;`,
    String.raw`int main(){io::write_string("*\0\xff");return 42;}`,
  ],
}, { ...ioProject, stdout: Buffer.from([42, 0, 255]) });

const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
pair('stream-all-bytes', {
  'src/main.l': [
    'module app.main; import std.io::{read_byte as read, write_byte as write}; import app.copy as copy;',
    `pub let main = fn(): int =>
    let _ = copy::pairs(128); first = read(); next = read(); in
    if first == -1 then (if next == -1 then 42 else 0) else 0;`,
    'int main(){copy::pairs(128);int first=read();int next=read();if(first==-1 && next==-1)return 42;return 0;}',
  ],
  'src/copy.l': [
    'module app.copy; import std.io as io;',
    `pub let pairs = fn(n: int): void =>
    if n == 0 then io::write_string("") else
    let _ = io::write_byte(byte(io::read_byte())); _ = io::write_byte(byte(io::read_byte())); in pairs(n - 1);`,
    'pub void pairs(int n){for(int i=0;i<n;i++){io::write_byte(byte(io::read_byte()));io::write_byte(byte(io::read_byte()));}io::write_string("");}',
  ],
}, { ...ioProject, input: bytes, stdout: bytes });
const echoInput = Buffer.concat(Array.from({ length: 16 }, () => bytes));
pair('stream-loop-until-eof', {
  'src/main.l': [
    'module app.main; import std.io as io; import app.message as message;',
    `pub let main = fn(): int => do {
    io::write_error(message::get());
    var next = io::read_byte();
    while next != -1: do {
        io::write_byte(byte(next));
        next = io::read_byte();
    }
    if (io::read_byte() != -1) return 1;
    return 42;
};`,
    `int main(){io::write_error(message::get());int next=io::read_byte();
while(next!=-1){io::write_byte(byte(next));next=io::read_byte();}
if(io::read_byte()!=-1)return 1;return 42;}`,
  ],
  'src/message.l': [
    'module app.message;',
    String.raw`let text = "binary\0echo"; pub let get = fn(): string => text;`,
    String.raw`const string text="binary\0echo"; pub string get(){return text;}`,
  ],
}, { ...ioProject, input: echoInput, stdout: echoInput, stderr: Buffer.from('binary\0echo') });
pair('stream-eof', {
  'src/main.l': [
    'module app.main; import std.io as io;',
    'pub let main = fn(): int => if io::read_byte() == -1 then 42 else 0;',
    'int main(){if(io::read_byte()==-1)return 42;return 0;}',
  ],
}, ioProject);

function assertStreamFailure(name, redirection, diagnostic, output = Buffer.alloc(0)) {
  const tree = resolve(work, name);
  const stage0 = ['run', resolve(tree, 'stage0/src/main.l'), '--manifest', resolve(tree, 'stage0/package.json')];
  const stage1 = ['run', resolve(tree, 'stage1/program.lbc')];
  for (const args of [stage0, stage1]) {
    const result = run('sh', ['-c', `exec "$@" ${redirection}`, 'stream-check', vm, ...args], 70);
    assert.deepEqual(result.stdout, output);
    if (diagnostic) assert.match(result.stderr.toString(), diagnostic);
    else assert.equal(result.stderr.length, 0);
  }
}
assertStreamFailure('stream-routing', '1>&-', /output write failure/);
assertStreamFailure('stream-string-output', '1>&-', /output write failure/);
assertStreamFailure('stream-routing', '2>&-', null, stdout);
assertStreamFailure('stream-eof', '0<&-', /input read failure/);
if (existsSync('/dev/full')) assertStreamFailure('stream-routing', '>/dev/full', /output write failure/);

for (const [name, expr, oldBody, error, reference] of [
  ['write-byte-requires-byte', 'let _ = io::write_byte(42); in 42', 'io::write_byte(42);return 42;',
    /type mismatch/, /no matching function overload/],
  ['write-string-requires-string', 'let _ = io::write_string(byte(0)); in 42', 'io::write_string(byte(0));return 42;',
    /type mismatch/, /no matching function overload/],
  ['read-byte-arity', 'io::read_byte(0)', 'return io::read_byte(0);', /wrong number of arguments/, /no matching function overload/],
  ['write-returns-void', 'io::write_string("x")', 'return io::write_string("x");', /type mismatch/, /expected int, got void/],
  ['void-has-no-local-value', 'let saved = io::write_error("x"); in 42', 'auto saved=io::write_error("x");return 42;',
    /void initializer requires/, /void/],
  ['discard-is-not-a-variable', 'let _ = io::write_byte(byte(0)); in _', 'io::write_byte(byte(0));return _;',
    /unknown binding/, /unknown local variable/],
]) {
  pair(name, {
    'src/main.l': ['module app.main; import std.io as io;',
      `pub let main = fn(): int => ${expr};`, `int main(){${oldBody}}`],
  }, { ...ioProject, error, reference });
}
pair('stream-read-is-not-constant', {
  'src/main.l': [
    'module app.main; import std.io as io;',
    'let c = io::read_byte(); pub let main = fn(): int => 42;',
    'const int c=io::read_byte();int main(){return 42;}',
  ],
}, { ...ioProject, error: /unsupported form in a constant initializer/, reference: /not a constant expression/ });
pair('stream-import-is-not-implicit', {
  'src/main.l': main('', 'std::io::read_byte()'),
}, { ...ioProject, error: /unknown binding/, reference: /unknown qualified name/ });
// General host externs lower through the same wrapper + trailer in both
// compilers; the plain CLI binds no hosts, so a called extern traps 70 in
// both runners while an uncalled one still emits its trailer entry.
pair('extern-outside-std-io', {
  'src/main.l': [
    'module app.main;',
    'pub extern int host_add(int a, int b); pub let main = fn(): int => host_add(20, 22);',
    'pub extern int host_add(int a,int b); int main(){return host_add(20,22);}',
  ],
}, { trap: /unbound host function/ });
pair('extern-outside-std-io-uncalled', {
  'src/main.l': [
    'module app.main;',
    'pub extern int host_add(int a, int b); pub let main = fn(): int => 42;',
    'pub extern int host_add(int a,int b); int main(){return 42;}',
  ],
});
pair('extern-must-be-public', {
  'src/main.l': [
    'module app.main;',
    'extern int host_add(int a, int b); pub let main = fn(): int => host_add(20, 22);',
    'extern int host_add(int a,int b); int main(){return host_add(20,22);}',
  ],
}, { error: /extern requires a supported public std\.io signature/, reference: /extern declarations must be public/ });
for (const declaration of ['extern int read_byte();', 'pub extern string read_byte();',
  'pub extern void write_byte(int value);', 'pub extern void write_string(string a, string b);',
  'pub extern void unsupported(string value);']) {
  const error = /extern requires a supported public std.io signature/;
  pair(`invalid-extern-${declaration.replaceAll(/[^a-z]+/gi, '-')}`, {
    'src/main.l': main('import std.io;', '42'),
    'dep/io.l': ['module std.io;', declaration, declaration],
  }, {
    roots: [...ownRoots, { package: 'stdlib', prefix: 'std', path: 'dep' }],
    dependencies: ioDependencies, error, reference: /extern declarations must be public|unsupported std.io intrinsic declaration/,
  });
}
// Stage1 host trailer names for std.* modules must match the Stage0 linked
// name (stdlib::std::fs::fs_exists) the CLI bindings register, not a leaf
// or module-only name, or a bound host call would trap as unbound.
{
  projects++;
  const fsExtern = 'module std.fs;\npub extern int fs_exists(string path);';
  const fsRoots = [...ownRoots, { package: 'stdlib', prefix: 'std', path: 'dep' }];
  const qualifierStage1 = resolve(work, 'extern-std-fs-qualifier', 'stage1');
  const qualifierStage0 = resolve(work, 'extern-std-fs-qualifier', 'stage0');
  const qualifierStage1Manifest = writeProject(qualifierStage1, {
    'src/main.l': 'module app.main;\nimport std.fs as fs;\npub let main = fn(): int => fs::fs_exists("x");',
    'dep/fs.l': fsExtern,
  }, fsRoots, ioDependencies);
  const qualifierStage0Manifest = writeProject(qualifierStage0, {
    'src/main.l': 'module app.main;\nimport std.fs as fs;\nint main(){return fs::fs_exists("x");}',
    'dep/fs.l': fsExtern,
  }, fsRoots, ioDependencies);
  const trailerLine = (inspect) => inspect.stdout.toString().split('\n').find((line) => line.startsWith('host h0 '));
  const stage1Compiled = run(process.execPath, [adapter, '--vm', vm, '--driver', driver, '--manifest', qualifierStage1Manifest, 'app.main'], 0);
  assert.equal(stage1Compiled.stderr.length, 0, 'extern-std-fs-qualifier stage1 compile');
  const stage1Artifact = resolve(qualifierStage1, 'program.lbc');
  writeFileSync(stage1Artifact, stage1Compiled.stdout);
  const stage1Inspect = run(vm, ['inspect', stage1Artifact], 0);
  assert.equal(stage1Inspect.stderr.length, 0, 'extern-std-fs-qualifier stage1 inspect');
  const stage1Trailer = trailerLine(stage1Inspect);
  assert.equal(stage1Trailer, 'host h0 stdlib::std::fs::fs_exists -> int (1 parameters)', 'extern-std-fs-qualifier stage1 trailer');
  const stage0Artifact = resolve(qualifierStage0, 'program.lbc');
  const stage0Compiled = run(vm, ['compile', resolve(qualifierStage0, 'src/main.l'), '--manifest', qualifierStage0Manifest, '-o', stage0Artifact], 0);
  assert.equal(stage0Compiled.stderr.length, 0, 'extern-std-fs-qualifier stage0 compile');
  const stage0Inspect = run(vm, ['inspect', stage0Artifact], 0);
  assert.equal(stage0Inspect.stderr.length, 0, 'extern-std-fs-qualifier stage0 inspect');
  assert.equal(trailerLine(stage0Inspect), stage1Trailer, 'extern-std-fs-qualifier trailer mismatch');
}

function control(name, modern, legacy, options) {
  return pair(name, {
    'src/main.l': ['module app.main;', `pub let main = fn(): int => do {${modern}};`, `int main(){${legacy}}`],
  }, options);
}
control('while-continue-rechecks-condition',
  `var n: int = 0; var total = 0;
while (n < 10): do {
    n = n + 1;
    if (n == 2) continue;
    if (n == 5) break;
    total = total + n;
}
return total + 34;`,
  `int n=0;int total=0;while(n<10){n=n+1;if(n==2)continue;if(n==5)break;total=total+n;}return total+34;`);
control('range-bounds-once-before-binding',
  `var i = 0; var sum = 0;
for i in (i = i + 1)..(i = i + 3): do { sum = sum + i; }
if (i == 4) return sum + 36;
return 0;`,
  `int i=0;int sum=0;int start=(i=i+1);int end=(i=i+3);
for(int i=start;i<end;i=i+1){sum=sum+i;}if(i==4)return sum+36;return 0;`);
control('range-end-unaffected-by-local-mutation',
  'var end=6;var sum=0;for i in 0..end: do {end=0;sum=sum+7;}return sum;',
  'int end=6;int upper=end;int sum=0;for(int i=0;i<upper;i++){end=0;sum=sum+7;}return sum;');
control('nested-break-continue-and-shadowing',
  `var i = 40; var score = 0; var rounds = 0;
while rounds < 2: do {
    rounds = rounds + 1;
    for i in 0..5: do {
        if (i == 1) continue;
        if (i == 3) break;
        { var sample = i; score = score + sample; }
    }
}
return i + score - 2;`,
  `int i=40;int score=0;int rounds=0;while(rounds<2){rounds=rounds+1;
for(int i=0;i<5;i++){if(i==1)continue;if(i==3)break;{int sample=i;score=score+sample;}}}return i+score-2;`);
control('range-continue-is-only-incoming-step-edge',
  'for i in 0..3: do {if (i == 2) return 42; else continue;} return 0;',
  'for(int i=0;i<3;i++){if(i==2)return 42;else continue;}return 0;');
control('range-empty-reversed-and-int-max',
  `var n = 0; for i in 5..2: do { return 0; } for i in 0..0: do {return 1;}
for i in 2147483646..2147483647: do {n=n+1;}
for i in -3..-1: do {n=n+1;} return n+39;`,
  `int n=0;for(int i=5;i<2;i++)return 0;for(int i=0;i<0;i++)return 1;
for(int i=2147483646;i<2147483647;i++){n=n+1;}
for(int i=-3;i< -1;i++){n=n+1;}return n+39;`);
control('mutable-induction-local',
  'var n=0;for i in 0..4: do {n=n+21;i=i+1;}return n;',
  'int n=0;for(int i=0;i<4;i++){n=n+21;i=i+1;}return n;');
control('range-increment-overflow',
  'for i in 0..1: do {i=2147483647;continue;}return 42;',
  'for(int i=0;i<1;i++){i=2147483647;continue;}return 42;', { trap: /integer overflow/ });
for (const [name, modern, legacy, error, reference] of [
  ['break-outside-loop', 'break;return 42;', 'break;return 42;', /outside a loop/, /break.*(loop|switch)/],
  ['continue-outside-loop', 'continue;return 42;', 'continue;return 42;', /outside a loop/, /continue.*loop/],
  ['while-condition-type', 'while 1: do {} return 42;', 'while(1){}return 42;', /type mismatch/, /expected bool, got int/],
  ['range-upper-bound-type', 'for i in 0..false: do {} return 42;', 'int upper=false;for(int i=0;i<upper;i++){}return 42;',
    /type mismatch/, /expected int, got bool/],
  ['range-variable-out-of-scope', 'for i in 0..2: do {} return i;', 'for(int i=0;i<2;i++){}return i;',
    /unknown binding/, /unknown local variable/],
  ['loop-local-out-of-scope', 'while false: do {var a=42;} return a;', 'while(false){int a=42;}return a;',
    /unknown binding/, /unknown local variable/],
  ['var-same-block-duplicate', 'var a=1;var a=42;return a;', 'int a=1;int a=42;return a;',
    /duplicate binding/, /duplicate local/],
  ['do-body-missing-return', 'if (true) return 42;', 'if(true)return 42;',
    /fall through/, /return/],
]) {
  control(name, modern, legacy, { error, reference });
}

const echoArtifact = resolve(work, 'echo-example.lbc');
const echo = run(process.execPath, [adapter, '--vm', vm, '--driver', driver,
  '--manifest', resolve(root, 'examples/new_project/package.json'), 'app.echo'], 0);
assert.equal(echo.stderr.length, 0);
writeFileSync(echoArtifact, echo.stdout);
run(vm, ['check', echoArtifact], 0);
const echoRun = run(vm, ['run', echoArtifact], 0, { input: echoInput });
assert.deepEqual(echoRun.stdout, echoInput);
assert.equal(echoRun.stderr.toString(), 'Hello from L\n');

const points = ['module app.points;',
  `pub type Point = { x: int; y: int; label: string; };
pub let build = fn(x: int): Point => Point { label = "P"; y = 22; x = x; };
pub let total = fn(p: Point): int => p.x + p.y;`,
  `pub struct Point {int x;int y;string label;};
pub Point build(int x){return Point{x,22,"P"};}
pub int total(Point p){return p.x+p.y;}`,
];
const recordArtifact = pair('public-record-signatures', {
  'src/points.l': points,
  'src/main.l': [
    'module app.main; import app.points as points;',
    `let tune = fn(p: points::Point): points::Point =>
    points::Point { label = p.label; x = p.x + 1; y = p.y; };
pub let main = fn(): int =>
    let p: points::Point = tune(points::build(19)); in
    if p.label == "P" then points::total(p) else 0;`,
    `points::Point tune(points::Point p){return points::Point{p.x+1,p.y,p.label};}
int main(){points::Point p=tune(points::build(19));if(p.label=="P")return points::total(p);return 0;}`,
  ],
});
assert.equal(recordArtifact.readUInt32LE(20), 1);
assert.equal(recordArtifact.readUInt32LE(28), 1);
pair('selective-renamed-record-type', {
  'src/points.l': points,
  'src/main.l': [
    'module app.main; import app.points::{Point as Pair, total};',
    'pub let main = fn(): int => total(Pair {label = ""; y = 22; x = 20;});',
    'int main(){return total(Pair{20,22,""});}',
  ],
});

const aliasTypes = ['module app.types;',
  `pub type Count = Internal;
pub type Flag = bool;
pub type Octet = byte;
pub type Text = string;
pub let add: fn(Count, int): Count = fn(a: Internal, b: int): int => a + b;
type Internal = int;`,
  `pub using Count=Internal;
pub using Flag=bool;
pub using Octet=byte;
pub using Text=string;
pub int add(Internal a,int b){return a+b;}
using Internal=int;`,
];
pair('transparent-scalar-alias-imports', {
  'src/types.l': aliasTypes,
  'src/main.l': [
    'module app.main; import app.types::{Count as Number, Flag as Ready, Octet, Text, add};',
    `let base: Number = 20;
type Packet = { count: Number; ready: Ready; text: Label; code: Octet; };
type Label = Text;
pub let main = fn(): Number => do {
    var count: Number = base;
    count = add(count, 20);
    return let sample: Packet = Packet { count = count; ready = true; text = "ok"; code = byte(2); }; in
        if sample.ready then (if sample.text == "ok" then sample.count + int(sample.code) else 0) else 0;
};`,
    `const Number base=20;
using Label=Text;
struct Packet{Number count;Ready ready;Label text;Octet code;};
Number main(){
    Number count=base;count=add(count,20);
    Packet sample=Packet{count,true,"ok",byte(2)};
    if(sample.ready && sample.text=="ok")return sample.count+int(sample.code);return 0;
}`,
  ],
});
pair('private-qualified-alias-target', {
  'src/types.l': aliasTypes,
  'src/main.l': [
    'module app.main; import app.types as t;',
    'type Number = t::Internal; pub let main = fn(): int => 42;',
    'using Number=t::Internal; int main(){return 42;}',
  ],
}, { error: /inaccessible symbol.*private/, reference: /inaccessible symbol/ });
pair('private-selective-renamed-alias', {
  'src/types.l': aliasTypes,
  'src/main.l': main('import app.types::{Internal as Number};', '42'),
}, { error: /inaccessible symbol.*private/, reference: /selective import requires pub/ });
pair('type-alias-cycle-in-unused-dependency', {
  'src/main.l': main('import app.types;', '42'),
  'src/types.l': ['module app.types;',
    'type A = B; type B = C; type C = A;',
    'using A=B; using B=C; using C=A;'],
}, { error: /types\.l:2:\d+: error: type alias dependency cycle detected/, reference: /type alias dependency cycle/ });

// Stage 0 models the imported alias with a selective rename of the nominal record.
const aliasRecordArtifact = pair('transparent-nominal-alias-imports', {
  'src/points.l': [points[0], `pub type View = Point;\n${points[1]}`, points[2]],
  'src/views.l': [
    'module app.views; import app.points as p;',
    `pub type View = Local;
type Local = p::View;
pub let as_view = fn(point: View): Local => point;`,
    'pub p::Point as_view(p::Point point){return point;}',
  ],
  'src/main.l': [
    'module app.main; import app.views as v;',
    `import app.points::{View as Imported, total};
pub let main = fn(): int => do {
    var value: v::View = Imported { x = 18; y = 22; label = "P"; };
    value.x = value.x + 1;
    return let copy: Imported = v::as_view(value); in
        total(v::View { x = copy.x + 1; y = copy.y; label = copy.label; });
};`,
    `import app.points::{Point as Imported, total};
int main(){
    Imported value=Imported{18,22,"P"};value.x=value.x+1;
    Imported copy=v::as_view(value);
    return total(Imported{copy.x+1,copy.y,copy.label});
}`,
  ],
});
assert.equal(aliasRecordArtifact.readUInt32LE(20), 1, 'record aliases must not allocate nominal IDs');

pair('mutating-an-imported-record-copy', {
  'src/points.l': points,
  'src/main.l': [
    'module app.main; import app.points as points;',
    `let update = fn(p: points::Point): points::Point => do {
    var copy: points::Point = p;
    copy.x = 20;
    copy.label = "updated";
    return copy;
};
pub let main = fn(): int => do {
    var original = points::build(0);
    var changed = update(original);
    if (original.x != 0) return 1;
    if (original.label != "P") return 2;
    if (changed.label != "updated") return 3;
    return points::total(changed);
};`,
    `points::Point update(points::Point p){
    points::Point copy=p;copy.x=20;copy.label="updated";return copy;
}
int main(){
    points::Point original=points::build(0);points::Point changed=update(original);
    if(original.x!=0)return 1;if(original.label!="P")return 2;if(changed.label!="updated")return 3;
    return points::total(changed);
}`,
  ],
});
pair('constructor-source-order', {
  'src/main.l': [
    'module app.main;',
    `type Point = {x:int; y:int;};
let identity = fn(x: int): int => x;
pub let main = fn(): int => do {
    var n = 0;
    return let p = Point {y = identity(n = n + 2); x = identity(n = n + 1);}; in p.x * 10 + p.y + 10;
};`,
    `struct Point{int x;int y;};
int identity(int x){return x;}
int main(){int n=0;int y=identity(n=n+2);int x=identity(n=n+1);Point p=Point{x,y};return p.x*10+p.y+10;}`,
  ],
});
pair('nominal-layout-not-structural', {
  'src/main.l': [
    'module app.main;',
    `type A = {x:int;}; type B = {x:int;};
let get = fn(a:A):int => a.x;
pub let main = fn(): int => get(B {x=42;});`,
    `struct A{int x;}; struct B{int x;};
int get(A a){return a.x;} int main(){return get(B{42});}`,
  ],
}, { error: /type mismatch/, reference: /no matching function overload/ });
pair('distinct-records-from-different-modules', {
  'src/points.l': points,
  'src/other.l': ['module app.other;', points[1], points[2]],
  'src/main.l': main('import app.points as a; import app.other as b;', 'a::total(b::build(20))'),
}, { error: /type mismatch/, reference: /no matching function overload/ });
pair('private-record-selective-import', {
  'src/main.l': main('import app.points::{Hidden};', '42'),
  'src/points.l': ['module app.points;', 'type Hidden = {x:int;};', 'struct Hidden{int x;};'],
}, { error: /inaccessible symbol/, reference: /selective import requires pub/ });
pair('public-signature-cannot-expose-private-record', {
  'src/main.l': main('import app.points;', '42'),
  'src/points.l': [
    'module app.points;',
    'type Hidden = {x:int;}; pub let make = fn(): Hidden => Hidden {x=42;};',
    'struct Hidden{int x;}; pub Hidden make(){return Hidden{42};}',
  ],
}, { error: /public signature exposes a private record type/, reference: /private|public/ });
const fields = Array.from({ length: 64 }, (_, i) => `f${i}`);
pair('maximum-scalar-record-fields', {
  'src/main.l': [
    'module app.main;',
    `type Wide = {${fields.map(f => `${f}:int;`).join('')}};
pub let main = fn(): int => Wide {${fields.map(f => `${f}=42;`).reverse().join('')}}.f63;`,
    `struct Wide{${fields.map(f => `int ${f};`).join('')}};
int main(){return Wide{${fields.map(() => '42').join(',')}}.f63;}`,
  ],
});

pair('record-local-shadowing-and-restoration', {
  'src/main.l': [
    'module app.main;',
    `type Point = { x: int; };
pub let main = fn(): int => do {
    var total = 0;
    { var Point = 2; total = Point; }
    return let p: Point = Point { x = 40; }; in p.x + total;
};`,
    `struct Point{int x;};
int main(){int total=0;{int Point=2;total=Point;}Point p=Point{40};return p.x+total;}`,
  ],
});
pair('record-annotation-shadowed-by-local', {
  'src/main.l': [
    'module app.main;',
    `type Point = { x: int; };
pub let main = fn(): int => let saved = Point { x = 42; }; Point = 0; copy: Point = saved; in copy.x;`,
    `struct Point{int x;}; int main(){Point saved=Point{42};int Point=0;Point copy=saved;return copy.x;}`,
  ],
}, { error: /expected a nominal record type/, reference: /local binding is not callable or a namespace/ });
pair('record-annotation-shadowed-by-parameter', {
  'src/main.l': [
    'module app.main;',
    `type Point = { x: int; };
let take = fn(Point: int, p: Point): int => p.x;
pub let main = fn(): int => take(0, Point { x = 42; });`,
    `struct Point{int x;}; int take(int Point,Point p){return p.x;}int main(){return take(0,Point{42});}`,
  ],
}, { error: /expected a nominal record type/, reference: /local binding is not callable or a namespace/ });
pair('qualified-record-annotation-shadowed-by-local', {
  'src/points.l': points,
  'src/main.l': [
    'module app.main; import app.points as points;',
    `pub let main = fn(): int => let saved = points::build(20); points = 0; copy: points::Point = saved; in copy.x;`,
    `int main(){points::Point saved=points::build(20);int points=0;points::Point copy=saved;return copy.x;}`,
  ],
}, { error: /expected a nominal record type/, reference: /local binding is not callable or a namespace/ });
pair('private-record-qualified-import', {
  'src/main.l': [
    'module app.main; import app.points as points;',
    'pub let main = fn(): int => points::Hidden { x = 42; }.x;',
    'int main(){return points::Hidden{42}.x;}',
  ],
  'src/points.l': ['module app.points;', 'type Hidden = {x:int;};', 'struct Hidden{int x;};'],
}, { error: /inaccessible symbol/, reference: /inaccessible symbol/ });
pair('record-copy-across-calls', {
  'src/main.l': [
    'module app.main;',
    `type Packet = { code: byte; label: string; valid: bool; number: int; };
let copy = fn(p: Packet): Packet => p;
let update = fn(p: Packet): Packet => Packet { number = p.number + 20; code = p.code; valid = p.valid; label = p.label; };
pub let main = fn(): int => do {
    return let original = Packet { label = "tag"; code = byte(2); number = 20; valid = true; };
        saved: Packet = copy(original); updated: Packet = update(saved);
    in if original.number != 20 then 1 else if saved.number != 20 then 2
        else if updated.label != "tag" then 3 else if !updated.valid then 4
        else if saved.code != byte(2) then 5 else updated.number + int(updated.code);
};`,
    `struct Packet{byte code;string label;bool valid;int number;};
Packet copy(Packet p){return p;}
Packet update(Packet p){p.number=p.number+20;return p;}
int main(){
Packet original=Packet{byte(2),"tag",true,20};
Packet saved=copy(original);Packet updated=update(saved);
if(original.number!=20)return 1;if(saved.number!=20)return 2;
if(updated.label!="tag")return 3;if(!updated.valid)return 4;if(saved.code!=byte(2))return 5;
return updated.number+int(updated.code);}`,
  ],
});
for (const [order, imports] of [
  ['left-first', 'import app.left as l; import app.right as r;'],
  ['right-first', 'import app.right as r; import app.left as l;'],
]) {
  pair(`record-import-order-${order}`, {
    'src/main.l': main(imports, 'l::get(l::make()) + r::get(r::make())'),
    'src/left.l': [
      'module app.left;',
      'pub type Tag = { x: int; }; pub let make = fn(): Tag => Tag {x=22;}; pub let get = fn(t: Tag): int => t.x;',
      'pub struct Tag{int x;};pub Tag make(){return Tag{22};}pub int get(Tag t){return t.x;}',
    ],
    'src/right.l': [
      'module app.right;',
      'pub type Tag = { text: string; x: int; }; pub let make = fn(): Tag => Tag {x=17; text="tag";}; pub let get = fn(t: Tag): int => t.x+t.text.length;',
      'pub struct Tag{string text;int x;};pub Tag make(){return Tag{"tag",17};}pub int get(Tag t){return t.x+t.text.length;}',
    ],
  });
}

pair('tasks-spawn-join', {
  'src/main.l': [
    'module app.main;',
    'let work = fn(n: int): int => do { yield; return n + 2; };\npub let main = fn(): int => do { var t = spawn work(40); return join work(t); };',
    'int work(int n){yield;return n+2;}int main(){int t=spawn work(40);return join work(t);}',
  ],
});

pair('tasks-deadlock', {
  'src/main.l': [
    'module app.main;',
    'let ping = fn(): int => do { join pong(2); return 0; };\nlet pong = fn(): int => do { join ping(1); return 0; };\npub let main = fn(): int => do { var a = spawn ping(); var b = spawn pong(); return join ping(a); };',
    'int ping(){join pong(2);return 0;}int pong(){join ping(1);return 0;}int main(){int a=spawn ping();int b=spawn pong();return join ping(a);}',
  ],
}, { trap: /deadlock: all remaining tasks are blocked/ });

function executableProject(name, manifest, entry, stdout = '') {
  const compiled = run(process.execPath, [adapter, '--vm', vm, '--driver', driver, '--manifest', manifest, entry], 0);
  assert.equal(compiled.stderr.length, 0, name);
  const bytecode = resolve(work, `${name}.lbc`);
  writeFileSync(bytecode, compiled.stdout);
  assert.equal(run(vm, ['check', bytecode], 0).stderr.length, 0, name);
  const result = run(vm, ['run', bytecode], 0);
  assert.deepEqual(result.stdout, Buffer.from(stdout), name);
  assert.equal(result.stderr.length, 0, name);
}

const stdlibManifest = writeProject(resolve(work, 'stdlib'), {
  'src/main.l': `module app.main;
import std.math as math;
pub let main = fn(): int =>
    if math::min(2147483647, -2147483648) != -2147483648 then 1
    else if math::max(-2147483648, 2147483647) != 2147483647 then 2
    else if math::sign(-2147483648) != -1 then 3
    else if math::sign(0) != 0 then 4
    else if math::sign(2147483647) != 1 then 5
    else if math::clamp(-2147483648, 10, -10) != -10 then 6
    else if math::clamp(2147483647, 10, -10) != 10 then 7
    else if math::clamp(0, -10, 10) != 0 then 8
    else if math::clamp(0, 3, 3) != 3 then 9
    else 0;`,
  'src/text.l': String.raw`module app.text;
import std.ascii as ascii;
import std.strings as strings;

let digits = "0123456789";
let upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
let lower = "abcdefghijklmnopqrstuvwxyz";
let spaces = " \t\n\x0b\x0c\r";

pub let test_ascii = fn(): int => do {
    for i in 0..256: do {
        var value = byte(i);
        var upper_at = offset(upper, value);
        var lower_at = offset(lower, value);
        var digit = offset(digits, value) >= 0;
        var alpha = if upper_at >= 0 then true else lower_at >= 0;
        var alnum = if alpha then true else digit;
        var expected_lower = if upper_at >= 0 then lower[upper_at] else value;
        var expected_upper = if lower_at >= 0 then upper[lower_at] else value;
        if (ascii::is_digit(value) != digit) return 1;
        if (ascii::is_alpha(value) != alpha) return 2;
        if (ascii::is_alnum(value) != alnum) return 3;
        if (ascii::is_space(value) != (offset(spaces, value) >= 0)) return 4;
        if (ascii::to_lower(value) != expected_lower) return 5;
        if (ascii::to_upper(value) != expected_upper) return 6;
    }
    return 0;
};

let offset = fn(members: string, value: byte): int => do {
    for i in 0..members.length: do {
        if (members[i] == value) return i;
    }
    return -1;
};

pub let test_strings = fn(): int => do {
    var payload = "\xC3\xA9\0\x80\xFF";
    if (!strings::starts_with("", "")) return 7;
    if (strings::starts_with("", "x")) return 8;
    if (!strings::ends_with("abc", "")) return 9;
    if (strings::ends_with("abc", "xabc")) return 10;
    if (!strings::starts_with(payload, "\xC3\xA9\0")) return 11;
    if (!strings::ends_with(payload, "\0\x80\xFF")) return 12;
    if (strings::index_of(payload, "\xFF") != 4) return 13;
    if (strings::index_of("abxabcabc", "abc") != 3) return 14;
    if (strings::index_of("abx", "aba") != -1) return 15;
    if (strings::index_of("ab", "abc") != -1) return 16;
    if (strings::index_of("abc", "") != 0) return 17;
    if (strings::contains(payload, "\0\x81")) return 18;
    if (!strings::contains(payload, "\0\x80")) return 19;
    if (strings::index_of("abca", "abba") != -1) return 20;
    return 0;
};`,
  'src/libraries.l': `module app.libraries;
import app.text as text;
import std.fmt as fmt;
import std.io as io;
import std.math as math;

pub let main = fn(): int => do {
    var ascii_status = text::test_ascii();
    if (ascii_status != 0) return ascii_status;
    var string_status = text::test_strings();
    if (string_status != 0) return string_status;
    fmt::write_int(0);
    io::write_byte(byte(124));
    fmt::write_int(1200);
    fmt::write_int_line(-42);
    fmt::write_int_line(-2147483648);
    fmt::write_int_line(2147483647);
    fmt::write_int_line(math::clamp(12, 1, 8));
    return 0;
};`,
}, [...ownRoots, { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib/stage1') }],
[{ from: 'app', to: 'stdlib' }]);

executableProject('stdlib-math', stdlibManifest, 'app.main');
executableProject('stdlib-together', stdlibManifest, 'app.libraries', '0|1200-42\n-2147483648\n2147483647\n8\n');
const exampleManifest = resolve(root, 'examples/new_project/package.json');
executableProject('config', exampleManifest, 'app.config_demo');
executableProject('cooperative', exampleManifest, 'app.cooperative', 'ABABA');

// Text standard library under Stage 1: std.ascii, std.strings and std.fmt are
// exercised from the Stage 1 root with the same expectations as tests/stdlib.
// The Stage 1 compiler has a fixed instruction budget per project, so the
// checks are split over small modules and the fmt output is a separate entry.
const textAscii = String.raw`module app.text_ascii;
import std.ascii as ascii;

let digits = "0123456789";
let lowercase = "abcdefghijklmnopqrstuvwxyz";
let uppercase = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
let whitespace = " \t\n\x0b\x0c\r";
let printable = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_\x60abcdefghijklmnopqrstuvwxyz{|}~";
let graphics = "!\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_\x60abcdefghijklmnopqrstuvwxyz{|}~";
let controls = "\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b\x0c\x0d\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f\x7f";
let hexadecimal = "0123456789abcdefABCDEF";

// Compares two bools, since bool equality is outside the executable slice.
let differs = fn(a: bool, b: bool): bool => if a then !b else b;

let offset = fn(members: string, value: byte): int => do {
    for i in 0..members.length: do {
        if (members[i] == value) return i;
    }
    return -1;
};

// Lowercase a..f follow the digits; uppercase A..F repeat the values 10..15.
let digit_of = fn(hex_at: int): int =>
    if hex_at < 0 then -1 else if hex_at < 16 then hex_at else hex_at - 6;

pub let test_ascii = fn(): int => do {
    if (printable.length != 95) return 15;
    if (graphics.length != 94) return 15;
    if (controls.length != 33) return 15;
    if (hexadecimal.length != 22) return 15;
    for i in 0..256: do {
        var value = byte(i);
        var lower_at = offset(lowercase, value);
        var upper_at = offset(uppercase, value);
        var digit = offset(digits, value) >= 0;
        var alpha = if upper_at >= 0 then true else lower_at >= 0;
        var alnum = if alpha then true else digit;

        if (differs(ascii::is_digit(value), digit)) return 1;
        if (differs(ascii::is_alpha(value), alpha)) return 2;
        if (differs(ascii::is_alnum(value), alnum)) return 3;
        if (differs(ascii::is_space(value), offset(whitespace, value) >= 0)) return 4;

        var expected_lower = if upper_at >= 0 then lowercase[upper_at] else value;
        var expected_upper = if lower_at >= 0 then uppercase[lower_at] else value;
        if (ascii::to_lower(value) != expected_lower) return 5;
        if (ascii::to_lower(expected_lower) != expected_lower) return 5;
        if (ascii::to_upper(value) != expected_upper) return 6;
        if (ascii::to_upper(expected_upper) != expected_upper) return 6;

        if (differs(ascii::is_upper(value), upper_at >= 0)) return 7;
        if (differs(ascii::is_lower(value), lower_at >= 0)) return 7;

        var print = offset(printable, value) >= 0;
        var graph = offset(graphics, value) >= 0;
        if (differs(ascii::is_print(value), print)) return 8;
        if (differs(ascii::is_graph(value), graph)) return 9;

        // No byte is both printable and a control byte; bytes from 128 on are neither.
        var control = offset(controls, value) >= 0;
        if (differs(ascii::is_punct(value), if graph then !alnum else false)) return 10;
        if (differs(ascii::is_control(value), control)) return 11;
        if (print) {
            if (control) return 15;
        }
        if (i >= 128) {
            if (print) return 15;
            if (control) return 15;
        }

        var hex_at = offset(hexadecimal, value);
        if (differs(ascii::is_hex_digit(value), hex_at >= 0)) return 12;
        if (ascii::digit_value(value) != digit_of(hex_at)) return 13;
        if (hex_at >= 0) {
            if (!alnum) return 14;
        }
    }
    // Spot checks independent of the tables.
    if (differs(ascii::is_punct(byte(33)), true)) return 14;
    if (differs(ascii::is_punct(byte(32)), false)) return 14;
    if (differs(ascii::is_print(byte(32)), true)) return 14;
    if (differs(ascii::is_punct(byte(126)), true)) return 14;
    if (differs(ascii::is_punct(byte(127)), false)) return 14;
    if (differs(ascii::is_control(byte(127)), true)) return 14;
    if (differs(ascii::is_control(byte(32)), false)) return 14;
    if (differs(ascii::is_control(byte(0)), true)) return 14;
    if (differs(ascii::is_control(byte(128)), false)) return 14;
    return 0;
};`;

const textStrings = String.raw`module app.text_strings;
import std.strings as strings;

pub let test_strings = fn(): int => do {
    var payload = "\xC3\xA9\0\x80\xFF";
    // The existing search still treats an empty pattern as a match at 0.
    if (strings::index_of("abc", "") != 0) return 1;
    if (strings::index_of("ab", "abc") != -1) return 2;

    // Ordering is by unsigned byte value; a shorter prefix sorts first.
    if (strings::compare("", "") != 0) return 6;
    if (strings::compare("abc", "abc") != 0) return 6;
    if (strings::compare("\0", "\0") != 0) return 6;
    if (strings::compare("", "a") != -1) return 6;
    if (strings::compare("a", "") != 1) return 6;
    if (strings::compare("ab", "abc") != -1) return 6;
    if (strings::compare("abc", "ab") != 1) return 6;
    if (strings::compare("abc", "abd") != -1) return 6;
    if (strings::compare("abd", "abc") != 1) return 6;
    if (strings::compare("ab\0", "ab") != 1) return 6;
    if (strings::compare("ab\0c", "ab\0d") != -1) return 6;
    // NUL sorts first and high bytes sort after ASCII, by unsigned value.
    if (strings::compare("\0", "\x01") != -1) return 7;
    if (strings::compare("a\0b", "a\x01b") != -1) return 7;
    if (strings::compare("\x7f", "\x80") != -1) return 7;
    if (strings::compare("\xFF", "a") != 1) return 7;
    if (strings::compare("\x80\x7f", "\x7f\xFF") != 1) return 7;
    if (strings::compare("a\xFF", "a") != 1) return 7;

    // Single-byte search and its reverse over empty, single, NUL and high-byte texts.
    if (strings::index_of_byte("", byte(0)) != -1) return 8;
    if (strings::index_of_byte("a", byte(97)) != 0) return 8;
    if (strings::index_of_byte("a", byte(98)) != -1) return 8;
    if (strings::index_of_byte("abcabc", byte(98)) != 1) return 8;
    if (strings::index_of_byte(payload, byte(0)) != 2) return 8;
    if (strings::index_of_byte(payload, byte(195)) != 0) return 8;
    if (strings::index_of_byte(payload, byte(255)) != 4) return 8;
    if (strings::last_index_of_byte("", byte(97)) != -1) return 9;
    if (strings::last_index_of_byte("a", byte(0)) != -1) return 9;
    if (strings::last_index_of_byte("abcabc", byte(98)) != 4) return 9;
    if (strings::last_index_of_byte("aaa", byte(97)) != 2) return 9;
    if (strings::last_index_of_byte("\0\0", byte(0)) != 1) return 9;
    if (strings::last_index_of_byte(payload, byte(128)) != 3) return 9;
    if (strings::last_index_of_byte(payload, byte(255)) != 4) return 9;

    // Last occurrence with repeated and overlapping candidates; too-long needles.
    if (strings::last_index_of("abcabc", "abc") != 3) return 10;
    if (strings::last_index_of("abcabc", "bc") != 4) return 10;
    if (strings::last_index_of("aaaa", "aa") != 2) return 10;
    if (strings::last_index_of("aaaa", "aab") != -1) return 10;
    if (strings::last_index_of("xababab", "aba") != 3) return 10;
    if (strings::last_index_of("abab", "ab") != 2) return 10;
    if (strings::last_index_of("abc", "abcd") != -1) return 10;
    if (strings::last_index_of("", "a") != -1) return 10;
    // An empty needle matches at the text length.
    if (strings::last_index_of("abc", "") != 3) return 11;
    if (strings::last_index_of("", "") != 0) return 11;
    if (strings::last_index_of("a", "") != 1) return 11;
    if (strings::last_index_of("a\0b\0c", "\0") != 3) return 11;
    if (strings::last_index_of(payload, "\0\x80\xFF") != 2) return 11;

    // Byte counts.
    if (strings::count_byte("", byte(97)) != 0) return 12;
    if (strings::count_byte("a", byte(0)) != 0) return 12;
    if (strings::count_byte("aaa", byte(97)) != 3) return 12;
    if (strings::count_byte("abcabc", byte(98)) != 2) return 12;
    if (strings::count_byte("\0\0", byte(0)) != 2) return 12;
    if (strings::count_byte(payload, byte(255)) != 1) return 12;

    // Non-overlapping counts scan from the left; an empty needle counts zero.
    if (strings::count("aaaa", "aa") != 2) return 13;
    if (strings::count("aaaaa", "aa") != 2) return 13;
    if (strings::count("aaaa", "aaa") != 1) return 13;
    if (strings::count("aaaa", "aaaaa") != 0) return 13;
    if (strings::count("aaaa", "aaaa") != 1) return 13;
    if (strings::count("abc", "") != 0) return 13;
    if (strings::count("", "") != 0) return 13;
    if (strings::count("", "a") != 0) return 13;
    if (strings::count("xababab", "aba") != 1) return 13;
    if (strings::count("ababab", "ab") != 3) return 13;
    if (strings::count("\0\0\0", "\0\0") != 1) return 13;
    if (strings::count(payload, "\x80") != 1) return 13;
    return 0;
};`;

// Each fmt statement in app.fmt_output with the output expected from a
// JavaScript model of the same formatting rules.
const fmtSteps = [];
const bar = 'io::write_byte(byte(124));';
const step = (statement, output) => fmtSteps.push([statement, output]);
const padded = (value, width) => String(value).padStart(width, ' ');
const hexByte = (value) => value.toString(16).padStart(2, '0');
const hexInt = (value) => (value >>> 0).toString(16).padStart(8, '0');
step('fmt::write_int(0); io::write_byte(byte(124)); fmt::write_int(1200); fmt::write_int_line(-42); fmt::write_int_line(-2147483648); fmt::write_int_line(2147483647); fmt::write_int_line(7);',
  '0|1200-42\n-2147483648\n2147483647\n7\n');
for (const value of [0, 9, 10, 15, 16, 171, 255]) step(`fmt::write_hex_byte(byte(${value})); ${bar}`, `${hexByte(value)}|`);
step('io::write_byte(byte(10));', '\n');
for (const value of [0, 10, 255]) step(`fmt::write_hex_byte_line(byte(${value}));`, `${hexByte(value)}\n`);
for (const value of [0, 10, 255, 305419896, 2147483647, -1, -16, -255, -65536, -65537, -2147483647, -2147483648]) {
  step(`fmt::write_hex_int_line(${value});`, `${hexInt(value)}\n`);
}
step(`fmt::write_hex_int(-2147483648); ${bar} fmt::write_hex_int(2147483647); io::write_byte(byte(10));`, `${hexInt(-2147483648)}|${hexInt(2147483647)}\n`);
for (const [value, width] of [[0, 0], [0, 1], [0, 3], [0, -1], [7, 4], [-7, 1], [-7, 2], [-7, 3], [-7, 5]]) {
  step(`fmt::write_int_padded(${value}, ${width}); ${bar}`, `${padded(value, width)}|`);
}
step('io::write_byte(byte(10));', '\n');
for (const [value, width] of [[10, 2], [10, 3], [-10, 3], [-10, 4], [1200, 8], [1200, 4], [1200, -3], [-1, -2147483648]]) {
  step(`fmt::write_int_padded(${value}, ${width}); ${bar}`, `${padded(value, width)}|`);
}
step('io::write_byte(byte(10));', '\n');
for (const [value, width] of [[2147483647, 10], [2147483647, 12], [2147483647, 9], [-2147483648, 11], [-2147483648, 14], [-2147483648, 10]]) {
  step(`fmt::write_int_padded(${value}, ${width}); ${bar}`, `${padded(value, width)}|`);
}
step('io::write_byte(byte(10));', '\n');

const textStdlibManifest = writeProject(resolve(work, 'text-stdlib'), {
  'src/text_ascii.l': textAscii,
  'src/text_strings.l': textStrings,
  'src/main.l': `module app.main;
import app.text_ascii as text_ascii;
import app.text_strings as text_strings;

pub let main = fn(): int => do {
    var status = text_ascii::test_ascii();
    if (status != 0) return status;
    status = text_strings::test_strings();
    if (status != 0) return status;
    return 0;
};`,
  'src/fmt_output.l': `module app.fmt_output;
import std.fmt as fmt;
import std.io as io;

pub let main = fn(): int => do {
    ${fmtSteps.map(([statement]) => statement).join('\n    ')}
    return 0;
};`,
}, [...ownRoots, { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib/stage1') }],
[{ from: 'app', to: 'stdlib' }]);

executableProject('stdlib-text', textStdlibManifest, 'app.main');
executableProject('stdlib-text-fmt', textStdlibManifest, 'app.fmt_output', fmtSteps.map(([, output]) => output).join(''));

console.log(`stage1 project: ${projects} projects compared against Stage 0, 4 standalone projects, ${commands} commands passed`);
