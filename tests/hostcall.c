#include "../bootstrap/stage0/l.h"

#include <stdlib.h>
#include <string.h>

#define HOSTCALL_ENTRY "tests/hostcall.l"
/* Canonical module paths: module app.hoststrings maps to hoststrings.l and
   app.hostbogus to hostbogus.l (hyphenated stems cannot be module names). */
#define HOSTSTRINGS_ENTRY "tests/hoststrings.l"
#define HOSTBOGUS_ENTRY "tests/hostbogus.l"
#define HOSTRESULTS_ENTRY "tests/hostresults.l"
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
#define HOST_BOOL_NAME "hostcall::app::hostresults::host_bool"
#define HOST_BYTE_NAME "hostcall::app::hostresults::host_byte"
#define HOST_KIND_NAME "hostcall::app::hostresults::host_kind"
#define HOST_CELL_NAME "hostcall::app::hostresults::host_cell"
#define HOST_STR_NAME "hostcall::app::hostresults::host_str"

static int32_t retained_cell; /* Last dynamic cell captured by host_shout_capture. */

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
static bool try_execute_io(Context *ctx, const Program *p, FILE *input, FILE *output, FILE *error, int32_t *out) {
    if (setjmp(ctx->failure)) return false;
    *out = execute_program_io(ctx, p, input, output, error);
    return true;
}
static bool try_execute(Context *ctx, const Program *p, int32_t *out) {
    return try_execute_io(ctx, p, stdin, stdout, stderr, out);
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
    unsigned char copied[64];
    if (length > sizeof(copied) || call->copy_string(call, call->args[0], copied, sizeof(copied)) != (int32_t)length ||
        (length && memcmp(copied, bytes, length))) return 1;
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
static int32_t host_shout_capture(HostCall *call) {
    int32_t rc = host_shout(call);
    if (rc == 0 && call && call->result) retained_cell = call->result[0];
    return rc;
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
            unsigned char bytes[2] = {(unsigned char)(i >> 8), (unsigned char)i};
            if (call->intern_string(call, bytes, 2) == UINT32_MAX) {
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
    case 6: {
        /* retained_cell was interned by a previous execution; its epoch is
           foreign here, so string_view must fail and this returns failure. */
        if (!call->string_view) return 1;
        const unsigned char *bytes = NULL;
        uint32_t length = 0;
        if (call->string_view(call, retained_cell, &bytes, &length) == -1) return 1;
        call->result[0] = retained_cell;
        return 0;
    }
    case 7: {
        if (!call->intern_string) return 1;
        uint32_t first = call->intern_string(call, (const unsigned char *)"abc", 3);
        if (first == UINT32_MAX) return 1;
        uint32_t second = call->intern_string(call, (const unsigned char *)"abc", 3);
        if (second == UINT32_MAX || second != first) return 1;
        memcpy(&call->result[0], &first, sizeof(first));
        return 0;
    }
    case 8: {
        if (!call->intern_string) return 1;
        unsigned char *buffer = malloc(L_MAX_STRING);
        if (!buffer) return 1;
        memset(buffer, 'A', L_MAX_STRING);
        uint32_t first = UINT32_MAX;
        bool seen_sentinel = false;
        for (uint32_t i = 0; i < 20; ++i) {
            buffer[0] = (unsigned char)i;
            uint32_t cell = call->intern_string(call, buffer, L_MAX_STRING);
            if (cell == UINT32_MAX) { seen_sentinel = true; break; }
            if (i == 0) first = cell;
        }
        free(buffer);
        if (seen_sentinel) return 1;
        memcpy(&call->result[0], &first, sizeof(first));
        return 0;
    }
    case 9: {
        if (!call->intern_string) return 1;
        if (call->intern_string(call, NULL, 5) != UINT32_MAX) return 1;
        uint32_t empty = call->intern_string(call, NULL, 0);
        if (empty == UINT32_MAX) return 1;
        memcpy(&call->result[0], &empty, sizeof(empty));
        return 0;
    }
    case 10: {
        if (!call->intern_string) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abc", 3);
        if (cell == UINT32_MAX) return 1;
        uint32_t corrupt = (cell & ~UINT32_C(0x7fffff)) | 9999;
        memcpy(&call->result[0], &corrupt, sizeof(corrupt));
        return 0;
    }
    case 11: {
        if (!call->intern_string) return 1;
        uint32_t first = call->intern_string(call, (const unsigned char *)"", 0);
        if (first == UINT32_MAX) return 1;
        uint32_t second = call->intern_string(call, (const unsigned char *)"", 0);
        if (second == UINT32_MAX || second != first) return 1;
        memcpy(&call->result[0], &second, sizeof(second));
        return 0;
    }
    case 12: {
        if (!call->intern_string) return 1;
        bool seen_sentinel = false;
        for (uint32_t i = 0; i < 1100; ++i) {
            unsigned char bytes[2] = {(unsigned char)(i >> 8), (unsigned char)i};
            if (call->intern_string(call, bytes, 2) == UINT32_MAX) {
                seen_sentinel = true;
                break;
            }
        }
        return seen_sentinel ? 1 : 0;
    }
    case 13: {
        if (!call->intern_string || !call->string_view) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abc", 3);
        if (cell == UINT32_MAX) return 1;
        uint32_t corrupt = (cell & ~UINT32_C(0x7fffff)) | 9999;
        const unsigned char *bytes = NULL;
        uint32_t length = 0;
        return call->string_view(call, (int32_t)corrupt, &bytes, &length) == -1 ? 1 : 0;
    }
    case 14: {
        if (!call->intern_string || !call->copy_string) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abcd", 4);
        if (cell == UINT32_MAX) return 1;
        unsigned char buf[16];
        int32_t n = call->copy_string(call, (int32_t)cell, buf, sizeof(buf));
        if (n != 4 || memcmp(buf, "abcd", 4) != 0) return 1;
        memcpy(&call->result[0], &cell, sizeof(cell));
        return 0;
    }
    case 15: {
        if (!call->intern_string || !call->copy_string) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abcd", 4);
        if (cell == UINT32_MAX) return 1;
        unsigned char buf[2];
        return call->copy_string(call, (int32_t)cell, buf, 2) == -1 ? 1 : 0;
    }
    case 16: {
        if (!call->copy_string) return 1;
        unsigned char buf[16];
        return call->copy_string(call, 999999, buf, 16) == -1 ? 1 : 0;
    }
    case 17: {
        if (!call->intern_string || !call->copy_string) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abcd", 4);
        if (cell == UINT32_MAX) return 1;
        return call->copy_string(call, (int32_t)cell, NULL, 16) == -1 ? 1 : 0;
    }
    case 18: {
        if (!call->intern_string || !call->string_view) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abcd", 4);
        if (cell == UINT32_MAX) return 1;
        uint32_t length = 0;
        return call->string_view(call, (int32_t)cell, NULL, &length) == -1 ? 1 : 0;
    }
    case 19: {
        if (!call->intern_string || !call->string_view) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abcd", 4);
        if (cell == UINT32_MAX) return 1;
        const unsigned char *bytes = NULL;
        return call->string_view(call, (int32_t)cell, &bytes, NULL) == -1 ? 1 : 0;
    }
    case 20: {
        if (!call->intern_string || !call->copy_string) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abc", 3);
        if (cell == UINT32_MAX) return 1;
        uint32_t corrupt = (cell & ~UINT32_C(0x7fffff)) | 9999;
        unsigned char buf[16];
        return call->copy_string(call, (int32_t)corrupt, buf, sizeof(buf)) == -1 ? 1 : 0;
    }
    case 21: {
        if (!call->intern_string || !call->copy_string) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"abc", 3);
        if (cell == UINT32_MAX) return 1;
        uint32_t foreign = (cell & ~(UINT32_C(0xff) << 23)) | (UINT32_C(0x5a) << 23);
        unsigned char buf[16];
        return call->copy_string(call, (int32_t)foreign, buf, sizeof(buf)) == -1 ? 1 : 0;
    }
    case 23: {
        if (!call->intern_string || !call->copy_string) return 1;
        uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
        if (cell == UINT32_MAX) return 1;
        unsigned char buf[16];
        if (call->copy_string(call, (int32_t)cell, buf, sizeof(buf)) != 0) return 1;
        memcpy(&call->result[0], &cell, sizeof(cell));
        return 0;
    }
    default:
        return 1;
    }
}
static int32_t host_bogus_set7(HostCall *call) {
    if (!call || !call->userdata) return 1;
    *(int32_t *)call->userdata = 7;
    return host_bogus(call);
}
/* hostresults fixture hosts: good implementations plus one bad value per
   result type. Cell flattens to [ok, s, v]. */
