#ifndef L_STAGE0_H
#define L_STAGE0_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <setjmp.h>

#define L_IR_MAJOR 1
#define L_IR_MINOR 10
#define L_BC_MAJOR 1
#define L_BC_MINOR 11
#define L_NONE UINT32_MAX
#define L_MAX_FUNCTIONS 256u
#define L_MAX_TASKS 256u
#define L_MAX_MODULES 256u
#define L_MAX_IMPORTS 1024u
#define L_MAX_CONSTANTS 1024u
#define L_MAX_GLOBALS 1024u
#define L_MAX_GLOBAL_ELEMENTS 1048576u
#define L_MAX_ALIASES 1024u
#define L_MAX_STRUCTS 256u
#define L_MAX_FIELDS 64u
#define L_MAX_ENUMS 256u
#define L_MAX_MEMBERS 1024u
#define L_MAX_STRINGS 1024u
#define L_MAX_HOSTS 256u
#define L_MAX_STRING 65535u
#define L_MAX_STRING_BYTES 1048576u
#define L_MAX_REGISTERS 4096u
#define L_MAX_SLOTS 1024u
#define L_MAX_ARRAY 65535u
#define L_MAX_SLOTS_ELEMENTS 65536u
#define L_MAX_CODE 16384u
#define L_MAX_CASES 1024u
#define L_MAX_ARGS 2048u
#define L_MAX_DEPTH 256u
#define L_MAX_STEPS UINT64_C(10000000)

typedef struct Allocation Allocation;
typedef struct Program Program;
typedef struct HostBinding HostBinding;
typedef struct {
    const char *filename;
    jmp_buf failure;
    Allocation *allocations;
    size_t allocated;
    int status;
    unsigned nesting;
    uint64_t step_limit; /* 0 = L_MAX_STEPS; embedders may raise it for long-lived programs. */
    uint32_t dyn_epoch; /* Execution generation for dynamic string cells; 0 = none yet. */
    HostBinding *hosts;
    uint32_t host_count;
    size_t host_capacity;
} Context;

typedef struct { const char *text; size_t length; uint32_t line, column; int kind; int64_t integer; } Token;
typedef enum {
    TY_VOID, TY_INT, TY_BOOL, TY_AUTO, TY_NAMED, TY_STRUCT,
    TY_ENUM = TY_STRUCT + L_MAX_STRUCTS, TY_BYTE = TY_ENUM + L_MAX_ENUMS, TY_STRING
} Type;
#define IS_STRUCT(t) ((uint32_t)(t) - TY_STRUCT < L_MAX_STRUCTS)
#define IS_ENUM(t) ((uint32_t)(t) - TY_ENUM < L_MAX_ENUMS)
enum {
    TK_EOF = 256, TK_NAME, TK_INTEGER, TK_INT, TK_BOOL, TK_VOID, TK_AUTO,
    TK_CONST, TK_TRUE, TK_FALSE, TK_IF, TK_ELSE, TK_WHILE, TK_FOR, TK_RETURN,
    TK_MODULE, TK_EQ, TK_NE, TK_LE, TK_GE, TK_AND, TK_OR, TK_INC, TK_DEC,
    TK_BREAK, TK_CONTINUE, TK_SWITCH, TK_CASE, TK_DEFAULT,
    TK_IMPORT, TK_AS, TK_PUB, TK_NAMESPACE, TK_SCOPE, TK_STATIC, TK_USING, TK_STRUCT, TK_ENUM, TK_BYTE,
    TK_STRING, TK_EXTERN, TK_TEXT, TK_LET, TK_IN, TK_VAR, TK_THEN, TK_ARROW, TK_RANGE,
    TK_SPAWN, TK_YIELD, TK_JOIN
};

