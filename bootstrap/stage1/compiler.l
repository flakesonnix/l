// Narrow L-written compiler: provisional syntax to existing 1.9 bytecode.
// Collect file-level signatures before lowering primitive function bodies.
module l.compiler.compiler;

import l.compiler.lexer as lexer;
import l.compiler.expressions as expressions;
import l.compiler.functions as functions;
import l.compiler.headers as headers;
import l.compiler.project as project;

const int max_functions = functions::max_functions;
const int max_instructions = 16384;
const int max_frame_slots = 1024;
const int max_slots = expressions::max_nodes;
const int max_registers = 4096;
const int max_arguments = 2048;
const int no_register = -1;
const int name_buckets = 2053;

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
}

pub enum Error { None, Source, Unsupported, Name, Type, Limit, Internal, Duplicate, Entry, Arity, NotCallable, Private, Import };
pub struct Function {
    int name_start;
    int name_length;
    int result;
    int parameters;
    int slots;
    int registers;
    int instructions;
    int arguments;
};

static Error failure = Error::None;
static int diagnostic_start = 0;
static int diagnostic_length = 0;
static int diagnostic_line = 1;
static int diagnostic_column = 1;

// Arena offsets are absolute here; operands written to bytecode are function-local
// except for callee IDs. Each start table includes the final end offset.
static int code_starts[max_functions + 1];
static int slot_starts[max_functions + 1];
static int register_starts[max_functions + 1];
static int argument_starts[max_functions + 1];
static int function_name_starts[max_functions];
static int function_name_lengths[max_functions];
static int function_name_offsets[max_functions];
static byte function_names[lexer::capacity];
static int names_used = 0;
static int function_modules[max_functions];
static bool function_public[max_functions];
static int function_heads[name_buckets];
static int function_links[max_functions];
static int function_bodies[max_functions];
static int function_results[max_functions];
static int parameter_heads[max_functions];
static int parameter_starts[max_functions + 1];
static int parameter_types[expressions::max_nodes];
static int function_count = 0;
static int entry = -1;
static int current_function = 0;
static int current_module = -1;

// Import bindings refer to the current file's header arena. A binding is either
// a module alias or a resolved selective function import, never both.
static int import_first = -1;
static int import_count = 0;
static int import_names[headers::max_nodes];
static int import_modules[headers::max_nodes];
static int import_functions[headers::max_nodes];
static int import_heads[name_buckets];
static int import_buckets[headers::max_nodes];
static int import_links[headers::max_nodes];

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
static int binding_heads[name_buckets];
static int binding_buckets[expressions::max_nodes];
static int binding_links[expressions::max_nodes];
static int binding_count = 0;

void reject_at(Error error, int start, int length, int line, int column) {
    if (failure != Error::None) return;
    failure = error;
    diagnostic_start = start;
    diagnostic_length = length;
    diagnostic_line = line;
    diagnostic_column = column;
}
void reject(Error error, expressions::Node at) {
    reject_at(error, at.start, at.length, at.line, at.column);
}
bool ok() { return failure == Error::None; }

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

bool same_name(expressions::Node at, int start, int length) {
    if (at.length != length) return false;
    for (int offset = 0; offset < length; offset++) {
        if (lexer::source_byte(start + offset) != lexer::source_byte(at.start + offset)) return false;
    }
    return true;
}

int name_bucket(int start, int length) {
    int hash = 0;
    for (int offset = 0; offset < length; offset++) {
        hash = (hash * 131 + lexer::source_byte(start + offset)) % name_buckets;
    }
    return hash;
}

// Bucket heads and links encode index + 1 so that empty buckets start at zero.
int find_local(expressions::Node at) {
    for (int index = binding_heads[name_bucket(at.start, at.length)] - 1; index >= 0; index = binding_links[index] - 1) {
        if (same_name(at, binding_starts[index], binding_lengths[index])) return index;
    }
    return -1;
}

bool function_name_matches(int function, int start, int length) {
    if (length != function_name_lengths[function]) return false;
    int saved = function_name_offsets[function];
    for (int i = 0; i < length; i++) {
        if (int(function_names[saved + i]) != lexer::source_byte(start + i)) return false;
    }
    return true;
}

