#define _POSIX_C_SOURCE 200809L
#include "l.h"

#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int usage(void) {
    fputs("usage: l check|run|inspect FILE.l [--mode MODE] --manifest PACKAGE.json\n"
          "       l compile FILE.l [--mode MODE] --manifest PACKAGE.json -o FILE.lbc\n"
          "       l check|run|inspect FILE.lbc\n"
          "       l eval FILE.lnix\n"
          "       l pkg [lpkg-args...]\n", stderr);
    return 64;
}

enum { V_CHECK=1, V_RUN=2, V_COMPILE=4, V_INSPECT=8, V_EVAL=16 };
enum { MODE_L=0, MODE_BYTECODE=1, MODE_NIX, MODE_SHELL, MODE_TEST, MODE_BUILD, MODE_UI };
typedef struct { const char *name, *extension, *label; unsigned verbs; } Mode;
static const Mode MODES[] = {
    {"l", ".l", "L source", V_CHECK|V_RUN|V_COMPILE|V_INSPECT},
    {"bytecode", ".lbc", "L bytecode", V_CHECK|V_RUN|V_INSPECT},
    {"nix", ".lnix", "Nix expression", V_EVAL},
    {"shell", ".lsh", "shell script", 0},
    {"test", ".ltest", "L test", 0},
    {"build", ".lbuild", "build description", 0},
    {"ui", ".lui", "UI description", 0},
};
static const Mode *mode_by_name(const char *name) {
    for (unsigned n = 0; n < sizeof(MODES)/sizeof(*MODES); ++n)
        if (!strcmp(MODES[n].name, name)) return &MODES[n];
    return NULL;
}
static const Mode *mode_by_extension(const char *path) {
    size_t plen = strlen(path);
    for (unsigned n = 0; n < sizeof(MODES)/sizeof(*MODES); ++n) {
        size_t elen = strlen(MODES[n].extension);
        if (plen >= elen && !strcmp(path + plen - elen, MODES[n].extension)) return &MODES[n];
    }
    return &MODES[MODE_L];
}
static int exe_dir(char *exe, size_t capacity) {
    ssize_t n = readlink("/proc/self/exe", exe, capacity - 16);
    if (n <= 0) return -1;
    exe[n] = '\0';
    char *slash = exe;
    for (char *p = exe; *p; p++) if (*p == '/') slash = p;
    *slash = '\0';
    return 0;
}
static int run_pkg(int argc, char **argv) {
    char exe[4096];
    if (exe_dir(exe, sizeof(exe))) { fputs("l: error: cannot locate 'l' executable to find lpkg\n", stderr); return 74; }
    strcat(exe, "/lpkg");
    memmove(&argv[1], &argv[2], (size_t)(argc - 2) * sizeof(char *));
    argv[argc - 1] = NULL; argv[0] = exe;
    execv(exe, argv);
    int e = errno;
    fprintf(stderr, "l: error: cannot execute '%s': %s\n", exe, strerror(e));
    return 74;
}


/* CLI std.fs bindings: an explicit capability granted only to `l run`
   executions (Core/bytecode programs; reserved modes never reach execution).
   Embedders may bind the same names themselves via l_bind_host. */
