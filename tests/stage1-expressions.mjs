import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/stage1-expressions.'));
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({ version: 1, package: 'tests', module_roots: [
  { package: 'tests', prefix: 'tests', path: work },
  { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
], dependencies: [{ from: 'tests', to: 'l_compiler' }] }));
const quote = value => `"${[...Buffer.from(value, 'latin1')].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}"`;
let commands = 0, nodeChecks = 0;
function command(status, args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}`);
  assert.equal(result.stdout, '');
  ++commands;
  return result;
}
const operators = { '+': 'Plus', '-': 'Minus', '!': 'Bang', '*': 'Star', '/': 'Slash', '%': 'Percent',
  '<': 'Less', '>': 'Greater', '<=': 'LessEqual', '>=': 'GreaterEqual', '==': 'Equal', '!=': 'NotEqual',
  '&&': 'And', '||': 'Or', '=': 'Assign', '++': 'Increment', '--': 'Decrement', int: 'Int', byte: 'Byte' };
const levels = { '=': 1, '||': 2, '&&': 3, '==': 4, '!=': 4, '<': 5, '>': 5, '<=': 5, '>=': 5,
  '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };
const typeValues = { Int: 1, Bool: 2, Byte: 3, String: 4, Void: 5, Auto: 6, Named: 7 };
const node = (kind, start, length, fields = {}) => ({ kind, op: 'None', start, length, value: 0,
  text: '', left: null, right: null, next: null, ...fields });
const fixtures = [];
function good(name, input, tree) { fixtures.push({ name, input, tree }); }
function bad(input, error, start = input.length, length = start === input.length ? 0 : 1, lexical = 'None') {
  fixtures.push({ name: `bad ${JSON.stringify(input.slice(0, 60))}`, input, error, start, length, lexical });
}

// Independent unparenthesized model: shunting-yard reduction, not Pratt parsing.
for (const first of Object.keys(levels)) for (const second of Object.keys(levels)) {
  const input = `a ${first} b ${second} c`, values = [], stack = [];
  const tokens = [{ name: 'a', start: 0 }, { op: first, start: 2 }, { name: 'b', start: first.length + 3 },
    { op: second, start: first.length + 5 }, { name: 'c', start: first.length + second.length + 6 }];
  function reduce() {
    const operator = stack.pop(), right = values.pop(), left = values.pop();
    values.push(node(operator.op === '=' ? 'Assign' : 'Binary', operator.start, operator.op.length,
      { op: operators[operator.op], left, right }));
  }
  for (const token of tokens) {
    if (token.name) values.push(node('Name', token.start, 1));
    else {
      while (stack.length && (levels[stack.at(-1).op] > levels[token.op] ||
        (levels[stack.at(-1).op] === levels[token.op] && token.op !== '='))) reduce();
      stack.push(token);
    }
  }
  while (stack.length) reduce();
  good(`precedence ${first} ${second}`, input, values[0]);
}

// Generate trees first, then emit fully parenthesized syntax with independently marked spans.
function rendered(name, tree) {
  let input = '';
  const put = text => { const start = input.length; input += text; return start; };
  const mark = (kind, text, fields = {}) => node(kind, put(text), text.length, fields);
  function annotation(tree) {
    if (tree.type === 'List') {
      const result = mark('Type', '[', { value: 10 }); result.left = annotation(tree.element); put(']'); return result;
    }
    if (tree.type === 'Record') {
      const result = mark('Type', '{', { value: 9 }); let last = null;
      for (const field of tree.fields) {
        put(' '); const current = mark('TypeField', field.name); put(': '); current.left = annotation(field); put(';');
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put(' }'); return result;
    }
    if (tree.type === 'Function') {
      const result = mark('Type', 'fn', { value: 8 }); put('('); let last = null;
      for (const parameter of tree.parameters) {
        if (last) put(', ');
        const current = annotation(parameter);
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put('): '); result.right = annotation(tree.result); return result;
    }
    if (tree.type === 'Named') {
      const start = input.length, name = render({ kind: 'Name', name: tree.typeName });
      return node('Type', start, tree.typeName.split('::')[0].length, { value: typeValues.Named, left: name });
    }
    return mark('Type', tree.type.toLowerCase(), { value: typeValues[tree.type] });
  }
  function render(tree) {
    if (tree.kind === 'Name') {
      let first = null, last = null;
      for (const part of tree.name.split('::')) {
        if (last) put(' /*path*/ :: ');
        const current = mark('Name', part);
        if (last) last.right = current; else first = current;
        last = current;
      }
      return first;
    }
    if (tree.kind === 'Integer') return mark('Integer', tree.number, { value: -Number(BigInt(tree.number)) });
    if (tree.kind === 'Bool') return mark('Bool', String(tree.bool), { value: Number(tree.bool) });
    if (tree.kind === 'Text') return mark('Text', quote(tree.text), { text: tree.text });
    if (tree.kind === 'List') {
      const result = mark('List', '['); let last = null;
      for (const element of tree.elements) {
        if (last) put(', ');
        const current = render(element);
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      if (tree.trailing && last) put(',');
      put(']'); return result;
    }
    if (tree.kind === 'If') {
      put('('); const result = mark('If', 'if'); put(' '); result.left = render(tree.condition);
      put(' '); const branches = mark('Branches', 'then'); put(' '); branches.left = render(tree.yes);
      put(' else '); branches.right = render(tree.no); result.right = branches; put(')'); return result;
    }
    if (tree.kind === 'Function') {
      put('('); const result = mark('Function', 'fn'); put('('); let last = null;
      for (const parameter of tree.parameters) {
        if (last) put(', ');
        const current = mark('Parameter', parameter.name); put(': '); current.left = annotation(parameter);
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put(')'); const signature = mark('Signature', ':'); put(' '); signature.left = annotation(tree.result);
      put(' => '); signature.right = render(tree.body); result.right = signature; put(')'); return result;
    }
    if (tree.kind === 'Let' || tree.kind === 'Record') {
      put('('); const result = mark(tree.kind, tree.kind === 'Record' ? '{' : 'let'); let last = null;
      for (const binding of tree.bindings) {
        put(' '); const current = mark('Binding', binding.name);
        if (binding.type) {
          put(': ');
          current.right = annotation(binding);
        }
        put(' = '); current.left = render(binding.value); put(';');
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      if (tree.kind === 'Record') put('}');
      else { put(' in '); result.right = render(tree.body); }
      put(')'); return result;
    }
    if (tree.kind === 'Unary') {
      put('('); const result = mark('Unary', tree.operator, { op: operators[tree.operator] });
      put(' '); result.left = render(tree.left); put(')'); return result;
    }
    if (tree.kind === 'Binary' || tree.kind === 'Assign') {
      put('('); const left = render(tree.left); put(' ');
      const result = mark(tree.kind, tree.operator, { op: operators[tree.operator], left });
      put(' '); result.right = render(tree.right); put(')'); return result;
    }
    if (tree.kind === 'Convert') {
      const result = mark('Convert', tree.operator, { op: operators[tree.operator] });
      put('('); result.left = render(tree.left); put(')'); return result;
    }
    put('('); const left = render(tree.left); put(')');
    if (tree.kind === 'Field') { put('.'); return mark('Field', tree.field, { left }); }
    if (tree.kind === 'Postfix') return mark('Postfix', tree.operator, { op: operators[tree.operator], left });
    if (tree.kind === 'Index') {
      const result = mark('Index', '[', { left }); result.right = render(tree.right); put(']'); return result;
    }
    const result = mark(tree.kind, tree.kind === 'Call' ? '(' : '{', { left });
    let last = null;
    for (const argument of tree.arguments) {
      if (last) put(',\n');
      const current = render(argument);
      if (last) last.next = current; else result.right = current;
      last = current;
    }
    if (tree.trailing && last) put(',');
    put(tree.kind === 'Call' ? ')' : '}');
    return result;
  }
  const expected = render(tree);
  good(name, input, expected);
}
const integer = number => ({ kind: 'Integer', number: String(number) });
const named = name => ({ kind: 'Name', name });
const binding = (name, value, options = {}) => ({ name, value, ...options });
const letIn = (bindings, body) => ({ kind: 'Let', bindings, body });
const record = bindings => ({ kind: 'Record', bindings });
const conditional = (condition, yes, no) => ({ kind: 'If', condition, yes, no });
const parameter = (name, type = 'Int', typeName = 'pkg::Item') => ({ name, type, typeName });
const functionValue = (parameters, body, result = { type: 'Int' }) => ({ kind: 'Function', parameters, body, result });
const functionType = (parameters = [], result = { type: 'Int' }) => ({ type: 'Function', parameters, result });
const recordType = (fields = []) => ({ type: 'Record', fields });
const listValue = (elements = [], trailing = false) => ({ kind: 'List', elements, trailing });
const listType = (element = { type: 'Int' }) => ({ type: 'List', element });
for (const number of ['0', '0000', '42', '2147483647', '2147483648']) rendered(`integer ${number}`, integer(number));
for (const bool of [false, true]) rendered(`bool ${bool}`, { kind: 'Bool', bool });
rendered('qualified name', named('app::ns::item'));
for (const name of ['let0', 'let_', '_let', 'Let', 'in0', 'in_', '_in', 'In', 'inlet', 'letin', 'then0', 'then_', '_then', 'Then', 'fn0', 'fn_', '_fn', 'Fn']) {
  rendered(`replacement keyword boundary ${name}`, named(name));
}
for (const name of ['type0', 'type_', '_type', 'Type', 'TYPE', 'xtype']) rendered(`type keyword boundary ${name}`, named(name));
bad('type', 'ExpectedExpression', 0, 4);
bad('item.type', 'ExpectedName', 5, 4);
bad('let x:type=0; in x', 'ExpectedType', 6, 4);
rendered('empty call', { kind: 'Call', left: named('f'), arguments: [] });
rendered('empty struct', { kind: 'Struct', left: named('P'), arguments: [] });
rendered('trailing struct comma', { kind: 'Struct', left: named('P'), arguments: [integer(1), integer(2)], trailing: true });
rendered('all decoded bytes', { kind: 'Text', text: Buffer.from(Array.from({ length: 256 }, (_, value) => value)).toString('latin1') });
rendered('retained strings and argument links', { kind: 'Call', left: named('f'), arguments:
  ['', 'a\0b', '\xff\x80', 'last'].map(text => ({ kind: 'Text', text })) });
rendered('boundary unary minus', { kind: 'Unary', operator: '-', left: integer('2147483648') });
rendered('conversion', { kind: 'Convert', operator: 'int', left: { kind: 'Convert', operator: 'byte', left: integer(42) } });
rendered('empty let', letIn([], integer(42)));
for (const type of Object.keys(typeValues)) rendered(`binding annotation ${type}`, letIn([
  binding('value', integer(42), { type, typeName: 'pkg::types::Item' }),
], named('value')));
rendered('mixed annotations preserve order, names and strings', letIn([
  binding('text', { kind: 'Text', text: 'a\0\xff' }, { type: 'String' }),
  binding('inferred', named('text')),
  binding('copy', letIn([binding('nested', named('inferred'), { type: 'Named', typeName: 'Unknown' })], named('nested')),
    { type: 'Named', typeName: 'types::Record' }),
], named('copy')));
rendered('ordered bindings and retained strings', letIn([
  binding('first', { kind: 'Text', text: 'a\0\xff' }), binding('second', { kind: 'Text', text: 'b\x80' }),
], { kind: 'Call', left: named('f'), arguments: [named('first'), named('second')] }));
rendered('nested binding values and bodies', letIn([
  binding('outer', letIn([binding('inner', integer(1))], named('inner'))),
], letIn([binding('next', named('outer'))], named('next'))));
rendered('duplicate and unresolved bindings remain syntax only', letIn([
  binding('x', named('later')), binding('x', named('x')), binding('later', integer(1)),
], { kind: 'Binary', operator: '+', left: named('missing'), right: { kind: 'Bool', bool: true } }));
rendered('let roots retain separate argument and binding links', { kind: 'Call', left: named('f'), arguments: [
  letIn([binding('a', integer(1)), binding('b', integer(2))], named('a')),
  letIn([binding('c', integer(3))], named('c')), integer(4),
] });
rendered('empty record', record([]));
rendered('record fields retain source order and strings', record([
  binding('first', { kind: 'Text', text: 'first\0\xff' }, { type: 'String' }),
  binding('second', { kind: 'Text', text: 'second\x80' }), binding('nested', record([binding('answer', integer(42))])),
]));
for (const type of Object.keys(typeValues)) rendered(`record field annotation ${type}`,
  record([binding('value', named('unknown'), { type, typeName: 'pkg::types::Item' })]));
rendered('records and lets compose without evaluating input', letIn([
  binding('value', record([binding('answer', letIn([binding('seed', integer(42))], named('seed')))])),
], { kind: 'Field', left: named('value'), field: 'answer' }));
rendered('record roots retain separate argument and field links', { kind: 'Call', left: named('f'), arguments: [
  record([binding('a', integer(1)), binding('b', integer(2))]), record([]), record([binding('c', integer(3))]),
] });
rendered('duplicate fields and unresolved references remain syntax only', record([
  binding('x', named('missing')), binding('x', named('x'), { type: 'Void' }),
]));
rendered('conditional strings survive both branches', conditional(named('condition'),
  { kind: 'Text', text: 'yes\0\xff' }, { kind: 'Text', text: 'no\x80' }));
rendered('nested conditionals compose with lets and records', conditional(
  conditional(named('a'), { kind: 'Bool', bool: true }, { kind: 'Bool', bool: false }),
  letIn([binding('value', integer(1), { type: 'Int' })], named('value')),
  record([binding('value', conditional(named('b'), integer(2), integer(3)))])));
rendered('conditional roots retain independent argument links', { kind: 'Call', left: named('f'), arguments: [
  conditional(named('a'), integer(1), integer(2)), conditional(named('b'), integer(3), integer(4)), integer(5),
] });
rendered('conditional acceptance is syntax only', conditional(integer(1), named('missing'), { kind: 'Bool', bool: true }));
rendered('zero-parameter function expression', functionValue([], integer(42)));
for (const type of Object.keys(typeValues)) rendered(`function parameter and result types ${type}`, functionValue([
  parameter('value', type), parameter('other', 'Named', 'types::Nested::Item'),
], named('value'), { type, typeName: 'pkg::Result' }));
rendered('nested functions and retained strings', functionValue([parameter('outer', 'String')], record([
  binding('saved', { kind: 'Text', text: 'retained\0\xff' }),
  binding('callback', functionValue([parameter('inner')], conditional(named('ready'), named('outer'), { kind: 'Text', text: 'other\x80' }))),
]), { type: 'Named', typeName: 'types::Record' }));
rendered('function roots retain parameter and argument links', { kind: 'Call', left: named('f'), arguments: [
  functionValue([parameter('a'), parameter('b')], named('a')), functionValue([], integer(0)), integer(1),
] });
rendered('calling a function value is syntax only', { kind: 'Call', left: functionValue([parameter('x')], named('x')), arguments: [integer(42)] });
rendered('captures, duplicate names and invalid types stay syntax only', functionValue([
  parameter('x', 'Void'), parameter('x', 'Auto'),
], named('unresolved_capture'), { type: 'Bool' }));
rendered('function type on a let binding', letIn([
  binding('inc', functionValue([parameter('x')], named('x')), functionType([{ type: 'Int' }])),
], named('inc')));
rendered('higher-order parameters and curried result types', functionValue([
  { name: 'callback', ...functionType([{ type: 'Named', typeName: 'pkg::Item' }, { type: 'Bool' }], { type: 'String' }) },
], functionValue([parameter('value')], named('capture')), functionType([{ type: 'Int' }])));
rendered('function type sibling links do not overwrite results', record([
  binding('callback', named('unknown'), functionType([
    functionType([{ type: 'Int' }], functionType([], { type: 'String' })),
    { type: 'Named', typeName: 'types::Other' }, functionType(),
  ], functionType([{ type: 'Byte' }], { type: 'Bool' }))),
]));
rendered('zero-argument function type', letIn([binding('value', integer(0), functionType())], named('value')));
rendered('empty record type', letIn([binding('value', record([]), recordType())], named('value')));
for (const type of Object.keys(typeValues)) rendered(`record type field ${type}`, letIn([
  binding('value', named('unknown'), recordType([{ name: 'field', type, typeName: 'pkg::types::Item' }])),
], named('value')));
rendered('record types in record fields and function signatures', record([
  binding('value', record([binding('answer', integer(42))]), recordType([{ name: 'answer', type: 'Int' }])),
  binding('transform', functionValue([{ name: 'input', ...recordType([{ name: 'saved', type: 'String' }]) }],
    record([binding('text', { kind: 'Text', text: 'retained\0\xff' })]), recordType([{ name: 'text', type: 'String' }]))),
]));
rendered('record and function types keep independent sibling links', letIn([
  binding('f', named('unknown'), functionType([
    recordType([{ name: 'first', ...recordType() }, { name: 'next', ...functionType([], recordType()) }]),
    recordType([{ name: 'other', type: 'Named', typeName: 'types::Item' }]),
  ], recordType([{ name: 'result', ...recordType([{ name: 'value', type: 'Bool' }]) }]))),
], named('f')));
rendered('record type field duplicates and invalid types stay syntax only', letIn([
  binding('value', integer(1), recordType([{ name: 'x', type: 'Void' }, { name: 'x', type: 'Auto' },
    { name: '__proto__', type: 'Named', typeName: 'Unknown' }])),
], named('missing')));
rendered('wide record types balance nested constructor depth', letIn([
  binding('value', named('unknown'), recordType(Array.from({ length: 128 }, (_, index) => ({ name: `f${index}`,
    ...(index % 2 ? functionType([recordType()], recordType()) : recordType([{ name: 'nested', ...recordType() }])) })))),
], named('value')));
rendered('empty list', listValue());
for (const trailing of [false, true]) rendered(`ordered list elements ${trailing}`, listValue([
  integer(1), { kind: 'Text', text: 'retained\0\xff' }, named('ns::value'), { kind: 'Bool', bool: true },
], trailing));
rendered('nested lists retain element links independently of argument links', { kind: 'Call', left: named('f'), arguments: [
  listValue([listValue([integer(1), integer(2)]), listValue(), integer(3)]), listValue([integer(4)], true), integer(5),
] });
rendered('lists compose with bindings, records, conditionals and functions', letIn([
  binding('items', listValue([record([binding('text', { kind: 'Text', text: 'first\0' })]),
    conditional(named('ready'), listValue([integer(42)]), listValue()),
    functionValue([parameter('x')], listValue([named('x')]), { type: 'Named', typeName: 'types::List' }),
    letIn([binding('value', integer(7), { type: 'Int' })], named('value'))])),
], { kind: 'Index', left: named('items'), right: integer(0) }));
rendered('list element roots retain their own child lists', listValue([
  { kind: 'Call', left: named('f'), arguments: [integer(1), integer(2)] },
  record([binding('x', integer(3)), binding('y', integer(4))]),
  letIn([binding('a', integer(5)), binding('b', integer(6))], named('a')),
  functionValue([parameter('a'), parameter('b')], named('a')),
], true));
rendered('list acceptance and indexing stay syntax only', { kind: 'Index', left: listValue([
  integer(1), { kind: 'Bool', bool: true }, named('missing'),
]), right: { kind: 'Text', text: 'not an index' } });
for (const type of Object.keys(typeValues)) rendered(`list element type ${type}`, letIn([
  binding('items', listValue(), listType({ type, typeName: 'pkg::types::Item' })),
], named('items')));
rendered('list types in record fields and function parameter/results', record([
  binding('items', listValue([{ kind: 'Text', text: 'retained\0\xff' }]), listType({ type: 'String' })),
  binding('transform', functionValue([{ name: 'items', ...listType(recordType([{ name: 'value', type: 'Int' }])) }],
    listValue([listValue([integer(42)])]), listType(listType()))),
]));
rendered('list type sibling links do not overwrite element descriptors', letIn([
  binding('callback', named('unknown'), functionType([
    listType(functionType([listType({ type: 'Named', typeName: 'types::Item' })], listType())),
    listType(recordType([{ name: 'items', ...listType() }])),
  ], listType(recordType([{ name: 'next', ...listType(listType()) }])))),
], named('callback')));
rendered('list type acceptance does not check initializer or element compatibility', letIn([
  binding('items', listValue([integer(1), { kind: 'Bool', bool: true }, named('missing')]), listType({ type: 'Void' })),
], integer(0)));
const chain = 'f(1,g(2))[3].field++';
const call = node('Call', 1, 1, { left: node('Name', 0, 1), right: node('Integer', 2, 1, { value: -1 }) });
call.right.next = node('Call', 5, 1, { left: node('Name', 4, 1), right: node('Integer', 6, 1, { value: -2 }) });
good('unparenthesized postfix chain', chain, node('Postfix', 18, 2, { op: 'Increment', left:
  node('Field', 13, 5, { left: node('Index', 9, 1, { left: call, right: node('Integer', 10, 1, { value: -3 }) }) }) }));
good('unparenthesized unary/postfix binding', '-x++', node('Unary', 0, 1, { op: 'Minus', left:
  node('Postfix', 2, 2, { op: 'Increment', left: node('Name', 1, 1) }) }));
good('let body keeps full precedence', 'let x=1; in x+2*3', node('Let', 0, 3, {
  left: node('Binding', 4, 1, { left: node('Integer', 6, 1, { value: -1 }) }),
  right: node('Binary', 13, 1, { op: 'Plus', left: node('Name', 12, 1),
    right: node('Binary', 15, 1, { op: 'Star', left: node('Integer', 14, 1, { value: -2 }), right: node('Integer', 16, 1, { value: -3 }) }) }),
}));
good('let as an unparenthesized operand', '1+let in 2+3', node('Binary', 1, 1, { op: 'Plus', left: node('Integer', 0, 1, { value: -1 }),
  right: node('Let', 2, 3, { right: node('Binary', 10, 1, { op: 'Plus', left: node('Integer', 9, 1, { value: -2 }),
    right: node('Integer', 11, 1, { value: -3 }) }) }) }));
good('unary operand retains the full let body', '-let in 1+2', node('Unary', 0, 1, { op: 'Minus',
  left: node('Let', 1, 3, { right: node('Binary', 9, 1, { op: 'Plus', left: node('Integer', 8, 1, { value: -1 }),
    right: node('Integer', 10, 1, { value: -2 }) }) }) }));
good('let body retains right-associative assignment', 'let in a=b=1', node('Let', 0, 3, {
  right: node('Assign', 8, 1, { op: 'Assign', left: node('Name', 7, 1),
    right: node('Assign', 10, 1, { op: 'Assign', left: node('Name', 9, 1), right: node('Integer', 11, 1, { value: -1 }) }) }),
}));
good('let comments and byte locations', '\nlet/*x*/a\t=1;\r\nin//body\n a', node('Let', 1, 3, {
  left: node('Binding', 9, 1, { left: node('Integer', 12, 1, { value: -1 }) }), right: node('Name', 26, 1),
}));
good('unparenthesized typed binding', 'let x:int=1; in x', node('Let', 0, 3, {
  left: node('Binding', 4, 1, { left: node('Integer', 10, 1, { value: -1 }), right: node('Type', 6, 3, { value: typeValues.Int }) }),
  right: node('Name', 16, 1),
}));
good('unparenthesized record access and precedence', '{x=1;}.x+2*3', node('Binary', 8, 1, { op: 'Plus',
  left: node('Field', 7, 1, { left: node('Record', 0, 1, {
    left: node('Binding', 1, 1, { left: node('Integer', 3, 1, { value: -1 }) }),
  }) }), right: node('Binary', 10, 1, { op: 'Star', left: node('Integer', 9, 1, { value: -2 }), right: node('Integer', 11, 1, { value: -3 }) }),
}));
good('record comments and byte locations', '\n{/*field*/x\r\n=1;\n}', node('Record', 1, 1, {
  left: node('Binding', 11, 1, { left: node('Integer', 15, 1, { value: -1 }) }),
}));
good('nearest conditional else', 'if a then if b then x else y else z', node('If', 0, 2, {
  left: node('Name', 3, 1), right: node('Branches', 5, 4, {
    left: node('If', 10, 2, { left: node('Name', 13, 1), right: node('Branches', 15, 4, {
      left: node('Name', 20, 1), right: node('Name', 27, 1),
    }) }), right: node('Name', 34, 1),
  }),
}));
good('conditional alternative keeps full precedence', '1+if a then 2 else 3+4*5', node('Binary', 1, 1, { op: 'Plus',
  left: node('Integer', 0, 1, { value: -1 }), right: node('If', 2, 2, { left: node('Name', 5, 1), right: node('Branches', 7, 4, {
    left: node('Integer', 12, 1, { value: -2 }), right: node('Binary', 20, 1, { op: 'Plus', left: node('Integer', 19, 1, { value: -3 }),
      right: node('Binary', 22, 1, { op: 'Star', left: node('Integer', 21, 1, { value: -4 }), right: node('Integer', 23, 1, { value: -5 }) }) }),
  }) }),
}));
good('conditional comments and byte locations', '\nif/*cond*/a\r\nthen//yes\n b else c', node('If', 1, 2, {
  left: node('Name', 11, 1), right: node('Branches', 14, 4, { left: node('Name', 25, 1), right: node('Name', 32, 1) }),
}));
good('unparenthesized typed function body precedence', 'fn(x:int):int=>x+1*2', node('Function', 0, 2, {
  left: node('Parameter', 3, 1, { left: node('Type', 5, 3, { value: typeValues.Int }) }),
  right: node('Signature', 9, 1, { left: node('Type', 10, 3, { value: typeValues.Int }), right: node('Binary', 16, 1, { op: 'Plus',
    left: node('Name', 15, 1), right: node('Binary', 18, 1, { op: 'Star', left: node('Integer', 17, 1, { value: -1 }), right: node('Integer', 19, 1, { value: -2 }) }),
  }) }),
}));
const recordTypeTrivia = '\nlet x: {/*type*/field\r\n:/*value*/int;\n} = {}; in x';
good('record type comments and byte locations', recordTypeTrivia, node('Let', 1, 3, {
  left: node('Binding', recordTypeTrivia.indexOf('x:'), 1, {
    left: node('Record', recordTypeTrivia.indexOf('{}'), 1),
    right: node('Type', recordTypeTrivia.indexOf('{'), 1, { value: 9,
      left: node('TypeField', recordTypeTrivia.indexOf('field'), 5, {
        left: node('Type', recordTypeTrivia.indexOf('int'), 3, { value: typeValues.Int }),
      }),
    }),
  }), right: node('Name', recordTypeTrivia.length - 1, 1),
}));
good('unparenthesized list elements keep precedence', '[1+2*3,a=b=4,]', node('List', 0, 1, {
  left: node('Binary', 2, 1, { op: 'Plus', left: node('Integer', 1, 1, { value: -1 }),
    right: node('Binary', 4, 1, { op: 'Star', left: node('Integer', 3, 1, { value: -2 }), right: node('Integer', 5, 1, { value: -3 }) }),
    next: node('Assign', 8, 1, { op: 'Assign', left: node('Name', 7, 1),
      right: node('Assign', 10, 1, { op: 'Assign', left: node('Name', 9, 1), right: node('Integer', 11, 1, { value: -4 }) }),
    }),
  }),
}));
good('unparenthesized list indexing and postfix precedence', '[1,2][0]++', node('Postfix', 8, 2, { op: 'Increment',
  left: node('Index', 5, 1, { left: node('List', 0, 1, { left: node('Integer', 1, 1, { value: -1,
    next: node('Integer', 3, 1, { value: -2 }),
  }) }), right: node('Integer', 6, 1) }),
}));
good('list comments and byte locations', '\n[/*first*/1,\r\n//next\n2,\t]', node('List', 1, 1, {
  left: node('Integer', 11, 1, { value: -1, next: node('Integer', 22, 1, { value: -2 }) }),
}));
const listTypeTrivia = '\nlet items: [/*element*/\r\nint\t] = []; in items';
good('list type comments and byte locations', listTypeTrivia, node('Let', 1, 3, {
  left: node('Binding', listTypeTrivia.indexOf('items:'), 5, {
    left: node('List', listTypeTrivia.indexOf('[]'), 1),
    right: node('Type', listTypeTrivia.indexOf('['), 1, { value: 10,
      left: node('Type', listTypeTrivia.indexOf('int'), 3, { value: typeValues.Int }),
    }),
  }), right: node('Name', listTypeTrivia.lastIndexOf('items'), 5),
}));
let state = 0xc172e49b;
function random(limit) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % limit; }
function tree(depth) {
  if (depth === 0) return [integer(random(100000)), named('ns::value'), { kind: 'Bool', bool: !!random(2) },
    { kind: 'Text', text: `x${String.fromCharCode(random(256))}` }][random(4)];
  switch (random(9)) {
    case 0: return { kind: 'Unary', operator: ['+', '-', '!'][random(3)], left: tree(depth - 1) };
    case 1: case 2: {
      const operator = Object.keys(levels)[random(Object.keys(levels).length)];
      return { kind: operator === '=' ? 'Assign' : 'Binary', operator, left: tree(depth - 1), right: tree(depth - 1) };
    }
    case 3: return { kind: 'Call', left: tree(depth - 1), arguments: [tree(depth - 1), tree(depth - 1)] };
    case 4: return { kind: 'Struct', left: named('P'), arguments: [tree(depth - 1)], trailing: !!random(2) };
    case 5: return { kind: 'Index', left: tree(depth - 1), right: tree(depth - 1) };
    case 6: return { kind: 'Field', left: tree(depth - 1), field: 'member' };
    case 7: return { kind: 'Postfix', operator: random(2) ? '++' : '--', left: tree(depth - 1) };
    default: return { kind: 'Convert', operator: random(2) ? 'int' : 'byte', left: tree(depth - 1) };
  }
}
for (let index = 0; index < 96; ++index) rendered(`tree ${index}`, tree(3));
for (let index = 0; index < 48; ++index) {
  const value = letIn(Array.from({ length: random(4) }, (_, part) => binding(`v${part}`, tree(2))), tree(2));
  const contexts = [value, { kind: 'Unary', operator: '!', left: value },
    { kind: 'Binary', operator: '+', left: tree(1), right: value },
    { kind: 'Call', left: named('f'), arguments: [value, tree(1)] },
    { kind: 'Field', left: value, field: 'member' }, { kind: 'Index', left: value, right: integer(0) },
    { kind: 'Convert', operator: 'int', left: value }, letIn([binding('nested', value)], tree(1))];
  rendered(`generated let context ${index}`, contexts[index % contexts.length]);
}
for (let index = 0; index < 32; ++index) {
  const types = Object.keys(typeValues);
  rendered(`generated annotated bindings ${index}`, letIn(Array.from({ length: index % 4 + 1 }, (_, part) =>
    binding(`v${part}`, tree(2), { type: types[(index + part) % types.length], typeName: ['T', 'ns::T', 'pkg::nested::T'][index % 3] })), tree(2)));
}
for (let index = 0; index < 48; ++index) {
  const types = Object.keys(typeValues);
  const value = record(Array.from({ length: index % 4 }, (_, part) => binding(`f${part}`, tree(2),
    part % 2 ? { type: types[(index + part) % types.length], typeName: 'types::Item' } : {})));
  const contexts = [value, { kind: 'Field', left: value, field: 'member' },
    { kind: 'Call', left: named('f'), arguments: [value, tree(1)] },
    letIn([binding('value', value)], named('value')),
    record([binding('nested', value)]), { kind: 'Index', left: value, right: integer(0) }];
  rendered(`generated record context ${index}`, contexts[index % contexts.length]);
}
for (let index = 0; index < 48; ++index) {
  const value = conditional(tree(1), tree(2), tree(2));
  const contexts = [value, conditional(value, integer(0), integer(1)),
    { kind: 'Call', left: named('f'), arguments: [value, tree(1)] },
    record([binding('value', value)]), letIn([binding('value', value)], named('value')),
    { kind: 'Field', left: value, field: 'member' }];
  rendered(`generated conditional context ${index}`, contexts[index % contexts.length]);
}
for (let index = 0; index < 32; ++index) {
  const types = Object.keys(typeValues);
  const value = functionValue(Array.from({ length: index % 4 }, (_, part) => parameter(`p${part}`, types[(index + part) % types.length])),
    tree(2), { type: types[index % types.length], typeName: 'pkg::Result' });
  const contexts = [value, record([binding('callback', value)]), letIn([binding('callback', value)], named('callback')),
    { kind: 'Call', left: named('f'), arguments: [value, tree(1)] }];
  rendered(`generated function expression ${index}`, contexts[index % contexts.length]);
}
function generatedType(depth) {
  if (depth === 0 || random(3) === 0) {
    const types = Object.keys(typeValues);
    return { type: types[random(types.length)], typeName: 'types::Item' };
  }
  return functionType(Array.from({ length: random(3) }, () => generatedType(depth - 1)), generatedType(depth - 1));
}
for (let index = 0; index < 32; ++index) rendered(`generated function type ${index}`, letIn([
  binding('value', named('unknown'), functionType([generatedType(2), generatedType(1)], generatedType(2))),
], functionValue([{ name: 'callback', ...generatedType(2) }], named('value'), generatedType(2))));
function generatedRecordType(depth) {
  if (depth === 0) return generatedType(0);
  if (random(3) === 0) return functionType([generatedRecordType(depth - 1)], generatedRecordType(depth - 1));
  return recordType(Array.from({ length: random(3) }, (_, index) => ({ name: `f${index}`, ...generatedRecordType(depth - 1) })));
}
for (let index = 0; index < 32; ++index) rendered(`generated record type ${index}`, letIn([
  binding('value', tree(1), recordType([{ name: 'field', ...generatedRecordType(3) }])),
], functionValue([{ name: 'input', ...generatedRecordType(2) }], named('value'), generatedRecordType(2))));
for (let index = 0; index < 48; ++index) {
  const value = listValue(Array.from({ length: index % 5 }, () => tree(2)), !!(index % 2));
  const contexts = [value, listValue([value, tree(1)]), { kind: 'Index', left: value, right: integer(0) },
    { kind: 'Call', left: named('f'), arguments: [value, tree(1)] }, record([binding('items', value)]),
    letIn([binding('items', value)], named('items'))];
  rendered(`generated list context ${index}`, contexts[index % contexts.length]);
}
function generatedListType(depth) {
  if (depth === 0) return generatedType(0);
  switch (random(3)) {
    case 0: return listType(generatedListType(depth - 1));
    case 1: return recordType([{ name: 'items', ...generatedListType(depth - 1) }]);
    default: return functionType([generatedListType(depth - 1), generatedListType(depth - 1)], generatedListType(depth - 1));
  }
}
for (let index = 0; index < 32; ++index) rendered(`generated list type ${index}`, letIn([
  binding('items', listValue([tree(1)]), listType(generatedListType(3))),
], functionValue([{ name: 'items', ...listType(generatedListType(2)) }], named('items'), generatedListType(2))));
for (const [input, error, marker] of [
  ['[', 'ExpectedExpression', ''], ['[1', 'ExpectedClose', ''], ['[1,', 'ExpectedExpression', ''],
  ['[,]', 'ExpectedExpression', ','], ['[1,,2]', 'ExpectedExpression', ',2'],
  ['[1 2]', 'ExpectedClose', '2'], ['[1;2]', 'ExpectedClose', ';'], ['[1}', 'ExpectedClose', '}'],
  ['[1,2)', 'ExpectedClose', ')'], ['[1],', 'TrailingInput', ','], ['[1][]', 'ExpectedExpression', ']'],
  ['[for]', 'ExpectedExpression', 'for'], ['[...x]', 'ExpectedExpression', '..'],
]) {
  const start = marker ? marker === ']' ? input.lastIndexOf(marker) : input.indexOf(marker) : input.length;
  bad(input, error, start, marker === 'for' || marker === '..' ? marker.length : marker ? 1 : 0);
}
for (const [input, error, marker] of [
  ['let x:[', 'ExpectedType', ''], ['let x:[]=[]; in x', 'ExpectedType', ']'],
  ['let x:[int', 'ExpectedClose', ''], ['let x:[int,]=[]; in x', 'ExpectedClose', ','],
  ['let x:[int bool]=[]; in x', 'ExpectedClose', 'bool'], ['let x:[int;3]=[]; in x', 'ExpectedClose', ';'],
  ['let x:[int}=[]; in x', 'ExpectedClose', '}'], ['let x:[int]=; in x', 'ExpectedExpression', ';'],
  ['let x:[ns::]=[]; in x', 'ExpectedName', ']'], ['let x:[(int)]=[]; in x', 'ExpectedType', '('],
  ['let x:[fn(int):]=[]; in x', 'ExpectedType', ']'], ['let x:[[int]=[]; in x', 'ExpectedClose', '='],
  ['let x:[int] in x', 'ExpectedAssign', 'in'],
]) {
  const start = marker ? marker === 'in' ? input.lastIndexOf(marker) : input.indexOf(marker, 6) : input.length;
  bad(input, error, start, marker && /^[a-z]+$/.test(marker) ? marker.length : marker ? 1 : 0);
}
for (const [input, error, marker] of [
  ['', 'ExpectedExpression', ''], [')', 'ExpectedExpression', ')'], ['+', 'ExpectedExpression', ''],
  ['a b', 'TrailingInput', 'b'], ['a;', 'TrailingInput', ';'], ['a::', 'ExpectedName', ''],
  ['a::int', 'ExpectedName', 'int'], ['a.', 'ExpectedName', ''], ['a.42', 'ExpectedName', '42'],
  ['f(', 'ExpectedExpression', ''], ['f(1,)', 'ExpectedExpression', ')'], ['P{1,,2}', 'ExpectedExpression', ',2'],
  ['a[]', 'ExpectedExpression', ']'], ['a[1', 'ExpectedClose', ''], ['(1', 'ExpectedClose', ''],
  ['(1]', 'ExpectedClose', ']'], ['int 1', 'ExpectedOpen', '1'], ['int()', 'ExpectedExpression', ')'],
  ['int(1,2)', 'ExpectedClose', ',2'], ['bool(1)', 'ExpectedExpression', 'bool'],
  ['1+', 'ExpectedExpression', ''], ['a:::b', 'ExpectedName', ':b'], [' \n a + )', 'ExpectedExpression', ')'],
  ['let', 'ExpectedIn', ''], ['in', 'ExpectedExpression', 'in'],
  ['a::let', 'ExpectedName', 'let'], ['a.in', 'ExpectedName', 'in'],
  ['let x', 'ExpectedAssign', ''], ['let x 1; in x', 'ExpectedAssign', '1'],
  ['let a::b=1; in a', 'ExpectedAssign', '::'],
  ['let a.b=1; in a', 'ExpectedAssign', '.'], ['let int=1; in 0', 'ExpectedName', 'int'],
  ['let let=1; in 0', 'ExpectedName', 'let='], ['let ; in 1', 'ExpectedName', ';'],
  ['let x=; in x', 'ExpectedExpression', ';'], ['let x=1 in x', 'ExpectedSemicolon', 'in'],
  ['let x=1; y=2;', 'ExpectedIn', ''], ['let in', 'ExpectedExpression', ''],
  ['let x=1; in )', 'ExpectedExpression', ')'], ['let x=1;; in x', 'ExpectedName', '; in'],
  ['let x=1, y=2; in x', 'ExpectedSemicolon', ','], ['let {x=1;} in x', 'ExpectedName', '{'],
  ['let in 1;', 'TrailingInput', ';'], ['let x=let in 1 in x', 'ExpectedSemicolon', 'in x'],
]) {
  const start = marker ? input.indexOf(marker) : input.length;
  const length = marker === '::' ? 2 : marker && /^[a-z0-9]/.test(marker) ? (/^[a-z0-9]+/.exec(marker)[0].length) : undefined;
  bad(input, error, start, length);
}
for (const [input, error, marker] of [
  ['let x:fn', 'ExpectedParameters', ''], ['let x:fn(int', 'ExpectedClose', ''],
  ['let x:fn(int,):int=0; in x', 'ExpectedType', ')'], ['let x:fn(int):', 'ExpectedType', ''],
  ['let x:fn():int=>x', 'ExpectedAssign', '=>'], ['let x:fn(arg:int):int=0; in x', 'ExpectedClose', ':int'],
  ['let x:fn(int) int=0; in x', 'ExpectedColon', 'int='],
]) {
  const start = marker ? input.indexOf(marker, 6) : input.length;
  const length = marker === '=>' ? 2 : marker === 'int=' ? 3 : marker ? 1 : 0;
  bad(input, error, start, length);
}
for (const [input, error, marker] of [
  ['let x:{', 'ExpectedClose', ''], ['let x:{field', 'ExpectedColon', ''],
  ['let x:{field:', 'ExpectedType', ''], ['let x:{field:int', 'ExpectedTypeSemicolon', ''],
  ['let x:{field:int;', 'ExpectedClose', ''], ['let x:{field int;}=0; in x', 'ExpectedColon', 'int'],
  ['let x:{field:;}=0; in x', 'ExpectedType', ';'], ['let x:{field:int}=0; in x', 'ExpectedTypeSemicolon', '}'],
  ['let x:{field:int,}=0; in x', 'ExpectedTypeSemicolon', ','], ['let x:{field:int=1;}=0; in x', 'ExpectedTypeSemicolon', '=1'],
  ['let x:{field=1;}=0; in x', 'ExpectedColon', '=1'], ['let x:{field:int;;}=0; in x', 'ExpectedName', ';;'],
  ['let x:{field.name:int;}=0; in x', 'ExpectedColon', '.'], ['let x:{field::name:int;}=0; in x', 'ExpectedColon', '::'],
  ['let x:{int:int;}=0; in x', 'ExpectedName', 'int'], ['let x:{fn:int;}=0; in x', 'ExpectedName', 'fn'],
  ['let x:{"field":int;}=0; in x', 'ExpectedName', '"field"'], ['let x:{field:ns::;}=0; in x', 'ExpectedName', ';'],
  ['let x:{field:int[3];}=0; in x', 'ExpectedTypeSemicolon', '['], ['let x:{}', 'ExpectedAssign', ''],
  ['let x:{field:{nested:int;};=0; in x', 'ExpectedName', '=0'],
]) {
  const start = marker ? input.indexOf(marker, 6) + (marker === ';;' ? 1 : 0) : input.length;
  const length = marker === '::' ? 2 : marker === '"field"' ? 7 : /^[a-z]+$/.test(marker) ? marker.length : marker ? 1 : 0;
  bad(input, error, start, length);
}
for (const [input, error, marker] of [
  ['if', 'ExpectedExpression', ''], ['if then 1 else 2', 'ExpectedExpression', 'then'],
  ['if a', 'ExpectedThen', ''], ['if a else b', 'ExpectedThen', 'else'],
  ['if a then', 'ExpectedExpression', ''], ['if a then else b', 'ExpectedExpression', 'else'],
  ['if a then b', 'ExpectedElse', ''], ['if a then b else', 'ExpectedExpression', ''],
  ['if a then b else c d', 'TrailingInput', 'd'], ['if(a)b else c', 'ExpectedThen', 'b'],
  ['then', 'ExpectedExpression', 'then'], ['a.then', 'ExpectedName', 'then'],
]) {
  const start = marker ? input.indexOf(marker) : input.length;
  bad(input, error, start, marker ? marker.length : 0);
}
for (const [input, error, marker] of [
  ['fn', 'ExpectedParameters', ''], ['fn x', 'ExpectedParameters', 'x'],
  ['fn(', 'ExpectedName', ''], ['fn(x)', 'ExpectedColon', ')'],
  ['fn(x:)', 'ExpectedType', ')'], ['fn(x:int', 'ExpectedClose', ''],
  ['fn(x:int,):int=>x', 'ExpectedName', ')'], ['fn(x:int=0):int=>x', 'ExpectedClose', '=0'],
  ['fn(x:int y:int):int=>x', 'ExpectedClose', 'y'], ['fn(int):int=>0', 'ExpectedName', 'int'],
  ['fn(x::T):int=>x', 'ExpectedColon', '::'], ['fn():', 'ExpectedType', ''],
  ['fn()=>0', 'ExpectedColon', '=>'], ['fn():int', 'ExpectedArrow', ''],
  ['fn():int=0', 'ExpectedArrow', '='], ['fn():int=>', 'ExpectedExpression', ''],
  ['fn():int=>return 0', 'ExpectedExpression', 'return'], ['a.fn', 'ExpectedName', 'fn'],
]) {
  const start = marker ? input.indexOf(marker, 2) : input.length;
  const length = ['::', '=>'].includes(marker) ? 2 : marker && /^[a-z]/.test(marker) ? marker.length : marker ? 1 : 0;
  bad(input, error, start, length);
}
for (const [input, error, marker] of [
  ['{', 'ExpectedClose', ''], ['{x=1;', 'ExpectedClose', ''], ['{x', 'ExpectedAssign', ''],
  ['{x 1;}', 'ExpectedAssign', '1'], ['{x=}', 'ExpectedExpression', '}'], ['{x=1}', 'ExpectedSemicolon', '}'],
  ['{x=1,y=2;}', 'ExpectedSemicolon', ','], ['{x=1;;}', 'ExpectedName', ';;'],
  ['{int x=1;}', 'ExpectedName', 'int'], ['{x.y=1;}', 'ExpectedAssign', '.'],
  ['{x::y=1;}', 'ExpectedAssign', '::'], ['{x:=1;}', 'ExpectedType', '='],
  ['{x:int;}', 'ExpectedAssign', ';'],
  ['{x:ns::=1;}', 'ExpectedName', '='], ['{x={y=1;};', 'ExpectedClose', ''],
  ['{x=let in 1}', 'ExpectedSemicolon', '}'], ['{x=1;}.', 'ExpectedName', ''],
]) {
  const start = marker ? input.indexOf(marker) + (marker === ';;' ? 1 : 0) : input.length;
  const length = marker === '::' ? 2 : marker && /^[a-z]/.test(marker) ? /^[a-z]+/.exec(marker)[0].length : undefined;
  bad(input, error, start, length);
}
for (const [input, error, marker] of [
  ['let x:', 'ExpectedType', ''], ['let x:=1; in x', 'ExpectedType', '='],
  ['let x:const int=1; in x', 'ExpectedType', 'const'], ['let x:let=1; in x', 'ExpectedType', 'let'],
  ['let x:(int)=1; in x', 'ExpectedType', '('], ['let x: ::T=1; in x', 'ExpectedType', '::'],
  ['let x:::T=1; in x', 'ExpectedAssign', '::'],
  ['let x:int', 'ExpectedAssign', ''], ['let x:int in x', 'ExpectedAssign', 'in x'],
  ['let x:int[3]=1; in x', 'ExpectedAssign', '['], ['let x:ns.T=1; in x', 'ExpectedAssign', '.'],
  ['let x:ns::=1; in x', 'ExpectedName', '='], ['let x:ns::int=1; in x', 'ExpectedName', 'int'],
  ['let x:int:bool=1; in x', 'ExpectedAssign', ':bool'], ['let x:int=; in x', 'ExpectedExpression', ';'],
]) {
  const start = marker ? input.indexOf(marker, 4) : input.length;
  const length = marker === '::' ? 2 : marker && /^[a-z]/.test(marker) ? /^[a-z]+/.exec(marker)[0].length : undefined;
  bad(input, error, start, length);
}
bad('@', 'Lexical', 0, 1, 'UnsupportedCharacter');
bad('\0', 'Lexical', 0, 1, 'Nul');
bad('2147483649', 'Lexical', 0, 10, 'IntegerRange');
bad('12x', 'Lexical', 0, 2, 'IntegerSuffix');
bad('f("ok","\\q")', 'Lexical', 7, 3, 'UnsupportedEscape');
bad('let @', 'Lexical', 4, 1, 'UnsupportedCharacter');
bad('let x=@', 'Lexical', 6, 1, 'UnsupportedCharacter');
bad('let x="ok"; in "\\q"', 'Lexical', 15, 3, 'UnsupportedEscape');
bad('let x="retained"; in +', 'ExpectedExpression');
bad('let x=42;', 'ExpectedIn');
bad('let x:@', 'Lexical', 6, 1, 'UnsupportedCharacter');
bad('let x:ns::@', 'Lexical', 10, 1, 'UnsupportedCharacter');
bad('let x:int=@', 'Lexical', 10, 1, 'UnsupportedCharacter');
bad('{@}', 'Lexical', 1, 1, 'UnsupportedCharacter');
bad('{x=@}', 'Lexical', 3, 1, 'UnsupportedCharacter');
bad('{x="retained";y="\\q";}', 'Lexical', 16, 3, 'UnsupportedEscape');
bad('if @ then 1 else 2', 'Lexical', 3, 1, 'UnsupportedCharacter');
const badConditionalText = 'if a then "retained" else "\\q"';
bad(badConditionalText, 'Lexical', badConditionalText.indexOf('"\\q"'), 3, 'UnsupportedEscape');
bad('if a then "retained" else +', 'ExpectedExpression');
const badUnselectedBranch = 'if true then 42 else @';
bad(badUnselectedBranch, 'Lexical', badUnselectedBranch.indexOf('@'), 1, 'UnsupportedCharacter');
for (const input of ['fn(@):int=>0', 'fn(x:@):int=>0', 'fn():@=>0', 'fn():int=>@']) {
  bad(input, 'Lexical', input.indexOf('@'), 1, 'UnsupportedCharacter');
}
const badFunctionText = 'fn():string=>f("retained","\\q")';
bad(badFunctionText, 'Lexical', badFunctionText.indexOf('"\\q"'), 3, 'UnsupportedEscape');
for (const input of ['let x:fn(@):int=0; in x', 'let x:fn():@=0; in x']) {
  bad(input, 'Lexical', input.indexOf('@'), 1, 'UnsupportedCharacter');
}
for (const input of ['let x:{@}=0; in x', 'let x:{field:@;}=0; in x', 'let x:{field:int;@}=0; in x']) {
  bad(input, 'Lexical', input.indexOf('@'), 1, 'UnsupportedCharacter');
}
const badRecordTypeText = 'let saved="retained"; x:{field:int}=0; in x';
bad(badRecordTypeText, 'ExpectedTypeSemicolon', badRecordTypeText.indexOf('}'), 1);
for (const input of ['[@]', '[1,@]', '[1,]@']) bad(input, 'Lexical', input.indexOf('@'), 1, 'UnsupportedCharacter');
const badListText = '["retained",["\\q"]]';
bad(badListText, 'Lexical', badListText.indexOf('"\\q"'), 3, 'UnsupportedEscape');
bad('["retained",[1;2]]', 'ExpectedClose', 14, 1);
for (const input of ['let x:[@]=[]; in x', 'let x:[int@]=[]; in x', 'let x:[int]@']) {
  bad(input, 'Lexical', input.indexOf('@'), 1, 'UnsupportedCharacter');
}
const badListTypeText = 'let saved="retained"; x:[int,]=[]; in x';
bad(badListTypeText, 'ExpectedClose', badListTypeText.indexOf(','), 1);
good('maximum parenthesis depth', '('.repeat(47) + '1' + ')'.repeat(47), node('Integer', 47, 1, { value: -1 }));
bad('('.repeat(48) + '1' + ')'.repeat(48), 'TooDeep', 48);
let deep = node('Bool', 47, 4, { value: 1 });
for (let index = 46; index >= 0; --index) deep = node('Unary', index, 1, { op: 'Bang', left: deep });
good('maximum unary depth', '!'.repeat(47) + 'true', deep);
bad('!'.repeat(48) + 'true', 'TooDeep', 48, 4);
let nested = node('Integer', 94, 1, { value: -1 });
for (let index = 46; index >= 0; --index) nested = node('Call', index * 2 + 1, 1,
  { left: node('Name', index * 2, 1), right: nested });
good('maximum call depth', 'f('.repeat(47) + '1' + ')'.repeat(47), nested);
bad('f('.repeat(48) + '1' + ')'.repeat(48), 'TooDeep', 96);
let nestedList = node('Integer', 47, 1);
for (let index = 46; index >= 0; --index) nestedList = node('List', index, 1, { left: nestedList });
good('maximum list element depth', '['.repeat(47) + '0' + ']'.repeat(47), nestedList);
bad('['.repeat(48) + '0' + ']'.repeat(48), 'TooDeep', 48);
let emptyListDepth = node('List', 47, 1);
for (let index = 46; index >= 0; --index) emptyListDepth = node('List', index, 1, { left: emptyListDepth });
good('empty list fits at maximum expression depth', '['.repeat(48) + ']'.repeat(48), emptyListDepth);
bad('['.repeat(49) + ']'.repeat(49), 'TooDeep', 48);
let assignment = node('Name', 94, 1);
for (let index = 46; index >= 0; --index) assignment = node('Assign', index * 2 + 1, 1,
  { op: 'Assign', left: node('Name', index * 2, 1), right: assignment });
good('maximum assignment depth', 'a='.repeat(47) + 'z', assignment);
bad('a='.repeat(48) + 'z', 'TooDeep', 96);
let letDepth = node('Integer', 47 * 7, 1, { value: -1 });
for (let index = 46; index >= 0; --index) letDepth = node('Let', index * 7, 3, { right: letDepth });
good('maximum let body depth', 'let in '.repeat(47) + '1', letDepth);
bad('let in '.repeat(48) + '1', 'TooDeep', 48 * 7);
let initializerInput = 'let x='.repeat(47) + '0';
let initializerTree = node('Integer', initializerInput.length - 1, 1);
for (let index = 46; index >= 0; --index) {
  initializerInput += '; in ';
  const body = node('Integer', initializerInput.length, 1); initializerInput += '0';
  initializerTree = node('Let', index * 6, 3, { left: node('Binding', index * 6 + 4, 1, { left: initializerTree }), right: body });
}
good('maximum let initializer depth', initializerInput, initializerTree);
bad('let x='.repeat(48) + '0' + '; in 0'.repeat(48), 'TooDeep', 48 * 6);
let typedInput = 'let x:int='.repeat(47) + '0';
let typedTree = node('Integer', typedInput.length - 1, 1);
for (let index = 46; index >= 0; --index) {
  typedInput += '; in ';
  const body = node('Integer', typedInput.length, 1); typedInput += '0';
  typedTree = node('Let', index * 10, 3, { left: node('Binding', index * 10 + 4, 1, {
    left: typedTree, right: node('Type', index * 10 + 6, 3, { value: typeValues.Int }),
  }), right: body });
}
good('annotations share the existing initializer depth limit', typedInput, typedTree);
bad('let x:int='.repeat(48) + '0' + '; in 0'.repeat(48), 'TooDeep', 48 * 10);
let nestedRecord = node('Integer', 47 * 3, 1);
for (let index = 46; index >= 0; --index) nestedRecord = node('Record', index * 3, 1, {
  left: node('Binding', index * 3 + 1, 1, { left: nestedRecord }),
});
good('maximum nested record depth', '{x='.repeat(47) + '0' + ';}'.repeat(47), nestedRecord);
bad('{x='.repeat(48) + '0' + ';}'.repeat(48), 'TooDeep', 48 * 3);
let typedRecord = node('Integer', 47 * 7, 1);
for (let index = 46; index >= 0; --index) typedRecord = node('Record', index * 7, 1, {
  left: node('Binding', index * 7 + 1, 1, { left: typedRecord, right: node('Type', index * 7 + 3, 3, { value: typeValues.Int }) }),
});
good('maximum annotated record depth', '{x:int='.repeat(47) + '0' + ';}'.repeat(47), typedRecord);
bad('{x:int='.repeat(48) + '0' + ';}'.repeat(48), 'TooDeep', 48 * 7);
let yesDepthInput = 'if a then '.repeat(47) + '0';
let yesDepth = node('Integer', yesDepthInput.length - 1, 1);
for (let index = 46; index >= 0; --index) {
  yesDepthInput += ' else ';
  const no = node('Integer', yesDepthInput.length, 1); yesDepthInput += '0';
  yesDepth = node('If', index * 10, 2, { left: node('Name', index * 10 + 3, 1),
    right: node('Branches', index * 10 + 5, 4, { left: yesDepth, right: no }) });
}
good('maximum consequent depth', yesDepthInput, yesDepth);
bad('if a then '.repeat(48) + '0' + ' else 0'.repeat(48), 'TooDeep', 47 * 10 + 3);
let noDepth = node('Integer', 47 * 17, 1);
for (let index = 46; index >= 0; --index) noDepth = node('If', index * 17, 2, {
  left: node('Name', index * 17 + 3, 1), right: node('Branches', index * 17 + 5, 4, {
    left: node('Integer', index * 17 + 10, 1), right: noDepth,
  }),
});
good('maximum alternative depth', 'if a then 0 else '.repeat(47) + '0', noDepth);
bad('if a then 0 else '.repeat(48) + '0', 'TooDeep', 47 * 17 + 3);
let conditionDepthInput = 'if '.repeat(47) + 'a';
let conditionDepth = node('Name', 47 * 3, 1);
for (let index = 46; index >= 0; --index) {
  const separator = conditionDepthInput.length + 1; conditionDepthInput += ' then ';
  const yes = node('Integer', conditionDepthInput.length, 1); conditionDepthInput += '0 else ';
  const no = node('Integer', conditionDepthInput.length, 1); conditionDepthInput += '0';
  conditionDepth = node('If', index * 3, 2, { left: conditionDepth, right: node('Branches', separator, 4, { left: yes, right: no }) });
}
good('maximum nested condition depth', conditionDepthInput, conditionDepth);
bad('if '.repeat(48) + 'a' + ' then 0 else 0'.repeat(48), 'TooDeep', 48 * 3);
let functionDepth = node('Integer', 47 * 10, 1);
for (let index = 46; index >= 0; --index) functionDepth = node('Function', index * 10, 2, { right: node('Signature', index * 10 + 4, 1, {
  left: node('Type', index * 10 + 5, 3, { value: typeValues.Int }), right: functionDepth,
}) });
good('maximum nested function body depth', 'fn():int=>'.repeat(47) + '0', functionDepth);
bad('fn():int=>'.repeat(48) + '0', 'TooDeep', 48 * 10);
let resultType = node('Type', 6 + 47 * 5, 3, { value: typeValues.Int });
for (let index = 46; index >= 0; --index) resultType = node('Type', 6 + index * 5, 2, { value: 8, right: resultType });
const resultTypeInput = 'let x:' + 'fn():'.repeat(47) + 'int=0; in x';
good('maximum function-type result depth', resultTypeInput, node('Let', 0, 3, {
  left: node('Binding', 4, 1, { left: node('Integer', resultTypeInput.indexOf('=') + 1, 1), right: resultType }),
  right: node('Name', resultTypeInput.length - 1, 1),
}));
bad('let x:' + 'fn():'.repeat(48) + 'int=0; in x', 'TooDeep', 6 + 47 * 5, 2);
let parameterTypeInput = 'let x:' + 'fn('.repeat(47) + 'int';
let parameterType = node('Type', parameterTypeInput.length - 3, 3, { value: typeValues.Int });
for (let index = 46; index >= 0; --index) {
  parameterTypeInput += '):';
  const result = node('Type', parameterTypeInput.length, 3, { value: typeValues.Int }); parameterTypeInput += 'int';
  parameterType = node('Type', 6 + index * 3, 2, { value: 8, left: parameterType, right: result });
}
parameterTypeInput += '=0; in x';
good('maximum function-type parameter depth', parameterTypeInput, node('Let', 0, 3, {
  left: node('Binding', 4, 1, { left: node('Integer', parameterTypeInput.indexOf('=') + 1, 1), right: parameterType }),
  right: node('Name', parameterTypeInput.length - 1, 1),
}));
bad('let x:' + 'fn('.repeat(48) + 'int' + '):int'.repeat(48) + '=0; in x', 'TooDeep', 6 + 47 * 3, 2);
let recordTypeDepth = node('Type', 6 + 47 * 3, 3, { value: typeValues.Int });
for (let index = 46; index >= 0; --index) recordTypeDepth = node('Type', 6 + index * 3, 1, { value: 9,
  left: node('TypeField', 7 + index * 3, 1, { left: recordTypeDepth }),
});
const recordTypeDepthInput = 'let x:' + '{f:'.repeat(47) + 'int' + ';}'.repeat(47) + '=0; in x';
good('maximum record-type depth', recordTypeDepthInput, node('Let', 0, 3, {
  left: node('Binding', 4, 1, { left: node('Integer', recordTypeDepthInput.indexOf('=') + 1, 1), right: recordTypeDepth }),
  right: node('Name', recordTypeDepthInput.length - 1, 1),
}));
bad('let x:' + '{f:'.repeat(48) + 'int' + ';}'.repeat(48) + '=0; in x', 'TooDeep', 6 + 47 * 3, 1);
let listTypeDepth = node('Type', 6 + 47, 3, { value: typeValues.Int });
for (let index = 46; index >= 0; --index) listTypeDepth = node('Type', 6 + index, 1, { value: 10, left: listTypeDepth });
const listTypeDepthInput = 'let x:' + '['.repeat(47) + 'int' + ']'.repeat(47) + '=0; in x';
good('maximum list-type depth', listTypeDepthInput, node('Let', 0, 3, {
  left: node('Binding', 4, 1, { left: node('Integer', listTypeDepthInput.indexOf('=') + 1, 1), right: listTypeDepth }),
  right: node('Name', listTypeDepthInput.length - 1, 1),
}));
bad('let x:' + '['.repeat(48) + 'int' + ']'.repeat(48) + '=0; in x', 'TooDeep', 6 + 47, 1);
let mixedListTypePrefix = 'let x:', mixedListTypeSuffix = '', mixedListTypeSpans = [];
for (let index = 0; index < 47; ++index) {
  mixedListTypeSpans.push(mixedListTypePrefix.length); mixedListTypePrefix += ['[', '{f:', 'fn():'][index % 3];
}
let mixedListType = node('Type', mixedListTypePrefix.length, 3, { value: typeValues.Int });
for (let index = 46; index >= 0; --index) {
  const start = mixedListTypeSpans[index];
  if (index % 3 === 0) { mixedListType = node('Type', start, 1, { value: 10, left: mixedListType }); mixedListTypeSuffix += ']'; }
  else if (index % 3 === 1) { mixedListType = node('Type', start, 1, { value: 9, left: node('TypeField', start + 1, 1, { left: mixedListType }) }); mixedListTypeSuffix += ';}'; }
  else mixedListType = node('Type', start, 2, { value: 8, right: mixedListType });
}
const mixedListTypeInput = mixedListTypePrefix + 'int' + mixedListTypeSuffix + '=0; in x';
good('list, record and function types share maximum depth', mixedListTypeInput, node('Let', 0, 3, {
  left: node('Binding', 4, 1, { left: node('Integer', mixedListTypeInput.indexOf('=') + 1, 1), right: mixedListType }),
  right: node('Name', mixedListTypeInput.length - 1, 1),
}));
bad(mixedListTypePrefix + '[int]' + mixedListTypeSuffix + '=0; in x', 'TooDeep', mixedListTypePrefix.length, 1);
let mixedTypeInput = 'let x:', mixedTypeSpans = [];
for (let index = 0; index < 47; ++index) {
  mixedTypeSpans.push(mixedTypeInput.length); mixedTypeInput += index % 2 ? 'fn():' : '{f:';
}
let mixedType = node('Type', mixedTypeInput.length, 3, { value: typeValues.Int }); mixedTypeInput += 'int';
for (let index = 46; index >= 0; --index) {
  const start = mixedTypeSpans[index];
  if (index % 2) mixedType = node('Type', start, 2, { value: 8, right: mixedType });
  else { mixedType = node('Type', start, 1, { value: 9, left: node('TypeField', start + 1, 1, { left: mixedType }) }); mixedTypeInput += ';}'; }
}
mixedTypeInput += '=0; in x';
good('record and function types share maximum depth', mixedTypeInput, node('Let', 0, 3, {
  left: node('Binding', 4, 1, { left: node('Integer', mixedTypeInput.indexOf('=') + 1, 1), right: mixedType }),
  right: node('Name', mixedTypeInput.length - 1, 1),
}));
const mixedTypeOverflow = 'let x:' + '{f:fn():'.repeat(24) + 'int' + ';}'.repeat(24) + '=0; in x';
bad(mixedTypeOverflow, 'TooDeep', 6 + 23 * 8 + 3, 2);
let large = node('Name', 0, 1);
for (let index = 0; index < 2047; ++index) large = node('Postfix', 1 + index * 2, 2, { op: 'Increment', left: large });
good('maximum arena', 'x' + '++'.repeat(2047), large);
bad('x' + '++'.repeat(2048), 'TooManyNodes', 4095, 2);
bad(Array(1025).fill('a').join('+'), 'TooManyNodes', 2047);
bad('a::'.repeat(2048) + 'a', 'TooManyNodes', 6144);
const manyArguments = node('Call', 1, 1, { left: node('Name', 0, 1) });
let lastArgument = null;
for (let index = 0; index < 2046; ++index) {
  const argument = node('Integer', 2 + index * 2, 1);
  if (lastArgument) lastArgument.next = argument; else manyArguments.right = argument;
  lastArgument = argument;
}
good('maximum argument arena', `f(${Array(2046).fill('0').join(',')})`, manyArguments);
bad(`f(${Array(2047).fill('0').join(',')})`, 'TooManyNodes', 1);
for (const trailing of [false, true]) rendered(`full list element arena ${trailing}`, listValue(Array.from({ length: 2047 }, () => integer(0)), trailing));
const listElementOverflow = '[' + Array(2048).fill('0').join(',') + ']';
bad(listElementOverflow, 'TooManyNodes', 1 + 2047 * 2, 1);
rendered('list element arena leaves no room for index', { kind: 'Index', left: listValue(Array.from({ length: 2046 }, () => integer(0))), right: integer(0) });
const listIndexOverflow = fixtures.pop();
bad(listIndexOverflow.input, 'TooManyNodes', listIndexOverflow.tree.start, 1);
const fullLet = node('Let', 0, 3, { right: node('Integer', 4 + 1023 * 4 + 3, 1) });
let lastBinding = null;
for (let index = 0; index < 1023; ++index) {
  const current = node('Binding', 4 + index * 4, 1, { left: node('Integer', 6 + index * 4, 1) });
  if (lastBinding) lastBinding.next = current; else fullLet.left = current;
  lastBinding = current;
}
good('full let arena', 'let ' + 'x=0;'.repeat(1023) + 'in 0', fullLet);
bad('let ' + 'x=0;'.repeat(1024) + 'in 0', 'TooManyNodes', 4 + 1023 * 4);
bad('let ' + 'x=0;'.repeat(1023) + 'in 0+1', 'TooManyNodes', 4 + 1023 * 4 + 5);
const fullTypedLet = node('Let', 0, 3, { right: node('Integer', 4 + 682 * 8 + 3, 1) });
let lastTypedBinding = null;
for (let index = 0; index < 682; ++index) {
  const current = node('Binding', 4 + index * 8, 1, { left: node('Integer', 10 + index * 8, 1),
    right: node('Type', 6 + index * 8, 3, { value: typeValues.Int }) });
  if (lastTypedBinding) lastTypedBinding.next = current; else fullTypedLet.left = current;
  lastTypedBinding = current;
}
good('full annotated binding arena', 'let ' + 'x:int=0;'.repeat(682) + 'in 0', fullTypedLet);
bad('let ' + 'x:int=0;'.repeat(683) + 'in 0', 'TooManyNodes', 10 + 682 * 8);
rendered('full annotation name arena', letIn([binding('x', integer(0), { type: 'Named', typeName: Array(2043).fill('t').join('::') })], integer(0)));
for (let count = 2044; count <= 2048; ++count) {
  rendered('annotation arena overflow', letIn([binding('x', integer(0), { type: 'Named', typeName: Array(count).fill('t').join('::') })], integer(0)));
  const fixture = fixtures.pop(), bound = fixture.tree.left;
  let at = [fixture.tree.right, bound, bound.left, bound.right][count - 2044];
  if (count === 2048) { at = bound.right.left; while (at.right) at = at.right; }
  bad(fixture.input, 'TooManyNodes', at.start, at.length);
}
for (const [count, typed] of [[1023, false], [682, true]]) {
  const fields = Array.from({ length: count }, () => binding('x', integer(0), typed ? { type: 'Int' } : {}));
  rendered(`full record arena and postfix access ${typed}`, { kind: 'Field', left: record(fields), field: 'x' });
}
bad('{' + 'x=0;'.repeat(1024) + '}', 'TooManyNodes', 1 + 1023 * 4);
let fullConditionalBody = node('Name', 17, 1);
for (let index = 0; index < 2043; ++index) fullConditionalBody = node('Postfix', 18 + index * 2, 2, { op: 'Increment', left: fullConditionalBody });
good('conditional branch-pair fills the arena', 'if a then b else x' + '++'.repeat(2043), node('If', 0, 2, {
  left: node('Name', 3, 1), right: node('Branches', 5, 4, { left: node('Name', 10, 1), right: fullConditionalBody }),
}));
bad('if a then b else x' + '++'.repeat(2044), 'TooManyNodes', 5, 4);
rendered('conditional fields fill the shared arena', { kind: 'Field', field: 'x', left: record(Array.from({ length: 341 }, () =>
  binding('x', conditional(named('a'), integer(0), integer(0))))) });
rendered('conditional field arena overflow', record(Array.from({ length: 342 }, () => binding('x', conditional(named('a'), integer(0), integer(0))))));
const conditionalOverflow = fixtures.pop();
let finalConditionalField = conditionalOverflow.tree.left; while (finalConditionalField.next) finalConditionalField = finalConditionalField.next;
bad(conditionalOverflow.input, 'TooManyNodes', finalConditionalField.left.left.start, 1);
rendered('full function parameter arena', functionValue(Array.from({ length: 1022 }, () => parameter('x')), integer(0)));
rendered('function parameter arena overflow', functionValue(Array.from({ length: 1023 }, () => parameter('x')), integer(0)));
const parameterOverflow = fixtures.pop();
bad(parameterOverflow.input, 'TooManyNodes', parameterOverflow.tree.right.right.start, 1);
rendered('parameter node allocation overflow', functionValue(Array.from({ length: 1024 }, () => parameter('x')), integer(0)));
const parameterNodeOverflow = fixtures.pop();
let finalParameter = parameterNodeOverflow.tree.left; while (finalParameter.next) finalParameter = finalParameter.next;
bad(parameterNodeOverflow.input, 'TooManyNodes', finalParameter.start, finalParameter.length);
let fullFunctionBody = node('Name', 10, 1);
for (let index = 0; index < 2044; ++index) fullFunctionBody = node('Postfix', 11 + index * 2, 2, { op: 'Increment', left: fullFunctionBody });
good('function signature fills the arena', 'fn():int=>x' + '++'.repeat(2044), node('Function', 0, 2, { right: node('Signature', 4, 1, {
  left: node('Type', 5, 3, { value: typeValues.Int }), right: fullFunctionBody,
}) }));
bad('fn():int=>x' + '++'.repeat(2045), 'TooManyNodes', 4, 1);
rendered('full function-type parameter arena', letIn([binding('x', integer(0), functionType(Array.from({ length: 2042 }, () => ({ type: 'Int' }))))], named('x')));
for (let count = 2043; count <= 2047; ++count) {
  rendered('function-type arena overflow', letIn([binding('x', integer(0), functionType(Array.from({ length: count }, () => ({ type: 'Int' }))))], named('x')));
  const fixture = fixtures.pop(), bound = fixture.tree.left;
  let at = [fixture.tree.right, bound, bound.left, bound.right.right][count - 2043];
  if (count === 2047) { at = bound.right.left; while (at.next) at = at.next; }
  bad(fixture.input, 'TooManyNodes', at.start, at.length);
}
const manyTypeFields = count => recordType(Array.from({ length: count }, () => ({ name: 'f', type: 'Int' })));
rendered('full record-type field arena', letIn([binding('x', { kind: 'Unary', operator: '+', left: integer(0) }, manyTypeFields(1021))], named('x')));
for (const count of [1022, 1023, 1024]) {
  rendered('record-type arena overflow', letIn([binding('x', integer(0), manyTypeFields(count))], named('x')));
  const fixture = fixtures.pop(); let at = count === 1022 ? fixture.tree.right : fixture.tree.left.left;
  if (count === 1024) { at = fixture.tree.left.right.left; while (at.next) at = at.next; at = at.left; }
  bad(fixture.input, 'TooManyNodes', at.start, at.length);
}
rendered('record-type field node allocation overflow', letIn([
  binding('saved', { kind: 'Text', text: 'retained\0\xff' }, { type: 'String' }), binding('x', integer(0), manyTypeFields(1022)),
], named('x')));
const typeFieldOverflow = fixtures.pop(); let finalTypeField = typeFieldOverflow.tree.left.next.right.left;
while (finalTypeField.next) finalTypeField = finalTypeField.next;
bad(typeFieldOverflow.input, 'TooManyNodes', finalTypeField.start, finalTypeField.length);
const manyListTypes = count => functionType(Array.from({ length: count }, () => listType()));
rendered('full list-type parameter arena', letIn([binding('x', integer(0), manyListTypes(1021))], named('x')));
for (const count of [1022, 1023, 1024]) {
  rendered('list-type arena overflow', letIn([binding('x', integer(0), manyListTypes(count))], named('x')));
  const fixture = fixtures.pop(), bound = fixture.tree.left;
  let at = count === 1022 ? bound : bound.right.right;
  if (count === 1024) { at = bound.right.left; while (at.next) at = at.next; }
  bad(fixture.input, 'TooManyNodes', at.start, at.length);
}
rendered('list element type allocation overflow after strings', letIn([
  binding('saved', { kind: 'Text', text: 'retained\0\xff' }, { type: 'String' }), binding('x', integer(0), manyListTypes(1022)),
], named('x')));
const listElementTypeOverflow = fixtures.pop(); let lastListType = listElementTypeOverflow.tree.left.next.right.left;
while (lastListType.next) lastListType = lastListType.next;
bad(listElementTypeOverflow.input, 'TooManyNodes', lastListType.left.start, lastListType.left.length);

function flatten(tree) {
  const nodes = [], pending = [tree], ids = new Map();
  while (pending.length) {
    const current = pending.pop();
    assert.ok(!ids.has(current), 'model must be a tree, not an aliased graph');
    ids.set(current, nodes.length); nodes.push(current);
    for (const child of [current.next, current.right, current.left]) if (child) pending.push(child);
  }
  return { nodes, ids };
}
const helpers = `
static int ids[parser::max_nodes];
static bool seen[parser::max_nodes];
bool load(string input) {
    lexer::reset();
    for (int index = 0; index < input.length; index++) if (!lexer::append(input[index])) return false;
    return true;
}
bool invalid_node(int id) {
    parser::Node value = parser::node(id);
    return value.kind == parser::kind::Invalid && value.op == parser::op::None &&
        value.start == 0 && value.length == 0 && value.line == 0 && value.column == 0 &&
        value.value == 0 && value.text_length == 0 && value.left == -1 && value.right == -1 && value.next == -1 &&
        parser::text_byte(id, 0) == -1;
}
bool check(int index, int kind, int op, int start, int length, int line, int column,
           int value, string text, int left, int right, int next) {
    int id = ids[index];
    if (id < 0 || id >= parser::node_count() || seen[id]) return false;
    seen[id] = true;
    parser::Node actual = parser::node(id);
    if (actual.kind != kind || actual.op != op || actual.start != start || actual.length != length ||
        actual.line != line || actual.column != column || actual.value != value || actual.text_length != text.length) return false;
    if (left == -1) { if (actual.left != -1) return false; } else ids[left] = actual.left;
    if (right == -1) { if (actual.right != -1) return false; } else ids[right] = actual.right;
    if (next == -1) { if (actual.next != -1) return false; } else ids[next] = actual.next;
    for (int at = 0; at < text.length; at++) if (parser::text_byte(id, at) != int(text[at])) return false;
    return parser::text_byte(id, -1) == -1 && parser::text_byte(id, text.length) == -1;
}
`;
let batches = 0;
function runBatch(batch) {
  const functions = [], cases = [];
  for (const [index, fixture] of batch.entries()) {
    let assertions;
    if (fixture.error) {
      const prefix = fixture.input.slice(0, fixture.start);
      assertions = `if (parser::parse() != -1 || parser::node_count() != 0 || !invalid_node(0)) return false;
        parser::Diagnostic error = parser::diagnostic();
        if (error.kind != parser::Error::${fixture.error} || error.lexical != lexer::Error::${fixture.lexical} ||
            error.start != ${fixture.start} || error.length != ${fixture.length} ||
            error.line != ${prefix.split('\n').length} || error.column != ${fixture.start - prefix.lastIndexOf('\n')}) return false;`;
    } else {
      const { nodes, ids } = flatten(fixture.tree), chunks = [];
      for (let at = 0; at < nodes.length; at += 24) {
        const name = `check_${index}_${at}`;
        const assertions = nodes.slice(at, at + 24).map((node, offset) => {
          const prefix = fixture.input.slice(0, node.start);
          return `if (!check(${at + offset},parser::kind::${node.kind},parser::op::${node.op},${node.start},${node.length},
            ${prefix.split('\n').length},${node.start - prefix.lastIndexOf('\n')},${node.value},${quote(node.text)},
            ${ids.get(node.left) ?? -1},${ids.get(node.right) ?? -1},${ids.get(node.next) ?? -1})) return false;`;
        });
        functions.push(`bool ${name}(){${assertions.join('\n')}return true;}`); chunks.push(`if (!${name}()) return false;`);
      }
      assertions = `ids[0] = parser::parse();
        if (ids[0] == -1 || parser::node_count() != ${nodes.length}) return false;
        if (!invalid_node(-1) || !invalid_node(${nodes.length})) return false;
        for (int id = 0; id < ${nodes.length}; id++) seen[id] = false;
        lexer::rewind();
        lexer::next();
        ${chunks.join('\n')}
        parser::Diagnostic error = parser::diagnostic();
        if (error.kind != parser::Error::None || error.lexical != lexer::Error::None ||
            error.start != 0 || error.length != 0 || error.line != 1 || error.column != 1) return false;`;
      nodeChecks += nodes.length * 4;
    }
    functions.push(`bool case_${index}(){
      if (!load(${quote(fixture.input)})) return false;
      for (int pass = 0; pass < 2; pass++) { ${assertions} }
      return !lexer::append(byte(32));
    }`);
    cases.push(`if (!case_${index}()) return ${index + 1};`);
  }
  const source = resolve(work, 'main.l'), output = resolve(work, 'model.lbc');
  writeFileSync(source, `module tests.main;\nimport l.compiler.lexer as lexer;\nimport l.compiler.expressions as parser;\n${helpers}\n${functions.join('\n')}\nint main(){${cases.join('\n')}return 0;}`);
  try {
    assert.equal(command(0, ['run', source, '--manifest', manifest]).stderr, '');
    command(0, ['compile', source, '--manifest', manifest, '-o', output]);
    command(0, ['check', output]);
    assert.equal(command(0, ['run', output]).stderr, '');
  } catch (error) { error.message += `\nFixtures: ${batch.map(f => f.name).join(', ')}`; throw error; }
  ++batches;
}
let batch = [];
for (const fixture of fixtures) {
  if (fixture.input.length > 1000 || (fixture.tree && flatten(fixture.tree).nodes.length > 100)) {
    if (batch.length) runBatch(batch);
    batch = []; runBatch([fixture]);
  } else {
    batch.push(fixture);
    if (batch.length === 6) { runBatch(batch); batch = []; }
  }
}
if (batch.length) runBatch(batch);
const driver = resolve(root, 'bootstrap/stage1/expression_main.l');
const driverManifest = resolve(root, 'bootstrap/stage1/package.json');
const output = resolve(work, 'expressions.lbc');
command(0, ['compile', driver, '--manifest', driverManifest, '-o', output]);
for (const [input, status, error] of [
  ['a = f(1, P{2,}).field[0] + -2147483648', 0, ''],
  ['1 + true', 0, ''], ['unknown(42)', 0, ''], ['2147483648', 0, ''],
  ['inlet + let0', 0, ''],
  ['let x=42; in x', 0, ''], ['let in unknown(42)', 0, ''],
  ['f(let a=1; in a, let b=2; in b)', 0, ''],
  ['let answer:int=42; text:string="value"; item:pkg::Item=unknown; in answer', 0, ''],
  ['{}', 0, ''], ['{answer:int=42;}.answer', 0, ''],
  ['let value={answer=42;}; in value.answer', 0, ''],
  ['f({a=1;}, {b={};})', 0, ''], ['{x=let in 1;}', 0, ''],
  ['if true then 42 else unknown(0)', 0, ''],
  ['f(if a then b else c, if d then e else f)', 0, ''],
  ['if a', 65, "expression:1:5: error: expected 'then' after condition\n"],
  ['if a then b', 65, "expression:1:12: error: expected 'else' after conditional branch\n"],
  ['{x=1;', 65, 'expression:1:6: error: expected closing delimiter\n'],
  ['{x:=1;}', 65, 'expression:1:4: error: expected type\n'],
  ['let', 65, "expression:1:4: error: expected 'in' after bindings\n"],
  ['let x 1; in x', 65, "expression:1:7: error: expected '=' after binding\n"],
  ['let x:', 65, 'expression:1:7: error: expected type\n'],
  ['let inc:fn(int):int=fn(x:int):int=>x+1; in inc(41)', 0, ''],
  ['fn(f:fn(int):int,x:int):int=>f(x)', 0, ''],
  ['fn(x:int):fn(int):int=>fn(y:int):int=>x+y', 0, ''],
  ['let x:{answer:int;}={answer=42;}; in x.answer', 0, ''],
  ['fn(x:{value:int;}):{value:int;}=>x', 0, ''],
  ['let x:{f:int}=0; in x', 65, "expression:1:13: error: expected ';' after type field\n"],
  ['[]', 0, ''], ['[1,2,3,][0]', 0, ''],
  ['let values:[int]=[20,22]; in values[0]+values[1]', 0, ''],
  ['fn(xs:[{value:int;}]):[[int]]=>[[1]]', 0, ''],
  ['let x:[]=[]; in x', 65, 'expression:1:8: error: expected type\n'],
  ['let values=[1,if ready then 2 else 3,{answer=42;}]; in values[0]', 0, ''],
  ['[1 2]', 65, 'expression:1:4: error: expected closing delimiter\n'],
  ['[1,,]', 65, 'expression:1:4: error: expected expression\n'],
  ['fn(x:int):int=>x+1', 0, ''], ['(fn(x:int):int=>x)(42)', 0, ''],
  ['let add=fn(x:int,y:int):int=>x+y; in add(20,22)', 0, ''],
  ['fn', 65, "expression:1:3: error: expected '(' after 'fn'\n"],
  ['fn(x)', 65, "expression:1:5: error: expected ':' before type\n"],
  ['fn():int', 65, "expression:1:9: error: expected '=>' before function body\n"],
  ['let x=1 in x', 65, "expression:1:9: error: expected ';' after binding\n"],
  ['in', 65, 'expression:1:1: error: expected expression\n'],
  ['', 65, 'expression:1:1: error: expected expression\n'],
  ['a.', 65, 'expression:1:3: error: expected identifier\n'],
  ['int 1', 65, "expression:1:5: error: expected '(' after conversion type\n"],
  ['f(1,)', 65, 'expression:1:5: error: expected expression\n'],
  ['(1', 65, 'expression:1:3: error: expected closing delimiter\n'],
  ['1 2', 65, 'expression:1:3: error: unexpected token after expression\n'],
  ['\n @', 65, 'expression:2:2: error: unsupported character in Stage 0 source\n'],
  ['!'.repeat(48) + 'true', 65, 'expression:1:49: error: expression nesting exceeds 48\n'],
  ['x' + '++'.repeat(2048), 65, 'expression:1:4096: error: expression exceeds 2048 AST nodes\n'],
  [Buffer.concat([Buffer.alloc(65534, 32), Buffer.from('1')]), 0, ''],
  [Buffer.alloc(65536, 32), 65, 'expression: source exceeds 65535 bytes\n'],
]) for (const args of [['run', driver, '--manifest', driverManifest], ['run', output]]) {
  assert.equal(command(status, args, { input }).stderr, error);
}
console.log(`stage1 expressions: ${fixtures.length} fixtures, ${nodeChecks} modeled AST node checks, ${batches} batches, ${commands} commands passed`);
