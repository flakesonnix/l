#include "../bootstrap/stage0/l.h"

#include <stdlib.h>
#include <string.h>

#define HOSTCALL_ENTRY "tests/hostcall.l"
/* Canonical module paths: module app.hoststrings maps to hoststrings.l and
   app.hostbogus to hostbogus.l (hyphenated stems cannot be module names). */
#define HOSTSTRINGS_ENTRY "tests/hoststrings.l"
#define HOSTBOGUS_ENTRY "tests/hostbogus.l"
#define HOSTCALL_MANIFEST "tests/hostcall-package.json"
#define HOSTCALL_OUT "build/hostcall-out.lbc"
/* Exact linked names, verified with `./build/l inspect` on the compiled fixture. */
#define HOST_ADD_NAME "hostcall::app::hostcall::host_add"
#define HOST_NOTE_NAME "hostcall::app::hostcall::host_note"
#define HOST_MOVE_NAME "hostcall::app::hostcall::host_move"
#define HOST_LEN_NAME "hostcall::app::hostcall::host_len"
#define HOST_SHOUT_NAME "hostcall::app::hostcall::host_shout"
#define HOST_SHOUT_STRINGS_NAME "hostcall::app::hoststrings::host_shout"
#define HOST_LEN_STRINGS_NAME "hostcall::app::hoststrings::host_len"
#define HOST_BOGUS_NAME "hostcall::app::hostbogus::host_bogus"

typedef struct { int32_t count; int32_t value; } NoteState;

static _Noreturn void failed(const char *message) {
    fprintf(stderr, "hostcall: %s\n", message);
    exit(1);
}
static void check(bool condition, const char *message) {
    if (!condition) failed(message);
}
static Context *new_context(void) {
    Context *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) failed("cannot allocate context");
    ctx->filename = HOSTCALL_ENTRY;
    return ctx;
}
static void destroy(Context *ctx) {
    cleanup(ctx);
    free(ctx);
}

/* Each helper establishes its own setjmp so a trap longjmps to a live frame. */
static bool try_compile(Context *ctx, const char *entry, Program **out) {
    ctx->filename = entry;
    if (setjmp(ctx->failure)) return false;
    ModuleConfig *config = read_manifest(ctx, HOSTCALL_MANIFEST);
    size_t length = 0;
    unsigned char *bytes = read_file(ctx, entry, &length);
    Ast *ast = load_modules(ctx, config, entry, bytes, length);
    analyze(ctx, ast);
    Program *p = lower(ctx, ast);
    verify(ctx, p);
    *out = p;
    return true;
}
static bool try_write(Context *ctx, const Program *p, const char *path) {
    if (setjmp(ctx->failure)) return false;
    write_bytecode(ctx, p, path);
    return true;
}
static bool try_read_file(Context *ctx, const char *path, unsigned char **out, size_t *size) {
    if (setjmp(ctx->failure)) return false;
    *out = read_file(ctx, path, size);
    return true;
}
static bool try_read_bytecode(Context *ctx, const unsigned char *bytes, size_t size, Program **out) {
    if (setjmp(ctx->failure)) return false;
    *out = read_bytecode(ctx, bytes, size);
    return true;
}
static bool try_execute(Context *ctx, const Program *p, int32_t *out) {
    if (setjmp(ctx->failure)) return false;
    *out = execute_program_io(ctx, p, stdin, stdout, stderr);
    return true;
}