static FILE *cli_files[16];
static int32_t cli_path(HostCall *call, int32_t cell, char *buf, size_t cap) {
    const unsigned char *bytes = NULL;
    uint32_t len = 0;
    /* L-originated string cells are valid by construction; a failed view
       leaves len 0 and is handled by the checks below. */
    (void)call->string_view(call, cell, &bytes, &len);
    if (len >= cap) return -1;
    if (len && memchr(bytes, 0, len)) return -1;
    memcpy(buf, bytes, len);
    buf[len] = '\0';
    return (int32_t)len;
}
static FILE *cli_lookup(HostCall *call) {
    int32_t h = call->args[0];
    return h >= 1 && h <= 16 ? cli_files[h - 1] : NULL;
}
static bool cli_guard(HostCall *call, uint32_t args) {
    return !call->result || call->arg_cells != args;
}
static int32_t cli_fs_open(HostCall *call) {
    if (cli_guard(call, 1)) return 1;
    char path[1024];
    call->result[0] = -1;
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) return 0;
    for (unsigned n = 0; n < 16; ++n) {
        if (cli_files[n]) continue;
        FILE *file = fopen(path, "r+b");
        if (!file) file = fopen(path, "w+b");
        if (!file) return 0;
        cli_files[n] = file;
        call->result[0] = (int32_t)n + 1;
        return 0;
    }
    return 0;
}
static int32_t cli_fs_read_byte(HostCall *call) {
    if (cli_guard(call, 1)) return 1;
    FILE *file = cli_lookup(call);
    if (!file) { call->result[0] = -2; return 0; }
    int c = fgetc(file);
    call->result[0] = c == EOF ? -1 : c;
    return 0;
}
static int32_t cli_fs_write_string(HostCall *call) {
    if (cli_guard(call, 2)) return 1;
    FILE *file = cli_lookup(call);
    if (!file) { call->result[0] = -2; return 0; }
    call->result[0] = -1;
    const unsigned char *bytes = NULL;
    uint32_t len = 0;
    (void)call->string_view(call, call->args[1], &bytes, &len);
    if (len && fwrite(bytes, 1, len, file) != len) return 0;
    if (fflush(file)) return 0;
    call->result[0] = 0;
    return 0;
}
static int32_t cli_fs_close(HostCall *call) {
    if (cli_guard(call, 1)) return 1;
    int32_t h = call->args[0];
    FILE *file = cli_lookup(call);
    if (!file) { call->result[0] = -2; return 0; }
    fclose(file);
    cli_files[h - 1] = NULL;
    call->result[0] = 0;
    return 0;
}
static int32_t cli_fs_exists(HostCall *call) {
    if (cli_guard(call, 1)) return 1;
    char path[1024];
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) { call->result[0] = 0; return 0; }
    struct stat st;
    call->result[0] = stat(path, &st) == 0;
    return 0;
}
void l_bind_cli_fs(Context *ctx) {
    for (unsigned n = 0; n < 16; ++n)
        if (cli_files[n]) fclose(cli_files[n]);
    memset(cli_files, 0, sizeof(cli_files));
    l_bind_host(ctx, "stdlib::std::fs::fs_open", cli_fs_open, NULL);
    l_bind_host(ctx, "stdlib::std::fs::fs_read_byte", cli_fs_read_byte, NULL);
    l_bind_host(ctx, "stdlib::std::fs::fs_write_string", cli_fs_write_string, NULL);
    l_bind_host(ctx, "stdlib::std::fs::fs_close", cli_fs_close, NULL);
    l_bind_host(ctx, "stdlib::std::fs::fs_exists", cli_fs_exists, NULL);
}
static int run_eval(Context *ctx, const unsigned char *bytes, size_t length) {
    char sibling[4096], installed[8192];
    if (exe_dir(sibling, sizeof(sibling))) {
        fputs("l: error: cannot locate 'l' executable to find lnix.lbc\n", stderr);
        return 74;
    }
    strcpy(installed, sibling);
    strcat(installed, "/../libexec/lpkg/lnix.lbc");
    strcat(sibling, "/lnix.lbc");
    const char *path = !access(sibling, R_OK) ? sibling : !access(installed, R_OK) ? installed : NULL;
    if (!path) {
        fputs("l: error: cannot find lnix.lbc beside 'l' executable\n", stderr);
        return 74;
    }
    size_t size;
    unsigned char *bc = read_file(ctx, path, &size);
    Program *p = read_bytecode(ctx, bc, size);
    FILE *in = tmpfile();
    if (!in) { ctx->status = 74; fail(ctx, 0, 0, "cannot create temporary evaluator input"); }
    if (length && fwrite(bytes, 1, length, in) != length) {
        fclose(in);
        ctx->status = 74;
        fail(ctx, 0, 0, "cannot write evaluator input");
    }
    rewind(in);
    int32_t value = execute_program_io(ctx, p, in, stdout, stderr);
    fclose(in);
    return value ? 65 : 0;
}

