// Internal expression syntax parser; no name resolution, typing or evaluation.
module l.compiler.expressions;

import l.compiler.lexer as lexer;

pub const int max_nodes = 2048;
pub const int max_depth = 48;

// Integer tags permit parallel scalar arrays in the existing Stage 0 subset.
namespace kind {
    pub const int Invalid = 0;
    pub const int Integer = 1;
    pub const int Bool = 2;
    pub const int Text = 3;
    pub const int Name = 4;
    pub const int Unary = 5;
    pub const int Binary = 6;
    pub const int Assign = 7;
    pub const int Call = 8;
    pub const int Struct = 9;
    pub const int Field = 10;
    pub const int Index = 11;
    pub const int Postfix = 12;
    pub const int Convert = 13;
    pub const int Type = 14;
    pub const int Binding = 15;
    pub const int Let = 16;
    pub const int Conditional = 17;
    pub const int Branches = 18;
    pub const int Record = 19;
    pub const int FieldInit = 20;
}

// Written types in the replacement parser, not resolved semantic types.
namespace type_kind {
    pub const int Int = 1;
    pub const int Bool = 2;
    pub const int Byte = 3;
    pub const int String = 4;
    pub const int Void = 5;
    pub const int Auto = 6;
    pub const int Named = 7;
}

namespace op {
    pub const int None = 0;
    pub const int Plus = 1;
    pub const int Minus = 2;
    pub const int Bang = 3;
    pub const int Star = 4;
    pub const int Slash = 5;
    pub const int Percent = 6;
    pub const int Less = 7;
    pub const int Greater = 8;
    pub const int LessEqual = 9;
    pub const int GreaterEqual = 10;
    pub const int Equal = 11;
    pub const int NotEqual = 12;
    pub const int And = 13;
    pub const int Or = 14;
    pub const int Assign = 15;
    pub const int Increment = 16;
    pub const int Decrement = 17;
    pub const int Int = 18;
    pub const int Byte = 19;
}

pub enum Error { None, Lexical, ExpectedExpression, ExpectedName, ExpectedOpen,
                 ExpectedClose, TrailingInput, TooDeep, TooManyNodes,
                 ExpectedType, ExpectedAssign, ExpectedSemicolon, ExpectedThen, ExpectedElse,
                 ExpectedRecordType, ExpectedFieldAssign, ExpectedFieldSemicolon };
pub struct Diagnostic {
    Error kind;
    lexer::Error lexical;
    int start;
    int length;
    int line;
    int column;
};
pub struct Node {
    int kind;
    int op;
    int start;
    int length;
    int line;
    int column;
    // Integer magnitude, Bool 0/1, Type tag, or Binding mutability (0/1).
    int value;
    int text_length;
    int left;
    int right;
    int next;
};

static int kinds[max_nodes];
static int operations[max_nodes];
static int starts[max_nodes];
static int lengths[max_nodes];
static int lines[max_nodes];
static int columns[max_nodes];
static int values[max_nodes];
static int text_starts[max_nodes];
static int text_lengths[max_nodes];
static int lefts[max_nodes];
static int rights[max_nodes];
static int nexts[max_nodes];
static byte text[lexer::capacity];
static int used = 0;
static int text_used = 0;
static int depth = 0;
static bool replacement_mode = false;
static bool nix_calls = false;

static lexer::Kind current_kind = lexer::Kind::End;
static lexer::Kind scanned_kind = lexer::Kind::End;
static lexer::Error current_error = lexer::Error::None;
static int current_start = 0;
static int current_length = 0;
static int current_line = 1;
static int current_column = 1;
static int current_magnitude = 0;
static int current_text_length = 0;
static Error failure = Error::None;
static lexer::Error lexical_failure = lexer::Error::None;
static int failure_start = 0;
static int failure_length = 0;
static int failure_line = 1;
static int failure_column = 1;

