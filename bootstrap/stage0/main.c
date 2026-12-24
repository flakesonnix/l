#define _GNU_SOURCE
#define _POSIX_C_SOURCE 200809L
#define _XOPEN_SOURCE 700
#include "l.h"

#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <dirent.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <time.h>
#ifdef L_COVERAGE
void __gcov_dump(void);
#endif
#include <netdb.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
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
static int run_pkg_wait(const char *path, char **argv) {
    pid_t pid = fork();
    if (pid < 0) return 74;
    if (!pid) {
        execv(path, argv);
        int e = errno;
        fprintf(stderr, "l: error: cannot execute '%s': %s\n", path, strerror(e));
#ifdef L_COVERAGE
        (void)(__gcov_dump(), _exit(74));
#else
        _exit(74);
#endif
    }
    int status = 0;
    bool reaped = waitpid(pid, &status, 0) == pid;
    while (!reaped && errno == EINTR) reaped = waitpid(pid, &status, 0) == pid;
    if (!reaped) return 74;
    if (WIFSIGNALED(status)) {
        int sig = WTERMSIG(status);
        fprintf(stderr, "l: error: '%s' terminated by signal %d\n", path, sig);
        signal(sig, SIG_DFL);
#ifdef L_COVERAGE
        (void)(__gcov_dump(), raise(sig), 74);
#else
        raise(sig);
        return 74;
#endif
    }
    return WEXITSTATUS(status);
}
static int run_pkg(int argc, char **argv) {
    char self[4096];
    ssize_t n = readlink("/proc/self/exe", self, sizeof(self) - 32);
    if (n <= 0) { fputs("l: error: cannot locate 'l' executable to find lpkg\n", stderr); return 74; }
    self[n] = '\0';
    char dir[4096];
    strcpy(dir, self);
    char *slash = dir;
    for (char *q = dir; *q; q++) if (*q == '/') slash = q;
    *slash = '\0';
    /* Native (in-L) backend serves `install` and name-form `add`;
       everything else falls through to the Node lpkg sibling. */
    bool native = false;
    if (argc >= 3 && (!strcmp(argv[2], "install") || !strcmp(argv[2], "tree"))) native = true;
    else if (argc >= 4 && !strcmp(argv[2], "add")) {
        const char *arg = argv[3];
        native = !strcmp(arg, "--git") ||
                 (arg[0] != '.' && arg[0] != '-' && !strchr(arg, '/'));
    }
    if (native) {
        char sibling[8192], installed[8192];
        strcpy(sibling, dir);
        strcat(sibling, "/lpkg-native.lbc");
        strcpy(installed, dir);
        strcat(installed, "/../libexec/lpkg/lpkg-native.lbc");
        const char *native_path = !access(sibling, R_OK) ? sibling
                                  : !access(installed, R_OK) ? installed : NULL;
        if (native_path) {
            char **nargv = calloc((size_t)argc + 3, sizeof(char *));
            if (!nargv) { fputs("l: error: out of memory\n", stderr); return 74; }
            nargv[0] = self;
            nargv[1] = "run";
            nargv[2] = (char *)native_path;
            nargv[3] = "--";
            for (int i = 2; i < argc; ++i) nargv[i + 2] = argv[i];
            nargv[argc + 2] = NULL;
            int rc = run_pkg_wait(self, nargv);
            free(nargv);
            return rc;
        }
    }
    char exe[8192];
    strcpy(exe, dir);
    strcat(exe, "/lpkg");
    memmove(&argv[1], &argv[2], (size_t)(argc - 2) * sizeof(char *));
    argv[argc - 1] = NULL; argv[0] = exe;
    return run_pkg_wait(exe, argv);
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
static int32_t cli_fs_open(HostCall *call) {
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
    FILE *file = cli_lookup(call);
    if (!file) { call->result[0] = -2; return 0; }
    int c = fgetc(file);
    call->result[0] = c == EOF ? -1 : c;
    return 0;
}
static int32_t cli_fs_write_string(HostCall *call) {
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
    int32_t h = call->args[0];
    FILE *file = cli_lookup(call);
    if (!file) { call->result[0] = -2; return 0; }
    fclose(file);
    cli_files[h - 1] = NULL;
    call->result[0] = 0;
    return 0;
}
static int32_t cli_fs_exists(HostCall *call) {
    char path[1024];
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) { call->result[0] = 0; return 0; }
    struct stat st;
    call->result[0] = stat(path, &st) == 0;
    return 0;
}

