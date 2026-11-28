// Narrow executable-slice driver: reads new-syntax source, writes 1.9 bytecode.
module l.compiler.compiler_main;

import l.compiler.lexer as lexer;
import l.compiler.compiler as compiler;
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

void write_low_byte(int value) {
    int low = value % 256;
    if (low < 0) low = low + 256;
    io::write_byte(byte(low));
}

void write_int(int value) {
    int body = value;
    int high = 0;
    if (body < 0) { body = body + 2147483647 + 1; high = 128; }
    write_low_byte(body);
    body = body / 256;
    write_low_byte(body);
    body = body / 256;
    write_low_byte(body);
    body = body / 256;
    write_low_byte(body + high);
}

void write_short(int value) {
    write_low_byte(value);
    write_low_byte(value / 256);
}

void emit_bytecode() {
    io::write_byte(byte(76));
    io::write_byte(byte(66));
    io::write_byte(byte(67));
    io::write_byte(byte(0));
    write_short(1);
    write_short(9);
    write_int(1);
    write_int(0);
    write_int(0);
    write_int(0);
    write_int(0);
    write_int(0);
    write_int(4);
    io::write_string("main");
    write_int(1);
    write_int(0);
    write_int(compiler::slot_length());
    write_int(compiler::register_length());
    write_int(compiler::code_length());
    write_int(0);
    write_int(0);
    int index = 0;
    while (index < compiler::slot_length()) {
        write_int(compiler::slot_type_at(index));
        index = index + 1;
    }
    index = 0;
    while (index < compiler::slot_length()) {
        write_int(0);
        index = index + 1;
    }
    index = 0;
    while (index < compiler::register_length()) {
        write_int(compiler::register_type_at(index));
        index = index + 1;
    }
    index = 0;
    while (index < compiler::code_length()) {
        int op = compiler::instruction_at(index, 0);
        if (op < 0) op = op + 256;
        io::write_byte(byte(op));
        write_int(compiler::instruction_at(index, 1));
        write_int(compiler::instruction_at(index, 2));
        write_int(compiler::instruction_at(index, 3));
        write_int(compiler::instruction_at(index, 4));
        write_int(compiler::instruction_at(index, 5));
        write_int(compiler::instruction_at(index, 6));
        index = index + 1;
    }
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
    if (compiler::compile() == -1) {
        io::write_error("compiler:");
        write_number(compiler::error_line());
        io::write_error(":");
        write_number(compiler::error_column());
        io::write_error(": error: ");
        io::write_error(compiler::error_message(compiler::error()));
        io::write_error("\n");
        return 65;
    }
    emit_bytecode();
    return 0;
}
