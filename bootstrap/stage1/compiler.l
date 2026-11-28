// Narrow L-written compiler: provisional syntax to existing 1.9 bytecode.
// Only one zero-argument int main is supported; unsupported forms are rejected.
module l.compiler.compiler;

import l.compiler.lexer as lexer;
import l.compiler.expressions as expressions;
import l.compiler.functions as functions;

pub const int max_instructions = 16384;
pub const int max_slots = 1024;
pub const int max_registers = 4096;
pub const int max_arguments = 2048;
pub const int no_register = -1;

namespace opcode {
    pub const int Constant = 0;
    pub const int Load = 1;
    pub const int Store = 2;
    pub const int Add = 3;
    pub const int Sub = 4;
    pub const int Mul = 5;
    pub const int Div = 6;
    pub const int Rem = 7;
    pub const int Neg = 8;
    pub const int Not = 9;
    pub const int Equal = 10;
    pub const int NotEqual = 11;
    pub const int Less = 12;
    pub const int LessEqual = 13;
    pub const int Greater = 14;
    pub const int GreaterEqual = 15;
    pub const int Jump = 16;
    pub const int Branch = 17;
    pub const int Call = 18;
    pub const int Return = 19;
}

namespace type_tag {
    pub const int Void = 0;
    pub const int Int = 1;
    pub const int Bool = 2;
    pub const int Auto = 3;
}

pub enum Error { None, Source, Unsupported, Name, Type, Limit, Internal };

static Error failure = Error::None;
static int diagnostic_start = 0;
static int diagnostic_length = 0;
static int diagnostic_line = 1;
static int diagnostic_column = 1;

static int codes[max_instructions];
static int destinations[max_instructions];
static int operands_a[max_instructions];
static int operands_b[max_instructions];
static int operands_c[max_instructions];
static int instruction_lines[max_instructions];
static int instruction_columns[max_instructions];
static int code_count = 0;

static int register_types[max_registers];
static int register_count = 0;
static int slot_types[max_slots];
static int slot_count = 0;
static int argument_registers[max_arguments];
static int argument_count = 0;

static int binding_starts[expressions::max_nodes];
static int binding_lengths[expressions::max_nodes];
static int binding_slots[expressions::max_nodes];
static int binding_types[expressions::max_nodes];
static int binding_count = 0;

void reject(Error error, expressions::Node at) {
    if (failure != Error::None) return;
    failure = error;
    diagnostic_start = at.start;
    diagnostic_length = at.length;
    diagnostic_line = at.line;
    diagnostic_column = at.column;
}
bool ok() { return failure == Error::None; }

int register(int type) {
    if (!ok()) return -1;
    if (register_count == max_registers) {
        if (ok()) reject(Error::Limit, expressions::node(-1));
        return -1;
    }
    int id = register_count;
    register_count = register_count + 1;
    register_types[id] = type;
    return id;
}

int instruction(int op, int destination, int a, int b, int c, expressions::Node at) {
    if (!ok()) return -1;
    if (code_count == max_instructions) { reject(Error::Limit, at); return -1; }
    codes[code_count] = op;
    destinations[code_count] = destination;
    operands_a[code_count] = a;
    operands_b[code_count] = b;
    operands_c[code_count] = c;
    instruction_lines[code_count] = at.line;
    instruction_columns[code_count] = at.column;
    code_count = code_count + 1;
    return code_count - 1;
}

int constant(int value, int type, expressions::Node at) {
    int id = register(type);
    if (!ok()) return -1;
    instruction(opcode::Constant, id, value, 0, 0, at);
    return id;
}

int slot(int type, expressions::Node at) {
    if (!ok()) return -1;
    if (slot_count == max_slots) { reject(Error::Limit, at); return -1; }
    int id = slot_count;
    slot_count = slot_count + 1;
    slot_types[id] = type;
    return id;
}

int lookup(expressions::Node at) {
    int index = binding_count - 1;
    while (index >= 0) {
        if (binding_lengths[index] == at.length) {
            int same = 1;
            int offset = 0;
            while (offset < at.length) {
                if (lexer::source_byte(binding_starts[index] + offset) !=
                    lexer::source_byte(at.start + offset)) same = 0;
                offset = offset + 1;
            }
            if (same == 1) return index;
        }
        index = index - 1;
    }
    reject(Error::Name, at);
    return -1;
}

