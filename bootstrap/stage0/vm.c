#include "l.h"

#include <string.h>

/* Frames are explicit so the scheduler can suspend any task between two instructions. */
typedef struct {
    uint32_t function, pc; /* Executed code and the resume point. */
    const char *filename; /* Diagnostic path while the frame is current. */
    Instruction callsite; /* Call or spawn that created the frame; depth traps report it. */
    int32_t *result; /* Caller register or task cell receiving the return value; NULL discards it. */
    uint32_t *reg_offsets, *offsets;
    int32_t *registers, *elements;
} Frame;

enum { TASK_FREE, TASK_RUNNING, TASK_RUNNABLE, TASK_BLOCKED, TASK_FINISHED };

typedef struct {
    Frame *frames;
    size_t capacity;
    uint32_t depth;
    uint32_t id, function, state;
    int32_t *result; /* Return value of a finished task, kept until it is joined. */
    uint32_t first_waiter, last_waiter; /* Slots blocked in task.join on this task, oldest first. */
    uint32_t next_waiter; /* Link in the waiter list of the joined task. */
} Task;

typedef struct {
    Context *ctx; const Program *program; uint64_t steps; int32_t *globals;
    uint32_t *global_offsets;
    FILE *input, *output, *error;
    VmObserver observer;
    void *observer_data;
    IrString *dyn_strings; unsigned char *dyn_arena; uint32_t dyn_count, dyn_bytes, epoch;
    Task tasks[L_MAX_TASKS]; /* Slot 0 is the main task. Free slots are reused; ids never are. */
    uint32_t live; /* Tasks that exist: main plus unfinished or finished-unjoined tasks. */
    uint32_t next_id;
    uint32_t current; /* Slot of the running task; it is never in the run queue. */
    uint32_t queue[L_MAX_TASKS]; /* FIFO of runnable slots. */
    uint32_t head, queued;
    uint32_t last_blocked; /* Slot that blocked most recently; a deadlock reports its join. */
} Vm;