lexer::Token look() {
    return lexer::Token{current_kind, current_start, current_length, current_line,
                        current_column, current_magnitude, current_text_length, current_error};
}

void reject(Error error, lexer::Token at) {
    if (failure == Error::None) {
        failure = error;
        lexical_failure = at.error;
        failure_start = at.start;
        failure_length = at.length;
        failure_line = at.line;
        failure_column = at.column;
    }
}

void advance() {
    if (failure != Error::None) return;
    lexer::Token at = lexer::next();
    scanned_kind = at.kind;
    current_kind = at.kind;
    // Temporary bootstrap compatibility: these are names in the legacy grammar.
    switch (at.kind) {
        case lexer::Kind::Let: case lexer::Kind::In: case lexer::Kind::Var: case lexer::Kind::Then: case lexer::Kind::Record: case lexer::Kind::Alias:
            if (!replacement_mode) current_kind = lexer::Kind::Name;
            break;
    }
    current_error = at.error;
    current_start = at.start;
    current_length = at.length;
    current_line = at.line;
    current_column = at.column;
    current_magnitude = at.magnitude;
    current_text_length = at.text_length;
    if (at.kind == lexer::Kind::Invalid) reject(Error::Lexical, at);
}

bool take(lexer::Kind expected) {
    if (failure != Error::None || current_kind != expected) return false;
    advance();
    return true;
}

void expect(lexer::Kind expected, Error error) {
    if (!take(expected)) reject(error, look());
}

int make_node(int kind, int operation, lexer::Token at, int left, int right) {
    if (failure != Error::None) return -1;
    if (used == max_nodes) {
        reject(Error::TooManyNodes, at);
        return -1;
    }
    int id = used++;
    kinds[id] = kind;
    operations[id] = operation;
    starts[id] = at.start;
    lengths[id] = at.length;
    lines[id] = at.line;
    columns[id] = at.column;
    values[id] = 0;
    text_starts[id] = 0;
    text_lengths[id] = 0;
    lefts[id] = left;
    rights[id] = right;
    nexts[id] = -1;
    return id;
}

int operation(lexer::Kind token) {
    switch (token) {
        case lexer::Kind::Plus: return op::Plus;
        case lexer::Kind::Minus: return op::Minus;
        case lexer::Kind::Bang: return op::Bang;
        case lexer::Kind::Star: return op::Star;
        case lexer::Kind::Slash: return op::Slash;
        case lexer::Kind::Percent: return op::Percent;
        case lexer::Kind::Less: return op::Less;
        case lexer::Kind::Greater: return op::Greater;
        case lexer::Kind::LessEqual: return op::LessEqual;
        case lexer::Kind::GreaterEqual: return op::GreaterEqual;
        case lexer::Kind::Equal: return op::Equal;
        case lexer::Kind::NotEqual: return op::NotEqual;
        case lexer::Kind::And: return op::And;
        case lexer::Kind::Or: return op::Or;
        case lexer::Kind::Assign: return op::Assign;
        case lexer::Kind::Increment: return op::Increment;
        case lexer::Kind::Decrement: return op::Decrement;
        case lexer::Kind::Int: return op::Int;
        case lexer::Kind::Byte: return op::Byte;
    }
    return op::None;
}

int precedence(lexer::Kind token) {
    switch (token) {
        case lexer::Kind::Assign: return 1;
        case lexer::Kind::Or: return 2;
        case lexer::Kind::And: return 3;
        case lexer::Kind::Equal: case lexer::Kind::NotEqual: return 4;
        case lexer::Kind::Less: case lexer::Kind::Greater:
        case lexer::Kind::LessEqual: case lexer::Kind::GreaterEqual: return 5;
        case lexer::Kind::Plus: case lexer::Kind::Minus: return 6;
        case lexer::Kind::Star: case lexer::Kind::Slash: case lexer::Kind::Percent: return 7;
    }
    return 0;
}

