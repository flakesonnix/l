// Module values are resolved, type-checked and folded before function lowering.
// Only scalar types and folded bits survive into subsequent modules.
module l.compiler.values;

import l.compiler.provisional.expressions as expressions;
import l.compiler.symbols as symbols;
import l.compiler.aliases as aliases;
import l.compiler.scalar as scalar;
import l.compiler.diagnostics as diag;
import l.compiler.strings as strings;

const int max_depth = 96; // Analysis recursion must also fit the VM's call budget.
const int min_int = -2147483648;
const int max_int = 2147483647;
const int max_values = symbols::max_values;

static int bodies[max_values];
static int annotations[max_values];
static int types[max_values];
static bool checking[max_values];
static bool checked[max_values];
static int states[max_values]; // 0 = unevaluated, 1 = visiting, 2 = folded.
static int folded[max_values];
static int used = 0;
static int first = 0;

// These arrays are keyed by the current file's expression nodes. A resolved
// reference encodes a module value as id >= 0 and a lexical binding as -id-1.
static int references[expressions::max_nodes];
static int local_values[expressions::max_nodes];
static int local_types[expressions::max_nodes];
static int locals[expressions::max_nodes];
static int local_count = 0;
static int scope_start = 0;

pub void reset() {
    used = 0; first = 0;
    local_count = 0; scope_start = 0;
}
pub void begin_file() { first = used; }

pub void declare(expressions::Node binding, bool exported) {
    if (used == max_values) { diag::reject(diag::Error::Limit, binding); return; }
    symbols::declare(binding, symbols::Value, used, exported);
    if (!diag::ok()) return;
    bodies[used] = binding.left;
    annotations[used] = binding.right;
    types[used] = scalar::Void;
    checking[used] = false;
    checked[used] = false;
    states[used++] = 0;
}

int type_of(int id, int depth, expressions::Node at) {
    if (types[id] != scalar::Void) return types[id];
    if (checking[id]) { diag::reject(diag::Error::Cycle, at); return scalar::Void; }
    checking[id] = true;
    // Resolving a module value never captures the referrer's lexical bindings.
    int saved_scope = scope_start;
    scope_start = local_count;
    int type = check(bodies[id], depth + 1);
    scope_start = saved_scope;
    checking[id] = false;
    types[id] = type;
    checked[id] = diag::ok();
    return type;
}

int local_at(expressions::Node name) {
    for (int i = local_count - 1; i >= scope_start; i--) {
        expressions::Node binding = expressions::node(locals[i]);
        if (binding.length == name.length && symbols::matches(binding.start, name.start, name.length)) return locals[i];
    }
    return -1;
}

int annotation(int id) {
    expressions::Node type = expressions::node(id);
    if (type.kind == expressions::kind::Type && type.value == expressions::type_kind::Named) {
        expressions::Node name = expressions::node(type.left);
        if (local_at(name) != -1) { diag::reject(diag::Error::RecordType, name); return scalar::Void; }
    }
    int resolved = aliases::annotation(id);
    if (!diag::ok()) return scalar::Void;
    if (resolved == scalar::Int || resolved == scalar::Bool ||
        resolved == scalar::Byte || resolved == scalar::String) return resolved;
    diag::reject(diag::Error::Unsupported, type);
    return scalar::Void;
}

