// Recognize only the standard stream declarations backed by bytecode 1.9.
module l.compiler.intrinsics;

import l.compiler.provisional.lexer as lexer;
import l.compiler.units as units;
import l.compiler.provisional.headers as headers;
import l.compiler.provisional.expressions as expressions;
import l.compiler.scalar as scalar;

pub const int ReadByte = 33;
const int write_byte = 34;
const int write_string = 35;
const int write_error = 36;

pub struct Signature { int opcode; int result; int parameter; };

// Classification only; type resolution for host signatures lives in the
// compiler (types::annotation), which has the symbol state this module lacks.
pub const int Invalid = 0;
pub const int Intrinsic = 1;
pub const int Host = 2;
pub struct Classification { int kind; int opcode; };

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

pub Signature signature(units::Node declaration) {
    Signature invalid = Signature{0, scalar::Void, scalar::Void};
    if (!declaration.exported) return invalid;
    int start = declaration.name_start;
    int length = declaration.name_length;
    int result = expressions::node(declaration.expression).value;
    if (spelling(start, length, "read_byte")) {
        if (result != expressions::type_kind::Int || declaration.arity != 0) return invalid;
        return Signature{ReadByte, scalar::Int, scalar::Void};
    }
    if (result != expressions::type_kind::Void || declaration.arity != 1) return invalid;
    int parameter = expressions::node(declaration.parameter).value;
    if (parameter == expressions::type_kind::Byte && spelling(start, length, "write_byte")) {
        return Signature{write_byte, scalar::Void, scalar::Byte};
    }
    if (parameter == expressions::type_kind::String) {
        if (spelling(start, length, "write_string")) return Signature{write_string, scalar::Void, scalar::String};
        if (spelling(start, length, "write_error")) return Signature{write_error, scalar::Void, scalar::String};
    }
    return invalid;
}

// An exact std.io signature stays an intrinsic and never falls through to
// the host path. Any other public extern is a host candidate; a non-public
// extern is invalid. Shape errors decidable here are only these.
pub Classification classify(units::Node declaration, bool standard_io) {
    if (standard_io) {
        Signature exact = signature(declaration);
        if (exact.opcode == 0) return Classification{Invalid, 0};
        return Classification{Intrinsic, exact.opcode};
    }
    if (!declaration.exported) return Classification{Invalid, 0};
    return Classification{Host, 0};
}