int arguments(lexer::Kind closing, bool trailing_comma) {
    int first = -1;
    int last = -1;
    if (!take(closing)) {
        while (failure == Error::None) {
            int argument = expression(1);
            if (failure != Error::None) break;
            if (last == -1) first = argument;
            else nexts[last] = argument;
            last = argument;
            if (!take(lexer::Kind::Comma)) break;
            if (trailing_comma && current_kind == closing) break;
        }
        expect(closing, Error::ExpectedClose);
    }
    return first;
}

int name_tail(int result) {
    int last = result;
    while (take(lexer::Kind::Scope)) {
        if (current_kind != lexer::Kind::Name) { reject(Error::ExpectedName, look()); break; }
        int part = make_node(kind::Name, op::None, look(), -1, -1);
        if (part == -1) break;
        rights[last] = part;
        last = part;
        advance();
    }
    if (failure != Error::None) return -1;
    return result;
}

// Read a type/name prefix without consuming a following declaration identifier.
pub int parse_name() {
    if (failure != Error::None) return -1;
    if (current_kind != lexer::Kind::Name) { reject(Error::ExpectedName, look()); return -1; }
    int result = make_node(kind::Name, op::None, look(), -1, -1);
    advance();
    return name_tail(result);
}

// Resume a consumed identifier after distinguishing a binding from a C signature.
pub int parse_type_from_name(lexer::Token at) {
    if (at.kind != lexer::Kind::Name) { reject(Error::ExpectedName, at); return -1; }
    int name = name_tail(make_node(kind::Name, op::None, at, -1, -1));
    int result = make_node(kind::Type, op::None, at, name, -1);
    if (result != -1) values[result] = type_kind::Named;
    return result;
}

int conversion(lexer::Token at) {
    expect(lexer::Kind::LeftParen, Error::ExpectedOpen);
    int value = expression(1);
    expect(lexer::Kind::RightParen, Error::ExpectedClose);
    return make_node(kind::Convert, operation(at.kind), at, value, -1);
}

pub int parse_type() {
    lexer::Token at = look();
    int tag = 0;
    int name = -1;
    switch (at.kind) {
        case lexer::Kind::Int: tag = type_kind::Int; break;
        case lexer::Kind::Bool: tag = type_kind::Bool; break;
        case lexer::Kind::Byte: tag = type_kind::Byte; break;
        case lexer::Kind::String: tag = type_kind::String; break;
        case lexer::Kind::Void: tag = type_kind::Void; break;
        case lexer::Kind::Auto: tag = type_kind::Auto; break;
        case lexer::Kind::Name: tag = type_kind::Named; break;
        default: reject(Error::ExpectedType, at);
    }
    if (failure != Error::None) return -1;
    if (tag == type_kind::Named) name = parse_name();
    else advance();
    int result = make_node(kind::Type, op::None, at, name, -1);
    if (result != -1) values[result] = tag;
    return result;
}

int let_expression(lexer::Token at) {
    advance();
    int result = make_node(kind::Let, op::None, at, -1, -1);
    int first = -1;
    int last = -1;
    while (failure == Error::None && !take(lexer::Kind::In)) {
        bool mutable = take(lexer::Kind::Var);
        lexer::Token name = look();
        expect(lexer::Kind::Name, Error::ExpectedName);
        int item = make_node(kind::Binding, op::None, name, -1, -1);
        int declared = -1;
        if (take(lexer::Kind::Colon)) declared = parse_type();
        expect(lexer::Kind::Assign, Error::ExpectedAssign);
        int value = expression(1);
        expect(lexer::Kind::Semicolon, Error::ExpectedSemicolon);
        if (failure != Error::None) break;
        lefts[item] = declared;
        rights[item] = value;
        if (mutable) values[item] = 1;
        if (last == -1) first = item;
        else nexts[last] = item;
        last = item;
    }
    int body = expression(1);
    if (failure != Error::None) return -1;
    lefts[result] = first;
    rights[result] = body;
    return result;
}

