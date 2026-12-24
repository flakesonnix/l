#define _POSIX_C_SOURCE 200809L
#include "../bootstrap/stage0/l.h"

#include <errno.h>
#include <stdlib.h>
#include <signal.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include "source.h"

/* Linker interposition exercises real error handling without production hooks. */
void *__real_calloc(size_t, size_t);
FILE *__real_fopen(const char *, const char *);
size_t __real_fread(void *, size_t, size_t, FILE *);
int __real_ferror(FILE *);
int __real_fclose(FILE *);
int __real_stat(const char *, struct stat *);
ssize_t __real_readlink(const char *, char *, size_t);
pid_t __real_fork(void);
int __real_pipe(int *);
pid_t __real_waitpid(pid_t, int *, int);
FILE *__real_tmpfile(void);
size_t __real_fwrite(const void *, size_t, size_t, FILE *);
static bool fail_allocation;
static int fail_read;
static bool fail_close;
static unsigned close_skip;
static const char *fail_stat_path;
static int fail_stat_error;
static int fail_readlink;
static int fail_tmpfile;
static int fail_fwrite;
static FILE *io_stream;
static const char *allocation_path;
static FILE *allocation_file;
static unsigned allocation_skip, allocation_closes;
static bool allocation_close_failure, allocation_limited;
static Context *allocation_limit;

void *__wrap_calloc(size_t count, size_t size) {
    if (fail_allocation && allocation_skip) --allocation_skip;
    else if (fail_allocation) { fail_allocation = false; return NULL; }
    return __real_calloc(count, size);
}
FILE *__wrap_fopen(const char *path, const char *mode) {
    FILE *file = __real_fopen(path, mode);
    if (file && allocation_path && !strcmp(path, allocation_path) && !strcmp(mode, "rb")) {
        if (allocation_file) exit(1);
        allocation_file = file;
        if (allocation_limit) {
            if (!allocation_skip) allocation_limit->allocated = 128u * 1024u * 1024u;
        } else fail_allocation = true;
        if (allocation_close_failure) fail_close = true;
    }
    return file;
}
size_t __wrap_fread(void *data, size_t size, size_t count, FILE *file) {
    if (file == allocation_file && allocation_limit && allocation_skip && !--allocation_skip)
        allocation_limit->allocated = 128u * 1024u * 1024u;
    if (fail_read == 1) { fail_read = 2; return 0; }
    if (fail_read == 3) { fail_read = 0; return 0; }
    return __real_fread(data, size, count, file);
}
int __wrap_ferror(FILE *file) {
    if (fail_read == 2) { fail_read = 0; return 1; }
    return __real_ferror(file);
}
int __wrap_fclose(FILE *file) {
    if (file == allocation_file) { allocation_file = NULL; ++allocation_closes; }
    int result = __real_fclose(file);
    if (fail_close && close_skip) --close_skip;
    else if (fail_close) { fail_close = false; return EOF; }
    return result;
}
int __wrap_stat(const char *path, struct stat *info) {
    if (fail_stat_path && !strcmp(path, fail_stat_path)) {
        fail_stat_path = NULL; errno = fail_stat_error; return -1;
    }
    return __real_stat(path, info);
}
ssize_t __wrap_readlink(const char *path, char *buf, size_t size) {
    if (fail_readlink) return -1;
    return __real_readlink(path, buf, size);
}

static bool fail_fork;
pid_t __wrap_fork(void) {
    if (fail_fork) return -1;
    return __real_fork();
}
static bool fail_pipe;
static int wait_mode;
static int wait_eintr_left;
int __wrap_pipe(int *fds) {
    if (fail_pipe) { errno = EMFILE; return -1; }
    return __real_pipe(fds);
}
pid_t __wrap_waitpid(pid_t pid, int *status, int options) {
    if (wait_mode == 2) { errno = ECHILD; return -1; }
    if (wait_mode == 1 && wait_eintr_left) { --wait_eintr_left; errno = EINTR; return -1; }
    return __real_waitpid(pid, status, options);
}
FILE *__wrap_tmpfile(void) {
    if (fail_tmpfile) return NULL;
    return __real_tmpfile();
}
size_t __wrap_fwrite(const void *data, size_t size, size_t count, FILE *file) {
    if (fail_fwrite) return 0;
    return __real_fwrite(data, size, count, file);
}

