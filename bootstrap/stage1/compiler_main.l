// Narrow executable-slice driver: reads new-syntax source, writes 1.10 bytecode.
module l.compiler.compiler_main;

import l.compiler.provisional.lexer as lexer;
import l.compiler.compiler as compiler;
import l.compiler.strings as strings;
import l.compiler.records as records;
import std.io as io;

void write_number(int value) {
    if (value >= 10) write_number(value / 10);
    switch (value % 10) {
        case 0: io::write_error("0"); break;
        case 1: io::write_error("1"); break;
        case 2: io::write_error("2"); break;
        case 3: io::write_error("3"); break;
        case 4: io::write_error("4"); break;
        case 5: io::write_error("5"); break;
        case 6: io::write_error("6"); break;
        case 7: io::write_error("7"); break;
        case 8: io::write_error("8"); break;
        case 9: io::write_error("9"); break;
    }
}

void write_int(int value) {
    int body = value;
    int high = 0;
    if (body < 0) { body = body + 2147483647 + 1; high = 128; }
    for (int i = 0; i < 3; i++) {
        int low = body % 256;
        if (low < 0) low = low + 256;
        io::write_byte(byte(low));
        body = body / 256;
    }
    int last = (body + high) % 256;
    if (last < 0) last = last + 256;
    io::write_byte(byte(last));
}

void emit_function(int function) {
    compiler::Function info = compiler::function_at(function);
    write_int(info.name_length);
    for (int i = 0; i < info.name_length; i++) {
        io::write_byte(byte(compiler::function_name_byte(function, i)));
    }
    write_int(info.result);
    write_int(info.parameters);
    write_int(info.slots);
    write_int(info.registers);
    write_int(info.instructions);
    write_int(info.arguments);
    write_int(0); // No switch table.
    for (int i = 0; i < info.slots; i++) write_int(compiler::slot_type_at(function, i));
    for (int i = 0; i < info.slots; i++) write_int(0); // Scalar slots.
    for (int i = 0; i < info.registers; i++) write_int(compiler::register_type_at(function, i));
    for (int i = 0; i < info.arguments; i++) write_int(compiler::argument_at(function, i));
    for (int i = 0; i < info.instructions; i++) {
        io::write_byte(byte(compiler::instruction_at(function, i, 0)));
        for (int field = 1; field < 7; field++) write_int(compiler::instruction_at(function, i, field));
    }
}

pub void emit_bytecode(int entry) {
    io::write_byte(byte(76));
    io::write_byte(byte(66));
    io::write_byte(byte(67));
    io::write_byte(byte(0));
    io::write_byte(byte(1));
    io::write_byte(byte(0));
    io::write_byte(byte(10));
    io::write_byte(byte(0));
    int count = compiler::function_length();
    write_int(count);
    write_int(entry);
    write_int(0); // Globals.
    int records_count = records::length();
    write_int(records_count);
    write_int(0); // Enums.
    int strings_count = strings::count();
    write_int(strings_count);
    for (int id = 0; id < records_count; id++) {
        int length = records::name_length(id);
        write_int(length);
        for (int i = 0; i < length; i++) io::write_byte(byte(records::name_byte(id, i)));
        int count = records::fields(id);
        write_int(count);
        for (int field = 0; field < count; field++) {
            int size = records::field_length(id, field);
            write_int(size);
            for (int i = 0; i < size; i++) io::write_byte(byte(records::field_byte(id, field, i)));
            write_int(records::field_type_at(id, field));
        }
    }
    for (int id = 0; id < strings_count; id++) {
        int length = strings::length(id);
        write_int(length);
        for (int i = 0; i < length; i++) io::write_byte(byte(strings::byte_at(id, i)));
    }
    for (int function = 0; function < count; function++) emit_function(function);
    int hosts = compiler::host_length();
    write_int(hosts);
    for (int host = 0; host < hosts; host++) {
        int length = compiler::host_at(host, 0, 0);
        write_int(length);
        for (int i = 0; i < length; i++) io::write_byte(byte(compiler::host_at(host, i, 3)));
        write_int(compiler::host_at(host, 0, 1));
        int parameters = compiler::host_at(host, 0, 2);
        write_int(parameters);
        for (int i = 0; i < parameters; i++) write_int(compiler::host_at(host, i, 4));
    }
}

pub void report_error(int line, int column, string message) {
    io::write_error("compiler:");
    write_number(line);
    io::write_error(":");
    write_number(column);
    io::write_error(": error: ");
    io::write_error(message);
    io::write_error("\n");
}

int main() {
    lexer::reset();
    int value = io::read_byte();
    while (value != -1) {
        if (!lexer::append(byte(value))) {
            io::write_error("compiler: source exceeds 65535 bytes\n");
            return 65;
        }
        value = io::read_byte();
    }
    int entry = compiler::compile();
    if (entry == -1) {
        report_error(compiler::error_line(), compiler::error_column(), compiler::error_message(compiler::error()));
        return 65;
    }
    emit_bytecode(entry);
    return 0;
}
