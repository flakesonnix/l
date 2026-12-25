import assert from 'node:assert/strict';

export const bytes = value => Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1');
export const quote = value => `"${[...bytes(value)].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}"`;
const commonKeywords = [
  'int', 'bool', 'void', 'auto', 'const', 'true', 'false', 'if', 'else', 'while', 'for',
  'return', 'module', 'break', 'continue', 'switch', 'case', 'default', 'import', 'as',
  'pub', 'namespace', 'static', 'using', 'struct', 'enum', 'byte', 'string', 'extern',
];
const keywordMap = words => new Map([...commonKeywords, ...words].map(word =>
  [word, word[0].toUpperCase() + word.slice(1)]));
export const keywords = keywordMap(['let', 'in', 'var', 'then', 'record', 'alias']);
const provisionalKeywords = keywordMap(['let', 'in', 'then', 'fn', 'type', 'do', 'var', 'spawn', 'yield', 'join']);
export const singles = Object.fromEntries([...('{}()[];:,.+-*/%!<>=')].map((value, index) => [value, [
  'LeftBrace', 'RightBrace', 'LeftParen', 'RightParen', 'LeftBracket', 'RightBracket',
  'Semicolon', 'Colon', 'Comma', 'Dot', 'Plus', 'Minus', 'Star', 'Slash', 'Percent',
  'Bang', 'Less', 'Greater', 'Assign',
][index]]));
const commonPairs = { '==': 'Equal', '!=': 'NotEqual', '<=': 'LessEqual', '>=': 'GreaterEqual',
  '&&': 'And', '||': 'Or', '++': 'Increment', '--': 'Decrement', '::': 'Scope', '=>': 'Arrow' };
const provisionalPairs = { ...commonPairs, '..': 'Range' };
export const pairs = { ...commonPairs, '->': 'ThinArrow', '..': 'Range' };
const landedTrivia = /^(?:[ \t\r\n]+|\/\/[^\n\0]*|#[^\n\0]*|\/\*(?:(?!\*\/|\0)[\s\S])*\*\/)/;
const provisionalTrivia = /^(?:[ \t\r\n]+|\/\/[^\n\0]*|#[^\n\0]*|\/\*(?:(?!\*\/|\0)[\s\S])*\*\/)/;

function position(source, start) {
  const prefix = source.subarray(0, start).toString('latin1');
  return { line: prefix.split('\n').length, column: start - prefix.lastIndexOf('\n') };
}

export function token(source, kind, start, length, fields = {}) {
  return { kind, start, length, ...position(source, start), magnitude: 0, text: Buffer.alloc(0), error: 'None', ...fields };
}

// Independent successful-input model: regex spans, BigInt magnitudes, prefix-derived positions.
export function model(input, { provisional = false } = {}) {
  const source = bytes(input), text = source.toString('latin1'), tokens = [];
  const words = provisional ? provisionalKeywords : keywords;
  const operators = provisional ? provisionalPairs : pairs;
  let at = 0;
  while (at < text.length) {
    const tail = text.slice(at);
    const trivia = (provisional ? provisionalTrivia : landedTrivia).exec(tail);
    if (trivia) { at += trivia[0].length; continue; }
    const name = /^[A-Za-z_][A-Za-z_0-9]*/.exec(tail);
    const integer = /^[0-9]+/.exec(tail);
    const literal = /^"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\(?:["\\nrt0]|x[0-9a-fA-F]{2}))*"/.exec(tail);
    let kind, length, fields = {};
    if (name) { kind = words.get(name[0]) ?? 'Name'; length = name[0].length; }
    else if (integer) {
      assert.ok(BigInt(integer[0]) <= 2147483648n, `model input out of range at ${at}`);
      assert.doesNotMatch(tail.slice(integer[0].length), /^[A-Za-z_]/, `model integer suffix at ${at}`);
      kind = 'Integer'; length = integer[0].length; fields.magnitude = -Number(BigInt(integer[0]));
    } else if (literal) {
      kind = 'Text'; length = literal[0].length;
      fields.text = Buffer.from(literal[0].slice(1, -1).replace(/\\(?:x([0-9a-fA-F]{2})|(["\\nrt0]))/g,
        (_, hex, escape) => String.fromCharCode(hex ? parseInt(hex, 16) :
          ({ '"': 34, '\\': 92, n: 10, r: 13, t: 9, 0: 0 })[escape])), 'latin1');
    } else if (operators[tail.slice(0, 2)]) { kind = operators[tail.slice(0, 2)]; length = 2; }
    else { kind = singles[tail[0]]; length = 1; }
    assert.ok(kind, `invalid successful model input at ${at}: ${JSON.stringify(tail.slice(0, 30))}`);
    tokens.push(token(source, kind, at, length, fields));
    at += length;
  }
  tokens.push(token(source, 'End', source.length, 0));
  return tokens;
}

export const lexerChecks = `
bool load(string source) {
    lexer::reset();
    if (lexer::source_byte(0) != -1 || lexer::text_byte(0) != -1) return false;
    for (int index = 0; index < source.length; index++) {
        if (!lexer::append(source[index])) return false;
        if (lexer::source_byte(index) != int(source[index])) return false;
    }
    return lexer::source_byte(-1) == -1 && lexer::source_byte(source.length) == -1;
}
bool expect(lexer::Kind kind, int start, int length, int line, int column,
             int magnitude, lexer::Error error, string text) {
    lexer::Token token = lexer::next();
    if (token.kind != kind || token.start != start || token.length != length ||
        token.line != line || token.column != column || token.magnitude != magnitude ||
        token.error != error || token.text_length != text.length) return false;
    for (int index = 0; index < text.length; index++) {
        if (lexer::text_byte(index) != int(text[index])) return false;
    }
    return lexer::text_byte(-1) == -1 && lexer::text_byte(text.length) == -1;
}
`;
