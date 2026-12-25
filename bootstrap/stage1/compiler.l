// Narrow L-written compiler: provisional syntax to existing 1.11 bytecode.
// Collect file declarations, resolve imports and analyze values before lowering.
module l.compiler.compiler;

import l.compiler.provisional.lexer as lexer;
import l.compiler.provisional.expressions as expressions;
import l.compiler.units as units;
import l.compiler.provisional.headers as headers;
import l.compiler.project as project;
import l.compiler.diagnostics::{Error, reject, reject_at, ok, reset as reset_diagnostics, diagnostic, message as diagnostic_message};
import l.compiler.symbols as symbols;
import l.compiler.values as values;
import l.compiler.scalar as scalar;
import l.compiler.strings as strings;
import l.compiler.intrinsics as intrinsics;
import l.compiler.types as types;
import l.compiler.records as records;
import l.compiler.aliases as aliases;

const int max_functions = units::max_functions;
const int max_instructions = 16384;
const int max_frame_slots = 1024;
const int max_slots = expressions::max_nodes;
const int max_registers = 4096;
const int max_arguments = 2048;
const int no_register = -1;
const int name_buckets = symbols::buckets;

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
    pub const int RecordMake = 26;
    pub const int FieldLoad = 27;
    pub const int FieldStore = 28;
    pub const int ToByte = 29;
    pub const int ToInt = 30;
    pub const int StringLength = 31;
    pub const int StringIndex = 32;
    pub const int HostCall = 37;
    pub const int Spawn = 38;
    pub const int Yield = 39;
    pub const int Join = 40;
}

namespace type_tag {
    pub const int Void = scalar::Void;
    pub const int Int = scalar::Int;
    pub const int Bool = scalar::Bool;
}

pub struct Function {
    int name_length;
    int result;
    int parameters;
    int slots;
    int registers;
    int instructions;
    int arguments;
};

// Arena offsets are absolute here; operands written to bytecode are function-local
// except for callee IDs. Each start table includes the final end offset.
static int code_starts[max_functions + 1];
static int slot_starts[max_functions + 1];
static int register_starts[max_functions + 1];
static int argument_starts[max_functions + 1];
static int function_symbols[max_functions];
// Pending functions hold declaration IDs until signatures have been resolved.
// Afterwards body IDs refer to expressions, or to declarations for externs.
static int function_bodies[max_functions];
static int function_intrinsics[max_functions];
// Host externs are disjoint from intrinsics: a function is a host XOR an
// intrinsic XOR neither, tracked here so compile_intrinsic stays untouched.
static int function_hosts[max_functions];
const int max_hosts = 256;
static int host_count = 0;
static int host_functions[max_hosts];
static byte host_names[lexer::capacity];
static int host_name_offsets[max_hosts];
static int host_name_lengths[max_hosts];
static int host_name_used = 0;
static int function_results[max_functions];
static int parameter_heads[max_functions];
static int parameter_starts[max_functions + 1];
static int parameter_types[expressions::max_nodes];
static int function_count = 0;
static int entry = -1;
static int current_function = 0;
static int current_module = -1;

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
static bool binding_is_var[expressions::max_nodes];
static int binding_heads[name_buckets];
static int binding_buckets[expressions::max_nodes];
static int binding_links[expressions::max_nodes];
static int binding_count = 0;
static int scope_start = 0;
static int breaks[expressions::max_depth];
static int continues[expressions::max_depth];
static int loop_count = 0;

int register(int type, expressions::Node at) {
    if (!ok()) return -1;
    if (register_count == max_registers) {
        reject(Error::Limit, at);
        return -1;
    }
    int id = register_count;
    register_count = register_count + 1;
    register_types[id] = type;
    return id - register_starts[current_function];
}

int value_type(int value) {
    if (value == no_register) return type_tag::Void;
    return register_types[register_starts[current_function] + value];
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
    int id = register(type, at);
    if (instruction(opcode::Constant, id, value, 0, 0, at) == -1) return -1;
    return id;
}

int slot(int type, expressions::Node at) {
    if (!ok()) return -1;
    int local = slot_count - slot_starts[current_function];
    if (slot_count == max_slots || local == max_frame_slots) { reject(Error::Limit, at); return -1; }
    int id = slot_count;
    slot_count = slot_count + 1;
    slot_types[id] = type;
    return local;
}

// Bucket heads and links encode index + 1 so that empty buckets start at zero.
int find_local(expressions::Node at) {
    int bucket = symbols::bucket_at(at.start, at.length);
    for (int index = binding_heads[bucket] - 1; index >= 0; index = binding_links[index] - 1) {
        if (at.length == binding_lengths[index] && symbols::matches(at.start, binding_starts[index], at.length)) return index;
    }
    return -1;
}

// Named annotations use the same lexical precedence as constructor names.
int scoped_annotation(int id) {
    expressions::Node type = expressions::node(id);
    if (type.kind == expressions::kind::Type && type.value == expressions::type_kind::Named) {
        expressions::Node name = expressions::node(type.left);
        if (find_local(name) != -1) { reject(Error::RecordType, name); return type_tag::Void; }
    }
    return types::annotation(id, false);
}

int resolve_call(int id) {
    expressions::Node name = expressions::node(id);
    if (name.kind == expressions::kind::Name && find_local(name) != -1) {
        reject(Error::NotCallable, name);
        return -1;
    }
    int symbol = symbols::resolve(id);
    if (!ok()) return -1;
    if (symbols::kind_at(symbol) != symbols::Function) { reject(Error::NotCallable, name); return -1; }
    return symbols::index_at(symbol);
}