static void observe(Vm *vm, VmEventKind kind, uint32_t function, uint32_t pc, uint32_t arm) {
    if (vm->observer) vm->observer(vm->observer_data, (VmEvent){kind, function, pc, arm});
}
static _Noreturn void trap(Vm *vm, Instruction i, const char *message) {
    vm->ctx->status = 70;
    fail(vm->ctx, i.line, i.column, "VM trap: %s", message);
}
/* Flush each write so buffered failures are reported by the operation that caused them. */
static void write_stream(Vm *vm, Instruction i, FILE *file, const void *text, uint32_t length) {
    size_t written = length ? fwrite(text, 1, length, file) : 0;
    if (written != length || ferror(file) || fflush(file) != 0) trap(vm, i, "output write failure");
}
static int32_t checked(Vm *vm, Instruction i, int64_t value) {
    if (value < INT32_MIN || value > INT32_MAX) trap(vm, i, "integer overflow");
    return (int32_t)value;
}
static uint32_t width(const Program *p, Type type) {
    return IS_STRUCT(type) ? p->structs[type - TY_STRUCT].field_count : 1;
}
static IrString vm_string(Vm *vm, Instruction i, int32_t value) {
    uint32_t cell = (uint32_t)value;
    if (cell & UINT32_C(0x80000000)) {
        uint32_t index = cell & UINT32_C(0x7fffff);
        if (((cell >> 23) & 0xff) != vm->epoch || index >= vm->dyn_count) trap(vm, i, "invalid dynamic string");
        return vm->dyn_strings[index];
    }
    if (cell >= vm->program->string_count) trap(vm, i, "invalid string value");
    return vm->program->strings[cell];
}
static uint32_t host_intern(HostCall *call, const unsigned char *bytes, uint32_t length) {
    Vm *vm = call->impl;
    if (length > L_MAX_STRING || (length && !bytes)) return UINT32_MAX;
    for (uint32_t n = 0; n < vm->dyn_count; ++n) {
        if (vm->dyn_strings[n].length == length &&
            (length == 0 || !memcmp(vm->dyn_strings[n].bytes, bytes, length)))
            return UINT32_C(0x80000000) | (vm->epoch << 23) | n;
    }
    if (vm->dyn_count >= L_MAX_STRINGS || length > L_MAX_STRING_BYTES - vm->dyn_bytes) return UINT32_MAX;
    /* No allocation here: table and arena are preallocated per execution, so
       interning can never fail by longjmping through the host frame (F6). */
    unsigned char *copy = vm->dyn_arena + vm->dyn_bytes;
    if (length) memcpy(copy, bytes, length);
    vm->dyn_strings[vm->dyn_count] = (IrString){length, copy};
    vm->dyn_bytes += length;
    return UINT32_C(0x80000000) | (vm->epoch << 23) | vm->dyn_count++;
}
static int32_t host_copy(HostCall *call, int32_t value, unsigned char *dst, uint32_t cap) {
    Vm *vm = call->impl;
    uint32_t cell = (uint32_t)value;
    IrString string;
    if (cell & UINT32_C(0x80000000)) {
        uint32_t index = cell & UINT32_C(0x7fffff);
        if (((cell >> 23) & 0xff) != vm->epoch || index >= vm->dyn_count) return -1;
        string = vm->dyn_strings[index];
    } else {
        if (cell >= vm->program->string_count) return -1;
        string = vm->program->strings[cell];
    }
    if (!dst || cap < string.length) return -1;
    if (string.length) memcpy(dst, string.bytes, string.length);
    return (int32_t)string.length;
}
static HostBinding *find_host(Context *ctx, const char *name) {
    for (uint32_t j = 0; j < ctx->host_count; ++j)
        if (!strcmp(ctx->hosts[j].name, name)) return &ctx->hosts[j];
    return NULL;
}
static void validate_value(Vm *vm, Instruction i, Type type, const int32_t *cells) {
    if (type == TY_BOOL && (uint32_t)cells[0] > 1) trap(vm, i, "host result bool out of range");
    if (type == TY_BYTE && (uint32_t)cells[0] > 255) trap(vm, i, "host result byte out of range");
    if (IS_ENUM(type)) {
        const IrEnum *e = &vm->program->enums[type - TY_ENUM];
        bool found = false;
        for (uint32_t j = 0; j < e->member_count; ++j)
            if ((uint32_t)e->members[j].value == (uint32_t)cells[0]) found = true;
        if (!found) trap(vm, i, "host result enum value is not a declared member");
    }
    if (type == TY_STRING) (void)vm_string(vm, i, cells[0]);
    if (IS_STRUCT(type)) {
        const IrStruct *record = &vm->program->structs[type - TY_STRUCT];
        for (uint32_t j = 0; j < record->field_count; ++j)
            validate_value(vm, i, record->fields[j].type, cells + j);
    }
}
static int32_t host_view(HostCall *call, int32_t value, const unsigned char **bytes, uint32_t *length) {
    if (!bytes || !length) return -1;
    Vm *vm = call->impl;
    uint32_t cell = (uint32_t)value;
    IrString string;
    if (cell & UINT32_C(0x80000000)) {
        uint32_t index = cell & UINT32_C(0x7fffff);
        if (((cell >> 23) & 0xff) != vm->epoch || index >= vm->dyn_count) return -1;
        string = vm->dyn_strings[index];
    } else {
        if (cell >= vm->program->string_count) return -1;
        string = vm->program->strings[cell];
    }
    *bytes = string.bytes; *length = string.length;
    return 0;
}
static Frame *top(const Task *task) { return &task->frames[task->depth - 1]; }
static void enqueue(Vm *vm, uint32_t slot) {
    vm->queue[(vm->head + vm->queued) % L_MAX_TASKS] = slot; ++vm->queued;
}
static uint32_t dequeue(Vm *vm) {
    uint32_t slot = vm->queue[vm->head];
    vm->head = (vm->head + 1) % L_MAX_TASKS; --vm->queued;
    return slot;
}
static Task *lookup(Vm *vm, uint32_t id) {
    for (uint32_t slot = 0; slot < L_MAX_TASKS; ++slot)
        if (vm->tasks[slot].state != TASK_FREE && vm->tasks[slot].id == id) return &vm->tasks[slot];
    return NULL;
}
static void push(Vm *vm, Task *task, uint32_t index, const int32_t *args, int32_t *result, Instruction callsite) {
    if (task->depth >= L_MAX_DEPTH) trap(vm, callsite, "call depth limit exceeded (256)");
    const IrFunction *f = &vm->program->functions[index];
    if (f->source_path) vm->ctx->filename = f->source_path;
    if (task->depth == task->capacity) {
        size_t capacity = task->capacity * 2 + 8;
        Frame *frames = allocate(vm->ctx, capacity * sizeof(*frames));
        if (task->depth) memcpy(frames, task->frames, task->depth * sizeof(*frames));
        release(vm->ctx, task->frames);
        task->frames = frames; task->capacity = capacity;
    }
    uint32_t *reg_offsets = allocate(vm->ctx, f->register_count * sizeof(*reg_offsets));
    uint32_t register_cells = 0;
    for (uint32_t j = 0; j < f->register_count; ++j) {
        reg_offsets[j] = register_cells; register_cells += width(vm->program, f->registers[j]);
    }
    int32_t *registers = allocate(vm->ctx, register_cells * sizeof(*registers));
    /* Arrays and structs occupy disjoint regions; copying a value never creates aliases. */
    uint32_t total = 0;
    uint32_t *offsets = allocate(vm->ctx, f->slot_count * sizeof(*offsets));
    for (uint32_t j = 0; j < f->slot_count; ++j) {
        offsets[j] = total;
        total += f->slot_lengths[j] ? f->slot_lengths[j] : width(vm->program, f->slots[j]);
    }
    int32_t *elements = allocate(vm->ctx, total * sizeof(*elements));
    uint32_t argument_cells = 0;
    for (uint32_t j = 0; j < f->parameter_count; ++j) argument_cells += width(vm->program, f->slots[j]);
    if (argument_cells) memcpy(elements, args, argument_cells * sizeof(*elements));
    task->frames[task->depth++] = (Frame){index, 0, f->source_path ? f->source_path : vm->ctx->filename,
                                          callsite, result, reg_offsets, offsets, registers, elements};
    vm->ctx->filename = top(task)->filename;
}
static void pop(Vm *vm, Task *task) {
    Frame *frame = &task->frames[--task->depth];
    release(vm->ctx, frame->elements); release(vm->ctx, frame->offsets);
    release(vm->ctx, frame->registers); release(vm->ctx, frame->reg_offsets);
    if (task->depth) vm->ctx->filename = top(task)->filename;
}
static void discard(Vm *vm, Task *task) {
    while (task->depth) pop(vm, task);
    release(vm->ctx, task->frames); release(vm->ctx, task->result);
    task->frames = NULL; task->capacity = 0; task->result = NULL; task->state = TASK_FREE;
}
/* The oldest waiter resumes at the back of the run queue and re-executes its join. */
static void wake(Vm *vm, Task *task) {
    uint32_t slot = task->first_waiter;
    task->first_waiter = vm->tasks[slot].next_waiter;
    vm->tasks[slot].next_waiter = L_NONE;
    vm->tasks[slot].state = TASK_RUNNABLE;
    enqueue(vm, slot);
}