int conditional(lexer::Token at) {
    advance();
    int result = make_node(kind::Conditional, op::None, at, -1, -1);
    int condition = expression(1);
    expect(lexer::Kind::Then, Error::ExpectedThen);
    int positive = expression(1);
    lexer::Token otherwise = look();
    expect(lexer::Kind::Else, Error::ExpectedElse);
    int negative = expression(1);
    int branches = make_node(kind::Branches, op::None, otherwise, positive, negative);
    if (failure != Error::None) return -1;
    lefts[result] = condition;
    rights[result] = branches;
    return result;
}

int primary() {
    if (failure != Error::None) return -1;
    lexer::Token at = look();
    int result = -1;
    if (at.kind == lexer::Kind::Integer || at.kind == lexer::Kind::True || at.kind == lexer::Kind::False) {
        int tag = kind::Bool;
        if (at.kind == lexer::Kind::Integer) tag = kind::Integer;
        result = make_node(tag, op::None, at, -1, -1);
        if (result != -1) {
            values[result] = at.magnitude;
            if (at.kind == lexer::Kind::True) values[result] = 1;
        }
        advance();
    } else if (at.kind == lexer::Kind::Text) {
        result = make_node(kind::Text, op::None, at, -1, -1);
        if (result != -1) {
            text_starts[result] = text_used;
            text_lengths[result] = at.text_length;
            // Total decoded bytes cannot exceed the bounded raw input length.
            for (int index = 0; index < at.text_length; index++) text[text_used++] = byte(lexer::text_byte(index));
        }
        advance();
    } else if (at.kind == lexer::Kind::Name) {
        result = parse_name();
    } else if (at.kind == lexer::Kind::Int || at.kind == lexer::Kind::Byte) {
        advance();
        result = conversion(at);
    } else if (replacement_mode && (at.kind == lexer::Kind::Let || at.kind == lexer::Kind::If)) {
        if (at.kind == lexer::Kind::Let) result = let_expression(at);
        else result = conditional(at);
    } else if (take(lexer::Kind::LeftParen)) {
        result = expression(1);
        expect(lexer::Kind::RightParen, Error::ExpectedClose);
    } else if (at.kind == lexer::Kind::Plus || at.kind == lexer::Kind::Minus || at.kind == lexer::Kind::Bang) {
        advance();
        int value = expression(8);
        result = make_node(kind::Unary, operation(at.kind), at, value, -1);
    } else reject(Error::ExpectedExpression, at);

    return postfix(result);
}

int record_literal(int name, lexer::Token at) {
    if (name < 0 || kinds[name] != kind::Name) { reject(Error::ExpectedRecordType, at); return -1; }
    advance();
    int result = make_node(kind::Record, op::None, at, name, -1);
    int first = -1;
    int last = -1;
    while (failure == Error::None && !take(lexer::Kind::RightBrace)) {
        if (current_kind == lexer::Kind::End) { reject(Error::ExpectedClose, look()); break; }
        lexer::Token field = look();
        expect(lexer::Kind::Name, Error::ExpectedName);
        expect(lexer::Kind::Assign, Error::ExpectedFieldAssign);
        int value = expression(1);
        expect(lexer::Kind::Semicolon, Error::ExpectedFieldSemicolon);
        int item = make_node(kind::FieldInit, op::None, field, value, -1);
        if (failure != Error::None) break;
        if (last == -1) first = item;
        else nexts[last] = item;
        last = item;
    }
    if (failure != Error::None) return -1;
    rights[result] = first;
    return result;
}