int assignment_binding(int id, expressions::Node name, bool field) {
    int index = find_local(name);
    if (index != -1) {
        if (name.right != -1) { reject(Error::Unsupported, name); return -1; }
        bool record = records::is_record(binding_types[index]);
        if (field && !record) { reject(Error::Unsupported, name); return -1; }
        // Keep scalar assignment rules unchanged; records require an explicit var.
        if (record && !binding_is_var[index]) {
            reject(Error::ReadonlyRecord, name);
            return -1;
        }
        return index;
    }
    if (field) { reject(Error::Unsupported, name); return -1; }
    int symbol = symbols::resolve(id);
    if (!ok()) return -1;
    if (symbols::kind_at(symbol) == symbols::Value) reject(Error::Immutable, name);
    else reject(Error::Unsupported, name);
    return -1;
}

int lower_name(int id, expressions::Node node) {
    int local = find_local(node);
    if (local != -1) {
        if (node.right != -1) { reject(Error::Unsupported, node); return -1; }
        int result = register(binding_types[local], node);
        if (instruction(opcode::Load, result, binding_slots[local], 0, 0, node) == -1) return -1;
        return result;
    }
    int symbol = symbols::resolve(id);
    if (!ok()) return -1;
    if (symbols::kind_at(symbol) != symbols::Value) { reject(Error::Unsupported, node); return -1; }
    int value = symbols::index_at(symbol);
    return constant(values::value_at(value), values::type_at(value), node);
}

void bind_local(expressions::Node at, int variable, int type, bool is_var) {
    if (binding_count == expressions::max_nodes) { reject(Error::Limit, at); return; }
    int bucket = symbols::bucket_at(at.start, at.length);
    binding_buckets[binding_count] = bucket;
    binding_links[binding_count] = binding_heads[bucket];
    binding_heads[bucket] = binding_count + 1;
    binding_starts[binding_count] = at.start;
    binding_lengths[binding_count] = at.length;
    binding_slots[binding_count] = variable;
    binding_types[binding_count] = type;
    binding_is_var[binding_count] = is_var;
    binding_count++;
}

void restore_bindings(int count) {
    while (binding_count > count) {
        binding_count--;
        binding_heads[binding_buckets[binding_count]] = binding_links[binding_count];
    }
}

int compile_call(expressions::Node call, int depth) {
    int callee = resolve_call(call.left);
    if (!ok()) return -1;
    int first_parameter = parameter_starts[callee];
    int arity = parameter_starts[callee + 1] - first_parameter;
    int count = 0;
    for (int id = call.right; id != -1; id = expressions::node(id).next) count++;
    if (count != arity) { reject(Error::Arity, call); return -1; }
    if (count > max_arguments - argument_count) { reject(Error::Limit, call); return -1; }

    // Reserve a contiguous vector before nested calls append their own arguments.
    int start = argument_count;
    argument_count = argument_count + count;
    int id = call.right;
    for (int index = 0; index < count; index++) {
        int value = compile_expression(id, depth + 1);
        if (!ok()) return -1;
        expressions::Node argument = expressions::node(id);
        if (value_type(value) != parameter_types[first_parameter + index]) {
            reject(Error::Type, argument);
            return -1;
        }
        argument_registers[start + index] = value;
        id = argument.next;
    }
    int type = function_results[callee];
    int result = no_register;
    if (type != type_tag::Void) result = register(type, call);
    if (instruction(opcode::Call, result, callee, start - argument_starts[current_function], count, call) == -1) return -1;
    return result;
}

int compile_spawn(expressions::Node call, int depth) {
    int callee = resolve_call(call.left);
    if (!ok()) return -1;
    if (function_hosts[callee] != -1 || function_intrinsics[callee] != 0) {
        reject(Error::TaskExternSpawn, expressions::node(call.left));
        return -1;
    }
    int first_parameter = parameter_starts[callee];
    int arity = parameter_starts[callee + 1] - first_parameter;
    int count = 0;
    for (int id = call.right; id != -1; id = expressions::node(id).next) count++;
    if (count != arity) { reject(Error::Arity, call); return -1; }
    if (count > max_arguments - argument_count) { reject(Error::Limit, call); return -1; }

    // Reserve a contiguous vector before nested calls append their own arguments.
    int start = argument_count;
    argument_count = argument_count + count;
    int id = call.right;
    for (int index = 0; index < count; index++) {
        int value = compile_expression(id, depth + 1);
        if (!ok()) return -1;
        expressions::Node argument = expressions::node(id);
        if (value_type(value) != parameter_types[first_parameter + index]) {
            reject(Error::Type, argument);
            return -1;
        }
        argument_registers[start + index] = value;
        id = argument.next;
    }
    int result = register(type_tag::Int, call);
    if (instruction(opcode::Spawn, result, callee, start - argument_starts[current_function], count, call) == -1) return -1;
    return result;
}

int compile_join(expressions::Node call, int depth) {
    int callee = resolve_call(call.left);
    if (!ok()) return -1;
    if (function_hosts[callee] != -1 || function_intrinsics[callee] != 0) {
        reject(Error::TaskExternJoin, expressions::node(call.left));
        return -1;
    }
    if (call.right == -1) { reject(Error::Arity, call); return -1; }
    expressions::Node argument = expressions::node(call.right);
    if (argument.next != -1) { reject(Error::Arity, call); return -1; }
    int task = compile_expression(call.right, depth + 1);
    if (!ok()) return -1;
    if (value_type(task) != type_tag::Int) { reject(Error::Type, argument); return -1; }
    int type = function_results[callee];
    int result = no_register;
    if (type != type_tag::Void) result = register(type, call);
    if (instruction(opcode::Join, result, task, callee, 0, call) == -1) return -1;
    return result;
}