typedef struct Expr Expr;
typedef struct Stmt Stmt;
typedef struct Decl Decl;
typedef struct Function Function;
typedef struct ExprList ExprList;
typedef struct SwitchCase SwitchCase;
typedef struct Module Module;
typedef struct Import Import;
typedef struct ImportName ImportName;
typedef struct Namespace Namespace;
typedef struct Global Global;
typedef struct TypeAlias TypeAlias;
typedef struct Struct Struct;
typedef struct Field Field;
typedef struct Enum Enum;
struct ExprList {
    Expr *value;
    ExprList *next;
    Token name; /* Named initializer label; empty for call/positional arguments. */
    uint32_t field; /* Resolved declaration index, without reordering evaluation. */
};
struct SwitchCase { Token token; int32_t value; bool is_default; Expr *expr; Stmt *body; SwitchCase *next; };
typedef enum { EX_INT, EX_BOOL, EX_NAME, EX_UNARY, EX_BINARY, EX_ASSIGN, EX_CALL, EX_POSTFIX, EX_INDEX, EX_GLOBAL, EX_STRUCT, EX_FIELD, EX_CONVERT, EX_STRING, EX_LENGTH, EX_STRING_INDEX, EX_LET, EX_CONDITIONAL, EX_SPAWN, EX_JOIN } ExprKind;
struct Expr {
    ExprKind kind;
    Token token;
    Type type;
    int op;
    uint32_t symbol;
    uint32_t length;
    int64_t integer;
    Expr *left, *right;
    ExprList *args;
    Global *global;
    Decl *bindings; /* EX_LET owns sequential declarations; right is its body. */
    Expr *condition; /* EX_CONDITIONAL: left/right are the selected alternatives. */
    bool named; /* EX_STRUCT initializer spelling; not serialized. */
};
struct Decl { Token name, type_name; Type type; bool immutable; uint32_t slot; uint32_t array; Expr *value, *length; Decl *next; };
typedef enum { IN_NONE, IN_READ_BYTE, IN_WRITE_BYTE, IN_WRITE_STRING, IN_WRITE_ERROR, IN_HOST } Intrinsic;
typedef enum { ST_BLOCK, ST_DECL, ST_EXPR, ST_IF, ST_WHILE, ST_FOR, ST_RETURN, ST_EMPTY, ST_BREAK, ST_CONTINUE, ST_SWITCH, ST_YIELD } StmtKind;
struct Stmt {
    StmtKind kind;
    Token token;
    Stmt *next, *body, *other, *init;
    Expr *expr, *condition, *step;
    Decl *decl;
    SwitchCase *cases;
};
struct Function {
    Token name;
    Token scope, result_name;
    Module *module;
    bool exported;
    Type result;
    Decl *parameters;
    uint32_t parameter_count, slot_count;
    Type slots[L_MAX_SLOTS];
    uint32_t lengths[L_MAX_SLOTS];
    Stmt *body;
    Function *next;
    Intrinsic intrinsic;
    bool is_extern;
    bool separate_signature; /* Parameter names belong to the later definition; not serialized. */
};
struct Global {
    Token name, scope, type_name;
    Module *module;
    Type type;
    bool exported, is_static, name_first; /* Migration spelling; not serialized. */
    Expr *value, *length;
    uint32_t array;
    int32_t integer;
    unsigned state;
    uint32_t symbol;
    Global *parent, *next;
};
struct TypeAlias {
    Token name, scope, target_name;
    Module *module;
    Type type;
    bool exported;
    unsigned state;
    TypeAlias *parent, *next;
};
struct Field { Token name, type_name; Type type; Field *next; };
struct Struct {
    Token name, scope;
    Module *module;
    bool exported, is_record; /* Declaration spelling; not serialized. */
    uint32_t symbol, field_count;
    Field *fields;
    Struct *next;
};
/* Enum members reuse checked, immutable module constants, with an enum scope. */
struct Enum {
    Token name, scope;
    Module *module;
    bool exported;
    uint32_t symbol, member_count;
    Global *members;
    Enum *next;
};
struct ImportName { Token name, binding; ImportName *next; };
struct Import { Token name, qualifier, alias; ImportName *names; Module *target; Import *next; };
struct Namespace { Token name; Namespace *next; };
struct Module {
    Token name, qualifier;
    const char *path, *package;
    Import *imports;
    Namespace *namespaces;
    Function *functions;
    Global *globals;
    TypeAlias *aliases;
    Struct *structs;
    Enum *enums;
    unsigned state;
    Module *next;
};
typedef struct { uint32_t length; const unsigned char *bytes; } IrString;
typedef struct {
    Function *functions;
    uint32_t function_count, constant_count, static_count, alias_count, struct_count, enum_count;
    Module *modules, *entry;
    Function *entrypoint;
    Global *globals;
    TypeAlias *aliases;
    Struct *structs;
    Enum *enums;
    uint32_t string_count, string_bytes;
    size_t string_capacity;
    IrString *strings;
} Ast;
typedef struct ModuleRoot ModuleRoot;
typedef struct PackageDependency PackageDependency;
struct ModuleRoot { char *package, *directory; Token prefix; ModuleRoot *next; };
struct PackageDependency { char *from, *to; PackageDependency *next; };
typedef struct { char *package; ModuleRoot *roots; PackageDependency *dependencies; } ModuleConfig;

