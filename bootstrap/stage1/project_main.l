// VM endpoint of the project compiler. Run via compile_project.mjs.
module l.compiler.project_main;

import l.compiler.project as project;
import l.compiler.compiler as compiler;
import l.compiler.compiler_main as output;
import std.io as io;

int main() {
    int modules = project::discover();
    if (modules == -1) {
        project::Diagnostic error = project::diagnostic();
        project::attribute_error(error.module_id);
        if (error.kind == project::Error::Cycle) project::report_cycle();
        output::report_error(error.line, error.column, project::error_message(error.kind));
        return 65;
    }
    int entry = compiler::compile_project(modules);
    if (entry == -1) {
        project::attribute_error(compiler::error_module());
        output::report_error(compiler::error_line(), compiler::error_column(), compiler::error_message(compiler::error()));
        return 65;
    }
    io::write_byte(byte(0));
    output::emit_bytecode(entry);
    return 0;
}
