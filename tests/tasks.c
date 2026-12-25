#define _POSIX_C_SOURCE 200809L

#include "../bootstrap/stage0/l.h"

#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Hand-built IR programs exercise the scheduler directly and are verified before execution. */
#define REGS 24
#define SLOTS 4
#define CODE 128
#define FUNCTIONS 8

typedef struct { IrFunction *f; Type *regs, *slots; uint32_t *lengths, *args; Instruction *code; } Fn;
typedef struct {
    Program p;
    IrFunction f[FUNCTIONS];
    Type regs[FUNCTIONS][REGS], slots[FUNCTIONS][SLOTS];
    uint32_t lengths[FUNCTIONS][SLOTS], args[FUNCTIONS][REGS];
    Instruction code[FUNCTIONS][CODE];
    IrGlobal globals[2];
    IrStruct record;
    IrField fields[2];
    IrString strings[4];
    bool join_result; /* task.join with a result register: see load(). */
} Fixture;
typedef struct { VmEvent events[64]; size_t count, seen; } Trace;
typedef struct { uint64_t instructions, branches; VmEvent last; uint32_t spinner; } Count;
static size_t cases;
static void entering(const char *name) { if (getenv("TASKS_TRACE")) dprintf(2, "-> %s\n", name); }
static int report_fd = 2;

/* Program diagnostics are captured on stderr while a program runs; failures go to the original stream. */
static _Noreturn void failed(const char *message) {
    dprintf(report_fd, "tasks: %s\n", message); exit(1);
}
static Context *context(void) {
    Context *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) failed("cannot allocate context");
    ctx->filename = "tasks-test"; return ctx;
}
static void reset(Fixture *x) {
    memset(x, 0, sizeof(*x));
    x->p.functions = x->f;
}
static Fn at(Fixture *x, Type result, const char *name, const char *path) {
    uint32_t index = x->p.function_count++;
    Fn t = {&x->f[index], x->regs[index], x->slots[index], x->lengths[index], x->args[index], x->code[index]};
    t.f->name = (char *)name; t.f->source_path = path; t.f->result = result;
    t.f->slots = t.slots; t.f->slot_lengths = t.lengths; t.f->registers = t.regs; t.f->code = t.code; t.f->arguments = t.args;
    return t;
}
static void type(Fn t, uint32_t r, Type ty) {
    t.regs[r] = ty;
    if (r >= t.f->register_count) t.f->register_count = r + 1;
}
static void param(Fn t, uint32_t s, Type ty) {
    t.slots[s] = ty; t.f->slot_count = s + 1; t.f->parameter_count = s + 1;
}
static uint32_t argument(Fn t, uint32_t r) { t.args[t.f->argument_count++] = r; return t.f->argument_count - 1; }
static void emit(Fn t, Opcode op, uint32_t dst, uint32_t a, uint32_t b, uint32_t c) {
    /* Line is the instruction's position plus one, so traps can be attributed to an exact instruction. */
    uint32_t pc = t.f->code_count++;
    t.code[pc] = (Instruction){op, dst, a, b, c, pc + 1, 7};
}
static void integer(Fn t, uint32_t r, int32_t value) { type(t, r, TY_INT); emit(t, OP_CONST, r, (uint32_t)value, 0, 0); }
static void returns(Fn t, uint32_t r) { emit(t, OP_RETURN, 0, r, 0, 0); }
static void add_string(Fixture *x, uint32_t index, const char *text) {
    x->strings[index] = (IrString){(uint32_t)strlen(text), (const unsigned char *)(const void *)text};
    x->p.strings = x->strings;
    if (index >= x->p.string_count) x->p.string_count = index + 1;
}
static Program *load(Context *owner, Fixture *x, bool serialized) {
    /* Every fixture program is verified in full (defines() includes OP_JOIN). */
    verify(owner, &x->p);
    if (!serialized) return &x->p;
    write_bytecode(owner, &x->p, "build/tasks.lbc");
    size_t size; unsigned char *bytes = read_file(owner, "build/tasks.lbc", &size);
    return read_bytecode(owner, bytes, size);
}
static void step(Trace *trace, uint32_t function, uint32_t pc) {
    if (trace->count == sizeof(trace->events) / sizeof(*trace->events)) failed("model trace exceeds buffer");
    trace->events[trace->count++] = (VmEvent){VM_INSTRUCTION, function, pc, L_NONE};
}
static void branch(Trace *trace, uint32_t function, uint32_t pc, uint32_t arm) {
    step(trace, function, pc); trace->events[trace->count - 1] = (VmEvent){VM_BRANCH, function, pc, arm};
}
static char mismatch[256]; /* Observer callbacks run while stderr is captured, so they defer the failure. */
static void record(void *data, VmEvent actual) {
    Trace *trace = data;
    if (mismatch[0]) return;
    if (trace->seen == trace->count) { snprintf(mismatch, sizeof(mismatch), "unexpected or extra observer event"); return; }
    VmEvent expected = trace->events[trace->seen++];
    if (actual.kind != expected.kind || actual.function != expected.function || actual.pc != expected.pc || actual.arm != expected.arm)
        snprintf(mismatch, sizeof(mismatch), "observer event %zu: expected (%d,%u,%u,%u), got (%d,%u,%u,%u)", trace->seen,
            expected.kind, expected.function, expected.pc, expected.arm, actual.kind, actual.function, actual.pc, actual.arm);
}
static void trace_events(void *data, VmEvent event) {
    FILE *log = fopen("build/vm-dbg.log", "a");
    fprintf(log, "%u %u %u %u\n", event.kind, event.function, event.pc, event.arm); fclose(log); (void)data;
}
static void count_events(void *data, VmEvent event) {
    Count *count = data; count->last = event;
    if (event.kind == VM_INSTRUCTION) ++count->instructions; else ++count->branches;
}

