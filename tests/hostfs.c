#include "../bootstrap/stage0/l.h"

#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#define HOSTFS_ENTRY "tests/hostfs.l"
#define HOSTFS_MANIFEST "tests/hostcall-package.json"
#define HOSTFS_WRONG_ENTRY "tests/hostwrong.l"
#define HOSTFS_WRONG_MANIFEST "tests/hostfs-wrong0-package.json"
#define HOSTFS_WRONGVOID_ENTRY "tests/hostwrongvoid.l"
#define HOSTFS_WRONGVOID_MANIFEST "tests/hostfs-wrongvoid-package.json"
#define HOSTFS_OPENONLY_ENTRY "tests/hostopen.l"
#define HOSTFS_PATH "build/hostfs-test.txt"
#define HOSTFS_MISSING_PATH "build/hostfs-test.txt.missing"
/* Exact linked names, verified with `./build/l inspect` on the compiled fixture. */
#define FS_OPEN_NAME "stdlib::std::fs::fs_open"
#define FS_READ_BYTE_NAME "stdlib::std::fs::fs_read_byte"
#define FS_WRITE_STRING_NAME "stdlib::std::fs::fs_write_string"
#define FS_CLOSE_NAME "stdlib::std::fs::fs_close"
#define FS_EXISTS_NAME "stdlib::std::fs::fs_exists"

#define FS_MAX_HANDLES 16
#define FS_PATH_CAP 1024

typedef struct {
    FILE *files[FS_MAX_HANDLES];
    char paths[FS_MAX_HANDLES][FS_PATH_CAP];
} FsState;

static _Noreturn void failed(const char *message) {
    fprintf(stderr, "hostfs: %s\n", message);
    exit(1);
}
static void check(bool condition, const char *message) {
    if (!condition) failed(message);
}
static Context *new_context(void) {
    Context *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) failed("cannot allocate context");
    ctx->filename = HOSTFS_ENTRY;
    return ctx;
}
static void destroy(Context *ctx) {
    cleanup(ctx);
    free(ctx);
}

/* Each helper establishes its own setjmp so a trap longjmps to a live frame. */
static bool try_compile(Context *ctx, const char *manifest, const char *entry, Program **out) {
    ctx->filename = entry;
    if (setjmp(ctx->failure)) return false;
    ModuleConfig *config = read_manifest(ctx, manifest);
    size_t length = 0;
    unsigned char *bytes = read_file(ctx, entry, &length);
    Ast *ast = load_modules(ctx, config, entry, bytes, length);
    analyze(ctx, ast);
    Program *p = lower(ctx, ast);
    verify(ctx, p);
    *out = p;
    return true;
}
static bool try_execute(Context *ctx, const Program *p, int32_t *out) {
    if (setjmp(ctx->failure)) return false;
    *out = execute_program_io(ctx, p, stdin, stdout, stderr);
    return true;
}

/* Copy a borrowed string_view path into a NUL-terminated buffer.
   Returns 0 on success, -1 on a bad/overlong/embedded-NUL path. */
static int copy_path(HostCall *call, int32_t cell, char *buffer, size_t capacity) {
    const unsigned char *bytes = NULL;
    uint32_t length = 0;
    if (!call || !call->string_view) return -1;
    if (call->string_view(call, cell, &bytes, &length) != 0) return -1;
    if (length >= capacity) return -1;
    for (uint32_t i = 0; i < length; ++i) {
        if (bytes[i] == '\0') return -1;
    }
    memcpy(buffer, bytes, length);
    buffer[length] = '\0';
    return 0;
}
static FILE *lookup_handle(FsState *state, int32_t handle) {
    if (!state || handle < 1 || handle > FS_MAX_HANDLES) return NULL;
    return state->files[handle - 1];
}

/* Host contract: fill result[0] with the API code and return 0 to the VM;
   return nonzero (trap) only for a malformed call. */