static Ast *frontend(Context *ctx, const char *source) {
    source = test_source(ctx, source);
    size_t count;
    Token *tokens = lex(ctx, source, strlen(source), &count);
    return parse(ctx, tokens, count);
}
static void memory_one(Context *ctx) { (void)allocate(ctx, 128u * 1024u * 1024u + 1); }
static void memory_total(Context *ctx) { ctx->allocated = 128u * 1024u * 1024u; (void)allocate(ctx, 1); }
static void memory_system(Context *ctx) { fail_allocation = true; (void)allocate(ctx, 1); }
static void vector_growth(Context *ctx) {
    void *data = NULL; size_t capacity = 0;
    reserve(ctx, &data, &capacity, 100, 1);
    if (capacity < 100) exit(1);
}
static void vector_overflow(Context *ctx) {
    void *data = NULL; size_t capacity = 0;
    reserve(ctx, &data, &capacity, SIZE_MAX, 1);
}
static void vector_element_overflow(Context *ctx) {
    void *data = NULL; size_t capacity = 0;
    reserve(ctx, &data, &capacity, 1, SIZE_MAX);
}
static void missing_filename(Context *ctx) { ctx->filename = NULL; fail(ctx, 0, 0, "test diagnostic"); }
static void type_names(Context *ctx) {
    (void)ctx;
    if (strcmp(type_name(TY_AUTO), "auto") || strcmp(type_name(TY_NAMED), "unresolved type") ||
        strcmp(type_name(TY_STRUCT), "struct") || strcmp(type_name((Type)(TY_STRUCT + 1)), "struct") ||
        strcmp(type_name(TY_ENUM), "enum") || strcmp(type_name((Type)(TY_ENUM + 1)), "enum") ||
        strcmp(type_name(TY_BYTE), "byte") || strcmp(type_name(TY_STRING), "string") || strcmp(type_name((Type)UINT32_MAX), "invalid")) exit(1);
}
static void syntax_depth(Context *ctx) { ctx->nesting = L_MAX_DEPTH; enter(ctx, (Token){0}); }
static void nul_source(Context *ctx) { size_t count; (void)lex(ctx, "\0", 1, &count); }
static void nul_block(Context *ctx) { size_t count; (void)lex(ctx, "/*\0*/", 5, &count); }
static void nul_line(Context *ctx) { size_t count; (void)lex(ctx, "//\0\n", 4, &count); }
static void lex_edges(Context *ctx) {
    size_t count;
    (void)lex(ctx, "name9_", 6, &count);
    (void)lex(ctx, "/", 1, &count);
    (void)lex(ctx, "//", 2, &count);
}
static void path_edges(Context *ctx) {
    if (strcmp(relative_path(ctx, "/", "abc"), "/abc") || strcmp(relative_path(ctx, "", "abc"), "abc") ||
        strcmp(source_directory(ctx, "/package.json"), "/")) exit(1);
}
static void canonical_memory(Context *ctx) {
    fail_allocation = true;
    (void)canonical_path(ctx, "examples/package.json");
}
static void read_failure(Context *ctx) {
    size_t length;
    fail_read = 1;
    (void)read_file(ctx, "examples/answer.l", &length);
}
static void read_zero(Context *ctx) {
    size_t length;
    fail_read = 3;
    (void)read_file(ctx, "examples/answer.l", &length);
}
static void read_growth(Context *ctx) {
    FILE *file = fopen("build/fault-input", "wb");
    if (!file) exit(1);
    for (unsigned i = 0; i < 9000; ++i) fputc(' ', file);
    fclose(file);
    size_t length;
    (void)read_file(ctx, "build/fault-input", &length);
    if (length != 9000) exit(1);
}
static void read_limit(Context *ctx) {
    FILE *file = fopen("build/fault-input", "wb");
    if (!file) exit(1);
    if (fseek(file, 16L * 1024 * 1024, SEEK_SET)) exit(1);
    fputc(' ', file); fclose(file);
    size_t length;
    (void)read_file(ctx, "build/fault-input", &length);
}
static void close_failure(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){return 0;}"); analyze(ctx, ast);
    Program *p = lower(ctx, ast);
    fail_close = true;
    write_bytecode(ctx, p, "build/fault-output.lbc");
}
static size_t input_length, returned_length;
static size_t input_budget;
static void input_close_failure(Context *ctx) {
    fail_close = true;
    (void)read_file(ctx, "build/fault-input", &returned_length);
}
static void input_close_recovery(Context *ctx) {
    size_t length;
    unsigned char *bytes = read_file(ctx, "build/fault-input", &length);
    if (length != input_length || bytes[length]) exit(1);
    for (size_t n = 0; n < length; ++n) if (bytes[n] != (unsigned char)n) exit(1);
}
static void input_eof_budget(Context *ctx) {
    ctx->allocated = 128u * 1024u * 1024u - input_budget;
    unsigned char *bytes = read_file(ctx, "build/fault-input", &returned_length);
    if (returned_length != input_length || bytes[returned_length]) exit(1);
    for (size_t n = 0; n < returned_length; ++n) if (bytes[n] != (unsigned char)n) exit(1);
}
static void read_failure_close(Context *ctx) { fail_close = true; read_failure(ctx); }
static void read_zero_close(Context *ctx) { fail_close = true; read_zero(ctx); }
static void read_limit_close(Context *ctx) { fail_close = true; close_skip = 1; read_limit(ctx); }