/* Runs a program, capturing program stderr and output; checks status, memory and optional diagnostics. */
static int32_t execute(Context *ctx, const Program *p, VmObserver observer, void *data, int status,
                       const char *diagnostic, const char *output) {
    ctx->filename = "tasks-execution"; ctx->status = 0; mismatch[0] = 0;
    if (ctx->allocated || ctx->allocations) failed("execution context was not clean");
    FILE *capture = tmpfile(), *stream = tmpfile(), *errors = tmpfile();
    int saved = dup(2);
    if (!capture || !stream || !errors || saved < 0) failed("cannot open capture streams");
    fflush(stderr); dup2(fileno(capture), 2);
    int32_t value = 0;
    if (!setjmp(ctx->failure)) value = execute_program_observed(ctx, p, stdin, stream, errors, observer, data);
    fflush(stderr); dup2(saved, 2); close(saved);
    char text[512] = {0};
    rewind(capture);
    if (fread(text, 1, sizeof(text) - 1, capture) == sizeof(text) - 1 && !feof(capture)) failed("diagnostic exceeds buffer");
    if (ctx->status != status) {
        fprintf(stderr, "expected status %d, got %d: %s\n", status, ctx->status, text); failed("unexpected execution status");
    }
    if (mismatch[0]) failed(mismatch);
    if (diagnostic && !strstr(text, diagnostic)) {
        fprintf(stderr, "expected diagnostic containing \"%s\"\nactual: %s\n", diagnostic, text); failed("unexpected diagnostic");
    }
    rewind(stream); rewind(errors);
    char bytes[256] = {0};
    size_t length = fread(bytes, 1, sizeof(bytes) - 1, stream);
    bytes[length] = 0;
    if (output && strcmp(bytes, output)) {
        fprintf(stderr, "expected output \"%s\", got \"%s\"\n", output, bytes); failed("unexpected output order");
    }
    if (!output && length) failed("program wrote unexpected output");
    if (fgetc(errors) != EOF) failed("program wrote to stderr");
    if (!status && (ctx->allocated || ctx->allocations)) failed("successful execution retained memory");
    cleanup(ctx);
    if (ctx->allocated || ctx->allocations) failed("trap cleanup retained memory");
    fclose(capture); fclose(stream); fclose(errors);
    ++cases;
    return value;
}

