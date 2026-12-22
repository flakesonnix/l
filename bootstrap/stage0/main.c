#define _POSIX_C_SOURCE 200809L
#define _XOPEN_SOURCE 700
#include "l.h"

#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <dirent.h>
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
static CliHost cli_host_env_argc = {cli_env_argc, 0};
static CliHost cli_host_env_arg = {cli_env_arg, 1};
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
}
void l_bind_cli_env(Context *ctx) {
    l_bind_host_typed(ctx, "stdlib::std::env::env_argc", cli_dispatch, &cli_host_env_argc, TY_INT, NULL, 0);
    l_bind_host_typed(ctx, "stdlib::std::env::env_arg", cli_dispatch, &cli_host_env_arg, TY_STRING, (Type[]){TY_INT}, 1);
}
void l_bind_cli_hash(Context *ctx) {
    memset(cli_hash_used, 0, sizeof(cli_hash_used));
    l_bind_host_typed(ctx, "stdlib::std::hash::hash_new", cli_dispatch, &cli_host_hash_new, TY_INT, NULL, 0);
    l_bind_host_typed(ctx, "stdlib::std::hash::hash_update", cli_dispatch, &cli_host_hash_update, TY_INT, (Type[]){TY_INT, TY_STRING}, 2);
    l_bind_host_typed(ctx, "stdlib::std::hash::hash_final", cli_dispatch, &cli_host_hash_final, TY_STRING, (Type[]){TY_INT}, 1);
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