static int32_t host_fs_open(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 1 || !call->userdata) return 1;
    FsState *state = call->userdata;
    call->result[0] = -1;
    char path[FS_PATH_CAP];
    if (copy_path(call, call->args[0], path, sizeof(path)) != 0) return 0;
    int slot = -1;
    for (int i = 0; i < FS_MAX_HANDLES; ++i) {
        if (!state->files[i]) { slot = i; break; }
    }
    if (slot < 0) return 0;
    /* Creates-or-opens read/write: "r+" preserves an existing file; "w+"
       creates it (only reached when "r+" failed, e.g. it did not exist). */
    FILE *file = fopen(path, "r+b");
    if (!file) file = fopen(path, "w+b");
    if (!file) return 0;
    state->files[slot] = file;
    memcpy(state->paths[slot], path, strlen(path) + 1);
    call->result[0] = slot + 1;
    return 0;
}
static int32_t host_fs_read_byte(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 1 || !call->userdata) return 1;
    FsState *state = call->userdata;
    FILE *file = lookup_handle(state, call->args[0]);
    if (!file) { call->result[0] = -2; return 0; }
    int byte = fgetc(file);
    if (byte == EOF) { call->result[0] = ferror(file) ? -3 : -1; return 0; }
    call->result[0] = byte;
    return 0;
}
static int32_t host_fs_write_string(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 2 || !call->userdata) return 1;
    FsState *state = call->userdata;
    FILE *file = lookup_handle(state, call->args[0]);
    if (!file) { call->result[0] = -2; return 0; }
    call->result[0] = -1;
    if (!call->string_view) return 1;
    const unsigned char *bytes = NULL;
    uint32_t length = 0;
    if (call->string_view(call, call->args[1], &bytes, &length) != 0) return 0;
    if (length > 0 && fwrite(bytes, 1, length, file) != length) return 0;
    if (fflush(file) != 0) return 0;
    call->result[0] = 0;
    return 0;
}
static int32_t host_fs_close(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 1 || !call->userdata) return 1;
    FsState *state = call->userdata;
    FILE *file = lookup_handle(state, call->args[0]);
    if (!file) { call->result[0] = -2; return 0; }
    int closed = fclose(file);
    state->files[call->args[0] - 1] = NULL;
    state->paths[call->args[0] - 1][0] = '\0';
    call->result[0] = closed == 0 ? 0 : -1;
    return 0;
}
static int32_t host_fs_exists(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 1 || !call->userdata) return 1;
    call->result[0] = 0;
    char path[FS_PATH_CAP];
    if (copy_path(call, call->args[0], path, sizeof(path)) != 0) return 0;
    struct stat info;
    if (stat(path, &info) == 0) call->result[0] = 1;
    return 0;
}
static void bind_all(Context *ctx, FsState *state) {
    l_bind_host(ctx, FS_OPEN_NAME, host_fs_open, state);
    l_bind_host(ctx, FS_READ_BYTE_NAME, host_fs_read_byte, state);
    l_bind_host(ctx, FS_WRITE_STRING_NAME, host_fs_write_string, state);
    l_bind_host(ctx, FS_CLOSE_NAME, host_fs_close, state);
    l_bind_host(ctx, FS_EXISTS_NAME, host_fs_exists, state);
}
static const IrHost *find_host(const Program *p, const char *name) {
    if (!p) return NULL;
    for (uint32_t i = 0; i < p->host_count; ++i) {
        if (!strcmp(p->hosts[i].name, name)) return &p->hosts[i];
    }
    return NULL;
}
static void check_hosts(const Program *p) {
    check(p && p->host_count == 9, "fixture program does not declare nine hosts");
    const IrHost *host;
    host = find_host(p, FS_OPEN_NAME);
    check(host && host->parameter_count == 1, "fs_open linked name/arity differs");
    host = find_host(p, FS_READ_BYTE_NAME);
    check(host && host->parameter_count == 1, "fs_read_byte linked name/arity differs");
    host = find_host(p, FS_WRITE_STRING_NAME);
    check(host && host->parameter_count == 2, "fs_write_string linked name/arity differs");
    host = find_host(p, FS_CLOSE_NAME);
    check(host && host->parameter_count == 1, "fs_close linked name/arity differs");
    host = find_host(p, FS_EXISTS_NAME);
    check(host && host->parameter_count == 1, "fs_exists linked name/arity differs");
}
static void close_all(FsState *state) {
    for (int i = 0; i < FS_MAX_HANDLES; ++i) {
        if (state->files[i]) { fclose(state->files[i]); state->files[i] = NULL; }
    }
}