int compile_record(expressions::Node node, int depth) {
    expressions::Node name = expressions::node(node.left);
    if (name.kind == expressions::kind::Name && find_local(name) != -1) {
        reject(Error::RecordType, name);
        return -1;
    }
    int type = types::named(node.left);
    if (!ok()) return -1;
    int count = records::field_count(type);
    if (count > max_arguments - argument_count) { reject(Error::Limit, node); return -1; }
    int start = argument_count;
    argument_count = argument_count + count;
    for (int i = 0; i < count; i++) argument_registers[start + i] = no_register;

    // Evaluate in source order but fill the VM argument vector in layout order.
    for (int id = node.right; id != -1; id = expressions::node(id).next) {
        expressions::Node initializer = expressions::node(id);
        expressions::Node field = expressions::node(initializer.left);
        int index = records::find_field(type, field);
        if (!ok()) return -1;
        if (argument_registers[start + index] != no_register) { reject(Error::Duplicate, field); return -1; }
        int value = compile_expression(initializer.right, depth + 1);
        if (!ok()) return -1;
        if (value_type(value) != records::field_type(type, index)) { reject(Error::Type, field); return -1; }
        argument_registers[start + index] = value;
    }
    for (int i = 0; i < count; i++) {
        if (argument_registers[start + i] == no_register) { reject(Error::MissingField, name); return -1; }
    }
    int result = register(type, node);
    if (instruction(opcode::RecordMake, result, start - argument_starts[current_function], count, 0, node) == -1) return -1;
    return result;
}

int compile_expression(int id, int depth) {
    if (!ok()) return -1;
    expressions::Node node = expressions::node(id);
    if (node.kind == expressions::kind::Invalid) { reject(Error::Internal, node); return -1; }
    if (depth == expressions::max_depth) { reject(Error::Limit, node); return -1; }
    if (node.kind == expressions::kind::Integer) {
        // The lexer stores decimal magnitudes as negative ints.
        if (node.value == -2147483648) { reject(Error::Type, node); return -1; }
        return constant(0 - node.value, type_tag::Int, node);
    }
    if (node.kind == expressions::kind::Bool) return constant(node.value, type_tag::Bool, node);
    if (node.kind == expressions::kind::Text) return constant(strings::literal(id), scalar::String, node);
    if (node.kind == expressions::kind::Name) return lower_name(id, node);
    if (node.kind == expressions::kind::Spawn) return compile_spawn(node, depth);
    if (node.kind == expressions::kind::Join) return compile_join(node, depth);
    if (node.kind == expressions::kind::Call) return compile_call(node, depth);
    if (node.kind == expressions::kind::NamedRecord) return compile_record(node, depth);
    if (node.kind == expressions::kind::Field || node.kind == expressions::kind::Index) {
        int receiver = compile_expression(node.left, depth + 1);
        if (!ok()) return -1;
        int type = value_type(receiver);
        if (node.kind == expressions::kind::Field && records::is_record(type)) {
            int index = records::find_field(type, node);
            if (!ok()) return -1;
            int result = register(records::field_type(type, index), node);
            if (instruction(opcode::FieldLoad, result, receiver, index, 0, node) == -1) return -1;
            return result;
        }
        if (type != scalar::String) { reject(Error::Type, node); return -1; }
        if (node.kind == expressions::kind::Field) {
            if (!strings::check_property(node)) return -1;
            int result = register(type_tag::Int, node);
            if (instruction(opcode::StringLength, result, receiver, 0, 0, node) == -1) return -1;
            return result;
        }
        int index = compile_expression(node.right, depth + 1);
        if (!ok()) return -1;
        if (value_type(index) != type_tag::Int) { reject(Error::Type, node); return -1; }
        int result = register(scalar::Byte, node);
        if (instruction(opcode::StringIndex, result, receiver, index, 0, node) == -1) return -1;
        return result;
    }
    if (node.kind == expressions::kind::Convert) {
        int value = compile_expression(node.left, depth + 1);
        if (!ok()) return -1;
        int type = scalar::conversion(node.op, value_type(value));
        if (type == type_tag::Void) { reject(Error::Type, node); return -1; }
        int code = opcode::ToInt;
        if (type == scalar::Byte) code = opcode::ToByte;
        int result = register(type, node);
        if (instruction(code, result, value, 0, 0, node) == -1) return -1;
        return result;
    }
    if (node.kind == expressions::kind::Unary) {
        int type = type_tag::Int;
        int code = opcode::Neg;
        if (node.op == expressions::op::Bang) { type = type_tag::Bool; code = opcode::Not; }
        else if (node.op != expressions::op::Minus && node.op != expressions::op::Plus) {
            reject(Error::Unsupported, node);
            return -1;
        }
        if (scalar::min_literal(node)) return constant(-2147483648, type_tag::Int, node);
        int value = compile_expression(node.left, depth + 1);
        if (!ok()) return -1;
        if (scalar::unary(node.op, value_type(value)) != type) { reject(Error::Type, node); return -1; }
        if (node.op == expressions::op::Plus) return value;
        int result = register(type, node);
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
        int type = scalar::binary(op, value_type(left), value_type(right));
        if (type == type_tag::Void) {
            reject(Error::Type, node);
            return -1;
        }
        int result = register(type, node);
        if (!ok()) return -1;
        instruction(code, result, left, right, 0, node);
        return result;
    }
    if (node.kind == expressions::kind::Assign) {
        expressions::Node target = expressions::node(node.left);
        bool is_field = target.kind == expressions::kind::Field;
        int receiver = node.left;
        expressions::Node name = target;
        if (is_field) {
            receiver = target.left;
            name = expressions::node(receiver);
        }
        if (name.kind != expressions::kind::Name) { reject(Error::Unsupported, node); return -1; }
        int index = assignment_binding(receiver, name, is_field);
        if (!ok()) return -1;
        int type = binding_types[index];
        int field = -1;
        if (is_field) {
            field = records::find_field(type, target);
            if (!ok()) return -1;
            type = records::field_type(type, field);
        }
        int value = compile_expression(node.right, depth + 1);
        if (!ok()) return -1;
        if (value_type(value) != type) { reject(Error::Type, node); return -1; }
        if (is_field) instruction(opcode::FieldStore, binding_slots[index], value, field, 0, node);
        else instruction(opcode::Store, binding_slots[index], value, 0, 0, node);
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
            int declared = value_type(value);
            if (declared == type_tag::Void) {
                if (binding.right != -1 || binding.length != 1 || lexer::source_byte(binding.start) != 95) {
                    reject(Error::VoidBinding, binding);
                    return -1;
                }
                initial = binding.next;
                continue;
            }
            if (binding.right != -1) declared = scoped_annotation(binding.right);
            if (!ok()) return -1;
            if (declared != value_type(value)) { reject(Error::Type, binding); return -1; }
            int variable = slot(declared, binding);
            if (!ok()) return -1;
            instruction(opcode::Store, variable, value, 0, 0, binding);
            bind_local(binding, variable, declared, false);
            if (!ok()) return -1;
            initial = binding.next;
        }
        int result = compile_expression(node.right, depth + 1);
        restore_bindings(saved);
        return result;
    }
    if (node.kind == expressions::kind::If) {
        int condition = compile_expression(node.left, depth + 1);
        if (!ok()) return -1;
        if (value_type(condition) != type_tag::Bool) { reject(Error::Type, node); return -1; }
        expressions::Node branches = expressions::node(node.right);
        int base = code_starts[current_function];
        int branch = instruction(opcode::Branch, no_register, condition, 0, 0, node);
        if (!ok()) return -1;
        operands_b[branch] = code_count - base;
        int yes = compile_expression(branches.left, depth + 1);
        if (!ok()) return -1;
        int type = value_type(yes);
        int temporary = -1;
        if (type != type_tag::Void) {
            temporary = slot(type, node);
            instruction(opcode::Store, temporary, yes, 0, 0, node);
        }
        if (!ok()) return -1;
        int jump = instruction(opcode::Jump, no_register, 0, 0, 0, node);
        if (!ok()) return -1;
        operands_c[branch] = code_count - base;
        int no = compile_expression(branches.right, depth + 1);
        if (!ok()) return -1;
        if (value_type(no) != type) { reject(Error::Type, node); return -1; }
        if (type != type_tag::Void) instruction(opcode::Store, temporary, no, 0, 0, node);
        if (!ok()) return -1;
        operands_a[jump] = code_count - base;
        if (type == type_tag::Void) return no_register;
        int result = register(type, node);
        if (!ok()) return -1;
        instruction(opcode::Load, result, temporary, 0, 0, node);
        return result;
    }
    reject(Error::Unsupported, node);
    return -1;
}