int postfix(int result) {
    while (failure == Error::None) {
        lexer::Token at = look();
        if (!nix_calls && take(lexer::Kind::LeftParen)) {
            int first = arguments(lexer::Kind::RightParen, false);
            result = make_node(kind::Call, op::None, at, result, first);
        } else if (current_kind == lexer::Kind::LeftBrace) {
            if (replacement_mode) result = record_literal(result, at);
            else {
                advance();
                int first = arguments(lexer::Kind::RightBrace, true);
                result = make_node(kind::Struct, op::None, at, result, first);
            }
        } else if (take(lexer::Kind::Dot)) {
            lexer::Token field = look();
            expect(lexer::Kind::Name, Error::ExpectedName);
            result = make_node(kind::Field, op::None, field, result, -1);
        } else if (take(lexer::Kind::LeftBracket)) {
            int index = expression(1);
            expect(lexer::Kind::RightBracket, Error::ExpectedClose);
            result = make_node(kind::Index, op::None, at, result, index);
        } else if (at.kind == lexer::Kind::Increment || at.kind == lexer::Kind::Decrement) {
            advance();
            result = make_node(kind::Postfix, operation(at.kind), at, result, -1);
        } else break;
    }
    return result;
}

bool enter_at(lexer::Token at) {
    if (failure != Error::None) return false;
    if (depth == max_depth) { reject(Error::TooDeep, at); return false; }
    depth++;
    return true;
}
// Balanced by the statement parser too, so mixed syntax shares one depth budget.
pub bool enter() { return enter_at(look()); }
pub void leave() { depth--; }

pub bool starts_do_block() {
    return current_kind == lexer::Kind::Name && current_length == 2 &&
        lexer::source_byte(current_start) == 100 && lexer::source_byte(current_start + 1) == 111 &&
        lexer::followed_by(lexer::Kind::LeftBrace);
}

bool application_argument() {
    switch (current_kind) {
        case lexer::Kind::Name: return !starts_do_block();
        case lexer::Kind::Integer: case lexer::Kind::Text:
        case lexer::Kind::True: case lexer::Kind::False:
        case lexer::Kind::LeftParen: case lexer::Kind::Int: case lexer::Kind::Byte: return true;
        default: return false;
    }
}

int application(int left, lexer::Token at) {
    int call = make_node(kind::Call, op::None, at, left, -1);
    if (call == -1) return -1;
    if (at.kind == lexer::Kind::LeftParen && lexer::followed_by(lexer::Kind::RightParen)) {
        advance();
        expect(lexer::Kind::RightParen, Error::ExpectedClose);
        return postfix(call);
    }
    int last = -1;
    while (failure == Error::None && application_argument()) {
        int argument = primary();
        if (failure != Error::None) return -1;
        if (last == -1) rights[call] = argument;
        else nexts[last] = argument;
        last = argument;
    }
    return call;
}

int continuation(int left, int minimum) {
    while (failure == Error::None) {
        if (nix_calls && application_argument()) {
            left = application(left, look());
            continue;
        }
        int level = precedence(current_kind);
        if (level < minimum) break;
        lexer::Token at = look();
        int tag = kind::Binary;
        int next = level + 1;
        if (at.kind == lexer::Kind::Assign) { tag = kind::Assign; next = level; }
        advance();
        int right = expression(next);
        left = make_node(tag, operation(at.kind), at, left, right);
    }
    return left;
}

int expression(int minimum) {
    if (!enter()) return -1;
    int left = primary();
    left = continuation(left, minimum);
    leave();
    return left;
}

// Resume a disambiguated prefix, retaining the original depth-error location.
pub int parse_from_name(int id, lexer::Token at) {
    if (!enter_at(at)) return -1;
    if (id < 0 || id >= used || kinds[id] != kind::Name) reject(Error::ExpectedName, at);
    int result = postfix(id);
    result = continuation(result, 1);
    leave();
    if (failure != Error::None) return -1;
    return result;
}