static void different_file(Context *ctx, const struct stat *output, const char *input) {
    struct stat source;
    if (stat(input, &source)) {
        ctx->status = 74; fail(ctx, 0, 0, "cannot inspect compiler input: %s", input);
    }
    if (source.st_dev == output->st_dev && source.st_ino == output->st_ino) {
        ctx->status = 64; fail(ctx, 0, 0, "bytecode output would overwrite compiler input: %s", input);
    }
}
static void protect_inputs(Context *ctx, const char *output, const char *manifest, const Ast *ast) {
    struct stat target;
    if (stat(output, &target)) {
        if (errno == ENOENT) return;
        ctx->status = 74; fail(ctx, 0, 0, "cannot inspect bytecode output");
    }
    different_file(ctx, &target, manifest);
    for (const Module *module = ast->modules; module; module = module->next)
        different_file(ctx, &target, module->path);
}

int l_main(int argc, char **argv) {
#ifdef SIGPIPE
    /* Broken pipes must report stream failures, not terminate the CLI by signal. */
    (void)signal(SIGPIPE, SIG_IGN);
#endif
    if (argc >= 2 && !strcmp(argv[1], "pkg")) return run_pkg(argc, argv);
    if (argc < 3) return usage();
    bool compile = !strcmp(argv[1], "compile");
    bool check = !strcmp(argv[1], "check");
    bool run = !strcmp(argv[1], "run");
    bool dump = !strcmp(argv[1], "inspect");
    bool evalv = !strcmp(argv[1], "eval");
    unsigned verb = compile ? V_COMPILE : check ? V_CHECK : run ? V_RUN : evalv ? V_EVAL : V_INSPECT;
    const char *volatile mode_arg = NULL;
    if (!compile && !check && !run && !dump && !evalv) return usage();
    const char *input = NULL, *output = NULL, *manifest = NULL;
    for (int n = 2; n < argc; ++n) {
        if (!strcmp(argv[n], "--manifest")) {
            if (manifest || ++n == argc) return usage();
            manifest = argv[n];
        } else if (!strcmp(argv[n], "-o")) {
            if (!compile || output || ++n == argc) return usage();
            output = argv[n];
        } else if (!strcmp(argv[n], "--mode")) {
            if (mode_arg || ++n == argc) return usage();
            mode_arg = argv[n];
        } else if (argv[n][0] == '-' || input) return usage();
        else input = argv[n];
    }
    if (!input || (compile && !output)) return usage();
    const Mode *explicit = mode_arg ? mode_by_name(mode_arg) : NULL;
    if (mode_arg && !explicit) return usage();
    if (compile) {
        if (!strcmp(input, output)) {
            fputs("l: error: input and output must be different paths\n", stderr);
            return 64;
        }
    }
    Context *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) { fputs("l: error: out of memory\n", stderr); return 71; }
    ctx->filename = input;
    if (!setjmp(ctx->failure)) {
        size_t length;
        unsigned char *bytes = read_file(ctx, input, &length);
        Program *volatile p = NULL;
        bool magic = length >= 4 && !memcmp(bytes, "LBC\0", 4);
        const Mode *mode = magic ? &MODES[MODE_BYTECODE] : explicit ? explicit : mode_by_extension(input);
        if (!(mode->verbs & verb)) fail(ctx, 0, 0, "%s files (%s) cannot be used with this command (mode '%s')", mode->label, mode->extension, mode->name);
        if (evalv) { ctx->status = run_eval(ctx, bytes, length); }
        else if (mode == &MODES[MODE_BYTECODE]) { p = read_bytecode(ctx, bytes, length); }
        else {
            if (!manifest) fail(ctx, 0, 0, "source compilation requires an explicit --manifest");
            ModuleConfig *config = read_manifest(ctx, manifest);
            Ast *ast = load_modules(ctx, config, input, bytes, length);
            analyze(ctx, ast);
            p = lower(ctx, ast);
            verify(ctx, p);
            if (compile) protect_inputs(ctx, output, manifest, ast);
        }
        if (compile) write_bytecode(ctx, p, output);
        if (run) {
            l_bind_cli_fs(ctx);
            ctx->status = (int)((uint32_t)execute_program(ctx, p) & 255u);
        }
        if (dump) {
            inspect(p, stdout);
            if (ferror(stdout) || fflush(stdout)) {
                ctx->status = 74; fail(ctx, 0, 0, "cannot write inspection output");
            }
        }
    }
    int status = ctx->status;
    cleanup(ctx);
    free(ctx);
    return status;
}

#ifndef L_NO_MAIN
int main(int argc, char **argv) { return l_main(argc, argv); }
#endif