void end_loop(int level, int step) {
    for (int head = breaks[level]; head != -1;) {
        int next = operands_a[head];
        operands_a[head] = code_count - code_starts[current_function];
        head = next;
    }
    for (int head = continues[level]; head != -1;) {
        int next = operands_a[head];
        operands_a[head] = step;
        head = next;
    }
    loop_count--;
}

bool scoped_statement(int id, int depth) {
    int saved = binding_count;
    int start = scope_start;
    scope_start = saved;
    bool falls = compile_statement(id, depth);
    restore_bindings(saved);
    scope_start = start;
    return falls;
}

// Check dead tails as ordinary source, then discard their tentative IR and
// pending loop jumps. The verifier must not see unreachable SSA definitions.
void check_dead_tail(int item, int depth) {
    int saved_code = code_count;
    int saved_registers = register_count;
    int saved_slots = slot_count;
    int saved_arguments = argument_count;
    int level = loop_count - 1;
    int saved_break = -1;
    int saved_continue = -1;
    if (level >= 0) { saved_break = breaks[level]; saved_continue = continues[level]; }
    for (int id = item; id != -1 && ok(); id = expressions::node(id).next) compile_statement(id, depth);
    if (level >= 0) { breaks[level] = saved_break; continues[level] = saved_continue; }
    code_count = saved_code;
    register_count = saved_registers;
    slot_count = saved_slots;
    argument_count = saved_arguments;
}

bool compile_while(expressions::Node node, int depth) {
    int start = (code_count - code_starts[current_function]);
    int condition = compile_expression(node.left, depth + 1);
    if (!ok()) return false;
    if (value_type(condition) != type_tag::Bool) { reject(Error::Type, expressions::node(node.left)); return false; }
    int branch = instruction(opcode::Branch, no_register, condition, (code_count - code_starts[current_function]) + 1, 0, node);
    if (!ok()) return false;
    int level = loop_count++;
    breaks[level] = -1;
    continues[level] = -1;
    bool falls = scoped_statement(node.right, depth + 1);
    if (falls) instruction(opcode::Jump, no_register, start, 0, 0, node);
    end_loop(level, start);
    operands_c[branch] = (code_count - code_starts[current_function]);
    return true;
}

bool compile_range(expressions::Node node, int depth) {
    expressions::Node bounds = expressions::node(node.left);
    int lower = compile_expression(bounds.left, depth + 1);
    if (!ok()) return false;
    if (value_type(lower) != type_tag::Int) { reject(Error::Type, expressions::node(bounds.left)); return false; }
    int upper = compile_expression(bounds.right, depth + 1);
    if (!ok()) return false;
    if (value_type(upper) != type_tag::Int) { reject(Error::Type, expressions::node(bounds.right)); return false; }
    int saved = binding_count;
    int index = slot(type_tag::Int, bounds);
    if (!ok()) return false;
    instruction(opcode::Store, index, lower, 0, 0, bounds);
    bind_local(bounds, index, type_tag::Int, false);

    int start = (code_count - code_starts[current_function]);
    int current = register(type_tag::Int, bounds);
    instruction(opcode::Load, current, index, 0, 0, bounds);
    // The upper bound is expressed by a dominating, unchanged SSA register.
    int condition = register(type_tag::Bool, node);
    instruction(opcode::Less, condition, current, upper, 0, node);
    int branch = instruction(opcode::Branch, no_register, condition, (code_count - code_starts[current_function]) + 1, 0, node);
    if (!ok()) { restore_bindings(saved); return false; }

    int level = loop_count++;
    breaks[level] = -1;
    continues[level] = -1;
    bool falls = scoped_statement(node.right, depth + 1);
    int step = (code_count - code_starts[current_function]);
    if (ok() && (falls || continues[level] != -1)) {
        int value = register(type_tag::Int, bounds);
        instruction(opcode::Load, value, index, 0, 0, bounds);
        int one = constant(1, type_tag::Int, bounds);
        int incremented = register(type_tag::Int, bounds);
        instruction(opcode::Add, incremented, value, one, 0, bounds);
        instruction(opcode::Store, index, incremented, 0, 0, bounds);
        instruction(opcode::Jump, no_register, start, 0, 0, node);
    }
    end_loop(level, step);
    operands_c[branch] = (code_count - code_starts[current_function]);
    restore_bindings(saved);
    return true;
}