int compile_expression(int id, int depth) {
    if (!ok()) return -1;
    expressions::Node node = expressions::node(id);
    if (node.kind == expressions::kind::Invalid) { reject(Error::Internal, node); return -1; }
    if (depth == expressions::max_depth) { reject(Error::Limit, node); return -1; }
    if (node.kind == expressions::kind::Integer) {
        if (node.value > 2147483647 || node.value < -2147483648) { reject(Error::Type, node); return -1; }
        int literal = node.value;
        if (literal != -2147483648) literal = 0 - literal;
        return constant(literal, type_tag::Int, node);
    }
    if (node.kind == expressions::kind::Bool) return constant(node.value, type_tag::Bool, node);
    if (node.kind == expressions::kind::Name) {
        int index = lookup(node);
        if (!ok()) return -1;
        int result = register(binding_types[index]);
        if (!ok()) return -1;
        instruction(opcode::Load, result, binding_slots[index], 0, 0, node);
        return result;
    }
    if (node.kind == expressions::kind::Unary) {
        int value = compile_expression(node.left, depth + 1);
        if (!ok()) return -1;
        if (node.op == expressions::op::Plus) return value;
        if (node.op != expressions::op::Bang && node.op != expressions::op::Minus) { reject(Error::Unsupported, node); return -1; }
        int type = type_tag::Int;
        int code = opcode::Neg;
        if (node.op == expressions::op::Bang) { type = type_tag::Bool; code = opcode::Not; }
        if (register_types[value] != type) { reject(Error::Type, node); return -1; }
        int result = register(type);
        if (!ok()) return -1;
        instruction(code, result, value, 0, 0, node);
        return result;
    }
    if (node.kind == expressions::kind::Binary) {
        int left = compile_expression(node.left, depth + 1);
        if (!ok()) return -1;
        int right = compile_expression(node.right, depth + 1);
        if (!ok()) return -1;
        int op = node.op;
        int type = type_tag::Int;
        if (op == expressions::op::Equal || op == expressions::op::NotEqual ||
            op == expressions::op::Less || op == expressions::op::LessEqual ||
            op == expressions::op::Greater || op == expressions::op::GreaterEqual) type = type_tag::Bool;
        if (register_types[left] != register_types[right]) { reject(Error::Type, node); return -1; }
        int code = opcode::Add;
        if (op == expressions::op::Plus) code = opcode::Add;
        else if (op == expressions::op::Minus) code = opcode::Sub;
        else if (op == expressions::op::Star) code = opcode::Mul;
        else if (op == expressions::op::Slash) code = opcode::Div;
        else if (op == expressions::op::Percent) code = opcode::Rem;
        else if (op == expressions::op::Equal) code = opcode::Equal;
        else if (op == expressions::op::NotEqual) code = opcode::NotEqual;
        else if (op == expressions::op::Less) code = opcode::Less;
        else if (op == expressions::op::LessEqual) code = opcode::LessEqual;
        else if (op == expressions::op::Greater) code = opcode::Greater;
        else if (op == expressions::op::GreaterEqual) code = opcode::GreaterEqual;
        else { reject(Error::Unsupported, node); return -1; }
        if (type == type_tag::Int && register_types[left] != type_tag::Int) { reject(Error::Type, node); return -1; }
        int result = register(type);
        if (!ok()) return -1;
        instruction(code, result, left, right, 0, node);
        return result;
    }
    if (node.kind == expressions::kind::Assign) {
        expressions::Node name = expressions::node(node.left);
        if (name.kind != expressions::kind::Name) { reject(Error::Unsupported, node); return -1; }
        int index = lookup(name);
        if (!ok()) return -1;
        int value = compile_expression(node.right, depth + 1);
        if (!ok()) return -1;
        if (register_types[value] != binding_types[index]) { reject(Error::Type, node); return -1; }
        instruction(opcode::Store, binding_slots[index], value, 0, 0, node);
        return value;
    }
    if (node.kind == expressions::kind::Let) {
        int saved = binding_count;
        int initial = node.left;
        while (initial != -1) {
            expressions::Node binding = expressions::node(initial);
            if (binding.kind != expressions::kind::Binding) { reject(Error::Internal, binding); return -1; }
            int value = compile_expression(binding.left, depth + 1);
            if (!ok()) return -1;
            int declared = type_tag::Auto;
            if (binding.right != -1) {
                expressions::Node annotation = expressions::node(binding.right);
                if (annotation.value == expressions::type_kind::Int) declared = type_tag::Int;
                else if (annotation.value == expressions::type_kind::Bool) declared = type_tag::Bool;
                else { reject(Error::Unsupported, annotation); return -1; }
            }
            if (declared == type_tag::Auto) declared = register_types[value];
            if (declared != register_types[value]) { reject(Error::Type, binding); return -1; }
            int variable = slot(declared, binding);
            if (!ok()) return -1;
            instruction(opcode::Store, variable, value, 0, 0, binding);
            if (binding_count == expressions::max_nodes) { reject(Error::Limit, binding); return -1; }
            binding_starts[binding_count] = binding.start;
            binding_lengths[binding_count] = binding.length;
            binding_slots[binding_count] = variable;
            binding_types[binding_count] = declared;
            binding_count = binding_count + 1;
            initial = binding.next;
        }
        int result = compile_expression(node.right, depth + 1);
        binding_count = saved;
        return result;
    }
    if (node.kind == expressions::kind::If) {
        int condition = compile_expression(node.left, depth + 1);
        if (!ok()) return -1;
        if (register_types[condition] != type_tag::Bool) { reject(Error::Type, node); return -1; }
        expressions::Node branches = expressions::node(node.right);
        int branch = instruction(opcode::Branch, no_register, condition, 0, 0, node);
        if (!ok()) return -1;
        operands_b[branch] = branch + 1;
        int temporary = slot(type_tag::Int, node);
        if (!ok()) return -1;
        int yes = compile_expression(branches.left, depth + 1);
        if (!ok()) return -1;
        if (register_types[yes] != type_tag::Int) { reject(Error::Type, node); return -1; }
        instruction(opcode::Store, temporary, yes, 0, 0, node);
        if (!ok()) return -1;
        int jump = instruction(opcode::Jump, no_register, 0, 0, 0, node);
        if (!ok()) return -1;
        operands_c[branch] = code_count;
        int no = compile_expression(branches.right, depth + 1);
        if (!ok()) return -1;
        if (register_types[no] != type_tag::Int) { reject(Error::Type, node); return -1; }
        instruction(opcode::Store, temporary, no, 0, 0, node);
        if (!ok()) return -1;
        operands_a[jump] = code_count;
        int result = register(type_tag::Int);
        if (!ok()) return -1;
        instruction(opcode::Load, result, temporary, 0, 0, node);
        return result;
    }
    reject(Error::Unsupported, node);
    return -1;
}