int check(int id, int depth) {
    if (!diag::ok()) return scalar::Void;
    expressions::Node node = expressions::node(id);
    if (depth >= max_depth) { diag::reject(diag::Error::Limit, node); return scalar::Void; }
    if (node.kind == expressions::kind::Integer) {
        if (node.value == min_int) diag::reject(diag::Error::Type, node);
        return scalar::Int;
    }
    if (node.kind == expressions::kind::Bool) return scalar::Bool;
    if (node.kind == expressions::kind::Text) return scalar::String;
    if (node.kind == expressions::kind::Name) {
        int local = -1;
        if (node.right == -1) local = local_at(node);
        if (local != -1) {
            references[id] = -local - 1;
            return local_types[local];
        }
        int symbol = symbols::resolve(id);
        if (!diag::ok()) return scalar::Void;
        if (symbols::kind_at(symbol) != symbols::Value) {
            diag::reject(diag::Error::Constant, node);
            return scalar::Void;
        }
        int value = symbols::index_at(symbol);
        references[id] = value;
        return type_of(value, depth, node);
    }
    if (node.kind == expressions::kind::Field || node.kind == expressions::kind::Index) {
        int text = check(node.left, depth + 1);
        if (text != scalar::String) { diag::reject(diag::Error::Type, node); return scalar::Void; }
        if (node.kind == expressions::kind::Field) {
            if (!strings::check_property(node)) return scalar::Void;
            return scalar::Int;
        }
        if (check(node.right, depth + 1) != scalar::Int) diag::reject(diag::Error::Type, node);
        return scalar::Byte;
    }
    if (node.kind == expressions::kind::Convert) {
        int type = scalar::conversion(node.op, check(node.left, depth + 1));
        if (type == scalar::Void) diag::reject(diag::Error::Type, node);
        return type;
    }
    if (node.kind == expressions::kind::Unary) {
        if (scalar::min_literal(node)) return scalar::Int;
        int type = scalar::unary(node.op, check(node.left, depth + 1));
        if (type == scalar::Void) diag::reject(diag::Error::Type, node);
        return type;
    }
    if (node.kind == expressions::kind::Binary) {
        int left = check(node.left, depth + 1);
        int right = check(node.right, depth + 1);
        int type = scalar::binary(node.op, left, right);
        if (type == scalar::Void) diag::reject(diag::Error::Type, node);
        return type;
    }
    if (node.kind == expressions::kind::If) {
        if (check(node.left, depth + 1) != scalar::Bool) diag::reject(diag::Error::Type, node);
        expressions::Node branches = expressions::node(node.right);
        int yes = check(branches.left, depth + 1);
        int no = check(branches.right, depth + 1);
        if (yes != no) diag::reject(diag::Error::Type, node);
        return yes;
    }
    if (node.kind == expressions::kind::Let) {
        int saved = local_count;
        for (int item = node.left; item != -1 && diag::ok(); item = expressions::node(item).next) {
            expressions::Node binding = expressions::node(item);
            int type = check(binding.left, depth + 1);
            if (binding.right != -1 && diag::ok() && annotation(binding.right) != type) {
                diag::reject(diag::Error::Type, binding);
            }
            local_types[item] = type;
            locals[local_count++] = item;
        }
        int type = check(node.right, depth + 1);
        local_count = saved;
        return type;
    }
    diag::reject(diag::Error::Constant, node);
    return scalar::Void;
}

int overflow(expressions::Node node) { diag::reject(diag::Error::Overflow, node); return 0; }

// The bootstrap has no wider integer type. Every range test is itself safe
// before executing the VM's checked arithmetic operation.
int binary(expressions::Node node, int a, int b) {
    switch (node.op) {
        case expressions::op::Plus:
            if ((b > 0 && a > max_int - b) || (b < 0 && a < min_int - b)) return overflow(node);
            return a + b;
        case expressions::op::Minus:
            if ((b > 0 && a < min_int + b) || (b < 0 && a > max_int + b)) return overflow(node);
            return a - b;
        case expressions::op::Star:
            if ((a > 0 && ((b > 0 && a > max_int / b) || (b < 0 && b < min_int / a))) ||
                (a < 0 && ((b > 0 && a < min_int / b) || (b < 0 && a < max_int / b)))) return overflow(node);
            return a * b;
        case expressions::op::Slash:
        case expressions::op::Percent:
            if (b == 0) { diag::reject(diag::Error::Division, node); return 0; }
            if (a == min_int && b == -1) return overflow(node);
            if (node.op == expressions::op::Slash) return a / b;
            return a % b;
        // Interning makes handle comparison equivalent to bytewise equality for strings.
        case expressions::op::Equal: if (a == b) return 1; return 0;
        case expressions::op::NotEqual: if (a != b) return 1; return 0;
        case expressions::op::Less: if (a < b) return 1; return 0;
        case expressions::op::LessEqual: if (a <= b) return 1; return 0;
        case expressions::op::Greater: if (a > b) return 1; return 0;
        case expressions::op::GreaterEqual: if (a >= b) return 1; return 0;
        case expressions::op::And:
        case expressions::op::Or: return b;
        default: diag::reject(diag::Error::Internal, node); return 0;
    }
}

