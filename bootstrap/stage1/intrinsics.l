// Recognize only the standard stream declarations backed by bytecode 1.9.
module l.compiler.intrinsics;

import l.compiler.lexer as lexer;
import l.compiler.functions as functions;
import l.compiler.headers as headers;
import l.compiler.statements as statements;
import l.compiler.scalar as scalar;

pub const int ReadByte = 33;
const int write_byte = 34;
const int write_string = 35;
const int write_error = 36;

pub struct Signature { int opcode; int result; int parameter; };

bool spelling(int start, int length, string expected) {
    if (length != expected.length) return false;
    for (int i = 0; i < length; i++) {
        if (lexer::source_byte(start + i) != int(expected[i])) return false;
    }
    return true;
}

pub bool standard_module(int path) {
    headers::Node head = headers::node(path);
    if (!spelling(head.start, head.length, "std") || head.next == -1) return false;
    headers::Node tail = headers::node(head.next);
    return tail.next == -1 && spelling(tail.start, tail.length, "io");
}

pub Signature signature(functions::Node declaration) {
    Signature invalid = Signature{0, scalar::Void, scalar::Void};
    if (!declaration.exported) return invalid;
    int start = declaration.name_start;
    int length = declaration.name_length;
    if (spelling(start, length, "read_byte")) {
        if (declaration.declared_type != statements::type_kind::Int || declaration.items != -1) return invalid;
        return Signature{ReadByte, scalar::Int, scalar::Void};
    }
    if (declaration.declared_type != statements::type_kind::Void || declaration.items == -1) return invalid;
    functions::Node parameter = functions::node(declaration.items);
    if (parameter.next != -1) return invalid;
    if (parameter.declared_type == statements::type_kind::Byte && spelling(start, length, "write_byte")) {
        return Signature{write_byte, scalar::Void, scalar::Byte};
    }
    if (parameter.declared_type == statements::type_kind::String) {
        if (spelling(start, length, "write_string")) return Signature{write_string, scalar::Void, scalar::String};
        if (spelling(start, length, "write_error")) return Signature{write_error, scalar::Void, scalar::String};
    }
    return invalid;
}