static void run(Vm *vm, int32_t *value) {
    push(vm, &vm->tasks[0], vm->program->entry, NULL, value, (Instruction){0});
    for (;;) {
        Task *task = &vm->tasks[vm->current];
        Frame *frame = top(task);
        const IrFunction *f = &vm->program->functions[frame->function];
        int32_t *registers = frame->registers, *elements = frame->elements;
        uint32_t *reg_offsets = frame->reg_offsets, *offsets = frame->offsets;
        uint32_t pc = frame->pc;
        Instruction i = f->code[pc];
        if (++vm->steps > (vm->ctx->step_limit ? vm->ctx->step_limit : L_MAX_STEPS)) trap(vm, i, "instruction limit exceeded");
        observe(vm, VM_INSTRUCTION, frame->function, pc, L_NONE);
        frame->pc = pc + 1;
        int32_t a, b;
#define R(n) registers[reg_offsets[(n)]]
        switch (i.op) {
        case OP_CONST:
            /* Define the bit-pattern conversion without implementation-defined unsigned-to-signed casts. */
            R(i.dst) = i.a <= INT32_MAX ? (int32_t)i.a : (int32_t)((int64_t)i.a - INT64_C(4294967296)); break;
        case OP_GLOBAL_LOAD: {
            uint32_t offset = vm->global_offsets[i.a];
            if (i.c) {
                uint32_t index = (uint32_t)R(i.b);
                if (index >= vm->program->globals[i.a].length) trap(vm, i, "static array index out of bounds");
                offset += index;
            }
            R(i.dst) = vm->globals[offset]; break;
        }
        case OP_GLOBAL_STORE: {
            uint32_t offset = vm->global_offsets[i.dst];
            if (i.c) {
                uint32_t index = (uint32_t)R(i.b);
                if (index >= vm->program->globals[i.dst].length) trap(vm, i, "static array index out of bounds");
                offset += index;
            }
            vm->globals[offset] = R(i.a); break;
        }
        case OP_STRUCT:
            for (uint32_t j = 0; j < i.b; ++j) registers[reg_offsets[i.dst] + j] = R(f->arguments[i.a + j]);
            break;
        case OP_FIELD: R(i.dst) = registers[reg_offsets[i.a] + i.b]; break;
        case OP_FIELD_STORE: elements[offsets[i.dst] + i.b] = R(i.a); break;
        case OP_TO_BYTE:
            if ((uint32_t)R(i.a) > 255) trap(vm, i, "byte conversion out of range (0..255)");
            R(i.dst) = R(i.a); break;
        case OP_TO_INT: R(i.dst) = R(i.a); break;
        case OP_STRING_LENGTH: R(i.dst) = (int32_t)vm_string(vm, i, R(i.a)).length; break;
        case OP_STRING_INDEX: {
            IrString string = vm_string(vm, i, R(i.a));
            if ((uint32_t)R(i.b) >= string.length) trap(vm, i, "string index out of bounds");
            R(i.dst) = string.bytes[R(i.b)]; break;
        }
        case OP_READ_BYTE: {
            int value = fgetc(vm->input);
            /* A failed stream is a trap; a spent stream yields the documented EOF value. */
            if (ferror(vm->input)) trap(vm, i, "input read failure");
            R(i.dst) = value == EOF ? -1 : value; break;
        }
        case OP_WRITE_BYTE: {
            unsigned char value = (unsigned char)R(i.a); /* Verified byte values are in 0..255. */
            write_stream(vm, i, vm->output, &value, 1); break;
        }
        case OP_WRITE_STRING: case OP_WRITE_ERROR: {
            IrString string = vm_string(vm, i, R(i.a));
            write_stream(vm, i, i.op == OP_WRITE_STRING ? vm->output : vm->error,
                string.bytes, string.length); break;
        }
        case OP_LOAD:
            if (!i.c) {
                memcpy(&R(i.dst), elements + offsets[i.a], width(vm->program, f->registers[i.dst]) * sizeof(int32_t));
            } else {
                /* Defense in depth: the verifier does not force a bounds_check in front of every access. */
                uint32_t index = (uint32_t)R(i.b);
                if (index >= f->slot_lengths[i.a]) trap(vm, i, "array index out of bounds");
                R(i.dst) = elements[offsets[i.a] + index];
            }
            break;
        case OP_STORE:
            if (!i.c) {
                memcpy(elements + offsets[i.dst], &R(i.a), width(vm->program, f->slots[i.dst]) * sizeof(int32_t));
            } else {
                uint32_t index = (uint32_t)R(i.b);
                if (index >= f->slot_lengths[i.dst]) trap(vm, i, "array index out of bounds");
                elements[offsets[i.dst] + index] = R(i.a);
            }
            break;
        case OP_ADD: R(i.dst) = checked(vm, i, (int64_t)R(i.a) + R(i.b)); break;
        case OP_SUB: R(i.dst) = checked(vm, i, (int64_t)R(i.a) - R(i.b)); break;
        case OP_MUL: R(i.dst) = checked(vm, i, (int64_t)R(i.a) * R(i.b)); break;
        case OP_DIV: case OP_REM:
            a = R(i.a); b = R(i.b);
            if (!b) trap(vm, i, "division by zero");
            /* int64_t division also avoids host UB for INT32_MIN / -1. */
            if (a == INT32_MIN && b == -1) trap(vm, i, "integer overflow");
            R(i.dst) = checked(vm, i, i.op == OP_DIV ? (int64_t)a / b : (int64_t)a % b); break;
        case OP_NEG: R(i.dst) = checked(vm, i, -(int64_t)R(i.a)); break;
        case OP_NOT: R(i.dst) = !R(i.a); break;
        case OP_EQ: case OP_NE: {
            bool equal = f->registers[i.a] == TY_STRING ?
                string_equal(vm_string(vm, i, R(i.a)), vm_string(vm, i, R(i.b))) : R(i.a) == R(i.b);
            R(i.dst) = i.op == OP_EQ ? equal : !equal; break;
        }
        case OP_LT: R(i.dst) = R(i.a) < R(i.b); break;
        case OP_LE: R(i.dst) = R(i.a) <= R(i.b); break;
        case OP_GT: R(i.dst) = R(i.a) > R(i.b); break;
        case OP_GE: R(i.dst) = R(i.a) >= R(i.b); break;
        case OP_JUMP: frame->pc = i.a; break;
        case OP_BRANCH: {
            bool condition = R(i.a) != 0;
            observe(vm, VM_BRANCH, frame->function, pc, condition ? 0 : 1);
            frame->pc = condition ? i.b : i.c; break;
        }
        case OP_CALL: {
            uint32_t cells = 0;
            for (uint32_t j = 0; j < i.c; ++j) cells += width(vm->program, f->registers[f->arguments[i.b + j]]);
            int32_t *arguments = allocate(vm->ctx, cells * sizeof(*arguments));
            uint32_t at = 0;
            for (uint32_t j = 0; j < i.c; ++j) {
                uint32_t source = f->arguments[i.b + j], count = width(vm->program, f->registers[source]);
                memcpy(arguments + at, &R(source), count * sizeof(int32_t)); at += count;
            }
            push(vm, task, i.a, arguments, i.dst == L_NONE ? NULL : &R(i.dst), i);
            release(vm->ctx, arguments);
            break;
        }
        case OP_HOST_CALL: {
            const IrHost *host = &vm->program->hosts[i.a];
            HostBinding *binding = find_host(vm->ctx, host->name);
            if (!binding) trap(vm, i, "unbound host function");
            uint32_t cells = 0;
            for (uint32_t j = 0; j < i.c; ++j) cells += width(vm->program, f->registers[f->arguments[i.b + j]]);
            int32_t *arguments = allocate(vm->ctx, cells * sizeof(*arguments));
            uint32_t at = 0;
            for (uint32_t j = 0; j < i.c; ++j) { uint32_t source = f->arguments[i.b+j], count = width(vm->program, f->registers[source]); memcpy(arguments+at, &R(source), count*sizeof(int32_t)); at += count; }
            uint32_t result_cells = host->result == TY_VOID ? 0 : width(vm->program, host->result);
            int32_t *result = result_cells ? allocate(vm->ctx, result_cells * sizeof(*result)) : NULL;
            /* Poison-fill so a host that forgets a typed result traps below
               instead of silently aliasing a valid zero cell. */
            if (result) for (uint32_t j = 0; j < result_cells; ++j) result[j] = -1;
            HostCall call = { vm->program, arguments, cells, result, binding->userdata, vm, host_intern, host_view, host_copy };
            if (binding->fn(&call)) trap(vm, i, "host function failed");
            if (result) {
                validate_value(vm, i, host->result, result);
                memcpy(&R(i.dst), result, result_cells * sizeof(int32_t));
            }
            release(vm->ctx, result);
            release(vm->ctx, arguments);
            break;
        }
        case OP_RETURN: {
            if (i.a != L_NONE) memcpy(frame->result, &R(i.a), width(vm->program, f->result) * sizeof(int32_t));
            pop(vm, task);
            if (!task->depth) {
                task->state = TASK_FINISHED;
                if (task->first_waiter != L_NONE) wake(vm, task);
            }
            break;
        }
        case OP_BOUNDS:
            /* The conversion is the defined mod-2^32 wrap, so negative indexes are caught here. */
            if ((uint32_t)R(i.a) >= i.c) trap(vm, i, "array index out of bounds");
            break;
        case OP_CLEAR:
            memset(elements + offsets[i.dst], 0, f->slot_lengths[i.dst] * sizeof(*elements));
            break;
        case OP_SWITCH: {
            int32_t value = R(i.a);
            uint32_t target = i.dst, arm = i.c;
            for (uint32_t j = i.b; j < i.b + i.c; ++j) {
                if (f->switch_entries[j].value == value) { target = f->switch_entries[j].target; arm = j - i.b; break; }
            }
            observe(vm, VM_BRANCH, frame->function, pc, arm);
            if (target == L_NONE) trap(vm, i, "unhandled switch value");
            frame->pc = target;
            break;
        }
        case OP_TRAP: trap(vm, i, "trap");
        case OP_SPAWN: {
            if (vm->live >= L_MAX_TASKS) trap(vm, i, "task limit exceeded (256)");
            uint32_t cells = 0;
            for (uint32_t j = 0; j < i.c; ++j) cells += width(vm->program, f->registers[f->arguments[i.b + j]]);
            int32_t *arguments = allocate(vm->ctx, cells * sizeof(*arguments));
            uint32_t at = 0;
            for (uint32_t j = 0; j < i.c; ++j) {
                uint32_t source = f->arguments[i.b + j], count = width(vm->program, f->registers[source]);
                memcpy(arguments + at, &R(source), count * sizeof(int32_t)); at += count;
            }
            uint32_t slot = 0;
            while (vm->tasks[slot].state != TASK_FREE) ++slot;
            Task *spawned = &vm->tasks[slot];
            Type result = vm->program->functions[i.a].result;
            *spawned = (Task){.id = vm->next_id++, .function = i.a, .state = TASK_RUNNABLE, .first_waiter = L_NONE, .next_waiter = L_NONE};
            if (result != TY_VOID) spawned->result = allocate(vm->ctx, width(vm->program, result) * sizeof(int32_t));
            push(vm, spawned, i.a, arguments, spawned->result, i);
            release(vm->ctx, arguments);
            vm->ctx->filename = frame->filename; /* The spawner keeps running. */
            ++vm->live; enqueue(vm, slot);
            R(i.dst) = spawned->id;
            break;
        }
        case OP_YIELD:
            if (vm->queued) { task->state = TASK_RUNNABLE; enqueue(vm, vm->current); }
            break;
        case OP_JOIN: {
            Task *joined = lookup(vm, (uint32_t)R(i.a));
            if (!joined) trap(vm, i, "unknown task");
            Type joined_result = vm->program->functions[i.b].result;
            if (joined->function != i.b) trap(vm, i, "task function mismatch");
            if (joined->state == TASK_FINISHED) {
                if (i.dst != L_NONE) memcpy(&R(i.dst), joined->result, width(vm->program, joined_result) * sizeof(int32_t));
                /* Waiters behind the first one resume on a task that no longer exists. */
                while (joined->first_waiter != L_NONE) wake(vm, joined);
                discard(vm, joined); --vm->live;
            } else {
                /* The join resumes here once the task has finished. */
                if (joined->first_waiter == L_NONE) joined->first_waiter = vm->current;
                else vm->tasks[joined->last_waiter].next_waiter = vm->current;
                joined->last_waiter = vm->current;
                task->state = TASK_BLOCKED; vm->last_blocked = vm->current;
                frame->pc = pc;
            }
            break;
        }
        default: trap(vm, i, "invalid opcode");
        }
#undef R
        if (task->state == TASK_RUNNING) continue;
        /* The task finished, yielded or blocked: main finishing ends the execution. */
        if (vm->tasks[0].state == TASK_FINISHED) return;
        if (vm->queued) {
            vm->current = dequeue(vm);
            vm->tasks[vm->current].state = TASK_RUNNING;
            vm->ctx->filename = top(&vm->tasks[vm->current])->filename;
            continue;
        }
        /* last_blocked may be stale (woken, finished, discarded or reused);
           main is necessarily blocked here, so fall back to its frame. */
        Frame *wait = top(&vm->tasks[vm->tasks[vm->last_blocked].state == TASK_BLOCKED
            ? vm->last_blocked : 0]);
        vm->ctx->filename = wait->filename;
        trap(vm, vm->program->functions[wait->function].code[wait->pc], "deadlock: all remaining tasks are blocked");
    }
}