static int32_t fill_string_cell(HostCall *call, int32_t *dst, const unsigned char *bytes, uint32_t length) {
    if (!call->intern_string) return 1;
    uint32_t cell = call->intern_string(call, bytes, length);
    if (cell == UINT32_MAX) return 1;
    memcpy(dst, &cell, sizeof(cell));
    return 0;
}
static int32_t host_bool_good(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 1;
    return 0;
}
static int32_t host_bool_bad(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 2;
    return 0;
}
static int32_t host_byte_good(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 200;
    return 0;
}
static int32_t host_byte_bad(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 256;
    return 0;
}
static int32_t host_kind_good(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 1;
    return 0;
}
static int32_t host_kind_bad(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 7;
    return 0;
}
static int32_t host_cell_good(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 1;
    if (fill_string_cell(call, &call->result[1], (const unsigned char *)"ab", 2)) return 1;
    call->result[2] = 7;
    return 0;
}
static int32_t host_cell_ok_bad(HostCall *call) {
    if (host_cell_good(call)) return 1;
    call->result[0] = 5;
    return 0;
}
static int32_t host_cell_str_bad(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 1;
    call->result[1] = 999999;
    call->result[2] = 7;
    return 0;
}
static int32_t host_str_good(HostCall *call) {
    if (!call || !call->result) return 1;
    return fill_string_cell(call, &call->result[0], (const unsigned char *)"xyz", 3);
}
static int32_t host_str_bad(HostCall *call) {
    if (!call || !call->result) return 1;
    call->result[0] = 999999;
    return 0;
}
static int32_t host_str_zero_fill(HostCall *call) {
    (void)call;
    return 0;
}
static void bind_results(Context *ctx, HostFn bool_fn, HostFn byte_fn, HostFn kind_fn, HostFn cell_fn, HostFn str_fn) {
    l_bind_host(ctx, HOST_BOOL_NAME, bool_fn, NULL);
    l_bind_host(ctx, HOST_BYTE_NAME, byte_fn, NULL);
    l_bind_host(ctx, HOST_KIND_NAME, kind_fn, NULL);
    l_bind_host(ctx, HOST_CELL_NAME, cell_fn, NULL);
    l_bind_host(ctx, HOST_STR_NAME, str_fn, NULL);
}
static void check_results_hosts(const Program *p) {
    static const char *const names[] = {HOST_BOOL_NAME, HOST_BYTE_NAME, HOST_KIND_NAME, HOST_CELL_NAME, HOST_STR_NAME};
    check(p && p->host_count == 5, "results case: fixture program does not declare five hosts");
    for (uint32_t n = 0; n < 5; ++n) {
        check(!strcmp(p->hosts[n].name, names[n]), "results case: host linked name differs");
        check(p->hosts[n].parameter_count == 0, "results case: host parameter count differs");
    }
}
static void bind_all(Context *ctx, NoteState *note, HostFn add_fn) {
    l_bind_host(ctx, HOST_ADD_NAME, add_fn, NULL);
    l_bind_host(ctx, HOST_NOTE_NAME, host_note, note);
    l_bind_host(ctx, HOST_MOVE_NAME, host_move, NULL);
    l_bind_host(ctx, HOST_LEN_NAME, host_len, NULL);
    l_bind_host(ctx, HOST_SHOUT_NAME, host_shout, NULL);
}
static bool has_suffix(const char *text, const char *suffix) {
    size_t text_length = strlen(text), suffix_length = strlen(suffix);
    return text_length >= suffix_length && !strcmp(text + text_length - suffix_length, suffix);
}
static Type find_point_type(const Program *p) {
    check(p != NULL, "typed case: program is null");
    for (uint32_t n = 0; n < p->struct_count; ++n) {
        if (has_suffix(p->structs[n].name, "::Point"))
            return (Type)(TY_STRUCT + n);
    }
    failed("typed case: Point struct not found");
}
static void bind_all_typed(Context *ctx, NoteState *note, Type point_type) {
    l_bind_host_typed(ctx, HOST_ADD_NAME, host_add, NULL, TY_INT, (Type[]){TY_INT, TY_INT}, 2);
    l_bind_host_typed(ctx, HOST_NOTE_NAME, host_note, note, TY_VOID, (Type[]){TY_INT}, 1);
    l_bind_host_typed(ctx, HOST_MOVE_NAME, host_move, NULL, point_type, (Type[]){point_type, TY_INT}, 2);
    l_bind_host_typed(ctx, HOST_LEN_NAME, host_len, NULL, TY_INT, (Type[]){TY_STRING}, 1);
    l_bind_host_typed(ctx, HOST_SHOUT_NAME, host_shout, NULL, TY_STRING, (Type[]){TY_STRING}, 1);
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

static void case_bogus_mode(int32_t mode, bool expect_trap, int32_t expect_result) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTBOGUS_ENTRY, &p), "bogus case: fixture failed to compile");
    check(p && p->host_count == 1, "bogus case: fixture program does not declare one host");
    check(!strcmp(p->hosts[0].name, HOST_BOGUS_NAME), "bogus case: host_bogus linked name differs");
    check(p->hosts[0].parameter_count == 0, "bogus case: host_bogus parameter count differs");
    l_bind_host(ctx, HOST_BOGUS_NAME, host_bogus, &mode);
    bool ok = try_execute(ctx, p, &result);
    if (expect_trap) {
        check(!ok, "bogus case: execution unexpectedly succeeded");
        check(ctx->status == 70, "bogus case: status is not 70");
    } else {
        check(ok, "bogus case: execution trapped");
        check(result == expect_result, "bogus case: result differs");
    }
    destroy(ctx);
}