bool compile_statement(int id, int depth) {
    if (!ok()) return false;
    expressions::Node node = expressions::node(id);
    if (depth >= expressions::max_depth) { reject(Error::Limit, node); return false; }
    if (node.kind == expressions::kind::Block) {
        int saved = binding_count;
        int start = scope_start;
        scope_start = saved;
        bool falls = true;
        for (int item = node.left; item != -1 && ok(); item = expressions::node(item).next) {
            if (!falls) { check_dead_tail(item, depth + 1); break; }
            falls = compile_statement(item, depth + 1);
        }
        restore_bindings(saved);
        scope_start = start;
        return falls;
    }
    if (node.kind == expressions::kind::Variable) {
        expressions::Node binding = expressions::node(node.left);
        int value = compile_expression(binding.left, depth + 1);
        if (!ok()) return false;
        int type = value_type(value);
        if (binding.right != -1 && scoped_annotation(binding.right) != type) {
            reject(Error::Type, binding);
            return false;
        }
        if (!ok()) return false;
        if (type == type_tag::Void) { reject(Error::Type, binding); return false; }
        if (find_local(binding) >= scope_start) { reject(Error::Duplicate, binding); return false; }
        int variable = slot(type, binding);
        if (!ok()) return false;
        instruction(opcode::Store, variable, value, 0, 0, binding);
        bind_local(binding, variable, type, true);
        return true;
    }
    if (node.kind == expressions::kind::Statement) {
        if (node.left != -1) compile_expression(node.left, depth + 1);
        return true;
    }
    if (node.kind == expressions::kind::Return) {
        int value = no_register;
        if (node.left != -1) value = compile_expression(node.left, depth + 1);
        if (!ok()) return false;
        int type = function_results[current_function];
        if (value_type(value) != type || (type == type_tag::Void && node.left != -1)) {
            reject(Error::Type, node);
            return false;
        }
        instruction(opcode::Return, no_register, value, 0, 0, node);
        return false;
    }
    if (node.kind == expressions::kind::Guard) {
        int condition = compile_expression(node.left, depth + 1);
        if (!ok()) return false;
        if (value_type(condition) != type_tag::Bool) { reject(Error::Type, expressions::node(node.left)); return false; }
        int branch = instruction(opcode::Branch, no_register, condition, (code_count - code_starts[current_function]) + 1, 0, node);
        if (!ok()) return false;
        expressions::Node arms = expressions::node(node.right);
        bool yes = scoped_statement(arms.left, depth + 1);
        int jump = -1;
        if (yes && arms.right != -1) jump = instruction(opcode::Jump, no_register, 0, 0, 0, node);
        operands_c[branch] = (code_count - code_starts[current_function]);
        if (arms.right == -1) return true;
        bool no = scoped_statement(arms.right, depth + 1);
        if (jump != -1) operands_a[jump] = (code_count - code_starts[current_function]);
        return yes || no;
    }
    if (node.kind == expressions::kind::While) return compile_while(node, depth);
    if (node.kind == expressions::kind::Range) return compile_range(node, depth);
    if (node.kind == expressions::kind::Yield) {
        instruction(opcode::Yield, no_register, no_register, no_register, no_register, node);
        return true;
    }
    if (node.kind == expressions::kind::Break || node.kind == expressions::kind::Continue) {
        if (loop_count == 0) { reject(Error::LoopControl, node); return false; }
        int level = loop_count - 1;
        if (node.kind == expressions::kind::Break) {
            breaks[level] = instruction(opcode::Jump, no_register, breaks[level], 0, 0, node);
        } else {
            continues[level] = instruction(opcode::Jump, no_register, continues[level], 0, 0, node);
        }
        return false;
    }
    reject(Error::Internal, node);
    return false;
}

void check_annotation(int id, int result, int start, int end) {
    expressions::Node annotation = expressions::node(id);
    if (annotation.kind != expressions::kind::Type || annotation.value != expressions::type_kind::Function) {
        reject(Error::Unsupported, annotation);
        return;
    }
    int item = annotation.left;
    for (int index = start; index < end; index++) {
        if (item == -1) { reject(Error::Type, annotation); return; }
        if (types::annotation(item, false) != parameter_types[index]) { reject(Error::Type, expressions::node(item)); return; }
        item = expressions::node(item).next;
    }
    if (item != -1) { reject(Error::Type, annotation); return; }
    if (types::annotation(annotation.right, true) != result) reject(Error::Type, expressions::node(annotation.right));
}

expressions::Node declaration_name(units::Node declaration) {
    return expressions::Node{expressions::kind::Name, expressions::op::None, declaration.name_start,
        declaration.name_length, declaration.line, declaration.column, 0, 0, -1, -1, -1};
}