static int32_t host_add_dummy(HostCall *call) {
    if (call && call->result && call->arg_cells) call->result[0] = -1;
    return -1;
}
static int32_t host_add(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 2) return 1;
    call->result[0] = call->args[0] + call->args[1];
    return 0;
}
static int32_t host_add_fail(HostCall *call) {
    (void)call;
    return 1;
}
static int32_t host_note(HostCall *call) {
    if (!call || !call->userdata || call->arg_cells != 1) return 1;
    NoteState *note = call->userdata;
    note->count++;
    note->value = call->args[0];
    return 0;
}
static int32_t host_move(HostCall *call) {
    /* Point{x, y} flattens to two cells, followed by dx: args = [x, y, dx]. */
    if (!call || !call->result || call->arg_cells != 3) return 1;
    call->result[0] = call->args[0] + call->args[2];
    call->result[1] = call->args[1];
    return 0;
}
static int32_t host_len(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 1 || !call->string_view) return 1;
    const unsigned char *bytes = NULL;
    uint32_t length = 0;
    if (call->string_view(call, call->args[0], &bytes, &length) != 0) return 1;
    call->result[0] = (int32_t)length;
    return 0;
}
static int32_t host_shout(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 1 || !call->string_view || !call->intern_string) return 1;
    const unsigned char *bytes = NULL;
    uint32_t length = 0;
    if (call->string_view(call, call->args[0], &bytes, &length) != 0) return 1;
    uint32_t cell;
    if (length == 0) {
        cell = call->intern_string(call, (const unsigned char *)"", 0);
    } else {
        unsigned char *text = malloc(length);
        if (!text) return 1;
        for (uint32_t i = 0; i < length; ++i)
            text[i] = bytes[i] >= 'a' && bytes[i] <= 'z' ? (unsigned char)(bytes[i] - 'a' + 'A') : bytes[i];
        cell = call->intern_string(call, text, length);
        free(text);
    }
    if (cell == UINT32_MAX) return 1;
    memcpy(&call->result[0], &cell, sizeof(cell));
    return 0;
}
/* Userdata is an int mode selecting a bogus string result/failure (see case_bogus). */
static int32_t host_bogus(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 0 || !call->userdata) return 1;
    int mode = *(const int32_t *)call->userdata;
    switch (mode) {
    case 0: {
        uint32_t bits = UINT32_C(0x80000400);
        memcpy(&call->result[0], &bits, sizeof(bits));
        return 0;
    }
    case 1:
        call->result[0] = 999999;
        return 0;
    case 2: {
        if (!call->string_view) return 1;
        const unsigned char *bytes = NULL;
        uint32_t length = 0;
        return call->string_view(call, 999999, &bytes, &length) == -1 ? 1 : 0;
    }
    case 3: {
        if (!call->intern_string) return 1;
        bool seen_sentinel = false;
        for (uint32_t i = 0; i < 2000; ++i) {
            if (call->intern_string(call, (const unsigned char *)"x", 1) == UINT32_MAX) {
                seen_sentinel = true;
                break;
            }
        }
        return seen_sentinel ? 1 : 0;
    }
    case 4: {
        if (!call->string_view) return 1;
        const unsigned char *bytes = NULL;
        uint32_t length = 0;
        return call->string_view(call, (int32_t)UINT32_C(0x80000400), &bytes, &length) == -1 ? 1 : 0;
    }
    case 5: {
        if (!call->intern_string) return 1;
        return call->intern_string(call, (const unsigned char *)"x", L_MAX_STRING + 1) == UINT32_MAX ? 1 : 0;
    }
    default:
        return 1;
    }
}
static void bind_all(Context *ctx, NoteState *note, HostFn add_fn) {
    l_bind_host(ctx, HOST_ADD_NAME, add_fn, NULL);
    l_bind_host(ctx, HOST_NOTE_NAME, host_note, note);
    l_bind_host(ctx, HOST_MOVE_NAME, host_move, NULL);
    l_bind_host(ctx, HOST_LEN_NAME, host_len, NULL);
    l_bind_host(ctx, HOST_SHOUT_NAME, host_shout, NULL);
}
static void check_hosts(const Program *p) {
    check(p && p->host_count == 5, "fixture program does not declare five hosts");
    check(!strcmp(p->hosts[0].name, HOST_ADD_NAME), "host_add linked name differs");
    check(!strcmp(p->hosts[1].name, HOST_NOTE_NAME), "host_note linked name differs");
    check(!strcmp(p->hosts[2].name, HOST_MOVE_NAME), "host_move linked name differs");
    check(!strcmp(p->hosts[3].name, HOST_LEN_NAME), "host_len linked name differs");
    check(!strcmp(p->hosts[4].name, HOST_SHOUT_NAME), "host_shout linked name differs");
    check(p->hosts[0].parameter_count == 2, "host_add parameter count differs");
    check(p->hosts[1].parameter_count == 1, "host_note parameter count differs");
    check(p->hosts[2].parameter_count == 2, "host_move parameter count differs");
    check(p->hosts[3].parameter_count == 1, "host_len parameter count differs");
    check(p->hosts[4].parameter_count == 1, "host_shout parameter count differs");
}
static uint32_t get_u32le(const unsigned char *bytes) {
    return (uint32_t)bytes[0] | (uint32_t)bytes[1] << 8 |
           (uint32_t)bytes[2] << 16 | (uint32_t)bytes[3] << 24;
}
static void put_u32le(unsigned char *bytes, uint32_t value) {
    bytes[0] = (unsigned char)(value & 255u);
    bytes[1] = (unsigned char)((value >> 8) & 255u);
    bytes[2] = (unsigned char)((value >> 16) & 255u);
    bytes[3] = (unsigned char)((value >> 24) & 255u);
}