int fold(int id, int depth, expressions::Node at) {
    if (states[id] == 2) return folded[id];
    if (states[id] == 1) { diag::reject(diag::Error::Cycle, at); return 0; }
    states[id] = 1;
    int value = evaluate(bodies[id], depth + 1);
    if (diag::ok()) { states[id] = 2; folded[id] = value; }
    return value;
}

int evaluate(int id, int depth) {
    if (!diag::ok()) return 0;
    expressions::Node node = expressions::node(id);
    if (depth >= max_depth) { diag::reject(diag::Error::Limit, node); return 0; }
    if (node.kind == expressions::kind::Integer) return 0 - node.value;
    if (node.kind == expressions::kind::Bool) return node.value;
    if (node.kind == expressions::kind::Text) return strings::literal(id);
    if (node.kind == expressions::kind::Name) {
        int ref = references[id];
        if (ref < 0) return local_values[-ref - 1];
        return fold(ref, depth, node);
    }
    if (node.kind == expressions::kind::Field || node.kind == expressions::kind::Index) {
        int text = evaluate(node.left, depth + 1);
        if (!diag::ok()) return 0;
        int length = strings::length(text);
        if (node.kind == expressions::kind::Field) return length;
        int index = evaluate(node.right, depth + 1);
        if (!diag::ok()) return 0;
        if (index < 0 || index >= length) { diag::reject(diag::Error::StringBounds, node); return 0; }
        return strings::byte_at(text, index);
    }
    if (node.kind == expressions::kind::Convert) {
        int value = evaluate(node.left, depth + 1);
        // Both types use one cell, so only narrowing needs a value check.
        if (node.op == expressions::op::Byte && (value < 0 || value > 255)) {
            diag::reject(diag::Error::ByteRange, node);
            return 0;
        }
        return value;
    }
    if (node.kind == expressions::kind::Unary) {
        if (scalar::min_literal(node)) return min_int;
        int operand = evaluate(node.left, depth + 1);
        if (!diag::ok()) return 0;
        if (node.op == expressions::op::Bang) { if (operand == 0) return 1; return 0; }
        if (node.op == expressions::op::Plus) return operand;
        if (operand == min_int) return overflow(node);
        return 0 - operand;
    }
    if (node.kind == expressions::kind::Binary) {
        int left = evaluate(node.left, depth + 1);
        if (!diag::ok()) return 0;
        if (node.op == expressions::op::And && left == 0) return 0;
        if (node.op == expressions::op::Or && left == 1) return 1;
        int right = evaluate(node.right, depth + 1);
        if (!diag::ok()) return 0;
        return binary(node, left, right);
    }
    if (node.kind == expressions::kind::If) {
        int condition = evaluate(node.left, depth + 1);
        expressions::Node branches = expressions::node(node.right);
        if (condition == 1) return evaluate(branches.left, depth + 1);
        return evaluate(branches.right, depth + 1);
    }
    if (node.kind == expressions::kind::Let) {
        for (int item = node.left; item != -1 && diag::ok(); item = expressions::node(item).next) {
            local_values[item] = evaluate(expressions::node(item).left, depth + 1);
        }
        return evaluate(node.right, depth + 1);
    }
    diag::reject(diag::Error::Internal, node);
    return 0;
}

pub void analyze() {
    // Install every declared type before following references during inference.
    for (int id = first; id < used && diag::ok(); id++) {
        if (annotations[id] != -1) types[id] = annotation(annotations[id]);
    }
    for (int id = first; id < used && diag::ok(); id++) {
        if (checked[id]) continue;
        expressions::Node body = expressions::node(bodies[id]);
        if (types[id] == scalar::Void) type_of(id, 0, body);
        else if (check(bodies[id], 0) != types[id]) diag::reject(diag::Error::Type, body);
    }
    for (int id = first; id < used && diag::ok(); id++) fold(id, 0, expressions::node(bodies[id]));
}

pub int type_at(int id) { return types[id]; }
pub int value_at(int id) { return folded[id]; }