typedef enum {
    OP_CONST, OP_LOAD, OP_STORE, OP_ADD, OP_SUB, OP_MUL, OP_DIV, OP_REM,
    OP_NEG, OP_NOT, OP_EQ, OP_NE, OP_LT, OP_LE, OP_GT, OP_GE,
    OP_JUMP, OP_BRANCH, OP_CALL, OP_RETURN, OP_BOUNDS, OP_CLEAR, OP_SWITCH, OP_TRAP,
    OP_GLOBAL_LOAD, OP_GLOBAL_STORE, OP_STRUCT, OP_FIELD, OP_FIELD_STORE, OP_TO_BYTE, OP_TO_INT,
    OP_STRING_LENGTH, OP_STRING_INDEX,
    OP_READ_BYTE, OP_WRITE_BYTE, OP_WRITE_STRING, OP_WRITE_ERROR, OP_HOST_CALL,
    OP_SPAWN, OP_YIELD, OP_JOIN, OP_COUNT
} Opcode;
typedef struct { Opcode op; uint32_t dst, a, b, c, line, column; } Instruction;
typedef struct { int32_t value; uint32_t target; } SwitchEntry;
typedef struct {
    char *name;
    const char *source_path; /* Source-only diagnostics; not serialized. */
    Type result;
    uint32_t parameter_count, slot_count, register_count, code_count, argument_count, switch_count;
    Type *slots, *registers;
    uint32_t *slot_lengths;
    Instruction *code;
    uint32_t *arguments;
    SwitchEntry *switch_entries;
    size_t register_capacity, code_capacity, argument_capacity, switch_capacity;
} IrFunction;
typedef struct { char *name; Type type; int32_t initial; uint32_t length; } IrGlobal;
typedef struct { char *name; Type type; } IrField;
typedef struct { char *name; uint32_t field_count; IrField *fields; } IrStruct;
typedef struct { char *name; int32_t value; } IrMember;
typedef struct { char *name; uint32_t member_count; IrMember *members; } IrEnum;
typedef struct { char *name; Type result; uint32_t parameter_count; Type *parameters; } IrHost;
struct Program {
    uint32_t function_count, entry;
    IrFunction *functions;
    uint32_t global_count;
    IrGlobal *globals;
    uint32_t struct_count;
    IrStruct *structs;
    uint32_t enum_count;
    IrEnum *enums;
    uint32_t string_count;
    IrString *strings;
    uint32_t host_count;
    IrHost *hosts;
};