static void case_bogus(void) {
    /* 0: invalid dynamic cell, 1: invalid pool cell, 2: string_view failure
       returned as a host failure, 3: intern_string cap (UINT32_MAX sentinel,
       returned as a host failure), 4: dynamic-tagged invalid index via
       string_view, 5: over-length intern. Each must trap with status 70.
       6 is reserved for case_epoch. 7: dedup returns the same cell (result
       3). 8: 1MiB dyn byte budget exhausted at sentinel. 9: NULL/5 sentinel
       then NULL/0 valid empty string (result 0). */
    for (int32_t mode = 0; mode < 6; ++mode) case_bogus_mode(mode, true, 0);
    case_bogus_mode(7, false, 3);
    case_bogus_mode(8, true, 0);
    case_bogus_mode(9, false, 0);
    case_bogus_mode(10, true, 0);
    case_bogus_mode(11, false, 0);
    case_bogus_mode(12, true, 0);
    case_bogus_mode(13, true, 0);
    case_bogus_mode(20, true, 0);
    case_bogus_mode(21, true, 0);
    case_bogus_mode(23, false, 0);
    /* 14: copy_string round-trip of "abcd" (result 4). 15: copy_string
       cap too small (-1). 16: copy_string invalid cell (-1). 17:
       copy_string NULL dst (-1). 18/19: string_view NULL out-param (-1).
       Each -1 is returned as a host failure and must trap with 70. */
    case_bogus_mode(14, false, 4);
    case_bogus_mode(15, true, 0);
    case_bogus_mode(16, true, 0);
    case_bogus_mode(17, true, 0);
    case_bogus_mode(18, true, 0);
    case_bogus_mode(19, true, 0);
}