static void put_file(const char *path, const char *text) {
    FILE *file = fopen(path, "wb");
    if (!file || fputs(text, file) == EOF || fclose(file)) { fprintf(stderr, "put_file failed: %s\n", path); exit(1); }
}
static void same_file(Context *ctx, const char *path, const void *expected, size_t size) {
    size_t length;
    unsigned char *bytes = read_file(ctx, path, &length);
    if (length != size || memcmp(bytes, expected, size)) exit(1);
    release(ctx, bytes);
}
static void input_close_lifecycle(Context *ctx) {
    const char *source = "module fault.fault_main;import fault.fault_dep as dep;int main(){return dep::answer();}";
    const char *dependency = "module fault.fault_dep;pub int answer(){return 42;}";
    const char *manifest = "{\"version\":1,\"package\":\"fault\",\"module_roots\":["
        "{\"package\":\"fault\",\"prefix\":\"fault\",\"path\":\".\"}],\"dependencies\":[]}";
    put_file("build/fault_main.l", source); put_file("build/fault_dep.l", dependency);
    put_file("build/fault-package.json", manifest);
    char *compile[] = {"l", "compile", "build/fault_main.l", "--manifest", "build/fault-package.json", "-o", "build/fault-close.lbc", NULL};
    if (l_main(7, compile)) exit(1);
    size_t original_length;
    unsigned char *original = read_file(ctx, "build/fault-close.lbc", &original_length);
    unsigned commands = 0;
    for (unsigned operation = 0; operation < 4; ++operation) {
        char *args[] = {"l", "check", "build/fault_main.l", "--manifest", "build/fault-package.json", "-o", "build/fault-output.lbc", NULL};
        const char *operations[] = {"check", "run", "inspect", "compile"};
        args[1] = (char *)operations[operation];
        for (unsigned input = 0; input < 3; ++input) {
            put_file("build/fault-output.lbc", "unchanged");
            fail_close = true; close_skip = input; /* Entry source, manifest, then imported source. */
            if (l_main(operation == 3 ? 7 : 5, args) != 74 || fail_close || close_skip) exit(1);
            same_file(ctx, "build/fault-output.lbc", "unchanged", 9);
            same_file(ctx, "build/fault_main.l", source, strlen(source));
            same_file(ctx, "build/fault_dep.l", dependency, strlen(dependency));
            same_file(ctx, "build/fault-package.json", manifest, strlen(manifest));
            same_file(ctx, "build/fault-close.lbc", original, original_length);
            if (l_main(operation == 3 ? 7 : 5, args) != (operation == 1 ? 42 : 0)) exit(1);
            if (operation == 3) same_file(ctx, "build/fault-output.lbc", original, original_length);
            commands += 2;
        }
    }
    for (unsigned operation = 0; operation < 3; ++operation) {
        char *args[] = {"l", "check", "build/fault-close.lbc", NULL};
        const char *operations[] = {"check", "run", "inspect"};
        args[1] = (char *)operations[operation];
        fail_close = true;
        if (l_main(3, args) != 74 || fail_close) exit(1);
        same_file(ctx, "build/fault-close.lbc", original, original_length);
        if (l_main(3, args) != (operation == 1 ? 42 : 0)) exit(1);
        commands += 2;
    }
    /* A close failure precedes parsing; the same malformed contents still reject on retry. */
    for (unsigned input = 0; input < 4; ++input) {
        const char *paths[] = {"build/fault_main.l", "build/fault-package.json", "build/fault_dep.l", "build/fault-invalid.lbc"};
        const char *contents[] = {source, manifest, dependency, "invalid"};
        char *args[] = {"l", "check", "build/fault_main.l", "--manifest", "build/fault-package.json", NULL};
        if (input == 3) args[2] = "build/fault-invalid.lbc";
        put_file(paths[input], "invalid");
        fail_close = true; close_skip = input == 3 ? 0 : input;
        if (l_main(input == 3 ? 3 : 5, args) != 74 || fail_close || close_skip) exit(1);
        same_file(ctx, paths[input], "invalid", 7);
        if (l_main(input == 3 ? 3 : 5, args) != 65) exit(1);
        put_file(paths[input], contents[input]);
        commands += 2;
    }
    release(ctx, original);
    remove("build/fault_main.l"); remove("build/fault_dep.l"); remove("build/fault-package.json"); remove("build/fault-close.lbc");
    remove("build/fault-invalid.lbc");
    printf("input close lifecycle: %u CLI failure/recovery checks passed\n", commands);
}
static void input_allocation_failure(Context *ctx) {
    allocation_path = "build/fault-input";
    allocation_limit = allocation_limited ? ctx : NULL;
    (void)read_file(ctx, allocation_path, &returned_length);
}
static void arm_allocation(const char *path, unsigned skip, bool close_failure) {
    allocation_path = path; allocation_skip = skip; allocation_closes = 0;
    allocation_close_failure = close_failure;
}
static void disarm_allocation(void) {
    if (allocation_file || fail_allocation || allocation_skip || allocation_closes != 1 || fail_close) exit(1);
    allocation_path = NULL; allocation_limit = NULL; allocation_close_failure = false;
}
static char *padded_input(Context *ctx, const char *head, unsigned char fill, const char *tail) {
    size_t first = strlen(head), last = strlen(tail);
    char *text = allocate(ctx, first + 5000 + last + 1);
    memcpy(text, head, first); memset(text + first, fill, 5000); memcpy(text + first + 5000, tail, last + 1);
    return text;
}
static void input_allocation_lifecycle(Context *ctx) {
    /* Every selected source/manifest/bytecode needs genuine growth before EOF. */
    const char *source = padded_input(ctx, "module fault.fault_main;import fault.fault_dep as dep;int main(){return dep::answer()+\"", 'x', "\".length-5000;}");
    const char *dependency = padded_input(ctx, "module fault.fault_dep;pub int answer(){return 42;}", ' ', "");
    const char *manifest = padded_input(ctx, "{\"version\":1,\"package\":\"fault\",\"module_roots\":["
        "{\"package\":\"fault\",\"prefix\":\"fault\",\"path\":\".\"}],\"dependencies\":[]}", ' ', "");
    put_file("build/fault_main.l", source); put_file("build/fault_dep.l", dependency);
    put_file("build/fault-package.json", manifest);
    char *compile[] = {"l", "compile", "build/fault_main.l", "--manifest", "build/fault-package.json", "-o", "build/fault-close.lbc", NULL};
    if (l_main(7, compile)) exit(1);
    size_t original_length;
    unsigned char *original = read_file(ctx, "build/fault-close.lbc", &original_length);
    unsigned commands = 0;
    for (unsigned operation = 0; operation < 4; ++operation) {
        char *args[] = {"l", "check", "build/fault_main.l", "--manifest", "build/fault-package.json", "-o", "build/fault-output.lbc", NULL};
        const char *operations[] = {"check", "run", "inspect", "compile"};
        const char *paths[] = {"build/fault_main.l", "build/fault-package.json", canonical_path(ctx, "build/fault_dep.l"), "build/fault-close.lbc"};
        args[1] = (char *)operations[operation];
        for (unsigned input = 0; input < (operation == 3 ? 3u : 4u); ++input) {
            args[2] = input == 3 ? "build/fault-close.lbc" : "build/fault_main.l";
            int argc = input == 3 ? 3 : operation == 3 ? 7 : 5;
            for (unsigned buffer = 0; buffer < 2; ++buffer) for (unsigned close = 0; close < 2; ++close) {
                put_file("build/fault-output.lbc", "unchanged");
                arm_allocation(paths[input], buffer, close != 0);
                if (l_main(argc, args) != 65) exit(1);
                disarm_allocation();
                same_file(ctx, "build/fault-output.lbc", "unchanged", 9);
                same_file(ctx, "build/fault_main.l", source, strlen(source));
                same_file(ctx, "build/fault_dep.l", dependency, strlen(dependency));
                same_file(ctx, "build/fault-package.json", manifest, strlen(manifest));
                same_file(ctx, "build/fault-close.lbc", original, original_length);
                if (l_main(argc, args) != (operation == 1 ? 42 : 0)) exit(1);
                if (operation == 3) same_file(ctx, "build/fault-output.lbc", original, original_length);
                commands += 2;
            }
        }
    }
    release(ctx, original);
    remove("build/fault_main.l"); remove("build/fault_dep.l"); remove("build/fault-package.json"); remove("build/fault-close.lbc");
    printf("input allocation lifecycle: %u CLI failure/recovery checks passed\n", commands);
}
static void protected_output_failure(Context *ctx, const char *path, int error) {
    FILE *file = fopen("build/fault-output.lbc", "wb");
    if (!file) exit(1);
    fputs("unchanged", file); fclose(file);
    char *args[] = {"l", "compile", "examples/answer.l", "--manifest", "examples/package.json", "-o", "build/fault-output.lbc", NULL};
    fail_stat_path = path; fail_stat_error = error;
    if (l_main(7, args) != 74 || fail_stat_path) exit(1);
    size_t length;
    unsigned char *bytes = read_file(ctx, "build/fault-output.lbc", &length);
    if (length != 9 || memcmp(bytes, "unchanged", 9)) exit(1);
}
static void output_stat_failure(Context *ctx) { protected_output_failure(ctx, "build/fault-output.lbc", EACCES); }
static void manifest_stat_failure(Context *ctx) { protected_output_failure(ctx, "examples/package.json", ENOENT); }
static void source_stat_failure(Context *ctx) { protected_output_failure(ctx, canonical_path(ctx, "examples/answer.l"), EIO); }
static void pkg_readlink_failure(Context *ctx) {
    (void)ctx;
    fail_readlink = 1;
    /* ASan's readlink interceptor can bypass --wrap=readlink (observed
       with gcc-13 on CI: real readlink succeeds and run_pkg falls
       through to the Node sibling, exit 64). Probe-wrapping first:
       skip when the wrap is ineffective; the coverage build (no ASan)
       still exercises the run_pkg readlink-failure branch. */
    char probe_buf[16];
    if (readlink("/proc/self/exe", probe_buf, sizeof(probe_buf)) >= 0) {
        fprintf(stderr, "pkg_readlink_failure: readlink wrap ineffective, skipping\n");
        fail_readlink = 0;
        return;
    }
    int result = l_main(2, (char *[]){"l", "pkg"});
    fprintf(stderr, "pkg_readlink_failure: result=%d errno=%d\n", result, errno);
    if (result != 74) exit(1);
    fail_readlink = 0;
}
static void pkg_native_calloc_failure(Context *ctx) {
    (void)ctx;
    fail_allocation = true;
    int result = l_main(3, (char *[]){"l", "pkg", "install"});
    fprintf(stderr, "pkg_native_calloc_failure: result=%d\n", result);
    if (result != 74) exit(1);
    fail_allocation = false;
}
static void pkg_native_exec_failure(Context *ctx) {
    (void)ctx;
    char self[4096];
    ssize_t length = __real_readlink("/proc/self/exe", self, sizeof(self) - 1);
    if (length <= 0) { fprintf(stderr, "pkg_native_exec_failure: readlink=%zd errno=%d %s\n", length, errno, strerror(errno)); exit(1); }
    self[length] = '\0';
    if (unlink(self)) { fprintf(stderr, "pkg_native_exec_failure: unlink %s: %s\n", self, strerror(errno)); exit(1); }
    int exec_result = l_main(3, (char *[]){"l", "pkg", "install"});
    if (exec_result != 74) { fprintf(stderr, "pkg_native_exec_failure: result=%d expected 74\n", exec_result); exit(1); }
}
static void pkg_fork_failure(Context *ctx) {
    (void)ctx;
    fail_fork = true;
    if (l_main(3, (char *[]){"l", "pkg", "install"}) != 74) exit(1);
    fail_fork = false;
}
static void fault_git_program_dest(const char *dest) {
    char cwd[4096];
    if (!getcwd(cwd, sizeof(cwd))) { fprintf(stderr, "fault_git_program_dest: getcwd: %s\n", strerror(errno)); exit(1); }
    char manifest[8192];
    if (snprintf(manifest, sizeof(manifest), "{\"version\":1,\"package\":\"test\",\"module_roots\":[{\"package\":\"test\",\"prefix\":\"\",\"path\":\".\"},{\"package\":\"stdlib\",\"prefix\":\"std\",\"path\":\"%s/stdlib\"}],\"dependencies\":[{\"from\":\"test\",\"to\":\"stdlib\"}]}", cwd) >= (int)sizeof(manifest)) exit(1);
    char source[512];
    if (snprintf(source, sizeof(source), "module input;import std.git as git;int main(){return git::git_fetch(\"https://example.com/x.git\",\"0123456789abcdef0123456789abcdef01234567\",\"%s\");}", dest) >= (int)sizeof(source)) exit(1);
    /* Entry .l files must sit at the mapped path for `module input` (build/input.l). */
    put_file("build/input.l", source);
    put_file("build/fault-git-package.json", manifest);
}
static void fault_git_program(void) { fault_git_program_dest("build/fault-bare"); }
static void git_pipe_failure(Context *ctx) {
    (void)ctx;
    fault_git_program();
    fail_pipe = true;
    char *args[] = {"l", "run", "build/input.l", "--manifest", "build/fault-git-package.json"};
    int result = l_main(5, args);
    fail_pipe = false;
    if (result != 255) { fprintf(stderr, "git_pipe_failure: result=%d expected 255\n", result); exit(1); }
    remove("build/input.l"); remove("build/fault-git-package.json");
}
static void git_fork_failure(Context *ctx) {
    (void)ctx;
    fault_git_program();
    fail_fork = true;
    char *args[] = {"l", "run", "build/input.l", "--manifest", "build/fault-git-package.json"};
    int result = l_main(5, args);
    fail_fork = false;
    if (result != 255) { fprintf(stderr, "git_fork_failure: result=%d expected 255\n", result); exit(1); }
    remove("build/input.l"); remove("build/fault-git-package.json");
}
static void git_read_eintr_noop(int sig) { (void)sig; }
static void git_read_eintr(Context *ctx) {
    (void)ctx;
    char cwd[4096];
    if (!getcwd(cwd, sizeof(cwd))) { fprintf(stderr, "git_read_eintr: getcwd: %s\n", strerror(errno)); exit(1); }
    if (mkdir("build/fakebin", 0777) && errno != EEXIST) { fprintf(stderr, "git_read_eintr: mkdir fakebin: %s\n", strerror(errno)); exit(1); }
    put_file("build/fakebin/git",
        "#!/bin/sh\n"
        "dir=\n"
        "if [ \"$1\" = \"-C\" ]; then dir=$2; shift 2; fi\n"
        "cmd=$1; shift\n"
        "last=\n"
        "for a in \"$@\"; do last=$a; done\n"
        "case \"$cmd\" in\n"
        "init) mkdir -p \"$last\" ;;\n"
        "fetch) i=0; while [ $i -lt 20 ]; do kill -CHLD $PPID; sleep 0.05; i=$((i+1)); done; printf '%s\\n' \"${last%%:*}\" >\"$dir/rev\"; touch \"$dir/.ran\"; printf '%s' \"$PPID\" >\"$dir/.ppid\" ;;\n"
        "rev-parse) cat \"$dir/rev\" ;;\n"
        "esac\n");
    if (chmod("build/fakebin/git", 0755)) { fprintf(stderr, "git_read_eintr: chmod fake git\n"); exit(1); }
    fault_git_program_dest("build/fault-git-bare");
    const char *orig_path = getenv("PATH");
    char saved_path[16384];
    if (!orig_path || strlen(orig_path) >= sizeof(saved_path)) { fprintf(stderr, "git_read_eintr: PATH too long\n"); exit(1); }
    strcpy(saved_path, orig_path);
    char new_path[65536];
    if (snprintf(new_path, sizeof(new_path), "%s/build/fakebin:%s", cwd, saved_path) >= (int)sizeof(new_path)) { fprintf(stderr, "git_read_eintr: PATH join overflow\n"); exit(1); }
    if (setenv("PATH", new_path, 1)) { fprintf(stderr, "git_read_eintr: setenv PATH\n"); exit(1); }
    struct sigaction action = {0};
    action.sa_handler = git_read_eintr_noop;
    sigemptyset(&action.sa_mask);
    action.sa_flags = 0; /* No SA_RESTART: SIGCHLD must interrupt read(). */
    if (sigaction(SIGCHLD, &action, NULL)) { fprintf(stderr, "git_read_eintr: sigaction\n"); exit(1); }
    char *args[] = {"l", "run", "build/input.l", "--manifest", "build/fault-git-package.json"};
    fprintf(stderr, "git_read_eintr: l_main begin\n");
    int result = l_main(5, args);
    fprintf(stderr, "git_read_eintr: l_main returned %d\n", result);
    action.sa_handler = SIG_DFL;
    (void)sigaction(SIGCHLD, &action, NULL);
    if (setenv("PATH", saved_path, 1)) { fprintf(stderr, "git_read_eintr: restore PATH\n"); exit(1); }
    if (result != 0) { fprintf(stderr, "git_read_eintr: fetch result %d\n", result); exit(1); }
    struct stat marker;
    if (stat("build/fault-git-bare/.ran", &marker)) { fprintf(stderr, "git_read_eintr: no .ran marker\n"); exit(1); } /* fetch truly ran */
    /* Parent must be this process: fake git's PPID is the case pid. */
    {
        char expect[64];
        snprintf(expect, sizeof(expect), "%d", (int)getpid());
        char got[64] = {0};
        FILE *pf = fopen("build/fault-git-bare/.ppid", "r");
        if (!pf || !fgets(got, sizeof(got), pf)) { fprintf(stderr, "git_read_eintr: .ppid probe pf=%p errno=%d %s\n", (void *)pf, errno, strerror(errno)); exit(2); }
        fclose(pf);
        if (strcmp(expect, got)) { fprintf(stderr, "git_read_eintr: PPID mismatch expect='%s' got='%s'\n", expect, got); exit(3); }
    }
    remove("build/input.l"); remove("build/fault-git-package.json");
    remove("build/fault-git-bare/.ran"); remove("build/fault-git-bare/.ppid"); remove("build/fault-git-bare/rev"); remove("build/fault-git-bare");
    remove("build/fakebin/git"); remove("build/fakebin");
}
static void pkg_wait_eintr(Context *ctx) {
    (void)ctx;
    wait_mode = 1; wait_eintr_left = 2;
    int result = l_main(3, (char *[]){"l", "pkg", "install"});
    wait_mode = 0;
    if (result != 65) { fprintf(stderr, "pkg_wait_eintr: result=%d expected 65\n", result); exit(1); }
}
static void pkg_wait_echild(Context *ctx) {
    (void)ctx;
    wait_mode = 2;
    /* Non-native verb: the waited child is the Node lpkg sibling (or an
       exec failure), never a re-exec'd coverage binary whose exit flush
       would clobber this process's counters. */
    int result = l_main(3, (char *[]){"l", "pkg", "zzz"});
    wait_mode = 0;
    if (result != 74) { fprintf(stderr, "pkg_wait_echild: result=%d expected 74\n", result); exit(1); }
}
static void eval_readlink_failure(Context *ctx) {
    (void)ctx;
    put_file("build/faults-eval.lnix", "1\n");
    fail_readlink = 1;
    char probe_buf[16];
    if (readlink("/proc/self/exe", probe_buf, sizeof(probe_buf)) >= 0) {
        fprintf(stderr, "eval_readlink_failure: readlink wrap ineffective, skipping\n");
        fail_readlink = 0;
        remove("build/faults-eval.lnix");
        return;
    }
    int result = l_main(3, (char *[]){"l", "eval", "build/faults-eval.lnix"});
    if (result != 74) { fprintf(stderr, "eval_readlink_failure: result=%d expected 74\n", result); exit(1); }
    fail_readlink = 0;
    remove("build/faults-eval.lnix");
}
static void eval_tmpfile_failure(Context *ctx) {
    (void)ctx;
    put_file("build/faults-eval.lnix", "1\n");
    fail_tmpfile = 1;
    if (l_main(3, (char *[]){"l", "eval", "build/faults-eval.lnix"}) != 74) exit(1);
    fail_tmpfile = 0;
    remove("build/faults-eval.lnix");
}
static void eval_fwrite_failure(Context *ctx) {
    (void)ctx;
    put_file("build/faults-eval.lnix", "1\n");
    fail_fwrite = 1;
    if (l_main(3, (char *[]){"l", "eval", "build/faults-eval.lnix"}) != 74) exit(1);
    fail_fwrite = 0;
    remove("build/faults-eval.lnix");
}
static void bad_expr_analyze(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){return 0;}");
    ast->functions->body->body->expr->kind = (ExprKind)99;
    analyze(ctx, ast);
}
static void bad_stmt_analyze(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){return 0;}");
    ast->functions->body->body->kind = (StmtKind)99;
    analyze(ctx, ast);
}
static void bad_expr_lower(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){return 0;}"); analyze(ctx, ast);
    ast->functions->body->body->expr->kind = (ExprKind)99;
    (void)lower(ctx, ast);
}
static void bad_stmt_lower(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){return 0;}"); analyze(ctx, ast);
    ast->functions->body->body->kind = (StmtKind)99;
    (void)lower(ctx, ast);
}
static void bad_constant_kind(Context *ctx) {
    Ast *ast = frontend(ctx, "const int n=1;int main(){return n;}"); analyze(ctx, ast);
    ast->globals->state = 0; ast->globals->value->kind = (ExprKind)99;
    evaluate_constants(ctx, ast);
}
static void bad_constant_unary(Context *ctx) {
    Ast *ast = frontend(ctx, "const int n=+1;int main(){return n;}"); analyze(ctx, ast);
    ast->globals->state = 0; ast->globals->value->op = '?';
    evaluate_constants(ctx, ast);
}
static void bad_constant_binary(Context *ctx) {
    Ast *ast = frontend(ctx, "const int n=1+1;int main(){return n;}"); analyze(ctx, ast);
    ast->globals->state = 0; ast->globals->value->op = '?';
    evaluate_constants(ctx, ast);
}
static void low_literal(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){return 0;}");
    ast->functions->body->body->expr->integer = INT64_C(-2147483649);
    analyze(ctx, ast);
}
static void break_outside_lower(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){return 0;}"); analyze(ctx, ast);
    ast->functions->body->body->kind = ST_BREAK;
    (void)lower(ctx, ast);
}
static void continue_outside_lower(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){return 0;}"); analyze(ctx, ast);
    ast->functions->body->body->kind = ST_CONTINUE;
    (void)lower(ctx, ast);
}
static void continue_in_switch_lower(Context *ctx) {
    Ast *ast = frontend(ctx, "int main(){switch(1){default:break;}return 0;}"); analyze(ctx, ast);
    ast->functions->body->body->cases->body->kind = ST_CONTINUE;
    (void)lower(ctx, ast);
}

