import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/stage1-statements.'));
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({ version: 1, package: 'tests', module_roots: [
  { package: 'tests', prefix: 'tests', path: work },
  { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
], dependencies: [{ from: 'tests', to: 'l_compiler' }] }));
const quote = value => `"${[...Buffer.from(value, 'latin1')].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}"`;
const position = (input, start) => ({ line: input.slice(0, start).split('\n').length,
  column: start - input.slice(0, start).lastIndexOf('\n') });
let commands = 0, statementChecks = 0, expressionChecks = 0;
function command(status, args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}`);
  assert.equal(result.stdout, ''); ++commands; return result;
}
const expression = (kind, start, length, fields = {}) => ({ kind, op: 'None', start, length,
  value: 0, text: '', left: null, right: null, next: null, ...fields });
const typeValues = { Int: 1, Bool: 2, Byte: 3, String: 4, Void: 5, Auto: 6, Named: 7 };
const statement = (kind, start, length, fields = {}) => ({ kind, start, length,
  expression: null, init: null, condition: null, step: null, body: null, other: null, next: null,
  declaredType: 'Invalid', typeName: null, nameStart: 0, nameLength: 0, immutable: false,
  array: null, declaration: null, ...fields });
const fixtures = [];
function good(name, input, tree) { fixtures.push({ name, input, tree }); }
function bad(input, error, start = input.length, length = start === input.length ? 0 : 1,
  expressionError = 'None', lexical = 'None') {
  fixtures.push({ name: `bad ${JSON.stringify(input.slice(0, 50))}`, input, error, start, length, expressionError, lexical });
}

// Generate trees before syntax. Metadata is marked during emission, not reparsed.
function rendered(name, tree) {
  let input = '';
  const put = text => { const start = input.length; input += text; return start; };
  function annotation(tree) {
    const start = input.length;
    if (tree.type === 'List') {
      const result = expression('Type', put('['), 1, { value: 10 }); result.left = annotation(tree.element); put(']'); return result;
    }
    if (tree.type === 'Record') {
      const result = expression('Type', put('{'), 1, { value: 9 }); let last = null;
      for (const field of tree.fields) {
        const current = expression('TypeField', put(field.name), field.name.length); put(':'); current.left = annotation(field); put(';');
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put('}'); return result;
    }
    if (tree.type === 'Function') {
      const result = expression('Type', put('fn'), 2, { value: 8 }); put('('); let last = null;
      for (const parameter of tree.parameters) {
        if (last) put(',');
        const current = annotation(parameter);
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put('):'); result.right = annotation(tree.result); return result;
    }
    if (tree.type === 'Named') {
      const name = expr({ kind: 'Name', name: tree.typeName });
      return expression('Type', start, tree.typeName.split('::')[0].length, { value: typeValues.Named, left: name });
    }
    return expression('Type', put(tree.type.toLowerCase()), tree.type.length, { value: typeValues[tree.type] });
  }
  function expr(tree) {
    if (tree.kind === 'Integer') return expression('Integer', put(tree.number), tree.number.length,
      { value: -Number(BigInt(tree.number)) });
    if (tree.kind === 'Bool') return expression('Bool', put(String(tree.bool)), String(tree.bool).length, { value: Number(tree.bool) });
    if (tree.kind === 'Text') { const raw = quote(tree.text); return expression('Text', put(raw), raw.length, { text: tree.text }); }
    if (tree.kind === 'List') {
      const result = expression('List', put('['), 1); let last = null;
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
      const result = expression('If', put('if'), 2); put(' '); result.left = expr(tree.condition);
      put(' '); const branches = expression('Branches', put('then'), 4); put(' '); branches.left = expr(tree.yes);
      put(' else '); branches.right = expr(tree.no); result.right = branches; return result;
    }
    if (tree.kind === 'Function') {
      const result = expression('Function', put('fn'), 2); put('('); let last = null;
      for (const parameter of tree.parameters) {
        if (last) put(',');
        const current = expression('Parameter', put(parameter.name), parameter.name.length); put(':'); current.left = annotation(parameter);
        if (last) last.next = current; else result.left = current;
        last = current;
      }
      put(')'); const signature = expression('Signature', put(':'), 1); signature.left = annotation(tree.result);
      put('=>'); signature.right = expr(tree.body); result.right = signature; return result;
    }
    if (tree.kind === 'Let' || tree.kind === 'Record') {
      const result = expression(tree.kind, put(tree.kind === 'Record' ? '{' : 'let'), tree.kind === 'Record' ? 1 : 3); let last = null;
      for (const binding of tree.bindings) {
        put(' '); const current = expression('Binding', put(binding.name), binding.name.length);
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
    if (tree.kind === 'Name') {
      let first = null, last = null;
      for (const part of tree.name.split('::')) {
        if (last) put('::');
        const node = expression('Name', put(part), part.length);
        if (last) last.right = node; else first = node;
        last = node;
      }
      return first;
    }
    if (tree.kind === 'Convert') {
      const node = expression('Convert', put(tree.operator), tree.operator.length,
        { op: tree.operator === 'int' ? 'Int' : 'Byte' });
      put('('); node.left = expr(tree.left); put(')'); return node;
    }
    if (['Call', 'Struct', 'Index', 'Field', 'Postfix'].includes(tree.kind)) {
      put('('); const left = expr(tree.left); put(')');
      if (tree.kind === 'Field') { put('.'); return expression('Field', put(tree.field), tree.field.length, { left }); }
      if (tree.kind === 'Postfix') return expression('Postfix', put('++'), 2, { op: 'Increment', left });
      const node = expression(tree.kind, put(tree.kind === 'Call' ? '(' : tree.kind === 'Struct' ? '{' : '['), 1, { left });
      if (tree.kind === 'Index') node.right = expr(tree.right);
      else {
        let last = null;
        for (const argument of tree.arguments) {
          if (last) put(',');
          const current = expr(argument);
          if (last) last.next = current; else node.right = current;
          last = current;
        }
      }
      put(tree.kind === 'Call' ? ')' : tree.kind === 'Struct' ? '}' : ']'); return node;
    }
    put('(');
    const left = expr(tree.left);
    put(' ');
    const node = expression(tree.operator === '=' ? 'Assign' : 'Binary', put(tree.operator), tree.operator.length,
      { op: ({ '+': 'Plus', '*': 'Star', '=': 'Assign', '<': 'Less', '&&': 'And' })[tree.operator], left });
    put(' '); node.right = expr(tree.right); put(')'); return node;
  }
  function list(trees) {
    let first = null, last = null;
    for (const tree of trees) {
      put('\n'); const node = stmt(tree);
      if (last) last.next = node; else first = node;
      last = node;
    }
    return first;
  }
  function stmt(tree) {
    if (tree.kind === 'Declaration') {
      const start = input.length;
      const firstLength = tree.immutable ? 5 : tree.type === 'Named' ? tree.typeName.split('::')[0].length : tree.type.toLowerCase().length;
      const node = statement('Declaration', start, firstLength, { declaredType: tree.type, immutable: !!tree.immutable });
      if (tree.immutable) put('const ');
      if (tree.type === 'Named') node.typeName = expr({ kind: 'Name', name: tree.typeName });
      else put(tree.type.toLowerCase());
      put(' '); node.nameStart = put(tree.name); node.nameLength = tree.name.length;
      if (tree.array) { put('['); node.array = expr(tree.array); put(']'); }
      else { put(' = '); node.expression = expr(tree.value); }
      put(';'); return node;
    }
    if (tree.kind === 'Block') {
      const node = statement('Block', put('{'), 1); node.body = list(tree.children); put('\n}'); return node;
    }
    if (tree.kind === 'Empty') return statement('Empty', put(';'), 1);
    if (tree.kind === 'Expression') {
      const start = input.length, value = expr(tree.value), tail = input.slice(start);
      const leading = /^(?:[A-Za-z_][A-Za-z_0-9]*|[0-9]+|"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\(?:["\\nrt0]|x[0-9a-fA-F]{2}))*")/.exec(tail);
      const node = statement('Expression', start, leading ? leading[0].length : 1, { expression: value });
      put(';'); return node;
    }
    if (tree.kind === 'Return' || tree.kind === 'Break' || tree.kind === 'Continue') {
      const keyword = tree.kind.toLowerCase(), node = statement(tree.kind, put(keyword), keyword.length);
      if (tree.value) { put(' '); node.expression = expr(tree.value); }
      put(';'); return node;
    }
    const keyword = tree.kind.toLowerCase(), node = statement(tree.kind, put(keyword), keyword.length);
    put('(');
    if (tree.kind === 'For') {
      if (tree.declaration) node.declaration = stmt(tree.declaration);
      else { if (tree.init) node.init = expr(tree.init); put(';'); }
      if (tree.condition) node.condition = expr(tree.condition); put(';');
      if (tree.step) node.step = expr(tree.step);
    } else if (tree.kind === 'Switch') node.expression = expr(tree.selector);
    else node.condition = expr(tree.condition);
    put(')');
    if (tree.kind === 'Switch') {
      put('{'); let last = null;
      for (const label of tree.labels) {
        put('\n'); const keyword = label.kind.toLowerCase();
        const current = statement(label.kind, put(keyword), keyword.length);
        if (label.value) { put(' '); current.expression = expr(label.value); }
        put(':'); current.body = list(label.children);
        if (last) last.next = current; else node.body = current;
        last = current;
      }
      put('\n}');
    } else {
      node.body = stmt(tree.body);
      if (tree.other) { put(' else '); node.other = stmt(tree.other); }
    }
    return node;
  }
  const expected = stmt(tree);
  good(name, input, expected);
}
const integer = value => ({ kind: 'Integer', number: String(value) });
const named = name => ({ kind: 'Name', name });
const bool = value => ({ kind: 'Bool', bool: value });
const empty = () => ({ kind: 'Empty' });
const block = children => ({ kind: 'Block', children });
const declaration = (type, options = {}) => ({ kind: 'Declaration', type, name: 'local', value: integer(1), ...options });
const letValue = (value, options = {}) => ({ kind: 'Let', bindings: [{ name: 'x', value, ...options }], body: named('x') });
const recordValue = (value, options = {}) => ({ kind: 'Record', bindings: [{ name: 'x', value, ...options }] });
const conditional = (condition, yes, no) => ({ kind: 'If', condition, yes, no });
const functionValue = (parameters, body, result = { type: 'Int' }) => ({ kind: 'Function', parameters, body, result });
const functionType = (parameters = [], result = { type: 'Int' }) => ({ type: 'Function', parameters, result });
const recordType = (fields = []) => ({ type: 'Record', fields });
const listValue = (elements = [], trailing = false) => ({ kind: 'List', elements, trailing });
const listType = (element = { type: 'Int' }) => ({ type: 'List', element });
// Check resumed name prefixes with every precedence pair, independently reduced.
const binaryLevels = { '=': 1, '||': 2, '&&': 3, '==': 4, '!=': 4, '<': 5, '>': 5, '<=': 5, '>=': 5,
  '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };
const binaryNames = { '=': 'Assign', '||': 'Or', '&&': 'And', '==': 'Equal', '!=': 'NotEqual',
  '<': 'Less', '>': 'Greater', '<=': 'LessEqual', '>=': 'GreaterEqual', '+': 'Plus', '-': 'Minus',
  '*': 'Star', '/': 'Slash', '%': 'Percent' };
for (const first of Object.keys(binaryLevels)) for (const second of Object.keys(binaryLevels)) {
  const input = `a ${first} b ${second} c;`, values = [], stack = [];
  function reduce() {
    const operator = stack.pop(), right = values.pop(), left = values.pop();
    values.push(expression(operator.op === '=' ? 'Assign' : 'Binary', operator.start, operator.op.length,
      { op: binaryNames[operator.op], left, right }));
  }
  for (const token of [{ name: 'a', start: 0 }, { op: first, start: 2 }, { name: 'b', start: first.length + 3 },
    { op: second, start: first.length + 5 }, { name: 'c', start: first.length + second.length + 6 }]) {
    if (token.name) values.push(expression('Name', token.start, 1));
    else {
      while (stack.length && (binaryLevels[stack.at(-1).op] > binaryLevels[token.op] ||
        (binaryLevels[stack.at(-1).op] === binaryLevels[token.op] && token.op !== '='))) reduce();
      stack.push(token);
    }
  }
  while (stack.length) reduce();
  good(`resumed precedence ${first} ${second}`, input, statement('Expression', 0, 1, { expression: values[0] }));
}
rendered('empty', empty());
rendered('empty block', block([]));
rendered('return', { kind: 'Return' });
rendered('syntax-only context', block([{ kind: 'Break' }, { kind: 'Continue' }, { kind: 'Return', value: integer('2147483648') }]));
rendered('strings survive multiple expressions', block(['first\0', '\xff\x80', 'last'].map(text =>
  ({ kind: 'Expression', value: { kind: 'Text', text } }))));
rendered('let expression statements, initializers and returns', block([
  { kind: 'Expression', value: letValue(integer(42)) },
  declaration('Auto', { value: letValue({ kind: 'Text', text: 'retained\0\xff' }) }),
  { kind: 'Return', value: letValue(named('unknown')) },
]));
rendered('let expressions in for headers', { kind: 'For', init: letValue(integer(0)),
  condition: letValue(bool(true)), step: letValue(named('unknown')), body: empty() });
rendered('let array lengths and switch labels', block([
  declaration('Byte', { array: letValue(integer(3)) }),
  { kind: 'Switch', selector: letValue(integer(1)), labels: [
    { kind: 'Case', value: letValue(integer(1)), children: [{ kind: 'Break' }] },
  ] },
]));
for (const type of Object.keys(typeValues)) rendered(`annotated return binding ${type}`, {
  kind: 'Return', value: letValue(named('unknown'), { type, typeName: 'types::Item' }),
});
rendered('annotations in local initializers and for headers', block([
  declaration('Auto', { value: letValue({ kind: 'Text', text: 'retained\0\xff' }, { type: 'String' }) }),
  { kind: 'For', init: letValue(integer(0), { type: 'Int' }), condition: letValue(bool(true), { type: 'Bool' }),
    step: letValue(named('unknown'), { type: 'Named', typeName: 'pkg::Step' }), body: empty() },
]));
rendered('records in initializers, calls and returns', block([
  declaration('Auto', { value: recordValue({ kind: 'Text', text: 'retained\0\xff' }, { type: 'String' }) }),
  { kind: 'Expression', value: { kind: 'Call', left: named('f'), arguments: [recordValue(integer(1)), recordValue(integer(2))] } },
  { kind: 'Return', value: { kind: 'Field', left: recordValue(letValue(integer(42))), field: 'x' } },
]));
good('bare braces remain a legacy statement block', '{x=1;}', statement('Block', 0, 1, {
  body: statement('Expression', 1, 1, { expression: expression('Assign', 2, 1, { op: 'Assign',
    left: expression('Name', 1, 1), right: expression('Integer', 3, 1, { value: -1 }) }) }),
}));
good('parenthesized record expression statement', '({x=1;});', statement('Expression', 0, 1, {
  expression: expression('Record', 1, 1, { left: expression('Binding', 2, 1, { left: expression('Integer', 4, 1, { value: -1 }) }) }),
}));
rendered('conditionals in initializers, loop conditions and returns', block([
  declaration('Auto', { value: conditional(named('ready'), { kind: 'Text', text: 'yes\0\xff' }, { kind: 'Text', text: 'no\x80' }) }),
  { kind: 'While', condition: conditional(named('ready'), bool(true), bool(false)), body: empty() },
  { kind: 'Return', value: conditional(named('ready'), recordValue(integer(42)), letValue(integer(0))) },
]));
good('parenthesized conditional expression statement', '(if a then b else c);', statement('Expression', 0, 1, {
  expression: expression('If', 1, 2, { left: expression('Name', 4, 1), right: expression('Branches', 6, 4, {
    left: expression('Name', 11, 1), right: expression('Name', 18, 1),
  }) }),
}));
good('conditional and legacy statement elses stay distinct', 'if(a)return if b then 1 else 2;else return 3;', statement('If', 0, 2, {
  condition: expression('Name', 3, 1), body: statement('Return', 5, 6, { expression: expression('If', 12, 2, {
    left: expression('Name', 15, 1), right: expression('Branches', 17, 4, {
      left: expression('Integer', 22, 1, { value: -1 }), right: expression('Integer', 29, 1, { value: -2 }),
    }),
  }) }), other: statement('Return', 36, 6, { expression: expression('Integer', 43, 1, { value: -3 }) }),
}));
rendered('function expressions in declarations, statements and returns', block([
  declaration('Auto', { value: functionValue([{ name: 'x', type: 'Named', typeName: 'types::Item' }], named('x'), { type: 'Named', typeName: 'types::Item' }) }),
  { kind: 'Expression', value: functionValue([], { kind: 'Text', text: 'retained\0\xff' }, { type: 'String' }) },
  { kind: 'Return', value: functionValue([{ name: 'x', type: 'Int' }], conditional(named('ready'), named('x'), integer(0))) },
]));
rendered('function types in record fields and higher-order signatures', block([
  declaration('Auto', { value: recordValue(named('callback'), functionType([{ type: 'Named', typeName: 'pkg::Item' }], { type: 'Bool' })) }),
  { kind: 'Return', value: functionValue([{ name: 'callback', ...functionType([{ type: 'Int' }]) }], named('callback'), functionType([{ type: 'Int' }])) },
]));
rendered('record types in bindings, value fields and function signatures', block([
  declaration('Auto', { value: letValue(recordValue({ kind: 'Text', text: 'retained\0\xff' }), recordType([{ name: 'x', type: 'String' }])) }),
  { kind: 'Expression', value: letValue(recordValue(named('unknown'), recordType()), recordType([{ name: 'x', ...recordType() }])) },
  { kind: 'Return', value: functionValue([{ name: 'input', ...recordType([{ name: 'callback', ...functionType([], recordType()) }]) }],
    named('input'), recordType([{ name: 'output', type: 'Named', typeName: 'types::Item' }])) },
]));
rendered('lists in statements, local initializers and returns', block([
  { kind: 'Expression', value: listValue([integer(1), integer(2)], true) },
  declaration('Auto', { value: listValue([{ kind: 'Text', text: 'retained\0\xff' }, listValue([recordValue(integer(42))])]) }),
  { kind: 'Return', value: { kind: 'Index', left: listValue([letValue(integer(42)), conditional(named('ready'), listValue(), listValue([integer(0)]))]), right: integer(0) } },
]));
rendered('lists in legacy loop headers, switch labels and array lengths stay syntax only', block([
  declaration('Byte', { array: listValue([integer(3)]) }),
  { kind: 'For', init: listValue(), condition: listValue([bool(true)]), step: listValue([named('unknown')]), body: empty() },
  { kind: 'Switch', selector: listValue([integer(1)]), labels: [{ kind: 'Case', value: listValue(), children: [{ kind: 'Break' }] }] },
]));
rendered('list types in local binding values, record fields and function signatures', block([
  declaration('Auto', { value: letValue(listValue([{ kind: 'Text', text: 'retained\0\xff' }]), listType({ type: 'String' })) }),
  { kind: 'Return', value: recordValue(functionValue([{ name: 'items', ...listType(recordType([{ name: 'value', type: 'Int' }])) }],
    listValue([listValue([integer(42)])]), listType(listType())), functionType([listType(recordType([{ name: 'value', type: 'Int' }]))], listType(listType()))) },
]));
for (const type of ['Int', 'Bool', 'Byte', 'String', 'Void', 'Auto', 'Named']) {
  for (const immutable of [false, true]) for (const array of [null, integer(3)]) {
    rendered(`declaration ${type} ${immutable} ${!!array}`,
      declaration(type, { typeName: 'pkg::ns::Type', immutable, array }));
  }
}
for (const name of ['constructor', 'toString', '__proto__']) rendered(`declaration name ${name}`, declaration('Int', { name }));
for (const typeName of ['T', 'ns::T', 'A::B::C']) rendered(`named type ${typeName}`, declaration('Named', { typeName }));
rendered('declarations, copies and string retention', block([
  declaration('Named', { typeName: 'Pair', value: { kind: 'Struct', left: named('Pair'), arguments: [integer(1)] } }),
  declaration('String', { name: 'text', value: { kind: 'Text', text: 'a\0\xff' } }),
  declaration('Byte', { name: 'octet', value: { kind: 'Convert', operator: 'byte', left: integer(255) } }),
  declaration('Int', { name: 'text', immutable: true, array: named('size') }),
]));
for (const type of ['Int', 'Named']) rendered(`for declaration ${type}`, { kind: 'For',
  declaration: declaration(type, { typeName: 'ns::Counter', name: 'i', value: integer(0) }),
  condition: { kind: 'Binary', operator: '<', left: named('i'), right: integer(3) },
  step: { kind: 'Postfix', left: named('i') }, body: block([{ kind: 'Continue' }]) });
rendered('for array declaration', { kind: 'For', declaration: declaration('Int', { array: integer(2) }), body: empty() });
rendered('conversion statement disambiguation', { kind: 'Expression', value: { kind: 'Convert', operator: 'int',
  left: { kind: 'Convert', operator: 'byte', left: integer(42) } } });
for (let mask = 0; mask < 8; ++mask) rendered(`for header ${mask}`, { kind: 'For',
  init: mask & 1 ? named('init') : null, condition: mask & 2 ? bool(true) : null,
  step: mask & 4 ? named('step') : null, body: empty() });
rendered('fallthrough and empty labels', { kind: 'Switch', selector: named('selector'), labels: [
  { kind: 'Case', value: integer(1), children: [] }, { kind: 'Case', value: integer(2), children: [{ kind: 'Break' }] },
  { kind: 'Default', children: [block([empty()]), { kind: 'Return', value: integer(3) }] },
] });
rendered('empty switch', { kind: 'Switch', selector: integer(0), labels: [] });
rendered('duplicate defaults are semantic', { kind: 'Switch', selector: bool(true), labels: [
  { kind: 'Default', children: [] }, { kind: 'Default', children: [empty()] },
] });
rendered('compound return and copied call arguments', { kind: 'Return', value: { kind: 'Index',
  left: { kind: 'Call', left: named('ns::f'), arguments: [
    { kind: 'Struct', left: named('P'), arguments: [integer(1)] }, { kind: 'Text', text: 'a\0\xff' },
    { kind: 'Convert', operator: 'int', left: { kind: 'Convert', operator: 'byte', left: integer(42) } },
  ] }, right: integer(0) } });
rendered('compound condition and step', { kind: 'For',
  init: { kind: 'Call', left: named('setup'), arguments: [] },
  condition: { kind: 'Field', left: named('record'), field: 'ready' },
  step: { kind: 'Postfix', left: named('index') }, body: empty() });
rendered('qualified case labels', { kind: 'Switch', selector: named('state'), labels: [
  { kind: 'Case', value: named('State::Ready'), children: [{ kind: 'Return', value: integer(1) }] },
] });
good('nearest dangling else', 'if(a)if(b);else;', statement('If', 0, 2, { condition: expression('Name', 3, 1),
  body: statement('If', 5, 2, { condition: expression('Name', 8, 1), body: statement('Empty', 10, 1), other: statement('Empty', 15, 1) }) }));
let state = 0x1b7c304f;
function random(limit) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return Math.floor(state / 0x100000000 * limit);
}
function value() {
  const leaves = [integer(random(10000)), bool(!!random(2)), named('ns::value'), { kind: 'Text', text: `x${String.fromCharCode(random(256))}` }];
  if (random(2)) return leaves[random(leaves.length)];
  return { kind: 'Binary', operator: ['+', '*', '=', '<', '&&'][random(5)], left: leaves[random(4)], right: integer(random(10)) };
}
function local() {
  const type = ['Int', 'Bool', 'Byte', 'String', 'Void', 'Auto', 'Named'][random(7)];
  return declaration(type, { typeName: 'ns::Record', name: `v${random(10)}`, immutable: !!random(2),
    array: random(3) === 0 ? integer(random(8) + 1) : null, value: value() });
}
function tree(depth) {
  if (depth === 0) return [{ kind: 'Expression', value: value() }, { kind: 'Return', value: value() },
    { kind: 'Break' }, { kind: 'Continue' }, empty(), local()][random(6)];
  switch (random(6)) {
    case 0: return block([tree(depth - 1), tree(depth - 1)]);
    case 1: return { kind: 'If', condition: value(), body: block([tree(depth - 1)]), other: block([tree(depth - 1)]) };
    case 2: return { kind: 'While', condition: value(), body: block([tree(depth - 1)]) };
    case 3: return { kind: 'For', declaration: random(2) ? local() : null,
      init: value(), condition: value(), step: value(), body: block([tree(depth - 1)]) };
    case 4: return { kind: 'Switch', selector: value(), labels: [
      { kind: 'Case', value: value(), children: [tree(depth - 1)] }, { kind: 'Default', children: [tree(depth - 1)] },
    ] };
    default: return tree(0);
  }
}
const generatedStart = fixtures.length;
for (let index = 0; index < 96; ++index) rendered(`tree ${index}`, tree(3));
const generatedStatements = fixtures.slice(generatedStart).flatMap(fixture =>
  flatten([fixture.tree], ['declaration', 'body', 'other', 'next']).nodes);
const generatedExpressions = flatten(generatedStatements.flatMap(node =>
  [node.expression, node.init, node.condition, node.step, node.typeName, node.array].filter(Boolean)), ['left', 'right', 'next']).nodes;
const generatedKinds = new Set(generatedExpressions.map(node => node.kind));
for (const kind of ['Integer', 'Bool', 'Text', 'Name']) {
  assert.ok(generatedKinds.has(kind), `generated statement corpus must cover ${kind} leaves`);
}
const generatedTypes = new Set(generatedStatements.filter(node => node.kind === 'Declaration').map(node => node.declaredType));
for (const type of ['Int', 'Bool', 'Byte', 'String', 'Void', 'Auto', 'Named']) {
  assert.ok(generatedTypes.has(type), `generated declaration corpus must cover ${type}`);
}
for (const [input, error, marker] of [
  ['{', 'ExpectedClose', ''], ['if true;', 'ExpectedOpen', 'true'], ['if(true];', 'ExpectedClose', ']'],
  ['while(true)', 'Expression', ''], ['for(a b;;);', 'ExpectedInitializer', ';'],
  ['for(;;a];', 'ExpectedClose', ']'], ['return 1', 'ExpectedSemicolon', ''],
  ['break', 'ExpectedSemicolon', ''], ['continue x;', 'ExpectedSemicolon', 'x'],
  ['switch(1);', 'ExpectedOpen', ';'], ['switch(1){;}', 'ExpectedLabel', ';'],
  ['switch(1){case 1;}', 'ExpectedColon', ';'], ['switch(1){default}', 'ExpectedColon', '}'],
  ['switch(1){case 1:', 'ExpectedClose', ''], ['case 1:;', 'UnexpectedLabel', 'case'],
  ['default:;', 'UnexpectedLabel', 'default'], [';;', 'TrailingInput', ';'],
]) {
  const start = marker ? (input === ';;' ? 1 : input.indexOf(marker)) : input.length;
  const length = marker && /^[a-z]/.test(marker) ? marker.length : undefined;
  bad(input, error, start, length, error === 'Expression' ? 'ExpectedExpression' : 'None');
}
bad('', 'Expression', 0, 0, 'ExpectedExpression');
bad('let x=42;', 'Expression', 9, 0, 'ExpectedIn');
bad('type T=int;', 'Expression', 0, 4, 'ExpectedExpression');
bad('int x;', 'ExpectedInitializer', 5);
bad('T x;', 'ExpectedInitializer', 3);
bad('for(int i;;);', 'ExpectedInitializer', 9);
bad('const;', 'ExpectedType', 5);
bad('const 1;', 'ExpectedType', 6);
bad('const {f:int;} x=0;', 'ExpectedType', 6);
bad('const [int] x=[];', 'ExpectedType', 6);
bad('const int(1);', 'ExpectedName', 9);
bad('int 1=2;', 'ExpectedName', 4);
bad('ns::T local;', 'ExpectedInitializer', 11);
bad('ns::T var;', 'ExpectedSemicolon', 6, 3);
bad('int x=;', 'Expression', 6, 1, 'ExpectedExpression');
bad('int xs[];', 'Expression', 7, 1, 'ExpectedExpression');
bad('int xs[2', 'ExpectedClose', 8, 0);
bad('int xs[2]=0;', 'ArrayInitializer', 9);
bad('int xs[2][3];', 'ExpectedSemicolon', 9);
bad('int a=1,b=2;', 'ExpectedSemicolon', 7);
bad('int x=0', 'ExpectedSemicolon', 7, 0);
good('qualified assignment not a declaration', 'ns:: x=0;', statement('Expression', 0, 2, {
  expression: expression('Assign', 6, 1, { op: 'Assign',
    left: expression('Name', 0, 2, { right: expression('Name', 5, 1) }),
    right: expression('Integer', 7, 1) }),
}));
good('bare named call assignment', 'ns::x = f(1);', statement('Expression', 0, 2, {
  expression: expression('Assign', 6, 1, { op: 'Assign',
    left: expression('Name', 0, 2, { right: expression('Name', 4, 1) }),
    right: expression('Call', 9, 1, { left: expression('Name', 8, 1),
      right: expression('Integer', 10, 1, { value: -1 }) }) }),
}));
good('bare conversion infix continuation', 'int(1)+2;', statement('Expression', 0, 3, {
  expression: expression('Binary', 6, 1, { op: 'Plus',
    left: expression('Convert', 0, 3, { op: 'Int', left: expression('Integer', 4, 1, { value: -1 }) }),
    right: expression('Integer', 7, 1, { value: -2 }) }),
}));
good('bare conversion postfix continuation', 'byte(255)++;', statement('Expression', 0, 4, {
  expression: expression('Postfix', 9, 2, { op: 'Increment', left: expression('Convert', 0, 4,
    { op: 'Byte', left: expression('Integer', 5, 3, { value: -255 }) }) }),
}));
const spacedType = 'ns /*t*/ :: T /*gap*/ x=0;';
good('qualified type with trivia', spacedType, statement('Declaration', 0, 2, {
  declaredType: 'Named', nameStart: spacedType.indexOf('x'), nameLength: 1,
  typeName: expression('Name', 0, 2, { right: expression('Name', spacedType.indexOf('T'), 1) }),
  expression: expression('Integer', spacedType.indexOf('0'), 1),
}));
bad('return @;', 'Expression', 7, 1, 'Lexical', 'UnsupportedCharacter');
bad('{"old";"\\q";}', 'Expression', 7, 3, 'Lexical', 'UnsupportedEscape');
for (const [input, marker, error, length] of [
  ['return let x 1; in x;', '1', 'ExpectedAssign', 1],
  ['let x=1 in x;', 'in', 'ExpectedSemicolon', 2],
  ['{"retained";return let x=; in x;}', '; in', 'ExpectedExpression', 1],
  ['{"retained";return let x:=1; in x;}', '=1', 'ExpectedType', 1],
  ['return let x:ns::=1; in x;', '=1', 'ExpectedName', 1],
  ['{"retained";return {x=1};}', '};}', 'ExpectedSemicolon', 1],
  ['return {x:=1;};', '=1', 'ExpectedType', 1],
  ['return if a 1 else 2;', '1', 'ExpectedThen', 1],
  ['{"retained";return if a then "yes";}', ';}', 'ExpectedElse', 1],
  ['return fn(x):int=>x;', ')', 'ExpectedColon', 1],
  ['{"retained";return fn(x:int):int=>;}', ';}', 'ExpectedExpression', 1],
  ['{"retained";return fn(f:fn(int,):int):int=>0;}', '):', 'ExpectedType', 1],
  ['{"retained";return let x:{f:int}=0; in x;}', '}', 'ExpectedTypeSemicolon', 1],
  ['return fn(x:{f:;}):int=>0;', ';}', 'ExpectedType', 1],
  ['{"retained";return [1,,2];}', ',2', 'ExpectedExpression', 1],
  ['return [1 2];', '2', 'ExpectedClose', 1],
  ['{"retained";return let x:[]=[]; in x;}', ']', 'ExpectedType', 1],
  ['return fn(x:[int,]):int=>0;', ',', 'ExpectedClose', 1],
]) bad(input, 'Expression', input.indexOf(marker), length, error);
const lexicalListType = '{"retained";return let x:[@]=[]; in x;}';
bad(lexicalListType, 'Expression', lexicalListType.indexOf('@'), 1, 'Lexical', 'UnsupportedCharacter');
const lexicalList = '{"retained";return [1,@];}';
bad(lexicalList, 'Expression', lexicalList.indexOf('@'), 1, 'Lexical', 'UnsupportedCharacter');
const lexicalRecordType = '{"retained";return fn(x:{f:@;}):int=>0;}';
bad(lexicalRecordType, 'Expression', lexicalRecordType.indexOf('@'), 1, 'Lexical', 'UnsupportedCharacter');
let returnLet = expression('Integer', 7 + 46 * 7, 1);
for (let index = 45; index >= 0; --index) returnLet = expression('Let', 7 + index * 7, 3, { right: returnLet });
good('maximum shared statement and let depth', 'return ' + 'let in '.repeat(46) + '0;',
  statement('Return', 0, 6, { expression: returnLet }));
bad('return ' + 'let in '.repeat(47) + '0;', 'TooDeep', 7 + 47 * 7, 1, 'TooDeep');
let returnRecord = expression('Integer', 7 + 46 * 3, 1);
for (let index = 45; index >= 0; --index) returnRecord = expression('Record', 7 + index * 3, 1, {
  left: expression('Binding', 8 + index * 3, 1, { left: returnRecord }),
});
good('maximum shared statement and record depth', 'return ' + '{x='.repeat(46) + '0' + ';}'.repeat(46) + ';',
  statement('Return', 0, 6, { expression: returnRecord }));
bad('return ' + '{x='.repeat(47) + '0' + ';}'.repeat(47) + ';', 'TooDeep', 7 + 47 * 3, 1, 'TooDeep');
let returnList = expression('Integer', 7 + 46, 1);
for (let index = 45; index >= 0; --index) returnList = expression('List', 7 + index, 1, { left: returnList });
good('maximum shared statement and list element depth', 'return ' + '['.repeat(46) + '0' + ']'.repeat(46) + ';',
  statement('Return', 0, 6, { expression: returnList }));
bad('return ' + '['.repeat(47) + '0' + ']'.repeat(47) + ';', 'TooDeep', 7 + 47, 1, 'TooDeep');
let conditionalDepthInput = 'return ' + 'if a then '.repeat(46) + '0';
let conditionalDepth = expression('Integer', conditionalDepthInput.length - 1, 1);
for (let index = 45; index >= 0; --index) {
  conditionalDepthInput += ' else ';
  const no = expression('Integer', conditionalDepthInput.length, 1); conditionalDepthInput += '0';
  conditionalDepth = expression('If', 7 + index * 10, 2, { left: expression('Name', 10 + index * 10, 1),
    right: expression('Branches', 12 + index * 10, 4, { left: conditionalDepth, right: no }) });
}
good('maximum shared statement and conditional depth', conditionalDepthInput + ';', statement('Return', 0, 6, { expression: conditionalDepth }));
bad('return ' + 'if a then '.repeat(47) + '0' + ' else 0'.repeat(47) + ';', 'TooDeep', 7 + 46 * 10 + 3, 1, 'TooDeep');
let functionDepth = expression('Integer', 7 + 46 * 10, 1);
for (let index = 45; index >= 0; --index) functionDepth = expression('Function', 7 + index * 10, 2, { right: expression('Signature', 11 + index * 10, 1, {
  left: expression('Type', 12 + index * 10, 3, { value: typeValues.Int }), right: functionDepth,
}) });
good('maximum shared statement and function depth', 'return ' + 'fn():int=>'.repeat(46) + '0;', statement('Return', 0, 6, { expression: functionDepth }));
bad('return ' + 'fn():int=>'.repeat(47) + '0;', 'TooDeep', 7 + 47 * 10, 1, 'TooDeep');
let deepFunctionType = { type: 'Int' };
for (let index = 0; index < 46; ++index) deepFunctionType = functionType([], deepFunctionType);
rendered('maximum shared statement and function-type depth', { kind: 'Return', value: functionValue([], integer(0), deepFunctionType) });
rendered('function-type depth overflow after statement', { kind: 'Return', value: functionValue([], integer(0), functionType([], deepFunctionType)) });
const typeDepthOverflow = fixtures.pop();
let failingType = typeDepthOverflow.tree.expression.right.left; while (failingType.right.value === 8) failingType = failingType.right;
bad(typeDepthOverflow.input, 'TooDeep', failingType.start, 2, 'TooDeep');
let deepRecordType = { type: 'Int' };
for (let index = 0; index < 46; ++index) deepRecordType = recordType([{ name: 'f', ...deepRecordType }]);
rendered('maximum shared statement and record-type depth', { kind: 'Return', value: functionValue([], integer(0), deepRecordType) });
rendered('record-type depth overflow after statement', { kind: 'Return', value: functionValue([], integer(0), recordType([{ name: 'f', ...deepRecordType }])) });
const recordTypeDepthOverflow = fixtures.pop(); let failingRecordType = recordTypeDepthOverflow.tree.expression.right.left;
while (failingRecordType.left.left.value === 9) failingRecordType = failingRecordType.left.left;
bad(recordTypeDepthOverflow.input, 'TooDeep', failingRecordType.start, 1, 'TooDeep');
let deepListType = { type: 'Int' };
for (let index = 0; index < 46; ++index) deepListType = listType(deepListType);
rendered('maximum shared statement and list-type depth', { kind: 'Return', value: functionValue([], integer(0), deepListType) });
rendered('list-type depth overflow after statement', { kind: 'Return', value: functionValue([], integer(0), listType(deepListType)) });
const listTypeDepthOverflow = fixtures.pop(); let failingListType = listTypeDepthOverflow.tree.expression.right.left;
while (failingListType.left.value === 10) failingListType = failingListType.left;
bad(listTypeDepthOverflow.input, 'TooDeep', failingListType.start, 1, 'TooDeep');
let deep = statement('Empty', 47, 1);
for (let index = 46; index >= 0; --index) deep = statement('Block', index, 1, { body: deep });
good('maximum statement depth', '{'.repeat(47) + ';' + '}'.repeat(47), deep);
bad('{'.repeat(48) + ';' + '}'.repeat(48), 'TooDeep', 48, 1, 'TooDeep');
let mixed = statement('Expression', 46, 1, { expression: expression('Integer', 46, 1, { value: -1 }) });
for (let index = 45; index >= 0; --index) mixed = statement('Block', index, 1, { body: mixed });
good('maximum mixed depth', '{'.repeat(46) + '1;' + '}'.repeat(46), mixed);
bad('{'.repeat(47) + '1;' + '}'.repeat(47), 'TooDeep', 47, 1, 'TooDeep');
let whiles = statement('Empty', 517, 1);
for (let index = 46; index >= 0; --index) whiles = statement('While', index * 11, 5,
  { condition: expression('Bool', index * 11 + 6, 4, { value: 1 }), body: whiles });
good('maximum while depth', 'while(true)'.repeat(47) + ';', whiles);
bad('while(true)'.repeat(48) + ';', 'TooDeep', 523, 4, 'TooDeep');
const full = statement('Block', 0, 1);
let last = null;
for (let index = 0; index < 1023; ++index) {
  const current = statement('Empty', index + 1, 1);
  if (last) last.next = current; else full.body = current;
  last = current;
}
good('full statement arena', '{' + ';'.repeat(1023) + '}', full);
bad('{' + ';'.repeat(1024) + '}', 'TooManyNodes', 1024);
bad('if(true){' + ';'.repeat(1023) + '}', 'TooManyNodes', 0, 2);
let large = expression('Name', 0, 1);
for (let index = 0; index < 2047; ++index) large = expression('Postfix', index * 2 + 1, 2, { op: 'Increment', left: large });
good('full shared expression arena', 'x' + '++'.repeat(2047) + ';', statement('Expression', 0, 1, { expression: large }));
bad('x' + '++'.repeat(2048) + ';', 'Expression', 4095, 2, 'TooManyNodes');
const fullRecordTypeBody = [
  { kind: 'Expression', value: { kind: 'Text', text: 'retained\0\xff' } },
  { kind: 'Return', value: letValue(integer(0), recordType(Array.from({ length: 1021 }, () => ({ name: 'f', type: 'Int' })))) },
];
rendered('record types fill the shared expression arena after strings', block(fullRecordTypeBody));
rendered('record types exhaust the arena in a later statement', block([...fullRecordTypeBody, { kind: 'Return', value: named('missing') }]));
const recordTypeArenaOverflow = fixtures.pop(), failedReturn = recordTypeArenaOverflow.tree.body.next.next;
bad(recordTypeArenaOverflow.input, 'Expression', failedReturn.expression.start, failedReturn.expression.length, 'TooManyNodes');
const fullListBody = [
  { kind: 'Expression', value: { kind: 'Text', text: 'retained\0\xff' } },
  { kind: 'Return', value: listValue(Array.from({ length: 2046 }, () => integer(0))) },
];
rendered('lists fill the shared expression arena after strings', block(fullListBody));
rendered('list root allocation overflow in a later statement', block([...fullListBody, { kind: 'Return', value: listValue() }]));
const listRootOverflow = fixtures.pop(), failedList = listRootOverflow.tree.body.next.next.expression;
bad(listRootOverflow.input, 'Expression', failedList.start, 1, 'TooManyNodes');
const fullListTypeBody = [
  { kind: 'Expression', value: { kind: 'Text', text: 'retained\0\xff' } },
  { kind: 'Return', value: letValue(integer(0), functionType(Array.from({ length: 1020 }, () => listType()), listType())) },
];
rendered('list types fill the shared expression arena after strings', block(fullListTypeBody));
rendered('list-type arena overflow in a later statement', block([...fullListTypeBody, { kind: 'Return', value: listValue() }]));
const listTypeArenaOverflow = fixtures.pop(), laterList = listTypeArenaOverflow.tree.body.next.next.expression;
bad(listTypeArenaOverflow.input, 'Expression', laterList.start, 1, 'TooManyNodes');
let declarations = statement('Block', 0, 1), previous = null;
for (let index = 0; index < 1023; ++index) {
  const start = 1 + index * 8;
  const node = statement('Declaration', start, 3, { declaredType: 'Int', nameStart: start + 4, nameLength: 1,
    expression: expression('Integer', start + 6, 1) });
  if (previous) previous.next = node; else declarations.body = node;
  previous = node;
}
good('maximum declaration arena', '{' + 'int x=0;'.repeat(1023) + '}', declarations);
bad('{' + 'int x=0;'.repeat(1024) + '}', 'TooManyNodes', 8185, 3);
bad('{' + 'ns::T x=0;'.repeat(683) + '}', 'Expression', 6829, 1, 'TooManyNodes');
let mixedDeclaration = statement('Declaration', 46, 1, { declaredType: 'Named', nameStart: 48, nameLength: 1,
  typeName: expression('Name', 46, 1), expression: expression('Integer', 50, 1, { value: -1 }) });
for (let index = 45; index >= 0; --index) mixedDeclaration = statement('Block', index, 1, { body: mixedDeclaration });
good('maximum declaration depth', '{'.repeat(46) + 'T x=1;' + '}'.repeat(46), mixedDeclaration);
bad('{'.repeat(47) + 'T x=1;' + '}'.repeat(47), 'TooDeep', 51, 1, 'TooDeep');
bad('{'.repeat(47) + 'int(1);' + '}'.repeat(47), 'TooDeep', 47, 3, 'TooDeep');
bad('{'.repeat(47) + 'ns::f();' + '}'.repeat(47), 'TooDeep', 47, 2, 'TooDeep');

function flatten(roots, links) {
  const nodes = [], ids = new Map(), pending = [...roots].reverse();
  while (pending.length) {
    const node = pending.pop();
    assert.ok(!ids.has(node), 'model must not alias nodes'); ids.set(node, nodes.length); nodes.push(node);
    for (const field of [...links].reverse()) if (node[field]) pending.push(node[field]);
  }
  return { nodes, ids };
}
const helpers = `
static int sids[statements::max_nodes];
static bool sseen[statements::max_nodes];
static int eids[expressions::max_nodes];
static bool eseen[expressions::max_nodes];
bool load(string input) {
    lexer::reset();
    for (int at = 0; at < input.length; at++) if (!lexer::append(input[at])) return false;
    return true;
}
bool invalid(int id) {
    statements::Node node = statements::node(id);
    return node.kind == statements::kind::Invalid && node.start == 0 && node.length == 0 &&
        node.line == 0 && node.column == 0 && node.expression == -1 && node.init == -1 && node.condition == -1 &&
        node.step == -1 && node.body == -1 && node.other == -1 && node.next == -1 &&
        node.declared_type == statements::type_kind::Invalid && node.type_name == -1 && node.name_start == 0 &&
        node.name_length == 0 && !node.immutable && node.array == -1 && node.declaration == -1;
}
bool check_s(int index, int kind, int start, int length, int line, int column,
             int expression, int init, int condition, int step, int body, int other, int next,
             int declared_type, int type_name, int name_start, int name_length, bool immutable, int array, int declaration) {
    int id = sids[index];
    if (id < 0 || id >= statements::node_count() || sseen[id]) return false;
    sseen[id] = true;
    statements::Node node = statements::node(id);
    if (node.kind != kind || node.start != start || node.length != length || node.line != line || node.column != column) return false;
    if (node.declared_type != declared_type || node.name_start != name_start || node.name_length != name_length || node.immutable != immutable) return false;
    if (expression == -1) { if (node.expression != -1) return false; } else eids[expression] = node.expression;
    if (init == -1) { if (node.init != -1) return false; } else eids[init] = node.init;
    if (condition == -1) { if (node.condition != -1) return false; } else eids[condition] = node.condition;
    if (step == -1) { if (node.step != -1) return false; } else eids[step] = node.step;
    if (body == -1) { if (node.body != -1) return false; } else sids[body] = node.body;
    if (other == -1) { if (node.other != -1) return false; } else sids[other] = node.other;
    if (next == -1) { if (node.next != -1) return false; } else sids[next] = node.next;
    if (type_name == -1) { if (node.type_name != -1) return false; } else eids[type_name] = node.type_name;
    if (array == -1) { if (node.array != -1) return false; } else eids[array] = node.array;
    if (declaration == -1) { if (node.declaration != -1) return false; } else sids[declaration] = node.declaration;
    return true;
}
bool check_e(int index, int kind, int op, int start, int length, int line, int column,
             int value, string text, int left, int right, int next) {
    int id = eids[index];
    if (id < 0 || id >= expressions::node_count() || eseen[id]) return false;
    eseen[id] = true;
    expressions::Node node = expressions::node(id);
    if (node.kind != kind || node.op != op || node.start != start || node.length != length || node.line != line ||
        node.column != column || node.value != value || node.text_length != text.length) return false;
    if (left == -1) { if (node.left != -1) return false; } else eids[left] = node.left;
    if (right == -1) { if (node.right != -1) return false; } else eids[right] = node.right;
    if (next == -1) { if (node.next != -1) return false; } else eids[next] = node.next;
    for (int at = 0; at < text.length; at++) if (expressions::text_byte(id, at) != int(text[at])) return false;
    return expressions::text_byte(id, -1) == -1 && expressions::text_byte(id, text.length) == -1;
}
bool prefix_errors() {
    if (!load("name")) return false;
    expressions::begin();
    lexer::Token start = expressions::current();
    if (expressions::parse_from_name(9999, start) != -1) return false;
    if (expressions::diagnostic().kind != expressions::Error::ExpectedName) return false;
    expressions::begin();
    if (expressions::parse_from_conversion(start) != -1) return false;
    if (expressions::diagnostic().kind != expressions::Error::ExpectedExpression) return false;
    if (!load("1")) return false;
    expressions::begin();
    start = expressions::current();
    int id = expressions::parse_next();
    if (expressions::parse_from_name(id, start) != -1) return false;
    if (expressions::diagnostic().kind != expressions::Error::ExpectedName) return false;
    if (!load("name::")) return false;
    expressions::begin();
    if (expressions::parse_name() != -1) return false;
    if (expressions::diagnostic().kind != expressions::Error::ExpectedName) return false;
    expressions::discard();
    return expressions::node_count() == 0;
}
`;
let batches = 0;
function runBatch(batch) {
  const functions = [], cases = [];
  for (const [index, fixture] of batch.entries()) {
    let checks;
    if (fixture.error) {
      const at = position(fixture.input, fixture.start);
      checks = `if (statements::parse() != -1 || statements::node_count() != 0 || expressions::node_count() != 0 || !invalid(0)) return false;
        expressions::Node empty = expressions::node(0);
        if (empty.kind != expressions::kind::Invalid || expressions::text_byte(0, 0) != -1) return false;
        statements::Diagnostic error = statements::diagnostic();
        if (error.kind != statements::Error::${fixture.error} || error.expression != expressions::Error::${fixture.expressionError} ||
            error.lexical != lexer::Error::${fixture.lexical} || error.start != ${fixture.start} || error.length != ${fixture.length} ||
            error.line != ${at.line} || error.column != ${at.column}) return false;`;
    } else {
      const s = flatten([fixture.tree], ['declaration', 'body', 'other', 'next']);
      const e = flatten(s.nodes.flatMap(node => [node.expression, node.init, node.condition, node.step, node.typeName, node.array].filter(Boolean)), ['left', 'right', 'next']);
      const chunks = [];
      const assertions = [
        ...s.nodes.map((node, id) => {
          const at = position(fixture.input, node.start);
          return `if (!check_s(${id},statements::kind::${node.kind},${node.start},${node.length},${at.line},${at.column},
            ${[node.expression, node.init, node.condition, node.step].map(value => e.ids.get(value) ?? -1).join(',')},
            ${[node.body, node.other, node.next].map(value => s.ids.get(value) ?? -1).join(',')},
            statements::type_kind::${node.declaredType},${e.ids.get(node.typeName) ?? -1},${node.nameStart},${node.nameLength},${node.immutable},${e.ids.get(node.array) ?? -1},${s.ids.get(node.declaration) ?? -1})) return false;`;
        }),
        ...e.nodes.map((node, id) => {
          const at = position(fixture.input, node.start);
          return `if (!check_e(${id},expressions::kind::${node.kind},expressions::op::${node.op},${node.start},${node.length},${at.line},${at.column},${node.value},${quote(node.text)},
            ${[node.left, node.right, node.next].map(value => e.ids.get(value) ?? -1).join(',')})) return false;`;
        }),
      ];
      for (let at = 0; at < assertions.length; at += 24) {
        const name = `check_${index}_${at}`;
        functions.push(`bool ${name}(){${assertions.slice(at, at + 24).join('\n')}return true;}`);
        chunks.push(`if (!${name}()) return false;`);
      }
      checks = `sids[0] = statements::parse();
        if (sids[0] == -1 || statements::node_count() != ${s.nodes.length} || expressions::node_count() != ${e.nodes.length}) return false;
        if (!invalid(-1) || !invalid(${s.nodes.length})) return false;
        for (int id = 0; id < ${s.nodes.length}; id++) sseen[id] = false;
        for (int id = 0; id < ${e.nodes.length}; id++) eseen[id] = false;
        lexer::rewind(); lexer::next();
        ${chunks.join('\n')}
        statements::Diagnostic error = statements::diagnostic();
        if (error.kind != statements::Error::None || error.expression != expressions::Error::None || error.lexical != lexer::Error::None ||
            error.start != 0 || error.length != 0 || error.line != 1 || error.column != 1) return false;`;
      statementChecks += s.nodes.length * 4; expressionChecks += e.nodes.length * 4;
    }
    functions.push(`bool case_${index}(){if (!load(${quote(fixture.input)})) return false;
      for (int pass = 0; pass < 2; pass++){${checks}}return !lexer::append(byte(32));}`);
    cases.push(`if (!case_${index}()) return ${index + 1};`);
  }
  const source = resolve(work, 'main.l'), output = resolve(work, 'model.lbc');
  writeFileSync(source, `module tests.main;\nimport l.compiler.lexer as lexer;\nimport l.compiler.expressions as expressions;\nimport l.compiler.statements as statements;\n${helpers}\n${functions.join('\n')}\nint main(){${cases.join('\n')}if(!prefix_errors())return 63;return 0;}`);
  try {
    assert.equal(command(0, ['run', source, '--manifest', manifest]).stderr, '');
    command(0, ['compile', source, '--manifest', manifest, '-o', output]);
    command(0, ['check', output]); assert.equal(command(0, ['run', output]).stderr, '');
  } catch (error) {
    throw new Error(`Fixtures: ${batch.map(f => f.name).join(', ')}\n${error.message}`, { cause: error });
  }
  ++batches;
}
let batch = [];
for (const fixture of fixtures) {
  if (fixture.input.length > 1000 || (fixture.tree && flatten([fixture.tree], ['declaration', 'body', 'other', 'next']).nodes.length > 100)) {
    if (batch.length) runBatch(batch);
    batch = []; runBatch([fixture]);
  } else {
    batch.push(fixture); if (batch.length === 4) { runBatch(batch); batch = []; }
  }
}
if (batch.length) runBatch(batch);
const driver = resolve(root, 'bootstrap/stage1/statement_main.l');
const driverManifest = resolve(root, 'bootstrap/stage1/package.json');
const output = resolve(work, 'statements.lbc');
command(0, ['compile', driver, '--manifest', driverManifest, '-o', output]);
for (const [input, status, error] of [
  ['{ for(i=0;i<3;i++) { if(i==1) continue; } return i; }', 0, ''],
  ['{ ns::Pair p = ns::Pair{1,2}; const byte bytes[3]; for(int i=0;i<3;i++) p.x=i; }', 0, ''],
  ['{ int(1); byte(2); ns::call(); ns::Type value=seed; }', 0, ''],
  ['break;', 0, ''], ['if(1)return unknown;', 0, ''],
  ['{ auto result=let x=42; in x; return let in result; }', 0, ''],
  ['return let answer:int=42; in answer;', 0, ''],
  ['{ auto value={answer:int=42;}; return value.answer; }', 0, ''],
  ['({answer=42;});', 0, ''],
  ['if(a)return if b then 1 else 2;else return 3;', 0, ''],
  ['(if a then b else c);', 0, ''],
  ['if a then b else c;', 65, 'statement:1:4: error: expected opening delimiter\n'],
  ['return if a then b;', 65, "statement:1:19: error: expected 'else' after conditional branch\n"],
  ['{ auto inc=fn(x:int):int=>x+1; return inc(41); }', 0, ''],
  ['fn():int=>42;', 0, ''],
  ['return fn(f:fn(int):int,x:int):int=>f(x);', 0, ''],
  ['return let x:{answer:int;}={answer=42;}; in x.answer;', 0, ''],
  ['return fn(x:{value:int;}):{value:int;}=>x;', 0, ''],
  ['let x:{f:int}=0; in x;', 65, "statement:1:13: error: expected ';' after type field\n"],
  ['[1,2,];', 0, ''], ['{ auto values=[1,2]; return values[0]; }', 0, ''],
  ['return let values:[int]=[20,22]; in values[0]+values[1];', 0, ''],
  ['fn(xs:[int]):[int]=>xs;', 0, ''],
  ['let x:[]=[]; in x;', 65, 'statement:1:8: error: expected type\n'],
  ['return [1 2];', 65, 'statement:1:11: error: expected closing delimiter\n'],
  ['return {x=1};', 65, "statement:1:12: error: expected ';' after binding\n"],
  ['let x:=1; in x;', 65, 'statement:1:7: error: expected type\n'],
  ['let x=1 in x;', 65, "statement:1:9: error: expected ';' after binding\n"],
  ['', 65, 'statement:1:1: error: expected expression\n'],
  ['{', 65, 'statement:1:2: error: expected closing delimiter\n'],
  ['if true;', 65, 'statement:1:4: error: expected opening delimiter\n'],
  ['return 1', 65, "statement:1:9: error: expected ';' after statement\n"],
  ['switch(1){case 1;}', 65, "statement:1:17: error: expected ':' after switch label\n"],
  ['switch(1){;}', 65, 'statement:1:11: error: expected case or default label\n'],
  ['case 1:;', 65, 'statement:1:1: error: case/default requires an enclosing switch body\n'],
  [';;', 65, 'statement:1:2: error: unexpected token after statement\n'],
  ['@;', 65, 'statement:1:1: error: unsupported character in Stage 0 source\n'],
  ['{'.repeat(48) + ';' + '}'.repeat(48), 65, 'statement:1:49: error: syntax nesting exceeds 48\n'],
  ['{' + ';'.repeat(1024) + '}', 65, 'statement:1:1025: error: statement exceeds 1024 AST nodes\n'],
  ['int x;', 65, 'statement:1:6: error: local scalar declarations require an initializer\n'],
  ['const;', 65, 'statement:1:6: error: expected local declaration type\n'],
  ['int 1=2;', 65, 'statement:1:5: error: expected variable name\n'],
  ['int a[2]=0;', 65, 'statement:1:9: error: arrays initialize to zero and cannot have an initializer\n'],
  [Buffer.concat([Buffer.alloc(65534, 32), Buffer.from(';')]), 0, ''],
  [Buffer.alloc(65536, 32), 65, 'statement: source exceeds 65535 bytes\n'],
]) for (const args of [['run', driver, '--manifest', driverManifest], ['run', output]]) {
  assert.equal(command(status, args, { input }).stderr, error);
}
console.log(`stage1 statements: ${fixtures.length} fixtures, ${statementChecks} statement and ${expressionChecks} expression node checks, ${batches} batches, ${commands} commands passed`);
