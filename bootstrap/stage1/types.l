// Resolve executable annotations to scalar or nominal VM type identities.
module l.compiler.types;

import l.compiler.expressions as expressions;
import l.compiler.symbols as symbols;
import l.compiler.scalar as scalar;
import l.compiler.records as records;
import l.compiler.diagnostics as diag;

pub int named(int id) {
    expressions::Node name = expressions::node(id);
    if (name.kind != expressions::kind::Name) { diag::reject(diag::Error::RecordType, name); return scalar::Void; }
    int symbol = symbols::resolve(id);
    if (!diag::ok()) return scalar::Void;
    if (symbols::kind_at(symbol) != symbols::Record) {
        diag::reject(diag::Error::RecordType, name);
        return scalar::Void;
    }
    return symbols::index_at(symbol);
}

pub int annotation(int id, bool result) {
    expressions::Node type = expressions::node(id);
    if (type.kind == expressions::kind::Type && type.value == expressions::type_kind::Named) return named(type.left);
    if (result) return scalar::result_annotation(id);
    return scalar::annotation(id);
}

pub void check_public(int type, bool exported, int at) {
    if (exported && records::is_record(type) && !records::public_type(type)) {
        diag::reject(diag::Error::ExposedType, expressions::node(at));
    }
}