int find_function_in(int module_id, int start, int length, int bucket) {
    for (int index = function_heads[bucket] - 1; index >= 0; index = function_links[index] - 1) {
        if (function_modules[index] == module_id && function_name_matches(index, start, length)) return index;
    }
    return -1;
}
int find_function(int module_id, int start, int length) {
    return find_function_in(module_id, start, length, name_bucket(start, length));
}

int find_import_in(int start, int length, int bucket) {
    for (int index = import_heads[bucket] - 1; index >= 0; index = import_links[index] - 1) {
        headers::Node name = headers::node(import_names[index]);
        if (name.length != length) continue;
        int i = 0;
        while (i < length && lexer::source_byte(start + i) == lexer::source_byte(name.start + i)) i++;
        if (i == length) return index;
    }
    return -1;
}
int find_import(int start, int length) { return find_import_in(start, length, name_bucket(start, length)); }

void clear_imports() {
    for (int index = 0; index < import_count; index++) import_heads[import_buckets[index]] = 0;
    import_count = 0;
}

int visible_function(int module_id, int start, int length, int line, int column) {
    int function = find_function(module_id, start, length);
    if (function == -1) reject_at(Error::Name, start, length, line, column);
    else if (!function_public[function]) reject_at(Error::Private, start, length, line, column);
    if (!ok()) return -1;
    return function;
}

// Return the final function component if the entire imported module path
// matches. Match token bytes (not trivia or the spelling of the separators).
int qualified_member(int name_id, int path) {
    int part = name_id;
    while (path != -1) {
        expressions::Node name = expressions::node(part);
        headers::Node prefix = headers::node(path);
        if (part == -1 || !same_name(name, prefix.start, prefix.length)) return -1;
        part = name.right;
        path = prefix.next;
    }
    if (part == -1 || expressions::node(part).right != -1) return -1;
    return part;
}

int resolve_call(int id) {
    expressions::Node name = expressions::node(id);
    if (name.kind != expressions::kind::Name || (current_module < 0 && name.right != -1)) {
        reject(Error::Unsupported, name);
        return -1;
    }
    if (find_local(name) != -1) { reject(Error::NotCallable, name); return -1; }
    int function = find_function(current_module, name.start, name.length);
    if (function != -1) {
        if (name.right == -1) return function;
        reject(Error::Name, name);
        return -1;
    }
    int binding = find_import(name.start, name.length);
    if (name.right == -1) {
        if (binding != -1 && import_functions[binding] != -1) return import_functions[binding];
    } else {
        if (binding != -1) {
            expressions::Node member = expressions::node(name.right);
            if (import_modules[binding] != -1 && member.right == -1) {
                return visible_function(import_modules[binding], member.start, member.length, member.line, member.column);
            }
        } else {
            int position = 0;
            for (int item = import_first; item != -1; item = headers::node(item).next) {
                headers::Node imported = headers::node(item);
                if (imported.alias == -1 && imported.items == -1) {
                    int member_id = qualified_member(id, imported.path);
                    if (member_id != -1) {
                        expressions::Node member = expressions::node(member_id);
                        return visible_function(project::target_at(current_module, position),
                            member.start, member.length, member.line, member.column);
                    }
                }
                position++;
            }
        }
    }
    reject(Error::Name, name);
    return -1;
}

int lookup(expressions::Node at) {
    if (at.right != -1) { reject(Error::Unsupported, at); return -1; }
    int index = find_local(at);
    if (index != -1) return index;
    int imported = find_import(at.start, at.length);
    if (find_function(current_module, at.start, at.length) != -1 ||
        (imported != -1 && import_functions[imported] != -1)) reject(Error::Unsupported, at);
    else reject(Error::Name, at);
    return -1;
}

void bind_local(expressions::Node at, int variable, int type) {
    if (binding_count == expressions::max_nodes) { reject(Error::Limit, at); return; }
    int bucket = name_bucket(at.start, at.length);
    binding_buckets[binding_count] = bucket;
    binding_links[binding_count] = binding_heads[bucket];
    binding_heads[bucket] = binding_count + 1;
    binding_starts[binding_count] = at.start;
    binding_lengths[binding_count] = at.length;
    binding_slots[binding_count] = variable;
    binding_types[binding_count] = type;
    binding_count++;
}