void l_bind_host(Context *ctx, const char *name, HostFn fn, void *userdata) {
    HostBinding *binding = find_host(ctx, name);
    if (binding) { binding->fn = fn; binding->userdata = userdata; binding->typed = 0; binding->params = NULL; binding->param_count = 0; return; }
    reserve(ctx, (void **)&ctx->hosts, &ctx->host_capacity, ctx->host_count + 1, sizeof(*ctx->hosts));
    ctx->hosts[ctx->host_count++] = (HostBinding){ copy_text(ctx, name, strlen(name)), fn, userdata, 0, TY_VOID, 0, NULL };
}
void l_bind_host_typed(Context *ctx, const char *name, HostFn fn, void *userdata, Type result, const Type *params, uint32_t param_count) {
    l_bind_host(ctx, name, fn, userdata);
    HostBinding *binding = find_host(ctx, name);
    binding->typed = 1;
    binding->result = result;
    binding->param_count = param_count;
    binding->params = param_count ? allocate(ctx, param_count * sizeof(Type)) : NULL;
    if (param_count) memcpy(binding->params, params, param_count * sizeof(Type));
}

int32_t execute_program(Context *ctx, const Program *p) {
    return execute_program_io(ctx, p, stdin, stdout, stderr);
}

int32_t execute_program_io(Context *ctx, const Program *p, FILE *input, FILE *output, FILE *error) {
    return execute_program_observed(ctx, p, input, output, error, NULL, NULL);
}

