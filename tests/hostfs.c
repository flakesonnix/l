#define _POSIX_C_SOURCE 200809L
#define _XOPEN_SOURCE 700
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
#define HOSTFS_RENAMED_PATH "build/hostfs-test.txt.renamed"
/* Exact linked names, verified with `./build/l inspect` on the compiled fixture. */
#define FS_OPEN_NAME "stdlib::std::fs::fs_open"
#define FS_READ_BYTE_NAME "stdlib::std::fs::fs_read_byte"
#define FS_WRITE_STRING_NAME "stdlib::std::fs::fs_write_string"
#define FS_CLOSE_NAME "stdlib::std::fs::fs_close"
#define FS_EXISTS_NAME "stdlib::std::fs::fs_exists"
#define FS_MKDIR_NAME "stdlib::std::fs::fs_mkdir"
#define FS_IS_DIR_NAME "stdlib::std::fs::fs_is_dir"
#define FS_LIST_NAME "stdlib::std::fs::fs_list"
#define FS_JOIN_NAME "stdlib::std::fs::fs_join"
#define FS_OPEN_WRITE_NAME "stdlib::std::fs::fs_open_write"
#define FS_REALPATH_NAME "stdlib::std::fs::fs_realpath"
#define FS_RENAME_NAME "stdlib::std::fs::fs_rename"
#define FS_READ_AT_NAME "stdlib::std::fs::fs_read_at"
#define STR_SLICE_NAME "stdlib::std::strings::str_slice"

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
static int32_t host_fs_open_write(HostCall *call) {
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
    FILE *file = fopen(path, "w+b");
    if (!file) return 0;
    state->files[slot] = file;
    memcpy(state->paths[slot], path, strlen(path) + 1);
    call->result[0] = slot + 1;
    return 0;
}
static int32_t host_fs_realpath(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 1 || !call->userdata) return 1;
    if (!call->intern_string) return 1;
    char path[FS_PATH_CAP];
    char *resolved = NULL;
    if (copy_path(call, call->args[0], path, sizeof(path)) == 0) {
        resolved = realpath(path, NULL);
    }
    const char *text = resolved ? resolved : "";
    uint32_t cell = call->intern_string(call, (const unsigned char *)text, (uint32_t)strlen(text));
    free(resolved);
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static int32_t host_fs_rename(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 2 || !call->userdata) return 1;
    call->result[0] = -1;
    char from[FS_PATH_CAP];
    char to[FS_PATH_CAP];
    if (copy_path(call, call->args[0], from, sizeof(from)) != 0) return 0;
    if (copy_path(call, call->args[1], to, sizeof(to)) != 0) return 0;
    call->result[0] = rename(from, to) == 0 ? 0 : -1;
    return 0;
}
static int32_t host_fs_read_at(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 3 || !call->userdata) return 1;
    if (!call->intern_string) return 1;
    int32_t offset = call->args[1];
    int32_t count = call->args[2];
    char path[FS_PATH_CAP];
    uint32_t cell;
    if (offset < 0 || count < 0 || copy_path(call, call->args[0], path, sizeof(path)) != 0) {
        cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    uint32_t want = (uint32_t)count > 65535 ? 65535 : (uint32_t)count;
    unsigned char *buffer = malloc(want ? want : 1);
    if (!buffer) {
        cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    uint32_t read_count = 0;
    FILE *file = fopen(path, "rb");
    if (file) {
        if (fseek(file, offset, SEEK_SET) == 0) {
            read_count = (uint32_t)fread(buffer, 1, want, file);
        }
        fclose(file);
    }
    cell = call->intern_string(call, buffer, read_count);
    free(buffer);
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static int32_t host_str_slice(HostCall *call) {
    if (!call || !call->result || call->arg_cells != 3 || !call->userdata) return 1;
    if (!call->intern_string || !call->string_view) return 1;
    const unsigned char *bytes = NULL;
    uint32_t length = 0;
    int32_t start = call->args[1];
    int32_t count = call->args[2];
    uint32_t cell;
    if (call->string_view(call, call->args[0], &bytes, &length) != 0 || start < 0 || count < 0 ||
        (uint32_t)start > length || (uint32_t)count > length - (uint32_t)start) {
        cell = call->intern_string(call, (const unsigned char *)"", 0);
    } else {
        cell = call->intern_string(call, bytes + start, (uint32_t)count);
    }
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static void bind_all(Context *ctx, FsState *state) {
    l_bind_host(ctx, FS_OPEN_NAME, host_fs_open, state);
    l_bind_host(ctx, FS_READ_BYTE_NAME, host_fs_read_byte, state);
    l_bind_host(ctx, FS_WRITE_STRING_NAME, host_fs_write_string, state);
    l_bind_host(ctx, FS_CLOSE_NAME, host_fs_close, state);
    l_bind_host(ctx, FS_EXISTS_NAME, host_fs_exists, state);
    l_bind_host(ctx, FS_OPEN_WRITE_NAME, host_fs_open_write, state);
    l_bind_host(ctx, FS_REALPATH_NAME, host_fs_realpath, state);
    l_bind_host(ctx, FS_RENAME_NAME, host_fs_rename, state);
    l_bind_host(ctx, FS_READ_AT_NAME, host_fs_read_at, state);
    l_bind_host(ctx, STR_SLICE_NAME, host_str_slice, state);
}
static const IrHost *find_host(const Program *p, const char *name) {
    if (!p) return NULL;
    for (uint32_t i = 0; i < p->host_count; ++i) {
        if (!strcmp(p->hosts[i].name, name)) return &p->hosts[i];
    }
    return NULL;
}
static void check_hosts(const Program *p) {
    check(p && p->host_count == 13, "fixture program does not declare thirteen hosts");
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
    host = find_host(p, FS_MKDIR_NAME);
    check(host && host->parameter_count == 1, "fs_mkdir linked name/arity differs");
    host = find_host(p, FS_IS_DIR_NAME);
    check(host && host->parameter_count == 1, "fs_is_dir linked name/arity differs");
    host = find_host(p, FS_LIST_NAME);
    check(host && host->parameter_count == 2, "fs_list linked name/arity differs");
    host = find_host(p, FS_JOIN_NAME);
    check(host && host->parameter_count == 2, "fs_join linked name/arity differs");
    host = find_host(p, FS_OPEN_WRITE_NAME);
    check(host && host->parameter_count == 1, "fs_open_write linked name/arity differs");
    host = find_host(p, FS_REALPATH_NAME);
    check(host && host->parameter_count == 1, "fs_realpath linked name/arity differs");
    host = find_host(p, FS_RENAME_NAME);
    check(host && host->parameter_count == 2, "fs_rename linked name/arity differs");
    host = find_host(p, FS_READ_AT_NAME);
    check(host && host->parameter_count == 3, "fs_read_at linked name/arity differs");
    /* str_slice is bound in bind_all but absent here: the fixture imports
       std.fs only, so its trailer carries no std.strings host. */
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
    check(ctx->host_count == 10, "success case: binding count is not ten");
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
static char stub_intern_buffer[2048];
static const char *stub_direct_paths[8];
static uint32_t stub_intern(HostCall *call, const unsigned char *bytes, uint32_t length) {
    (void)call;
    if (length >= sizeof(stub_intern_buffer)) return UINT32_MAX;
    memcpy(stub_intern_buffer, bytes, length);
    stub_intern_buffer[length] = '\0';
    return 4242;
}
static int32_t stub_path_view(HostCall *call, int32_t cell, const unsigned char **bytes, uint32_t *length) {
    (void)call;
    if (cell < 0 || cell >= 8 || !stub_direct_paths[cell]) return -1;
    *bytes = (const unsigned char *)stub_direct_paths[cell];
    *length = (uint32_t)strlen(stub_direct_paths[cell]);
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
    call.intern_string = stub_intern;
    if (use_stub) call.string_view = stub_string_view;
    check(fn(&call) == 0, "direct case: host trapped instead of returning an API code");
    return result;
}
static int32_t call_host_paths(HostFn fn, FsState *state, int32_t *args, uint32_t arg_cells) {
    int32_t result = 999999;
    HostCall call;
    memset(&call, 0, sizeof(call));
    call.args = args;
    call.arg_cells = arg_cells;
    call.result = &result;
    call.userdata = state;
    call.string_view = stub_path_view;
    call.intern_string = stub_intern;
    stub_intern_buffer[0] = '\0';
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
    check(call_host(host_fs_open_write, state, &data, 1, true) == -1,
          "direct case: open_write with embedded NUL is not -1");
    int32_t rename_embedded[2] = {data, data};
    check(call_host(host_fs_rename, state, rename_embedded, 2, true) == -1,
          "direct case: rename with embedded NUL is not -1");
    stub_intern_buffer[0] = '\0';
    check(call_host(host_fs_realpath, state, &data, 1, true) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: realpath with embedded NUL is not empty");
    /* Path-backed direct cases: stub cells index stub_direct_paths. */
    stub_direct_paths[0] = HOSTFS_PATH;
    stub_direct_paths[1] = "hello";
    stub_direct_paths[2] = "hi";
    stub_direct_paths[3] = HOSTFS_MISSING_PATH;
    stub_direct_paths[4] = HOSTFS_RENAMED_PATH;
    stub_direct_paths[5] = "build/hostfs-no-such-dir/file.txt";
    int32_t path_cell = 0;
    int32_t missing_cell = 3;
    int32_t renamed_cell = 4;
    int32_t missing_dir_cell = 5;
    remove(HOSTFS_PATH);
    remove(HOSTFS_RENAMED_PATH);
    remove(HOSTFS_MISSING_PATH);
    int32_t handle = call_host_paths(host_fs_open, state, &path_cell, 1);
    check(handle >= 1, "direct case: open for open_write setup is not a handle");
    int32_t write_hello[2] = {handle, 1};
    check(call_host_paths(host_fs_write_string, state, write_hello, 2) == 0,
          "direct case: write_string hello is not 0");
    check(call_host_paths(host_fs_close, state, &handle, 1) == 0, "direct case: close after hello is not 0");
    int32_t write_handle = call_host_paths(host_fs_open_write, state, &path_cell, 1);
    check(write_handle >= 1, "direct case: open_write truncating is not a handle");
    int32_t write_hi[2] = {write_handle, 2};
    check(call_host_paths(host_fs_write_string, state, write_hi, 2) == 0,
          "direct case: write_string hi is not 0");
    check(call_host_paths(host_fs_close, state, &write_handle, 1) == 0, "direct case: close after hi is not 0");
    int32_t read_handle = call_host_paths(host_fs_open, state, &path_cell, 1);
    check(read_handle >= 1, "direct case: reopen after open_write is not a handle");
    check(call_host_paths(host_fs_read_byte, state, &read_handle, 1) == 'h',
          "direct case: read back after truncate is not h");
    check(call_host_paths(host_fs_read_byte, state, &read_handle, 1) == 'i',
          "direct case: read back after truncate is not i");
    check(call_host_paths(host_fs_read_byte, state, &read_handle, 1) == -1,
          "direct case: read back after truncate is not EOF");
    check(call_host_paths(host_fs_close, state, &read_handle, 1) == 0,
          "direct case: close after read back is not 0");
    FILE *file = fopen(HOSTFS_PATH, "rb");
    check(file != NULL, "direct case: truncated file was not created");
    char contents[16];
    size_t count = fread(contents, 1, sizeof(contents), file);
    check(count == 2 && !memcmp(contents, "hi", 2), "direct case: truncated file contents differ");
    fclose(file);
    check(call_host_paths(host_fs_open_write, state, &missing_dir_cell, 1) == -1,
          "direct case: open_write in missing directory is not -1");
    int32_t rename_missing[2] = {missing_cell, renamed_cell};
    check(call_host_paths(host_fs_rename, state, rename_missing, 2) == -1,
          "direct case: rename of missing source is not -1");
    check(call_host_paths(host_fs_realpath, state, &missing_cell, 1) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: realpath of missing path is not empty");
    check(call_host_paths(host_fs_realpath, state, &path_cell, 1) == 4242,
          "direct case: realpath of existing path did not intern");
    size_t resolved_length = strlen(stub_intern_buffer);
    size_t path_length = strlen(HOSTFS_PATH);
    check(resolved_length > path_length &&
              !strcmp(stub_intern_buffer + resolved_length - path_length, HOSTFS_PATH),
          "direct case: realpath does not end with the path");
    int32_t rename_ok[2] = {path_cell, renamed_cell};
    check(call_host_paths(host_fs_rename, state, rename_ok, 2) == 0, "direct case: rename existing is not 0");
    file = fopen(HOSTFS_RENAMED_PATH, "rb");
    check(file != NULL, "direct case: renamed file was not created");
    count = fread(contents, 1, sizeof(contents), file);
    check(count == 2 && !memcmp(contents, "hi", 2), "direct case: renamed file contents differ");
    fclose(file);
    check(remove(HOSTFS_RENAMED_PATH) == 0, "direct case: cannot remove renamed file");
    close_all(state);
    free(state);
}

/* Direct host-call checks for fs_read_at and str_slice. */
static void case_read_at_slice(void) {
    FsState *state = calloc(1, sizeof(*state));
    check(state != NULL, "read_at/slice case: cannot allocate fs state");
    /* Known file contents for read_at. */
    remove(HOSTFS_PATH);
    remove(HOSTFS_MISSING_PATH);
    FILE *file = fopen(HOSTFS_PATH, "wb");
    check(file != NULL, "read_at/slice case: cannot create test file");
    check(fwrite("hello", 1, 5, file) == 5, "read_at/slice case: cannot write test file");
    check(fclose(file) == 0, "read_at/slice case: cannot close test file");
    stub_direct_paths[0] = HOSTFS_PATH;
    stub_direct_paths[1] = "hello";
    stub_direct_paths[2] = "";
    stub_direct_paths[3] = HOSTFS_MISSING_PATH;
    int32_t path_cell = 0;
    int32_t hello_cell = 1;
    int32_t empty_cell = 2;
    int32_t missing_cell = 3;
    int32_t invalid_cell = -1;
    /* fs_read_at: valid slices. */
    int32_t read_ell[3] = {path_cell, 1, 3};
    check(call_host_paths(host_fs_read_at, state, read_ell, 3) == 4242 && !strcmp(stub_intern_buffer, "ell"),
          "direct case: read_at valid slice is not ell");
    int32_t read_all[3] = {path_cell, 0, 5};
    check(call_host_paths(host_fs_read_at, state, read_all, 3) == 4242 && !strcmp(stub_intern_buffer, "hello"),
          "direct case: read_at full file is not hello");
    int32_t read_cap[3] = {path_cell, 0, 70000};
    check(call_host_paths(host_fs_read_at, state, read_cap, 3) == 4242 && !strcmp(stub_intern_buffer, "hello"),
          "direct case: read_at count above cap is not hello");
    /* fs_read_at: empty results. */
    int32_t read_beyond[3] = {path_cell, 100, 3};
    check(call_host_paths(host_fs_read_at, state, read_beyond, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: read_at offset beyond EOF is not empty");
    int32_t read_neg_offset[3] = {path_cell, -1, 2};
    check(call_host_paths(host_fs_read_at, state, read_neg_offset, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: read_at negative offset is not empty");
    int32_t read_neg_count[3] = {path_cell, 0, -1};
    check(call_host_paths(host_fs_read_at, state, read_neg_count, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: read_at negative count is not empty");
    int32_t read_missing[3] = {missing_cell, 0, 5};
    check(call_host_paths(host_fs_read_at, state, read_missing, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: read_at missing file is not empty");
    int32_t read_bad_path[3] = {invalid_cell, 0, 5};
    check(call_host_paths(host_fs_read_at, state, read_bad_path, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: read_at invalid path cell is not empty");
    int32_t read_zero[3] = {path_cell, 0, 0};
    check(call_host_paths(host_fs_read_at, state, read_zero, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: read_at zero count is not empty");
    /* Embedded-NUL path is rejected by copy_path. */
    int32_t read_embedded[3] = {0, 0, 5};
    check(call_host(host_fs_read_at, state, read_embedded, 3, true) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: read_at embedded NUL path is not empty");
    /* str_slice: valid slices. */
    int32_t slice_ell[3] = {hello_cell, 1, 3};
    check(call_host_paths(host_str_slice, state, slice_ell, 3) == 4242 && !strcmp(stub_intern_buffer, "ell"),
          "direct case: str_slice valid slice is not ell");
    int32_t slice_all[3] = {hello_cell, 0, 5};
    check(call_host_paths(host_str_slice, state, slice_all, 3) == 4242 && !strcmp(stub_intern_buffer, "hello"),
          "direct case: str_slice full string is not hello");
    int32_t slice_at_end[3] = {hello_cell, 5, 0};
    check(call_host_paths(host_str_slice, state, slice_at_end, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: str_slice empty slice at end is not empty");
    /* str_slice: empty results. */
    int32_t slice_empty[3] = {empty_cell, 0, 0};
    check(call_host_paths(host_str_slice, state, slice_empty, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: str_slice of empty string is not empty");
    int32_t slice_overrun[3] = {hello_cell, 4, 2};
    check(call_host_paths(host_str_slice, state, slice_overrun, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: str_slice out of range is not empty");
    int32_t slice_beyond[3] = {hello_cell, 6, 0};
    check(call_host_paths(host_str_slice, state, slice_beyond, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: str_slice start beyond end is not empty");
    int32_t slice_neg_start[3] = {hello_cell, -1, 2};
    check(call_host_paths(host_str_slice, state, slice_neg_start, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: str_slice negative start is not empty");
    int32_t slice_neg_len[3] = {hello_cell, 1, -1};
    check(call_host_paths(host_str_slice, state, slice_neg_len, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: str_slice negative length is not empty");
    int32_t slice_none[3] = {invalid_cell, 0, 1};
    check(call_host_paths(host_str_slice, state, slice_none, 3) == 4242 && stub_intern_buffer[0] == '\0',
          "direct case: str_slice invalid cell is not empty");
    close_all(state);
    free(state);
    check(remove(HOSTFS_PATH) == 0, "read_at/slice case: cannot remove test file");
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
    case_read_at_slice();
    case_missing_binding();
    case_wrong0();
    case_wrongvoid();
    case_wrong_others();
    case_rebind();
    remove(HOSTFS_PATH);
    remove(HOSTFS_MISSING_PATH);
    remove(HOSTFS_RENAMED_PATH);
    puts("hostfs: ok");
    return 0;
}
