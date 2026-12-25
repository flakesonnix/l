// First semantic or lowering error in the current compilation.
module l.compiler.diagnostics;

import l.compiler.provisional.expressions as expressions;

pub enum Error { None, Source, Unsupported, Name, Type, Limit, Internal, Duplicate, Entry,
                 Arity, NotCallable, Private, Import, Immutable, Constant, Cycle, Overflow, Division, ByteRange,
                 StringLimit, StringProperty, StringBounds, Intrinsic, VoidBinding, LoopControl, MissingReturn,
                 RecordType, RecordField, MissingField, EmptyRecord, ExposedType, ReadonlyRecord,
                 AliasCycle, AliasExposure, TaskExternSpawn, TaskExternJoin };
pub struct Diagnostic { Error kind; int start; int length; int line; int column; };

static Error failure = Error::None;
static int failed_start = 0;
static int failed_length = 0;
static int failed_line = 1;
static int failed_column = 1;

pub void reset() {
    failure = Error::None;
    failed_start = 0; failed_length = 0; failed_line = 1; failed_column = 1;
}

pub void reject_at(Error error, int start, int length, int line, int column) {
    if (failure != Error::None) return;
    failure = error;
    failed_start = start;
    failed_length = length;
    failed_line = line;
    failed_column = column;
}

pub void reject(Error error, expressions::Node at) {
    reject_at(error, at.start, at.length, at.line, at.column);
}

pub bool ok() { return failure == Error::None; }
pub Diagnostic diagnostic() { return Diagnostic{failure, failed_start, failed_length, failed_line, failed_column}; }
pub string message(Error error) {
    switch (error) {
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
        case Error::Immutable: return "cannot assign to a module value";
        case Error::Constant: return "unsupported form in a constant initializer";
        case Error::Cycle: return "constant dependency cycle detected";
        case Error::Overflow: return "invalid constant expression: integer overflow";
        case Error::Division: return "invalid constant expression: division by zero";
        case Error::ByteRange: return "invalid constant expression: byte conversion out of range (0..255)";
        case Error::StringLimit: return "compiler string pool limit exceeded";
        case Error::StringProperty: return "string has only a length property";
        case Error::StringBounds: return "invalid constant expression: string index out of bounds";
        case Error::Intrinsic: return "extern requires a supported public std.io signature";
        case Error::VoidBinding: return "void initializer requires an unannotated discard binding (let _)";
        case Error::LoopControl: return "break or continue outside a loop";
        case Error::MissingReturn: return "non-void body may fall through without returning";
        case Error::RecordType: return "expected a nominal record type";
        case Error::RecordField: return "unknown record field";
        case Error::MissingField: return "missing record field initializer";
        case Error::EmptyRecord: return "record type must declare at least one field";
        case Error::ExposedType: return "public signature exposes a private record type";
        case Error::ReadonlyRecord: return "cannot assign to a read-only record binding; use var";
        case Error::AliasCycle: return "type alias dependency cycle detected";
        case Error::AliasExposure: return "public alias exposes a private record type";
        case Error::TaskExternSpawn: return "cannot spawn an extern function";
        case Error::TaskExternJoin: return "cannot join a task from an extern function";
        default: return "compiler error";
    }
}