pub void set_nix_calls(bool value) { nix_calls = value; }
pub bool starts_application_argument() { return application_argument(); }
pub bool has_infix_or_postfix() { return precedence(current_kind) != 0 || current_kind == lexer::Kind::Dot || current_kind == lexer::Kind::LeftBracket || current_kind == lexer::Kind::Increment || current_kind == lexer::Kind::Decrement; }
pub int parse_continuation(int id) {
    if (!enter_at(look())) return -1;
    if (id < 0 || id >= used) reject(Error::ExpectedExpression, look());
    int result = postfix(id);
    result = continuation(result, 1);
    leave();
    if (failure != Error::None) return -1;
    return result;
}

pub int parse_from_conversion(lexer::Token at) {
    if (!enter_at(at)) return -1;
    if (at.kind != lexer::Kind::Int && at.kind != lexer::Kind::Byte) reject(Error::ExpectedExpression, at);
    int result = conversion(at);
    result = postfix(result);
    result = continuation(result, 1);
    leave();
    if (failure != Error::None) return -1;
    return result;
}

// Internal streaming entry points used by larger syntax parsers.
pub void begin() {
    used = 0;
    text_used = 0;
    depth = 0;
    replacement_mode = false;
    nix_calls = false;
    failure = Error::None;
    lexical_failure = lexer::Error::None;
    failure_start = 0;
    failure_length = 0;
    failure_line = 1;
    failure_column = 1;
    lexer::rewind();
    advance();
}
pub lexer::Token current() { return look(); }
pub bool consume(lexer::Kind kind) { return take(kind); }
pub int parse_next() { return expression(1); }
pub int parse_nix_body() {
    nix_calls = true;
    int result = expression(1);
    nix_calls = false;
    return result;
}
// Migration-only entry point: the legacy bootstrap parsers stay in legacy mode.
pub void replacement() { replacement_mode = true; current_kind = scanned_kind; }
pub void discard() { used = 0; text_used = 0; nix_calls = false; }

// Parse exactly one expression from the lexer's current source, replaying it.
pub int parse() {
    begin();
    int root = parse_next();
    if (failure == Error::None && current_kind != lexer::Kind::End) reject(Error::TrailingInput, look());
    if (failure != Error::None) { discard(); return -1; }
    return root;
}

pub int node_count() { return used; }
pub Node node(int id) {
    if (id < 0 || id >= used) return Node{kind::Invalid, op::None, 0, 0, 0, 0, 0, 0, -1, -1, -1};
    return Node{kinds[id], operations[id], starts[id], lengths[id], lines[id], columns[id],
                values[id], text_lengths[id], lefts[id], rights[id], nexts[id]};
}
pub int text_byte(int id, int index) {
    if (id < 0 || id >= used || index < 0 || index >= text_lengths[id]) return -1;
    return int(text[text_starts[id] + index]);
}
pub Diagnostic diagnostic() {
    return Diagnostic{failure, lexical_failure, failure_start, failure_length, failure_line, failure_column};
}
pub string error_message(Error error) {
    switch (error) {
        case Error::None: return "no expression error";
        case Error::Lexical: return "lexical error";
        case Error::ExpectedExpression: return "expected expression";
        case Error::ExpectedName: return "expected identifier";
        case Error::ExpectedOpen: return "expected '(' after conversion type";
        case Error::ExpectedClose: return "expected closing delimiter";
        case Error::TrailingInput: return "unexpected token after expression";
        case Error::TooDeep: return "expression nesting exceeds 48";
        case Error::TooManyNodes: return "expression exceeds 2048 AST nodes";
        case Error::ExpectedType: return "expected primitive or qualified type";
        case Error::ExpectedAssign: return "expected '=' after local binding name/type";
        case Error::ExpectedSemicolon: return "expected ';' after local binding";
        case Error::ExpectedThen: return "expected 'then' after condition";
        case Error::ExpectedElse: return "expected 'else' after conditional branch";
        case Error::ExpectedRecordType: return "record literal requires a type name";
        case Error::ExpectedFieldAssign: return "expected '=' after record field name";
        case Error::ExpectedFieldSemicolon: return "expected ';' after record field value";
        default: return "unknown expression error";
    }
}