static void case_typed_match(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    NoteState note = {0, 0};
    int32_t result = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "typed-match case: fixture failed to compile");
    check_hosts(p);
    bind_all_typed(ctx, &note, find_point_type(p));
    check(try_execute(ctx, p, &result), "typed-match case: execution trapped");
    check(result == 42, "typed-match case: result is not 42");
    check(note.count == 1, "typed-match case: host_note was not called exactly once");
    check(note.value == 42, "typed-match case: host_note recorded value is not 42");
    destroy(ctx);
}

static void case_typed_mismatch_result(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    NoteState note = {0, 0};
    int32_t result = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "typed-mismatch-result case: fixture failed to compile");
    check_hosts(p);
    bind_all(ctx, &note, host_add);
    l_bind_host_typed(ctx, HOST_ADD_NAME, host_add, NULL, TY_BOOL, (Type[]){TY_INT, TY_INT}, 2);
    check(!try_execute(ctx, p, &result), "typed-mismatch-result case: execution unexpectedly succeeded");
    check(ctx->status == 70, "typed-mismatch-result case: status is not 70");
    destroy(ctx);
}

static void case_typed_mismatch_count(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    NoteState note = {0, 0};
    int32_t result = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "typed-mismatch-count case: fixture failed to compile");
    check_hosts(p);
    bind_all(ctx, &note, host_add);
    l_bind_host_typed(ctx, HOST_ADD_NAME, host_add, NULL, TY_INT, (Type[]){TY_INT}, 1);
    check(!try_execute(ctx, p, &result), "typed-mismatch-count case: execution unexpectedly succeeded");
    check(ctx->status == 70, "typed-mismatch-count case: status is not 70");
    destroy(ctx);
}