static char generated[300000];
static void append(const char *text) {
    if (strlen(generated) + strlen(text) + 1 >= sizeof(generated)) exit(1);
    strcat(generated, text);
}
static void parameters(unsigned count) {
    for (unsigned i = 0; i < count; ++i) {
        char text[40]; snprintf(text, sizeof(text), "%sint a%u", i ? "," : "", i); append(text);
    }
}
static void many_functions(Context *ctx) {
    generated[0] = 0;
    for (unsigned i = 0; i <= L_MAX_FUNCTIONS; ++i) {
        char text[64]; snprintf(text, sizeof(text), "int f%u(){return 0;}\n", i); append(text);
    }
    (void)frontend(ctx, generated);
}
static void many_parameters(Context *ctx) {
    strcpy(generated, "int f("); parameters(L_MAX_SLOTS + 1); append("){return 0;}int main(){return 0;}");
    (void)frontend(ctx, generated);
}
static void locals(unsigned count) {
    strcpy(generated, "int main(){");
    for (unsigned i = 0; i < count; ++i) {
        char text[64]; snprintf(text, sizeof(text), "int a%u=0;", i); append(text);
    }
}
static void many_locals(Context *ctx) {
    locals(L_MAX_SLOTS + 1); append("return 0;}");
    analyze(ctx, frontend(ctx, generated));
}
static void many_temps(Context *ctx) {
    locals(L_MAX_SLOTS - 1); append("bool b=true&&false;return 0;}");
    Ast *ast = frontend(ctx, generated); analyze(ctx, ast); (void)lower(ctx, ast);
}
static void many_registers(Context *ctx) {
    strcpy(generated, "int main(){int n=0;");
    for (unsigned i = 0; i < L_MAX_REGISTERS; ++i) append("n=n+1;");
    append("return n;}");
    Ast *ast = frontend(ctx, generated); analyze(ctx, ast); (void)lower(ctx, ast);
}
static void many_instructions(Context *ctx) {
    strcpy(generated, "void f(){}int main(){");
    for (unsigned i = 0; i <= L_MAX_CODE; ++i) append("f();");
    append("return 0;}");
    Ast *ast = frontend(ctx, generated); analyze(ctx, ast); (void)lower(ctx, ast);
}
static void many_arguments(Context *ctx) {
    strcpy(generated, "void f("); parameters(64); append("){}int main(){");
    for (unsigned i = 0; i <= L_MAX_ARGS / 64; ++i) {
        append("f(");
        for (unsigned j = 0; j < 64; ++j) append(j ? ",0" : "0");
        append(");");
    }
    append("return 0;}");
    Ast *ast = frontend(ctx, generated); analyze(ctx, ast); (void)lower(ctx, ast);
}
static void switch_labels(unsigned count) {
    for (unsigned i = 0; i < count; ++i) {
        char text[40]; snprintf(text, sizeof(text), "case %u:", i); append(text);
    }
}
static void many_switch_labels(Context *ctx) {
    strcpy(generated, "int main(){switch(0){"); switch_labels(L_MAX_CASES + 1);
    append("break;}return 0;}");
    analyze(ctx, frontend(ctx, generated));
}
static void many_switch_entries(Context *ctx) {
    strcpy(generated, "int main(){switch(0){"); switch_labels(L_MAX_CASES);
    append("break;}switch(0){case 0:break;}return 0;}");
    Ast *ast = frontend(ctx, generated); analyze(ctx, ast); (void)lower(ctx, ast);
}