static void case_success(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    FsState *state = calloc(1, sizeof(*state));
    check(state != NULL, "success case: cannot allocate fs state");
    int32_t result = 0;
    /* Start clean so a stale longer file cannot leak past the EOF check. */
    remove(HOSTFS_PATH);
    remove(HOSTFS_MISSING_PATH);
    check(try_compile(ctx, HOSTFS_MANIFEST, HOSTFS_ENTRY, &p), "success case: fixture failed to compile");
    check_hosts(p);
    bind_all(ctx, state);
    check(ctx->host_count == 5, "success case: binding count is not five");
    check(try_execute(ctx, p, &result), "success case: execution trapped");
    check(result == 42, "success case: result is not 42");
    close_all(state);
    /* The file must hold exactly "hello" after the run. */
    FILE *file = fopen(HOSTFS_PATH, "rb");
    check(file != NULL, "success case: test file was not created");
    char contents[16];
    size_t count = fread(contents, 1, sizeof(contents), file);
    check(count == 5 && !memcmp(contents, "hello", 5), "success case: test file contents differ");
    fclose(file);
    free(state);
    destroy(ctx);
    check(remove(HOSTFS_PATH) == 0, "success case: cannot remove test file");
}

/* Direct host-call checks for handles the fixture program never presents. */
static int32_t stub_string_view(HostCall *call, int32_t cell, const unsigned char **bytes, uint32_t *length) {
    (void)call;
    (void)cell;
    static const unsigned char embedded[] = {'a', '\0', 'b'};
    *bytes = embedded;
    *length = sizeof(embedded);
    return 0;
}
static int32_t call_host(HostFn fn, FsState *state, int32_t *args, uint32_t arg_cells, bool use_stub) {
    int32_t result = 999999;
    HostCall call;
    memset(&call, 0, sizeof(call));
    call.args = args;
    call.arg_cells = arg_cells;
    call.result = &result;
    call.userdata = state;
    if (use_stub) call.string_view = stub_string_view;
    check(fn(&call) == 0, "direct case: host trapped instead of returning an API code");
    return result;
}
static void case_invalid_handles(void) {
    FsState *state = calloc(1, sizeof(*state));
    check(state != NULL, "direct case: cannot allocate fs state");
    int32_t zero = 0;
    int32_t sixteen = 16;
    int32_t seventeen = 17;
    int32_t negative = -1;
    int32_t data = 0;
    check(call_host(host_fs_close, state, &zero, 1, false) == -2, "direct case: close(0) is not -2");
    check(call_host(host_fs_close, state, &sixteen, 1, false) == -2, "direct case: close(unopened) is not -2");
    check(call_host(host_fs_close, state, &seventeen, 1, false) == -2, "direct case: close(17) is not -2");
    check(call_host(host_fs_close, state, &negative, 1, false) == -2, "direct case: close(-1) is not -2");
    check(call_host(host_fs_read_byte, state, &zero, 1, false) == -2, "direct case: read_byte(0) is not -2");
    int32_t write_args[2] = {zero, data};
    check(call_host(host_fs_write_string, state, write_args, 2, false) == -2,
          "direct case: write_string(0, ...) is not -2");
    /* Embedded-NUL paths are rejected: open fails (-1), exists reports 0. */
    check(call_host(host_fs_open, state, &data, 1, true) == -1, "direct case: open with embedded NUL is not -1");
    check(call_host(host_fs_exists, state, &data, 1, true) == 0, "direct case: exists with embedded NUL is not 0");
    close_all(state);
    free(state);
}