void restore_bindings(int count) {
    while (binding_count > count) {
        binding_count--;
        binding_heads[binding_buckets[binding_count]] = binding_links[binding_count];
    }
}

int primitive_type(int id) {
    expressions::Node node = expressions::node(id);
    if (node.kind == expressions::kind::Type) {
        if (node.value == expressions::type_kind::Int) return type_tag::Int;
        if (node.value == expressions::type_kind::Bool) return type_tag::Bool;
    }
    reject(Error::Unsupported, node);
    return type_tag::Void;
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
    int result = register(function_results[callee], call);
    if (instruction(opcode::Call, result, callee, start - argument_starts[current_function], count, call) == -1) return -1;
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
    if (node.kind == expressions::kind::Name) {
        int index = lookup(node);
        if (!ok()) return -1;
        int result = register(binding_types[index], node);
        if (!ok()) return -1;
        instruction(opcode::Load, result, binding_slots[index], 0, 0, node);
        return result;
    }
    if (node.kind == expressions::kind::Call) return compile_call(node, depth);
    if (node.kind == expressions::kind::Unary) {
        int type = type_tag::Int;
        int code = opcode::Neg;
        if (node.op == expressions::op::Bang) { type = type_tag::Bool; code = opcode::Not; }
        else if (node.op != expressions::op::Minus && node.op != expressions::op::Plus) {
            reject(Error::Unsupported, node);
            return -1;
        }
        expressions::Node operand = expressions::node(node.left);
        if (node.op == expressions::op::Minus && operand.kind == expressions::kind::Integer &&
            operand.value == -2147483648) return constant(-2147483648, type_tag::Int, node);
        int value = compile_expression(node.left, depth + 1);
        if (!ok()) return -1;
        if (value_type(value) != type) { reject(Error::Type, node); return -1; }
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
        int type = type_tag::Int;
        if (op == expressions::op::Equal || op == expressions::op::NotEqual ||
            op == expressions::op::Less || op == expressions::op::LessEqual ||
            op == expressions::op::Greater || op == expressions::op::GreaterEqual) type = type_tag::Bool;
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
        int operand_type = value_type(left);
        if (operand_type != value_type(right) ||
            (code != opcode::Equal && code != opcode::NotEqual && operand_type != type_tag::Int)) {
            reject(Error::Type, node);
            return -1;
        }
        int result = register(type, node);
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
        if (value_type(value) != binding_types[index]) { reject(Error::Type, node); return -1; }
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
            int declared = value_type(value);
            if (binding.right != -1) declared = primitive_type(binding.right);
            if (!ok()) return -1;
            if (declared != value_type(value)) { reject(Error::Type, binding); return -1; }
            int variable = slot(declared, binding);
            if (!ok()) return -1;
            instruction(opcode::Store, variable, value, 0, 0, binding);
            bind_local(binding, variable, declared);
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
        int temporary = slot(type, node);
        instruction(opcode::Store, temporary, yes, 0, 0, node);
        if (!ok()) return -1;
        int jump = instruction(opcode::Jump, no_register, 0, 0, 0, node);
        if (!ok()) return -1;
        operands_c[branch] = code_count - base;
        int no = compile_expression(branches.right, depth + 1);
        if (!ok()) return -1;
        if (value_type(no) != type) { reject(Error::Type, node); return -1; }
        instruction(opcode::Store, temporary, no, 0, 0, node);
        if (!ok()) return -1;
        operands_a[jump] = code_count - base;
        int result = register(type, node);
        if (!ok()) return -1;
        instruction(opcode::Load, result, temporary, 0, 0, node);
        return result;
    }
    reject(Error::Unsupported, node);
    return -1;
}

bool is_main(expressions::Node name) {
    return name.length == 4 &&
        lexer::source_byte(name.start) == 109 &&
        lexer::source_byte(name.start + 1) == 97 &&
        lexer::source_byte(name.start + 2) == 105 &&
        lexer::source_byte(name.start + 3) == 110;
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
        if (primitive_type(item) != parameter_types[index]) { reject(Error::Type, expressions::node(item)); return; }
        item = expressions::node(item).next;
    }
    if (item != -1) { reject(Error::Type, annotation); return; }
    if (primitive_type(annotation.right) != result) reject(Error::Type, expressions::node(annotation.right));
}

