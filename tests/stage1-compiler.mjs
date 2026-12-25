import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/stage1-compiler.'));
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({ version: 1, package: 'tests', module_roots: [
  { package: 'tests', prefix: 'tests', path: work },
  { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
  { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib') },
], dependencies: [{ from: 'tests', to: 'l_compiler' }, { from: 'l_compiler', to: 'stdlib' }] }));

let commands = 0;
function command(status, args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}`);
  assert.equal(result.stdout, '');
  ++commands;
  return result;
}
function emit(variant, source) {
  const result = spawnSync(compiler, [...variant], { input: source, maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(result.error);
  ++commands;
  return result;
}

const driver = resolve(root, 'bootstrap/stage1/compiler_main.l');
const driverOutput = resolve(work, 'driver.lbc');
const driverManifest = resolve(root, 'bootstrap/stage1/package.json');
command(0, ['compile', driver, '--manifest', driverManifest, '-o', driverOutput]);
const variants = [
  ['run', driver, '--manifest', driverManifest],
  ['run', driverOutput],
];

const file = (...declarations) => `module app.main;\n${declarations.join('\n')}\n`;
const main = body => `pub let main = fn(): int => ${body};`;
const program = body => file(main(body));
const pointType = 'type P = {x:int;};';
const helpers = Array.from({ length: 256 }, (_, i) => `let helper${i} = fn(): int => 42;`);
const entryError = 'expected pub let main with no parameters and int result';
const unsupported = 'unsupported form in the executable slice';
const readonlyRecord = 'cannot assign to a read-only record binding; use var';
const expectedTypeName = 'expected a (?:nominal record type|type name)';
const privateRecordExposure = 'public signature exposes a private record type';
const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const allEscapes = Array.from(allBytes, octet => `\\x${octet.toString(16).padStart(2, '0')}`).join('');
const accepted = [
  ['arithmetic', '6 * 7', 42],
  ['operators', '(40 + 2) * 1 - 0 / 1 + 0', 42],
  ['remainder', '84 % 42', 0],
  ['unary', '-(-42)', 42],
  ['not', 'if !false then 42 else 0', 42],
  ['comparison', 'if 6 * 7 == 42 then 42 else 0', 42],
  ['literal condition', 'if true then 42 else 0', 42],
  ['literal else', 'if false then 0 else 42', 42],
  ['comparison condition', 'if 1 < 2 then 42 else 0', 42],
  ['let binding', 'let x = 40; in x + 2', 42],
  ['annotated let binding', 'let x: int = 42; in x', 42],
  ['nested let', 'let x = 20; in let y = 22; in x + y', 42],
  ['let assignment', 'let x = 40; in x = 42', 42],
  ['let shadowing', 'let x = 1; in let x = 42; in x', 42],
  ['bool binding', 'if let flag = 6 < 7; in flag then 42 else 0', 42],
  ['bool conditional result', 'if (if true then true else false) then 42 else 0', 42],
  ['int minimum', 'if -2147483648 < -2147483647 then 42 else 0', 42],
].map(([name, body, result]) => [name, program(body), result]);
accepted.push(
  ['hash line comment', file('# the answer\n', main('42 # trailing comment\n')), 42],
  ['zero arguments', file('let answer = fn(): int => 42;', main('answer()')), 42],
  ['typed nested calls', file(
    'let select: fn(bool, int, int): int = fn(flag: bool, yes: int, no: int): int => if flag then yes else no;',
    main('select(same(42, 42), add(40, add(1, 1)), 0)'),
    'let same = fn(a: int, b: int): bool => a == b;',
    'pub let add = fn(x: int, y: int): int => x + y;',
  ), 42],
  ['left to right arguments', file(
    main('let n = 0; in combine(n = n + 4, n = n - 2)'),
    'let combine = fn(a: int, b: int): int => 10 * a + b;',
  ), 42],
  ['local shadow then restore', file(
    main('(let answer = 2; in answer) + answer()'),
    'let answer = fn(): int => 40;',
  ), 42],
  ['parameter shadow and assignment', file(
    main('adjust(20) + value()'),
    'let adjust = fn(value: int): int => value = value + 2;',
    'let value = fn(): int => 20;',
  ), 42],
  ['recursion', file(
    main('sum(6) * 2'),
    'let sum = fn(n: int): int => if n == 0 then 0 else n + sum(n - 1);',
  ), 42],
  ['mutual recursion', file(
    'let even = fn(n: int): bool => if n == 0 then true else odd(n - 1);',
    'let odd = fn(n: int): bool => if n == 0 then false else even(n - 1);',
    main('if odd(3) then 42 else 0'),
  ), 42],
  ['conditional skips call', file(main('if true then 42 else trap()'), 'let trap = fn(): int => 1 / 0;'), 42],
  ['folded module value', file(main('answer'), 'let answer: int = base + 2;', 'let base = 40;'), 42],
  ['forward scalar type alias', file(
    'let answer: Count = let n: Count = 40; in n + 2;',
    'pub let main = fn(): Count => answer;',
    'type Count = int;',
  ), 42],
  ['pure let in initializer', file(
    'let base = 40;',
    'let answer = let base: int = 2; copy = external; in copy + base;',
    'let external = base;',
    main('answer'),
  ), 42],
  ['constant conditional skips evaluation', file(
    'let ready: bool = if true then true else ready;',
    'let answer = if ready then 42 else 1 / 0;',
    main('answer'),
  ), 42],
  ['byte folding and conversion', file(
    'pub let start: byte = if true then byte(41) else byte(-1);',
    'let increment: fn(byte): byte = fn(n: byte): byte => byte(int(n) + 1);',
    main('let result: byte = increment(start); in int(result)'),
  ), 42],
  ['string literal pool and calls', file(
    String.raw`let text: string = "\x2a\0\xff";`,
    String.raw`let same = "*\x00\xFF";`,
    'let empty = "";',
    'let read: fn(string): string = fn(s: string): string => if s == empty then text else s;',
    main('let t: string = read(text); in if t == same then int(t[t.length - 3]) else 0'),
  ), 42],
  ['string operations in constants', file(
    String.raw`let payload = "\r\n\t\\\"\0\x80";`,
    String.raw`let valid = payload.length == 7 && payload[6] == byte(128) && payload[5] == byte(0);`,
    'let answer = if valid then 42 else int(payload[99]);',
    main('answer'),
  ), 42],
  ['string preserves every byte', file(
    `let payload = "${allEscapes}";`,
    main('if payload.length == 256 then int(payload[42]) else 0'),
  ), 42],
  ['both if arms return', file('pub let main = fn(): int => do { if (true) {return 42;} else {return 0;} };'), 42],
  ['dead loop tail discarded', file(
    'pub let main = fn(): int => do { for i in 0..1: do { break; var dead = 1 / 0; continue; } return 42; };',
  ), 42],
  ['void block returns', file(
    'let noop = fn(): void => do { var x = 1; x = x + 1; };',
    'let explicit = fn(): void => do {noop(); return;};',
    'pub let main = fn(): int => do {explicit(); return 42;};',
  ), 42],
  ['nominal records before and after declarations', file(
    'let total: fn(Point): int = fn(p: Point): int => p.x + p.y;',
    main('let p: Point = if true then shift(Point { y = 22; x = 19; }) else Point { x = 0; y = 0; }; in total(p)'),
    'type Point = { x: int; y: int; };',
    'let shift = fn(p: Point): Point => Point { x = p.x + 1; y = p.y; };',
  ), 42],
  ['private alias preserves nominal record identity', file(
    'type Handle = Forward;',
    'let exchange: fn(Handle): P = fn(p: P): Handle => p;',
    main(`do {
      var saved: Handle = P { x = 20; };
      saved = Handle { x = saved.x + 22; };
      return let copy: P = exchange(saved); in copy.x;
    }`),
    'type Forward = P;',
    pointType,
  ), 42],
  ['mutable record assignment results and copy isolation', file(
    pointType,
    main(`do {
      var source = P { x = 20; };
      var target: P = P { x = 0; };
      var saved = (target = source);
      var value = (target.x = saved.x + 2);
      if (source.x != 20) return 1;
      if (saved.x != 20) return 2;
      if (target.x != 22) return 3;
      return source.x + value;
    }`),
  ), 42],
  ['mutable record scope and scalar field types', file(
    'type P = {ready:bool; code:byte;};',
    main(`do {
      var p = P { ready = false; code = byte(0); };
      {
        var p = P { ready = false; code = byte(0); };
        p.ready = true;
        if (!p.ready) return 2;
      }
      if (p.ready) return 1;
      for i in 41..43: do {
        p.code = byte(i);
      }
      return int(p.code);
    }`),
  ), 42],
  ['function table full', file(...helpers.slice(0, 255), main('helper254()')), 42],
  ['wide signature', file(main('42'),
    `let wide = fn(${Array.from({ length: 1019 }, (_, i) => `a${i}: int`).join(',')}): int => a1018;`,
  ), 42],
  ['general host extern declared but uncalled', file(
    'pub extern int host_add(int x, int y);',
    main('42'),
  ), 42],
);
accepted.push(
  ['task spawn and join', file('let work = fn(x: int): int => x + 2;', main('join work(spawn work(40))')), 42],
  ['task spawn with binding', file('let work = fn(x: int): int => x + 2;', 'pub let main = fn(): int => do { var t = spawn work(40); return join work(t); };'), 42],
  ['task yield alone', file(main('do { yield; return 42; }')), 42],
  ['task void join', file('let quiet = fn(): void => do { yield; };', 'pub let main = fn(): int => do { var t = spawn quiet(); join quiet(t); return 42; };'), 42],
  ['task nested spawn', file('let inner = fn(x: int): int => x * 2;', 'let outer = fn(x: int): int => do { var t = spawn inner(x); return join inner(t) + 1; };', main('join outer(spawn outer(20)) + 1')), 42],
);

const rejected = [
  ['entry parameter', 'fn(x: int): int => x', entryError],
  ['entry bool result', 'fn(): bool => true', entryError],
  ['entry byte result', 'fn(): byte => byte(42)', entryError],
  ['entry string result', 'fn(): string => "text"', entryError],
  ['missing do block', 'fn(): int => do return 42', 'invalid source'],
  ['record expression', 'fn(): int => {x=42;}.x', unsupported],
  ['list expression', 'fn(): int => [42][0]', unsupported],
  ['unknown callee', 'fn(): int => missing()', 'unknown binding'],
  ['unknown name', 'fn(): int => missing', 'unknown binding'],
  ['type mismatch', 'fn(): int => true + 1', 'type mismatch'],
  ['unary plus type', 'fn(): int => if +true then 42 else 0', 'type mismatch'],
  ['ordering type', 'fn(): int => if false < true then 42 else 0', 'type mismatch'],
  ['positive overflow', 'fn(): int => 2147483648', 'type mismatch'],
  ['wrong return type', 'fn(): int => if true then true else false', 'type mismatch'],
  ['conditional type mismatch', 'fn(): int => if true then 42 else false', 'type mismatch'],
  ['named annotation', 'fn(): int => let x: pkg::Item = 42; in x', unsupported],
  ['list annotation', 'fn(): int => let x: [int] = [42]; in 42', unsupported],
  ['qualified call', 'fn(): int => pkg::helper()', unsupported],
  ['computed call', 'fn(): int => (fn(): int => 42)()', unsupported],
].map(([name, value, error]) => [name, file(`pub let main = ${value};`), error]);
rejected.push(
  ['missing main', file('pub let other = fn(): int => 42;'), entryError],
  ['private main', file('let main = fn(): int => 42;'), entryError],
  ['legacy declaration', file('int main(){return 42;}'), unsupported],
  ['import', file('import lib.help;', main('42')), unsupported],
  ['namespace', file('namespace ns {let help = fn(): int => 42;}', main('42')), unsupported],
  ['list type alias', file('type Items = [int];', main('42')), unsupported],
  ['function type alias', file('type Callback = fn(int): int;', main('42')), unsupported],
  ['void type alias', file('type Nothing = void;', main('42')), unsupported],
  ['type alias self cycle', file('type Count = Count;', main('42')), 'type alias dependency cycle detected'],
  ['unknown type alias target', file('type Count = Missing;', main('42')), 'unknown binding'],
  ['value is not a type alias target', file('let value = 42; type Count = value;', main('42')), expectedTypeName],
  ['scalar type alias is not a record constructor', file('type Count = int;', main('Count { x = 42; }.x')), expectedTypeName],
  ['scalar type alias does not coerce', file('type Octet = byte;', main('let n: Octet = 42; in int(n)')), 'type mismatch'],
  ['type alias shadowed by local', file('type Count = int;', main('let Count = 1; n: Count = 42; in n')), expectedTypeName],
  ['public alias cannot expose private record', file(pointType, 'type Local = P; pub type View = Local;', main('42')),
    'public alias exposes a private record type'],
  ['public parameter alias cannot expose private record', file(pointType, 'type View = P;',
    'pub let take = fn(p: View): int => p.x;', main('42'),
  ), privateRecordExposure],
  ['public result alias cannot expose private record', file(pointType, 'type View = P;',
    'pub let make = fn(): View => View { x = 42; };', main('42'),
  ), privateRecordExposure],
  ['empty record type', file('type Point = {};', main('42')), 'record type must declare at least one field'],
  ['duplicate record fields', file('type P = {x:int; x:int;};', main('42')), 'duplicate binding'],
  ['missing named field', file('type P = {x:int; y:int;};', main('P {x=42;}.x')), 'missing record field initializer'],
  ['duplicate named field', file('type P = {x:int;};', main('P {x=42; x=0;}.x')), 'duplicate binding'],
  ['unknown constructor field', file('type P = {x:int;};', main('P {z=42;}.x')), 'unknown record field'],
  ['unknown field read', file('type P = {x:int;};', main('P {x=42;}.z')), 'unknown record field'],
  ['incorrect field type', file('type P = {x:int;};', main('P {x=true;}.x')), 'type mismatch'],
  ['positional constructors not executed', file('type P = {x:int;};', main('P {42}.x')), unsupported],
  ['non-assignment in named constructor', file('type P = {x:int;};', main('P {42;}.x')), 'invalid source'],
  ['nested record not supported', file('type P = {x:int;}; type Q = {p:P;};', main('42')), unsupported],
  ['nested record alias not supported', file(pointType, 'type Item = P; type Q = {p:Item;};', main('42')), unsupported],
  ['record aliases preserve distinct nominal types', file(pointType, 'type Q = {x:int;}; type A = P; type B = Q;',
    'let get = fn(p: A): int => p.x;', main('get(B { x = 42; })'),
  ), 'type mismatch'],
  ['let record field write', file(pointType, main('let p = P {x=0;}; in p.x=42')), readonlyRecord],
  ['let record replacement', file(pointType, main('let p = P {x=0;}; in (p = P {x=42;}).x')), readonlyRecord],
  ['record parameter field write', file(pointType, 'let set = fn(p: P): int => p.x=42;', main('42')), readonlyRecord],
  ['record parameter replacement', file(pointType, 'let set = fn(p: P): P => p = P {x=42;};', main('42')), readonlyRecord],
  ['readonly record shadows mutable record', file(pointType,
    main('do {var p = P {x=0;}; return let p = P {x=0;}; in p.x=42;}'),
  ), readonlyRecord],
  ['unknown record field write', file(pointType,
    main('do {var p = P {x=0;}; return p.y=42;}'),
  ), 'unknown record field'],
  ['record field write type mismatch', file(pointType,
    main('do {var p = P {x=0;}; p.x=true; return 42;}'),
  ), 'type mismatch'],
  ['record replacement nominal mismatch', file(pointType, 'type Q = {x:int;};',
    main('do {var p = P {x=0;}; p = Q {x=42;}; return p.x;}'),
  ), 'type mismatch'],
  ['temporary record field write', file(pointType, main('P {x=0;}.x=42')), unsupported],
  ['chained record field write', file('type P = {text:string;};',
    main('do {var p = P {text="x";}; return p.text.length=42;}'),
  ), unsupported],
  ['non-record field write', file(main('do {var s = "x"; return s.length=42;}')), unsupported],
  ['record equality is unavailable', file('type P = {x:int;};', main('if P {x=0;} == P {x=0;} then 42 else 0')), 'type mismatch'],
  ['record module bindings deferred', file('type P = {x:int;}; let p = P {x=42;};', main('42')), 'unsupported form in a constant initializer'],
  ['unselected arm checked', file('let answer = if true then 42 else false;', main('42')), 'type mismatch'],
  ['constant inference cycle', file('let a = b;', 'let b = c;', 'let c = a;', main('42')), 'constant dependency cycle detected'],
  ['constant assignment', file('let answer = 42;', main('answer = 0')), 'cannot assign to a module value'],
  ['trailing dead code is checked', file('pub let main = fn(): int => do { return 42; var dead: bool = 1; };'), 'type mismatch'],
  ['while requires a block', file('pub let main = fn(): int => do { while false: do ; return 42; };'), 'invalid source'],
  ['range requires a block', file('pub let main = fn(): int => do { for i in 0..0: do return 42; };'), 'invalid source'],
  ['range requires its separator', file('pub let main = fn(): int => do { for i in 0 2: do {} return 42; };'), 'invalid source'],
  ['wrong conversion in unselected arm', file('let x = if true then byte(42) else byte(false);', main('42')), 'type mismatch'],
  ['ill typed string index in unselected arm', file('let x = if true then byte(42) else "a"[false];', main('42')), 'type mismatch'],
  ['immutable string contents', file(main('let s = "x"; in int(s[0] = byte(42))')), unsupported],
  ['no implicit byte initialization', file(main('let x: byte = 42; in int(x)')), 'type mismatch'],
  ['function call in constant', file('let answer = helper();', 'let helper = fn(): int => 42;', main('42')), 'unsupported form in a constant initializer'],
  ['assignment in constant', file('let answer = let x = 42; in x = 21;', main('answer')), 'unsupported form in a constant initializer'],
  ['type mismatch in unused function', file(main('42'), 'let helper = fn(): bool => 1;'), 'type mismatch'],
  ['unsupported parameter type', file(main('42'), 'let helper = fn(x: [int]): int => 42;'), unsupported],
  ['cross-function local name', file('let pad = fn(x: int): int => x;', main('x')), 'unknown binding'],
  ['duplicate function', file(main('42'), 'let helper = fn(): int => 0;', 'let helper = fn(x: int): int => x;'), 'duplicate binding'],
  ['duplicate parameter', file(main('42'), 'let helper = fn(x: int, x: bool): int => 0;'), 'duplicate binding'],
  ['too few arguments', file(main('helper()'), 'let helper = fn(x: int): int => x;'), 'wrong number of arguments'],
  ['too many arguments', file(main('helper(42)'), 'let helper = fn(): int => 42;'), 'wrong number of arguments'],
  ['argument type', file('let helper = fn(x: int): int => x;', main('helper(true)')), 'type mismatch', '3:36'],
  ['function as value', file(main('helper'), 'let helper = fn(): int => 42;'), unsupported],
  ['shadowed callee', file(main('let helper = 42; in helper()'), 'let helper = fn(): int => 42;'), 'binding is not callable'],
  ['function annotation type', file(main('42'), 'let helper: fn(int): bool = fn(x: bool): bool => x;'), 'type mismatch'],
  ['function annotation arity', file(main('42'), 'let helper: fn(): int = fn(x: int): int => x;'), 'type mismatch'],
  ['function annotation result', file(main('42'), 'let helper: fn(): bool = fn(): int => 42;'), 'type mismatch'],
  ['too many functions', file(main('42'), ...helpers), 'compiler limit exceeded'],
  ['enum parameter extern rejected', file('let Shade = 42;', 'pub extern int host_pick(Shade value);', main('42')), expectedTypeName],
  ['invalid source', program(''), 'invalid source'],
  ['no header', main('42'), 'invalid source'],
);

const emitted = new Map();
for (const [variant, index] of variants.map((value, i) => [value, i])) {
  emitted.set(index, new Map());
  for (const [name, source, result] of accepted) {
    const output = emit(variant, source);
    assert.equal(output.status, 0, `${variant.join(' ')} ${name}\n${output.stderr.toString()}`);
    assert.equal(output.stderr.toString(), '');
    emitted.get(index).set(name, output.stdout);
    const bytecode = resolve(work, `${index}-${name}.lbc`);
    writeFileSync(bytecode, output.stdout);
    assert.equal(command(0, ['check', bytecode]).stderr, '');
    assert.equal(command(result & 255, ['run', bytecode]).stderr, '');
  }
}
assert.deepEqual([...emitted.get(0).keys()], [...emitted.get(1).keys()]);
for (const [name] of accepted) assert.deepEqual(emitted.get(0).get(name), emitted.get(1).get(name), `${name} bytecode differs`);

rejected.push(
  ['spawn extern host', file('pub extern int host_add(int x, int y);', main('spawn host_add(1, 2)')), 'cannot spawn an extern function'],
  ['join extern host', file('pub extern int host_add(int x, int y);', main('join host_add(spawn host_add(1, 2))')), 'cannot join a task from an extern function'],
  ['join no argument', file('let work = fn(x: int): int => x;', main('join work()')), 'wrong number of arguments'],
  ['join two arguments', file('let work = fn(x: int): int => x;', main('join work(1, 2)')), 'wrong number of arguments'],
  ['join non-int task id', file('let work = fn(x: int): int => x;', main('join work(true)')), 'type mismatch'],
  ['spawn argument type', file('let work = fn(x: int): int => x;', main('spawn work(true)')), 'type mismatch'],
  ['spawn local callee', file(main('do { var work = 1; return spawn work(40); }')), 'binding is not callable'],
  ['yield as expression', file(main('yield')), 'invalid source'],
);

for (const variant of variants) {
  const trapSource = file(main('overflow(2147483647)'), 'let overflow = fn(x: int): int => x + 1;');
  const trapEmit = emit(variant, trapSource);
  assert.equal(trapEmit.status, 0, trapEmit.stderr.toString());
  const trapOutput = resolve(work, `${variants.indexOf(variant)}-trap.lbc`);
  writeFileSync(trapOutput, trapEmit.stdout);
  const trapRun = spawnSync(compiler, ['run', trapOutput], { encoding: 'utf8' });
  assert.equal(trapRun.status, 70, trapRun.stderr);
  assert.match(trapRun.stderr, /integer overflow/);
  ++commands;

  const hostSource = file('pub extern int host_add(int x, int y);', main('host_add(20, 22)'));
  const hostEmit = emit(variant, hostSource);
  assert.equal(hostEmit.status, 0, hostEmit.stderr.toString());
  const hostOutput = resolve(work, `${variants.indexOf(variant)}-host.lbc`);
  writeFileSync(hostOutput, hostEmit.stdout);
  assert.equal(command(0, ['check', hostOutput]).stderr, '');
  const hostRun = spawnSync(compiler, ['run', hostOutput], { encoding: 'utf8' });
  assert.equal(hostRun.status, 70, hostRun.stderr);
  assert.match(hostRun.stderr, /unbound host function/);
  ++commands;

  for (const [name, source, error, location] of rejected) {
    const output = emit(variant, source);
    assert.equal(output.status, 65, `${variant.join(' ')} ${name}: ${output.stderr.toString()}`);
    assert.equal(output.stdout.length, 0, name);
    assert.match(output.stderr.toString(), new RegExp(`^compiler:${location ?? '[1-9]\\d*:[1-9]\\d*'}: error: ${error}\\n$`), name);
  }
}

const example = emit(variants[1], readFileSync(resolve(root, 'examples/new_syntax_answer.l')));
assert.equal(example.status, 0, example.stderr.toString());
const exampleOutput = resolve(work, 'example.lbc');
writeFileSync(exampleOutput, example.stdout);
const exampleRun = spawnSync(compiler, ['run', exampleOutput], { encoding: 'utf8' });
assert.equal(exampleRun.status, 42, exampleRun.stderr);
++commands;

const inspected = spawnSync(compiler, ['inspect', resolve(work, '0-typed nested calls.lbc')], { encoding: 'utf8' });
assert.ifError(inspected.error);
assert.equal(inspected.status, 0);
assert.match(inspected.stdout, /^LIR 1\.10; bytecode 1\.11; entry f1\n/);
assert.match(inspected.stdout, /^f0 select -> int \(3 parameters, 4 slots,/m);
assert.match(inspected.stdout, /^f2 same -> bool \(2 parameters, 2 slots,/m);
assert.match(inspected.stdout, /call +dst=\d+ a=0 b=0 c=3 /);
++commands;

const folded = spawnSync(compiler, ['inspect', resolve(work, '0-folded module value.lbc')], { encoding: 'utf8' });
assert.ifError(folded.error);
assert.equal(folded.status, 0);
assert.equal(emitted.get(0).get('folded module value').readUInt32LE(16), 0);
assert.match(folded.stdout, /const +dst=0 a=42 /);
assert.doesNotMatch(folded.stdout, /add\.checked|global\./);
++commands;

const bytecode = spawnSync(compiler, ['inspect', resolve(work, '0-byte folding and conversion.lbc')], { encoding: 'utf8' });
assert.ifError(bytecode.error);
assert.equal(bytecode.status, 0);
assert.match(bytecode.stdout, /^f0 increment -> byte \(1 parameters,/m);
assert.match(bytecode.stdout, /const +dst=\d+ a=41 /);
assert.equal((bytecode.stdout.match(/byte\.checked/g) ?? []).length, 1, 'module byte value was not folded');
assert.equal((bytecode.stdout.match(/byte\.to_int/g) ?? []).length, 2);
++commands;

const pooled = emitted.get(0).get('string literal pool and calls');
assert.equal(pooled.readUInt32LE(28), 2);
assert.deepEqual(pooled.subarray(32, 43), Buffer.from('030000002a00ff00000000', 'hex'));
const binaryString = emitted.get(0).get('string preserves every byte');
assert.equal(binaryString.readUInt32LE(28), 1);
assert.equal(binaryString.readUInt32LE(32), allBytes.length);
assert.deepEqual(binaryString.subarray(36, 36 + allBytes.length), allBytes);
const stringOps = spawnSync(compiler, ['inspect', resolve(work, '0-string literal pool and calls.lbc')], { encoding: 'utf8' });
assert.ifError(stringOps.error);
assert.equal(stringOps.status, 0);
assert.match(stringOps.stdout, /^f0 read -> string \(1 parameters,/m);
assert.match(stringOps.stdout, /string\.length /);
assert.match(stringOps.stdout, /string\.index /);
++commands;

const recordArtifact = emitted.get(0).get('nominal records before and after declarations');
assert.equal(recordArtifact.readUInt32LE(20), 1);
const recordIR = spawnSync(compiler, ['inspect', resolve(work, '0-nominal records before and after declarations.lbc')], { encoding: 'utf8' });
assert.ifError(recordIR.error);
assert.equal(recordIR.status, 0);
assert.match(recordIR.stdout, /app::main::Point/);
assert.match(recordIR.stdout, /struct\.make /);
assert.match(recordIR.stdout, /field\.load /);
++commands;

const taskArtifact = emitted.get(0).get('task void join');
const taskIRFile = resolve(work, 'tasks-inspect.lbc');
writeFileSync(taskIRFile, taskArtifact);
const taskIR = spawnSync(compiler, ['inspect', taskIRFile], { encoding: 'utf8' });
assert.ifError(taskIR.error);
assert.equal(taskIR.status, 0);
assert.match(taskIR.stdout, /task\.spawn /);
assert.match(taskIR.stdout, /task\.yield /);
assert.match(taskIR.stdout, /task\.join /);
++commands;

const replay = resolve(work, 'replay.l');
const replayOutput = resolve(work, 'replay.lbc');
writeFileSync(replay, `
module tests.replay;
import l.compiler.provisional.lexer as lexer;
import l.compiler.compiler as compiler;
import l.compiler.diagnostics as diag;
import l.compiler.strings as strings;

int compile(string source) {
    lexer::reset();
    for (int i = 0; i < source.length; i++) {
        if (!lexer::append(source[i])) return -2;
    }
    return compiler::compile();
}

int main() {
    if (compile(${JSON.stringify(file('let helper = fn(x: int): int => x;', main('helper(42)')))}) != 1) return 1;
    if (compiler::function_length() != 2 || compiler::argument_at(1, 0) != 0) return 2;
    compiler::Function caller = compiler::function_at(1);
    if (caller.arguments != 1 || caller.parameters != 0) return 3;
    if (compile(${JSON.stringify(program('let x = 1; y = missing; in x'))}) != -1) return 4;
    if (compiler::error() != diag::Error::Name || compiler::function_length() != 0) return 5;
    if (compile(${JSON.stringify(program('42'))}) != 0 || compiler::function_length() != 1) return 6;
    compiler::Function info = compiler::function_at(0);
    if (info.slots != 0 || info.arguments != 0 || info.instructions != 2) return 7;
    if (compiler::instruction_at(0, 0, 2) != 42) return 8;
    if (compile(${JSON.stringify(program('x'))}) != -1 || compiler::error() != diag::Error::Name) return 9;
    if (compile(${JSON.stringify(file('let answer = 42;', main('answer')))}) != 0) return 10;
    if (compiler::instruction_at(0, 0, 2) != 42) return 11;
    if (compile(${JSON.stringify(file('let answer: int = answer;', main('42')))}) != -1 ||
        compiler::error() != diag::Error::Cycle) return 12;
    if (compile(${JSON.stringify(file('let answer = 21;', main('answer')))}) != 0 ||
        compiler::instruction_at(0, 0, 2) != 21) return 13;
    if (compile(${JSON.stringify(program('"abc".length'))}) != 0 || strings::count() != 1) return 14;
    if (compile(${JSON.stringify(program('42'))}) != 0 || strings::count() != 0) return 15;
    if (compile(${JSON.stringify(program('"*".length'))}) != 0 ||
        strings::count() != 1 || strings::byte_at(0, 0) != 42) return 16;
    return 0;
}
`);
command(0, ['run', replay, '--manifest', manifest]);
command(0, ['compile', replay, '--manifest', manifest, '-o', replayOutput]);
command(0, ['run', replayOutput]);

console.log(`stage1 compiler: ${accepted.length + rejected.length + 2} programs, ${variants.length} drivers, ${commands} commands passed`);