static void case_missing_binding(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    remove(HOSTFS_PATH);
    remove(HOSTFS_MISSING_PATH);
    check(try_compile(ctx, HOSTFS_MANIFEST, HOSTFS_ENTRY, &p), "missing-binding case: fixture failed to compile");
    check_hosts(p);
    check(!try_execute(ctx, p, &result), "missing-binding case: execution unexpectedly succeeded");
    check(ctx->status == 70, "missing-binding case: status is not 70");
    destroy(ctx);
    remove(HOSTFS_PATH);
    remove(HOSTFS_MISSING_PATH);
}

/* Fake fs_open() takes no argument: the CLI handler's arg_cells guard
   must trap (status 70), not crash. */
static void case_wrong0(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTFS_WRONG_MANIFEST, HOSTFS_WRONG_ENTRY, &p), "wrong0 case: fixture failed to compile");
    l_bind_cli_fs(ctx);
    check(!try_execute(ctx, p, &result), "wrong0 case: execution unexpectedly succeeded");
    check(ctx->status == 70, "wrong0 case: status is not 70");
    destroy(ctx);
}

/* Fake fs_open returns void: call->result is NULL, so the CLI handler's
   result guard must trap (status 70), not crash. */
static void case_wrongvoid(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    check(try_compile(ctx, HOSTFS_WRONGVOID_MANIFEST, HOSTFS_WRONGVOID_ENTRY, &p), "wrongvoid case: fixture failed to compile");
    l_bind_cli_fs(ctx);
    check(!try_execute(ctx, p, &result), "wrongvoid case: execution unexpectedly succeeded");
    check(ctx->status == 70, "wrongvoid case: status is not 70");
    destroy(ctx);
}

/* Wrong signatures for the remaining CLI handlers: each guard must trap. */
static void case_wrong_others(void) {
    static const char *const manifests[] = {
        "tests/hostfs-wrongread-package.json", "tests/hostfs-wrongwrite-package.json",
        "tests/hostfs-wrongclose-package.json", "tests/hostfs-wrongexists-package.json",
    };
    static const char *const entries[] = {
        "tests/hostwrongread.l", "tests/hostwrongwrite.l",
        "tests/hostwrongclose.l", "tests/hostwrongexists.l",
    };
    for (unsigned n = 0; n < sizeof(manifests) / sizeof(*manifests); ++n) {
        Context *ctx = new_context();
        Program *p = NULL;
        int32_t result = 0;
        check(try_compile(ctx, manifests[n], entries[n], &p), "wrong-others: fixture failed to compile");
        l_bind_cli_fs(ctx);
        check(!try_execute(ctx, p, &result), "wrong-others: execution unexpectedly succeeded");
        check(ctx->status == 70, "wrong-others: status is not 70");
        destroy(ctx);
    }
}

/* The open-only fixture leaves its CLI handle open. Rebinding must close
   the leftover handle, and the same program must run again on the same
   context. */
static void case_rebind(void) {
    Context *ctx = new_context();
    Program *p = NULL;
    int32_t result = 0;
    remove(HOSTFS_PATH);
    check(try_compile(ctx, HOSTFS_MANIFEST, HOSTFS_OPENONLY_ENTRY, &p), "rebind case: fixture failed to compile");
    l_bind_cli_fs(ctx);
    check(try_execute(ctx, p, &result), "rebind case: first execution trapped");
    check(result == 42, "rebind case: first result is not 42");
    l_bind_cli_fs(ctx);
    check(try_execute(ctx, p, &result), "rebind case: second execution trapped");
    check(result == 42, "rebind case: second result is not 42");
    /* Close the handle left open by the second run before destroying. */
    l_bind_cli_fs(ctx);
    destroy(ctx);
    remove(HOSTFS_PATH);
}

int main(void) {
    case_success();
    case_invalid_handles();
    case_missing_binding();
    case_wrong0();
    case_wrongvoid();
    case_wrong_others();
    case_rebind();
    remove(HOSTFS_PATH);
    remove(HOSTFS_MISSING_PATH);
    puts("hostfs: ok");
    return 0;
}