// Linked host name: package :: module :: name, as Stage 0 emits (lir.c
// linked_name) and embedders bind. The tag-2 transport carries source only
// (project.l/compile_project.mjs are outside this change), so the package
// qualifier is approximated in project mode: "stdlib" for std.* modules,
// otherwise the first module component. That matches Stage 0 whenever the
// manifest package equals that component (the current fixtures) and for
// std.*, and diverges otherwise pending a tag-2 package extension. The
// single-file driver has no package at all and emits the module-qualified
// name only; such hosts bind only against embedders using that name. Byte
// appends are inlined: this program is itself near the 256-function cap.
void retain_host_name(units::Node declaration, int module_path, expressions::Node name) {
    int offset = host_name_used;
    if (current_module >= 0) {
        headers::Node head = headers::node(module_path);
        bool std = head.length == 3 && lexer::source_byte(head.start) == 115 &&
            lexer::source_byte(head.start + 1) == 116 && lexer::source_byte(head.start + 2) == 100;
        if (std) {
            for (int i = 0; i < 6 && ok(); i++) {
                if (host_name_used == lexer::capacity) { reject(Error::Limit, name); break; }
                host_names[host_name_used++] = byte(int("stdlib"[i]));
            }
        } else {
            for (int i = 0; i < head.length && ok(); i++) {
                if (host_name_used == lexer::capacity) { reject(Error::Limit, name); break; }
                host_names[host_name_used++] = byte(lexer::source_byte(head.start + i));
            }
        }
        if (!ok()) return;
        if (lexer::capacity - host_name_used < 2) { reject(Error::Limit, name); return; }
        host_names[host_name_used++] = byte(58);
        host_names[host_name_used++] = byte(58);
    }
    for (int part = module_path; part != -1 && ok(); part = headers::node(part).next) {
        headers::Node component = headers::node(part);
        for (int i = 0; i < component.length && ok(); i++) {
            if (host_name_used == lexer::capacity) { reject(Error::Limit, name); break; }
            host_names[host_name_used++] = byte(lexer::source_byte(component.start + i));
        }
        if (ok() && component.next != -1) {
            if (lexer::capacity - host_name_used < 2) { reject(Error::Limit, name); return; }
            host_names[host_name_used++] = byte(58);
            host_names[host_name_used++] = byte(58);
        }
    }
    if (!ok()) return;
    if (lexer::capacity - host_name_used < 2) { reject(Error::Limit, name); return; }
    host_names[host_name_used++] = byte(58);
    host_names[host_name_used++] = byte(58);
    for (int i = 0; i < declaration.name_length && ok(); i++) {
        if (host_name_used == lexer::capacity) { reject(Error::Limit, name); break; }
        host_names[host_name_used++] = byte(lexer::source_byte(declaration.name_start + i));
    }
    if (!ok()) return;
    int length = host_name_used - offset;
    for (int host = 0; host < host_count; host++) {
        if (host_name_lengths[host] != length) continue;
        int i = 0;
        while (i < length && int(host_names[host_name_offsets[host] + i]) == int(host_names[offset + i])) i++;
        if (i == length) { reject(Error::Duplicate, name); return; }
    }
    host_name_offsets[host_count] = offset;
    host_name_lengths[host_count] = length;
}

void resolve_extern(int function, units::Node declaration, bool standard_io, int module_path) {
    expressions::Node name = declaration_name(declaration);
    intrinsics::Classification classification = intrinsics::classify(declaration, standard_io);
    if (classification.kind == intrinsics::Invalid) {
        reject(Error::Intrinsic, name);
        return;
    }
    if (classification.kind == intrinsics::Intrinsic) {
        intrinsics::Signature signature = intrinsics::signature(declaration);
        int end = parameter_starts[function];
        if (signature.parameter != type_tag::Void) {
            if (end == expressions::max_nodes) { reject(Error::Limit, name); return; }
            parameter_types[end++] = signature.parameter;
        }
        function_results[function] = signature.result;
        function_intrinsics[function] = signature.opcode;
        function_hosts[function] = -1;
        parameter_starts[function + 1] = end;
        return;
    }
    if (host_count == max_hosts) { reject(Error::Limit, name); return; }
    int result = types::annotation(declaration.expression, true);
    types::check_public(result, true, declaration.expression);
    if (!ok()) return;
    int start = parameter_starts[function];
    int end = start;
    int count = 0;
    for (int entry = declaration.parameters; entry != -1;) {
        units::Parameter parameter = units::parameter_at(entry);
        int node_id = parameter.type;
        entry = parameter.next;
        if (end - start == max_frame_slots) { reject(Error::Limit, expressions::node(node_id)); return; }
        int type = types::annotation(node_id, false);
        types::check_public(type, true, node_id);
        if (!ok()) return;
        if (end == expressions::max_nodes) { reject(Error::Limit, expressions::node(node_id)); return; }
        parameter_types[end++] = type;
        count++;
    }
    if (count != declaration.arity) { reject(Error::Internal, name); return; }
    retain_host_name(declaration, module_path, name);
    if (!ok()) return;
    function_hosts[function] = host_count;
    host_functions[host_count++] = function;
    function_results[function] = result;
    function_intrinsics[function] = 0;
    parameter_starts[function + 1] = end;
}

void declare_function(int id, expressions::Node name, bool exported) {
    if (function_count == max_functions) { reject(Error::Limit, name); return; }
    int symbol = symbols::declare(name, symbols::Function, function_count, exported);
    if (!ok()) return;
    function_symbols[function_count] = symbol;
    function_bodies[function_count++] = id;
}

void collect_declaration(int id) {
    units::Node declaration = units::node(id);
    if (declaration.kind == units::Extern) {
        declare_function(id, declaration_name(declaration), declaration.exported);
        return;
    }
    if (declaration.kind == units::Type) {
        expressions::Node target = expressions::node(declaration.expression);
        if (target.value == expressions::type_kind::Record) {
            records::declare(declaration_name(declaration), declaration.expression, declaration.exported);
        } else aliases::declare(declaration_name(declaration), declaration.expression, declaration.exported);
        return;
    }
    expressions::Node binding = expressions::node(declaration.expression);
    if (expressions::node(binding.left).kind == expressions::kind::Function) {
        declare_function(id, binding, declaration.exported);
    } else values::declare(binding, declaration.exported);
}