static void case_typed_mismatch_param(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    NoteState note = {0, 0};
    int32_t result = 0;
    check(try_compile(ctx, HOSTCALL_ENTRY, &p), "typed-mismatch-param case: fixture failed to compile");
    check_hosts(p);
    bind_all(ctx, &note, host_add);
    l_bind_host_typed(ctx, HOST_ADD_NAME, host_add, NULL, TY_INT, (Type[]){TY_STRING, TY_INT}, 2);
    check(!try_execute(ctx, p, &result), "typed-mismatch-param case: execution unexpectedly succeeded");
    check(ctx->status == 70, "typed-mismatch-param case: status is not 70");
    destroy(ctx);
}

static void case_typed_zero_params(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t mode = 0;
    int32_t result = 0;
    check(try_compile(ctx, HOSTBOGUS_ENTRY, &p), "typed-zero-params case: fixture failed to compile");
    check(p && p->host_count == 1, "typed-zero-params case: fixture program does not declare one host");
    check(!strcmp(p->hosts[0].name, HOST_BOGUS_NAME), "typed-zero-params case: host_bogus linked name differs");
    check(p->hosts[0].parameter_count == 0, "typed-zero-params case: host_bogus parameter count differs");
    l_bind_host_typed(ctx, HOST_BOGUS_NAME, host_bogus_set7, &mode, TY_STRING, NULL, 0);
    check(try_execute(ctx, p, &result), "typed-zero-params case: execution trapped");
    check(mode == 7, "typed-zero-params case: wrapper did not set mode 7");
    check(result == 3, "typed-zero-params case: result is not 3");
    destroy(ctx);
}

static void case_results_good(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTRESULTS_ENTRY, &p), "results case: fixture failed to compile");
    check_results_hosts(p);
    bind_results(ctx, host_bool_good, host_byte_good, host_kind_good, host_cell_good, host_str_good);
    check(try_execute(ctx, p, &result), "results case: execution trapped");
    check(result == 42, "results case: result is not 42");
    destroy(ctx);
}