static int32_t cli_fs_mkdir(HostCall *call) {
    char path[1024];
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) { call->result[0] = -1; return 0; }
    call->result[0] = mkdir(path, 0755) == 0 ? 0 : -1;
    return 0;
}
static int32_t cli_fs_is_dir(HostCall *call) {
    char path[1024];
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) { call->result[0] = 0; return 0; }
    struct stat st;
    call->result[0] = stat(path, &st) == 0 && S_ISDIR(st.st_mode);
    return 0;
}
static char cli_list_names[256][256];
static int cli_name_cmp(const void *a, const void *b) { return strcmp(a, b); }
static int32_t cli_fs_list(HostCall *call) {
    char path[1024];
    uint32_t cell;
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) {
        cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    DIR *dir = opendir(path);
    if (!dir) {
        cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    uint32_t count = 0;
    struct dirent *entry;
    while ((entry = readdir(dir)) && count < 256) {
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        strcpy(cli_list_names[count++], entry->d_name);
    }
    closedir(dir);
    qsort(cli_list_names, count, sizeof(cli_list_names[0]), cli_name_cmp);
    const char *name = (uint32_t)call->args[1] < count ? cli_list_names[call->args[1]] : "";
    cell = call->intern_string(call, (const unsigned char *)name, (uint32_t)strlen(name));
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static int32_t cli_fs_open_write(HostCall *call) {
    char path[1024];
    call->result[0] = -1;
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) return 0;
    for (unsigned n = 0; n < 16; ++n) {
        if (cli_files[n]) continue;
        FILE *file = fopen(path, "w+b");
        if (!file) return 0;
        cli_files[n] = file;
        call->result[0] = (int32_t)n + 1;
        return 0;
    }
    return 0;
}
static int32_t cli_fs_realpath(HostCall *call) {
    char path[1024];
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) {
        uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    char *resolved = realpath(path, NULL);
    if (!resolved) {
        uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    uint32_t cell = call->intern_string(call, (const unsigned char *)resolved, (uint32_t)strlen(resolved));
    free(resolved);
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static int32_t cli_fs_rename(HostCall *call) {
    char from[1024], to[1024];
    if (cli_path(call, call->args[0], from, sizeof(from)) < 0 ||
        cli_path(call, call->args[1], to, sizeof(to)) < 0) { call->result[0] = -1; return 0; }
    call->result[0] = rename(from, to) == 0 ? 0 : -1;
    return 0;
}
static int32_t cli_fs_join(HostCall *call) {
    const unsigned char *a = NULL, *b = NULL;
    uint32_t alen = 0, blen = 0;
    (void)call->string_view(call, call->args[0], &a, &alen);
    (void)call->string_view(call, call->args[1], &b, &blen);
    char joined[2048];
    uint32_t pos = 0;
    if (alen && a[alen - 1] != '/') {
        if (alen + 1 + blen >= sizeof(joined)) {
            uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
            memcpy(call->result, &cell, sizeof(cell));
            return 0;
        }
        memcpy(joined, a, alen);
        joined[alen] = '/';
        pos = alen + 1;
    } else {
        if (alen + blen >= sizeof(joined)) {
            uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
            memcpy(call->result, &cell, sizeof(cell));
            return 0;
        }
        if (alen) memcpy(joined, a, alen);
        pos = alen;
    }
    if (blen) memcpy(joined + pos, b, blen);
    pos += blen;
    uint32_t cell = call->intern_string(call, (const unsigned char *)joined, pos);
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static const char *cli_program;
static const char *cli_tail[64];
static int cli_tail_count;
static int32_t cli_env_argc(HostCall *call) {
    call->result[0] = cli_tail_count + 1;
    return 0;
}
static int32_t cli_env_arg(HostCall *call) {
    int32_t i = call->args[0];
    const char *text = i == 0 ? cli_program : i >= 1 && i <= cli_tail_count ? cli_tail[i - 1] : "";
    uint32_t cell = call->intern_string(call, (const unsigned char *)text, (uint32_t)strlen(text));
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
typedef struct { uint32_t s[8]; uint64_t len; unsigned char buf[64]; uint32_t buf_len; } CliSha256;
static const uint32_t CLI_SHA256_H0[8] = {0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au, 0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u};
static const uint32_t CLI_SHA256_K[64] = {
        0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
        0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
        0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
        0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
        0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
        0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
        0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
        0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u};
static uint32_t cli_rotr(uint32_t x, unsigned n) { return (x >> n) | (x << (32u - n)); }
static void cli_sha256_block(CliSha256 *h, const unsigned char *data) {
    uint32_t w[64];
    for (unsigned i = 0; i < 16; ++i)
        w[i] = ((uint32_t)data[i * 4] << 24) | ((uint32_t)data[i * 4 + 1] << 16) |
               ((uint32_t)data[i * 4 + 2] << 8) | data[i * 4 + 3];
    for (unsigned i = 16; i < 64; ++i) {
        uint32_t s0 = cli_rotr(w[i - 15], 7) ^ cli_rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = cli_rotr(w[i - 2], 17) ^ cli_rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = h->s[0], b = h->s[1], c = h->s[2], d = h->s[3];
    uint32_t e = h->s[4], f = h->s[5], g = h->s[6], hh = h->s[7];
    for (unsigned i = 0; i < 64; ++i) {
        uint32_t s1 = cli_rotr(e, 6) ^ cli_rotr(e, 11) ^ cli_rotr(e, 25);
        uint32_t t1 = hh + s1 + ((e & f) ^ (~e & g)) + CLI_SHA256_K[i] + w[i];
        uint32_t s0 = cli_rotr(a, 2) ^ cli_rotr(a, 13) ^ cli_rotr(a, 22);
        uint32_t t2 = s0 + ((a & b) ^ (a & c) ^ (b & c));
        hh = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    h->s[0] += a; h->s[1] += b; h->s[2] += c; h->s[3] += d;
    h->s[4] += e; h->s[5] += f; h->s[6] += g; h->s[7] += hh;
}
static void cli_sha256_init(CliSha256 *h) {
    memcpy(h->s, CLI_SHA256_H0, sizeof(h->s));
    h->len = 0;
    h->buf_len = 0;
}
static void cli_sha256_update(CliSha256 *h, const unsigned char *data, uint32_t len) {
    h->len += len;
    while (len) {
        uint32_t take = 64 - h->buf_len;
        if (take > len) take = len;
        memcpy(h->buf + h->buf_len, data, take);
        h->buf_len += take;
        data += take;
        len -= take;
        if (h->buf_len == 64) {
            cli_sha256_block(h, h->buf);
            h->buf_len = 0;
        }
    }
}
static void cli_sha256_final(CliSha256 *h, unsigned char out[32]) {
    uint64_t bits = h->len * 8;
    unsigned char pad = 0x80, zero = 0;
    cli_sha256_update(h, &pad, 1);
    while (h->buf_len != 56) cli_sha256_update(h, &zero, 1);
    unsigned char lenbuf[8];
    for (unsigned i = 0; i < 8; ++i) lenbuf[i] = (unsigned char)(bits >> (56 - 8 * i));
    cli_sha256_update(h, lenbuf, 8);
    for (unsigned i = 0; i < 8; ++i) {
        out[i * 4] = (unsigned char)(h->s[i] >> 24);
        out[i * 4 + 1] = (unsigned char)(h->s[i] >> 16);
        out[i * 4 + 2] = (unsigned char)(h->s[i] >> 8);
        out[i * 4 + 3] = (unsigned char)h->s[i];
    }
}
static CliSha256 cli_hashes[16];
static bool cli_hash_used[16];
static CliSha256 *cli_hash_lookup(HostCall *call) {
    int32_t h = call->args[0];
    return h >= 1 && h <= 16 && cli_hash_used[h - 1] ? &cli_hashes[h - 1] : NULL;
}
static int32_t cli_hash_new(HostCall *call) {
    call->result[0] = -1;
    for (unsigned n = 0; n < 16; ++n) {
        if (cli_hash_used[n]) continue;
        cli_sha256_init(&cli_hashes[n]);
        cli_hash_used[n] = true;
        call->result[0] = (int32_t)n + 1;
        return 0;
    }
    return 0;
}
static int32_t cli_hash_update(HostCall *call) {
    CliSha256 *h = cli_hash_lookup(call);
    if (!h) { call->result[0] = -1; return 0; }
    const unsigned char *bytes = NULL;
    uint32_t len = 0;
    (void)call->string_view(call, call->args[1], &bytes, &len);
    cli_sha256_update(h, bytes, len);
    call->result[0] = 0;
    return 0;
}
static int32_t cli_hash_final(HostCall *call) {
    CliSha256 *h = cli_hash_lookup(call);
    uint32_t cell;
    if (!h) {
        cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    unsigned char digest[32];
    cli_sha256_final(h, digest);
    cli_hash_used[call->args[0] - 1] = false;
    char hex[65];
    static const char digits[] = "0123456789abcdef";
    for (unsigned i = 0; i < 32; ++i) {
        hex[i * 2] = digits[digest[i] >> 4];
        hex[i * 2 + 1] = digits[digest[i] & 15];
    }
    hex[64] = '\0';
    cell = call->intern_string(call, (const unsigned char *)hex, 64);
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
/* --- std.http: minimal HTTP/1.1 GET-to-file. Plain sockets for http://;
   https:// uses a dlopen'ed libssl when loads (L_TLS_LIB overrides the
   library path; absence is -4, never a link-time dependency).
   Result codes: 0 ok, -1 transport/write failure, -2 malformed URL or
   response / non-200 / missing Content-Length, -3 body over the cap,
   -4 TLS unavailable. Only Content-Length responses are accepted. --- */
#define CLI_HTTP_MAX_BODY (16u * 1024u * 1024u)
typedef int32_t (*CliIoRead)(void *, unsigned char *, uint32_t);
typedef int32_t (*CliIoWrite)(void *, const unsigned char *, uint32_t);
static int32_t cli_plain_read(void *ctx, unsigned char *buf, uint32_t cap) {
    ssize_t n = recv(*(int *)ctx, buf, cap, 0);
    return n <= 0 ? -1 : (int32_t)n;
}
static int32_t cli_plain_write(void *ctx, const unsigned char *buf, uint32_t len) {
    /* Single send for the bounded request (< 2400 bytes); a short or
       failed send surfaces as a response-read transport error. */
    (void)send(*(int *)ctx, buf, len, 0);
    return 0;
}
typedef void *(*CliTlsMethodFn)(void);
typedef void *(*CliTlsCtxNewFn)(void *);
typedef void *(*CliTlsNewFn)(void *);
typedef int (*CliTlsSetFdFn)(void *, int);
typedef int (*CliTlsConnectFn)(void *);
typedef int (*CliTlsIoFn)(void *, unsigned char *, int);
typedef void (*CliTlsFreeFn)(void *);
static CliTlsMethodFn cli_tls_method_fn;
static CliTlsCtxNewFn cli_tls_ctx_new_fn;
static CliTlsNewFn cli_tls_new_fn;
static CliTlsSetFdFn cli_tls_set_fd_fn;
static CliTlsConnectFn cli_tls_connect_fn;
static CliTlsIoFn cli_tls_read_fn;
static CliTlsIoFn cli_tls_write_fn;
static CliTlsFreeFn cli_tls_ssl_free_fn;
static CliTlsFreeFn cli_tls_ctx_free_fn;
typedef void (*CliTlsSetVerifyFn)(void *, int, void *);
typedef int (*CliTlsSetCertFn)(void *);
typedef int (*CliTlsSet1HostFn)(void *, const char *);
static CliTlsSetVerifyFn cli_tls_ctx_set_verify_fn;
static CliTlsSetCertFn cli_tls_ctx_set_default_paths_fn;
static CliTlsSet1HostFn cli_tls_set1_host_fn;
typedef long (*CliTlsCtrlFn)(void *, int, long, void *);
static CliTlsCtrlFn cli_tls_ctrl_fn;
static int (*cli_tls_ctx_load_verify_fn)(void *, const char *, const char *);
static bool cli_tls_tried;
static bool cli_tls_ok;
static bool cli_tls_load(void) {
    if (cli_tls_tried) return cli_tls_ok;
    cli_tls_tried = true;
    const char *names[4];
    const char *fallback[4] = {"libssl.so.3", "libssl.so.60",
        "/run/current-system/sw/lib/libssl.so.3", "/run/current-system/sw/lib/libssl.so.60"};
    const char *override_path = getenv("L_TLS_LIB");
    unsigned count = 4;
    if (override_path) {
        names[0] = override_path;
        count = 1;
    } else {
        memcpy(names, fallback, sizeof(fallback));
    }
    void *lib = NULL;
    for (unsigned i = 0; i < count && !lib; ++i) lib = dlopen(names[i], RTLD_NOW);
    if (!lib) return false;
    { void *sym = dlsym(lib, "TLS_client_method"); memcpy(&cli_tls_method_fn, &sym, sizeof(cli_tls_method_fn)); }
    { void *sym = dlsym(lib, "SSL_CTX_new"); memcpy(&cli_tls_ctx_new_fn, &sym, sizeof(cli_tls_ctx_new_fn)); }
    { void *sym = dlsym(lib, "SSL_new"); memcpy(&cli_tls_new_fn, &sym, sizeof(cli_tls_new_fn)); }
    { void *sym = dlsym(lib, "SSL_set_fd"); memcpy(&cli_tls_set_fd_fn, &sym, sizeof(cli_tls_set_fd_fn)); }
    { void *sym = dlsym(lib, "SSL_connect"); memcpy(&cli_tls_connect_fn, &sym, sizeof(cli_tls_connect_fn)); }
    { void *sym = dlsym(lib, "SSL_read"); memcpy(&cli_tls_read_fn, &sym, sizeof(cli_tls_read_fn)); }
    { void *sym = dlsym(lib, "SSL_write"); memcpy(&cli_tls_write_fn, &sym, sizeof(cli_tls_write_fn)); }
    { void *sym = dlsym(lib, "SSL_free"); memcpy(&cli_tls_ssl_free_fn, &sym, sizeof(cli_tls_ssl_free_fn)); }
    { void *sym = dlsym(lib, "SSL_CTX_free"); memcpy(&cli_tls_ctx_free_fn, &sym, sizeof(cli_tls_ctx_free_fn)); }
    { void *sym = dlsym(lib, "SSL_set_verify"); memcpy(&cli_tls_ctx_set_verify_fn, &sym, sizeof(cli_tls_ctx_set_verify_fn)); }
    { void *sym = dlsym(lib, "SSL_CTX_set_default_verify_paths"); memcpy(&cli_tls_ctx_set_default_paths_fn, &sym, sizeof(cli_tls_ctx_set_default_paths_fn)); }
    { void *sym = dlsym(lib, "SSL_set1_host"); memcpy(&cli_tls_set1_host_fn, &sym, sizeof(cli_tls_set1_host_fn)); }
    { void *sym = dlsym(lib, "SSL_ctrl"); memcpy(&cli_tls_ctrl_fn, &sym, sizeof(cli_tls_ctrl_fn)); }
    { void *sym = dlsym(lib, "SSL_CTX_load_verify_locations"); memcpy(&cli_tls_ctx_load_verify_fn, &sym, sizeof(cli_tls_ctx_load_verify_fn)); }
    cli_tls_ok = (cli_tls_method_fn != NULL) + (cli_tls_ctx_new_fn != NULL) +
                 (cli_tls_new_fn != NULL) + (cli_tls_set_fd_fn != NULL) +
                 (cli_tls_connect_fn != NULL) + (cli_tls_read_fn != NULL) +
                 (cli_tls_write_fn != NULL) + (cli_tls_ssl_free_fn != NULL) +
                 (cli_tls_ctx_free_fn != NULL) + (cli_tls_ctx_set_verify_fn != NULL) +
                 (cli_tls_ctx_set_default_paths_fn != NULL) + (cli_tls_set1_host_fn != NULL) +
                 (cli_tls_ctrl_fn != NULL) + (cli_tls_ctx_load_verify_fn != NULL) == 14;
    return cli_tls_ok;
}
static int32_t cli_tls_read_io(void *ctx, unsigned char *buf, uint32_t cap) {
    int n = cli_tls_read_fn(ctx, buf, (int)cap);
    return n <= 0 ? -1 : n;
}
static int32_t cli_tls_write_io(void *ctx, const unsigned char *buf, uint32_t len) {
    uint32_t sent = 0;
    while (sent < len) {
        int n = cli_tls_write_fn(ctx, (unsigned char *)buf + sent, (int)(len - sent));
        if (n <= 0) return -1;
        sent += (uint32_t)n;
    }
    return 0;
}
typedef struct { bool tls; char host[256]; char port[8]; char path[2048]; } CliUrl;
static bool cli_parse_port(const char *begin, const char *end, char *buf, size_t cap) {
    size_t plen = (size_t)(end - begin);
    if (!plen || plen >= cap) return false;
    unsigned value = 0;
    for (size_t i = 0; i < plen; ++i) {
        char c = begin[i];
        if (c < '0' || c > '9') return false;
        value = value * 10 + (unsigned)(c - '0');
        if (value > 65535) return false;
    }
    if (!value) return false;
    memcpy(buf, begin, plen);
    buf[plen] = '\0';
    return true;
}
static bool cli_parse_url(const char *url, CliUrl *out) {
    const char *p;
    if (!strncmp(url, "http://", 7)) {
        out->tls = false;
        p = url + 7;
    } else if (!strncmp(url, "https://", 8)) {
        out->tls = true;
        p = url + 8;
    } else return false;
    const char *path;
    if (*p == '[') {
        const char *close = strchr(p, ']');
        if (!close || close == p + 1) return false;
        size_t hlen = (size_t)(close - p - 1);
        if (hlen >= sizeof(out->host)) return false;
        memcpy(out->host, p + 1, hlen);
        out->host[hlen] = '\0';
        const char *after = close + 1;
        if (*after == ':') {
            const char *slash = strchr(after, '/');
            const char *pend = slash ? slash : after + strlen(after);
            if (!cli_parse_port(after + 1, pend, out->port, sizeof(out->port))) return false;
            path = slash ? slash : "/";
        } else if (*after == '/') {
            strcpy(out->port, out->tls ? "443" : "80");
            path = after;
        } else if (!*after) {
            strcpy(out->port, out->tls ? "443" : "80");
            path = "/";
        } else return false;
    } else {
        const char *slash = strchr(p, '/');
        const char *hend = slash ? slash : p + strlen(p);
        if (hend == p) return false;
        const char *colon = NULL;
        for (const char *q = p; q < hend; ++q)
            if (*q == ':') colon = q;
        const char *host_end = colon ? colon : hend;
        if ((size_t)(host_end - p) >= sizeof(out->host)) return false;
        memcpy(out->host, p, (size_t)(host_end - p));
        out->host[host_end - p] = '\0';
        if (colon) {
            if (!cli_parse_port(colon + 1, hend, out->port, sizeof(out->port))) return false;
        } else {
            strcpy(out->port, out->tls ? "443" : "80");
        }
        path = slash ? slash : "/";
    }
    if (strlen(path) >= sizeof(out->path)) return false;
    strcpy(out->path, path);
    return true;
}
static bool cli_is_local_host(const char *host) {
    if (!strcmp(host, "localhost") || !strcmp(host, "::1")) return true;
    size_t len = strlen(host);
    if (len > 10 && !strcmp(host + len - 10, ".localhost")) return true;
    if (len > 6 && !strcmp(host + len - 6, ".local")) return true;
    if (!strncmp(host, "127.", 4) || !strncmp(host, "10.", 3) || !strncmp(host, "192.168.", 8)) return true;
    if (!strncmp(host, "172.", 4)) {
        unsigned value = 0;
        const char *p = host + 4;
        while (*p >= '0' && *p <= '9') {
            value = value * 10 + (unsigned)(*p - '0');
            ++p;
        }
        if (*p == '.' && value >= 16 && value <= 31) return true;
    }
    return false;
}
static int cli_connect(const CliUrl *url) {
    struct addrinfo hints = {0}, *res = NULL;
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(url->host, url->port, &hints, &res)) return -1;
    /* First resolved address only (v1 limitation, documented). */
    struct addrinfo *ai = res;
    int fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    {
        struct timeval tv = {10, 0};
        (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    }
    if (connect(fd, ai->ai_addr, ai->ai_addrlen)) {
        close(fd);
        fd = -1;
    }
    freeaddrinfo(res);
    return fd;
}
static const char *cli_find_ci(const char *haystack, const char *needle) {
    size_t nlen = strlen(needle);
    for (const char *p = haystack; *p; ++p) {
        size_t i = 0;
        while (i < nlen && p[i]) {
            char folded = p[i] >= 'A' && p[i] <= 'Z' ? (char)(p[i] + 32) : p[i];
            if (folded != needle[i]) break;
            ++i;
        }
        if (i == nlen) return p;
    }
    return NULL;
}
static int32_t cli_http_get_file(HostCall *call) {
    char urlbuf[4096], path[1024];
    call->result[0] = -1;
    const unsigned char *ubytes = NULL;
    uint32_t urllen = 0;
    (void)call->string_view(call, call->args[0], &ubytes, &urllen);
    if (urllen >= sizeof(urlbuf)) { call->result[0] = -2; return 0; }
    memcpy(urlbuf, ubytes, urllen);
    urlbuf[urllen] = '\0';
    if (memchr(urlbuf, 0, urllen)) { call->result[0] = -2; return 0; }
    for (uint32_t i = 0; i < urllen; ++i)
        if (urlbuf[i] <= 32 || urlbuf[i] == 127) { call->result[0] = -2; return 0; }
    if (cli_path(call, call->args[1], path, sizeof(path)) < 0) { call->result[0] = -2; return 0; }
    CliUrl url;
    if (!cli_parse_url(urlbuf, &url)) { call->result[0] = -2; return 0; }
    if (!url.tls && !cli_is_local_host(url.host)) { call->result[0] = -2; return 0; }
    if (url.tls && !cli_tls_load()) { call->result[0] = -4; return 0; }
    int fd = cli_connect(&url);
    if (fd < 0) return 0;
    void *ssl = NULL, *ssl_ctx = NULL;
    void *io_ctx = &fd;
    CliIoRead readfn = cli_plain_read;
    CliIoWrite writefn = cli_plain_write;
    int32_t result = -1;
    if (url.tls) {
        ssl_ctx = cli_tls_ctx_new_fn(cli_tls_method_fn());
        ssl = cli_tls_new_fn(ssl_ctx);
        if (ssl) {
            cli_tls_ctx_set_verify_fn(ssl, 1, NULL);
            cli_tls_ctx_set_default_paths_fn(ssl_ctx);
            /* Some builds (Nix sandbox OpenSSL) do not honor SSL_CERT_FILE
               via set_default_verify_paths; load it explicitly. */
            const char *cert_file = getenv("SSL_CERT_FILE");
            if (cert_file) (void)cli_tls_ctx_load_verify_fn(ssl_ctx, cert_file, NULL);
            cli_tls_set_fd_fn(ssl, fd);
            cli_tls_set1_host_fn(ssl, url.host);
            cli_tls_ctrl_fn(ssl, 55, 0, (void *)url.host); /* SSL_CTRL_SET_TLSEXT_HOSTNAME (SNI) */
        }
        if (!ssl || cli_tls_connect_fn(ssl) != 1) goto done;
        io_ctx = ssl;
        readfn = cli_tls_read_io;
        writefn = cli_tls_write_io;
    }
    {
        char request[2400];
        (void)snprintf(request, sizeof(request),
            "GET %s HTTP/1.1\r\nHost: %s:%s\r\nConnection: close\r\n\r\n",
            url.path, url.host, url.port);
        if (writefn(io_ctx, (const unsigned char *)request, (uint32_t)strlen(request))) goto done;
    }
    {
        char headers[8192];
        uint32_t hlen = 0;
        bool complete = false;
        while (!complete) {
            unsigned char ch;
            if (readfn(io_ctx, &ch, 1) <= 0) goto done;
            if (hlen >= sizeof(headers) - 1) { result = -2; goto done; }
            headers[hlen++] = (char)ch;
            if (hlen >= 4 && !memcmp(headers + hlen - 4, "\r\n\r\n", 4)) complete = true;
        }
        headers[hlen] = '\0';
        if (strncmp(headers, "HTTP/", 5)) { result = -2; goto done; }
        const char *sp = strchr(headers, ' ');
        if (!sp) { result = -2; goto done; }
        const char *digits = sp + 1;
        if (*digits < '0' || *digits > '9') { result = -2; goto done; }
        long status = 0;
        while (*digits >= '0' && *digits <= '9') {
            if (status <= 100000) status = status * 10 + (*digits - '0');
            ++digits;
        }
        if (status != 200) { result = -2; goto done; }
        if (cli_find_ci(headers, "\ntransfer-encoding:")) { result = -2; goto done; }
        const char *cl = cli_find_ci(headers, "\ncontent-length:");
        if (!cl || cli_find_ci(cl + 1, "\ncontent-length:")) { result = -2; goto done; }
        const char *value = cl + 16;
        while (*value == ' ' || *value == '\t') ++value;
        if (*value < '0' || *value > '9') { result = -2; goto done; }
        uint64_t length = 0;
        bool huge = false;
        while (*value >= '0' && *value <= '9') {
            if (length <= CLI_HTTP_MAX_BODY) length = length * 10 + (uint64_t)(*value - '0');
            else huge = true;
            ++value;
        }
        while (*value == ' ' || *value == '\t') ++value;
        if (*value != '\r') { result = -2; goto done; }
        if (huge || length > CLI_HTTP_MAX_BODY) { result = -3; goto done; }
        FILE *out = fopen(path, "w+b");
        if (!out) goto done;
        unsigned char buf[8192];
        uint64_t remaining = (uint64_t)length;
        bool failed = false;
        while (remaining && !failed) {
            uint32_t want = remaining > sizeof(buf) ? (uint32_t)sizeof(buf) : (uint32_t)remaining;
            int32_t n = readfn(io_ctx, buf, want);
            if (n <= 0) failed = true;
            else {
                if (fwrite(buf, 1, (size_t)n, out) != (size_t)n) failed = true;
                remaining -= (uint32_t)n;
            }
        }
        if (fclose(out)) failed = true;
        if (!failed) result = 0;
        else unlink(path);
    }
done:
    if (ssl) cli_tls_ssl_free_fn(ssl);
    if (ssl_ctx) cli_tls_ctx_free_fn(ssl_ctx);
    close(fd);
    call->result[0] = result;
    return 0;
}
static int32_t cli_env_getenv(HostCall *call) {
    char name[256];
    if (cli_path(call, call->args[0], name, sizeof(name)) < 0) {
        uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    const char *value = getenv(name);
    uint32_t cell = call->intern_string(call, (const unsigned char *)value,
                                        value ? (uint32_t)strlen(value) : 0);
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static int32_t cli_hash_file(HostCall *call) {
    char path[1024];
    char hex[65] = "";
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) {
        uint32_t cell = call->intern_string(call, (const unsigned char *)hex, 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    FILE *file = fopen(path, "rb");
    if (!file) {
        uint32_t cell = call->intern_string(call, (const unsigned char *)hex, 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    CliSha256 state;
    cli_sha256_init(&state);
    unsigned char buf[8192];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), file)) > 0)
        cli_sha256_update(&state, buf, (uint32_t)n);
    bool failed = ferror(file) != 0;
    fclose(file);
    if (!failed) {
        unsigned char digest[32];
        cli_sha256_final(&state, digest);
        static const char digits[] = "0123456789abcdef";
        for (unsigned i = 0; i < 32; ++i) {
            hex[i * 2] = digits[digest[i] >> 4];
            hex[i * 2 + 1] = digits[digest[i] & 15];
        }
        hex[64] = '\0';
    }
    uint32_t cell = call->intern_string(call, (const unsigned char *)hex, (uint32_t)strlen(hex));
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}

/* --- std.git: targeted git spawns for pinned dependencies. No shell:
   argv arrays via execvp with a scrubbed environment. The child
   inherits stdout captured into a bounded buffer; stderr goes to
   /dev/null. Timeout uses SIGALRM (handler without SA_RESTART) so a
   blocked read wakes with EINTR and the child is killed. Result is
   the child exit code, or -1 on spawn/timeout/overflow failure. --- */
static unsigned char cli_git_out[1024 * 1024];
static uint32_t cli_git_out_len;
static volatile sig_atomic_t cli_git_timed_out;
static void cli_git_on_alarm(int sig) {
    (void)sig;
    cli_git_timed_out = 1;
}
static int cli_git_timeout(void) {
    const char *text = getenv("L_GIT_TIMEOUT_SEC");
    if (!text) return 120;
    char *end = NULL;
    long value = strtol(text, &end, 10);
    if (end == text || value <= 0 || value > 3600) return 120;
    return (int)value;
}
static void cli_git_child_env(const char *protocol) {
    const char *path_value = getenv("PATH");
    const char *home_value = getenv("HOME");
    static char *kept[64];
    unsigned kept_count = 0;
    for (char **e = environ; *e; ++e)
        if (!strncmp(*e, "FAKEGIT_", 8) && kept_count < 64) kept[kept_count++] = *e;
    clearenv();
    setenv("PATH", path_value ? path_value : "/usr/bin:/bin", 1);
    if (home_value) setenv("HOME", home_value, 1);
    setenv("GIT_ALLOW_PROTOCOL", protocol, 1);
    setenv("GIT_TERMINAL_PROMPT", "0", 1);
    setenv("GIT_CONFIG_NOSYSTEM", "1", 1);
    setenv("GIT_CONFIG_GLOBAL", "/dev/null", 1);
    setenv("GIT_CONFIG_SYSTEM", "/dev/null", 1);
    for (unsigned i = 0; i < kept_count; ++i) {
        /* environ entries always contain '=' (execve format). */
        char *eq = strchr(kept[i], '=');
        char name[64];
        size_t nlen = (size_t)(eq - kept[i]);
        if (nlen < sizeof(name)) {
            memcpy(name, kept[i], nlen);
            name[nlen] = '\0';
            setenv(name, eq + 1, 1);
        }
    }
}
static int cli_run_git(char *const argv[], const char *protocol) {
    int fds[2];
    if (pipe(fds)) return -1;
    pid_t pid = fork();
    if (pid < 0) {
        close(fds[0]);
        close(fds[1]);
        return -1;
    }
    if (!pid) {
        int devnull = open("/dev/null", O_WRONLY);
        dup2(devnull, 2);
        close(devnull);
        dup2(fds[1], 1);
        close(fds[0]);
        close(fds[1]);
        cli_git_child_env(protocol);
#ifdef L_COVERAGE
        (void)(__gcov_dump(), execvp("git", argv), _exit(127));
#else
        execvp("git", argv);
        _exit(127);
#endif
    }
    close(fds[1]);
    struct sigaction action = {0}, previous = {0};
    action.sa_handler = cli_git_on_alarm;
    sigemptyset(&action.sa_mask);
    cli_git_timed_out = 0;
    (void)sigaction(SIGALRM, &action, &previous);
    alarm((unsigned)cli_git_timeout());
    cli_git_out_len = 0;
    bool overflow = false;
    for (;;) {
        unsigned char chunk[8192];
        ssize_t n = read(fds[0], chunk, sizeof(chunk));
        if (n < 0 && cli_git_timed_out) {
            kill(pid, SIGKILL);
            break;
        }
        if (n < 0) continue; /* EINTR (or other transient read error): retry until alarm/EOF. */
        if (!n) break;
        if (cli_git_out_len + (uint32_t)n > sizeof(cli_git_out)) {
            overflow = true;
            kill(pid, SIGKILL);
            break;
        }
        memcpy(cli_git_out + cli_git_out_len, chunk, (size_t)n);
        cli_git_out_len += (uint32_t)n;
    }
    alarm(0);
    (void)sigaction(SIGALRM, &previous, NULL);
    close(fds[0]);
    int status = 0;
    (void)waitpid(pid, &status, 0);
    if (cli_git_timed_out || overflow) return -1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}
static bool cli_git_rev_valid(const char *rev) {
    if (strlen(rev) != 40) return false;
    for (unsigned i = 0; i < 40; ++i) {
        char c = rev[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    }
    return true;
}
static bool cli_git_verify(const char *bare, const char *rev) {
    char *const argv[] = {"git", "-C", (char *)bare, "rev-parse", "refs/lpkg/pinned^{commit}", NULL};
    if (cli_run_git(argv, "https")) return false;
    return cli_git_out_len == 41 && !memcmp(cli_git_out, rev, 40) && cli_git_out[40] == '\n';
}

static bool cli_git_url_public(const char *url) {
    CliUrl parsed;
    if (!cli_parse_url(url, &parsed) || !parsed.tls) return false;
    const char *auth = url + 8;
    const char *slash = strchr(auth, '/');
    const char *auth_end = slash ? slash : auth + strlen(auth);
    for (const char *q = auth; q < auth_end; ++q)
        if (*q == '@') return false;
    return !cli_is_local_host(parsed.host);
}
static int32_t cli_git_fetch(HostCall *call) {
    char url[1024], rev[64], dest[1024];
    call->result[0] = -1;
    if (cli_path(call, call->args[0], url, sizeof(url)) < 0) return 0;
    if (cli_path(call, call->args[1], rev, sizeof(rev)) < 0) return 0;
    if (cli_path(call, call->args[2], dest, sizeof(dest)) < 0) return 0;
    if (!cli_git_rev_valid(rev)) return 0;
    if (!cli_git_url_public(url)) return 0;
    char *init_argv[] = {"git", "init", "--bare", "--template=", dest, NULL};
    if (cli_run_git(init_argv, "https")) return 0;
    char refspec[128];
    (void)snprintf(refspec, sizeof(refspec), "%s:refs/lpkg/pinned", rev);
    char *fetch_argv[] = {"git", "-C", dest, "fetch", "--depth=1", "--no-tags",
                          "--no-auto-maintenance", "--no-recurse-submodules", "--", url, refspec, NULL};
    if (cli_run_git(fetch_argv, "https")) return 0;
    if (!cli_git_verify(dest, rev)) return 0;
    call->result[0] = 0;
    return 0;
}
static int32_t cli_git_verify_host(HostCall *call) {
    char bare[1024], rev[64];
    if (cli_path(call, call->args[0], bare, sizeof(bare)) < 0) { call->result[0] = 0; return 0; }
    if (cli_path(call, call->args[1], rev, sizeof(rev)) < 0) { call->result[0] = 0; return 0; }
    if (!cli_git_rev_valid(rev)) { call->result[0] = 0; return 0; }
    call->result[0] = cli_git_verify(bare, rev);
    return 0;
}
static int32_t cli_git_materialize(HostCall *call) {
    char bare[1024], rev[64], dest[1024];
    call->result[0] = -1;
    if (cli_path(call, call->args[0], bare, sizeof(bare)) < 0) return 0;
    if (cli_path(call, call->args[1], rev, sizeof(rev)) < 0) return 0;
    if (cli_path(call, call->args[2], dest, sizeof(dest)) < 0) return 0;
    if (!cli_git_rev_valid(rev)) return 0;
    char *lstree_argv[] = {"git", "-C", bare, "ls-tree", "-r", "-z", "-l", rev, NULL};
    if (cli_run_git(lstree_argv, "https")) return 0;
    const unsigned char *p = cli_git_out;
    const unsigned char *end = cli_git_out + cli_git_out_len;
    uint32_t count = 0;
    uint64_t total = 0;
    bool seen_lpkg = false;
    while (p < end) {
        const unsigned char *tab = memchr(p, '\t', (size_t)(end - p));
        if (!tab) return 0;
        const unsigned char *sp1 = memchr(p, ' ', (size_t)(tab - p));
        if (!sp1) return 0;
        const unsigned char *sp2 = memchr(sp1 + 1, ' ', (size_t)(tab - (sp1 + 1)));
        if (!sp2) return 0;
        const unsigned char *sp3 = memchr(sp2 + 1, ' ', (size_t)(tab - (sp2 + 1)));
        if (!sp3) return 0;
        if (sp1 - p != 6 || (memcmp(p, "100644", 6) && memcmp(p, "100755", 6))) return 0;
        if (sp2 - sp1 - 1 != 4 || memcmp(sp1 + 1, "blob", 4)) return 0;
        const unsigned char *sz = sp3 + 1;
        if (sz == tab || *sz < '0' || *sz > '9') return 0;
        uint64_t fsize = 0;
        while (sz < tab && *sz >= '0' && *sz <= '9') {
            fsize = fsize * 10 + (uint64_t)(*sz - '0');
            ++sz;
        }
        if (sz != tab || fsize > 65535) return 0;
        total += fsize;
        if (total > 4u * 1024u * 1024u) return 0;
        if (++count > 1024) return 0;
        const unsigned char *path = tab + 1;
        const unsigned char *nul = memchr(path, 0, (size_t)(end - path));
        if (!nul) return 0;
        size_t plen = (size_t)(nul - path);
        if (!plen || path[0] == '/') return 0;
        size_t i = 0;
        while (i <= plen) {
            size_t j = i;
            while (j < plen && path[j] != '/') {
                if (path[j] == '\\') return 0;
                ++j;
            }
            size_t clen = j - i;
            if (!clen) return 0;
            if (clen == 2 && path[i] == '.' && path[i + 1] == '.') return 0;
            if (clen == 1 && path[i] == '.') return 0;
            if (clen == 4 && !memcmp(path + i, ".git", 4)) return 0;
            i = j + 1;
        }
        if (plen == 6 && !memcmp(path, "lpkg.l", 6)) seen_lpkg = true;
        p = nul + 1;
    }
    if (!seen_lpkg) return 0;
    char *init_argv[] = {"git", "init", dest, NULL};
    if (cli_run_git(init_argv, "https")) return 0;
    char refspec[128];
    (void)snprintf(refspec, sizeof(refspec), "%s:refs/lpkg/pinned", rev);
    char *fetch_argv[] = {"git", "-C", dest, "fetch", "--depth=1", "--no-tags",
                          "--no-recurse-submodules", "--", bare, refspec, NULL};
    if (cli_run_git(fetch_argv, "file")) return 0;
    char *read_argv[] = {"git", "-C", dest, "read-tree", rev, NULL};
    if (cli_run_git(read_argv, "https")) return 0;
    char *co_argv[] = {"git", "-C", dest, "checkout-index", "-a", "-f", NULL};
    if (cli_run_git(co_argv, "https")) return 0;
    call->result[0] = 0;
    return 0;
}

typedef struct { HostFn fn; uint32_t args; } CliHost;
/* Single signature guard for every CLI host: crafted bytecode whose
   trailer disagrees with the bound shape traps instead of crashing. */
static int32_t cli_dispatch(HostCall *call) {
    CliHost *host = call->userdata;
    return host->fn(call);
}
static CliHost cli_host_fs_open = {cli_fs_open, 1};
static CliHost cli_host_fs_read = {cli_fs_read_byte, 1};
static CliHost cli_host_fs_write = {cli_fs_write_string, 2};
static CliHost cli_host_fs_close = {cli_fs_close, 1};
static CliHost cli_host_fs_exists = {cli_fs_exists, 1};
static CliHost cli_host_fs_mkdir = {cli_fs_mkdir, 1};
static CliHost cli_host_fs_is_dir = {cli_fs_is_dir, 1};
static CliHost cli_host_fs_list = {cli_fs_list, 2};
static CliHost cli_host_fs_join = {cli_fs_join, 2};
static CliHost cli_host_fs_open_write = {cli_fs_open_write, 1};
static CliHost cli_host_fs_realpath = {cli_fs_realpath, 1};
static CliHost cli_host_fs_rename = {cli_fs_rename, 2};
static int32_t cli_str_slice(HostCall *call) {
    const unsigned char *bytes = NULL;
    uint32_t len = 0;
    (void)call->string_view(call, call->args[0], &bytes, &len);
    int32_t start = call->args[1];
    int32_t count = call->args[2];
    uint32_t cell;
    if (start < 0 || count < 0 || (uint32_t)start > len || (uint32_t)count > len - (uint32_t)start)
        cell = call->intern_string(call, (const unsigned char *)"", 0);
    else
        cell = call->intern_string(call, bytes + start, (uint32_t)count);
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static unsigned char cli_read_buf[65536];
static int32_t cli_fs_read_at(HostCall *call) {
    char path[1024];
    if (cli_path(call, call->args[0], path, sizeof(path)) < 0) {
        uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    int32_t offset = call->args[1];
    int32_t count = call->args[2];
    if (offset < 0 || count < 0) {
        uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    FILE *file = fopen(path, "rb");
    if (!file) {
        uint32_t cell = call->intern_string(call, (const unsigned char *)"", 0);
        memcpy(call->result, &cell, sizeof(cell));
        return 0;
    }
    uint32_t want = (uint32_t)count > 65535 ? 65535 : (uint32_t)count;
    (void)fseek(file, offset, SEEK_SET);
    uint32_t n = (uint32_t)fread(cli_read_buf, 1, want, file);
    fclose(file);
    uint32_t cell = call->intern_string(call, cli_read_buf, n);
    memcpy(call->result, &cell, sizeof(cell));
    return 0;
}
static CliHost cli_host_env_argc = {cli_env_argc, 0};
static CliHost cli_host_env_arg = {cli_env_arg, 1};
static CliHost cli_host_env_getenv = {cli_env_getenv, 1};
static CliHost cli_host_hash_file = {cli_hash_file, 1};
static CliHost cli_host_http_get_file = {cli_http_get_file, 2};
static CliHost cli_host_str_slice = {cli_str_slice, 3};
static CliHost cli_host_git_fetch = {cli_git_fetch, 3};
static CliHost cli_host_git_materialize = {cli_git_materialize, 3};
static CliHost cli_host_git_verify = {cli_git_verify_host, 2};
static CliHost cli_host_fs_read_at = {cli_fs_read_at, 3};
static CliHost cli_host_hash_new = {cli_hash_new, 0};
static CliHost cli_host_hash_update = {cli_hash_update, 2};
static CliHost cli_host_hash_final = {cli_hash_final, 1};
void l_bind_cli_fs(Context *ctx) {
    for (unsigned n = 0; n < 16; ++n)
        if (cli_files[n]) fclose(cli_files[n]);
    memset(cli_files, 0, sizeof(cli_files));
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_open", cli_dispatch, &cli_host_fs_open, TY_INT, (Type[]){TY_STRING}, 1);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_read_byte", cli_dispatch, &cli_host_fs_read, TY_INT, (Type[]){TY_INT}, 1);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_write_string", cli_dispatch, &cli_host_fs_write, TY_INT, (Type[]){TY_INT, TY_STRING}, 2);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_close", cli_dispatch, &cli_host_fs_close, TY_INT, (Type[]){TY_INT}, 1);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_exists", cli_dispatch, &cli_host_fs_exists, TY_INT, (Type[]){TY_STRING}, 1);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_mkdir", cli_dispatch, &cli_host_fs_mkdir, TY_INT, (Type[]){TY_STRING}, 1);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_is_dir", cli_dispatch, &cli_host_fs_is_dir, TY_INT, (Type[]){TY_STRING}, 1);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_list", cli_dispatch, &cli_host_fs_list, TY_STRING, (Type[]){TY_STRING, TY_INT}, 2);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_join", cli_dispatch, &cli_host_fs_join, TY_STRING, (Type[]){TY_STRING, TY_STRING}, 2);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_open_write", cli_dispatch, &cli_host_fs_open_write, TY_INT, (Type[]){TY_STRING}, 1);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_realpath", cli_dispatch, &cli_host_fs_realpath, TY_STRING, (Type[]){TY_STRING}, 1);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_rename", cli_dispatch, &cli_host_fs_rename, TY_INT, (Type[]){TY_STRING, TY_STRING}, 2);
    l_bind_host_typed(ctx, "stdlib::std::fs::fs_read_at", cli_dispatch, &cli_host_fs_read_at, TY_STRING, (Type[]){TY_STRING, TY_INT, TY_INT}, 3);
}
void l_bind_cli_env(Context *ctx) {
    l_bind_host_typed(ctx, "stdlib::std::env::env_argc", cli_dispatch, &cli_host_env_argc, TY_INT, NULL, 0);
    l_bind_host_typed(ctx, "stdlib::std::env::env_arg", cli_dispatch, &cli_host_env_arg, TY_STRING, (Type[]){TY_INT}, 1);
    l_bind_host_typed(ctx, "stdlib::std::env::env_getenv", cli_dispatch, &cli_host_env_getenv, TY_STRING, (Type[]){TY_STRING}, 1);
}
void l_bind_cli_hash(Context *ctx) {
    memset(cli_hash_used, 0, sizeof(cli_hash_used));
    l_bind_host_typed(ctx, "stdlib::std::hash::hash_new", cli_dispatch, &cli_host_hash_new, TY_INT, NULL, 0);
    l_bind_host_typed(ctx, "stdlib::std::hash::hash_update", cli_dispatch, &cli_host_hash_update, TY_INT, (Type[]){TY_INT, TY_STRING}, 2);
    l_bind_host_typed(ctx, "stdlib::std::hash::hash_final", cli_dispatch, &cli_host_hash_final, TY_STRING, (Type[]){TY_INT}, 1);
    l_bind_host_typed(ctx, "stdlib::std::hash::hash_file", cli_dispatch, &cli_host_hash_file, TY_STRING, (Type[]){TY_STRING}, 1);
}
void l_bind_cli_strings(Context *ctx) {
    l_bind_host_typed(ctx, "stdlib::std::strings::str_slice", cli_dispatch, &cli_host_str_slice, TY_STRING, (Type[]){TY_STRING, TY_INT, TY_INT}, 3);
}
void l_bind_cli_git(Context *ctx) {
    l_bind_host_typed(ctx, "stdlib::std::git::git_fetch", cli_dispatch, &cli_host_git_fetch, TY_INT, (Type[]){TY_STRING, TY_STRING, TY_STRING}, 3);
    l_bind_host_typed(ctx, "stdlib::std::git::git_materialize", cli_dispatch, &cli_host_git_materialize, TY_INT, (Type[]){TY_STRING, TY_STRING, TY_STRING}, 3);
    l_bind_host_typed(ctx, "stdlib::std::git::git_verify", cli_dispatch, &cli_host_git_verify, TY_INT, (Type[]){TY_STRING, TY_STRING}, 2);
}
void l_bind_cli_http(Context *ctx) {
    l_bind_host_typed(ctx, "stdlib::std::http::http_get_file", cli_dispatch, &cli_host_http_get_file, TY_INT, (Type[]){TY_STRING, TY_STRING}, 2);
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
    bool dashdash = false;
    for (int n = 2; n < argc; ++n) {
        if (dashdash) {
            if (cli_tail_count >= 64) return usage();
            cli_tail[cli_tail_count++] = argv[n];
        } else if (!strcmp(argv[n], "--")) {
            dashdash = true;
        } else if (!strcmp(argv[n], "--manifest")) {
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
            cli_program = input;
            l_bind_cli_fs(ctx);
            l_bind_cli_env(ctx);
            l_bind_cli_hash(ctx);
            l_bind_cli_http(ctx);
            l_bind_cli_strings(ctx);
            l_bind_cli_git(ctx);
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