void resolve_signature(int id, bool standard_io, int module_path) {
    units::Node declaration = units::node(function_bodies[id]);
    if (declaration.kind == units::Extern) {
        resolve_extern(id, declaration, standard_io, module_path);
        return;
    }
    expressions::Node binding = expressions::node(declaration.expression);
    expressions::Node function = expressions::node(binding.left);
    expressions::Node signature = expressions::node(function.right);
    int result = types::annotation(signature.left, true);
    types::check_public(result, declaration.exported, signature.left);
    if (!ok()) return;

    int start = parameter_starts[id];
    int end = start;
    int parameter_id = function.left;
    while (parameter_id != -1) {
        expressions::Node parameter = expressions::node(parameter_id);
        if (end - start == max_frame_slots) { reject(Error::Limit, parameter); return; }
        int type = scoped_annotation(parameter.left);
        types::check_public(type, declaration.exported, parameter.left);
        if (!ok()) return;
        if (end == expressions::max_nodes) { reject(Error::Limit, parameter); return; }
        parameter_types[end++] = type;
        // Earlier parameters are in scope for later annotations, but do not
        // allocate slots until body lowering.
        bind_local(parameter, no_register, type, false);
        if (!ok()) return;
        parameter_id = parameter.next;
    }
    if (binding.right != -1) {
        check_annotation(binding.right, result, start, end);
        if (!ok()) return;
    }
    if (current_module <= 0 && binding.length == 4 &&
        lexer::source_byte(binding.start) == 109 && lexer::source_byte(binding.start + 1) == 97 &&
        lexer::source_byte(binding.start + 2) == 105 && lexer::source_byte(binding.start + 3) == 110) {
        if (!declaration.exported || end != start || result != type_tag::Int) {
            reject(Error::Entry, binding);
            return;
        }
        entry = id;
    }
    function_results[id] = result;
    function_intrinsics[id] = 0;
    function_hosts[id] = -1;
    function_bodies[id] = signature.right;
    parameter_heads[id] = function.left;
    parameter_starts[id + 1] = end;
}

void compile_intrinsic(int function) {
    expressions::Node at = declaration_name(units::node(function_bodies[function]));
    int op = function_intrinsics[function];
    if (op == intrinsics::ReadByte) {
        int value = register(type_tag::Int, at);
        instruction(op, value, 0, 0, 0, at);
        instruction(opcode::Return, no_register, value, 0, 0, at);
        return;
    }
    int type = parameter_types[parameter_starts[function]];
    int parameter = slot(type, at);
    int value = register(type, at);
    instruction(opcode::Load, value, parameter, 0, 0, at);
    instruction(op, no_register, value, 0, 0, at);
    instruction(opcode::Return, no_register, no_register, 0, 0, at);
}

// Mirror of the Stage 0 host wrapper (lir.c): load each parameter slot to a
// fresh register, build one contiguous argument vector, host-call, return.
// A void result leaves the host-call destination as L_NONE (no_register).
void compile_host(int function) {
    expressions::Node at = declaration_name(units::node(function_bodies[function]));
    int first = parameter_starts[function];
    int arity = parameter_starts[function + 1] - first;
    if (arity > max_arguments - argument_count) { reject(Error::Limit, at); return; }
    int start = argument_count;
    argument_count = argument_count + arity;
    for (int index = 0; index < arity; index++) {
        int type = parameter_types[first + index];
        int variable = slot(type, at);
        if (!ok()) return;
        int value = register(type, at);
        if (!ok()) return;
        instruction(opcode::Load, value, variable, 0, 0, at);
        if (!ok()) return;
        argument_registers[start + index] = value;
    }
    int result = no_register;
    if (function_results[function] != type_tag::Void) {
        result = register(function_results[function], at);
        if (!ok()) return;
    }
    instruction(opcode::HostCall, result, function_hosts[function],
        start - argument_starts[current_function], arity, at);
    if (!ok()) return;
    instruction(opcode::Return, no_register, result, 0, 0, at);
}

void compile_body(int function) {
    current_function = function;
    restore_bindings(0);
    code_starts[function] = code_count;
    slot_starts[function] = slot_count;
    register_starts[function] = register_count;
    argument_starts[function] = argument_count;

    if (function_intrinsics[function] != 0) {
        compile_intrinsic(function);
        return;
    }
    if (function_hosts[function] != -1) {
        compile_host(function);
        return;
    }
    int parameter = parameter_heads[function];
    int first = parameter_starts[function];
    for (int index = first; index < parameter_starts[function + 1]; index++) {
        expressions::Node name = expressions::node(parameter);
        if (find_local(name) != -1) { reject(Error::Duplicate, name); return; }
        int type = parameter_types[index];
        int variable = slot(type, name);
        if (!ok()) return;
        bind_local(name, variable, type, false);
        if (!ok()) return;
        parameter = name.next;
    }
    int body = function_bodies[function];
    expressions::Node at = expressions::node(body);
    if (at.kind == expressions::kind::Block) {
        bool falls = compile_statement(body, 0);
        if (!ok() || !falls) return;
        if (function_results[function] != type_tag::Void) reject(Error::MissingReturn, at);
        else instruction(opcode::Return, no_register, no_register, 0, 0, at);
        return;
    }
    int value = compile_expression(body, 0);
    if (!ok()) return;
    if (value_type(value) != function_results[function]) { reject(Error::Type, at); return; }
    instruction(opcode::Return, no_register, value, 0, 0, at);
}