void collect_signature(functions::Node declaration) {
    if (declaration.kind != functions::kind::Binding) {
        reject_at(Error::Unsupported, declaration.start, declaration.length, declaration.line, declaration.column);
        return;
    }
    expressions::Node binding = expressions::node(declaration.expression);
    expressions::Node function = expressions::node(binding.left);
    if (function.kind != expressions::kind::Function) { reject(Error::Unsupported, function); return; }
    if (function_count == max_functions || binding.length > lexer::capacity - names_used) {
        reject(Error::Limit, binding);
        return;
    }
    int bucket = name_bucket(binding.start, binding.length);
    if (find_function_in(current_module, binding.start, binding.length, bucket) != -1) {
        reject(Error::Duplicate, binding);
        return;
    }
    expressions::Node signature = expressions::node(function.right);
    int result = primitive_type(signature.left);
    if (!ok()) return;

    int start = parameter_starts[function_count];
    int end = start;
    int id = function.left;
    while (id != -1) {
        expressions::Node parameter = expressions::node(id);
        if (end - start == max_frame_slots) { reject(Error::Limit, parameter); return; }
        int type = primitive_type(parameter.left);
        if (!ok()) return;
        if (end == expressions::max_nodes) { reject(Error::Limit, parameter); return; }
        parameter_types[end++] = type;
        id = parameter.next;
    }
    if (binding.right != -1) {
        check_annotation(binding.right, result, start, end);
        if (!ok()) return;
    }
    if (current_module <= 0 && is_main(binding)) {
        if (!declaration.exported || end != start || result != type_tag::Int) {
            reject(Error::Entry, binding);
            return;
        }
        entry = function_count;
    }
    function_name_starts[function_count] = binding.start;
    function_name_offsets[function_count] = names_used;
    function_name_lengths[function_count] = binding.length;
    for (int i = 0; i < binding.length; i++) function_names[names_used++] = byte(lexer::source_byte(binding.start + i));
    function_modules[function_count] = current_module;
    function_public[function_count] = declaration.exported;
    function_links[function_count] = function_heads[bucket];
    function_heads[bucket] = function_count + 1;
    function_results[function_count] = result;
    function_bodies[function_count] = signature.right;
    parameter_heads[function_count] = function.left;
    parameter_starts[function_count + 1] = end;
    function_count++;
}

void compile_body(int function) {
    current_function = function;
    restore_bindings(0);
    code_starts[function] = code_count;
    slot_starts[function] = slot_count;
    register_starts[function] = register_count;
    argument_starts[function] = argument_count;

    int parameter = parameter_heads[function];
    int first = parameter_starts[function];
    for (int index = first; index < parameter_starts[function + 1]; index++) {
        expressions::Node name = expressions::node(parameter);
        if (find_local(name) != -1) { reject(Error::Duplicate, name); return; }
        int type = parameter_types[index];
        int variable = slot(type, name);
        if (!ok()) return;
        bind_local(name, variable, type);
        if (!ok()) return;
        parameter = name.next;
    }
    int body = function_bodies[function];
    int value = compile_expression(body, 0);
    if (!ok()) return;
    expressions::Node at = expressions::node(body);
    if (value_type(value) != function_results[function]) { reject(Error::Type, at); return; }
    instruction(opcode::Return, no_register, value, 0, 0, at);
}

void reset() {
    failure = Error::None;
    diagnostic_start = 0; diagnostic_length = 0; diagnostic_line = 1; diagnostic_column = 1;
    code_count = 0; register_count = 0; slot_count = 0; argument_count = 0;
    for (int bucket = 0; bucket < name_buckets; bucket++) function_heads[bucket] = 0;
    function_count = 0; parameter_starts[0] = 0; entry = -1;
    names_used = 0;
    current_module = -1;
    import_first = -1;
    clear_imports();
    restore_bindings(0);
}

void register_import(int name_id, int module_id, int function) {
    headers::Node name = headers::node(name_id);
    int bucket = name_bucket(name.start, name.length);
    if (find_import_in(name.start, name.length, bucket) != -1 ||
        (module_id != -1 && find_function(current_module, name.start, name.length) != -1)) {
        reject_at(Error::Import, name.start, name.length, name.line, name.column);
        return;
    }
    import_names[import_count] = name_id;
    import_modules[import_count] = module_id;
    import_buckets[import_count] = bucket;
    import_links[import_count] = import_heads[bucket];
    import_heads[bucket] = import_count + 1;
    import_functions[import_count++] = function;
}