int32_t execute_program_observed(Context *ctx, const Program *p, FILE *input, FILE *output, FILE *error,
                               VmObserver observer, void *observer_data) {
    const char *filename = ctx->filename;
    uint32_t epoch = ++ctx->dyn_epoch;
    if (epoch > 255) { epoch = 1; ctx->dyn_epoch = 1; }
    Vm vm = {.ctx = ctx, .program = p, .epoch = epoch,
        .global_offsets = allocate(ctx, p->global_count * sizeof(uint32_t)),
        .input = input, .output = output, .error = error, .observer = observer, .observer_data = observer_data};
    uint32_t cells = 0;
    for (uint32_t n = 0; n < p->global_count; ++n) {
        vm.global_offsets[n] = cells; cells += p->globals[n].length ? p->globals[n].length : 1;
    }
    vm.dyn_strings = allocate(ctx, L_MAX_STRINGS * sizeof(IrString));
    vm.dyn_arena = allocate(ctx, L_MAX_STRING_BYTES);
    vm.globals = allocate(ctx, cells * sizeof(int32_t));
    for (uint32_t n = 0; n < p->global_count; ++n) vm.globals[vm.global_offsets[n]] = p->globals[n].initial;
    vm.tasks[0] = (Task){.function = p->entry, .state = TASK_RUNNING, .first_waiter = L_NONE, .next_waiter = L_NONE};
    vm.live = 1; vm.next_id = 1;
    int32_t value;
    for (uint32_t n = 0; n < p->host_count; ++n) {
        const IrHost *host = &p->hosts[n];
        HostBinding *binding = find_host(ctx, host->name);
        if (!binding || !binding->typed) continue;
        bool ok = binding->result == host->result && binding->param_count == host->parameter_count;
        for (uint32_t j = 0; ok && j < host->parameter_count; ++j)
            if (binding->params[j] != host->parameters[j]) ok = false;
        if (!ok) {
            ctx->status = 70;
            fail(ctx, 0, 0, "VM trap: host binding signature mismatch for '%s'", host->name);
        }
    }
    run(&vm, &value);
    /* Remaining tasks are discarded; their storage goes through the normal context cleanup. */
    for (uint32_t slot = 0; slot < L_MAX_TASKS; ++slot)
        if (vm.tasks[slot].state != TASK_FREE) discard(&vm, &vm.tasks[slot]);
    release(ctx, vm.dyn_arena);
    release(ctx, vm.dyn_strings);
    release(ctx, vm.globals); release(ctx, vm.global_offsets);
    ctx->filename = filename;
    return value;
}