void reset() {
    reset_diagnostics();
    code_count = 0; register_count = 0; slot_count = 0; argument_count = 0;
    function_count = 0; parameter_starts[0] = 0; entry = -1;
    host_count = 0; host_name_used = 0;
    for (int function = 0; function < max_functions; function++) function_hosts[function] = -1;
    current_module = -1;
    loop_count = 0;
    scope_start = 0;
    symbols::reset();
    values::reset();
    strings::reset();
    records::reset();
    aliases::reset();
    restore_bindings(0);
}

void compile_file() {
    int first = function_count;
    symbols::begin_file(current_module);
    values::begin_file();
    int root = headers::parse_prefix();
    if (root == -1) {
        headers::Diagnostic error = headers::diagnostic();
        reject_at(Error::Source, error.start, error.length, error.line, error.column);
        return;
    }
    headers::Node header = headers::node(root);
    if (current_module < 0 && header.items != -1) {
        headers::Node item = headers::node(header.items);
        reject_at(Error::Unsupported, item.start, item.length, item.line, item.column);
        return;
    }
    int count = units::parse();
    if (!ok()) return;
    records::begin_file(header.path);
    aliases::begin_file();
    bool standard_io = current_module >= 0 && intrinsics::standard_module(header.path);
    for (int item = 0; item < count; item++) {
        collect_declaration(item);
        if (!ok()) return;
    }
    if (current_module >= 0) symbols::bind_imports(header.items);
    if (!ok()) return;
    aliases::resolve_file();
    if (!ok()) return;
    records::resolve_file();
    if (!ok()) return;
    restore_bindings(0);
    for (int function = first; function < function_count; function++) {
        resolve_signature(function, standard_io, header.path);
        restore_bindings(0);
        if (!ok()) return;
    }
    if (current_module <= 0 && entry == -1) {
        reject_at(Error::Entry, header.start, header.length, header.line, header.column);
        return;
    }
    strings::collect();
    if (!ok()) return;
    values::analyze();
    if (!ok()) return;
    for (int function = first; function < function_count; function++) {
        compile_body(function);
        if (!ok()) return;
    }
}

int finish() {
    if (!ok()) return -1;
    code_starts[function_count] = code_count;
    slot_starts[function_count] = slot_count;
    register_starts[function_count] = register_count;
    argument_starts[function_count] = argument_count;
    return entry;
}

// Returns the entry function index, or -1 on failure.
pub int compile() {
    reset();
    compile_file();
    return finish();
}

// The graph has already been checked; dependencies precede their importers.
pub int compile_project(int modules) {
    reset();
    for (int index = 0; index < modules; index++) {
        current_module = project::module_at(index);
        if (!project::load(current_module)) { reject_at(Error::Source, 0, 0, 1, 1); return -1; }
        compile_file();
        if (!ok()) return -1;
    }
    return finish();
}

pub int function_length() {
    if (!ok()) return 0;
    return function_count;
}
pub Function function_at(int function) {
    if (!ok() || function < 0 || function >= function_count) return Function{0, type_tag::Void, 0, 0, 0, 0, 0};
    int next = function + 1;
    int symbol = function_symbols[function];
    return Function{symbols::name_length(symbol), function_results[function],
        parameter_starts[next] - parameter_starts[function], slot_starts[next] - slot_starts[function],
        register_starts[next] - register_starts[function], code_starts[next] - code_starts[function],
        argument_starts[next] - argument_starts[function]};
}
pub int function_name_byte(int function, int index) {
    if (!ok() || function < 0 || function >= function_count || index < 0) return -1;
    int symbol = function_symbols[function];
    if (index >= symbols::name_length(symbol)) return -1;
    return symbols::name_byte(symbol, index);
}
pub int instruction_at(int function, int index, int field) {
    if (!ok() || function < 0 || function >= function_count || index < 0 || index >= code_starts[function + 1] - code_starts[function]) return 0;
    index = index + code_starts[function];
    if (field == 0) return codes[index];
    if (field == 1) return destinations[index];
    if (field == 2) return operands_a[index];
    if (field == 3) return operands_b[index];
    if (field == 4) return operands_c[index];
    if (field == 5) return instruction_lines[index];
    return instruction_columns[index];
}
pub int slot_type_at(int function, int index) {
    if (!ok() || function < 0 || function >= function_count || index < 0 || index >= slot_starts[function + 1] - slot_starts[function]) return type_tag::Void;
    return slot_types[slot_starts[function] + index];
}
pub int register_type_at(int function, int index) {
    if (!ok() || function < 0 || function >= function_count || index < 0 || index >= register_starts[function + 1] - register_starts[function]) return type_tag::Void;
    return register_types[register_starts[function] + index];
}
pub int argument_at(int function, int index) {
    if (!ok() || function < 0 || function >= function_count || index < 0 || index >= argument_starts[function + 1] - argument_starts[function]) return 0;
    return argument_registers[argument_starts[function] + index];
}
pub int host_length() {
    if (!ok()) return 0;
    return host_count;
}
// Multiplexed like instruction_at: field 0 name length, 1 result type,
// 2 parameter count, 3 name byte at index, 4 parameter type at index.
pub int host_at(int host, int index, int field) {
    if (!ok() || host < 0 || host >= host_count) return 0;
    int function = host_functions[host];
    if (field == 0) return host_name_lengths[host];
    if (field == 1) return function_results[function];
    if (field == 2) return parameter_starts[function + 1] - parameter_starts[function];
    if (field == 3) {
        if (index < 0 || index >= host_name_lengths[host]) return -1;
        return int(host_names[host_name_offsets[host] + index]);
    }
    if (index < 0 || index >= parameter_starts[function + 1] - parameter_starts[function]) return type_tag::Void;
    return parameter_types[parameter_starts[function] + index];
}
int main() { return 0; }
pub Error error() { return diagnostic().kind; }
pub string error_message(Error value) { return diagnostic_message(value); }
pub int error_line() { return diagnostic().line; }
pub int error_column() { return diagnostic().column; }
pub int error_module() { return current_module; }