static void case_success(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    NoteState note = {0, 0};
    int32_t result = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "success case: fixture failed to compile");
    check_hosts(p);
    /* Binding host_add again must replace the dummy, not append a second entry. */
    l_bind_host(ctx, HOST_ADD_NAME, host_add_dummy, NULL);
    bind_all(ctx, &note, host_add);
    check(ctx->host_count == 5, "rebinding host_add did not replace the dummy binding");
    check(try_execute(ctx, p, &result), "success case: execution trapped");
    check(result == 42, "success case: result is not 42");
    check(note.count == 1, "success case: host_note was not called exactly once");
    check(note.value == 42, "success case: host_note recorded value is not 42");
    destroy(ctx);
}

static void case_missing_binding(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "missing-binding case: fixture failed to compile");
    check_hosts(p);
    check(!try_execute(ctx, p, &result), "missing-binding case: execution unexpectedly succeeded");
    check(ctx->status == 70, "missing-binding case: status is not 70");
    destroy(ctx);
}

static void case_host_failure(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    NoteState note = {0, 0};
    int32_t result = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "host-failure case: fixture failed to compile");
    bind_all(ctx, &note, host_add_fail);
    check(!try_execute(ctx, p, &result), "host-failure case: execution unexpectedly succeeded");
    check(ctx->status == 70, "host-failure case: status is not 70");
    destroy(ctx);
}

static void case_step_limit(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    NoteState note = {0, 0};
    int32_t result = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "step-limit case: fixture failed to compile");
    bind_all(ctx, &note, host_add);
    ctx->step_limit = 1;
    check(!try_execute(ctx, p, &result), "step-limit case: execution unexpectedly succeeded");
    check(ctx->status == 70, "step-limit case: status is not 70");
    destroy(ctx);
}

static void case_strings(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTSTRINGS_ENTRY, &p), "strings case: fixture failed to compile");
    check(p && p->host_count == 2, "strings case: fixture program does not declare two hosts");
    check(!strcmp(p->hosts[0].name, HOST_SHOUT_STRINGS_NAME), "strings case: host_shout linked name differs");
    check(p->hosts[0].parameter_count == 1, "strings case: host_shout parameter count differs");
    check(!strcmp(p->hosts[1].name, HOST_LEN_STRINGS_NAME), "strings case: host_len linked name differs");
    l_bind_host(ctx, HOST_SHOUT_STRINGS_NAME, host_shout, NULL);
    l_bind_host(ctx, HOST_LEN_STRINGS_NAME, host_len, NULL);
    check(try_execute(ctx, p, &result), "strings case: execution trapped");
    check(result == 42, "strings case: result is not 42");
    destroy(ctx);
}