void prepare_imports() {
    int position = 0;
    for (int id = import_first; id != -1; id = headers::node(id).next) {
        headers::Node imported = headers::node(id);
        int target = project::target_at(current_module, position++);
        if (imported.alias != -1) register_import(imported.alias, target, -1);
        for (int item = imported.items; item != -1; item = headers::node(item).next) {
            headers::Node selection = headers::node(item);
            headers::Node name = headers::node(selection.path);
            if (name.next != -1) {
                reject_at(Error::Unsupported, name.start, name.length, name.line, name.column);
                return;
            }
            int function = visible_function(target, name.start, name.length, name.line, name.column);
            if (!ok()) return;
            int binding = selection.alias;
            if (binding == -1) binding = selection.path;
            register_import(binding, -1, function);
            if (!ok()) return;
        }
        if (!ok()) return;
    }
}

void compile_file() {
    int first = function_count;
    clear_imports();
    int root = functions::parse();
    if (root == -1) {
        functions::Diagnostic error = functions::diagnostic();
        reject_at(Error::Source, error.start, error.length, error.line, error.column);
        return;
    }
    functions::Node root_node = functions::node(root);
    headers::Node header = headers::node(root_node.header);
    import_first = header.items;
    if (current_module < 0 && import_first != -1) {
        headers::Node item = headers::node(header.items);
        reject_at(Error::Unsupported, item.start, item.length, item.line, item.column);
        return;
    }
    int item = root_node.items;
    while (item != -1) {
        functions::Node declaration = functions::node(item);
        collect_signature(declaration);
        if (!ok()) return;
        item = declaration.next;
    }
    if (current_module <= 0 && entry == -1) {
        reject_at(Error::Entry, header.start, header.length, header.line, header.column);
        return;
    }
    if (current_module >= 0) prepare_imports();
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

bool compiled_function(int function) {
    return ok() && function >= 0 && function < function_count;
}
pub int function_length() {
    if (!ok()) return 0;
    return function_count;
}
pub Function function_at(int function) {
    if (!compiled_function(function)) return Function{0, 0, type_tag::Void, 0, 0, 0, 0, 0};
    int next = function + 1;
    return Function{function_name_starts[function], function_name_lengths[function], function_results[function],
        parameter_starts[next] - parameter_starts[function], slot_starts[next] - slot_starts[function],
        register_starts[next] - register_starts[function], code_starts[next] - code_starts[function],
        argument_starts[next] - argument_starts[function]};
}
pub int function_name_byte(int function, int index) {
    if (!compiled_function(function) || index < 0 || index >= function_name_lengths[function]) return -1;
    return int(function_names[function_name_offsets[function] + index]);
}
pub int instruction_at(int function, int index, int field) {
    if (!compiled_function(function) || index < 0 || index >= code_starts[function + 1] - code_starts[function]) return 0;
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
    if (!compiled_function(function) || index < 0 || index >= slot_starts[function + 1] - slot_starts[function]) return type_tag::Void;
    return slot_types[slot_starts[function] + index];
}
pub int register_type_at(int function, int index) {
    if (!compiled_function(function) || index < 0 || index >= register_starts[function + 1] - register_starts[function]) return type_tag::Void;
    return register_types[register_starts[function] + index];
}
pub int argument_at(int function, int index) {
    if (!compiled_function(function) || index < 0 || index >= argument_starts[function + 1] - argument_starts[function]) return 0;
    return argument_registers[argument_starts[function] + index];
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
        case Error::Duplicate: return "duplicate binding";
        case Error::Entry: return "expected pub let main with no parameters and int result";
        case Error::Arity: return "wrong number of arguments";
        case Error::NotCallable: return "binding is not callable";
        case Error::Private: return "inaccessible symbol: declaration is private to its module";
        case Error::Import: return "conflicting import binding";
        default: return "compiler error";
    }
}
pub int error_start() { return diagnostic_start; }
pub int error_length() { return diagnostic_length; }
pub int error_line() { return diagnostic_line; }
pub int error_column() { return diagnostic_column; }
pub int error_module() { return current_module; }