static void io_failure(Context *ctx, unsigned mode) {
    static const char *const bodies[] = {
        "return read_byte();", "write_byte(byte(255));return 0;", "write_string(\"\\0\\xff\");return 0;",
        "write_error(\"\\xff\\0\");return 0;", "write_error(\"x\");return 0;",
        "write_string(\"\");return 0;", "return read_byte();", "write_error(\"\");return 0;"
    };
    char text[512];
    snprintf(text, sizeof(text), "module std.io;pub extern int read_byte();pub extern void write_byte(byte b);"
        "pub extern void write_string(string s);pub extern void write_error(string s);int main(){%s}", bodies[mode]);
    Ast *ast = frontend(ctx, text); analyze(ctx, ast); Program *p = lower(ctx, ast); verify(ctx, p);
    io_stream = mode == 0 ? fopen(".", "rb") : mode == 5 || mode == 6 ? tmpfile() : fopen("/dev/full", "wb");
    if (!io_stream) exit(1);
    if (setvbuf(io_stream, NULL, mode == 2 || mode == 4 ? _IONBF : _IOFBF, BUFSIZ)) exit(1);
    if (mode == 5 || mode == 6) fail_read = 2; /* Reported errors even on empty/EOF operations. */
    if (mode == 7 && fputc('x', io_stream) == EOF) exit(1); /* Empty writes must flush pending failures. */
    (void)execute_program_io(ctx, p, io_stream, io_stream, io_stream);
}
static void io_read_failure(Context *ctx) { io_failure(ctx, 0); }
static void io_byte_flush_failure(Context *ctx) { io_failure(ctx, 1); }
static void io_string_write_failure(Context *ctx) { io_failure(ctx, 2); }
static void io_error_flush_failure(Context *ctx) { io_failure(ctx, 3); }
static void io_error_write_failure(Context *ctx) { io_failure(ctx, 4); }
static void io_reported_write_failure(Context *ctx) { io_failure(ctx, 5); }
static void io_reported_read_failure(Context *ctx) { io_failure(ctx, 6); }
static void io_empty_flush_failure(Context *ctx) { io_failure(ctx, 7); }