static void case_results_trap(int which) {
    HostFn bool_fn = host_bool_good, byte_fn = host_byte_good, kind_fn = host_kind_good,
           cell_fn = host_cell_good, str_fn = host_str_good;
    switch (which) {
    case 0: bool_fn = host_bool_bad; break;
    case 1: byte_fn = host_byte_bad; break;
    case 2: kind_fn = host_kind_bad; break;
    case 3: cell_fn = host_cell_ok_bad; break;
    case 4: cell_fn = host_cell_str_bad; break;
    case 5: str_fn = host_str_bad; break;
    case 6: str_fn = host_str_zero_fill; break;
    default: failed("results case: unknown bad-host selector");
    }
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTRESULTS_ENTRY, &p), "results trap case: fixture failed to compile");
    check_results_hosts(p);
    bind_results(ctx, bool_fn, byte_fn, kind_fn, cell_fn, str_fn);
    check(!try_execute(ctx, p, &result), "results trap case: execution unexpectedly succeeded");
    check(ctx->status == 70, "results trap case: status is not 70");
    destroy(ctx);
}

static void case_results(void) {
    case_results_good();
    /* 0: bool=2, 1: byte=256, 2: enum=7, 3: struct ok=5, 4: struct string
       cell=999999, 5: string cell=999999, 6: string zero-fill (poison -1).
       Each rebinds one host on a fresh context and must trap with 70. */
    for (int which = 0; which < 7; ++which) case_results_trap(which);
}

static void case_epoch(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTSTRINGS_ENTRY, &p), "epoch case: strings fixture failed to compile");
    retained_cell = 0;
    l_bind_host(ctx, HOST_SHOUT_STRINGS_NAME, host_shout_capture, NULL);
    l_bind_host(ctx, HOST_LEN_STRINGS_NAME, host_len, NULL);
    check(try_execute(ctx, p, &result), "epoch case: strings execution trapped");
    check(result == 42, "epoch case: strings result is not 42");
    check(retained_cell != 0, "epoch case: no dynamic cell was captured");
    /* Same context, second program: mode 6 resolves the cell captured under
       the previous execution's epoch; string_view must fail (-1). */
    Program *bogus = NULL;
    check(try_compile(ctx, HOSTBOGUS_ENTRY, &bogus), "epoch case: bogus fixture failed to compile on the same context");
    int32_t mode = 6;
    l_bind_host(ctx, HOST_BOGUS_NAME, host_bogus, &mode);
    check(!try_execute(ctx, bogus, &result), "epoch case: foreign-epoch cell unexpectedly succeeded");
    check(ctx->status == 70, "epoch case: status is not 70");
    destroy(ctx);
}

static void case_epoch_wrap(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    FILE *input = tmpfile(), *output = tmpfile(), *error = tmpfile();
    check(input && output && error, "epoch-wrap case: cannot create temporary streams");
    check(try_compile(ctx, HOSTSTRINGS_ENTRY, &p), "epoch-wrap case: fixture failed to compile");
    l_bind_host(ctx, HOST_SHOUT_STRINGS_NAME, host_shout, NULL);
    l_bind_host(ctx, HOST_LEN_STRINGS_NAME, host_len, NULL);
    /* 260 executions drive dyn_epoch through 255 back to 1; no crash, all 42. */
    for (int n = 0; n < 260; ++n) {
        int32_t result = 0;
        check(try_execute_io(ctx, p, input, output, error, &result), "epoch-wrap case: execution trapped");
        check(result == 42, "epoch-wrap case: result is not 42");
    }
    fclose(input);
    fclose(output);
    fclose(error);
    destroy(ctx);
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
    case_typed_match();
    case_typed_mismatch_result();
    case_typed_mismatch_count();
    case_typed_mismatch_param();
    case_typed_zero_params();
    case_results();
    case_epoch();
    case_epoch_wrap();
    case_roundtrip();
    puts("hostcall: ok");
    return 0;
}