typedef struct HostCall HostCall;
struct HostCall {
    const Program *program; /* String pool and tables, valid during the call. */
    const int32_t *args; /* Flattened cells in declaration order; structs occupy field_count cells. */
    uint32_t arg_cells;
    int32_t *result; /* NULL for void results; otherwise width(result) cells to fill. */
    void *userdata;
    void *impl; /* Opaque VM context; only passed back to the helpers below. */
    /* Copy bytes into the VM-owned dynamic string table and return the encoded
       string cell for result[0]. Returns UINT32_MAX when length > L_MAX_STRING
       or the dynamic table is full (L_MAX_STRINGS entries per execution). The
       host owns bytes only for the duration of intern_string. */
    uint32_t (*intern_string)(HostCall *, const unsigned char *, uint32_t);
    /* Resolve a string cell (pool or dynamic) to borrowed bytes. Valid only
       during the call. Returns 0 on success, -1 for an invalid cell. */
    int32_t (*string_view)(HostCall *, int32_t, const unsigned char **, uint32_t *);
    /* Owned-copy helper: copy a string cell's bytes into caller storage;
       returns the byte count, or -1 for an invalid cell / too-small buffer. */
    int32_t (*copy_string)(HostCall *, int32_t, unsigned char *, uint32_t);
};
typedef int32_t (*HostFn)(HostCall *); /* Return 0 on success; nonzero traps the VM. */
struct HostBinding {
    char *name;
    HostFn fn;
    void *userdata;
    int typed; /* Signature was registered via l_bind_host_typed. */
    Type result;
    uint32_t param_count;
    Type *params;
};

typedef enum { VM_INSTRUCTION, VM_BRANCH } VmEventKind;
typedef struct { VmEventKind kind; uint32_t function, pc, arm; } VmEvent;
typedef void (*VmObserver)(void *, VmEvent);

_Noreturn void fail(Context *, uint32_t, uint32_t, const char *, ...);
_Noreturn void token_fail(Context *, Token, const char *);
void *allocate(Context *, size_t);
void release(Context *, void *);
void cleanup(Context *);
void reserve(Context *, void **, size_t *, size_t, size_t);
char *copy_text(Context *, const char *, size_t);
bool token_equal(Token, Token);
Token join_name(Context *, Token, Token, const char *);
Token namespace_path(Context *, Token);
Token leaf_name(Token);
Token parent_scope(Token);
const char *type_name(Type);
bool string_equal(IrString, IrString);
void enter(Context *, Token);
void leave(Context *);
unsigned char *read_file(Context *, const char *, size_t *);
Token *lex(Context *, const char *, size_t, size_t *);
Ast *parse(Context *, Token *, size_t);
ModuleConfig *read_manifest(Context *, const char *);
char *canonical_path(Context *, const char *);
char *relative_path(Context *, const char *, const char *);
char *source_directory(Context *, const char *);
Ast *load_modules(Context *, const ModuleConfig *, const char *, const unsigned char *, size_t);
void analyze(Context *, Ast *);
void evaluate_constants(Context *, Ast *);
int32_t evaluate_constant_expression(Context *, const Ast *, Expr *);
Program *lower(Context *, Ast *);
void verify(Context *, const Program *);
void write_bytecode(Context *, const Program *, const char *);
Program *read_bytecode(Context *, const unsigned char *, size_t);
void inspect(const Program *, FILE *);
int32_t execute_program(Context *, const Program *);
int32_t execute_program_io(Context *, const Program *, FILE *, FILE *, FILE *);
int32_t execute_program_observed(Context *, const Program *, FILE *, FILE *, FILE *, VmObserver, void *);
void l_bind_host(Context *, const char *, HostFn, void *);
/* Like l_bind_host, but records the expected signature; execution fails
   (trap 70) before main runs if a bound typed signature disagrees with
   the program's serialized host table. Plain l_bind_host stays unchecked. */
void l_bind_host_typed(Context *, const char *, HostFn, void *, Type, const Type *, uint32_t);
void l_bind_cli_fs(Context *); /* Binds the std.fs CLI hosts (stdlib::std::fs::*); closes any previously bound CLI files. */
void l_bind_cli_env(Context *); /* Binds std.env CLI hosts; pair with cli_argv setup by l_main. */
void l_bind_cli_hash(Context *); /* Binds std.hash CLI hosts; resets hash slots. */
void l_bind_cli_http(Context *); /* Binds std.http CLI hosts (dlopen'ed libssl for https). */
void l_bind_cli_strings(Context *); /* Binds std.strings CLI hosts (str_slice). */
void l_bind_cli_git(Context *); /* Binds std.git CLI hosts (pinned fetch/materialize/verify). */
int l_main(int, char **);

#endif
