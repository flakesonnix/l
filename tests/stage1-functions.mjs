import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/stage1-functions.'));
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({ version: 1, package: 'tests', module_roots: [
  { package: 'tests', prefix: 'tests', path: work },
  { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
], dependencies: [{ from: 'tests', to: 'l_compiler' }] }));
const quote = value => `"${[...Buffer.from(value, 'latin1')].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}"`;
const position = (input, start) => ({ line: input.slice(0, start).split('\n').length,
  column: start - input.slice(0, start).lastIndexOf('\n') });
let commands = 0;
const counts = { f: 0, h: 0, s: 0, e: 0 };
function command(status, args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}`);
  assert.equal(result.stdout, ''); ++commands; return result;
}
const fnode = (kind, start, length, fields = {}) => ({ kind, start, length, declaredType: 'Invalid', typeName: null,
  nameStart: 0, nameLength: 0, exported: false, external: false, immutable: false, header: null, items: null, body: null,
  next: null, expression: null, array: null, ...fields });
const hnode = (kind, start, length, fields = {}) => ({ kind, start, length, path: null, alias: null, items: null, next: null, ...fields });
const snode = (kind, start, length, fields = {}) => ({ kind, start, length, expression: null, init: null, condition: null,
  step: null, body: null, other: null, next: null, declaredType: 'Invalid', typeName: null,
  nameStart: 0, nameLength: 0, immutable: false, array: null, declaration: null, ...fields });
const enode = (kind, start, length, fields = {}) => ({ kind, start, length, op: 'None', value: 0, text: '', left: null, right: null, next: null, ...fields });
const typeValues = { Int: 1, Bool: 2, Byte: 3, String: 4, Void: 5, Auto: 6, Named: 7 };
const fixtures = [];
function bad(input, error, start = input.length, length = start === input.length ? 0 : 1, nested = {}) {
  fixtures.push({ name: `bad ${JSON.stringify(input.slice(0, 55))}`, input, error, start, length,
    headerError: 'None', statementError: 'None', expressionError: 'None', lexical: 'None', ...nested });
}
const integer = n => ({ kind: 'Integer', value: n });
const named = name => ({ kind: 'Name', name });
const empty = () => ({ kind: 'Empty' });
const block = children => ({ kind: 'Block', children });
const fn = (options = {}) => ({ type: 'Int', name: 'f', parameters: [], body: block([]), ...options });
const namespace = (name, children = []) => ({ kind: 'Namespace', name, children });
const alias = (type, options = {}) => ({ kind: 'Alias', type, name: 'Count', ...options });
const storage = (kind, type, options = {}) => ({ kind, type, name: 'value', value: integer(1), ...options });
const parameter = (type, options = {}) => ({ type, name: 'p', ...options });
const local = (type, options = {}) => ({ kind: 'Declaration', type, name: 'local', value: integer(1), ...options });
const letValue = (value, options = {}) => ({ kind: 'Let', bindings: [{ name: 'x', value, ...options }], body: named('x') });
const recordValue = (value, options = {}) => ({ kind: 'Record', bindings: [{ name: 'x', value, ...options }] });
const conditional = (condition, yes, no) => ({ kind: 'If', condition, yes, no });
const functionValue = (parameters, body, result = { type: 'Int' }) => ({ kind: 'Function', parameters, body, result });
const functionType = (parameters = [], result = { type: 'Int' }) => ({ type: 'Function', parameters, result });
const recordType = (fields = []) => ({ type: 'Record', fields });
const listValue = (elements = [], trailing = false) => ({ kind: 'List', elements, trailing });
const listType = (element = { type: 'Int' }) => ({ type: 'List', element });
const fileBinding = (options = {}) => ({ kind: 'Binding', name: 'value', value: integer(42), ...options });
const typeDeclaration = (type = 'Int', options = {}) => ({ kind: 'TypeAlias', name: 'Item', type, ...options });

// Independent trees are emitted with exact spans, not reparsed into an oracle.
function rendered(name, tree, options = {}) {
  let input = options.leading ?? '';
  const gap = options.gap ?? ' ';
  const put = text => { const start = input.length; input += text; return start; };
  function chain(text, separator, factory) {
    let first = null, last = null;
    for (const part of text.split(separator)) {
      if (last) put(separator);
      const item = factory('Name', put(part), part.length);
      if (last) { if (separator === '::') last.right = item; else last.next = item; } else first = item;
      last = item;
    }
    return first;
  }
  function type(tree) {
    if (tree.type === 'Named') return chain(tree.typeName ?? 'ns::T', '::', enode);
    put(tree.type.toLowerCase()); return null;
  }
  function annotation(tree) {
    if (tree.type === 'List') {
      const result = enode('Type', put('['), 1, { value: 10 }); result.left = annotation(tree.element); put(']'); return result;
    }
    if (tree.type === 'Record') {
      const result = enode('Type', put('{'), 1, { value: 9 }); let last = null;
      for (const field of tree.fields) {
        const current = enode('TypeField', put(field.name), field.name.length); put(':'); current.left = annotation(field); put(';');
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put('}'); return result;
    }
    if (tree.type === 'Function') {
      const result = enode('Type', put('fn'), 2, { value: 8 }); put('('); let last = null;
      for (const parameter of tree.parameters) {
        if (last) put(',');
        const current = annotation(parameter);
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put('):'); result.right = annotation(tree.result); return result;
    }
    const start = input.length, name = type(tree);
    return enode('Type', start, tree.type === 'Named' ? (tree.typeName ?? 'ns::T').split('::')[0].length : tree.type.length,
      { value: typeValues[tree.type], left: name });
  }
  function expr(tree) {
    if (tree.kind === 'Integer') { const text = String(tree.value); return enode('Integer', put(text), text.length, { value: -tree.value }); }
    if (tree.kind === 'Bool') { const text = String(tree.value); return enode('Bool', put(text), text.length, { value: Number(tree.value) }); }
    if (tree.kind === 'Name') return chain(tree.name, '::', enode);
    if (tree.kind === 'Text') { const text = quote(tree.text); return enode('Text', put(text), text.length, { text: tree.text }); }
    if (tree.kind === 'List') {
      const result = enode('List', put('['), 1); let last = null;
      for (const element of tree.elements) {
        if (last) put(',');
        const current = expr(element);
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      if (tree.trailing && last) put(',');
      put(']'); return result;
    }
    if (tree.kind === 'If') {
      const result = enode('If', put('if'), 2); put(' '); result.left = expr(tree.condition);
      put(' '); const branches = enode('Branches', put('then'), 4); put(' '); branches.left = expr(tree.yes);
      put(' else '); branches.right = expr(tree.no); result.right = branches; return result;
    }
    if (tree.kind === 'Function') {
      const result = enode('Function', put('fn'), 2); put('('); let last = null;
      for (const parameter of tree.parameters) {
        if (last) put(',');
        const current = enode('Parameter', put(parameter.name), parameter.name.length); put(':'); current.left = annotation(parameter);
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put(')'); const signature = enode('Signature', put(':'), 1); signature.left = annotation(tree.result);
      put('=>'); signature.right = expr(tree.body); result.right = signature; return result;
    }
    if (tree.kind === 'Let' || tree.kind === 'Record') {
      const result = enode(tree.kind, put(tree.kind === 'Record' ? '{' : 'let'), tree.kind === 'Record' ? 1 : 3); let last = null;
      for (const binding of tree.bindings) {
        put(' '); const current = enode('Binding', put(binding.name), binding.name.length);
        if (binding.type) {
          put(':'); current.right = annotation(binding);
        }
        put('='); current.left = expr(binding.value); put(';');
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      if (tree.kind === 'Record') put('}');
      else { put(' in '); result.right = expr(tree.body); }
      return result;
    }
    if (tree.kind === 'Field') {
      put('('); const left = expr(tree.left); put(').');
      return enode('Field', put(tree.field), tree.field.length, { left });
    }
    if (tree.kind === 'Chain') {
      let result = enode('Name', put('x'), 1);
      for (let index = 0; index < tree.count; index++) result = enode('Postfix', put('++'), 2, { op: 'Increment', left: result });
      return result;
    }
    put('('); const left = expr(tree.left); put(' ');
    const result = enode(tree.operator === '=' ? 'Assign' : 'Binary', put(tree.operator), tree.operator.length,
      { op: ({ '=': 'Assign', '+': 'Plus', '<': 'Less' })[tree.operator], left });
    put(' '); result.right = expr(tree.right); put(')'); return result;
  }
  function stmt(tree) {
    if (tree.kind === 'Block') {
      const result = snode('Block', put('{'), 1); let last = null;
      for (const child of tree.children) {
        put(gap); const item = stmt(child);
        if (last) last.next = item; else result.body = item;
        last = item;
      }
      put('}'); return result;
    }
    if (tree.kind === 'Empty') return snode('Empty', put(';'), 1);
    if (tree.kind === 'Declaration') {
      const result = snode('Declaration', input.length, tree.immutable ? 5 : tree.type === 'Named' ? (tree.typeName ?? 'ns::T').split('::')[0].length : tree.type.toLowerCase().length,
        { declaredType: tree.type, immutable: !!tree.immutable });
      if (tree.immutable) put(`const${gap}`);
      result.typeName = type(tree); put(gap); result.nameStart = put(tree.name); result.nameLength = tree.name.length;
      if (tree.array) { put('['); result.array = expr(tree.array); put(']'); }
      else { put('='); result.expression = expr(tree.value); }
      put(';'); return result;
    }
    if (['Return', 'Break', 'Continue'].includes(tree.kind)) {
      const text = tree.kind.toLowerCase(), result = snode(tree.kind, put(text), text.length);
      if (tree.value) { put(gap); result.expression = expr(tree.value); }
      put(';'); return result;
    }
    if (tree.kind === 'Expression') {
      const start = input.length, value = expr(tree.value), text = input.slice(start);
      const token = /^[A-Za-z_][A-Za-z_0-9]*|^[0-9]+|^"(?:[^"\\]|\\.)*"/.exec(text);
      const result = snode('Expression', start, token ? token[0].length : 1, { expression: value }); put(';'); return result;
    }
    const keyword = tree.kind.toLowerCase(), result = snode(tree.kind, put(keyword), keyword.length);
    put('(');
    if (tree.kind === 'For') {
      result.declaration = stmt(tree.declaration); result.condition = expr(tree.condition); put(';'); result.step = expr(tree.step);
    } else result.condition = expr(tree.condition);
    put(')'); result.body = stmt(tree.body);
    if (tree.other) { put(`${gap}else${gap}`); result.other = stmt(tree.other); }
    return result;
  }
  const heading = hnode('Module', put('module'), 6);
  const result = fnode('Module', heading.start, 6, { header: heading });
  put(gap); heading.path = chain(tree.module ?? 'app.main', '.', hnode); put(';');
  let lastImport = null;
  for (const imported of tree.imports ?? []) {
    put(gap); const item = hnode('Import', put('import'), 6);
    put(gap); item.path = chain(imported.path, '.', hnode);
    if (imported.alias) { put(`${gap}as${gap}`); item.alias = hnode('Name', put(imported.alias), imported.alias.length); }
    put(';');
    if (lastImport) lastImport.next = item; else heading.items = item;
    lastImport = item;
  }
  function declarations(trees) {
    let first = null, last = null;
    for (const functionTree of trees) {
      put(gap);
      if (functionTree.kind === 'Namespace') {
        const item = fnode('Namespace', put('namespace'), 9);
        put(gap); item.nameStart = put(functionTree.name); item.nameLength = functionTree.name.length;
        put('{'); item.items = declarations(functionTree.children); put('}');
        if (last) last.next = item; else first = item;
        last = item; continue;
      }
      if (functionTree.kind === 'Alias') {
        const item = fnode('Alias', input.length, functionTree.exported ? 3 : 5,
          { declaredType: functionTree.type, exported: !!functionTree.exported });
        if (functionTree.exported) put(`pub${gap}`);
        put(`using${gap}`); item.nameStart = put(functionTree.name); item.nameLength = functionTree.name.length;
        put('='); item.typeName = type(functionTree); put(';');
        if (last) last.next = item; else first = item;
        last = item; continue;
      }
      if (functionTree.kind === 'Binding') {
        const item = fnode('Binding', input.length, 3, { exported: !!functionTree.exported });
        if (functionTree.exported) put(`pub${gap}`);
        put(`let${gap}`); const binding = enode('Binding', put(functionTree.name), functionTree.name.length);
        item.nameStart = binding.start; item.nameLength = binding.length;
        if (functionTree.type) { put(':'); binding.right = annotation(functionTree); }
        put('='); binding.left = expr(functionTree.value); put(';'); item.expression = binding;
        if (last) last.next = item; else first = item;
        last = item; continue;
      }
      if (functionTree.kind === 'TypeAlias') {
        const item = fnode('TypeAlias', input.length, functionTree.exported ? 3 : 4, { exported: !!functionTree.exported });
        if (functionTree.exported) put(`pub${gap}`);
        put(`type${gap}`); item.nameStart = put(functionTree.name); item.nameLength = functionTree.name.length;
        put('='); item.expression = annotation(functionTree); put(';');
        if (last) last.next = item; else first = item;
        last = item; continue;
      }
      if (functionTree.kind === 'Constant' || functionTree.kind === 'Static') {
        const keyword = functionTree.kind === 'Static' ? 'static' : 'const';
        const item = fnode(functionTree.kind, input.length, functionTree.exported ? 3 : keyword.length,
          { declaredType: functionTree.type, exported: !!functionTree.exported, immutable: functionTree.kind === 'Constant' });
        if (functionTree.exported) put(`pub${gap}`);
        put(`${keyword}${gap}`); item.typeName = type(functionTree); put(gap);
        item.nameStart = put(functionTree.name); item.nameLength = functionTree.name.length;
        if (functionTree.array) { put('['); item.array = expr(functionTree.array); put(']'); }
        else { put('='); item.expression = expr(functionTree.value); }
        put(';');
        if (last) last.next = item; else first = item;
        last = item; continue;
      }
      const item = fnode('Function', input.length, functionTree.exported ? 3 : functionTree.external ? 6 : functionTree.type === 'Named' ? (functionTree.typeName ?? 'ns::T').split('::')[0].length : functionTree.type.toLowerCase().length,
        { declaredType: functionTree.type, exported: !!functionTree.exported, external: !!functionTree.external });
      if (functionTree.exported) put(`pub${gap}`);
      if (functionTree.external) put(`extern${gap}`);
      item.typeName = type(functionTree); put(gap); item.nameStart = put(functionTree.name); item.nameLength = functionTree.name.length; put('(');
      let previous = null;
      for (const tree of functionTree.parameters) {
        if (previous) put(`,${gap}`);
        const part = fnode('Parameter', input.length, tree.immutable ? 5 : tree.type === 'Named' ? (tree.typeName ?? 'ns::T').split('::')[0].length : tree.type.toLowerCase().length,
          { declaredType: tree.type, immutable: !!tree.immutable });
        if (tree.immutable) put(`const${gap}`);
        part.typeName = type(tree); put(gap); part.nameStart = put(tree.name); part.nameLength = tree.name.length;
        if (previous) previous.next = part; else item.items = part;
        previous = part;
      }
      put(')');
      if (functionTree.external) put(';'); else item.body = stmt(functionTree.body);
      if (last) last.next = item; else first = item;
      last = item;
    }
    return first;
  }
  result.items = declarations(tree.functions ?? []);
  put(options.trailing ?? '');
  const fixture = { name, input, tree: result }; fixtures.push(fixture); return fixture;
}
rendered('header only', {});
rendered('imports and functions', { imports: [{ path: 'std.io', alias: 'io' }], functions: [
  fn({ name: 'first', exported: true, parameters: [parameter('Named', { typeName: 'pkg::Record', immutable: true })],
    body: block([local('String', { value: { kind: 'Text', text: 'old\0\xff' } }), { kind: 'Return', value: named('p') }]) }),
  fn({ name: 'second', type: 'Named', typeName: 'pkg::Record', external: true, exported: true }),
  fn({ name: 'third', body: block([{ kind: 'Return', value: { kind: 'Text', text: 'last' } }]) }),
] });
for (const type of ['Int', 'Bool', 'Byte', 'String', 'Void', 'Auto', 'Named']) {
  for (const external of [false, true]) for (const immutable of [false, true]) {
    rendered(`signature ${type} ${external} ${immutable}`, { functions: [fn({ type, external, exported: immutable,
      parameters: [parameter(type, { immutable })] })] });
  }
}
for (const name of ['constructor', '__proto__', 'toString']) rendered(`identifier ${name}`, { functions: [fn({ name, parameters: [parameter('Int', { name })] })] });
for (const gap of ['\n', '\t', '/*gap*/', '//gap\n']) rendered(`trivia ${JSON.stringify(gap)}`, { functions: [fn({ exported: true,
  type: 'Named', parameters: [parameter('Named', { immutable: true })], body: block([local('Named'), { kind: 'Return', value: integer(1) }]) })] },
  { gap, leading: '\n/*lead\xff*/\t', trailing: '\n//end\xff' });
rendered('syntax-only contexts and duplicate names', { functions: [
  fn({ type: 'Void', parameters: [parameter('Void'), parameter('Auto')], body: block([{ kind: 'Break' }, { kind: 'Continue' },
    local('Void'), local('Int', { immutable: true, array: named('unknown') }), { kind: 'Return', value: named('missing') }]) }),
  fn(), fn({ external: true }),
] });
rendered('empty namespace', { functions: [namespace('n')] });
rendered('nested and reopened namespaces', { imports: [{ path: 'pkg.types', alias: 'types' }], functions: [
  fn({ name: 'before' }),
  namespace('n', [fn({ name: 'private_value' }), namespace('inner', [fn({ name: 'public_value', exported: true,
    type: 'Named', typeName: 'types::T', parameters: [parameter('Named', { typeName: 'types::T', immutable: true })],
    body: block([{ kind: 'Return', value: { kind: 'Text', text: 'kept\0\xff' } }]) })])]),
  namespace('n', [fn({ name: 'private_value', external: true, exported: true })]),
  fn({ name: 'after', type: 'Named', body: block([{ kind: 'Return', value: named('n::inner::value') }]) }),
] });
for (const name of ['constructor', '__proto__', 'Namespace', 'namespaceX']) {
  rendered(`namespace identifier ${name}`, { functions: [namespace(name, [fn()])] });
}
for (const gap of ['\n', '\t', '/*gap*/', '//gap\n']) rendered(`namespace trivia ${JSON.stringify(gap)}`, {
  functions: [namespace('outer', [namespace('inner', [fn({ exported: true })]), namespace('inner')])],
}, { gap, leading: '\n/*before\xff*/\t', trailing: '\n//after\xff' });
let state = 0x29bc361f;
function random(n) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor(state / 0x100000000 * n); }
const types = ['Int', 'Bool', 'Byte', 'String', 'Void', 'Auto', 'Named'];
const value = () => [integer(random(100)), named('ns::value'), { kind: 'Text', text: `x${String.fromCharCode(random(256))}` }][random(3)];
const generatedStart = fixtures.length;
for (let index = 0; index < 64; index++) {
  rendered(`generated ${index}`, { functions: Array.from({ length: random(4) + 1 }, (_, n) => fn({ name: `f${n}`,
    type: types[random(7)], external: !!random(2), exported: !!random(2),
    parameters: Array.from({ length: random(5) }, (_, p) => parameter(types[random(7)], { name: `p${p}`, immutable: !!random(2) })),
    body: block([local(types[random(7)], { immutable: !!random(2), value: value() }),
      { kind: 'If', condition: value(), body: block([{ kind: 'Return', value: value() }]), other: block([empty()]) },
      { kind: 'For', declaration: local('Int', { name: 'i', value: integer(0) }),
        condition: { kind: 'Binary', operator: '<', left: named('i'), right: integer(3) },
        step: { kind: 'Binary', operator: '=', left: named('i'), right: integer(1) }, body: block([{ kind: 'Continue' }]) },
      { kind: 'Return', value: value() }]),
  })) });
}
const generated = fixtures.slice(generatedStart).flatMap(f => flatten([f.tree], ['items', 'next']).nodes);
for (const type of types) for (const kind of ['Function', 'Parameter']) assert.ok(generated.some(n => n.kind === kind && n.declaredType === type), `missing ${kind} ${type}`);
for (const field of ['exported', 'external', 'immutable']) assert.ok(generated.some(n => n[field]), `missing ${field}`);
const generatedArenas = fixtures.slice(generatedStart).map(f => arenas(f.tree));
for (const kind of ['Integer', 'Name', 'Text']) assert.ok(generatedArenas.some(a => a.e.nodes.some(n => n.kind === kind)), `missing generated ${kind} leaf`);
for (const kind of ['Block', 'Declaration', 'Return', 'If', 'For', 'Continue', 'Empty']) {
  assert.ok(generatedArenas.some(a => a.s.nodes.some(n => n.kind === kind)), `missing generated ${kind} statement`);
}

for (const [text, error, marker, nested] of [
  ['', 'ExpectedType', ''], ['int', 'ExpectedName', ''], ['int f', 'ExpectedOpen', ''], ['int f(', 'ExpectedType', ''],
  ['int f(void)', 'ExpectedName', ')'], ['int f(int)', 'ExpectedName', ')'], ['int f(int p,)', 'ExpectedType', ')'],
  ['int f(int p=1){}', 'ExpectedClose', '='], ['int f(const p){}', 'ExpectedName', ')'],
  ['int f(int p[3]){}', 'ArrayParameter', '['], ['extern int f(){}', 'ExpectedSemicolon', '{'],
  ['int f();', 'ExpectedBody', ';'], ['int f()return 1;', 'ExpectedBody', 'return'], ['extern pub int f();', 'ExpectedType', 'pub'],
  ['int ns::f(){}', 'ExpectedOpen', '::'], ['ns.T f(){}', 'ExpectedName', '.'], ['int f(int p int q){}', 'ExpectedClose', 'int q'],
  ['int f(){} import p;', 'MisplacedHeader', 'import'], ['int f(){} pub import p;', 'MisplacedHeader', 'import'],
  ['int f(){} module n;', 'MisplacedHeader', 'module'], ['int f(){return 1}', 'Statement', '}', { statementError: 'ExpectedSemicolon' }],
  ['int f(){return @;}', 'Statement', '@', { statementError: 'Expression', expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['int @', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['ns:: f(){}', 'ExpectedName', '('], ['int f(){} }', 'ExpectedType', '}'],
  ['struct T{};', 'ExpectedType', 'struct'], ['enum E{};', 'ExpectedType', 'enum'],
]) {
  // Empty text after a valid header is valid; test its missing module separately.
  if (!text) continue;
  const input = 'module m; ' + text;
  const start = marker === '}' ? input.lastIndexOf('}') : marker ? input.indexOf(marker, 10) : input.length;
  const length = marker && /^[A-Za-z]/.test(marker) ? marker.split(' ')[0].length : marker === '::' ? 2 : undefined;
  bad(input, error, start, length, nested);
}
bad('', 'Header', 0, 0, { headerError: 'ExpectedModule' });
bad('module m; import p::*;', 'Header', 20, 1, { headerError: 'ExpectedSelection' });
bad('module m; @', 'Header', 10, 1, { headerError: 'Lexical', lexical: 'UnsupportedCharacter' });
const maximumFunctions = rendered('maximum functions', { functions: Array.from({ length: 256 }, (_, i) => fn({ name: `f${i}`, external: true })) });
const overflowFunctions = rendered('overflow functions', { functions: Array.from({ length: 257 }, (_, i) => fn({ name: `f${i}`, external: true })) });
fixtures.pop();
let lastFunction = overflowFunctions.tree.items; while (lastFunction.next) lastFunction = lastFunction.next;
bad(overflowFunctions.input, 'TooManyFunctions', lastFunction.start, lastFunction.length);
rendered('full function arena', { functions: [fn({ external: true, parameters: Array.from({ length: 1022 }, () => parameter('Int')) })] });
const overflowArena = rendered('overflow function arena', { functions: [fn({ external: true, parameters: Array.from({ length: 1023 }, () => parameter('Int')) })] });
fixtures.pop();
let lastParameter = overflowArena.tree.items.items; while (lastParameter.next) lastParameter = lastParameter.next;
bad(overflowArena.input, 'TooManyNodes', lastParameter.start, lastParameter.length);
rendered('shared statement arena', { functions: [fn({ body: block(Array.from({ length: 1021 }, empty)) }), fn({ body: block([empty()]) })] });
const statementOverflow = rendered('overflow shared statement arena', { functions: [fn({ body: block(Array.from({ length: 1021 }, empty)) }), fn({ body: block([empty(), empty()]) })] });
fixtures.pop(); const extra = statementOverflow.tree.items.next.body.body.next;
bad(statementOverflow.input, 'Statement', extra.start, extra.length, { statementError: 'TooManyNodes' });
rendered('shared expression arena', { functions: [fn({ body: block([{ kind: 'Return', value: { kind: 'Chain', count: 2046 } }]) }), fn({ type: 'Named', typeName: 'T' })] });
const expressionOverflow = rendered('overflow shared expression arena', { functions: [fn({ body: block([{ kind: 'Return', value: { kind: 'Chain', count: 2046 } }]) }), fn({ type: 'Named', typeName: 'ns::T' })] });
fixtures.pop(); const missing = expressionOverflow.tree.items.next.typeName.right;
bad(expressionOverflow.input, 'Expression', missing.start, missing.length, { expressionError: 'TooManyNodes' });
let nested = empty(); for (let i = 0; i < 47; i++) nested = block([nested]);
rendered('maximum function body depth', { functions: [fn({ body: nested })] });
const depthOverflow = rendered('overflow function body depth', { functions: [fn({ body: block([nested]) })] });
fixtures.pop(); let deepest = depthOverflow.tree.items.body; while (deepest.body) deepest = deepest.body;
bad(depthOverflow.input, 'Statement', deepest.start, deepest.length, { statementError: 'TooDeep', expressionError: 'TooDeep' });
rendered('independent full header arena', { module: Array(2047).fill('x').join('.'), functions: [fn({ external: true })] });
const headerOverflow = 'module ' + Array(2048).fill('x').join('.') + ';';
bad(headerOverflow, 'Header', headerOverflow.length - 2, 1, { headerError: 'TooManyNodes' });

for (const [text, error, marker] of [
  ['namespace {}', 'ExpectedNamespaceName', '{'], ['namespace const {}', 'ExpectedNamespaceName', 'const'],
  ['namespace n;', 'ExpectedNamespaceOpen', ';'], ['namespace a.b{}', 'ExpectedNamespaceOpen', '.'],
  ['namespace a::b{}', 'ExpectedNamespaceOpen', '::'], ['namespace n{', 'ExpectedNamespaceClose', ''],
  ['namespace n{namespace inner{}', 'ExpectedNamespaceClose', ''],
  ['pub namespace n{}', 'NamespaceVisibility', 'pub'], ['namespace n{pub namespace inner{}}', 'NamespaceVisibility', 'pub'],
  ['namespace n{import p;}', 'MisplacedHeader', 'import'], ['namespace n{pub import p;}', 'MisplacedHeader', 'import'],
  ['namespace n{module other;}', 'MisplacedHeader', 'module other'], ['namespace n{} import p;', 'MisplacedHeader', 'import'],
  ['namespace n{};', 'ExpectedType', ';'],
  ['extern namespace n{}', 'ExpectedType', 'namespace'],
]) {
  const input = 'module m; ' + text;
  const start = marker ? input.indexOf(marker, 10) : input.length;
  const length = marker && /^[A-Za-z]/.test(marker) ? marker.split(' ')[0].length : marker === '::' ? 2 : undefined;
  bad(input, error, start, length);
}
bad('module m; namespace n{int f(){return @;}}', 'Statement', 37, 1,
  { statementError: 'Expression', expressionError: 'Lexical', lexical: 'UnsupportedCharacter' });
bad('module m; namespace n{@}', 'Expression', 22, 1,
  { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' });
let deepNamespace = namespace('n');
for (let index = 1; index < 48; index++) deepNamespace = namespace('n', [deepNamespace]);
rendered('maximum namespace depth', { functions: [deepNamespace] });
const namespaceDepthOverflow = rendered('overflow namespace depth', { functions: [namespace('n', [deepNamespace])] });
fixtures.pop(); let deepestNamespace = namespaceDepthOverflow.tree.items; while (deepestNamespace.items) deepestNamespace = deepestNamespace.items;
bad(namespaceDepthOverflow.input, 'TooDeep', deepestNamespace.start, deepestNamespace.length, { expressionError: 'TooDeep' });
let mixedNamespace = fn();
for (let index = 0; index < 47; index++) mixedNamespace = namespace('n', [mixedNamespace]);
rendered('maximum namespace and body depth', { functions: [mixedNamespace] });
const mixedNamespaceOverflow = rendered('overflow namespace and body depth', { functions: [namespace('n', [mixedNamespace])] });
fixtures.pop(); let deepestFunction = mixedNamespaceOverflow.tree.items; while (deepestFunction.kind === 'Namespace') deepestFunction = deepestFunction.items;
bad(mixedNamespaceOverflow.input, 'Statement', deepestFunction.body.start, 1, { statementError: 'TooDeep', expressionError: 'TooDeep' });
rendered('full namespace arena and no function count', { functions: Array.from({ length: 1023 }, () => namespace('n')) });
const namespaceArenaOverflow = rendered('overflow namespace arena', { functions: Array.from({ length: 1024 }, () => namespace('n')) });
fixtures.pop(); let lastNamespace = namespaceArenaOverflow.tree.items; while (lastNamespace.next) lastNamespace = lastNamespace.next;
bad(namespaceArenaOverflow.input, 'TooManyNodes', lastNamespace.start, 9);
rendered('namespace parameter arena', { functions: [namespace('n', [fn({ external: true, parameters: Array.from({ length: 1021 }, () => parameter('Int')) })])] });
const namespaceParameterOverflow = rendered('overflow namespace parameters', { functions: [namespace('n', [fn({ external: true, parameters: Array.from({ length: 1022 }, () => parameter('Int')) })])] });
fixtures.pop(); let finalParameter = namespaceParameterOverflow.tree.items.items.items; while (finalParameter.next) finalParameter = finalParameter.next;
bad(namespaceParameterOverflow.input, 'TooManyNodes', finalParameter.start, finalParameter.length);
rendered('function count across namespaces', { functions: ['a', 'b'].map(name => namespace(name,
  Array.from({ length: 128 }, (_, i) => fn({ name: `f${i}`, external: true })))) });
const namespaceFunctionOverflow = rendered('overflow namespace function count', { functions: ['a', 'b'].map((name, index) => namespace(name,
  Array.from({ length: 128 + index }, (_, i) => fn({ name: `f${i}`, external: true })))) });
fixtures.pop(); let finalFunction = namespaceFunctionOverflow.tree.items.next.items; while (finalFunction.next) finalFunction = finalFunction.next;
bad(namespaceFunctionOverflow.input, 'TooManyFunctions', finalFunction.start, finalFunction.length);
rendered('statement budget across namespaces', { functions: [namespace('a', [fn({ body: block(Array.from({ length: 1021 }, empty)) })]),
  namespace('b', [fn({ body: block([empty()]) })])] });
const namespaceStatementOverflow = rendered('overflow namespace statements', { functions: [namespace('a', [fn({ body: block(Array.from({ length: 1021 }, empty)) })]),
  namespace('b', [fn({ body: block([empty(), empty()]) })])] });
fixtures.pop(); const namespaceExtra = namespaceStatementOverflow.tree.items.next.items.body.body.next;
bad(namespaceStatementOverflow.input, 'Statement', namespaceExtra.start, 1, { statementError: 'TooManyNodes' });
rendered('expression budget across namespaces', { functions: [namespace('a', [fn({ body: block([{ kind: 'Return', value: { kind: 'Chain', count: 2046 } }]) })]),
  namespace('b', [fn({ type: 'Named', typeName: 'T' })])] });
const namespaceExpressionOverflow = rendered('overflow namespace expressions', { functions: [namespace('a', [fn({ body: block([{ kind: 'Return', value: { kind: 'Chain', count: 2046 } }]) })]),
  namespace('b', [fn({ type: 'Named', typeName: 'ns::T' })])] });
fixtures.pop(); const namespaceMissing = namespaceExpressionOverflow.tree.items.next.items.typeName.right;
bad(namespaceExpressionOverflow.input, 'Expression', namespaceMissing.start, 1, { expressionError: 'TooManyNodes' });

const generatedNamespaceStart = fixtures.length;
function namespaceTree(depth) {
  const children = Array.from({ length: random(3) + 1 }, (_, i) => {
    if (depth && random(2)) return namespaceTree(depth - 1);
    return fn({ name: `f${i}`, type: types[random(7)], exported: !!random(2), external: !!random(2),
      parameters: [parameter(types[random(7)], { immutable: !!random(2) })],
      body: block([local('String', { value: { kind: 'Text', text: `ns${String.fromCharCode(random(256))}` } }), { kind: 'Return', value: value() }]) });
  });
  return namespace(`n${random(3)}`, children);
}
for (let index = 0; index < 32; index++) rendered(`generated namespace ${index}`, { functions: [namespaceTree(3), fn({ name: 'between' }), namespaceTree(2)] });
const generatedNamespaceNodes = fixtures.slice(generatedNamespaceStart).flatMap(f => flatten([f.tree], ['items', 'next']).nodes);
for (const kind of ['Namespace', 'Function', 'Parameter']) assert.ok(generatedNamespaceNodes.some(n => n.kind === kind), `missing generated namespace ${kind}`);
assert.ok(generatedNamespaceNodes.some(n => n.kind === 'Namespace' && n.items?.kind === 'Namespace'), 'generated namespaces must nest');
assert.ok(generatedNamespaceNodes.some(n => n.kind === 'Function' && n.exported), 'generated namespaces must contain pub functions');
assert.ok(generatedNamespaceNodes.some(n => n.kind === 'Function' && n.external), 'generated namespaces must contain extern functions');

for (const type of types) for (const exported of [false, true]) for (const scoped of [false, true]) {
  const item = alias(type, { exported });
  rendered(`alias ${type} ${exported} ${scoped}`, { functions: [scoped ? namespace('n', [item]) : item] });
}
for (const name of ['constructor', '__proto__', 'Using', 'usingX']) rendered(`alias identifier ${name}`, { functions: [alias('Int', { name })] });
for (const gap of ['\n', '\t', '\r', '/*gap*/', '//gap\n']) rendered(`alias trivia ${JSON.stringify(gap)}`, {
  functions: [alias('Named', { typeName: 'pkg::types::Value', exported: true }), namespace('n', [alias('Byte')])],
}, { gap, leading: '\n/*before\xff*/\t', trailing: '\n//after\xff' });
rendered('aliases remain syntax only', { functions: [
  alias('Named', { name: 'Forward', typeName: 'n::Later', exported: true }),
  alias('Named', { name: 'Self', typeName: 'Self' }),
  namespace('n', [alias('Named', { name: 'Later', typeName: 'Other' }), alias('Named', { name: 'Other', typeName: 'Later' })]),
  namespace('n', [alias('Void', { name: 'Later', exported: true }), alias('Auto', { name: 'Other' })]),
  fn({ type: 'Named', typeName: 'Forward', parameters: [parameter('Named', { typeName: 'Self' })] }),
] });
rendered('aliases preserve earlier strings and declaration order', { functions: [
  fn({ name: 'first', body: block([{ kind: 'Return', value: { kind: 'Text', text: 'old\0\xff' } }]) }),
  alias('Named', { name: 'Alias', typeName: 'unknown::Type', exported: true }),
  namespace('n', [alias('Named', { typeName: 'Alias' }), fn({ name: 'nested', type: 'Named', typeName: 'Count' })]),
  fn({ name: 'last', body: block([{ kind: 'Return', value: { kind: 'Text', text: 'last\x80' } }]) }),
] });
for (const [text, error, marker, nested] of [
  ['using;', 'ExpectedAliasName', ';'], ['using int=int;', 'ExpectedAliasName', 'int'],
  ['using T;', 'ExpectedAliasAssign', ';'], ['using T::U=int;', 'ExpectedAliasAssign', '::'],
  ['using T.U=int;', 'ExpectedAliasAssign', '.'], ['using T=', 'ExpectedType', ''],
  ['using T=;', 'ExpectedType', ';'], ['using T=const int;', 'ExpectedType', 'const'],
  ['using T={f:int;};', 'ExpectedType', '{'],
  ['using T=[int];', 'ExpectedType', '['],
  ['using T=int', 'ExpectedAliasSemicolon', ''], ['using T=int[3];', 'ExpectedAliasSemicolon', '['],
  ['using T=int(1);', 'ExpectedAliasSemicolon', '('], ['using T=ns.Type;', 'ExpectedAliasSemicolon', '.'],
  ['using T=ns::;', 'Expression', ';', { expressionError: 'ExpectedName' }],
  ['using T=@;', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['extern using T=int;', 'ExpectedType', 'using'], ['using T=int; import p;', 'MisplacedHeader', 'import'],
  ['using T=int; module other;', 'MisplacedHeader', 'module other'],
  ['int f(){using T=int;}', 'Statement', 'using', { statementError: 'Expression', expressionError: 'ExpectedExpression' }],
  ['int f(){return "old";} namespace n{using T=;}', 'ExpectedType', ';}'],
]) {
  const input = 'module m; ' + text;
  const start = marker === ';}' ? input.lastIndexOf(marker) : marker ? input.indexOf(marker, 10) : input.length;
  const length = marker && /^[A-Za-z]/.test(marker) ? marker.split(' ')[0].length : marker === '::' ? 2 : undefined;
  bad(input, error, start, length, nested);
}
rendered('full alias arena and no function count', { functions: Array.from({ length: 1023 }, () => alias('Int')) });
const aliasArenaOverflow = rendered('overflow alias arena', { functions: Array.from({ length: 1024 }, () => alias('Int')) });
fixtures.pop(); let finalAlias = aliasArenaOverflow.tree.items; while (finalAlias.next) finalAlias = finalAlias.next;
bad(aliasArenaOverflow.input, 'TooManyNodes', finalAlias.start, finalAlias.length);
rendered('alias and parameter shared arena', { functions: [alias('Int'), fn({ external: true,
  parameters: Array.from({ length: 1021 }, () => parameter('Int')) })] });
const aliasParameterOverflow = rendered('overflow alias and parameter arena', { functions: [alias('Int'), fn({ external: true,
  parameters: Array.from({ length: 1022 }, () => parameter('Int')) })] });
fixtures.pop(); let aliasLastParameter = aliasParameterOverflow.tree.items.next.items; while (aliasLastParameter.next) aliasLastParameter = aliasLastParameter.next;
bad(aliasParameterOverflow.input, 'TooManyNodes', aliasLastParameter.start, aliasLastParameter.length);
rendered('full alias target expression arena', { functions: [alias('Named', { typeName: Array(2048).fill('x').join('::') })] });
const aliasTargetOverflow = rendered('overflow alias target arena', { functions: [alias('Named', { typeName: Array(2049).fill('x').join('::') })] });
fixtures.pop(); let aliasLastSegment = aliasTargetOverflow.tree.items.typeName; while (aliasLastSegment.right) aliasLastSegment = aliasLastSegment.right;
bad(aliasTargetOverflow.input, 'Expression', aliasLastSegment.start, 1, { expressionError: 'TooManyNodes' });
rendered('alias expression budget after function body', { functions: [fn({ body: block([{ kind: 'Return', value: { kind: 'Chain', count: 2046 } }]) }),
  namespace('n', [alias('Named', { typeName: 'T' })])] });
const aliasExpressionOverflow = rendered('overflow alias expression budget after body', { functions: [fn({ body: block([{ kind: 'Return', value: { kind: 'Chain', count: 2046 } }]) }),
  namespace('n', [alias('Named', { typeName: 'ns::T' })])] });
fixtures.pop(); const aliasMissing = aliasExpressionOverflow.tree.items.next.items.typeName.right;
bad(aliasExpressionOverflow.input, 'Expression', aliasMissing.start, 1, { expressionError: 'TooManyNodes' });
rendered('aliases do not consume function budget', { functions: [alias('Int'), namespace('n', [alias('Named'),
  ...Array.from({ length: 256 }, (_, i) => fn({ name: `f${i}`, external: true }))])] });
let deepestAlias = alias('Named'); for (let index = 0; index < 48; index++) deepestAlias = namespace('n', [deepestAlias]);
rendered('alias at maximum namespace depth', { functions: [deepestAlias] });

const generatedAliasStart = fixtures.length;
for (let index = 0; index < 32; index++) {
  const aliases = Array.from({ length: random(5) + 2 }, (_, i) => alias(types[random(7)], {
    name: `A${i}`, typeName: ['Forward', 'pkg::T', 'types::nested::Value'][random(3)], exported: !!random(2),
  }));
  rendered(`generated aliases ${index}`, { functions: [aliases[0], namespace('n', [
    ...aliases.slice(1), fn({ type: 'Named', typeName: 'A1', parameters: [parameter('Named', { typeName: 'A0' })],
      body: block([{ kind: 'Return', value: { kind: 'Text', text: `alias${String.fromCharCode(random(256))}` } }]) }),
  ]), namespace('n', [alias('Named', { name: 'Forward', typeName: 'A0' })])] });
}
const generatedAliasNodes = fixtures.slice(generatedAliasStart).flatMap(f => flatten([f.tree], ['items', 'next']).nodes);
for (const type of types) assert.ok(generatedAliasNodes.some(n => n.kind === 'Alias' && n.declaredType === type), `missing generated alias ${type}`);
for (const exported of [false, true]) assert.ok(generatedAliasNodes.some(n => n.kind === 'Alias' && n.exported === exported), `missing alias visibility ${exported}`);

for (const type of types) for (const kind of ['Constant', 'Static']) for (const exported of [false, true]) for (const scoped of [false, true]) {
  const item = storage(kind, type, { exported });
  rendered(`global ${kind} ${type} ${exported} ${scoped}`, { functions: [scoped ? namespace('n', [item]) : item] });
}
for (const type of types) for (const exported of [false, true]) for (const scoped of [false, true]) {
  const item = storage('Static', type, { array: integer(3), exported });
  rendered(`static array ${type} ${exported} ${scoped}`, { functions: [scoped ? namespace('n', [item]) : item] });
}
for (const gap of ['\n', '\t', '\r', '/*gap*/', '//gap\n']) rendered(`global trivia ${JSON.stringify(gap)}`, { functions: [
  storage('Constant', 'String', { exported: true, value: { kind: 'Text', text: 'a\0\xff' } }),
  namespace('n', [storage('Static', 'Named', { typeName: 'pkg::Record', array: named('size') })]),
] }, { gap, leading: '\n/*lead\xff*/\t', trailing: '\n//end\xff' });
for (const name of ['constructor', '__proto__', 'Static', 'constX']) rendered(`global identifier ${name}`, { functions: [storage('Static', 'Int', { name })] });
rendered('storage is syntax only and strings survive scopes', { imports: [{ path: 'missing.types', alias: 'types' }], functions: [
  storage('Constant', 'String', { name: 'first', value: { kind: 'Text', text: 'first\0\xff' } }),
  fn({ body: block([local('Int', { name: 'value', immutable: true }), { kind: 'Return', value: { kind: 'Text', text: 'body\x80' } }]) }),
  alias('Named', { name: 'T', typeName: 'types::Record' }),
  namespace('n', [storage('Static', 'Named', { typeName: 'T', array: { kind: 'Bool', value: true }, exported: true })]),
  namespace('n', [storage('Constant', 'Void'), storage('Static', 'Auto', { value: named('unknown') })]),
  storage('Static', 'String', { name: 'first', value: { kind: 'Text', text: 'last' } }),
] });
rendered('let expressions share global and function arenas', { functions: [
  storage('Constant', 'Int', { value: letValue(integer(42)) }),
  namespace('n', [storage('Static', 'String', { value: letValue({ kind: 'Text', text: 'saved\0\xff' }) }),
    fn({ body: block([local('Auto', { value: letValue(named('unknown')) }),
      { kind: 'Return', value: letValue({ kind: 'Text', text: 'body\x80' }) }]) })]),
  storage('Static', 'Byte', { array: letValue(integer(3)) }),
] });
rendered('annotated bindings retain strings and qualified types across declarations', { functions: [
  storage('Constant', 'Int', { value: letValue(integer(42), { type: 'Int' }) }),
  namespace('n', [storage('Static', 'String', { value: letValue({ kind: 'Text', text: 'saved\0\xff' }, { type: 'String' }) }),
    fn({ body: block([local('Auto', { value: letValue(named('unknown'), { type: 'Named', typeName: 'types::Item' }) }),
      { kind: 'Return', value: letValue(named('unknown'), { type: 'Void' }) }]) })]),
] });
rendered('records retain fields and strings across declarations', { functions: [
  storage('Constant', 'Auto', { value: recordValue(integer(42), { type: 'Int' }) }),
  namespace('n', [storage('Static', 'Named', { typeName: 'Record', value: recordValue({ kind: 'Text', text: 'saved\0\xff' }, { type: 'String' }) }),
    fn({ body: block([local('Auto', { value: recordValue(recordValue(named('unknown'), { type: 'Named', typeName: 'types::Item' })) }),
      { kind: 'Return', value: { kind: 'Field', left: recordValue(letValue(integer(42))), field: 'x' } }]) })]),
] });
rendered('conditionals retain branches and strings across declarations', { functions: [
  storage('Constant', 'Auto', { value: conditional(named('a'), { kind: 'Text', text: 'yes\0\xff' }, { kind: 'Text', text: 'no\x80' }) }),
  namespace('n', [fn({ body: block([local('Auto', { value: conditional(named('b'), recordValue(integer(1)), recordValue(integer(2))) }),
    { kind: 'Return', value: conditional(named('c'), letValue(integer(3)), named('unknown')) }]) })]),
] });
rendered('function values stay in the expression arena across declarations', { functions: [
  storage('Constant', 'Auto', { value: functionValue([{ name: 'value', type: 'Named', typeName: 'types::Item' }], named('value'), { type: 'Named', typeName: 'types::Item' }) }),
  namespace('n', [fn({ body: block([local('Auto', { value: functionValue([], { kind: 'Text', text: 'retained\0\xff' }, { type: 'String' }) }),
    { kind: 'Return', value: functionValue([{ name: 'x', type: 'Int' }], conditional(named('ready'), named('x'), integer(0))) }]) })]),
] });
rendered('function types retain nested signatures across declarations', { functions: [
  storage('Constant', 'Auto', { value: letValue(named('callback'), functionType([functionType([{ type: 'Int' }]), { type: 'Named', typeName: 'types::Item' }])) }),
  namespace('n', [fn({ body: block([local('String', { value: { kind: 'Text', text: 'retained\0\xff' } }),
    { kind: 'Return', value: functionValue([{ name: 'callback', ...functionType([{ type: 'Int' }]) }], named('callback'), functionType([{ type: 'Int' }])) }]) })]),
] });
rendered('record types retain fields and strings across declarations', { functions: [
  storage('Constant', 'Auto', { value: letValue(recordValue({ kind: 'Text', text: 'saved\0\xff' }), recordType([{ name: 'x', type: 'String' }])) }),
  namespace('n', [fn({ body: block([local('Auto', { value: recordValue(named('unknown'), recordType()) }),
    { kind: 'Return', value: functionValue([{ name: 'input', ...recordType([{ name: 'callback', ...functionType([], recordType()) }]) }],
      named('input'), recordType([{ name: 'x', type: 'Named', typeName: 'types::Item' }])) }]) })]),
] });
rendered('list element links and strings survive declarations and namespaces', { functions: [
  storage('Constant', 'Auto', { value: listValue([{ kind: 'Text', text: 'saved\0\xff' }, recordValue(integer(42))], true) }),
  namespace('n', [storage('Static', 'Byte', { array: listValue([integer(3)]) }), fn({ body: block([
    local('Auto', { value: listValue([letValue(integer(1)), listValue([integer(2), integer(3)])]) }),
    { kind: 'Return', value: listValue([conditional(named('ready'), listValue(), listValue([integer(0)])), functionValue([], listValue())]) },
  ]) })]),
] });
rendered('list types retain strings and nested descriptors across declarations', { functions: [
  storage('Constant', 'Auto', { value: letValue(listValue([{ kind: 'Text', text: 'saved\0\xff' }]), listType({ type: 'String' })) }),
  namespace('n', [fn({ body: block([local('Auto', { value: recordValue(named('unknown'), listType(recordType([{ name: 'value', type: 'Named', typeName: 'types::Item' }]))) }),
    { kind: 'Return', value: functionValue([{ name: 'items', ...listType() }], listValue([named('items')]), listType(listType())) },
  ]) })]),
] });
rendered('list-type nodes fill the shared file arena', { functions: [
  storage('Constant', 'Auto', { value: letValue({ kind: 'Chain', count: 2042 }, listType()) }), fn(),
] });
const listTypeArenaOverflow = rendered('list-type arena overflow into later signature', { functions: [
  storage('Constant', 'Auto', { value: letValue({ kind: 'Chain', count: 2042 }, listType()) }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(listTypeArenaOverflow.input, 'Expression', listTypeArenaOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
const listTypeRootOverflow = rendered('list-type root allocation overflow after earlier declarations', { functions: [
  storage('Constant', 'Auto', { value: { kind: 'Chain', count: 2046 } }),
  storage('Constant', 'Auto', { value: functionValue([], integer(0), listType()) }),
] });
fixtures.pop(); bad(listTypeRootOverflow.input, 'Expression', listTypeRootOverflow.tree.items.next.expression.right.left.start, 1, { expressionError: 'TooManyNodes' });
rendered('lists fill the shared file expression arena', { functions: [
  storage('Constant', 'Auto', { value: listValue([{ kind: 'Chain', count: 2046 }]) }), fn(),
] });
const listArenaOverflow = rendered('list arena overflow into later signature', { functions: [
  storage('Constant', 'Auto', { value: listValue([{ kind: 'Chain', count: 2046 }]) }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(listArenaOverflow.input, 'Expression', listArenaOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
rendered('record-type nodes fill the shared file arena', { functions: [
  storage('Constant', 'Auto', { value: letValue({ kind: 'Chain', count: 2041 }, recordType([{ name: 'f', type: 'Int' }])) }), fn(),
] });
const recordTypeArenaOverflow = rendered('record-type arena overflow into later signature', { functions: [
  storage('Constant', 'Auto', { value: letValue({ kind: 'Chain', count: 2041 }, recordType([{ name: 'f', type: 'Int' }])) }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(recordTypeArenaOverflow.input, 'Expression', recordTypeArenaOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
const recordTypeRootOverflow = rendered('record-type root allocation overflow after earlier declarations', { functions: [
  storage('Constant', 'Auto', { value: { kind: 'Chain', count: 2046 } }),
  storage('Constant', 'Auto', { value: functionValue([], integer(0), recordType()) }),
] });
fixtures.pop(); bad(recordTypeRootOverflow.input, 'Expression', recordTypeRootOverflow.tree.items.next.expression.right.left.start, 1, { expressionError: 'TooManyNodes' });
rendered('function-type nodes fill the shared file arena', { functions: [
  storage('Constant', 'Auto', { value: letValue({ kind: 'Chain', count: 2042 }, functionType()) }), fn(),
] });
const typeArenaOverflow = rendered('function-type arena overflow into signature', { functions: [
  storage('Constant', 'Auto', { value: letValue({ kind: 'Chain', count: 2042 }, functionType()) }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(typeArenaOverflow.input, 'Expression', typeArenaOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
rendered('function signatures fill the shared file arena', { functions: [
  storage('Constant', 'Auto', { value: functionValue([], { kind: 'Chain', count: 2044 }) }), fn(),
] });
const functionValueOverflow = rendered('function value arena overflow into signature', { functions: [
  storage('Constant', 'Auto', { value: functionValue([], { kind: 'Chain', count: 2044 }) }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(functionValueOverflow.input, 'Expression', functionValueOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
rendered('function expressions do not consume declaration function count', { functions: [
  storage('Constant', 'Auto', { value: functionValue([], integer(0)) }), ...Array.from({ length: 256 }, (_, i) => fn({ name: `f${i}`, external: true })),
] });
rendered('conditional branch pairs fill the shared file arena', { functions: [
  storage('Constant', 'Auto', { value: conditional(named('a'), integer(0), { kind: 'Chain', count: 2043 }) }), fn(),
] });
const conditionalArenaOverflow = rendered('conditional arena overflow into signature', { functions: [
  storage('Constant', 'Auto', { value: conditional(named('a'), integer(0), { kind: 'Chain', count: 2043 }) }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(conditionalArenaOverflow.input, 'Expression', conditionalArenaOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
rendered('records fill the shared file expression arena', { functions: [
  storage('Constant', 'Auto', { value: recordValue({ kind: 'Chain', count: 2045 }) }), fn(),
] });
const recordArenaOverflow = rendered('record arena overflow into signature', { functions: [
  storage('Constant', 'Auto', { value: recordValue({ kind: 'Chain', count: 2045 }) }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(recordArenaOverflow.input, 'Expression', recordArenaOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
rendered('binding annotations fill the shared file expression arena', { functions: [
  storage('Constant', 'Int', { value: letValue({ kind: 'Chain', count: 2043 }, { type: 'Int' }) }), fn(),
] });
const annotationArenaOverflow = rendered('annotation arena overflow into signature', { functions: [
  storage('Constant', 'Int', { value: letValue({ kind: 'Chain', count: 2043 }, { type: 'Int' }) }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(annotationArenaOverflow.input, 'Expression', annotationArenaOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
for (const [text, error, marker, nested] of [
  ['const int result=let x 1; in x;', 'Expression', '1', { expressionError: 'ExpectedAssign' }],
  ['const string text="old"; int f(){return let x=; in x;}', 'Statement', '; in x',
    { statementError: 'Expression', expressionError: 'ExpectedExpression' }],
  ['const int result=let x:=1; in x;', 'Expression', '=1', { expressionError: 'ExpectedType' }],
  ['const string text="old"; int f(){return let x:ns::=1; in x;}', 'Statement', '=1',
    { statementError: 'Expression', expressionError: 'ExpectedName' }],
  ['const auto value={x:=1;};', 'Expression', '=1', { expressionError: 'ExpectedType' }],
  ['const string text="old"; int f(){return {x=;};}', 'Statement', ';};',
    { statementError: 'Expression', expressionError: 'ExpectedExpression' }],
  ['const auto value=if a 1 else 2;', 'Expression', '1', { expressionError: 'ExpectedThen' }],
  ['const string text="old"; int f(){return if a then "yes";}', 'Statement', ';}',
    { statementError: 'Expression', expressionError: 'ExpectedElse' }],
  ['const auto value=fn(x):int=>x;', 'Expression', ')', { expressionError: 'ExpectedColon' }],
  ['const string text="old"; int f(){return fn():int=>;}', 'Statement', ';}',
    { statementError: 'Expression', expressionError: 'ExpectedExpression' }],
  ['const string text="old"; int f(){return fn(f:fn(int,):int):int=>0;}', 'Statement', '):',
    { statementError: 'Expression', expressionError: 'ExpectedType' }],
  ['const auto value=let x:{f:int}=0; in x;', 'Expression', '}', { expressionError: 'ExpectedTypeSemicolon' }],
  ['const string text="old"; int f(){return fn(x:{f:;}):int=>0;}', 'Statement', ';}',
    { statementError: 'Expression', expressionError: 'ExpectedType' }],
  ['const string text="old"; int f(){return fn(x:{f:@;}):int=>0;}', 'Statement', '@',
    { statementError: 'Expression', expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['const auto value=[1 2];', 'Expression', '2', { expressionError: 'ExpectedClose' }],
  ['const string text="old"; int f(){return [1,,2];}', 'Statement', ',2',
    { statementError: 'Expression', expressionError: 'ExpectedExpression' }],
  ['const string text="old"; int f(){return [1,@];}', 'Statement', '@',
    { statementError: 'Expression', expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['const auto value=let x:[]=[]; in x;', 'Expression', ']', { expressionError: 'ExpectedType' }],
  ['const string text="old"; int f(){return fn(x:[int,]):int=>0;}', 'Statement', ',',
    { statementError: 'Expression', expressionError: 'ExpectedClose' }],
  ['const string text="old"; int f(){return fn(x:[@]):int=>0;}', 'Statement', '@',
    { statementError: 'Expression', expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
]) {
  const input = 'module m; ' + text;
  bad(input, error, input.indexOf(marker, 10), 1, nested);
}
let nestedLets = integer(0);
for (let index = 0; index < 44; index++) nestedLets = { kind: 'Let', bindings: [], body: nestedLets };
rendered('maximum namespace, body and let depth', { functions: [namespace('n', [fn({ body: block([{ kind: 'Return', value: nestedLets }]) })])] });
const letDepthOverflow = rendered('overflow namespace, body and let depth', { functions: [namespace('n', [fn({
  body: block([{ kind: 'Return', value: { kind: 'Let', bindings: [], body: nestedLets } }]),
})])] });
fixtures.pop(); let letLeaf = letDepthOverflow.tree.items.items.body.body.expression;
while (letLeaf.kind === 'Let') letLeaf = letLeaf.right;
bad(letDepthOverflow.input, 'Statement', letLeaf.start, 1, { statementError: 'TooDeep', expressionError: 'TooDeep' });
let nestedRecords = integer(0);
for (let index = 0; index < 44; index++) nestedRecords = recordValue(nestedRecords);
rendered('maximum namespace, body and record depth', { functions: [namespace('n', [fn({ body: block([{ kind: 'Return', value: nestedRecords }]) })])] });
const recordDepthOverflow = rendered('overflow namespace, body and record depth', { functions: [namespace('n', [fn({
  body: block([{ kind: 'Return', value: recordValue(nestedRecords) }]),
})])] });
fixtures.pop(); let recordLeaf = recordDepthOverflow.tree.items.items.body.body.expression;
while (recordLeaf.kind === 'Record') recordLeaf = recordLeaf.left.left;
bad(recordDepthOverflow.input, 'Statement', recordLeaf.start, 1, { statementError: 'TooDeep', expressionError: 'TooDeep' });
let nestedLists = integer(0);
for (let index = 0; index < 44; index++) nestedLists = listValue([nestedLists]);
rendered('maximum namespace, body and list element depth', { functions: [namespace('n', [fn({ body: block([{ kind: 'Return', value: nestedLists }]) })])] });
const listDepthOverflow = rendered('overflow namespace, body and list element depth', { functions: [namespace('n', [fn({
  body: block([{ kind: 'Return', value: listValue([nestedLists]) }]),
})])] });
fixtures.pop(); let listLeaf = listDepthOverflow.tree.items.items.body.body.expression;
while (listLeaf.kind === 'List') listLeaf = listLeaf.left;
bad(listDepthOverflow.input, 'Statement', listLeaf.start, 1, { statementError: 'TooDeep', expressionError: 'TooDeep' });
let nestedConditionals = integer(0);
for (let index = 0; index < 44; index++) nestedConditionals = conditional(named('a'), nestedConditionals, integer(0));
rendered('maximum namespace, body and conditional depth', { functions: [namespace('n', [fn({ body: block([{ kind: 'Return', value: nestedConditionals }]) })])] });
const conditionalDepthOverflow = rendered('overflow namespace, body and conditional depth', { functions: [namespace('n', [fn({
  body: block([{ kind: 'Return', value: conditional(named('a'), nestedConditionals, integer(0)) }]),
})])] });
fixtures.pop(); let conditionalLeaf = conditionalDepthOverflow.tree.items.items.body.body.expression;
while (conditionalLeaf.right.left.kind === 'If') conditionalLeaf = conditionalLeaf.right.left;
bad(conditionalDepthOverflow.input, 'Statement', conditionalLeaf.left.start, 1, { statementError: 'TooDeep', expressionError: 'TooDeep' });
let nestedFunctionValues = integer(0);
for (let index = 0; index < 44; index++) nestedFunctionValues = functionValue([], nestedFunctionValues);
rendered('maximum namespace, body and function expression depth', { functions: [namespace('n', [fn({ body: block([{ kind: 'Return', value: nestedFunctionValues }]) })])] });
const functionDepthOverflow = rendered('overflow namespace, body and function expression depth', { functions: [namespace('n', [fn({
  body: block([{ kind: 'Return', value: functionValue([], nestedFunctionValues) }]),
})])] });
fixtures.pop(); let functionLeaf = functionDepthOverflow.tree.items.items.body.body.expression;
while (functionLeaf.kind === 'Function') functionLeaf = functionLeaf.right.right;
bad(functionDepthOverflow.input, 'Statement', functionLeaf.start, 1, { statementError: 'TooDeep', expressionError: 'TooDeep' });
let nestedFunctionType = { type: 'Int' };
for (let index = 0; index < 44; index++) nestedFunctionType = functionType([], nestedFunctionType);
rendered('maximum namespace, body and function-type depth', { functions: [namespace('n', [fn({ body: block([
  { kind: 'Return', value: functionValue([], integer(0), nestedFunctionType) },
]) })])] });
const typeDepthOverflow = rendered('overflow namespace, body and function-type depth', { functions: [namespace('n', [fn({ body: block([
  { kind: 'Return', value: functionValue([], integer(0), functionType([], nestedFunctionType)) },
]) })])] });
fixtures.pop(); let typeLeaf = typeDepthOverflow.tree.items.items.body.body.expression.right.left;
while (typeLeaf.right.value === 8) typeLeaf = typeLeaf.right;
bad(typeDepthOverflow.input, 'Statement', typeLeaf.start, 2, { statementError: 'TooDeep', expressionError: 'TooDeep' });
let nestedRecordType = { type: 'Int' };
for (let index = 0; index < 44; index++) nestedRecordType = recordType([{ name: 'f', ...nestedRecordType }]);
rendered('maximum namespace, body and record-type depth', { functions: [namespace('n', [fn({ body: block([
  { kind: 'Return', value: functionValue([], integer(0), nestedRecordType) },
]) })])] });
const recordTypeDepthOverflow = rendered('overflow namespace, body and record-type depth', { functions: [namespace('n', [fn({ body: block([
  { kind: 'Return', value: functionValue([], integer(0), recordType([{ name: 'f', ...nestedRecordType }])) },
]) })])] });
fixtures.pop(); let recordTypeLeaf = recordTypeDepthOverflow.tree.items.items.body.body.expression.right.left;
while (recordTypeLeaf.left.left.value === 9) recordTypeLeaf = recordTypeLeaf.left.left;
bad(recordTypeDepthOverflow.input, 'Statement', recordTypeLeaf.start, 1, { statementError: 'TooDeep', expressionError: 'TooDeep' });
let nestedListType = { type: 'Int' };
for (let index = 0; index < 44; index++) nestedListType = listType(nestedListType);
rendered('maximum namespace, body and list-type depth', { functions: [namespace('n', [fn({ body: block([
  { kind: 'Return', value: functionValue([], integer(0), nestedListType) },
]) })])] });
const listTypeDepthOverflow = rendered('overflow namespace, body and list-type depth', { functions: [namespace('n', [fn({ body: block([
  { kind: 'Return', value: functionValue([], integer(0), listType(nestedListType)) },
]) })])] });
fixtures.pop(); let listTypeLeaf = listTypeDepthOverflow.tree.items.items.body.body.expression.right.left;
while (listTypeLeaf.left.value === 10) listTypeLeaf = listTypeLeaf.left;
bad(listTypeDepthOverflow.input, 'Statement', listTypeLeaf.start, 1, { statementError: 'TooDeep', expressionError: 'TooDeep' });
for (const [text, error, marker, nested] of [
  ['const int =1;', 'ExpectedGlobalName', '='], ['static int =1;', 'ExpectedGlobalName', '='],
  ['const int x;', 'ExpectedGlobalInitializer', ';'], ['static int x;', 'ExpectedGlobalInitializer', ';'],
  ['const int a[2];', 'ExpectedGlobalInitializer', '['], ['static int a[2]=0;', 'ArrayInitializer', '='],
  ['static int a[];', 'Expression', ']', { expressionError: 'ExpectedExpression' }],
  ['static int a[2;', 'ExpectedArrayClose', ';'], ['static int a[2][3];', 'ExpectedGlobalSemicolon', '[3]'],
  ['const int x=;', 'Expression', ';', { expressionError: 'ExpectedExpression' }],
  ['static int x=;', 'Expression', ';', { expressionError: 'ExpectedExpression' }],
  ['static int x=0', 'ExpectedGlobalSemicolon', ''], ['const int x=0,y=1;', 'ExpectedGlobalSemicolon', ','],
  ['static const int x=1;', 'ExpectedType', 'const'], ['const static int x=1;', 'ExpectedType', 'static'],
  ['extern static int x=1;', 'ExpectedType', 'static'], ['extern const int x=1;', 'ExpectedType', 'const'],
  ['const int x=@;', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['static int a[@];', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['int f(){return "old";}namespace n{static int a[2]=0;}', 'ArrayInitializer', '='],
  ['const int x=0;import p;', 'MisplacedHeader', 'import'], ['static int x=0;module other;', 'MisplacedHeader', 'module other'],
  ['int f(){static int x=1;}', 'Statement', 'static', { statementError: 'Expression', expressionError: 'ExpectedExpression' }],
]) {
  const input = 'module m; ' + text, start = marker ? input.indexOf(marker, 10) : input.length;
  const length = marker && /^[A-Za-z]/.test(marker) ? marker.split(' ')[0].length : undefined;
  bad(input, error, start, length, nested);
}
// Replay is covered by smaller fixtures; full-capacity globals need one parse
// per VM invocation to keep the unchanged 10-million-instruction budget.
rendered('full global arena without function count', { functions: Array.from({ length: 1023 }, () => storage('Constant', 'Int', { name: 'x', value: integer(0) })) }).passes = 1;
const globalArenaOverflow = rendered('overflow global arena', { functions: Array.from({ length: 1024 }, () => storage('Constant', 'Int', { name: 'x', value: integer(0) })) });
fixtures.pop(); let lastGlobal = globalArenaOverflow.tree.items; while (lastGlobal.next) lastGlobal = lastGlobal.next;
bad(globalArenaOverflow.input, 'TooManyNodes', lastGlobal.start, lastGlobal.length);
fixtures.at(-1).passes = 1;
rendered('full static array expression arena', { functions: [storage('Static', 'Int', { array: { kind: 'Chain', count: 2047 } })] });
const arrayArenaOverflow = rendered('overflow static array expression arena', { functions: [storage('Static', 'Int', { array: { kind: 'Chain', count: 2048 } })] });
fixtures.pop(); bad(arrayArenaOverflow.input, 'Expression', arrayArenaOverflow.tree.items.array.start, 2, { expressionError: 'TooManyNodes' });
rendered('global expression budget after body', { functions: [fn({ body: block([{ kind: 'Return', value: { kind: 'Chain', count: 2046 } }]) }),
  namespace('n', [storage('Constant', 'Int', { value: named('x') })])] });
const globalExpressionOverflow = rendered('overflow global expression budget after body', { functions: [fn({ body: block([{ kind: 'Return', value: { kind: 'Chain', count: 2046 } }]) }),
  namespace('n', [storage('Constant', 'Int', { value: named('ns::x') })])] });
fixtures.pop(); bad(globalExpressionOverflow.input, 'Expression', globalExpressionOverflow.tree.items.next.items.expression.right.start, 1, { expressionError: 'TooManyNodes' });
rendered('body types share global expression budget', { functions: [storage('Static', 'Int', { value: { kind: 'Chain', count: 2046 } }), fn({ type: 'Named', typeName: 'T' })] });
const afterGlobalOverflow = rendered('overflow body type after global', { functions: [storage('Static', 'Int', { value: { kind: 'Chain', count: 2046 } }), fn({ type: 'Named', typeName: 'ns::T' })] });
fixtures.pop(); bad(afterGlobalOverflow.input, 'Expression', afterGlobalOverflow.tree.items.next.typeName.right.start, 1, { expressionError: 'TooManyNodes' });
rendered('globals do not consume function budget', { functions: [storage('Constant', 'Int'), namespace('n', [storage('Static', 'Int', { array: integer(2) }),
  ...Array.from({ length: 256 }, (_, i) => fn({ name: `f${i}`, external: true }))])] });
for (const array of [false, true]) {
  let deepest = storage(array ? 'Static' : 'Constant', 'Int', array ? { array: integer(1) } : {});
  for (let index = 0; index < 47; index++) deepest = namespace('n', [deepest]);
  rendered(`global maximum syntax depth ${array}`, { functions: [deepest] });
  const overflow = rendered(`overflow global syntax depth ${array}`, { functions: [namespace('n', [deepest])] });
  fixtures.pop(); let global = overflow.tree.items; while (global.kind === 'Namespace') global = global.items;
  const missing = global.array ?? global.expression;
  bad(overflow.input, 'TooDeep', missing.start, missing.length, { expressionError: 'TooDeep' });
}

const generatedGlobalStart = fixtures.length;
for (let index = 0; index < 32; index++) {
  const globals = Array.from({ length: random(5) + 2 }, (_, i) => {
    const kind = random(2) ? 'Constant' : 'Static';
    const leaves = [integer(random(100)), { kind: 'Bool', value: !!random(2) }, named('ns::size'), { kind: 'Text', text: `g${String.fromCharCode(random(256))}` }];
    return storage(kind, types[random(7)], { name: `v${i}`, exported: !!random(2),
      array: kind === 'Static' && random(2) ? leaves[random(3)] : null, value: leaves[random(4)] });
  });
  rendered(`generated globals ${index}`, { functions: [globals[0], namespace('n', [
    ...globals.slice(1), alias('Int'), fn({ body: block([{ kind: 'Return', value: value() }]) }),
  ]), namespace('n', [storage('Static', 'String', { value: { kind: 'Text', text: 'retained' } })])] });
}
const generatedGlobalArenas = fixtures.slice(generatedGlobalStart).map(f => arenas(f.tree));
const generatedGlobalNodes = generatedGlobalArenas.flatMap(a => a.f.nodes);
for (const kind of ['Constant', 'Static']) for (const type of types) assert.ok(generatedGlobalNodes.some(n => n.kind === kind && n.declaredType === type), `missing generated ${kind} ${type}`);
for (const exported of [false, true]) assert.ok(generatedGlobalNodes.some(n => ['Constant', 'Static'].includes(n.kind) && n.exported === exported), `missing global visibility ${exported}`);
assert.ok(generatedGlobalNodes.some(n => n.kind === 'Static' && n.array), 'generated storage must cover static arrays');
for (const kind of ['Integer', 'Bool', 'Name', 'Text']) assert.ok(generatedGlobalArenas.some(a => a.e.nodes.some(n => n.kind === kind)), `missing generated global ${kind} leaf`);

for (const type of [undefined, ...types]) for (const exported of [false, true]) for (const scoped of [false, true]) {
  const item = fileBinding({ type, typeName: 'pkg::types::Item', exported });
  rendered(`file binding ${type ?? 'inferred'} ${exported} ${scoped}`, { functions: [scoped ? namespace('n', [item]) : item] });
}
rendered('declarative bindings compose with all expression and type forms', { imports: [{ path: 'missing.types', alias: 'types' }], functions: [
  fileBinding({ name: 'items', ...listType(recordType([{ name: 'value', type: 'Int' }])), value: listValue([recordValue(integer(42))]) }),
  fileBinding({ name: 'callback', exported: true, ...functionType([listType()], listType()), value: functionValue([
    { name: 'values', ...listType() },
  ], conditional(named('ready'), named('values'), listValue()), listType()) }),
  namespace('n', [fileBinding({ name: 'saved', type: 'String', value: { kind: 'Text', text: 'saved\0\xff' } }),
    alias('Named', { typeName: 'types::Item' }), storage('Static', 'Byte', { array: integer(3) }),
    fn({ body: block([{ kind: 'Return', value: letValue(named('saved'), { type: 'String' }) }]) })]),
  namespace('n', [fileBinding({ name: 'last', exported: true, ...recordType([{ name: 'text', type: 'String' }]),
    value: recordValue({ kind: 'Text', text: 'last\x80' }) })]),
] });
rendered('duplicate, forward, recursive and incompatible file bindings stay syntax only', { functions: [
  fileBinding({ name: 'x', value: named('later'), type: 'Void' }), fileBinding({ name: 'x', value: named('x') }),
  fileBinding({ name: 'later', value: named('unknown'), type: 'Auto', exported: true }),
] });
for (const name of ['constructor', '__proto__', 'toString', 'Let', 'let0']) rendered(`file binding identifier ${name}`, { functions: [fileBinding({ name })] });
for (const gap of ['\n', '\t', '\r', '/*gap*/', '//gap\n']) rendered(`file binding trivia ${JSON.stringify(gap)}`, { functions: [
  fileBinding({ name: 'first', exported: true, type: 'Named', typeName: 'types::Item' }),
  namespace('n', [fileBinding({ name: 'second', value: { kind: 'Text', text: 'kept\0\xff' } })]),
] }, { gap, leading: '\n/*before\xff*/\t', trailing: '\n//after\xff' });
for (let index = 0; index < 32; ++index) rendered(`generated file bindings ${index}`, { functions: [
  fileBinding({ name: 'first', exported: !!random(2), type: types[index % types.length], typeName: 'pkg::Item', value: value() }),
  namespace('n', [fileBinding({ name: 'nested', ...listType(index % 2 ? { type: 'String' } : recordType([{ name: 'value', type: 'Int' }])),
    value: listValue([value(), recordValue(value())]) }), fn({ body: block([{ kind: 'Return', value: value() }]) })]),
  fileBinding({ name: 'last', value: functionValue([{ name: 'x', ...listType() }], letValue(named('x')), listType()),
    ...functionType([listType()], listType()), exported: !!random(2) }),
] });
for (const [text, error, marker, nested] of [
  ['let', 'Expression', '', { expressionError: 'ExpectedName' }],
  ['let int=1;', 'Expression', 'int', { expressionError: 'ExpectedName' }],
  ['let x', 'Expression', '', { expressionError: 'ExpectedAssign' }],
  ['let x;', 'Expression', ';', { expressionError: 'ExpectedAssign' }],
  ['let x::y=1;', 'Expression', '::', { expressionError: 'ExpectedAssign' }],
  ['let x.y=1;', 'Expression', '.', { expressionError: 'ExpectedAssign' }],
  ['let {x}=1;', 'Expression', '{', { expressionError: 'ExpectedName' }],
  ['let x[2]=0;', 'Expression', '[', { expressionError: 'ExpectedAssign' }],
  ['let x:=1;', 'Expression', '=', { expressionError: 'ExpectedType' }],
  ['let x:[int,]=[];', 'Expression', ',', { expressionError: 'ExpectedClose' }],
  ['let x:{f:int}=0;', 'Expression', '}', { expressionError: 'ExpectedTypeSemicolon' }],
  ['let x=;', 'Expression', ';', { expressionError: 'ExpectedExpression' }],
  ['let x=1', 'Expression', '', { expressionError: 'ExpectedSemicolon' }],
  ['let x=1 in x;', 'Expression', 'in', { expressionError: 'ExpectedSemicolon' }],
  ['let x=1,y=2;', 'Expression', ',', { expressionError: 'ExpectedSemicolon' }],
  ['let x=1; in x', 'ExpectedType', 'in'],
  ['let x=1; y=2;', 'ExpectedName', '=2'],
  ['const let x=1;', 'ExpectedType', 'let'], ['extern let x=1;', 'ExpectedType', 'let'],
  ['namespace n{let x=0}', 'Expression', '}', { expressionError: 'ExpectedSemicolon' }],
  ['namespace n{let x=0;', 'ExpectedNamespaceClose', ''],
  ['pub let x=0; import p;', 'MisplacedHeader', 'import'],
  ['namespace n{let x=0; import p;}', 'MisplacedHeader', 'import'],
  ['let x=0; module n;', 'MisplacedHeader', 'module'],
  ['let saved="old"; pub let x=@;', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['let @', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['let saved="old"; let x:[@]=[];', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['let saved="old"; let x="\\q";', 'Expression', '"\\q"', { expressionError: 'Lexical', lexical: 'UnsupportedEscape' }],
  ['let saved="old"; let x=if true then 1;', 'Expression', '1;', { expressionError: 'ExpectedElse' }],
]) {
  const input = 'module m; ' + text;
  let start = marker ? input.indexOf(marker, 10) : input.length;
  if (marker === '1;') start++;
  const length = marker === '::' ? 2 : marker === '"\\q"' ? 3 : marker && /^[A-Za-z]+$/.test(marker) ? marker.length : marker ? 1 : 0;
  bad(input, error, start, length, nested);
}
// Large binding sets use one parse per VM run, keeping its instruction budget.
const fullBindingArena = rendered('full declaration arena with file bindings', { functions: Array.from({ length: 1023 }, () => fileBinding({ value: integer(0) })) });
fullBindingArena.passes = 1;
// More assertions per helper keep this model below Stage 0's 256-function limit.
fullBindingArena.chunkSize = 32;
const fileBindingArenaOverflow = rendered('overflow file binding declaration arena', { functions: Array.from({ length: 1024 }, () => fileBinding({ value: integer(0) })) });
fixtures.pop(); let finalFileBinding = fileBindingArenaOverflow.tree.items; while (finalFileBinding.next) finalFileBinding = finalFileBinding.next;
bad(fileBindingArenaOverflow.input, 'TooManyNodes', finalFileBinding.start, 3); fixtures.at(-1).passes = 1;
rendered('file bindings share declaration parameter arena', { functions: [fileBinding(), fn({ external: true,
  parameters: Array.from({ length: 1021 }, () => parameter('Int')) })] });
const bindingParameterOverflow = rendered('overflow binding and parameter arena', { functions: [fileBinding(), fn({ external: true,
  parameters: Array.from({ length: 1022 }, () => parameter('Int')) })] });
fixtures.pop(); let bindingLastParameter = bindingParameterOverflow.tree.items.next.items; while (bindingLastParameter.next) bindingLastParameter = bindingLastParameter.next;
bad(bindingParameterOverflow.input, 'TooManyNodes', bindingLastParameter.start, bindingLastParameter.length);
rendered('file binding wrapper fills the expression arena', { functions: [fileBinding({ value: { kind: 'Chain', count: 2046 } }), fn()] });
const bindingWrapperOverflow = rendered('overflow expression binding wrapper', { functions: [fileBinding({ value: { kind: 'Chain', count: 2047 } })] });
fixtures.pop(); bad(bindingWrapperOverflow.input, 'Expression', bindingWrapperOverflow.tree.items.expression.start, 5, { expressionError: 'TooManyNodes' });
const afterBindingOverflow = rendered('overflow later signature after file binding', { functions: [
  fileBinding({ value: { kind: 'Chain', count: 2046 } }), fn({ type: 'Named', typeName: 'T' }),
] });
fixtures.pop(); bad(afterBindingOverflow.input, 'Expression', afterBindingOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
rendered('file bindings preserve strings at a full shared expression arena', { functions: [
  fileBinding({ value: { kind: 'Text', text: 'retained\0\xff' } }), fileBinding({ value: { kind: 'Chain', count: 2044 } }),
] });
const bindingTypeOverflow = rendered('overflow file binding type after earlier expressions', { functions: [
  storage('Constant', 'Auto', { value: { kind: 'Chain', count: 2047 } }), fileBinding({ ...listType(), value: listValue() }),
] });
fixtures.pop(); bad(bindingTypeOverflow.input, 'Expression', bindingTypeOverflow.tree.items.next.expression.right.start, 1, { expressionError: 'TooManyNodes' });
rendered('file bindings do not consume function count', { functions: [
  fileBinding({ value: functionValue([], integer(42)) }), ...Array.from({ length: 256 }, (_, i) => fn({ name: `f${i}`, external: true })),
] });
rendered('file bindings do not consume statement arena', { functions: [fileBinding(), fn({ body: block(Array.from({ length: 1023 }, empty)) })] });
let deepestBinding = fileBinding({ value: integer(0) });
for (let index = 0; index < 46; ++index) deepestBinding = namespace('n', [deepestBinding]);
rendered('file binding maximum namespace and initializer depth', { functions: [deepestBinding] });
const bindingInitializerDepthOverflow = rendered('overflow namespace and binding initializer depth', { functions: [namespace('n', [deepestBinding])] });
fixtures.pop(); let deepBinding = bindingInitializerDepthOverflow.tree.items; while (deepBinding.kind === 'Namespace') deepBinding = deepBinding.items;
bad(bindingInitializerDepthOverflow.input, 'TooDeep', deepBinding.expression.left.start, 1, { expressionError: 'TooDeep' });
const bindingEntryDepthOverflow = rendered('overflow binding entry after namespaces', { functions: [namespace('n', [namespace('n', [deepestBinding])])] });
fixtures.pop(); let enteredBinding = bindingEntryDepthOverflow.tree.items; while (enteredBinding.kind === 'Namespace') enteredBinding = enteredBinding.items;
bad(bindingEntryDepthOverflow.input, 'TooDeep', enteredBinding.start, 3, { expressionError: 'TooDeep' });
for (const type of ['List', 'Record', 'Function']) {
  let annotation = { type: 'Int' };
  for (let index = 0; index < 46; ++index) annotation = type === 'List' ? listType(annotation) : type === 'Record' ? recordType([{ name: 'f', ...annotation }]) : functionType([], annotation);
  rendered(`maximum namespace, binding and ${type} type depth`, { functions: [namespace('n', [fileBinding({ ...annotation, value: integer(0) })])] });
  const extra = type === 'List' ? listType(annotation) : type === 'Record' ? recordType([{ name: 'f', ...annotation }]) : functionType([], annotation);
  const overflow = rendered(`overflow binding ${type} type depth`, { functions: [namespace('n', [fileBinding({ ...extra, value: integer(0) })])] });
  fixtures.pop(); let leaf = overflow.tree.items.items.expression.right;
  const child = node => type === 'List' ? node.left : type === 'Record' ? node.left.left : node.right;
  while (child(leaf).kind === 'Type' && child(leaf).value !== 1) leaf = child(leaf);
  bad(overflow.input, 'TooDeep', leaf.start, type === 'Function' ? 2 : 1, { expressionError: 'TooDeep' });
}

for (const type of types) for (const exported of [false, true]) for (const scoped of [false, true]) {
  const item = typeDeclaration(type, { typeName: 'pkg::types::Item', exported });
  rendered(`type declaration ${type} ${exported} ${scoped}`, { functions: [scoped ? namespace('n', [item]) : item] });
}
for (const target of [recordType(), listType(), functionType(),
  recordType([{ name: 'items', ...listType(recordType([{ name: 'value', type: 'Int' }])) },
    { name: 'callback', ...functionType([listType()], listType({ type: 'Named', typeName: 'types::Item' })) }])]) {
  for (const exported of [false, true]) rendered(`compound type declaration ${target.type} ${exported}`, { functions: [namespace('n', [typeDeclaration(target.type, { ...target, exported })])] });
}
rendered('type declarations compose with provisional bindings and legacy declarations', { imports: [{ path: 'missing.types', alias: 'types' }], functions: [
  fileBinding({ name: 'saved', type: 'String', value: { kind: 'Text', text: 'saved\0\xff' } }),
  typeDeclaration('Record', { ...recordType([{ name: 'value', type: 'Int' }]), exported: true }),
  fileBinding({ name: 'items', ...listType({ type: 'Named', typeName: 'Item' }), value: listValue([recordValue(integer(42))]) }),
  namespace('n', [typeDeclaration('Function', { name: 'Mapper', ...functionType([{ type: 'Named', typeName: 'Item' }], listType({ type: 'Named', typeName: 'types::Result' })) }),
    alias('Named', { typeName: 'Mapper' }), storage('Static', 'Byte', { array: integer(3) }), fn({ type: 'Named', typeName: 'Item' })]),
  namespace('n', [typeDeclaration('List', { name: 'Items', ...listType({ type: 'Named', typeName: 'Item' }), exported: true })]),
] });
rendered('type declarations do not resolve forward, duplicate or recursive targets', { functions: [
  typeDeclaration('Named', { name: 'First', typeName: 'Later' }), typeDeclaration('Named', { name: 'Later', typeName: 'First' }),
  typeDeclaration('Named', { name: 'Self', typeName: 'Self' }), typeDeclaration('Void', { name: 'First' }),
  typeDeclaration('Auto', { name: 'Later' }), typeDeclaration('Named', { typeName: 'missing::Type' }),
] });
for (const name of ['constructor', '__proto__', 'Type', 'type0', 'type_']) rendered(`type declaration identifier ${name}`, { functions: [typeDeclaration('Int', { name })] });
for (const gap of ['\n', '\t', '\r', '/*gap*/', '//gap\n']) rendered(`type declaration trivia ${JSON.stringify(gap)}`, { functions: [
  typeDeclaration('Named', { typeName: 'types::Item', exported: true }), namespace('n', [typeDeclaration('List', { ...listType() })]),
] }, { gap, leading: '\n/*before\xff*/\t', trailing: '\n//after\xff' });
for (let index = 0; index < 32; ++index) {
  const element = { type: types[index % types.length], typeName: 'types::Item' };
  const targets = [element, listType(element), recordType([{ name: 'field', ...element }]), functionType([listType(element)], recordType([{ name: 'result', ...element }]))];
  rendered(`generated type declarations ${index}`, { functions: [
    fileBinding({ value: { kind: 'Text', text: `saved${String.fromCharCode(random(256))}` } }),
    ...targets.map((target, part) => namespace(`n${part % 2}`, [typeDeclaration(target.type, { ...target, name: `T${part}`, exported: !!random(2) })])),
    fn({ type: 'Named', typeName: 'n0::T0' }),
  ] });
}
for (const [text, error, marker, nested] of [
  ['type', 'ExpectedAliasName', ''], ['type int=int;', 'ExpectedAliasName', 'int'],
  ['type type=int;', 'ExpectedAliasName', 'type=int'], ['type T', 'ExpectedAliasAssign', ''],
  ['type T::U=int;', 'ExpectedAliasAssign', '::'], ['type T.U=int;', 'ExpectedAliasAssign', '.'],
  ['type T:int;', 'ExpectedAliasAssign', ':'], ['type T=;', 'Expression', ';', { expressionError: 'ExpectedType' }],
  ['type T=int', 'ExpectedAliasSemicolon', ''], ['type T=int[3];', 'ExpectedAliasSemicolon', '['],
  ['type T=int(1);', 'ExpectedAliasSemicolon', '('], ['type T=fn():int=>42;', 'ExpectedAliasSemicolon', '=>'],
  ['type T={value=1;};', 'Expression', '=', { expressionError: 'ExpectedColon' }],
  ['type T={value:int};', 'Expression', '}', { expressionError: 'ExpectedTypeSemicolon' }],
  ['type T={value:int=1;};', 'Expression', '=1', { expressionError: 'ExpectedTypeSemicolon' }],
  ['type T=fn(int,):int;', 'Expression', ')', { expressionError: 'ExpectedType' }],
  ['type T=fn(x:int):int;', 'Expression', ':', { expressionError: 'ExpectedClose' }],
  ['type T=[];', 'Expression', ']', { expressionError: 'ExpectedType' }],
  ['type T=[int,];', 'Expression', ',', { expressionError: 'ExpectedClose' }],
  ['type T="value";', 'Expression', '"value"', { expressionError: 'ExpectedType' }],
  ['type T=42;', 'Expression', '42', { expressionError: 'ExpectedType' }],
  ['type T=const int;', 'Expression', 'const', { expressionError: 'ExpectedType' }],
  ['type T=ns::;', 'Expression', ';', { expressionError: 'ExpectedName' }],
  ['type T=ns::type;', 'Expression', 'type;', { expressionError: 'ExpectedName' }],
  ['const type T=int;', 'ExpectedType', 'type'], ['extern type T=int;', 'ExpectedType', 'type'],
  ['using T=fn(int):int;', 'ExpectedType', 'fn'],
  ['type T=int; import p;', 'MisplacedHeader', 'import'], ['type T=int; module n;', 'MisplacedHeader', 'module'],
  ['namespace n{type T=int;', 'ExpectedNamespaceClose', ''],
  ['int f(){type T=int;}', 'Statement', 'type', { statementError: 'Expression', expressionError: 'ExpectedExpression' }],
  ['let type=1;', 'Expression', 'type', { expressionError: 'ExpectedName' }],
  ['using type=int;', 'ExpectedAliasName', 'type'], ['int type(){}', 'ExpectedName', 'type'],
  ['namespace type{}', 'ExpectedNamespaceName', 'type'],
  ['let saved="old"; type T=@;', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['type @', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
  ['let saved="old"; type T=[@];', 'Expression', '@', { expressionError: 'Lexical', lexical: 'UnsupportedCharacter' }],
]) {
  const input = 'module m; ' + text;
  let start = marker ? input.indexOf(marker, 10) : input.length;
  if (text === 'type T={value=1;};') start = input.indexOf('=1');
  const length = marker === '::' || marker === '=>' || marker === '42' ? 2 : marker === '"value"' ? 7 : marker?.startsWith('type') ? 4 : marker && /^[A-Za-z]+$/.test(marker) ? marker.length : marker ? 1 : 0;
  bad(input, error, start, length, nested);
}
const fullTypeDeclarationArena = rendered('full declaration arena with primitive type declarations', { functions: Array.from({ length: 1023 }, () => typeDeclaration()) });
fullTypeDeclarationArena.passes = 1;
const typeDeclarationArenaOverflow = rendered('overflow type declaration arena', { functions: Array.from({ length: 1024 }, () => typeDeclaration()) });
fixtures.pop(); let finalTypeDeclaration = typeDeclarationArenaOverflow.tree.items; while (finalTypeDeclaration.next) finalTypeDeclaration = finalTypeDeclaration.next;
bad(typeDeclarationArenaOverflow.input, 'TooManyNodes', finalTypeDeclaration.start, 4); fixtures.at(-1).passes = 1;
rendered('type declarations do not consume function count', { functions: [typeDeclaration('Function', { ...functionType() }),
  ...Array.from({ length: 256 }, (_, i) => fn({ name: `f${i}`, external: true })),
] });
rendered('type declarations do not consume statement arena', { functions: [typeDeclaration(), fn({ body: block(Array.from({ length: 1023 }, empty)) })] });
rendered('type declaration target fills the expression arena', { functions: [typeDeclaration('Function', {
  ...functionType(Array.from({ length: 2046 }, () => ({ type: 'Int' }))),
})] });
const typeTargetOverflow = rendered('overflow type declaration result allocation', { functions: [typeDeclaration('Function', {
  ...functionType(Array.from({ length: 2047 }, () => ({ type: 'Int' }))),
})] });
fixtures.pop(); bad(typeTargetOverflow.input, 'Expression', typeTargetOverflow.tree.items.expression.right.start, 3, { expressionError: 'TooManyNodes' });
rendered('named type declaration target fills the expression arena', { functions: [typeDeclaration('Named', { typeName: Array(2047).fill('T').join('::') })] });
const namedTypeTargetOverflow = rendered('overflow named target descriptor allocation', { functions: [typeDeclaration('Named', { typeName: Array(2048).fill('T').join('::') })] });
fixtures.pop(); bad(namedTypeTargetOverflow.input, 'Expression', namedTypeTargetOverflow.tree.items.expression.start, 1, { expressionError: 'TooManyNodes' });
const fullTargetsAfterStrings = [fileBinding({ value: { kind: 'Text', text: 'retained\0\xff' } }), typeDeclaration('Function', {
  ...functionType(Array.from({ length: 2044 }, () => ({ type: 'Int' }))),
})];
rendered('type targets share the arena after strings', { functions: fullTargetsAfterStrings });
const laterTypeTargetOverflow = rendered('overflow type target after earlier declarations', { functions: [...fullTargetsAfterStrings, typeDeclaration()] });
fixtures.pop(); bad(laterTypeTargetOverflow.input, 'Expression', laterTypeTargetOverflow.tree.items.next.next.expression.start, 3, { expressionError: 'TooManyNodes' });
const laterSignatureTypeOverflow = rendered('overflow signature after type target', { functions: [typeDeclaration('Function', {
  ...functionType(Array.from({ length: 2046 }, () => ({ type: 'Int' }))),
}), fn({ type: 'Named', typeName: 'T' })] });
fixtures.pop(); bad(laterSignatureTypeOverflow.input, 'Expression', laterSignatureTypeOverflow.tree.items.next.typeName.start, 1, { expressionError: 'TooManyNodes' });
let deepestTypeDeclaration = typeDeclaration();
for (let index = 0; index < 47; ++index) deepestTypeDeclaration = namespace('n', [deepestTypeDeclaration]);
rendered('primitive type declaration at maximum namespace depth', { functions: [deepestTypeDeclaration] });
const typeEntryDepthOverflow = rendered('overflow type declaration entry after namespaces', { functions: [namespace('n', [deepestTypeDeclaration])] });
fixtures.pop(); let enteredType = typeEntryDepthOverflow.tree.items; while (enteredType.kind === 'Namespace') enteredType = enteredType.items;
bad(typeEntryDepthOverflow.input, 'TooDeep', enteredType.start, 4, { expressionError: 'TooDeep' });
for (const type of ['List', 'Record', 'Function']) {
  let target = { type: 'Int' };
  for (let index = 0; index < 46; ++index) target = type === 'List' ? listType(target) : type === 'Record' ? recordType([{ name: 'f', ...target }]) : functionType([], target);
  rendered(`maximum namespace and ${type} declaration depth`, { functions: [namespace('n', [typeDeclaration(type, target)])] });
  const extra = type === 'List' ? listType(target) : type === 'Record' ? recordType([{ name: 'f', ...target }]) : functionType([], target);
  const overflow = rendered(`overflow ${type} declaration target depth`, { functions: [namespace('n', [typeDeclaration(type, extra)])] });
  fixtures.pop(); let leaf = overflow.tree.items.items.expression;
  const child = node => type === 'List' ? node.left : type === 'Record' ? node.left.left : node.right;
  while (child(leaf).value !== 1) leaf = child(leaf);
  bad(overflow.input, 'TooDeep', leaf.start, type === 'Function' ? 2 : 1, { expressionError: 'TooDeep' });
}

function flatten(roots, links) {
  const nodes = [], ids = new Map(), pending = [...roots].reverse();
  while (pending.length) {
    const node = pending.pop();
    assert.ok(!ids.has(node), 'model must not alias nodes'); ids.set(node, nodes.length); nodes.push(node);
    for (const field of [...links].reverse()) if (node[field]) pending.push(node[field]);
  }
  return { nodes, ids };
}
function arenas(tree) {
  const f = flatten([tree], ['items', 'next']);
  const h = flatten(f.nodes.map(n => n.header).filter(Boolean), ['path', 'alias', 'items', 'next']);
  const s = flatten(f.nodes.map(n => n.body).filter(Boolean), ['declaration', 'body', 'other', 'next']);
  const e = flatten([...f.nodes.flatMap(n => [n.typeName, n.expression, n.array]), ...s.nodes.flatMap(n => [n.expression, n.init, n.condition, n.step, n.typeName, n.array])].filter(Boolean), ['left', 'right', 'next']);
  return { f, h, s, e };
}
const helpers = `
static int fids[functions::max_nodes]; static bool fseen[functions::max_nodes];
static int hids[headers::max_nodes]; static bool hseen[headers::max_nodes];
static int sids[statements::max_nodes]; static bool sseen[statements::max_nodes];
static int eids[expressions::max_nodes]; static bool eseen[expressions::max_nodes];
bool load(string input) { lexer::reset(); for(int at=0;at<input.length;at++)if(!lexer::append(input[at]))return false;return true; }
bool invalid(int id) {
    functions::Node n=functions::node(id);
    return n.kind==functions::kind::Invalid && n.start==0 && n.length==0 && n.line==0 && n.column==0 &&
        n.declared_type==statements::type_kind::Invalid && n.type_name==-1 && n.name_start==0 && n.name_length==0 &&
        !n.exported && !n.external && !n.immutable && n.header==-1 && n.items==-1 && n.body==-1 && n.next==-1 && n.expression==-1 && n.array==-1;
}
bool check_f(int index,int kind,int start,int length,int line,int column,int type,int type_name,int name_start,int name_length,
             bool exported,bool external,bool immutable,int header,int items,int body,int next,int expression,int array) {
    int id=fids[index];if(id<0||id>=functions::node_count()||fseen[id])return false;fseen[id]=true;
    functions::Node n=functions::node(id);
    if(n.kind!=kind||n.start!=start||n.length!=length||n.line!=line||n.column!=column||n.declared_type!=type||
       n.name_start!=name_start||n.name_length!=name_length||n.exported!=exported||n.external!=external||n.immutable!=immutable)return false;
    if(type_name==-1){if(n.type_name!=-1)return false;}else eids[type_name]=n.type_name;
    if(header==-1){if(n.header!=-1)return false;}else hids[header]=n.header;
    if(items==-1){if(n.items!=-1)return false;}else fids[items]=n.items;
    if(body==-1){if(n.body!=-1)return false;}else sids[body]=n.body;
    if(next==-1){if(n.next!=-1)return false;}else fids[next]=n.next;
    if(expression==-1){if(n.expression!=-1)return false;}else eids[expression]=n.expression;
    if(array==-1){if(n.array!=-1)return false;}else eids[array]=n.array;return true;
}
bool check_h(int index,int kind,int start,int length,int line,int column,int path,int alias,int items,int next) {
    int id=hids[index];if(id<0||id>=headers::node_count()||hseen[id])return false;hseen[id]=true;
    headers::Node n=headers::node(id);
    if(n.kind!=kind||n.start!=start||n.length!=length||n.line!=line||n.column!=column)return false;
    if(path==-1){if(n.path!=-1)return false;}else hids[path]=n.path;
    if(alias==-1){if(n.alias!=-1)return false;}else hids[alias]=n.alias;
    if(items==-1){if(n.items!=-1)return false;}else hids[items]=n.items;
    if(next==-1){if(n.next!=-1)return false;}else hids[next]=n.next;return true;
}
bool check_s(int index,int kind,int start,int length,int line,int column,int expression,int init,int condition,int step,
             int body,int other,int next,int type,int type_name,int name_start,int name_length,bool immutable,int array,int declaration) {
    int id=sids[index];if(id<0||id>=statements::node_count()||sseen[id])return false;sseen[id]=true;
    statements::Node n=statements::node(id);
    if(n.kind!=kind||n.start!=start||n.length!=length||n.line!=line||n.column!=column||n.declared_type!=type||
       n.name_start!=name_start||n.name_length!=name_length||n.immutable!=immutable)return false;
    if(expression==-1){if(n.expression!=-1)return false;}else eids[expression]=n.expression;
    if(init==-1){if(n.init!=-1)return false;}else eids[init]=n.init;
    if(condition==-1){if(n.condition!=-1)return false;}else eids[condition]=n.condition;
    if(step==-1){if(n.step!=-1)return false;}else eids[step]=n.step;
    if(body==-1){if(n.body!=-1)return false;}else sids[body]=n.body;
    if(other==-1){if(n.other!=-1)return false;}else sids[other]=n.other;
    if(next==-1){if(n.next!=-1)return false;}else sids[next]=n.next;
    if(type_name==-1){if(n.type_name!=-1)return false;}else eids[type_name]=n.type_name;
    if(array==-1){if(n.array!=-1)return false;}else eids[array]=n.array;
    if(declaration==-1){if(n.declaration!=-1)return false;}else sids[declaration]=n.declaration;return true;
}
bool check_e(int index,int kind,int op,int start,int length,int line,int column,int value,string text,int left,int right,int next) {
    int id=eids[index];if(id<0||id>=expressions::node_count()||eseen[id])return false;eseen[id]=true;
    expressions::Node n=expressions::node(id);
    if(n.kind!=kind||n.op!=op||n.start!=start||n.length!=length||n.line!=line||n.column!=column||n.value!=value||n.text_length!=text.length)return false;
    if(left==-1){if(n.left!=-1)return false;}else eids[left]=n.left;
    if(right==-1){if(n.right!=-1)return false;}else eids[right]=n.right;
    if(next==-1){if(n.next!=-1)return false;}else eids[next]=n.next;
    for(int at=0;at<text.length;at++)if(expressions::text_byte(id,at)!=int(text[at]))return false;
    return expressions::text_byte(id,-1)==-1&&expressions::text_byte(id,text.length)==-1;
}
bool stream() {
    if(!load("fn([int]):{f:[bool];} int"))return false;
    expressions::begin();if(!expressions::enter())return false;
    int target=expressions::parse_type();expressions::leave();
    if(target==-1||expressions::node(target).kind!=expressions::kind::Type||expressions::node(target).value!=expressions::type_kind::Function||
       expressions::node_count()!=7||expressions::node(target).next!=-1||expressions::current().kind!=lexer::Kind::Int)return false;
    int primitive=expressions::parse_type();
    if(primitive==-1||primitive==target||expressions::node_count()!=8||expressions::current().kind!=lexer::Kind::End)return false;
    if(!load("first:[int]=[1]; second=2;"))return false;
    expressions::begin();
    if(!expressions::enter())return false;
    int binding=expressions::parse_binding();expressions::leave();
    if(binding==-1||expressions::node(binding).kind!=expressions::kind::Binding||expressions::node_count()!=5||
       expressions::node(binding).next!=-1||expressions::current().kind!=lexer::Kind::Name)return false;
    if(!expressions::enter())return false;
    int next=expressions::parse_binding();expressions::leave();
    if(next==-1||next==binding||expressions::node_count()!=7||expressions::current().kind!=lexer::Kind::End)return false;
    if(!load("{}{}"))return false;
    statements::begin();int first=statements::parse_next();int second=statements::parse_next();
    if(first==-1||second==-1||first==second||statements::node_count()!=2||expressions::current().kind!=lexer::Kind::End)return false;
    if(statements::parse()!=-1||statements::diagnostic().kind!=statements::Error::TrailingInput)return false;
    if(!load("module m; int f(){return 1;}"))return false;
    if(functions::parse()==-1)return false;
    headers::discard();statements::discard();
    return headers::node_count()==0&&statements::node_count()==0&&expressions::node_count()==0;
}
`;
let batches = 0;
function runBatch(batch) {
  const functions = [], cases = [];
  for (const [index, fixture] of batch.entries()) {
    let checks;
    if (fixture.error) {
      const at = position(fixture.input, fixture.start);
      checks = `if(functions::parse()!=-1||functions::node_count()!=0||headers::node_count()!=0||statements::node_count()!=0||expressions::node_count()!=0||!invalid(0))return false;
        if(headers::node(0).kind!=headers::kind::Invalid||statements::node(0).kind!=statements::kind::Invalid||expressions::node(0).kind!=expressions::kind::Invalid)return false;
        functions::Diagnostic error=functions::diagnostic();
        if(error.kind!=functions::Error::${fixture.error}||error.header!=headers::Error::${fixture.headerError}||
           error.statement!=statements::Error::${fixture.statementError}||error.expression!=expressions::Error::${fixture.expressionError}||
           error.lexical!=lexer::Error::${fixture.lexical}||error.start!=${fixture.start}||error.length!=${fixture.length}||error.line!=${at.line}||error.column!=${at.column})return false;`;
    } else {
      const a = arenas(fixture.tree), assertions = [], chunks = [];
      const ref = (arena, node) => a[arena].ids.get(node) ?? -1;
      for (const [arena, { nodes }] of Object.entries(a)) {
        for (const [id, node] of nodes.entries()) {
          const at = position(fixture.input, node.start), base = `${id},${{ f: 'functions', h: 'headers', s: 'statements', e: 'expressions' }[arena]}::kind::${node.kind}`;
          const metadata = `${node.start},${node.length},${at.line},${at.column}`;
          let args;
          if (arena === 'f') args = `${base},${metadata},statements::type_kind::${node.declaredType},${ref('e', node.typeName)},${node.nameStart},${node.nameLength},${node.exported},${node.external},${node.immutable},${ref('h', node.header)},${ref('f', node.items)},${ref('s', node.body)},${ref('f', node.next)},${ref('e', node.expression)},${ref('e', node.array)}`;
          if (arena === 'h') args = `${base},${metadata},${[node.path, node.alias, node.items, node.next].map(n => ref('h', n)).join(',')}`;
          if (arena === 's') args = `${base},${metadata},${[node.expression, node.init, node.condition, node.step].map(n => ref('e', n)).join(',')},${[node.body, node.other, node.next].map(n => ref('s', n)).join(',')},statements::type_kind::${node.declaredType},${ref('e', node.typeName)},${node.nameStart},${node.nameLength},${node.immutable},${ref('e', node.array)},${ref('s', node.declaration)}`;
          if (arena === 'e') args = `${base},expressions::op::${node.op},${metadata},${node.value},${quote(node.text)},${[node.left, node.right, node.next].map(n => ref('e', n)).join(',')}`;
          assertions.push(`if(!check_${arena}(${args}))return false;`);
        }
        counts[arena] += nodes.length * 2 * (fixture.passes ?? 2);
      }
      const chunkSize = fixture.chunkSize ?? 24;
      for (let at = 0; at < assertions.length; at += chunkSize) {
        const name = `check_${index}_${at}`; functions.push(`bool ${name}(){${assertions.slice(at, at + chunkSize).join('\n')}return true;}`); chunks.push(`if(!${name}())return false;`);
      }
      checks = `fids[0]=functions::parse();if(fids[0]==-1||!invalid(-1)||!invalid(${a.f.nodes.length}))return false;
        ${Object.entries(a).map(([key, a]) => `if(${{ f: 'functions', h: 'headers', s: 'statements', e: 'expressions' }[key]}::node_count()!=${a.nodes.length})return false;for(int id=0;id<${a.nodes.length};id++)${key}seen[id]=false;`).join('\n')}
        lexer::rewind();lexer::next();${chunks.join('\n')}
        functions::Diagnostic error=functions::diagnostic();
        if(error.kind!=functions::Error::None||error.header!=headers::Error::None||error.statement!=statements::Error::None||
           error.expression!=expressions::Error::None||error.lexical!=lexer::Error::None||error.start!=0||error.length!=0||error.line!=1||error.column!=1)return false;`;
    }
    functions.push(`bool case_${index}(){if(!load(${quote(fixture.input)}))return false;for(int pass=0;pass<${fixture.passes ?? 2};pass++){${checks}}return !lexer::append(byte(32));}`);
    cases.push(`if(!case_${index}())return ${index + 1};`);
  }
  const source = resolve(work, 'main.l'), output = resolve(work, 'model.lbc');
  writeFileSync(source, `module tests.main;\nimport l.compiler.lexer as lexer;\nimport l.compiler.expressions as expressions;\nimport l.compiler.statements as statements;\nimport l.compiler.headers as headers;\nimport l.compiler.functions as functions;\n${helpers}\n${functions.join('\n')}\nint main(){${cases.join('\n')}if(!stream())return 63;return 0;}`);
  try {
    assert.equal(command(0, ['run', source, '--manifest', manifest]).stderr, '');
    command(0, ['compile', source, '--manifest', manifest, '-o', output]); command(0, ['check', output]);
    assert.equal(command(0, ['run', output]).stderr, '');
  } catch (error) { throw new Error(`Fixtures: ${batch.map(f => f.name).join(', ')}\n${error.message}`, { cause: error }); }
  ++batches;
}
let batch = [];
for (const fixture of fixtures) {
  if (fixture.input.length > 1000 || (fixture.tree && Object.values(arenas(fixture.tree)).some(a => a.nodes.length > 100))) {
    if (batch.length) runBatch(batch); batch = []; runBatch([fixture]);
  } else { batch.push(fixture); if (batch.length === 3) { runBatch(batch); batch = []; } }
}
if (batch.length) runBatch(batch);
const driver = resolve(root, 'bootstrap/stage1/function_main.l'), driverManifest = resolve(root, 'bootstrap/stage1/package.json');
const output = resolve(work, 'functions.lbc');
command(0, ['compile', driver, '--manifest', driverManifest, '-o', output]);
for (const [input, status, error] of [
  ['module app.main; import pkg.io::{print as p,}; pub int main(){int x=0;for(int i=0;i<3;i++)x=x+i;return x;} extern ns::T copy(const ns::T value);', 0, ''],
  ['module m;', 0, ''], ['module m; void f(void x){break;return unknown;} int f(){}', 0, ''],
  ['module m; namespace n{pub int f(){return 1;}namespace inner{extern ns::T copy(const ns::T p);}}namespace n{int g(){return missing;}}', 0, ''],
  ['module m; pub using Count=int; namespace n{using Item=pkg::Record; pub Item copy(const Item p){return p;}}', 0, ''],
  ['module m; using A=B; using B=A; using A=void;', 0, ''],
  ['module m; pub const int answer=unknown(42); namespace n{pub static byte bytes[size]; static string text="a\\0\\xff";} int main(){return answer;}', 0, ''],
  ['module m; const void value=1; static ns::T items[true]; static int huge[2147483648];', 0, ''],
  ['module m; int main(){for(;;);}', 0, ''],
  ['module m; const int result=let x=42; in x; int f(){return let in unknown;}', 0, ''],
  ['module m; int f(){return let answer:int=42; record:pkg::Item=unknown; in answer;}', 0, ''],
  ['module m; const auto value={answer:int=42;}; int f(){return {nested={answer=unknown;};}.nested.answer;}', 0, ''],
  ['module m; const auto value=if true then 42 else unknown; int f(){if(a)return if b then 1 else 2;else return 3;}', 0, ''],
  ['module m; const auto inc=fn(x:int):int=>x+1; int f(){return inc(41);}', 0, ''],
  ['module m; const auto value=let f:fn(int):int=callback; in f; int g(){return fn(f:fn(int):int,x:int):int=>f(x);}', 0, ''],
  ['module m; const auto value=let x:{answer:int;}={answer=42;}; in x; int f(){return fn(x:{value:int;}):{value:int;}=>x;}', 0, ''],
  ['module m; const auto value=let x:{f:int}=0; in x;', 65, "function:1:40: error: expected ';' after type field\n"],
  ['module m; const auto values=[1,2,]; int f(){auto items=[{answer=42;},[]]; return items[0].answer;}', 0, ''],
  ['module m; const auto values=let xs:[int]=[20,22]; in xs; int f(){return fn(xs:[int]):[[int]]=>[xs];}', 0, ''],
  ['module m; pub let answer:int=42; namespace n{pub let values:[int]=[20,22]; let inc:fn(int):int=fn(x:int):int=>x+1;}', 0, ''],
  ['module m; let result=let x=42; in {answer=x;}; int main(){return unknown;}', 0, ''],
  ['module m; let', 65, 'function:1:14: error: expected identifier\n'],
  ['module m; let x=1', 65, "function:1:18: error: expected ';' after binding\n"],
  ['module m; pub type Item={value:int;}; let items:[Item]=[{value=42;}]; namespace n{pub type Mapper=fn(Item):[Item];}', 0, ''],
  ['module m; type', 65, 'function:1:15: error: expected type alias name\n'],
  ['module m; type T=;', 65, 'function:1:18: error: expected type\n'],
  ['module m; type T=int', 65, "function:1:21: error: expected ';' after type alias\n"],
  [bindingInitializerDepthOverflow.input, 65, `function:1:${deepBinding.expression.left.start + 1}: error: syntax nesting exceeds 48\n`],
  [readFileSync(resolve(root, 'examples/answer.l')), 0, ''],
  [readFileSync(resolve(root, 'examples/io_demo.l')), 0, ''],
  [readFileSync(driver), 0, ''],
  ['', 65, 'function:1:1: error: source must begin with a module declaration\n'],
  ['module m; int f();', 65, 'function:1:18: error: expected function body\n'],
  ['module m; int f(int p[3]){}', 65, 'function:1:22: error: arrays are not supported as parameters\n'],
  ['module m; int f(){return @;}', 65, 'function:1:26: error: unsupported character in Stage 0 source\n'],
  ['module m; @', 65, 'function:1:11: error: unsupported character in Stage 0 source\n'],
  ['module m; int @', 65, 'function:1:15: error: unsupported character in Stage 0 source\n'],
  ['module m; int f(){} import p;', 65, 'function:1:21: error: module and import declarations must precede other declarations\n'],
  ['module m; pub namespace n{}', 65, 'function:1:11: error: namespaces do not change declaration visibility\n'],
  ['module m; namespace n{', 65, "function:1:23: error: expected '}' after namespace\n"],
  ['module m; namespace n{import p;}', 65, 'function:1:23: error: module and import declarations must precede other declarations\n'],
  ['module m; using =int;', 65, 'function:1:17: error: expected type alias name\n'],
  ['module m; using T;', 65, "function:1:18: error: expected '=' after type alias name\n"],
  ['module m; using T=;', 65, 'function:1:19: error: expected primitive or qualified type\n'],
  ['module m; using T=int', 65, "function:1:22: error: expected ';' after type alias\n"],
  ['module m; const int =1;', 65, 'function:1:21: error: expected global declaration name\n'],
  ['module m; static int x;', 65, "function:1:23: error: expected '=' before global scalar initializer\n"],
  ['module m; static int a[2]=0;', 65, 'function:1:26: error: static arrays initialize to zero and cannot have an initializer\n'],
  [namespaceDepthOverflow.input, 65, `function:1:${deepestNamespace.start + 1}: error: syntax nesting exceeds 48\n`],
  [Buffer.concat([Buffer.from('module m;'), Buffer.alloc(65526, 32)]), 0, ''],
  [Buffer.alloc(65536, 32), 65, 'function: source exceeds 65535 bytes\n'],
]) for (const args of [['run', driver, '--manifest', driverManifest], ['run', output]]) assert.equal(command(status, args, { input }).stderr, error);
console.log(`stage1 functions: ${fixtures.length} fixtures, ${JSON.stringify(counts)} modeled node checks, ${batches} batches, ${commands} commands passed`);