static void case_bogus_mode(int32_t mode) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTBOGUS_ENTRY, &p), "bogus case: fixture failed to compile");
    check(p && p->host_count == 1, "bogus case: fixture program does not declare one host");
    check(!strcmp(p->hosts[0].name, HOST_BOGUS_NAME), "bogus case: host_bogus linked name differs");
    check(p->hosts[0].parameter_count == 0, "bogus case: host_bogus parameter count differs");
    l_bind_host(ctx, HOST_BOGUS_NAME, host_bogus, &mode);
    check(!try_execute(ctx, p, &result), "bogus case: execution unexpectedly succeeded");
    check(ctx->status == 70, "bogus case: status is not 70");
    destroy(ctx);
}

static void case_bogus(void) {
    /* 0: invalid dynamic cell, 1: invalid pool cell, 2: string_view failure
       returned as a host failure, 3: intern_string cap (UINT32_MAX sentinel,
       returned as a host failure). Each must trap with status 70. */
    for (int32_t mode = 0; mode < 6; ++mode) case_bogus_mode(mode);
}

static void check_corrupt_read(const unsigned char *bytes, size_t size, const char *what) {
    Context *fresh = new_context();
    Program *bad = NULL;
    check(!try_read_bytecode(fresh, bytes, size, &bad), what);
    check(fresh->status == 65, "corrupt bytecode: status is not 65");
    destroy(fresh);
}

static void case_roundtrip(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    unsigned char *bytes = NULL;
    size_t size = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "roundtrip case: fixture failed to compile");
    check_hosts(p);
    check(try_write(ctx, p, HOSTCALL_OUT), "roundtrip case: cannot write bytecode");
    check(try_read_file(ctx, HOSTCALL_OUT, &bytes, &size), "roundtrip case: cannot read bytecode");

    /* Trailer offsets, derived from the program's own host table. */
    size_t trailer = 4;
    for (uint32_t n = 0; n < p->host_count; ++n)
        trailer += 4 + strlen(p->hosts[n].name) + 4 + 4 + 4u * p->hosts[n].parameter_count;
    check(size >= trailer, "roundtrip case: bytecode shorter than its host trailer");
    size_t count_at = size - trailer;
    size_t first_param_count_at = count_at + 4 + 4 + strlen(p->hosts[0].name) + 4;
    check(get_u32le(bytes + count_at) == p->host_count, "roundtrip case: host-count offset is wrong");
    check(get_u32le(bytes + first_param_count_at) == p->hosts[0].parameter_count,
          "roundtrip case: first parameter-count offset is wrong");
    unsigned char *pristine = malloc(size);
    check(pristine != NULL, "roundtrip case: cannot copy bytecode");
    memcpy(pristine, bytes, size);

    Context *fresh = new_context();
    Program *roundtripped = NULL;
    NoteState note = {0, 0};
    int32_t result = 0;
    check(try_read_bytecode(fresh, bytes, size, &roundtripped),
          "roundtrip case: fresh context rejected the bytecode");
    check_hosts(roundtripped);
    bind_all(fresh, &note, host_add);
    check(try_execute(fresh, roundtripped, &result), "roundtrip case: execution trapped");
    check(result == 42, "roundtrip case: result is not 42");
    check(note.count == 1 && note.value == 42, "roundtrip case: host_note state differs");
    destroy(fresh);
    destroy(ctx);

    unsigned char *patched = malloc(size);
    check(patched != NULL, "roundtrip case: cannot copy bytecode for corruption");
    memcpy(patched, pristine, size);
    put_u32le(patched + count_at, L_MAX_HOSTS + 1);
    check_corrupt_read(patched, size, "corrupt host-count bytecode was unexpectedly accepted");
    memcpy(patched, pristine, size);
    put_u32le(patched + first_param_count_at, L_MAX_SLOTS + 1);
    check_corrupt_read(patched, size, "corrupt parameter-count bytecode was unexpectedly accepted");
    free(patched);
    free(pristine);
}

int main(void) {
    case_success();
    case_missing_binding();
    case_host_failure();
    case_step_limit();
    case_strings();
    case_bogus();
    case_roundtrip();
    puts("hostcall: ok");
    return 0;
}