static unsigned cases;
static void check(void (*action)(Context *), int expected) {
    fprintf(stderr, "faults: case %u begin\n", cases + 1);
    Context *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) exit(1);
    ctx->filename = "fault-test";
    if (!setjmp(ctx->failure)) action(ctx);
    if (ctx->status != expected) {
        fprintf(stderr, "fault test: expected %d, got %d\n", expected, ctx->status); exit(1);
    }
    if (fail_close || close_skip) { fprintf(stderr, "fault test: leftover fail_close=%d close_skip=%u\n", fail_close, close_skip); exit(1); }
    if (allocation_file) { fputs("fault test: input stream was not closed\n", stderr); exit(1); }
    if (io_stream) { fclose(io_stream); io_stream = NULL; }
    cleanup(ctx); free(ctx);
    ++cases;
}

int main(int argc, char **argv) {
    if (argc > 1) return l_main(argc, argv); /* Re-exec'd as `l` by run_pkg_wait children. */
    check(memory_one, 65); check(memory_total, 65); check(memory_system, 65);
    check(vector_growth, 0); check(vector_overflow, 65); check(vector_element_overflow, 65);
    check(missing_filename, 65); check(type_names, 0); check(syntax_depth, 65);
    check(nul_source, 65); check(nul_block, 65); check(nul_line, 65); check(lex_edges, 0);
    check(path_edges, 0);
    check(canonical_memory, 65);
    check(read_failure, 74); check(read_zero, 74); check(read_growth, 0); check(read_limit, 65); check(close_failure, 74);
    const size_t lengths[] = {0, 1, 4095, 4096, 4097, 8192, 9000};
    for (unsigned n = 0; n < sizeof(lengths) / sizeof(*lengths); ++n) {
        input_length = lengths[n]; returned_length = SIZE_MAX;
        FILE *file = fopen("build/fault-input", "wb");
        if (!file) return 1;
        for (size_t i = 0; i < input_length; ++i) if (fputc((unsigned char)i, file) == EOF) return 1;
        if (fclose(file)) return 1;
        check(input_close_failure, 74);
        if (returned_length != SIZE_MAX) return 1;
        check(input_close_recovery, 0);
    }
    check(read_failure_close, 74); check(read_zero_close, 74); check(read_limit_close, 65);
    check(input_close_lifecycle, 0);
    input_length = 16384; /* Initial buffer plus three genuinely needed growth allocations. */
    FILE *file = fopen("build/fault-input", "wb");
    if (!file) return 1;
    for (size_t n = 0; n < input_length; ++n) if (fputc((unsigned char)n, file) == EOF) return 1;
    if (fclose(file)) return 1;
    for (unsigned limited = 0; limited < 2; ++limited) for (unsigned buffer = 0; buffer < 4; ++buffer)
        for (unsigned close = 0; close < 2; ++close) {
            allocation_limited = limited != 0; returned_length = SIZE_MAX;
            arm_allocation("build/fault-input", buffer, close != 0);
            check(input_allocation_failure, 65);
            disarm_allocation();
            if (returned_length != SIZE_MAX) return 1;
            check(input_close_recovery, 0);
        }
    check(input_allocation_lifecycle, 0);
    const size_t eof_lengths[] = {1, 4095, 4097, 8191, 8193, 16383, 16u * 1024u * 1024u - 1};
    for (unsigned n = 0; n < sizeof(eof_lengths) / sizeof(*eof_lengths); ++n) {
        input_length = eof_lengths[n];
        size_t capacity = 4096;
        while (capacity < input_length) capacity *= 2;
        input_budget = capacity == 4096 ? 4097 : capacity + capacity / 2 + 2;
        file = fopen("build/fault-input", "wb");
        if (!file) return 1;
        for (size_t i = 0; i < input_length; ++i) if (fputc((unsigned char)i, file) == EOF) return 1;
        if (fclose(file)) return 1;
        returned_length = SIZE_MAX; check(input_eof_budget, 0);
        fail_close = true; returned_length = SIZE_MAX; check(input_eof_budget, 74);
        if (returned_length != SIZE_MAX) return 1;
        check(input_eof_budget, 0);
    }
    check(output_stat_failure, 0); check(manifest_stat_failure, 0); check(source_stat_failure, 0);
    check(pkg_readlink_failure, 0); check(pkg_native_calloc_failure, 0);
    check(eval_readlink_failure, 0); check(eval_tmpfile_failure, 0); check(eval_fwrite_failure, 0);
    check(bad_expr_analyze, 65); check(bad_stmt_analyze, 65);
    check(bad_expr_lower, 65); check(bad_stmt_lower, 65); check(low_literal, 65);
    check(bad_constant_kind, 65); check(bad_constant_unary, 65); check(bad_constant_binary, 65);
    check(break_outside_lower, 65); check(continue_outside_lower, 65);
    check(continue_in_switch_lower, 65); check(many_switch_labels, 65); check(many_switch_entries, 65);
    check(many_functions, 65); check(many_parameters, 65); check(many_locals, 65);
    check(many_temps, 65); check(many_registers, 65); check(many_instructions, 65); check(many_arguments, 65);
    check(io_read_failure, 70); check(io_byte_flush_failure, 70); check(io_string_write_failure, 70);
    check(io_error_flush_failure, 70); check(io_error_write_failure, 70);
    check(io_reported_write_failure, 70); check(io_reported_read_failure, 70); check(io_empty_flush_failure, 70);
    check(pkg_fork_failure, 0);
    fprintf(stderr, "faults: alloc-check begin\n");
    char *args[] = {"l", "check", "examples/answer.l", NULL};
    fail_allocation = true;
    if (l_main(3, args) != 71) return 1;
    ++cases;
    fprintf(stderr, "faults: git_pipe_failure\n"); check(git_pipe_failure, 0);
    fprintf(stderr, "faults: git_fork_failure\n"); check(git_fork_failure, 0);
    fprintf(stderr, "faults: pkg_wait_eintr\n"); check(pkg_wait_eintr, 0);
    fprintf(stderr, "faults: pkg_wait_echild\n"); check(pkg_wait_echild, 0);
    fprintf(stderr, "faults: git_read_eintr\n"); check(git_read_eintr, 0);
    fprintf(stderr, "faults: pkg_native_exec_failure\n"); check(pkg_native_exec_failure, 0);
    remove("build/fault-input"); remove("build/fault-output.lbc");
    printf("fault injection: %u cases passed\n", cases);
    return 0;
}