/* int twice(string s): write s, yield, write s, return 7. */
static void twice(Fn t) {
    param(t, 0, TY_STRING);
    type(t, 0, TY_STRING); type(t, 1, TY_INT);
    emit(t, OP_LOAD, 0, 0, 0, 0);
    emit(t, OP_WRITE_STRING, L_NONE, 0, 0, 0);
    emit(t, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(t, OP_WRITE_STRING, L_NONE, 0, 0, 0);
    integer(t, 1, 7); returns(t, 1);
}
static void check_fifo(bool serialized) {
    entering("check_fifo");
    static const char *const paths[] = {"tasks-main.l", "tasks-twice.l"};
    Context *owner = context(); if (setjmp(owner->failure)) failed("FIFO program was rejected");
    Fixture x; reset(&x);
    add_string(&x, 0, "a"); add_string(&x, 1, "b");
    Fn main = at(&x, TY_INT, "main", paths[0]), worker = at(&x, TY_INT, "twice", paths[1]);
    twice(worker);
    type(main, 0, TY_STRING); type(main, 1, TY_STRING);
    emit(main, OP_CONST, 0, 0, 0, 0); emit(main, OP_CONST, 1, 1, 0, 0);
    type(main, 2, TY_INT); type(main, 3, TY_INT); type(main, 4, TY_INT);
    emit(main, OP_SPAWN, 2, 1, argument(main, 0), 1);
    emit(main, OP_SPAWN, 3, 1, argument(main, 1), 1);
    emit(main, OP_WRITE_STRING, L_NONE, 0, 0, 0);
    emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(main, OP_WRITE_STRING, L_NONE, 1, 0, 0);
    emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(main, OP_JOIN, L_NONE, 2, 1, 0); emit(main, OP_JOIN, L_NONE, 3, 1, 0);
    emit(main, OP_ADD, 4, 2, 3, 0); returns(main, 4);
    /* main writes, spawns 1 and 2, writes and yields; each worker writes, yields and writes; main rejoins. */
    const uint32_t order[] = {0,0,0,1,0,2,0,3,0,4,0,5, 1,0,1,1,1,2, 1,0,1,1,1,2, 0,6,0,7, 1,3,1,4,1,5, 1,3,1,4,1,5,
                              0,8,0,9,0,10,0,11};
    Trace trace = {0};
    for (uint32_t n = 0; n < sizeof(order) / sizeof(*order); n += 2) step(&trace, order[n], order[n + 1]);
    Program *p = load(owner, &x, serialized);
    Context *execution = context();
    /* Output: main a, worker 1 a, worker 2 b, main b, worker 1 a, worker 2 b; ids 1 and 2 sum to 3. */
    if (execute(execution, p, record, &trace, 0, NULL, "aabbab") != 3) failed("spawn ids differ");
    if (trace.seen != trace.count) failed("FIFO trace ended early");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}

/* Yields with nothing else to run continue immediately, in main and in a task. */
static void check_yield_alone(void) {
    entering("check_yield_alone");
    Context *owner = context(); if (setjmp(owner->failure)) failed("yield program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL), worker = at(&x, TY_INT, "lonely", NULL);
    emit(worker, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE); integer(worker, 0, 3); returns(worker, 0);
    for (uint32_t r = 0; r < 4; ++r) type(main, r, TY_INT);
    integer(main, 0, 40);
    emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(main, OP_SPAWN, 1, 1, 0, 0);
    emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(main, OP_JOIN, 2, 1, 1, 0); emit(main, OP_ADD, 3, 0, 2, 0); returns(main, 3);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    /* main yields alone, spawns and yields; the task yields back to main; main's join blocks until the
       task has returned, then runs again when main resumes. */
    Trace trace = {0};
    const uint32_t order[] = {0,0, 0,1, 0,2, 0,3, 1,0, 0,4, 1,1, 1,2, 0,4, 0,5, 0,6};
    for (uint32_t n = 0; n < sizeof(order) / sizeof(*order); n += 2) step(&trace, order[n], order[n + 1]);
    Context *execution = context();
    if (execute(execution, p, record, &trace, 0, NULL, NULL) != 43) failed("lonely yield result differs");
    if (trace.seen != trace.count) failed("lonely yield trace ended early");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}

/* int work(): yield, then return 5. Main blocks in join until it finishes, then copies the result. */
static void check_join_unfinished(void) {
    entering("check_join_unfinished");
    Context *owner = context(); if (setjmp(owner->failure)) failed("blocking join program was rejected");
    Fixture x; reset(&x);
    add_string(&x, 0, "w"); add_string(&x, 1, "m");
    Fn main = at(&x, TY_INT, "main", NULL), work = at(&x, TY_INT, "work", NULL);
    type(work, 0, TY_STRING); type(work, 1, TY_INT);
    emit(work, OP_CONST, 0, 0, 0, 0); emit(work, OP_WRITE_STRING, L_NONE, 0, 0, 0);
    emit(work, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(work, OP_WRITE_STRING, L_NONE, 0, 0, 0); integer(work, 1, 5); returns(work, 1);
    type(main, 0, TY_INT); type(main, 1, TY_INT); type(main, 2, TY_STRING);
    emit(main, OP_SPAWN, 0, 1, 0, 0);
    emit(main, OP_JOIN, 1, 0, 1, 0);
    emit(main, OP_CONST, 2, 1, 0, 0); emit(main, OP_WRITE_STRING, L_NONE, 2, 0, 0);
    returns(main, 1);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    Context *execution = context();
    if (execute(execution, p, NULL, NULL, 0, NULL, "wwm") != 5) failed("blocking join result differs");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}

/* Joins may discard results: void tasks and ignored int results. */
static void check_join_discard(void) {
    entering("check_join_discard");
    Context *owner = context(); if (setjmp(owner->failure)) failed("discard program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL), quiet = at(&x, TY_VOID, "quiet", NULL), noisy = at(&x, TY_INT, "noisy", NULL);
    emit(quiet, OP_RETURN, 0, L_NONE, 0, 0);
    integer(noisy, 0, 3); returns(noisy, 0);
    integer(main, 0, 1); type(main, 1, TY_INT); type(main, 2, TY_INT);
    emit(main, OP_SPAWN, 1, 1, 0, 0);
    emit(main, OP_SPAWN, 2, 2, 0, 0);
    emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(main, OP_JOIN, L_NONE, 1, 1, 0);
    emit(main, OP_JOIN, L_NONE, 2, 2, 0);
    emit(main, OP_ADD, 3, 1, 2, 0); type(main, 3, TY_INT);
    returns(main, 3);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    if (execute(execution, p, NULL, NULL, 0, NULL, NULL) != 3) failed("discarding join result differs");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
static void check_struct_results(void) {
    entering("check_struct_results");
    Context *owner = context(); if (setjmp(owner->failure)) failed("struct program was rejected");
    Fixture x; reset(&x);
    x.p.struct_count = 1; x.p.structs = &x.record;
    x.record = (IrStruct){"Point", 2, x.fields}; x.fields[0] = (IrField){"x", TY_INT}; x.fields[1] = (IrField){"y", TY_INT};
    Type point = TY_STRUCT;
    Fn main = at(&x, TY_INT, "main", NULL), make = at(&x, point, "make", NULL), both = at(&x, TY_INT, "both", NULL),
       change = at(&x, TY_INT, "change", NULL);
    param(make, 0, TY_INT);
    type(make, 0, TY_INT); type(make, 1, TY_INT); type(make, 2, TY_INT); type(make, 3, point);
    emit(make, OP_LOAD, 0, 0, 0, 0); integer(make, 1, 1); emit(make, OP_ADD, 2, 0, 1, 0);
    emit(make, OP_STRUCT, 3, argument(make, 0), 2, 0); argument(make, 2); returns(make, 3);
    param(both, 0, TY_INT); param(both, 1, point);
    type(both, 0, TY_INT); type(both, 1, point); type(both, 2, TY_INT); type(both, 3, TY_INT);
    type(both, 4, TY_INT); type(both, 5, TY_INT);
    emit(both, OP_LOAD, 0, 0, 0, 0); emit(both, OP_LOAD, 1, 1, 0, 0);
    emit(both, OP_FIELD, 2, 1, 0, 0); emit(both, OP_FIELD, 3, 1, 1, 0);
    emit(both, OP_ADD, 4, 2, 3, 0); emit(both, OP_ADD, 5, 0, 4, 0); returns(both, 5);
    param(change, 0, point);
    type(change, 0, point); type(change, 1, TY_INT); type(change, 2, point); type(change, 3, TY_INT);
    emit(change, OP_LOAD, 0, 0, 0, 0); integer(change, 1, 99);
    emit(change, OP_FIELD_STORE, 0, 1, 0, 0); emit(change, OP_LOAD, 2, 0, 0, 0);
    emit(change, OP_FIELD, 3, 2, 0, 0); returns(change, 3);
    for (uint32_t r = 0; r < 17; ++r) type(main, r, TY_INT);
    type(main, 4, point); type(main, 7, point);
    integer(main, 0, 30);
    emit(main, OP_SPAWN, 1, 1, argument(main, 0), 1);
    integer(main, 2, 5); integer(main, 3, 6);
    emit(main, OP_STRUCT, 4, argument(main, 2), 2, 0); argument(main, 3);
    emit(main, OP_SPAWN, 5, 2, argument(main, 2), 2); argument(main, 4);
    emit(main, OP_SPAWN, 6, 3, argument(main, 4), 1);
    emit(main, OP_JOIN, 7, 1, 1, 0); emit(main, OP_JOIN, 8, 5, 2, 0); emit(main, OP_JOIN, 9, 6, 3, 0);
    emit(main, OP_FIELD, 10, 7, 0, 0); emit(main, OP_FIELD, 11, 7, 1, 0); emit(main, OP_FIELD, 12, 4, 0, 0);
    emit(main, OP_ADD, 13, 10, 11, 0); emit(main, OP_ADD, 14, 13, 8, 0);
    emit(main, OP_ADD, 15, 14, 9, 0); emit(main, OP_ADD, 16, 15, 12, 0); returns(main, 16);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    Context *execution = context();
    /* make(30) = {30,31}; both(5,{5,6}) = 16; change({5,6}) = 99 while the caller's copy stays 5. */
    int32_t value = execute(execution, p, NULL, NULL, 0, NULL, NULL);
    if (value != 30 + 31 + 16 + 99 + 5) failed("struct task results differ");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}

/* int deep(int n): yields at the bottom, then returns n. Each task has its own 256-frame limit. */
static void deep_function(Fn t, uint32_t index) {
    param(t, 0, TY_INT);
    for (uint32_t r = 0; r < 8; ++r) type(t, r, TY_INT);
    emit(t, OP_LOAD, 0, 0, 0, 0); integer(t, 1, 0); emit(t, OP_EQ, 2, 0, 1, 0); type(t, 2, TY_BOOL);
    emit(t, OP_BRANCH, 0, 2, 4, 6);
    emit(t, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE); returns(t, 1);
    integer(t, 3, 1); emit(t, OP_SUB, 4, 0, 3, 0);
    emit(t, OP_CALL, 5, index, argument(t, 4), 1);
    integer(t, 6, 1); emit(t, OP_ADD, 7, 5, 6, 0); returns(t, 7);
}
/* Two tasks are 151 frames deep at once, which a single shared depth limit would reject. */
static void check_depth_shared(void) {
    entering("check_depth_shared");
    Context *owner = context(); if (setjmp(owner->failure)) failed("depth program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", "tasks-main.l"), deep = at(&x, TY_INT, "deep", "tasks-deep.l");
    deep_function(deep, 1);
    for (uint32_t r = 0; r < 7; ++r) type(main, r, TY_INT);
    integer(main, 0, 150);
    emit(main, OP_SPAWN, 1, 1, argument(main, 0), 1);
    emit(main, OP_SPAWN, 2, 1, argument(main, 0), 1);
    emit(main, OP_JOIN, 3, 1, 1, 0); emit(main, OP_JOIN, 4, 2, 1, 0);
    emit(main, OP_ADD, 5, 3, 4, 0); emit(main, OP_ADD, 6, 5, 0, 0); returns(main, 6);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    Context *execution = context();
    int32_t value = execute(execution, p, trace_events, NULL, 0, NULL, NULL);
    if (value != 450) { fprintf(stderr, "depth value %d\n", value); failed("per-task depth result differs"); }
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* A task may recurse to the full depth while main sits two frames deep; one more frame traps in the task. */
static void check_depth_limit(int n) {
    entering("check_depth_limit");
    Context *owner = context(); if (setjmp(owner->failure)) failed("depth limit program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", "tasks-main.l"), hold = at(&x, TY_INT, "hold", "tasks-hold.l"),
       deep = at(&x, TY_INT, "deep", "tasks-deep.l");
    deep_function(deep, 2);
    param(hold, 0, TY_INT);
    type(hold, 0, TY_INT); type(hold, 1, TY_INT); type(hold, 2, TY_INT);
    emit(hold, OP_LOAD, 0, 0, 0, 0);
    emit(hold, OP_SPAWN, 1, 2, argument(hold, 0), 1);
    emit(hold, OP_JOIN, 2, 1, 2, 0); returns(hold, 2);
    integer(main, 0, n); type(main, 1, TY_INT); emit(main, OP_CALL, 1, 1, argument(main, 0), 1); returns(main, 1);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    Context *execution = context();
    if (n < (int)L_MAX_DEPTH) {
        if (execute(execution, p, NULL, NULL, 0, NULL, NULL) != n) failed("task depth limit differs");
    } else {
        /* The trapping call is instruction 8 of deep, line 9. */
        execute(execution, p, NULL, NULL, 70, "tasks-deep.l:9:7: error: VM trap: call depth limit exceeded (256)", NULL);
    }
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}

/* Mutual joins deadlock once the last runnable task has blocked. */
static void check_mutual_join(void) {
    entering("check_mutual_join");
    Context *owner = context(); if (setjmp(owner->failure)) failed("mutual join program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", "tasks-main.l"), first = at(&x, TY_INT, "first", "tasks-first.l"),
       second = at(&x, TY_INT, "second", "tasks-second.l");
    integer(first, 0, 2); emit(first, OP_JOIN, L_NONE, 0, 2, 0); integer(first, 1, 1); returns(first, 1);
    integer(second, 0, 1); emit(second, OP_JOIN, L_NONE, 0, 1, 0); integer(second, 1, 1); returns(second, 1);
    for (uint32_t r = 0; r < 3; ++r) type(main, r, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0); emit(main, OP_SPAWN, 1, 2, 0, 0);
    integer(main, 2, 1); emit(main, OP_JOIN, L_NONE, 2, 1, 0);
    returns(main, 2);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    /* first blocks on second, then second blocks on first with an empty queue: line 2 of second. */
    execute(execution, p, NULL, NULL, 70, "tasks-second.l:2:7: error: VM trap: deadlock: all remaining tasks are blocked", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
static void check_self_join(void) {
    entering("check_self_join");
    Context *owner = context(); if (setjmp(owner->failure)) failed("self join program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", "tasks-main.l");
    integer(main, 0, 0); emit(main, OP_JOIN, L_NONE, 0, 0, 0); returns(main, 0);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    execute(execution, p, NULL, NULL, 70, "tasks-main.l:2:7: error: VM trap: deadlock: all remaining tasks are blocked", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* A join that blocks while another task is runnable is legal; the deadlock surfaces when that task ends. */
static void check_deferred_deadlock(void) {
    entering("check_deferred_deadlock");
    Context *owner = context(); if (setjmp(owner->failure)) failed("deferred deadlock program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", "tasks-main.l"), first = at(&x, TY_INT, "first", "tasks-first.l"),
       second = at(&x, TY_INT, "second", "tasks-second.l"), bystander = at(&x, TY_INT, "bystander", "tasks-bystander.l");
    integer(first, 0, 2); emit(first, OP_JOIN, L_NONE, 0, 2, 0); integer(first, 1, 1); returns(first, 1);
    integer(second, 0, 1); emit(second, OP_JOIN, L_NONE, 0, 1, 0); integer(second, 1, 1); returns(second, 1);
    integer(bystander, 0, 9); returns(bystander, 0);
    for (uint32_t r = 0; r < 4; ++r) type(main, r, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0); emit(main, OP_SPAWN, 1, 2, 0, 0); emit(main, OP_SPAWN, 2, 3, 0, 0);
    integer(main, 3, 1); emit(main, OP_JOIN, L_NONE, 3, 1, 0);
    returns(main, 3);
    /* main blocks on first; first blocks on second; second blocks on first while the bystander still runs. */
    Program *p = load(owner, &x, false);
    Context *execution = context();
    execute(execution, p, NULL, NULL, 70, "tasks-second.l:2:7: error: VM trap: deadlock: all remaining tasks are blocked", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* The most recent blocker wakes and finishes before the deadlock surfaces:
   the trap must fall back to a still-blocked task (main), not the stale slot. */
static void check_stale_last_blocked(void) {
    entering("check_stale_last_blocked");
    Context *owner = context(); if (setjmp(owner->failure)) failed("stale blocker program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", "tasks-main.l"), fx = at(&x, TY_INT, "fx", "tasks-fx.l"),
       fy = at(&x, TY_INT, "fy", "tasks-fy.l"), fa = at(&x, TY_INT, "fa", "tasks-fa.l"),
       ft = at(&x, TY_INT, "ft", "tasks-ft.l");
    integer(fx, 0, 2); emit(fx, OP_JOIN, L_NONE, 0, 2, 0); integer(fx, 1, 1); returns(fx, 1);
    integer(fy, 0, 1); emit(fy, OP_JOIN, L_NONE, 0, 1, 0); integer(fy, 1, 1); returns(fy, 1);
    integer(fa, 0, 4); emit(fa, OP_JOIN, L_NONE, 0, 4, 0); integer(fa, 1, 1); returns(fa, 1);
    integer(ft, 0, 4); returns(ft, 0);
    for (uint32_t r = 0; r < 5; ++r) type(main, r, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0); emit(main, OP_SPAWN, 1, 2, 0, 0);
    emit(main, OP_SPAWN, 2, 3, 0, 0); emit(main, OP_SPAWN, 3, 4, 0, 0);
    integer(main, 4, 1); emit(main, OP_JOIN, L_NONE, 4, 1, 0); returns(main, 4);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    execute(execution, p, NULL, NULL, 70, "tasks-main.l:6:7: error: VM trap: deadlock: all remaining tasks are blocked", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
static void check_unknown_task(int32_t id) {
    entering("check_unknown_task");
    Context *owner = context(); if (setjmp(owner->failure)) failed("unknown task program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL);
    integer(main, 0, id); emit(main, OP_JOIN, L_NONE, 0, 0, 0); returns(main, 0);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    execute(execution, p, NULL, NULL, 70, "VM trap: unknown task", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
static void check_joined_twice(void) {
    entering("check_joined_twice");
    Context *owner = context(); if (setjmp(owner->failure)) failed("rejoined program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL), work = at(&x, TY_INT, "work", NULL);
    integer(work, 0, 4); returns(work, 0);
    for (uint32_t r = 0; r < 2; ++r) type(main, r, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0); emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(main, OP_JOIN, 1, 0, 1, 0); emit(main, OP_JOIN, L_NONE, 0, 1, 0);
    returns(main, 1);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    Context *execution = context();
    execute(execution, p, NULL, NULL, 70, "VM trap: unknown task", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
static void check_function_mismatch(bool finished) {
    entering("check_function_mismatch");
    Context *owner = context(); if (setjmp(owner->failure)) failed("mismatch program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL), work = at(&x, TY_INT, "work", NULL), other = at(&x, TY_INT, "other", NULL);
    integer(work, 0, 4); returns(work, 0); integer(other, 0, 5); returns(other, 0);
    type(main, 0, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0);
    if (finished) emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    emit(main, OP_JOIN, L_NONE, 0, 2, 0); returns(main, 0);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    execute(execution, p, NULL, NULL, 70, "VM trap: task function mismatch", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* A second waiter resumes after the first join released the task, and reports it as unknown. */
static void check_two_waiters(bool main_returns) {
    entering("check_two_waiters");
    Context *owner = context(); if (setjmp(owner->failure)) failed("two-waiter program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL), work = at(&x, TY_INT, "work", NULL), waiter = at(&x, TY_INT, "waiter", NULL);
    emit(work, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE); integer(work, 0, 5); returns(work, 0);
    integer(waiter, 0, 1); emit(waiter, OP_JOIN, L_NONE, 0, 1, 0); integer(waiter, 1, 0); returns(waiter, 1);
    for (uint32_t r = 0; r < 4; ++r) type(main, r, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0); emit(main, OP_SPAWN, 1, 2, 0, 0);
    integer(main, 2, 1); emit(main, OP_JOIN, 3, 2, 1, 0);
    if (!main_returns) emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    returns(main, 3);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    Context *execution = context();
    if (main_returns) {
        if (execute(execution, p, NULL, NULL, 0, NULL, NULL) != 5) failed("first waiter result differs");
    } else execute(execution, p, NULL, NULL, 70, "VM trap: unknown task", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* Task 0 is main: a task may wait on it, but waits forever once nothing else can run. */
static void check_join_main(bool main_waits) {
    entering("check_join_main");
    Context *owner = context(); if (setjmp(owner->failure)) failed("main join program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", "tasks-main.l"), child = at(&x, TY_INT, "child", "tasks-child.l");
    integer(child, 0, 0); emit(child, OP_JOIN, L_NONE, 0, 0, 0); integer(child, 1, 1); returns(child, 1);
    type(main, 0, TY_INT); type(main, 1, TY_INT);
    if (main_waits) type(main, 2, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0);
    if (main_waits) { integer(main, 1, 1); emit(main, OP_JOIN, L_NONE, 1, 1, 0); }
    else emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    integer(main, main_waits ? 2 : 1, 9); returns(main, main_waits ? 2 : 1);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    if (main_waits) execute(execution, p, NULL, NULL, 70, "tasks-child.l:2:7: error: VM trap: deadlock", NULL);
    else if (execute(execution, p, NULL, NULL, 0, NULL, NULL) != 9) failed("join on main result differs");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}

/* Spawns in a loop: 255 live tasks fit, the 256th traps; joined tasks free their slot while ids keep growing. */
static void spawn_loop(Fixture *x, uint32_t limit, bool join) {
    Fn main = at(x, TY_INT, "main", NULL), nop = at(x, TY_VOID, "nop", NULL);
    emit(nop, OP_RETURN, 0, L_NONE, 0, 0);
    param(main, 0, TY_INT); param(main, 1, TY_INT); main.f->parameter_count = 0;
    uint32_t r[9]; for (uint32_t n = 0; n < 9; ++n) { r[n] = n; type(main, n, TY_INT); }
    integer(main, r[0], 0); emit(main, OP_STORE, 0, r[0], 0, 0); emit(main, OP_STORE, 1, r[0], 0, 0);
    emit(main, OP_LOAD, r[1], 0, 0, 0); integer(main, r[2], (int32_t)limit); emit(main, OP_LT, r[3], r[1], r[2], 0);
    type(main, r[3], TY_BOOL);
    emit(main, OP_BRANCH, 0, r[3], 7, join ? 15 : 14);
    emit(main, OP_SPAWN, r[4], 1, 0, 0); emit(main, OP_STORE, 1, r[4], 0, 0);
    if (join) emit(main, OP_JOIN, L_NONE, r[4], 1, 0);
    emit(main, OP_LOAD, r[5], 0, 0, 0); integer(main, r[6], 1); emit(main, OP_ADD, r[7], r[5], r[6], 0);
    emit(main, OP_STORE, 0, r[7], 0, 0); emit(main, OP_JUMP, 0, 3, 0, 0);
    emit(main, OP_LOAD, r[8], 1, 0, 0); returns(main, r[8]);
}
static void limit_case(unsigned n) {
    entering("limit_case");
    static const struct { uint32_t limit; bool join; int status; int32_t result; } cases[] = {
        {255, false, 0, 255}, {256, false, 70, 0}, {L_MAX_TASKS * 2 + 44, true, 0, L_MAX_TASKS * 2 + 44}};
    Context *owner = context(); if (setjmp(owner->failure)) failed("task limit program was rejected");
    Fixture x; reset(&x); spawn_loop(&x, cases[n].limit, cases[n].join);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    int32_t result = execute(execution, p, NULL, NULL, cases[n].status, cases[n].status ? "VM trap: task limit exceeded (256)" : NULL, NULL);
    if (!cases[n].status && result != cases[n].result) failed("spawn loop result differs");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
static void check_task_limit(void) {
    entering("check_task_limit");
    for (unsigned n = 0; n < 3; ++n) limit_case(n);
}

/* Static cells are shared: three tasks and a direct call interleave increments. */
static void check_statics(bool twice_run) {
    entering("check_statics");
    Context *owner = context(); if (setjmp(owner->failure)) failed("static program was rejected");
    Fixture x; reset(&x);
    x.p.global_count = 1; x.p.globals = x.globals; x.globals[0] = (IrGlobal){"count", TY_INT, 0, 0};
    Fn main = at(&x, TY_INT, "main", NULL), bump = at(&x, TY_INT, "bump", NULL);
    for (uint32_t r = 0; r < 3; ++r) type(bump, r, TY_INT);
    emit(bump, OP_GLOBAL_LOAD, 0, 0, 0, 0); integer(bump, 1, 1); emit(bump, OP_ADD, 2, 0, 1, 0);
    emit(bump, OP_GLOBAL_STORE, 0, 2, 0, 0); emit(bump, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE); returns(bump, 0);
    for (uint32_t r = 0; r < 11; ++r) type(main, r, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0); emit(main, OP_SPAWN, 1, 1, 0, 0);
    emit(main, OP_CALL, 2, 1, 0, 0);
    emit(main, OP_JOIN, 3, 0, 1, 0); emit(main, OP_JOIN, 4, 1, 1, 0);
    emit(main, OP_ADD, 5, 2, 3, 0); emit(main, OP_ADD, 6, 5, 4, 0);
    emit(main, OP_GLOBAL_LOAD, 7, 0, 0, 0); integer(main, 8, 10); emit(main, OP_MUL, 9, 7, 8, 0);
    emit(main, OP_ADD, 10, 9, 6, 0); returns(main, 10);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    Context *execution = context();
    for (unsigned run = 0; run < (twice_run ? 2u : 1u); ++run)
        if (execute(execution, p, NULL, NULL, 0, NULL, NULL) != 33) failed("shared static result differs");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* A task that bumped a static traps; the next execution starts from fresh statics. */
static void check_trap_retry(void) {
    entering("check_trap_retry");
    Context *owner = context(); if (setjmp(owner->failure)) failed("retry program was rejected");
    Fixture x; reset(&x);
    x.p.global_count = 1; x.p.globals = x.globals; x.globals[0] = (IrGlobal){"count", TY_INT, 7, 0};
    Fn main = at(&x, TY_INT, "main", "tasks-main.l"), breaker = at(&x, TY_INT, "breaker", "tasks-breaker.l"),
       check = at(&x, TY_INT, "check", "tasks-check.l");
    for (uint32_t r = 0; r < 3; ++r) type(breaker, r, TY_INT);
    emit(breaker, OP_GLOBAL_LOAD, 0, 0, 0, 0); integer(breaker, 1, 1); emit(breaker, OP_ADD, 2, 0, 1, 0);
    emit(breaker, OP_GLOBAL_STORE, 0, 2, 0, 0); emit(breaker, OP_TRAP, 0, 0, 0, 0);
    type(main, 0, TY_INT); type(main, 1, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0); integer(main, 1, 1); emit(main, OP_JOIN, L_NONE, 1, 1, 0); returns(main, 1);
    type(check, 0, TY_INT); emit(check, OP_GLOBAL_LOAD, 0, 0, 0, 0); returns(check, 0);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    execute(execution, p, NULL, NULL, 70, "tasks-breaker.l:5:7: error: VM trap: trap", NULL);
    Program fresh = *p; fresh.entry = 2; verify(owner, &fresh);
    if (execute(execution, &fresh, NULL, NULL, 0, NULL, NULL) != 7) failed("statics were not reset after a trap");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* A trap in a task reports that task's source; a trap in main after a switch still reports main. */
static void check_trap_location(bool in_task) {
    entering("check_trap_location");
    Context *owner = context(); if (setjmp(owner->failure)) failed("trap location program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", "tasks-main.l"), breaker = at(&x, TY_INT, "breaker", "tasks-breaker.l");
    type(breaker, 0, TY_INT); type(breaker, 1, TY_INT); type(breaker, 2, TY_INT);
    integer(breaker, 0, 0); integer(breaker, 1, 1); emit(breaker, OP_DIV, 2, 1, 0, 0); returns(breaker, 2);
    type(main, 0, TY_INT); type(main, 1, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0);
    if (in_task) { integer(main, 1, 1); emit(main, OP_JOIN, L_NONE, 1, 1, 0); returns(main, 1); }
    else {
        type(main, 2, TY_INT); type(main, 3, TY_INT);
        integer(main, 1, 0); integer(main, 2, 1); emit(main, OP_DIV, 3, 2, 1, 0); returns(main, 3);
    }
    Program *p = load(owner, &x, false);
    Context *execution = context();
    execute(execution, p, NULL, NULL, 70, in_task ? "tasks-breaker.l:3:7: error: VM trap: division by zero" :
        "tasks-main.l:4:7: error: VM trap: division by zero", NULL);
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* Main ends while two tasks are 41 frames deep; their storage is released. */
static void check_main_leaves(void) {
    entering("check_main_leaves");
    Context *owner = context(); if (setjmp(owner->failure)) failed("unfinished task program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL), deep = at(&x, TY_INT, "deep", NULL);
    deep_function(deep, 1);
    for (uint32_t r = 0; r < 4; ++r) type(main, r, TY_INT);
    integer(main, 0, 40);
    emit(main, OP_SPAWN, 1, 1, argument(main, 0), 1);
    emit(main, OP_SPAWN, 2, 1, argument(main, 0), 1);
    emit(main, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE);
    integer(main, 3, 7); returns(main, 3);
    Program *p = load(owner, &x, false);
    Context *execution = context();
    if (execute(execution, p, NULL, NULL, 0, NULL, NULL) != 7) failed("main result differs with unfinished tasks");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* The instruction budget is one counter: exactly L_MAX_STEPS events precede the trap in the spinner. */
static void check_shared_budget(void) {
    entering("check_shared_budget");
    Context *owner = context(); if (setjmp(owner->failure)) failed("budget program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL), spin = at(&x, TY_VOID, "spin", NULL);
    emit(spin, OP_YIELD, L_NONE, L_NONE, L_NONE, L_NONE); emit(spin, OP_JUMP, 0, 0, 0, 0);
    param(main, 0, TY_INT); main.f->parameter_count = 0;
    for (uint32_t r = 0; r < 8; ++r) type(main, r, TY_INT);
    integer(main, 0, 0); emit(main, OP_STORE, 0, 0, 0, 0);
    emit(main, OP_LOAD, 1, 0, 0, 0); integer(main, 2, 1000000); emit(main, OP_LT, 3, 1, 2, 0); type(main, 3, TY_BOOL);
    emit(main, OP_BRANCH, 0, 3, 6, 11);
    emit(main, OP_LOAD, 4, 0, 0, 0); integer(main, 5, 1); emit(main, OP_ADD, 6, 4, 5, 0);
    emit(main, OP_STORE, 0, 6, 0, 0); emit(main, OP_JUMP, 0, 2, 0, 0);
    emit(main, OP_SPAWN, 7, 1, 0, 0); emit(main, OP_JOIN, L_NONE, 7, 1, 0); returns(main, 0);
    Program *p = load(owner, &x, false);
    Count count = {.spinner = 1};
    Context *execution = context();
    execute(execution, p, count_events, &count, 70, "VM trap: instruction limit exceeded", NULL);
    if (count.instructions != L_MAX_STEPS || count.last.kind != VM_INSTRUCTION || count.last.function != 1)
        failed("instruction budget was not shared across tasks");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}
/* Events from both tasks interleave in execution order; a blocking join is observed again when it resumes. */
static void check_observer_switch(void) {
    entering("check_observer_switch");
    Context *owner = context(); if (setjmp(owner->failure)) failed("observer program was rejected");
    Fixture x; reset(&x);
    Fn main = at(&x, TY_INT, "main", NULL), work = at(&x, TY_INT, "work", NULL);
    type(work, 0, TY_BOOL); type(work, 1, TY_BOOL); type(work, 2, TY_BOOL); type(work, 3, TY_INT); type(work, 4, TY_INT);
    emit(work, OP_CONST, 0, 1, 0, 0); emit(work, OP_CONST, 1, 0, 0, 0); emit(work, OP_EQ, 2, 0, 1, 0);
    emit(work, OP_BRANCH, 0, 2, 4, 6); integer(work, 3, 100); returns(work, 3); integer(work, 4, 5); returns(work, 4);
    type(main, 0, TY_INT); type(main, 1, TY_INT); type(main, 2, TY_INT);
    emit(main, OP_SPAWN, 0, 1, 0, 0); emit(main, OP_JOIN, 1, 0, 1, 0); emit(main, OP_ADD, 2, 1, 0, 0); returns(main, 2);
    x.join_result = true;
    Program *p = load(owner, &x, false);
    /* main spawns and blocks in join; work branches; main's join is observed again when it resumes. */
    Trace trace = {0};
    step(&trace, 0, 0); step(&trace, 0, 1);
    step(&trace, 1, 0); step(&trace, 1, 1); step(&trace, 1, 2); step(&trace, 1, 3); branch(&trace, 1, 3, 1);
    step(&trace, 1, 6); step(&trace, 1, 7);
    step(&trace, 0, 1); step(&trace, 0, 2); step(&trace, 0, 3);
    Context *execution = context();
    if (execute(execution, p, record, &trace, 0, NULL, NULL) != 6) failed("observer switch result differs");
    if (trace.seen != trace.count) failed("observer switch trace ended early");
    cleanup(execution); free(execution); cleanup(owner); free(owner);
}

int main(void) {
    report_fd = dup(2);
    check_fifo(false); check_fifo(true);
    check_yield_alone(); check_join_unfinished(); check_join_discard(); check_struct_results();
    check_depth_shared(); check_depth_limit(255); check_depth_limit(256);
    check_mutual_join(); check_self_join(); check_deferred_deadlock();
    check_unknown_task(5); check_unknown_task(-1); check_joined_twice(); check_stale_last_blocked();
    check_function_mismatch(false); check_function_mismatch(true);
    check_two_waiters(true); check_two_waiters(false);
    check_join_main(true); check_join_main(false);
    check_task_limit(); check_statics(false); check_statics(true); check_trap_retry();
    check_trap_location(true); check_trap_location(false); check_main_leaves(); check_shared_budget(); check_observer_switch();
    remove("build/tasks.lbc");
    printf("tasks: %zu scheduler cases passed\n", cases);
    return 0;
}
