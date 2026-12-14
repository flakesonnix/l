// Nominal identities and scalar field layouts for the 1.9 struct table.
module l.compiler.records;

import l.compiler.provisional.lexer as lexer;
import l.compiler.provisional.headers as headers;
import l.compiler.provisional.expressions as expressions;
import l.compiler.symbols as symbols;
import l.compiler.aliases as aliases;
import l.compiler.scalar as scalar;
import l.compiler.diagnostics as diag;

const int first_type = 5; // Follow the 1.9 nominal type-ID range.
const int max_records = symbols::max_records;
const int max_fields = 64;
const int field_capacity = max_records * max_fields;
static int count = 0;
static int used = 0;
static int first = 0;
static int module_path = -1;
static byte names[lexer::capacity];
static int record_offsets[max_records];
static int record_lengths[max_records];
static bool exported[max_records];
static int definitions[max_records]; // AST IDs used only while resolving their file.
static int field_starts[max_records + 1];
static int field_offsets[field_capacity];
static int field_lengths[field_capacity];
static int field_types[field_capacity];

pub void reset() { count = 0; used = 0; first = 0; field_starts[0] = 0; }
pub void begin_file(int path) { module_path = path; first = count; }
pub int length() { return count; }
pub bool is_record(int type) { return type >= first_type && type - first_type < count; }
pub bool public_type(int type) { return exported[type - first_type]; }
pub int name_length(int index) { return record_lengths[index]; }
pub int name_byte(int index, int at) { return int(names[record_offsets[index] + at]); }
pub int fields(int index) { return field_starts[index + 1] - field_starts[index]; }
pub int field_length(int index, int field) { return field_lengths[field_starts[index] + field]; }
pub int field_byte(int index, int field, int at) { return int(names[field_offsets[field_starts[index] + field] + at]); }
pub int field_type_at(int index, int field) { return field_types[field_starts[index] + field]; }
pub int field_type(int type, int field) { return field_type_at(type - first_type, field); }

bool matches(expressions::Node name, int field) {
    if (name.length != field_lengths[field]) return false;
    int offset = field_offsets[field];
    for (int i = 0; i < name.length; i++) {
        if (lexer::source_byte(name.start + i) != int(names[offset + i])) return false;
    }
    return true;
}

pub int find_field(int type, expressions::Node name) {
    int index = type - first_type;
    int start = field_starts[index];
    for (int field = start; field < field_starts[index + 1]; field++) {
        if (matches(name, field)) return field - start;
    }
    diag::reject(diag::Error::RecordField, name);
    return -1;
}
pub int field_count(int type) { return fields(type - first_type); }

void save_name(int start, int length, expressions::Node at) {
    if (length > lexer::capacity - used) { diag::reject(diag::Error::Limit, at); return; }
    for (int i = 0; i < length; i++) names[used++] = byte(lexer::source_byte(start + i));
}

void separator(expressions::Node at) {
    if (lexer::capacity - used < 2) { diag::reject(diag::Error::Limit, at); return; }
    names[used++] = byte(58);
    names[used++] = byte(58);
}

pub void declare(expressions::Node name, int definition, bool public_name) {
    expressions::Node type = expressions::node(definition);
    if (type.kind != expressions::kind::Type || type.value != expressions::type_kind::Record) {
        diag::reject(diag::Error::Unsupported, type);
        return;
    }
    if (count == max_records) { diag::reject(diag::Error::Limit, name); return; }
    symbols::declare(name, symbols::Record, first_type + count, public_name);
    if (!diag::ok()) return;

    record_offsets[count] = used;
    for (int part = module_path; part != -1 && diag::ok(); part = headers::node(part).next) {
        headers::Node component = headers::node(part);
        save_name(component.start, component.length, name);
        if (!diag::ok()) return;
        separator(name);
    }
    if (!diag::ok()) return;
    save_name(name.start, name.length, name);
    if (!diag::ok()) return;
    record_lengths[count] = used - record_offsets[count];
    exported[count] = public_name;
    definitions[count++] = definition;
}

pub void resolve_file() {
    for (int index = first; index < count && diag::ok(); index++) {
        expressions::Node type = expressions::node(definitions[index]);
        if (type.left == -1) { diag::reject(diag::Error::EmptyRecord, type); return; }
        int start = field_starts[index];
        int end = start;
        for (int id = type.left; id != -1; id = expressions::node(id).next) {
            expressions::Node field = expressions::node(id);
            if (end - start == max_fields) { diag::reject(diag::Error::Limit, field); return; }
            for (int previous = start; previous < end; previous++) {
                if (matches(field, previous)) { diag::reject(diag::Error::Duplicate, field); return; }
            }
            int scalar_type = aliases::annotation(field.left);
            if (!diag::ok()) return;
            if (scalar_type != scalar::Int && scalar_type != scalar::Bool &&
                scalar_type != scalar::Byte && scalar_type != scalar::String) {
                diag::reject(diag::Error::Unsupported, expressions::node(field.left));
                return;
            }
            field_offsets[end] = used;
            save_name(field.start, field.length, field);
            if (!diag::ok()) return;
            field_lengths[end] = field.length;
            field_types[end++] = scalar_type;
        }
        field_starts[index + 1] = end;
    }
}
