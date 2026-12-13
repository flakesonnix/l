// Scalar type rules shared by constant analysis and function lowering.
module l.compiler.scalar;

import l.compiler.expressions as expressions;
import l.compiler.diagnostics as diag;

pub const int Void = 0;
pub const int Int = 1;
pub const int Bool = 2;
pub const int Byte = 517; // Bytecode 1.9 type ID.
pub const int String = 518;

pub int annotation(int id) {
    expressions::Node type = expressions::node(id);
    if (type.kind == expressions::kind::Type) {
        if (type.value == expressions::type_kind::Int) return Int;
        if (type.value == expressions::type_kind::Bool) return Bool;
        if (type.value == expressions::type_kind::Byte) return Byte;
        if (type.value == expressions::type_kind::String) return String;
    }
    diag::reject(diag::Error::Unsupported, type);
    return Void;
}

pub int result_annotation(int id) {
    expressions::Node type = expressions::node(id);
    if (type.kind == expressions::kind::Type && type.value == expressions::type_kind::Void) return Void;
    return annotation(id);
}

pub int unary(int op, int operand) {
    if (op == expressions::op::Bang && operand == Bool) return Bool;
    if ((op == expressions::op::Plus || op == expressions::op::Minus) && operand == Int) return Int;
    return Void;
}

pub int conversion(int op, int operand) {
    if (op == expressions::op::Byte && operand == Int) return Byte;
    if (op == expressions::op::Int && operand == Byte) return Int;
    return Void;
}

pub int binary(int op, int left, int right) {
    if (left != right || (left != Int && left != Bool && left != Byte && left != String)) return Void;
    if (op == expressions::op::Equal || op == expressions::op::NotEqual) return Bool;
    if (op == expressions::op::And || op == expressions::op::Or) {
        if (left == Bool) return Bool;
        return Void;
    }
    if (left != Int) return Void;
    if (op == expressions::op::Less || op == expressions::op::LessEqual ||
        op == expressions::op::Greater || op == expressions::op::GreaterEqual) return Bool;
    if (op == expressions::op::Plus || op == expressions::op::Minus || op == expressions::op::Star ||
        op == expressions::op::Slash || op == expressions::op::Percent) return Int;
    return Void;
}

pub bool min_literal(expressions::Node node) {
    if (node.op != expressions::op::Minus) return false;
    expressions::Node operand = expressions::node(node.left);
    return operand.kind == expressions::kind::Integer && operand.value == -2147483648;
}