int compile_main(int expression_binding) {
    expressions::Node binding = expressions::node(expression_binding);
    if (binding.kind != expressions::kind::Binding) { reject(Error::Internal, binding); return -1; }
    expressions::Node node = expressions::node(binding.left);
    if (node.kind != expressions::kind::Function) { reject(Error::Unsupported, node); return -1; }
    if (node.left != -1) { reject(Error::Unsupported, expressions::node(node.left)); return -1; }
    expressions::Node signature = expressions::node(node.right);
    if (signature.kind != expressions::kind::Signature) { reject(Error::Internal, signature); return -1; }
    expressions::Node result = expressions::node(signature.left);
    if (result.kind != expressions::kind::Type || result.value != expressions::type_kind::Int) {
        reject(Error::Unsupported, result);
        return -1;
    }
    int value = compile_expression(signature.right, 0);
    if (!ok()) return -1;
    if (register_types[value] != type_tag::Int) { reject(Error::Type, expressions::node(signature.right)); return -1; }
    instruction(opcode::Return, no_register, value, 0, 0, expressions::node(signature.right));
    return value;
}

void reset() {
    failure = Error::None;
    diagnostic_start = 0; diagnostic_length = 0; diagnostic_line = 1; diagnostic_column = 1;
    code_count = 0; register_count = 0; slot_count = 0; argument_count = 0;
    binding_count = 0;
}

pub int compile() {
    reset();
    int root = functions::parse();
    if (root == -1) {
        functions::Diagnostic error = functions::diagnostic();
        failure = Error::Source;
        diagnostic_start = error.start; diagnostic_length = error.length;
        diagnostic_line = error.line; diagnostic_column = error.column;
        return -1;
    }
    functions::Node root_node = functions::node(root);
    if (root_node.items == -1) { reject(Error::Unsupported, expressions::node(-1)); return -1; }
    functions::Node binding = functions::node(root_node.items);
    if (binding.kind != functions::kind::Binding) { reject(Error::Unsupported, expressions::node(-1)); return -1; }
    if (binding.next != -1) { reject(Error::Unsupported, expressions::node(-1)); return -1; }
    if (binding.name_length != 4 ||
        lexer::source_byte(binding.name_start) != 109 ||
        lexer::source_byte(binding.name_start + 1) != 97 ||
        lexer::source_byte(binding.name_start + 2) != 105 ||
        lexer::source_byte(binding.name_start + 3) != 110) {
        reject(Error::Unsupported, expressions::node(-1));
        return -1;
    }
    return compile_main(binding.expression);
}

pub int code_length() { return code_count; }
pub int instruction_at(int index, int field) {
    if (index < 0 || index >= code_count) return 0;
    if (field == 0) return codes[index];
    if (field == 1) return destinations[index];
    if (field == 2) return operands_a[index];
    if (field == 3) return operands_b[index];
    if (field == 4) return operands_c[index];
    if (field == 5) return instruction_lines[index];
    return instruction_columns[index];
}
pub int slot_length() { return slot_count; }
pub int slot_type_at(int index) {
    if (index < 0 || index >= slot_count) return type_tag::Void;
    return slot_types[index];
}
pub int register_length() { return register_count; }
pub int register_type_at(int index) {
    if (index < 0 || index >= register_count) return type_tag::Void;
    return register_types[index];
}
int argument_length() { return argument_count; }
int argument_at(int index) {
    if (index < 0 || index >= argument_count) return 0;
    return argument_registers[index];
}
int main() { return 0; }
pub Error error() { return failure; }
pub string error_message(Error value) {
    switch (value) {
        case Error::None: return "no compiler error";
        case Error::Source: return "invalid source";
        case Error::Unsupported: return "unsupported form in the executable slice";
        case Error::Name: return "unknown binding";
        case Error::Type: return "type mismatch";
        case Error::Limit: return "compiler limit exceeded";
        default: return "compiler error";
    }
}
pub int error_start() { return diagnostic_start; }
pub int error_length() { return diagnostic_length; }
pub int error_line() { return diagnostic_line; }
pub int error_column() { return diagnostic_column; }
