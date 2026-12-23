// Pure-L local package installer v1 (Stage0 syntax).
//
// Runs via the CLI host bindings granted to `l run`:
//   l run build/local.lbc -- init
//   l run build/local.lbc -- install
//   l run build/local.lbc -- check
//   l run build/local.lbc -- tree
// The program scans its arguments for the first init|install|check|add|tree
// token; init takes an optional following directory (default "."). No
// command is a usage error (64); every other failure is 65 with
// "lpkg: ..." on stderr. tree reads lpkg.lock directly (no resolution).
//
// install/check resolve the lpkg.l graph BFS from the current directory
// (local path, registry and pinned git dependencies), validate
// duplicate names/prefixes and cycles, and compute the Node-compatible
// per-package source SHA-256 (domain "lpkg-source-hash-v1\0", files sorted
// by relative path, u32be-framed). install additionally writes
// .lpkg/manifest.json (Stage0 compiler manifest, paths relative to the
// .lpkg directory) and lpkg.lock in the Node v1 formatData shape.
// At most 64 packages are supported by this v1.
//
// Atomic outputs: .lpkg/manifest.json and lpkg.lock are written to a
// temporary sibling via fs_open_write (truncate), streamed, closed and
// renamed over the target with fs_rename (tmp ".lpkg/.tmp-manifest.json"
// -> ".lpkg/manifest.json"; tmp ".lpkg-tmp-lock" -> "lpkg.lock"). A rename
// failure is "lpkg: cannot replace <target>" (65). init templates are
// written in place via fs_open_write, so a longer previous file never
// leaves a tail. There is no delete host: on any write failure the tmp
// file is left behind and install fails with 65.
//
// Canonical identity + containment (symlink safety): package identity is
// fs_realpath(pkgDir) (root: fs_realpath(".")), and dedup compares those
// canonical strings, so symlink aliases of one package deduplicate to a
// single package (a second edge from the same parent to the same canonical
// package via a different lexical path is skipped; an exact repeat of the
// same path is still a duplicate-dependency error). A dependency whose
// realpath cannot be resolved is "lpkg: dependency directory not found:
// <joined>" (65). The source directory's realpath must equal the package
// canonical path or start with it plus "/", else "lpkg: source escapes
// package: <joined>" (65); likewise every collected .l file's realpath
// must stay under the source canonical path, else "lpkg: source file
// escapes package: <relpath>" (65). Manifest/lock paths stay lexical
// relative paths (canonical forms are used only for identity, dedup and
// containment checks), keeping the Node-compatible output shapes.
//
// Range dependencies (Phase 3.2 v1, local-only extension): dependency
// items may be strings (path) or records {path = "..."; range = "...";}
// (fields in any order). A dep manifest may carry pkg_version = "x.y.z".
// The Node lpkg installer would reject a pkg_version field; lock/manifest
// output is unchanged (v1 shape, ranges are not recorded). Satisfaction
// is an inline semver subset mirroring bootstrap/lpkg/semver.l for a
// single candidate: partial versions desugar as there, prerelease tokens
// compare as there, and a prerelease candidate is eligible only if some
// conjunct has a prerelease with the same core or an exact '=' matches.
// Limits: at most 32 conjuncts / 64 primitives per range, core components
// capped at 999999, leading zeros rejected. Errors (65): a ranged dep
// whose package has no pkg_version, a pkg_version that does not satisfy
// the range (package, found version and range are named), and a conflict
// when one canonical package is reached with two different ranges and the
// pkg_version violates one of them (package and both ranges are named).
// The same canonical package reached with compatible ranges deduplicates.
//
// Strings in L are immutable interned values, so paths coming from parsed
// manifests (arena bytes) are turned into interned strings by walking
// components: "." and ".." are literals, and ordinary components are
// looked up through std.fs fs_list (which returns interned entry names)
// and joined with std.fs fs_join. A single byte is turned into a string
// by the 256-case byte_str table below, which is how arbitrary bytes are
// fed to hash_update and written through fs_write_string.
//
// init writes a Stage1-style template (the Node lpkg builder compiles
// Stage1 syntax): src/main.l is `module hello.main; pub let main ...`.
//
// Registry dependencies (Phase 3.3): dependency items may also be
// records {name = "..."; range = "..."; registry = "...";} (name
// required; range and registry optional, any order). The registry base
// falls back to the `url` field of a literal record in registry.lnix in
// the project root ({url = "...";}). Online resolution fetches
// <base>/<name> metadata (a literal list of {version, sha256, file}
// records), selects the max version satisfying the range (default
// ">=0.0.0"), downloads <base>/<name>/<file> unless the content-
// addressed caches already hold the bundle sha256, verifies the bundle
// with hash_file, extracts the framed bundle (two passes: validate
// every entry name/length first - duplicate names and trailing data
// after the terminator are rejected - then re-verify
// hash_file(bundlePath) == sha256 immediately before pass 2) into a
// fresh temporary extraction directory ".tmp-extract" under the
// global cache root (mkdir'd per install; stale files from prior
// failed runs are overwritten per-entry via fs_open_write, as there
// is no delete host), checking per entry that the realpath of its
// parent directory stays under the realpath of the extraction dir
// ("archive entry escapes destination"), then renames the temp dir
// onto the global cache entry <cache>/<sha256> (a rename failure,
// e.g. the entry appeared in a race, is "lpkg: cannot install cache
// entry: <sha256>") and copies it to .lpkg/cache/<sha256>. That
// relative tree is
// the package directory for BFS (its lpkg.l is read from there); lock
// origin.path is ".lpkg/cache/<sha256>" and lock sha256 is the usual
// source hash over the extracted tree. --offline (anywhere in the tail
// args) resolves registry deps from lpkg.lock origin paths plus the
// project/global caches and never fetches. The `add` command appends a
// registry record to lpkg.l (atomic tmp ".lpkg-tmp-lpkg" + rename),
// then proceeds as install.
//
// Git dependencies: dependency items may be records
// {git = "..."; rev = "...";} (rev required) with optional
// path = "." and optional range checked against pkg_version like
// other deps. A missing rev is 65 "lpkg: git dependency requires rev";
// a path other than "." is 65 "lpkg: git subdir not supported".
// Resolution mirrors the registry cache flow with cache key
// S = sha256hex(url + "\0" + rev): the global entry <cache>/<S> and
// the local entry .lpkg/cache/<S> (the package directory; transitive
// relative deps resolve against it) are used when present. Online,
// std.git git_fetch/git_materialize populate the fixed-name temp
// dirs <cache>/.bare-tmp and <cache>/.tmp-extract (single-threaded;
// stale trees are overwritten per entry), the extract is renamed
// onto <cache>/<S> (rename failure is 65 "lpkg: cannot install cache
// entry: <S>"; if <S> appeared in the meantime the tmp tree is left
// behind and the existing entry is used), then copied locally.
// Fetch/materialize failures are 65 naming the url. --offline
// resolves from the caches via the locked git origin (lock git+rev
// recompute S), else 65 "lpkg: package not cached (offline): <name>".
// Lock origin for git packages is {git; rev; path} in that order
// (path "." for the root of the checkout, a subpath for relative
// deps inside it) and git lock edges are {git; rev; package}; lock
// sha256 is the usual source hash over the materialized tree.
// `add --git URL --rev REV` (no positional name) appends a git
// record, then proceeds as install. Limits: one rev per dep
// (single-version), fixed bare-tmp name implies single-threaded use.
//
// Global cache precedence: $L_CACHE_DIR, else $XDG_CACHE_HOME/lpkg,
// else $HOME/.cache/lpkg (via std.env env_getenv).
//
// Arena slices become host strings via std.strings str_slice over a
// content string read with std.fs fs_read_at: the current package
// manifest (dependency name/registry raw offsets recorded alongside
// the arena offsets by parse_string_arena), the registry metadata
// list, lpkg.lock, registry.lnix, and bundle entry names (offsets
// recorded in pass 1, read back in pass 2). A "" result (out of
// bounds / unreadable) is a resolution failure with the same errors
// as before; no tail-arg strings are needed (plain `-- install`).

module lpkg.local;

import std.io as io;
import std.fs as fs;
import std.strings as strings;
import std.env as env;
import std.hash as hash;
import std.http as http;
import std.git as git;

const int max_packages = 64;
const int max_edges = 512;
const int max_text = 65535;
const int max_files = 1024;
const int max_entries = 16384;
const int sv_max_conjuncts = 32;
const int sv_max_prims = 64;
const int sv_max_component = 999999;
const int max_meta = 64;
const int max_lock_pkgs = 64;
const int max_bundle_entries = 256;
const int max_bundle_name = 256;
const int max_bundle_total = 67108864;

static byte buf[max_text];
static byte arena[max_text];
static int arena_used = 0;
static int input_len = 0;
static int pos = 0;
static int parse_err = 0;
static int load_err = 0;
static int pkg_count = 0;
static int edge_count = 0;

static int name_start[max_packages];
static int name_len[max_packages];
static int prefix_start[max_packages];
static int prefix_len[max_packages];
static int source_start[max_packages];
static int source_len_arr[max_packages];
static int source_norm_start[max_packages];
static int source_norm_len[max_packages];
static int origin_start[max_packages];
static int origin_len[max_packages];
static int dirkey_start[max_packages];
static int dirkey_len[max_packages];
static int sha_start[max_packages];
static int sha_len[max_packages];
static int pkg_canon_start[max_packages];
static int pkg_canon_len[max_packages];
static int pkgver_start[max_packages];
static int pkgver_len[max_packages];
static int pkgver_has[max_packages];
static int pkg_git_start[max_packages];
static int pkg_git_len[max_packages];
static int pkg_rev_start[max_packages];
static int pkg_rev_len[max_packages];
static int pkg_git_has[max_packages];

static int edge_from[max_edges];
static int edge_to[max_edges];
static int edge_path_start[max_edges];
static int edge_path_len[max_edges];
static int edge_range_start[max_edges];
static int edge_range_len[max_edges];
static int edge_range_has[max_edges];
static int edge_git_start[max_edges];
static int edge_git_len[max_edges];
static int edge_rev_start[max_edges];
static int edge_rev_len[max_edges];

static int range_check_target[max_edges];
static int range_check_start[max_edges];
static int range_check_len[max_edges];
static int range_check_count = 0;

static int cur_version = 0;
static int cur_seen = 0;
static int cur_name_start = 0;
static int cur_name_len = 0;
static int cur_prefix_start = 0;
static int cur_prefix_len = 0;
static int cur_source_start = 0;
static int cur_source_len = 0;
static int cur_dep_start[max_edges];
static int cur_dep_len[max_edges];
static int cur_dep_range_start[max_edges];
static int cur_dep_range_len[max_edges];
static int cur_dep_has_range[max_edges];
static int cur_dep_count = 0;
static int cur_pkgver_start = 0;
static int cur_pkgver_len = 0;
static int cur_has_pkgver = 0;
static int cur_dep_kind[max_edges];
static int cur_dep_obj[max_edges];
static int cur_dep_name_start[max_edges];
static int cur_dep_name_len[max_edges];
static int cur_dep_reg_start[max_edges];
static int cur_dep_reg_len[max_edges];
static int cur_dep_has_reg[max_edges];
static int cur_dep_name_raw_start[max_edges];
static int cur_dep_name_raw_len[max_edges];
static int cur_dep_name_raw_ok[max_edges];
static int cur_dep_reg_raw_start[max_edges];
static int cur_dep_reg_raw_len[max_edges];
static int cur_dep_reg_raw_ok[max_edges];
static int cur_dep_has_path[max_edges];
static int cur_dep_git_start[max_edges];
static int cur_dep_git_len[max_edges];
static int cur_dep_rev_start[max_edges];
static int cur_dep_rev_len[max_edges];
static int cur_dep_has_git[max_edges];
static int cur_dep_has_rev_arr[max_edges];
static int cur_dep_git_raw_start[max_edges];
static int cur_dep_git_raw_len[max_edges];
static int cur_dep_git_raw_ok[max_edges];
static int cur_dep_rev_raw_start[max_edges];
static int cur_dep_rev_raw_len[max_edges];
static int cur_dep_rev_raw_ok[max_edges];
static int cur_url_start = 0;
static int cur_url_len = 0;
static int cur_has_url = 0;
static int edge_kind[max_edges];
static int offline_flag = 0;
static string cur_manifest_content = "";
static string regurl_content = "";
static string lock_content = "";
static string meta_content = "";
static string t_text = "";
static int t_pos = 0;
static int t_str_start = 0;
static int t_str_len = 0;
static int t_str_simple = 0;
static int t_int_scratch = 0;
static int str_raw_start = 0;
static int str_raw_len = 0;
static int str_raw_simple = 0;
static int num_digits[12];
static int regurl_start = 0;
static int regurl_len = 0;
static int regurl_has = 0;
static int regurl_loaded = 0;
static int meta_count = 0;
static int meta_ver_start[max_meta];
static int meta_ver_len[max_meta];
static int meta_sha_start[max_meta];
static int meta_sha_len[max_meta];
static int meta_file_start[max_meta];
static int meta_file_len[max_meta];
static int lock_count = 0;
static int lock_loaded = 0;
static int lock_has = 0;
static int lock_name_start_arr[max_lock_pkgs];
static int lock_name_len_arr[max_lock_pkgs];
static int lock_sha_arr_start[max_lock_pkgs];
static int lock_sha_arr_len[max_lock_pkgs];
static int lock_origin_start_arr[max_lock_pkgs];
static int lock_origin_len_arr[max_lock_pkgs];
static int lock_kind_arr[max_lock_pkgs];
static int lock_git_start_arr[max_lock_pkgs];
static int lock_git_len_arr[max_lock_pkgs];
static int lock_rev_start_arr[max_lock_pkgs];
static int lock_rev_len_arr[max_lock_pkgs];
static int lock_root_start = 0;
static int lock_root_len = 0;
static int lock_edge_count = 0;
static int lock_edge_from[max_edges];
static int lock_edge_pkg_start[max_edges];
static int lock_edge_pkg_len[max_edges];
static int tree_path[256];
static string reg_sel_sha_str = "";
static string reg_dest_str = "";
static int def_range_start = 0;
static int def_range_len = 0;
static int def_range_made = 0;
static byte ent_name[max_bundle_name];
static int ent_len = 0;
static int ent_off_arr[max_bundle_entries];
static int ent_off_len_arr[max_bundle_entries];
static int ent_count_rec = 0;
static int bundle_off = 0;

static int str_start = 0;
static int str_len = 0;
static int int_scratch = 0;

static int stack_start[256];
static int stack_len[256];
static int stack_kind[256];
static int stack_top = 0;
static int norm_start = 0;
static int norm_len = 0;
static int norm_err = 0;

static int resolve_err = 0;
static int werr = 0;
static int colors[max_packages];

static int file_starts[max_files];
static int file_lens[max_files];
static int file_count = 0;
static int hash_entries = 0;
static int hash_err = 0;
static int err_slice_start = 0;
static int err_slice_len = 0;
static int skip_descriptor = 0;
static int walk_base_start = 0;
static int walk_base_len = 0;

int error65(string reason) {
    io::write_error("lpkg: ");
    io::write_error(reason);
    io::write_error("\n");
    return 65;
}

void write_stderr_slice(int start, int len) {
    for (int i = 0; i < len; i++) io::write_error(byte_str(int(arena[start + i])));
}

int hex_char(int d) {
    if (d < 10) return 48 + d;
    return 97 + d - 10;
}

string byte_str(int value) {
    switch (value % 256) {
        case 0: return "\x00";
        case 1: return "\x01";
        case 2: return "\x02";
        case 3: return "\x03";
        case 4: return "\x04";
        case 5: return "\x05";
        case 6: return "\x06";
        case 7: return "\x07";
        case 8: return "\x08";
        case 9: return "\x09";
        case 10: return "\x0a";
        case 11: return "\x0b";
        case 12: return "\x0c";
        case 13: return "\x0d";
        case 14: return "\x0e";
        case 15: return "\x0f";
        case 16: return "\x10";
        case 17: return "\x11";
        case 18: return "\x12";
        case 19: return "\x13";
        case 20: return "\x14";
        case 21: return "\x15";
        case 22: return "\x16";
        case 23: return "\x17";
        case 24: return "\x18";
        case 25: return "\x19";
        case 26: return "\x1a";
        case 27: return "\x1b";
        case 28: return "\x1c";
        case 29: return "\x1d";
        case 30: return "\x1e";
        case 31: return "\x1f";
        case 32: return "\x20";
        case 33: return "\x21";
        case 34: return "\x22";
        case 35: return "\x23";
        case 36: return "\x24";
        case 37: return "\x25";
        case 38: return "\x26";
        case 39: return "\x27";
        case 40: return "\x28";
        case 41: return "\x29";
        case 42: return "\x2a";
        case 43: return "\x2b";
        case 44: return "\x2c";
        case 45: return "\x2d";
        case 46: return "\x2e";
        case 47: return "\x2f";
        case 48: return "\x30";
        case 49: return "\x31";
        case 50: return "\x32";
        case 51: return "\x33";
        case 52: return "\x34";
        case 53: return "\x35";
        case 54: return "\x36";
        case 55: return "\x37";
        case 56: return "\x38";
        case 57: return "\x39";
        case 58: return "\x3a";
        case 59: return "\x3b";
        case 60: return "\x3c";
        case 61: return "\x3d";
        case 62: return "\x3e";
        case 63: return "\x3f";
        case 64: return "\x40";
        case 65: return "\x41";
        case 66: return "\x42";
        case 67: return "\x43";
        case 68: return "\x44";
        case 69: return "\x45";
        case 70: return "\x46";
        case 71: return "\x47";
        case 72: return "\x48";
        case 73: return "\x49";
        case 74: return "\x4a";
        case 75: return "\x4b";
        case 76: return "\x4c";
        case 77: return "\x4d";
        case 78: return "\x4e";
        case 79: return "\x4f";
        case 80: return "\x50";
        case 81: return "\x51";
        case 82: return "\x52";
        case 83: return "\x53";
        case 84: return "\x54";
        case 85: return "\x55";
        case 86: return "\x56";
        case 87: return "\x57";
        case 88: return "\x58";
        case 89: return "\x59";
        case 90: return "\x5a";
        case 91: return "\x5b";
        case 92: return "\x5c";
        case 93: return "\x5d";
        case 94: return "\x5e";
        case 95: return "\x5f";
        case 96: return "\x60";
        case 97: return "\x61";
        case 98: return "\x62";
        case 99: return "\x63";
        case 100: return "\x64";
        case 101: return "\x65";
        case 102: return "\x66";
        case 103: return "\x67";
        case 104: return "\x68";
        case 105: return "\x69";
        case 106: return "\x6a";
        case 107: return "\x6b";
        case 108: return "\x6c";
        case 109: return "\x6d";
        case 110: return "\x6e";
        case 111: return "\x6f";
        case 112: return "\x70";
        case 113: return "\x71";
        case 114: return "\x72";
        case 115: return "\x73";
        case 116: return "\x74";
        case 117: return "\x75";
        case 118: return "\x76";
        case 119: return "\x77";
        case 120: return "\x78";
        case 121: return "\x79";
        case 122: return "\x7a";
        case 123: return "\x7b";
        case 124: return "\x7c";
        case 125: return "\x7d";
        case 126: return "\x7e";
        case 127: return "\x7f";
        case 128: return "\x80";
        case 129: return "\x81";
        case 130: return "\x82";
        case 131: return "\x83";
        case 132: return "\x84";
        case 133: return "\x85";
        case 134: return "\x86";
        case 135: return "\x87";
        case 136: return "\x88";
        case 137: return "\x89";
        case 138: return "\x8a";
        case 139: return "\x8b";
        case 140: return "\x8c";
        case 141: return "\x8d";
        case 142: return "\x8e";
        case 143: return "\x8f";
        case 144: return "\x90";
        case 145: return "\x91";
        case 146: return "\x92";
        case 147: return "\x93";
        case 148: return "\x94";
        case 149: return "\x95";
        case 150: return "\x96";
        case 151: return "\x97";
        case 152: return "\x98";
        case 153: return "\x99";
        case 154: return "\x9a";
        case 155: return "\x9b";
        case 156: return "\x9c";
        case 157: return "\x9d";
        case 158: return "\x9e";
        case 159: return "\x9f";
        case 160: return "\xa0";
        case 161: return "\xa1";
        case 162: return "\xa2";
        case 163: return "\xa3";
        case 164: return "\xa4";
        case 165: return "\xa5";
        case 166: return "\xa6";
        case 167: return "\xa7";
        case 168: return "\xa8";
        case 169: return "\xa9";
        case 170: return "\xaa";
        case 171: return "\xab";
        case 172: return "\xac";
        case 173: return "\xad";
        case 174: return "\xae";
        case 175: return "\xaf";
        case 176: return "\xb0";
        case 177: return "\xb1";
        case 178: return "\xb2";
        case 179: return "\xb3";
        case 180: return "\xb4";
        case 181: return "\xb5";
        case 182: return "\xb6";
        case 183: return "\xb7";
        case 184: return "\xb8";
        case 185: return "\xb9";
        case 186: return "\xba";
        case 187: return "\xbb";
        case 188: return "\xbc";
        case 189: return "\xbd";
        case 190: return "\xbe";
        case 191: return "\xbf";
        case 192: return "\xc0";
        case 193: return "\xc1";
        case 194: return "\xc2";
        case 195: return "\xc3";
        case 196: return "\xc4";
        case 197: return "\xc5";
        case 198: return "\xc6";
        case 199: return "\xc7";
        case 200: return "\xc8";
        case 201: return "\xc9";
        case 202: return "\xca";
        case 203: return "\xcb";
        case 204: return "\xcc";
        case 205: return "\xcd";
        case 206: return "\xce";
        case 207: return "\xcf";
        case 208: return "\xd0";
        case 209: return "\xd1";
        case 210: return "\xd2";
        case 211: return "\xd3";
        case 212: return "\xd4";
        case 213: return "\xd5";
        case 214: return "\xd6";
        case 215: return "\xd7";
        case 216: return "\xd8";
        case 217: return "\xd9";
        case 218: return "\xda";
        case 219: return "\xdb";
        case 220: return "\xdc";
        case 221: return "\xdd";
        case 222: return "\xde";
        case 223: return "\xdf";
        case 224: return "\xe0";
        case 225: return "\xe1";
        case 226: return "\xe2";
        case 227: return "\xe3";
        case 228: return "\xe4";
        case 229: return "\xe5";
        case 230: return "\xe6";
        case 231: return "\xe7";
        case 232: return "\xe8";
        case 233: return "\xe9";
        case 234: return "\xea";
        case 235: return "\xeb";
        case 236: return "\xec";
        case 237: return "\xed";
        case 238: return "\xee";
        case 239: return "\xef";
        case 240: return "\xf0";
        case 241: return "\xf1";
        case 242: return "\xf2";
        case 243: return "\xf3";
        case 244: return "\xf4";
        case 245: return "\xf5";
        case 246: return "\xf6";
        case 247: return "\xf7";
        case 248: return "\xf8";
        case 249: return "\xf9";
        case 250: return "\xfa";
        case 251: return "\xfb";
        case 252: return "\xfc";
        case 253: return "\xfd";
        case 254: return "\xfe";
        case 255: return "\xff";
        default:
            return "";
    }
}

bool arena_put(int b) {
    if (arena_used >= max_text) return false;
    arena[arena_used] = byte(b);
    arena_used++;
    return true;
}

bool slices_equal(int a_start, int a_len, int b_start, int b_len) {
    if (a_len != b_len) return false;
    for (int i = 0; i < a_len; i++) {
        if (arena[a_start + i] != arena[b_start + i]) return false;
    }
    return true;
}

bool buf_slice_eq(int start, int len, string lit) {
    if (len != lit.length) return false;
    for (int i = 0; i < len; i++) {
        if (int(buf[start + i]) != int(lit[i])) return false;
    }
    return true;
}

bool arena_slice_eq_lit(int start, int len, string lit) {
    if (len != lit.length) return false;
    for (int i = 0; i < len; i++) {
        if (int(arena[start + i]) != int(lit[i])) return false;
    }
    return true;
}

bool str_eq_slice(string s, int start, int len) {
    if (s.length != len) return false;
    for (int i = 0; i < len; i++) {
        if (int(s[i]) != int(arena[start + i])) return false;
    }
    return true;
}

// True when dyn string `cand` equals the arena slice or lies under it at
// a "/" boundary (byte-wise prefix check over the canonical base).
bool canon_inside_slice(int base_start, int base_len, string cand) {
    if (cand.length < base_len) return false;
    for (int i = 0; i < base_len; i++) {
        if (int(cand[i]) != int(arena[base_start + i])) return false;
    }
    if (cand.length == base_len) return true;
    return int(cand[base_len]) == 47;
}

// Same byte-prefix containment check for two dynamic strings: cand
// equals base or lies under it at a "/" boundary (used for the
// extraction destination realpath vs an entry parent realpath).
bool str_inside_str(string base, string cand) {
    if (base.length == 0) return false;
    if (cand.length < base.length) return false;
    for (int i = 0; i < base.length; i++) {
        if (int(cand[i]) != int(base[i])) return false;
    }
    if (cand.length == base.length) return true;
    return int(cand[base.length]) == 47;
}

bool is_space(int c) {
    return c == 32 || c == 9 || c == 13 || c == 10;
}

bool letter(int c) {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

bool is_digit(int c) {
    return c >= 48 && c <= 57;
}

int hex_value(int c) {
    if (c >= 48 && c <= 57) return c - 48;
    if (c >= 97 && c <= 102) return c - 97 + 10;
    if (c >= 65 && c <= 70) return c - 65 + 10;
    return -1;
}

int peek_byte() {
    if (pos >= input_len) return -1;
    return int(buf[pos]);
}

bool skip_space() {
    while (true) {
        while (pos < input_len && is_space(int(buf[pos]))) pos++;
        if (pos + 1 < input_len && int(buf[pos]) == 47 && int(buf[pos + 1]) == 47) {
            pos = pos + 2;
            while (pos < input_len && int(buf[pos]) != 10) pos++;
        } else if (pos + 1 < input_len && int(buf[pos]) == 47 && int(buf[pos + 1]) == 42) {
            pos = pos + 2;
            bool closed = false;
            while (!closed && pos < input_len) {
                if (int(buf[pos]) == 42 && pos + 1 < input_len && int(buf[pos + 1]) == 47) {
                    closed = true;
                    pos = pos + 2;
                } else {
                    pos++;
                }
            }
            if (!closed) {
                parse_err = 9;
                return false;
            }
        } else {
            return true;
        }
    }
    return true;
}

bool parse_string_arena() {
    pos++;
    str_start = arena_used;
    str_raw_start = pos;
    str_raw_simple = 1;
    while (true) {
        if (pos >= input_len) {
            parse_err = 2;
            return false;
        }
        int c = int(buf[pos]);
        pos++;
        if (c == 34) {
            str_len = arena_used - str_start;
            str_raw_len = (pos - 1) - str_raw_start;
            return true;
        }
        if (c == 92) {
            str_raw_simple = 0;
            if (pos >= input_len) {
                parse_err = 2;
                return false;
            }
            int e = int(buf[pos]);
            pos++;
            int b = 0;
            if (e == 34) {
                b = 34;
            } else if (e == 92) {
                b = 92;
            } else if (e == 110) {
                b = 10;
            } else if (e == 114) {
                b = 13;
            } else if (e == 116) {
                b = 9;
            } else if (e == 48) {
                b = 0;
            } else if (e == 120) {
                if (pos + 2 > input_len) {
                    parse_err = 3;
                    return false;
                }
                int hi = hex_value(int(buf[pos]));
                int lo = hex_value(int(buf[pos + 1]));
                if (hi < 0 || lo < 0) {
                    parse_err = 3;
                    return false;
                }
                b = hi * 16 + lo;
                pos = pos + 2;
            } else {
                parse_err = 3;
                return false;
            }
            if (!arena_put(b)) {
                parse_err = 14;
                return false;
            }
        } else {
            if (c < 32) {
                parse_err = 13;
                return false;
            }
            if (!arena_put(c)) {
                parse_err = 14;
                return false;
            }
        }
    }
    return false;
}

bool parse_int_value() {
    bool neg = false;
    if (pos < input_len && int(buf[pos]) == 45) {
        neg = true;
        pos++;
    }
    int digits_start = pos;
    int limit = 7;
    if (neg) limit = 8;
    int value = 0;
    while (pos < input_len && is_digit(int(buf[pos]))) {
        int d = int(buf[pos]) - 48;
        if (neg) {
            if (value < -214748364 || (value == -214748364 && d > limit)) {
                parse_err = 4;
                return false;
            }
            value = value * 10 - d;
        } else {
            if (value > 214748364 || (value == 214748364 && d > limit)) {
                parse_err = 4;
                return false;
            }
            value = value * 10 + d;
        }
        pos++;
    }
    if (pos == digits_start) {
        parse_err = 4;
        return false;
    }
    int_scratch = value;
    return true;
}

int field_kind(int start, int len) {
    if (buf_slice_eq(start, len, "version")) return 0;
    if (buf_slice_eq(start, len, "name")) return 1;
    if (buf_slice_eq(start, len, "prefix")) return 2;
    if (buf_slice_eq(start, len, "source")) return 3;
    if (buf_slice_eq(start, len, "dependencies")) return 4;
    if (buf_slice_eq(start, len, "pkg_version")) return 5;
    if (buf_slice_eq(start, len, "url")) return 6;
    return -1;
}

bool parse_manifest() {
    pos = 0;
    parse_err = 0;
    cur_seen = 0;
    cur_version = 0;
    cur_dep_count = 0;
    cur_pkgver_start = 0;
    cur_pkgver_len = 0;
    cur_has_pkgver = 0;
    cur_url_start = 0;
    cur_url_len = 0;
    cur_has_url = 0;
    if (!skip_space()) return false;
    if (peek_byte() != 123) {
        parse_err = 1;
        return false;
    }
    pos++;
    while (true) {
        if (!skip_space()) return false;
        if (peek_byte() == 125) {
            pos++;
            break;
        }
        int fname_start = pos;
        if (pos >= input_len || !letter(peek_byte())) {
            parse_err = 12;
            return false;
        }
        while (pos < input_len && (letter(int(buf[pos])) || is_digit(int(buf[pos])))) pos++;
        int fname_len = pos - fname_start;
        int kind = field_kind(fname_start, fname_len);
        if (kind < 0) {
            parse_err = 15;
            return false;
        }
        int bit = 1;
        for (int bi = 0; bi < kind; bi++) bit = bit * 2;
        if ((cur_seen / bit) % 2 != 0) {
            parse_err = 5;
            return false;
        }
        cur_seen = cur_seen + bit;
        if (!skip_space()) return false;
        if (peek_byte() != 61) {
            parse_err = 6;
            return false;
        }
        pos++;
        if (kind == 0) {
            if (!skip_space()) return false;
            if (!parse_int_value()) return false;
            cur_version = int_scratch;
        } else if (kind == 1 || kind == 2 || kind == 3 || kind == 5 || kind == 6) {
            if (!skip_space()) return false;
            if (peek_byte() != 34) {
                parse_err = 16;
                return false;
            }
            if (!parse_string_arena()) return false;
            if (kind == 1) {
                cur_name_start = str_start;
                cur_name_len = str_len;
            } else if (kind == 2) {
                cur_prefix_start = str_start;
                cur_prefix_len = str_len;
            } else if (kind == 3) {
                cur_source_start = str_start;
                cur_source_len = str_len;
            } else if (kind == 5) {
                cur_pkgver_start = str_start;
                cur_pkgver_len = str_len;
                cur_has_pkgver = 1;
            } else {
                cur_url_start = str_start;
                cur_url_len = str_len;
                cur_has_url = 1;
            }
        } else {
            if (!skip_space()) return false;
            if (peek_byte() != 91) {
                parse_err = 17;
                return false;
            }
            pos++;
            while (true) {
                if (!skip_space()) return false;
                if (peek_byte() == 93) {
                    pos++;
                    break;
                }
                int dep_path_start = 0;
                int dep_path_len = 0;
                int dep_has_path = 0;
                int dep_range_start = 0;
                int dep_range_len = 0;
                int dep_has_range = 0;
                int dep_name_start = 0;
                int dep_name_len = 0;
                int dep_has_name = 0;
                int dep_reg_start = 0;
                int dep_reg_len = 0;
                int dep_has_reg = 0;
                int dep_kind = 0;
                int dep_obj = 1;
                int dep_name_raw_start = 0;
                int dep_name_raw_len = 0;
                int dep_name_raw_ok = 0;
                int dep_reg_raw_start = 0;
                int dep_reg_raw_len = 0;
                int dep_reg_raw_ok = 0;
                int dep_git_start = 0;
                int dep_git_len = 0;
                int dep_has_git = 0;
                int dep_rev_start = 0;
                int dep_rev_len = 0;
                int dep_has_rev = 0;
                int dep_git_raw_start = 0;
                int dep_git_raw_len = 0;
                int dep_git_raw_ok = 0;
                int dep_rev_raw_start = 0;
                int dep_rev_raw_len = 0;
                int dep_rev_raw_ok = 0;
                if (peek_byte() == 123) {
                    pos++;
                    while (true) {
                        if (!skip_space()) return false;
                        if (peek_byte() == 125) {
                            pos++;
                            break;
                        }
                        int fn_start = pos;
                        if (pos >= input_len || !letter(peek_byte())) {
                            parse_err = 12;
                            return false;
                        }
                        while (pos < input_len && (letter(int(buf[pos])) || is_digit(int(buf[pos])))) pos++;
                        int fn_len = pos - fn_start;
                        bool is_path = buf_slice_eq(fn_start, fn_len, "path");
                        bool is_range = buf_slice_eq(fn_start, fn_len, "range");
                        bool is_name = buf_slice_eq(fn_start, fn_len, "name");
                        bool is_reg = buf_slice_eq(fn_start, fn_len, "registry");
                        bool is_git = buf_slice_eq(fn_start, fn_len, "git");
                        bool is_rev = buf_slice_eq(fn_start, fn_len, "rev");
                        if (!is_path && !is_range && !is_name && !is_reg && !is_git && !is_rev) {
                            parse_err = 20;
                            return false;
                        }
                        if (is_path && dep_has_path != 0) {
                            parse_err = 5;
                            return false;
                        }
                        if (is_range && dep_has_range != 0) {
                            parse_err = 5;
                            return false;
                        }
                        if (is_name && dep_has_name != 0) {
                            parse_err = 5;
                            return false;
                        }
                        if (is_reg && dep_has_reg != 0) {
                            parse_err = 5;
                            return false;
                        }
                        if (is_git && dep_has_git != 0) {
                            parse_err = 5;
                            return false;
                        }
                        if (is_rev && dep_has_rev != 0) {
                            parse_err = 5;
                            return false;
                        }
                        if (!skip_space()) return false;
                        if (peek_byte() != 61) {
                            parse_err = 6;
                            return false;
                        }
                        pos++;
                        if (!skip_space()) return false;
                        if (peek_byte() != 34) {
                            parse_err = 16;
                            return false;
                        }
                        if (!parse_string_arena()) return false;
                        if (is_path) {
                            dep_path_start = str_start;
                            dep_path_len = str_len;
                            dep_has_path = 1;
                        } else if (is_name) {
                            dep_name_start = str_start;
                            dep_name_len = str_len;
                            dep_has_name = 1;
                            dep_name_raw_start = str_raw_start;
                            dep_name_raw_len = str_raw_len;
                            dep_name_raw_ok = str_raw_simple;
                        } else if (is_reg) {
                            dep_reg_start = str_start;
                            dep_reg_len = str_len;
                            dep_has_reg = 1;
                            dep_reg_raw_start = str_raw_start;
                            dep_reg_raw_len = str_raw_len;
                            dep_reg_raw_ok = str_raw_simple;
                        } else if (is_git) {
                            dep_git_start = str_start;
                            dep_git_len = str_len;
                            dep_has_git = 1;
                            dep_git_raw_start = str_raw_start;
                            dep_git_raw_len = str_raw_len;
                            dep_git_raw_ok = str_raw_simple;
                        } else if (is_rev) {
                            dep_rev_start = str_start;
                            dep_rev_len = str_len;
                            dep_has_rev = 1;
                            dep_rev_raw_start = str_raw_start;
                            dep_rev_raw_len = str_raw_len;
                            dep_rev_raw_ok = str_raw_simple;
                        } else {
                            dep_range_start = str_start;
                            dep_range_len = str_len;
                            dep_has_range = 1;
                        }
                        if (!skip_space()) return false;
                        if (peek_byte() != 59) {
                            parse_err = 7;
                            return false;
                        }
                        pos++;
                    }
                    if (dep_has_git != 0) {
                        if (dep_has_name != 0 || dep_has_reg != 0) {
                            parse_err = 18;
                            return false;
                        }
                        if (dep_has_rev == 0) {
                            parse_err = 22;
                            return false;
                        }
                        if (dep_has_path != 0 &&
                            !(dep_path_len == 1 && int(arena[dep_path_start]) == 46)) {
                            parse_err = 23;
                            return false;
                        }
                        dep_kind = 2;
                    } else if (dep_has_rev != 0) {
                        parse_err = 18;
                        return false;
                    }
                    if (dep_has_path != 0 && dep_has_name != 0) {
                        parse_err = 18;
                        return false;
                    }
                    if (dep_has_path == 0 && dep_has_name == 0 && dep_has_git == 0) {
                        parse_err = 18;
                        return false;
                    }
                    if (dep_has_name != 0) {
                        dep_kind = 1;
                        dep_path_start = dep_name_start;
                        dep_path_len = dep_name_len;
                    }
                } else if (peek_byte() == 34) {
                    if (!parse_string_arena()) return false;
                    dep_path_start = str_start;
                    dep_path_len = str_len;
                    dep_has_path = 1;
                    dep_obj = 0;
                } else {
                    parse_err = 18;
                    return false;
                }
                if (cur_dep_count >= max_edges) {
                    parse_err = 14;
                    return false;
                }
                cur_dep_start[cur_dep_count] = dep_path_start;
                cur_dep_len[cur_dep_count] = dep_path_len;
                cur_dep_range_start[cur_dep_count] = dep_range_start;
                cur_dep_range_len[cur_dep_count] = dep_range_len;
                cur_dep_has_range[cur_dep_count] = dep_has_range;
                cur_dep_kind[cur_dep_count] = dep_kind;
                cur_dep_obj[cur_dep_count] = dep_obj;
                cur_dep_name_start[cur_dep_count] = dep_name_start;
                cur_dep_name_len[cur_dep_count] = dep_name_len;
                cur_dep_reg_start[cur_dep_count] = dep_reg_start;
                cur_dep_reg_len[cur_dep_count] = dep_reg_len;
                cur_dep_has_reg[cur_dep_count] = dep_has_reg;
                cur_dep_name_raw_start[cur_dep_count] = dep_name_raw_start;
                cur_dep_name_raw_len[cur_dep_count] = dep_name_raw_len;
                cur_dep_name_raw_ok[cur_dep_count] = dep_name_raw_ok;
                cur_dep_reg_raw_start[cur_dep_count] = dep_reg_raw_start;
                cur_dep_reg_raw_len[cur_dep_count] = dep_reg_raw_len;
                cur_dep_reg_raw_ok[cur_dep_count] = dep_reg_raw_ok;
                cur_dep_has_path[cur_dep_count] = dep_has_path;
                cur_dep_git_start[cur_dep_count] = dep_git_start;
                cur_dep_git_len[cur_dep_count] = dep_git_len;
                cur_dep_rev_start[cur_dep_count] = dep_rev_start;
                cur_dep_rev_len[cur_dep_count] = dep_rev_len;
                cur_dep_has_git[cur_dep_count] = dep_has_git;
                cur_dep_has_rev_arr[cur_dep_count] = dep_has_rev;
                cur_dep_git_raw_start[cur_dep_count] = dep_git_raw_start;
                cur_dep_git_raw_len[cur_dep_count] = dep_git_raw_len;
                cur_dep_git_raw_ok[cur_dep_count] = dep_git_raw_ok;
                cur_dep_rev_raw_start[cur_dep_count] = dep_rev_raw_start;
                cur_dep_rev_raw_len[cur_dep_count] = dep_rev_raw_len;
                cur_dep_rev_raw_ok[cur_dep_count] = dep_rev_raw_ok;
                cur_dep_count++;
                if (!skip_space()) return false;
                int dc = peek_byte();
                if (dc == 44) {
                    pos++;
                } else if (dc == 93) {
                    pos++;
                    break;
                } else {
                    parse_err = 8;
                    return false;
                }
            }
        }
        if (!skip_space()) return false;
        if (peek_byte() != 59) {
            parse_err = 7;
            return false;
        }
        pos++;
    }
    if (!skip_space()) return false;
    if (pos != input_len) {
        parse_err = 10;
        return false;
    }
    if (cur_seen % 32 != 31) {
        parse_err = 19;
        return false;
    }
    if (cur_version != 1) {
        parse_err = 21;
        return false;
    }
    return true;
}

bool valid_name_slice(int start, int len) {
    if (len < 1 || len > 128) return false;
    for (int i = 0; i < len; i++) {
        int c = int(arena[start + i]);
        if (i == 0) {
            if (!letter(c)) return false;
        } else if (!letter(c) && !is_digit(c) && c != 45) {
            return false;
        }
    }
    return true;
}

bool valid_prefix_slice(int start, int len) {
    if (len < 1) return false;
    bool initial = true;
    for (int i = 0; i < len; i++) {
        int c = int(arena[start + i]);
        if (initial) {
            if (!letter(c)) return false;
            initial = false;
        } else if (c == 46) {
            initial = true;
        } else if (!letter(c) && !is_digit(c)) {
            return false;
        }
    }
    return !initial;
}

bool valid_path_slice(int start, int len) {
    if (len <= 0) return false;
    if (int(arena[start]) == 47) return false;
    for (int i = 0; i < len; i++) {
        if (int(arena[start + i]) == 0) return false;
    }
    return true;
}

void stack_push_comp(int cs, int cl) {
    if (cl == 0) return;
    if (cl == 1 && int(arena[cs]) == 46) return;
    if (cl == 2 && int(arena[cs]) == 46 && int(arena[cs + 1]) == 46) {
        if (stack_top > 0 && stack_kind[stack_top - 1] == 1) {
            stack_top--;
        } else {
            if (stack_top >= 256) {
                norm_err = 1;
                return;
            }
            stack_start[stack_top] = cs;
            stack_len[stack_top] = cl;
            stack_kind[stack_top] = 0;
            stack_top++;
        }
        return;
    }
    if (stack_top >= 256) {
        norm_err = 1;
        return;
    }
    stack_start[stack_top] = cs;
    stack_len[stack_top] = cl;
    stack_kind[stack_top] = 1;
    stack_top++;
}

void push_components(int start, int len) {
    int i = start;
    int end = start + len;
    while (i < end) {
        int cs = i;
        while (i < end && int(arena[i]) != 47) i++;
        stack_push_comp(cs, i - cs);
        if (i < end) i++;
    }
}

void build_norm(int base_start, int base_len, int add_start, int add_len) {
    norm_err = 0;
    stack_top = 0;
    push_components(base_start, base_len);
    push_components(add_start, add_len);
    norm_start = arena_used;
    if (stack_top == 0) {
        if (!arena_put(46)) norm_err = 1;
    } else {
        for (int t = 0; t < stack_top; t++) {
            if (t > 0 && !arena_put(47)) norm_err = 1;
            if (stack_kind[t] == 0) {
                if (!arena_put(46)) norm_err = 1;
                if (!arena_put(46)) norm_err = 1;
            } else {
                for (int k = 0; k < stack_len[t]; k++) {
                    if (!arena_put(int(arena[stack_start[t] + k]))) norm_err = 1;
                }
            }
        }
    }
    norm_len = arena_used - norm_start;
}

string resolve_path_str(string base, int start, int len) {
    string result = base;
    resolve_err = 0;
    if (len > 0 && int(arena[start]) == 47) {
        resolve_err = 1;
        return "";
    }
    int i = start;
    int end = start + len;
    while (i < end) {
        int cs = i;
        while (i < end && int(arena[i]) != 47) i++;
        int cl = i - cs;
        if (cl == 0 || (cl == 1 && int(arena[cs]) == 46)) {
            // skip "" or "." component
        } else if (cl == 2 && int(arena[cs]) == 46 && int(arena[cs + 1]) == 46) {
            result = fs::fs_join(result, "..");
            if (result.length == 0) {
                resolve_err = 2;
                return "";
            }
        } else {
            string found = "";
            bool ok = false;
            int idx = 0;
            while (!ok) {
                string entry = fs::fs_list(result, idx);
                if (entry.length == 0) break;
                if (str_eq_slice(entry, cs, cl)) {
                    found = entry;
                    ok = true;
                }
                idx++;
            }
            if (!ok) {
                resolve_err = 2;
                return "";
            }
            result = fs::fs_join(result, found);
            if (result.length == 0) {
                resolve_err = 2;
                return "";
            }
        }
        if (i < end) i++;
    }
    return result;
}

void write_stderr_int(int v) {
    if (v < 0) {
        io::write_error("-");
        v = 0 - v;
    }
    if (v == 0) {
        io::write_error(byte_str(48));
        return;
    }
    int n = 0;
    while (v > 0) {
        num_digits[n] = v % 10;
        n++;
        v = v / 10;
    }
    for (int i = n - 1; i >= 0; i--) io::write_error(byte_str(48 + num_digits[i]));
}

string pkg_dir_string(int p) {
    return resolve_path_str(".", dirkey_start[p], dirkey_len[p]);
}

string pkg_source_string(int p) {
    string d = pkg_dir_string(p);
    if (resolve_err != 0) return "";
    return resolve_path_str(d, source_start[p], source_len_arr[p]);
}

bool read_file_to_buf(string path) {
    load_err = 0;
    int h = fs::fs_open(path);
    if (h < 1) {
        load_err = 3;
        return false;
    }
    input_len = 0;
    bool ok = true;
    while (true) {
        int c = fs::fs_read_byte(h);
        if (c == -1) break;
        if (c < -1) {
            load_err = 3;
            ok = false;
            break;
        }
        if (c == 0) {
            load_err = 2;
            ok = false;
            break;
        }
        if (input_len >= max_text) {
            load_err = 1;
            ok = false;
            break;
        }
        buf[input_len] = byte(c);
        input_len++;
    }
    fs::fs_close(h);
    return ok;
}

int report_parse_error() {
    if (parse_err == 20) return error65("unknown field in package manifest dependency");
    if (parse_err == 22) return error65("git dependency requires rev");
    if (parse_err == 23) return error65("git subdir not supported");
    if (parse_err == 2) return error65("unterminated string in package manifest");
    if (parse_err == 3) return error65("invalid string escape in package manifest");
    if (parse_err == 4) return error65("invalid integer in package manifest");
    if (parse_err == 5) return error65("duplicate field in package manifest");
    if (parse_err == 6) return error65("expected '=' in package manifest");
    if (parse_err == 7) return error65("expected ';' in package manifest");
    if (parse_err == 8) return error65("expected ',' or ']' in package manifest");
    if (parse_err == 9) return error65("unterminated block comment in package manifest");
    if (parse_err == 10) return error65("unexpected input after package manifest");
    if (parse_err == 12) return error65("expected a record field name in package manifest");
    if (parse_err == 13) return error65("invalid byte in package manifest string");
    if (parse_err == 14) return error65("package manifest data too large");
    if (parse_err == 15) return error65("unknown field in package manifest");
    if (parse_err == 16) return error65("expected a string in package manifest");
    if (parse_err == 17) return error65("expected a dependency list in package manifest");
    if (parse_err == 18) return error65("expected a string dependency in package manifest");
    if (parse_err == 19) return error65("package manifest requires version, name, prefix, source and dependencies");
    if (parse_err == 21) return error65("expected a version 1 package manifest");
    return error65("invalid package manifest");
}

bool visit_pkg(int p) {
    colors[p] = 1;
    for (int e = 0; e < edge_count; e++) {
        if (edge_from[e] != p) continue;
        int t = edge_to[e];
        if (colors[t] == 1) return true;
        if (colors[t] == 0 && visit_pkg(t)) return true;
    }
    colors[p] = 2;
    return false;
}

// ---- Inline semver subset (single candidate), mirroring semver.l ----
// Versions/ranges are arena slices. Primitive ops 0..5 mirror
// '=', '!=', '>=', '<=', '>', '<'; 6 is the internal partial-'!='
// range exclusion. Conjunct ops add 6='^', 7='~'.

static int sv_cand_maj = 0;
static int sv_cand_min = 0;
static int sv_cand_pat = 0;
static int sv_cand_has_pre = 0;
static int sv_cand_pre_start = 0;
static int sv_cand_pre_len = 0;

static int sv_o_op[sv_max_conjuncts];
static int sv_o_maj[sv_max_conjuncts];
static int sv_o_min[sv_max_conjuncts];
static int sv_o_pat[sv_max_conjuncts];
static int sv_o_parts[sv_max_conjuncts];
static int sv_o_has_pre[sv_max_conjuncts];
static int sv_o_pre_start[sv_max_conjuncts];
static int sv_o_pre_len[sv_max_conjuncts];
static int sv_conj_count = 0;

static int sv_p_op[sv_max_prims];
static int sv_p_maj[sv_max_prims];
static int sv_p_min[sv_max_prims];
static int sv_p_pat[sv_max_prims];
static int sv_p_has_pre[sv_max_prims];
static int sv_p_pre_start[sv_max_prims];
static int sv_p_pre_len[sv_max_prims];
static int sv_p_hmaj[sv_max_prims];
static int sv_p_hmin[sv_max_prims];
static int sv_p_hpat[sv_max_prims];
static int sv_prim_count = 0;
static int sv_overflow = 0;

static int sv_v_maj = 0;
static int sv_v_min = 0;
static int sv_v_pat = 0;
static int sv_v_parts = 0;
static int sv_v_has_pre = 0;
static int sv_v_pre_start = 0;
static int sv_v_pre_len = 0;

bool sv_parse_version(int start, int length, bool allow_partial) {
    sv_v_maj = 0;
    sv_v_min = 0;
    sv_v_pat = 0;
    sv_v_parts = 0;
    sv_v_has_pre = 0;
    sv_v_pre_start = start;
    sv_v_pre_len = 0;
    if (length <= 0) return false;
    int end = start + length;
    for (int i = start; i < end; i++) {
        if (int(arena[i]) == 43) return false;
    }
    int pre_sep = -1;
    for (int i = start; i < end; i++) {
        if (int(arena[i]) == 45) {
            pre_sep = i;
            break;
        }
    }
    int core_end = end;
    if (pre_sep >= 0) core_end = pre_sep;
    if (core_end == start) return false;
    int maj = 0;
    int minv = 0;
    int pat = 0;
    int parts = 0;
    int pos2 = start;
    while (pos2 < core_end) {
        int comp_end = pos2;
        while (comp_end < core_end && int(arena[comp_end]) != 46) comp_end++;
        if (comp_end == pos2) return false;
        if (comp_end - pos2 > 1 && int(arena[pos2]) == 48) return false;
        int value = 0;
        for (int k = pos2; k < comp_end; k++) {
            int c = int(arena[k]);
            if (c < 48 || c > 57) return false;
            value = value * 10 + (c - 48);
            if (value > sv_max_component) return false;
        }
        parts++;
        if (parts == 1) {
            maj = value;
        } else if (parts == 2) {
            minv = value;
        } else if (parts == 3) {
            pat = value;
        } else {
            return false;
        }
        if (comp_end == core_end) {
            pos2 = core_end;
            break;
        }
        pos2 = comp_end + 1;
        if (pos2 >= core_end) return false;
    }
    if (parts < 1 || parts > 3) return false;
    if (!allow_partial && parts != 3) return false;
    if (pre_sep >= 0) {
        if (parts != 3) return false;
        int ps = pre_sep + 1;
        if (ps >= end) return false;
        sv_v_has_pre = 1;
        sv_v_pre_start = ps;
        sv_v_pre_len = end - ps;
        int tpos = ps;
        while (tpos < end) {
            int tend = tpos;
            while (tend < end && int(arena[tend]) != 46) tend++;
            if (tend == tpos) return false;
            bool numeric = true;
            for (int k = tpos; k < tend; k++) {
                int c = int(arena[k]);
                if (c >= 48 && c <= 57) {
                } else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 45) {
                    numeric = false;
                } else {
                    return false;
                }
            }
            if (numeric && tend - tpos > 1 && int(arena[tpos]) == 48) return false;
            if (tend == end) break;
            tpos = tend + 1;
            if (tpos >= end) return false;
        }
    }
    sv_v_maj = maj;
    sv_v_min = minv;
    sv_v_pat = pat;
    sv_v_parts = parts;
    return true;
}

bool sv_token_numeric(int start, int end) {
    for (int i = start; i < end; i++) {
        int c = int(arena[i]);
        if (c < 48 || c > 57) return false;
    }
    return true;
}

int sv_compare_pre(int a_start, int a_len, int b_start, int b_len) {
    int ai = a_start;
    int bi = b_start;
    int ae = a_start + a_len;
    int be = b_start + b_len;
    while (true) {
        if (ai >= ae && bi >= be) return 0;
        if (ai >= ae) return -1;
        if (bi >= be) return 1;
        int aj = ai;
        while (aj < ae && int(arena[aj]) != 46) aj++;
        int bj = bi;
        while (bj < be && int(arena[bj]) != 46) bj++;
        bool a_num = sv_token_numeric(ai, aj);
        bool b_num = sv_token_numeric(bi, bj);
        int cmp = 0;
        if (a_num && b_num) {
            int a_s = ai;
            while (a_s + 1 < aj && int(arena[a_s]) == 48) a_s++;
            int b_s = bi;
            while (b_s + 1 < bj && int(arena[b_s]) == 48) b_s++;
            int a_len2 = aj - a_s;
            int b_len2 = bj - b_s;
            if (a_len2 != b_len2) {
                cmp = -1;
                if (a_len2 > b_len2) cmp = 1;
            } else {
                for (int k = 0; k < a_len2; k++) {
                    int ca = int(arena[a_s + k]);
                    int cb = int(arena[b_s + k]);
                    if (ca != cb) {
                        cmp = -1;
                        if (ca > cb) cmp = 1;
                        break;
                    }
                }
            }
        } else if (a_num) {
            cmp = -1;
        } else if (b_num) {
            cmp = 1;
        } else {
            int a_len2 = aj - ai;
            int b_len2 = bj - bi;
            int shorter = a_len2;
            if (b_len2 < shorter) shorter = b_len2;
            for (int k = 0; k < shorter; k++) {
                int ca = int(arena[ai + k]);
                int cb = int(arena[bi + k]);
                if (ca != cb) {
                    cmp = -1;
                    if (ca > cb) cmp = 1;
                    break;
                }
            }
            if (cmp == 0 && a_len2 != b_len2) {
                cmp = -1;
                if (a_len2 > b_len2) cmp = 1;
            }
        }
        if (cmp != 0) return cmp;
        ai = aj + 1;
        bi = bj + 1;
    }
    return 0;
}

int sv_compare_cand_to(int maj, int minv, int pat, int has_pre, int pre_start, int pre_len) {
    if (sv_cand_maj != maj) {
        if (sv_cand_maj < maj) return -1;
        return 1;
    }
    if (sv_cand_min != minv) {
        if (sv_cand_min < minv) return -1;
        return 1;
    }
    if (sv_cand_pat != pat) {
        if (sv_cand_pat < pat) return -1;
        return 1;
    }
    if (sv_cand_has_pre == 0 && has_pre == 0) return 0;
    if (sv_cand_has_pre == 0) return 1;
    if (has_pre == 0) return -1;
    return sv_compare_pre(sv_cand_pre_start, sv_cand_pre_len, pre_start, pre_len);
}

void sv_push_prim(int op, int maj, int minv, int pat, int has_pre, int pre_start, int pre_len, int hmaj, int hmin, int hpat) {
    if (sv_prim_count >= sv_max_prims) {
        sv_overflow = 1;
        return;
    }
    sv_p_op[sv_prim_count] = op;
    sv_p_maj[sv_prim_count] = maj;
    sv_p_min[sv_prim_count] = minv;
    sv_p_pat[sv_prim_count] = pat;
    sv_p_has_pre[sv_prim_count] = has_pre;
    sv_p_pre_start[sv_prim_count] = pre_start;
    sv_p_pre_len[sv_prim_count] = pre_len;
    sv_p_hmaj[sv_prim_count] = hmaj;
    sv_p_hmin[sv_prim_count] = hmin;
    sv_p_hpat[sv_prim_count] = hpat;
    sv_prim_count++;
}

void sv_desugar(int op) {
    if (op == 0) {
        if (sv_v_parts == 3) {
            sv_push_prim(0, sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len, sv_v_maj, sv_v_min, sv_v_pat);
        } else if (sv_v_parts == 1) {
            sv_push_prim(2, sv_v_maj, 0, 0, 0, 0, 0, sv_v_maj, 0, 0);
            sv_push_prim(5, sv_v_maj + 1, 0, 0, 0, 0, 0, sv_v_maj + 1, 0, 0);
        } else {
            sv_push_prim(2, sv_v_maj, sv_v_min, 0, 0, 0, 0, sv_v_maj, sv_v_min, 0);
            sv_push_prim(5, sv_v_maj, sv_v_min + 1, 0, 0, 0, 0, sv_v_maj, sv_v_min + 1, 0);
        }
    } else if (op == 1) {
        if (sv_v_parts == 3) {
            sv_push_prim(1, sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len, sv_v_maj, sv_v_min, sv_v_pat);
        } else if (sv_v_parts == 1) {
            sv_push_prim(6, sv_v_maj, 0, 0, 0, 0, 0, sv_v_maj + 1, 0, 0);
        } else {
            sv_push_prim(6, sv_v_maj, sv_v_min, 0, 0, 0, 0, sv_v_maj, sv_v_min + 1, 0);
        }
    } else if (op == 2) {
        sv_push_prim(2, sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len, sv_v_maj, sv_v_min, sv_v_pat);
    } else if (op == 3) {
        if (sv_v_parts == 3) {
            sv_push_prim(3, sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len, sv_v_maj, sv_v_min, sv_v_pat);
        } else if (sv_v_parts == 1) {
            sv_push_prim(5, sv_v_maj + 1, 0, 0, 0, 0, 0, sv_v_maj + 1, 0, 0);
        } else {
            sv_push_prim(5, sv_v_maj, sv_v_min + 1, 0, 0, 0, 0, sv_v_maj, sv_v_min + 1, 0);
        }
    } else if (op == 4) {
        if (sv_v_parts == 3) {
            sv_push_prim(4, sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len, sv_v_maj, sv_v_min, sv_v_pat);
        } else if (sv_v_parts == 1) {
            sv_push_prim(2, sv_v_maj + 1, 0, 0, 0, 0, 0, sv_v_maj + 1, 0, 0);
        } else {
            sv_push_prim(2, sv_v_maj, sv_v_min + 1, 0, 0, 0, 0, sv_v_maj, sv_v_min + 1, 0);
        }
    } else if (op == 5) {
        sv_push_prim(5, sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len, sv_v_maj, sv_v_min, sv_v_pat);
    } else if (op == 6) {
        sv_push_prim(2, sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len, sv_v_maj, sv_v_min, sv_v_pat);
        int umaj = sv_v_maj;
        int umin = 0;
        int upat = 0;
        if (sv_v_parts == 1) {
            umaj = sv_v_maj + 1;
        } else if (sv_v_parts == 2) {
            if (sv_v_maj > 0) {
                umaj = sv_v_maj + 1;
            } else {
                umaj = 0;
                umin = sv_v_min + 1;
            }
        } else if (sv_v_maj > 0) {
            umaj = sv_v_maj + 1;
        } else if (sv_v_min > 0) {
            umaj = 0;
            umin = sv_v_min + 1;
        } else {
            umaj = 0;
            umin = 0;
            upat = sv_v_pat + 1;
        }
        sv_push_prim(5, umaj, umin, upat, 0, 0, 0, umaj, umin, upat);
    } else {
        sv_push_prim(2, sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len, sv_v_maj, sv_v_min, sv_v_pat);
        int umaj = sv_v_maj;
        int umin = 0;
        if (sv_v_parts == 1) {
            umaj = sv_v_maj + 1;
        } else {
            umin = sv_v_min + 1;
        }
        sv_push_prim(5, umaj, umin, 0, 0, 0, 0, umaj, umin, 0);
    }
}

bool sv_prim_ok(int p) {
    int cmp = sv_compare_cand_to(sv_p_maj[p], sv_p_min[p], sv_p_pat[p], sv_p_has_pre[p], sv_p_pre_start[p], sv_p_pre_len[p]);
    int op = sv_p_op[p];
    if (op == 0) return cmp == 0;
    if (op == 1) return cmp != 0;
    if (op == 2) return cmp >= 0;
    if (op == 3) return cmp <= 0;
    if (op == 4) return cmp > 0;
    if (op == 5) return cmp < 0;
    if (cmp < 0) return true;
    int cmp_high = sv_compare_cand_to(sv_p_hmaj[p], sv_p_hmin[p], sv_p_hpat[p], 0, 0, 0);
    return cmp_high >= 0;
}

bool sv_eligible() {
    if (sv_cand_has_pre == 0) return true;
    for (int j = 0; j < sv_conj_count; j++) {
        if (sv_o_has_pre[j] == 1 && sv_o_maj[j] == sv_cand_maj && sv_o_min[j] == sv_cand_min && sv_o_pat[j] == sv_cand_pat) {
            return true;
        }
        if (sv_o_op[j] == 0 && sv_o_parts[j] == 3) {
            int cmp = sv_compare_cand_to(sv_o_maj[j], sv_o_min[j], sv_o_pat[j], sv_o_has_pre[j], sv_o_pre_start[j], sv_o_pre_len[j]);
            if (cmp == 0) return true;
        }
    }
    return false;
}

bool sv_parse_range(int start, int length) {
    sv_conj_count = 0;
    sv_prim_count = 0;
    sv_overflow = 0;
    if (length <= 0) return false;
    int end = start + length;
    int i = start;
    while (true) {
        while (i < end && is_space(int(arena[i]))) i++;
        if (i >= end) return false;
        int conj_start = i;
        int conj_end = i;
        while (conj_end < end && int(arena[conj_end]) != 44) conj_end++;
        int ce = conj_end;
        while (ce > conj_start && is_space(int(arena[ce - 1]))) ce--;
        if (ce <= conj_start) return false;
        int p = conj_start;
        int op = 0;
        int c0 = int(arena[p]);
        if (c0 == 33) {
            if (p + 1 >= ce || int(arena[p + 1]) != 61) return false;
            op = 1;
            p = p + 2;
        } else if (c0 == 62) {
            if (p + 1 < ce && int(arena[p + 1]) == 61) {
                op = 2;
                p = p + 2;
            } else {
                op = 4;
                p = p + 1;
            }
        } else if (c0 == 60) {
            if (p + 1 < ce && int(arena[p + 1]) == 61) {
                op = 3;
                p = p + 2;
            } else {
                op = 5;
                p = p + 1;
            }
        } else if (c0 == 61) {
            op = 0;
            p = p + 1;
        } else if (c0 == 94) {
            op = 6;
            p = p + 1;
        } else if (c0 == 126) {
            op = 7;
            p = p + 1;
        } else {
            op = 0;
        }
        while (p < ce && is_space(int(arena[p]))) p++;
        if (p >= ce) return false;
        if (sv_conj_count >= sv_max_conjuncts) return false;
        if (!sv_parse_version(p, ce - p, true)) return false;
        int j = sv_conj_count;
        sv_o_op[j] = op;
        sv_o_maj[j] = sv_v_maj;
        sv_o_min[j] = sv_v_min;
        sv_o_pat[j] = sv_v_pat;
        sv_o_parts[j] = sv_v_parts;
        sv_o_has_pre[j] = sv_v_has_pre;
        sv_o_pre_start[j] = sv_v_pre_start;
        sv_o_pre_len[j] = sv_v_pre_len;
        sv_conj_count++;
        sv_desugar(op);
        if (sv_overflow != 0) return false;
        if (conj_end >= end) break;
        i = conj_end + 1;
    }
    return sv_conj_count > 0 && sv_prim_count > 0;
}

// 1 satisfies, 0 violates, -1 invalid candidate version, -2 invalid range.
int sv_eval(int ver_start, int ver_len, int range_start, int range_len) {
    if (!sv_parse_version(ver_start, ver_len, false)) return -1;
    sv_cand_maj = sv_v_maj;
    sv_cand_min = sv_v_min;
    sv_cand_pat = sv_v_pat;
    sv_cand_has_pre = sv_v_has_pre;
    sv_cand_pre_start = sv_v_pre_start;
    sv_cand_pre_len = sv_v_pre_len;
    if (!sv_parse_range(range_start, range_len)) return -2;
    for (int p = 0; p < sv_prim_count; p++) {
        if (!sv_prim_ok(p)) return 0;
    }
    if (!sv_eligible()) return 0;
    return 1;
}

int validate_ranges() {
    for (int ci = 0; ci < range_check_count; ci++) {
        int t = range_check_target[ci];
        int rs = range_check_start[ci];
        int rl = range_check_len[ci];
        if (pkgver_has[t] == 0) {
            io::write_error("lpkg: package ");
            write_stderr_slice(name_start[t], name_len[t]);
            io::write_error(" has no pkg_version for range ");
            write_stderr_slice(rs, rl);
            io::write_error("\n");
            return 65;
        }
        int ev = sv_eval(pkgver_start[t], pkgver_len[t], rs, rl);
        if (ev == -1) {
            io::write_error("lpkg: invalid pkg_version for package ");
            write_stderr_slice(name_start[t], name_len[t]);
            io::write_error(": ");
            write_stderr_slice(pkgver_start[t], pkgver_len[t]);
            io::write_error("\n");
            return 65;
        }
        if (ev == -2) {
            io::write_error("lpkg: invalid version range for package ");
            write_stderr_slice(name_start[t], name_len[t]);
            io::write_error(": ");
            write_stderr_slice(rs, rl);
            io::write_error("\n");
            return 65;
        }
        if (ev == 0) {
            int partner = -1;
            for (int cj = 0; cj < range_check_count; cj++) {
                if (cj == ci) continue;
                if (range_check_target[cj] != t) continue;
                if (slices_equal(rs, rl, range_check_start[cj], range_check_len[cj])) continue;
                partner = cj;
                break;
            }
            if (partner >= 0) {
                io::write_error("lpkg: version conflict for package ");
                write_stderr_slice(name_start[t], name_len[t]);
                io::write_error(": ranges ");
                write_stderr_slice(rs, rl);
                io::write_error(" and ");
                write_stderr_slice(range_check_start[partner], range_check_len[partner]);
                io::write_error(" (pkg_version ");
                write_stderr_slice(pkgver_start[t], pkgver_len[t]);
                io::write_error(")\n");
                return 65;
            }
            io::write_error("lpkg: package ");
            write_stderr_slice(name_start[t], name_len[t]);
            io::write_error(" version ");
            write_stderr_slice(pkgver_start[t], pkgver_len[t]);
            io::write_error(" does not satisfy range ");
            write_stderr_slice(rs, rl);
            io::write_error("\n");
            return 65;
        }
    }
    return 0;
}

// ---- String-content parser (metadata / lock / registry.lnix) ----
// Parses t_text (read via fs_read_at) with byte-index/length offsets;
// field values are host strings via strings::str_slice(t_text-made
// content, start, len) at the call sites. Escapes are consumed for
// validation but the recorded span is raw; plain field values (the
// norm for versions, hashes, file names, URLs, lock paths) slice
// identically to the decoded bytes.
bool t_slice_eq(int start, int len, string lit) {
    if (len != lit.length) return false;
    for (int i = 0; i < len; i++) {
        if (int(t_text[start + i]) != int(lit[i])) return false;
    }
    return true;
}

int t_peek_byte() {
    if (t_pos >= t_text.length) return -1;
    return int(t_text[t_pos]);
}

bool t_skip_space() {
    while (true) {
        while (t_pos < t_text.length && is_space(int(t_text[t_pos]))) t_pos++;
        if (t_pos + 1 < t_text.length && int(t_text[t_pos]) == 47 && int(t_text[t_pos + 1]) == 47) {
            t_pos = t_pos + 2;
            while (t_pos < t_text.length && int(t_text[t_pos]) != 10) t_pos++;
        } else if (t_pos + 1 < t_text.length && int(t_text[t_pos]) == 47 && int(t_text[t_pos + 1]) == 42) {
            t_pos = t_pos + 2;
            bool closed = false;
            while (!closed && t_pos < t_text.length) {
                if (int(t_text[t_pos]) == 42 && t_pos + 1 < t_text.length && int(t_text[t_pos + 1]) == 47) {
                    closed = true;
                    t_pos = t_pos + 2;
                } else {
                    t_pos++;
                }
            }
            if (!closed) {
                parse_err = 9;
                return false;
            }
        } else {
            return true;
        }
    }
    return true;
}

bool t_parse_string_raw() {
    t_pos++;
    t_str_start = t_pos;
    bool simple = true;
    while (true) {
        if (t_pos >= t_text.length) {
            parse_err = 2;
            return false;
        }
        int c = int(t_text[t_pos]);
        t_pos++;
        if (c == 34) {
            t_str_len = (t_pos - 1) - t_str_start;
            t_str_simple = 0;
            if (simple) t_str_simple = 1;
            return true;
        }
        if (c == 92) {
            simple = false;
            if (t_pos >= t_text.length) {
                parse_err = 2;
                return false;
            }
            int e = int(t_text[t_pos]);
            t_pos++;
            if (e == 34 || e == 92 || e == 110 || e == 114 || e == 116 || e == 48) {
            } else if (e == 120) {
                if (t_pos + 2 > t_text.length) {
                    parse_err = 3;
                    return false;
                }
                if (hex_value(int(t_text[t_pos])) < 0 || hex_value(int(t_text[t_pos + 1])) < 0) {
                    parse_err = 3;
                    return false;
                }
                t_pos = t_pos + 2;
            } else {
                parse_err = 3;
                return false;
            }
        } else {
            if (c < 32) {
                parse_err = 13;
                return false;
            }
        }
    }
    return false;
}

bool t_parse_int_value() {
    bool neg = false;
    if (t_pos < t_text.length && int(t_text[t_pos]) == 45) {
        neg = true;
        t_pos++;
    }
    int digits_start = t_pos;
    int limit = 7;
    if (neg) limit = 8;
    int value = 0;
    while (t_pos < t_text.length && is_digit(int(t_text[t_pos]))) {
        int d = int(t_text[t_pos]) - 48;
        if (neg) {
            if (value < -214748364 || (value == -214748364 && d > limit)) {
                parse_err = 4;
                return false;
            }
            value = value * 10 - d;
        } else {
            if (value > 214748364 || (value == 214748364 && d > limit)) {
                parse_err = 4;
                return false;
            }
            value = value * 10 + d;
        }
        t_pos++;
    }
    if (t_pos == digits_start) {
        parse_err = 4;
        return false;
    }
    t_int_scratch = value;
    return true;
}

bool t_skip_value(int depth) {
    if (depth > 8) return false;
    if (!t_skip_space()) return false;
    int c = t_peek_byte();
    if (c == 34) return t_parse_string_raw();
    if (c == 123) {
        t_pos++;
        while (true) {
            if (!t_skip_space()) return false;
            if (t_peek_byte() == 125) {
                t_pos++;
                break;
            }
            if (t_pos >= t_text.length || !letter(t_peek_byte())) return false;
            while (t_pos < t_text.length && (letter(int(t_text[t_pos])) || is_digit(int(t_text[t_pos])))) t_pos++;
            if (!t_skip_space()) return false;
            if (t_peek_byte() != 61) return false;
            t_pos++;
            if (!t_skip_value(depth + 1)) return false;
            if (!t_skip_space()) return false;
            if (t_peek_byte() != 59) return false;
            t_pos++;
        }
        return true;
    }
    if (c == 91) {
        t_pos++;
        while (true) {
            if (!t_skip_space()) return false;
            if (t_peek_byte() == 93) {
                t_pos++;
                break;
            }
            if (!t_skip_value(depth + 1)) return false;
            if (!t_skip_space()) return false;
            int d = t_peek_byte();
            if (d == 44) {
                t_pos++;
            } else if (d == 93) {
                t_pos++;
                break;
            } else {
                return false;
            }
        }
        return true;
    }
    if (c == 45 || is_digit(c)) return t_parse_int_value();
    return false;
}

bool valid_sha_str(string s, int start, int len) {
    if (len != 64) return false;
    for (int i = 0; i < len; i++) {
        if (hex_value(int(s[start + i])) < 0) return false;
    }
    return true;
}

int copy_text_slice_to_arena(string s, int start, int len) {
    int base = arena_used;
    for (int k = 0; k < len; k++) {
        if (!arena_put(int(s[start + k]))) return -1;
    }
    return base;
}

bool text_slice_eq_str(string content, int start, int len, string s) {
    if (len != s.length) return false;
    for (int i = 0; i < len; i++) {
        if (int(content[start + i]) != int(s[i])) return false;
    }
    return true;
}

bool arena_eq_text(int a_start, int a_len, string s, int start, int len) {
    if (a_len != len) return false;
    for (int k = 0; k < len; k++) {
        if (int(arena[a_start + k]) != int(s[start + k])) return false;
    }
    return true;
}

bool load_registry_url() {
    if (regurl_loaded != 0) return regurl_has != 0;
    regurl_loaded = 1;
    regurl_has = 0;
    if (fs::fs_exists("registry.lnix") != 1) return false;
    regurl_content = fs::fs_read_at("registry.lnix", 0, 65535);
    if (regurl_content.length == 0) return false;
    t_text = regurl_content;
    t_pos = 0;
    parse_err = 0;
    if (!t_skip_space()) return false;
    if (t_peek_byte() != 123) return false;
    t_pos++;
    while (true) {
        if (!t_skip_space()) return false;
        if (t_peek_byte() == 125) {
            t_pos++;
            break;
        }
        int fn_start = t_pos;
        if (t_pos >= t_text.length || !letter(t_peek_byte())) return false;
        while (t_pos < t_text.length && (letter(int(t_text[t_pos])) || is_digit(int(t_text[t_pos])))) t_pos++;
        int fn_len = t_pos - fn_start;
        if (!t_slice_eq(fn_start, fn_len, "url")) return false;
        if (regurl_has != 0) return false;
        if (!t_skip_space()) return false;
        if (t_peek_byte() != 61) return false;
        t_pos++;
        if (!t_skip_space()) return false;
        if (t_peek_byte() != 34) return false;
        if (!t_parse_string_raw()) return false;
        regurl_start = t_str_start;
        regurl_len = t_str_len;
        regurl_has = 1;
        if (!t_skip_space()) return false;
        if (t_peek_byte() != 59) return false;
        t_pos++;
    }
    if (!t_skip_space()) return false;
    if (t_pos != t_text.length) return false;
    return regurl_has != 0;
}

// Lock mode: extract per-package name, origin.path and sha256 as
// offsets into lock_content (read via fs_read_at); values are host
// strings via strings::str_slice(lock_content, start, len). Also
// captures the root name and per-package dependency edges (the target
// package name slice of each {path|git|rev; package} record) for tree.
bool load_lock() {
    if (lock_loaded != 0) return lock_has != 0;
    lock_loaded = 1;
    lock_has = 0;
    lock_count = 0;
    lock_edge_count = 0;
    lock_root_start = 0;
    lock_root_len = 0;
    if (fs::fs_exists("lpkg.lock") != 1) return false;
    lock_content = fs::fs_read_at("lpkg.lock", 0, 65535);
    if (lock_content.length == 0) return false;
    t_text = lock_content;
    t_pos = 0;
    parse_err = 0;
    if (!t_skip_space()) return false;
    if (t_peek_byte() != 123) return false;
    t_pos++;
    while (true) {
        if (!t_skip_space()) return false;
        if (t_peek_byte() == 125) {
            t_pos++;
            break;
        }
        int fn_start = t_pos;
        if (t_pos >= t_text.length || !letter(t_peek_byte())) return false;
        while (t_pos < t_text.length && (letter(int(t_text[t_pos])) || is_digit(int(t_text[t_pos])))) t_pos++;
        int fn_len = t_pos - fn_start;
        if (!t_skip_space()) return false;
        if (t_peek_byte() != 61) return false;
        t_pos++;
        if (t_slice_eq(fn_start, fn_len, "version")) {
            if (!t_skip_space()) return false;
            if (!t_parse_int_value()) return false;
        } else if (t_slice_eq(fn_start, fn_len, "root")) {
            if (!t_skip_space()) return false;
            if (t_peek_byte() != 34) return false;
            if (!t_parse_string_raw()) return false;
            lock_root_start = t_str_start;
            lock_root_len = t_str_len;
        } else if (t_slice_eq(fn_start, fn_len, "packages")) {
            if (!t_skip_space()) return false;
            if (t_peek_byte() != 91) return false;
            t_pos++;
            while (true) {
                if (!t_skip_space()) return false;
                if (t_peek_byte() == 93) {
                    t_pos++;
                    break;
                }
                if (t_peek_byte() != 123) return false;
                t_pos++;
                int pn_s = 0;
                int pn_l = 0;
                int po_s = 0;
                int po_l = 0;
                int psh_s = 0;
                int psh_l = 0;
                int pg_s = 0;
                int pg_l = 0;
                int pg_has = 0;
                int prev_s = 0;
                int prev_l = 0;
                if (lock_count >= max_lock_pkgs) return false;
                while (true) {
                    if (!t_skip_space()) return false;
                    if (t_peek_byte() == 125) {
                        t_pos++;
                        break;
                    }
                    int pf_start = t_pos;
                    if (t_pos >= t_text.length || !letter(t_peek_byte())) return false;
                    while (t_pos < t_text.length && (letter(int(t_text[t_pos])) || is_digit(int(t_text[t_pos])))) t_pos++;
                    int pf_len = t_pos - pf_start;
                    if (!t_skip_space()) return false;
                    if (t_peek_byte() != 61) return false;
                    t_pos++;
                    if (t_slice_eq(pf_start, pf_len, "origin")) {
                        if (!t_skip_space()) return false;
                        if (t_peek_byte() != 123) return false;
                        t_pos++;
                        while (true) {
                            if (!t_skip_space()) return false;
                            if (t_peek_byte() == 125) {
                                t_pos++;
                                break;
                            }
                            int of_start = t_pos;
                            if (t_pos >= t_text.length || !letter(t_peek_byte())) return false;
                            while (t_pos < t_text.length && (letter(int(t_text[t_pos])) || is_digit(int(t_text[t_pos])))) t_pos++;
                            int of_len = t_pos - of_start;
                            if (!t_skip_space()) return false;
                            if (t_peek_byte() != 61) return false;
                            t_pos++;
                            if (!t_skip_space()) return false;
                            if (t_peek_byte() != 34) return false;
                            if (!t_parse_string_raw()) return false;
                            if (t_slice_eq(of_start, of_len, "path")) {
                                po_s = t_str_start;
                                po_l = t_str_len;
                            }
                            if (t_slice_eq(of_start, of_len, "git")) {
                                pg_s = t_str_start;
                                pg_l = t_str_len;
                                pg_has = 1;
                            }
                            if (t_slice_eq(of_start, of_len, "rev")) {
                                prev_s = t_str_start;
                                prev_l = t_str_len;
                            }
                            if (!t_skip_space()) return false;
                            if (t_peek_byte() != 59) return false;
                            t_pos++;
                        }
                    } else if (t_slice_eq(pf_start, pf_len, "name") ||
                               t_slice_eq(pf_start, pf_len, "prefix") ||
                               t_slice_eq(pf_start, pf_len, "source") ||
                               t_slice_eq(pf_start, pf_len, "sha256")) {
                        if (!t_skip_space()) return false;
                        if (t_peek_byte() != 34) return false;
                        if (!t_parse_string_raw()) return false;
                        if (t_slice_eq(pf_start, pf_len, "name")) {
                            pn_s = t_str_start;
                            pn_l = t_str_len;
                        }
                        if (t_slice_eq(pf_start, pf_len, "sha256")) {
                            psh_s = t_str_start;
                            psh_l = t_str_len;
                        }
                    } else if (t_slice_eq(pf_start, pf_len, "dependencies")) {
                        if (!t_skip_space()) return false;
                        if (t_peek_byte() != 91) return false;
                        t_pos++;
                        while (true) {
                            if (!t_skip_space()) return false;
                            if (t_peek_byte() == 93) {
                                t_pos++;
                                break;
                            }
                            if (t_peek_byte() != 123) return false;
                            t_pos++;
                            int dep_pkg_s = 0;
                            int dep_pkg_l = 0;
                            int dep_has_pkg = 0;
                            while (true) {
                                if (!t_skip_space()) return false;
                                if (t_peek_byte() == 125) {
                                    t_pos++;
                                    break;
                                }
                                int df_start = t_pos;
                                if (t_pos >= t_text.length || !letter(t_peek_byte())) return false;
                                while (t_pos < t_text.length && (letter(int(t_text[t_pos])) || is_digit(int(t_text[t_pos])))) t_pos++;
                                int df_len = t_pos - df_start;
                                if (!t_skip_space()) return false;
                                if (t_peek_byte() != 61) return false;
                                t_pos++;
                                if (!t_skip_space()) return false;
                                if (t_peek_byte() == 34) {
                                    if (!t_parse_string_raw()) return false;
                                    if (t_slice_eq(df_start, df_len, "package")) {
                                        dep_pkg_s = t_str_start;
                                        dep_pkg_l = t_str_len;
                                        dep_has_pkg = 1;
                                    }
                                } else if (!t_skip_value(0)) {
                                    return false;
                                }
                                if (!t_skip_space()) return false;
                                if (t_peek_byte() != 59) return false;
                                t_pos++;
                            }
                            if (dep_has_pkg == 0) return false;
                            if (lock_edge_count >= max_edges) return false;
                            lock_edge_from[lock_edge_count] = lock_count;
                            lock_edge_pkg_start[lock_edge_count] = dep_pkg_s;
                            lock_edge_pkg_len[lock_edge_count] = dep_pkg_l;
                            lock_edge_count++;
                            if (!t_skip_space()) return false;
                            int dc2 = t_peek_byte();
                            if (dc2 == 44) {
                                t_pos++;
                            } else if (dc2 == 93) {
                                t_pos++;
                                break;
                            } else {
                                return false;
                            }
                        }
                    } else if (!t_skip_value(0)) {
                        return false;
                    }
                    if (!t_skip_space()) return false;
                    if (t_peek_byte() != 59) return false;
                    t_pos++;
                }
                lock_name_start_arr[lock_count] = pn_s;
                lock_name_len_arr[lock_count] = pn_l;
                lock_origin_start_arr[lock_count] = po_s;
                lock_origin_len_arr[lock_count] = po_l;
                lock_sha_arr_start[lock_count] = psh_s;
                lock_sha_arr_len[lock_count] = psh_l;
                lock_kind_arr[lock_count] = pg_has;
                lock_git_start_arr[lock_count] = pg_s;
                lock_git_len_arr[lock_count] = pg_l;
                lock_rev_start_arr[lock_count] = prev_s;
                lock_rev_len_arr[lock_count] = prev_l;
                lock_count++;
                if (!t_skip_space()) return false;
                int pc = t_peek_byte();
                if (pc == 44) {
                    t_pos++;
                } else if (pc == 93) {
                    t_pos++;
                    break;
                } else {
                    return false;
                }
            }
        } else if (!t_skip_value(0)) {
            return false;
        }
        if (!t_skip_space()) return false;
        if (t_peek_byte() != 59) return false;
        t_pos++;
    }
    if (!t_skip_space()) return false;
    if (t_pos != t_text.length) return false;
    lock_has = 1;
    return true;
}

// ---- tree: print lpkg.lock (mirrors Node printTree) ----
// Root name alone, then DFS pre-order in declared edge order with two
// spaces per depth: "<name> (<origin.path>)" or "<name> (git <rev>[:7])".
// A name already on the current DFS path prints "<name> (cycle)" and is
// not descended into; diamonds repeat per edge.
void write_lock_slice(int start, int len) {
    if (len <= 0) return;
    io::write_string(strings::str_slice(lock_content, start, len));
}

int lock_find_pkg(int start, int len) {
    for (int i = 0; i < lock_count; i++) {
        if (lock_name_len_arr[i] != len) continue;
        bool eq = true;
        for (int k = 0; k < len; k++) {
            if (int(lock_content[lock_name_start_arr[i] + k]) != int(lock_content[start + k])) eq = false;
        }
        if (eq) return i;
    }
    return -1;
}

int tree_unknown_dep(int e) {
    io::write_error("lpkg: unknown package dependency: ");
    io::write_error(strings::str_slice(lock_content, lock_edge_pkg_start[e], lock_edge_pkg_len[e]));
    io::write_error("\n");
    return 65;
}

int tree_visit(int pkg, int depth) {
    bool cycle = false;
    for (int p = 0; p < depth; p++) {
        if (tree_path[p] == pkg) cycle = true;
    }
    for (int i = 0; i < depth * 2; i++) io::write_string(" ");
    write_lock_slice(lock_name_start_arr[pkg], lock_name_len_arr[pkg]);
    if (cycle) {
        io::write_string(" (cycle)\n");
        return 0;
    }
    if (depth >= 256) return error65("invalid lpkg.lock");
    io::write_string(" (");
    if (lock_kind_arr[pkg] != 0) {
        io::write_string("git ");
        int rl = lock_rev_len_arr[pkg];
        if (rl > 7) rl = 7;
        write_lock_slice(lock_rev_start_arr[pkg], rl);
    } else {
        write_lock_slice(lock_origin_start_arr[pkg], lock_origin_len_arr[pkg]);
    }
    io::write_string(")\n");
    tree_path[depth] = pkg;
    for (int e = 0; e < lock_edge_count; e++) {
        if (lock_edge_from[e] != pkg) continue;
        int target = lock_find_pkg(lock_edge_pkg_start[e], lock_edge_pkg_len[e]);
        if (target < 0) return tree_unknown_dep(e);
        int st = tree_visit(target, depth + 1);
        if (st != 0) return st;
    }
    return 0;
}

int do_tree() {
    if (fs::fs_exists("lpkg.lock") != 1) return error65("no lockfile; run install first");
    if (!load_lock()) return error65("invalid lpkg.lock");
    if (lock_count == 0) return error65("invalid lpkg.lock");
    int root_idx = 0;
    if (lock_root_len > 0) {
        root_idx = lock_find_pkg(lock_root_start, lock_root_len);
        if (root_idx < 0) {
            io::write_error("lpkg: unknown root package: ");
            io::write_error(strings::str_slice(lock_content, lock_root_start, lock_root_len));
            io::write_error("\n");
            return 65;
        }
    }
    write_lock_slice(lock_name_start_arr[root_idx], lock_name_len_arr[root_idx]);
    io::write_string("\n");
    tree_path[0] = root_idx;
    for (int e = 0; e < lock_edge_count; e++) {
        if (lock_edge_from[e] != root_idx) continue;
        int target = lock_find_pkg(lock_edge_pkg_start[e], lock_edge_pkg_len[e]);
        if (target < 0) return tree_unknown_dep(e);
        int st = tree_visit(target, 1);
        if (st != 0) return st;
    }
    return 0;
}

bool parse_metadata() {
    meta_content = fs::fs_read_at(".lpkg/meta.tmp", 0, 65535);
    if (meta_content.length == 0) return false;
    t_text = meta_content;
    t_pos = 0;
    parse_err = 0;
    meta_count = 0;
    if (!t_skip_space()) return false;
    if (t_peek_byte() != 91) return false;
    t_pos++;
    while (true) {
        if (!t_skip_space()) return false;
        if (t_peek_byte() == 93) {
            t_pos++;
            break;
        }
        if (t_peek_byte() != 123) return false;
        t_pos++;
        int vs = 0;
        int vl = 0;
        int ss = 0;
        int sl = 0;
        int fs2 = 0;
        int fl = 0;
        int has_v = 0;
        int has_s = 0;
        int has_f = 0;
        while (true) {
            if (!t_skip_space()) return false;
            if (t_peek_byte() == 125) {
                t_pos++;
                break;
            }
            int fn_start = t_pos;
            if (t_pos >= t_text.length || !letter(t_peek_byte())) return false;
            while (t_pos < t_text.length && (letter(int(t_text[t_pos])) || is_digit(int(t_text[t_pos])))) t_pos++;
            int fn_len = t_pos - fn_start;
            bool is_v = t_slice_eq(fn_start, fn_len, "version");
            bool is_s = t_slice_eq(fn_start, fn_len, "sha256");
            bool is_f = t_slice_eq(fn_start, fn_len, "file");
            if (!is_v && !is_s && !is_f) return false;
            if (is_v && has_v != 0) return false;
            if (is_s && has_s != 0) return false;
            if (is_f && has_f != 0) return false;
            if (!t_skip_space()) return false;
            if (t_peek_byte() != 61) return false;
            t_pos++;
            if (!t_skip_space()) return false;
            if (t_peek_byte() != 34) return false;
            if (!t_parse_string_raw()) return false;
            if (is_v) {
                vs = t_str_start;
                vl = t_str_len;
                has_v = 1;
            } else if (is_s) {
                ss = t_str_start;
                sl = t_str_len;
                has_s = 1;
            } else {
                fs2 = t_str_start;
                fl = t_str_len;
                has_f = 1;
            }
            if (!t_skip_space()) return false;
            if (t_peek_byte() != 59) return false;
            t_pos++;
        }
        if (has_v == 0 || has_s == 0 || has_f == 0) return false;
        if (meta_count >= max_meta) return false;
        meta_ver_start[meta_count] = vs;
        meta_ver_len[meta_count] = vl;
        meta_sha_start[meta_count] = ss;
        meta_sha_len[meta_count] = sl;
        meta_file_start[meta_count] = fs2;
        meta_file_len[meta_count] = fl;
        meta_count++;
        if (!t_skip_space()) return false;
        int dc = t_peek_byte();
        if (dc == 44) {
            t_pos++;
        } else if (dc == 93) {
            t_pos++;
            break;
        } else {
            return false;
        }
    }
    if (!t_skip_space()) return false;
    if (t_pos != t_text.length) return false;
    return meta_count > 0;
}

int ver_cmp_slice(int a_s, int a_l, int b_s, int b_l) {
    if (!sv_parse_version(a_s, a_l, false)) return 0;
    int a_maj = sv_v_maj;
    int a_min = sv_v_min;
    int a_pat = sv_v_pat;
    int a_has_pre = sv_v_has_pre;
    int a_pre_s = sv_v_pre_start;
    int a_pre_l = sv_v_pre_len;
    if (!sv_parse_version(b_s, b_l, false)) return 0;
    sv_cand_maj = a_maj;
    sv_cand_min = a_min;
    sv_cand_pat = a_pat;
    sv_cand_has_pre = a_has_pre;
    sv_cand_pre_start = a_pre_s;
    sv_cand_pre_len = a_pre_l;
    return sv_compare_cand_to(sv_v_maj, sv_v_min, sv_v_pat, sv_v_has_pre, sv_v_pre_start, sv_v_pre_len);
}

string global_cache_ensure() {
    string v = env::env_getenv("L_CACHE_DIR");
    if (v.length > 0) {
        fs::fs_mkdir(v);
        return v;
    }
    string x = env::env_getenv("XDG_CACHE_HOME");
    if (x.length > 0) {
        string r = fs::fs_join(x, "lpkg");
        fs::fs_mkdir(r);
        return r;
    }
    string h = env::env_getenv("HOME");
    string c = fs::fs_join(h, ".cache");
    fs::fs_mkdir(c);
    string r2 = fs::fs_join(c, "lpkg");
    fs::fs_mkdir(r2);
    return r2;
}

void ensure_lpkg_cache() {
    fs::fs_mkdir(".lpkg");
    fs::fs_mkdir(fs::fs_join(".lpkg", "cache"));
}

bool copy_tree(string src, string dst) {
    fs::fs_mkdir(dst);
    int idx = 0;
    while (true) {
        string entry = fs::fs_list(src, idx);
        if (entry.length == 0) break;
        idx++;
        string child_src = fs::fs_join(src, entry);
        string child_dst = fs::fs_join(dst, entry);
        if (child_src.length == 0 || child_dst.length == 0) return false;
        if (fs::fs_is_dir(child_src) == 1) {
            if (!copy_tree(child_src, child_dst)) return false;
        } else {
            int hs = fs::fs_open(child_src);
            if (hs < 1) return false;
            int hd = fs::fs_open_write(child_dst);
            if (hd < 1) {
                fs::fs_close(hs);
                return false;
            }
            bool ok = true;
            while (true) {
                int c = fs::fs_read_byte(hs);
                if (c == -1) break;
                if (c < -1) {
                    ok = false;
                    break;
                }
                if (fs::fs_write_string(hd, byte_str(c)) != 0) {
                    ok = false;
                    break;
                }
            }
            fs::fs_close(hs);
            if (fs::fs_close(hd) != 0) ok = false;
            if (!ok) return false;
        }
    }
    return true;
}

bool ent_name_valid() {
    if (ent_len <= 0) return false;
    if (int(ent_name[0]) == 47) return false;
    for (int i = 0; i < ent_len; i++) {
        int c = int(ent_name[i]);
        if (c == 92 || c == 0) return false;
    }
    int cs = 0;
    while (true) {
        int ce = cs;
        while (ce < ent_len && int(ent_name[ce]) != 47) ce++;
        int cl = ce - cs;
        if (cl == 0) return false;
        if (cl == 1 && int(ent_name[cs]) == 46) return false;
        if (cl == 2 && int(ent_name[cs]) == 46 && int(ent_name[cs + 1]) == 46) return false;
        if (ce >= ent_len) break;
        cs = ce + 1;
    }
    return true;
}

int report_unsafe_entry() {
    io::write_error("lpkg: unsafe archive entry: ");
    for (int i = 0; i < ent_len; i++) io::write_error(byte_str(int(ent_name[i])));
    io::write_error("\n");
    return 65;
}

int report_duplicate_entry() {
    io::write_error("lpkg: duplicate archive entry: ");
    for (int i = 0; i < ent_len; i++) io::write_error(byte_str(int(ent_name[i])));
    io::write_error("\n");
    return 65;
}

int report_escapes_entry() {
    io::write_error("lpkg: archive entry escapes destination: ");
    for (int i = 0; i < ent_len; i++) io::write_error(byte_str(int(ent_name[i])));
    io::write_error("\n");
    return 65;
}

int read_u16le(int h) {
    int lo = fs::fs_read_byte(h);
    if (lo < 0) return -1;
    bundle_off++;
    int hi = fs::fs_read_byte(h);
    if (hi < 0) return -1;
    bundle_off++;
    return lo + hi * 256;
}

int read_u32le(int h) {
    int b0 = fs::fs_read_byte(h);
    if (b0 < 0) return -1;
    bundle_off++;
    int b1 = fs::fs_read_byte(h);
    if (b1 < 0) return -1;
    bundle_off++;
    int b2 = fs::fs_read_byte(h);
    if (b2 < 0) return -1;
    bundle_off++;
    int b3 = fs::fs_read_byte(h);
    if (b3 < 0) return -1;
    bundle_off++;
    if (b3 > 0) return 1073741824;
    return b0 + b1 * 256 + b2 * 65536;
}

int bundle_pass1(string path) {
    int h = fs::fs_open(path);
    if (h < 1) return error65("cannot read bundle");
    bundle_off = 0;
    ent_count_rec = 0;
    int total = 0;
    int count = 0;
    while (true) {
        int nl = read_u16le(h);
        if (nl < 0) {
            fs::fs_close(h);
            return error65("truncated bundle");
        }
        if (nl == 0) break;
        if (nl > max_bundle_name) {
            fs::fs_close(h);
            return error65("bundle entry name too long");
        }
        int name_off = bundle_off;
        ent_len = nl;
        for (int i = 0; i < nl; i++) {
            int c = fs::fs_read_byte(h);
            if (c < 0) {
                fs::fs_close(h);
                return error65("truncated bundle");
            }
            bundle_off++;
            ent_name[i] = byte(c);
        }
        if (!ent_name_valid()) {
            fs::fs_close(h);
            return report_unsafe_entry();
        }
        for (int j = 0; j < count; j++) {
            string prev_str = fs::fs_read_at(path, ent_off_arr[j], ent_off_len_arr[j]);
            if (prev_str.length != nl) continue;
            bool same = true;
            for (int i = 0; i < nl; i++) {
                if (int(prev_str[i]) != int(ent_name[i])) {
                    same = false;
                    break;
                }
            }
            if (same) {
                fs::fs_close(h);
                return report_duplicate_entry();
            }
        }
        int cl = read_u32le(h);
        if (cl < 0) {
            fs::fs_close(h);
            return error65("truncated bundle");
        }
        total = total + cl;
        if (total > max_bundle_total || total < 0) {
            fs::fs_close(h);
            return error65("bundle too large");
        }
        count++;
        if (count > max_bundle_entries) {
            fs::fs_close(h);
            return error65("bundle has too many entries");
        }
        ent_off_arr[count - 1] = name_off;
        ent_off_len_arr[count - 1] = nl;
        ent_count_rec = count;
        for (int i = 0; i < cl; i++) {
            int c = fs::fs_read_byte(h);
            if (c < 0) {
                fs::fs_close(h);
                return error65("truncated bundle");
            }
            bundle_off++;
        }
    }
    int extra = fs::fs_read_byte(h);
    if (extra != -1) {
        fs::fs_close(h);
        return error65("trailing data after archive end");
    }
    fs::fs_close(h);
    return 0;
}

int bundle_pass2(string path, string dest) {
    int h = fs::fs_open(path);
    if (h < 1) return error65("cannot read bundle");
    string dest_real = fs::fs_realpath(dest);
    int ent_idx = 0;
    while (true) {
        int nl = read_u16le(h);
        if (nl < 0) {
            fs::fs_close(h);
            return error65("truncated bundle");
        }
        if (nl == 0) break;
        if (nl > max_bundle_name) {
            fs::fs_close(h);
            return error65("bundle entry name too long");
        }
        ent_len = nl;
        for (int i = 0; i < nl; i++) {
            int c = fs::fs_read_byte(h);
            if (c < 0) {
                fs::fs_close(h);
                return error65("truncated bundle");
            }
            ent_name[i] = byte(c);
        }
        int cl = read_u32le(h);
        if (cl < 0) {
            fs::fs_close(h);
            return error65("truncated bundle");
        }
        if (!ent_name_valid()) {
            fs::fs_close(h);
            return report_unsafe_entry();
        }
        string name_str = "";
        if (ent_idx < ent_count_rec) {
            name_str = fs::fs_read_at(path, ent_off_arr[ent_idx], ent_off_len_arr[ent_idx]);
        }
        ent_idx++;
        if (name_str.length == 0 || name_str.length != nl) {
            fs::fs_close(h);
            return report_unsafe_entry();
        }
        string dirpath = dest;
        bool bad = false;
        int ci = 0;
        while (ci < name_str.length) {
            int ce = ci;
            while (ce < name_str.length && int(name_str[ce]) != 47) ce++;
            if (ce < name_str.length) {
                string chunk = strings::str_slice(name_str, ci, ce - ci);
                if (chunk.length == 0) {
                    bad = true;
                    break;
                }
                dirpath = fs::fs_join(dirpath, chunk);
                if (dirpath.length == 0) {
                    bad = true;
                    break;
                }
                fs::fs_mkdir(dirpath);
            }
            ci = ce + 1;
        }
        if (bad) {
            fs::fs_close(h);
            return report_unsafe_entry();
        }
        string parent_real = fs::fs_realpath(dirpath);
        if (dest_real.length == 0 || parent_real.length == 0
                || !str_inside_str(dest_real, parent_real)) {
            fs::fs_close(h);
            return report_escapes_entry();
        }
        string outpath = fs::fs_join(dest, name_str);
        if (outpath.length == 0) {
            fs::fs_close(h);
            return report_unsafe_entry();
        }
        int ho = fs::fs_open_write(outpath);
        if (ho < 1) {
            fs::fs_close(h);
            io::write_error("lpkg: cannot write extracted file: ");
            io::write_error(outpath);
            io::write_error("\n");
            return 65;
        }
        bool ok = true;
        for (int i = 0; i < cl; i++) {
            int c = fs::fs_read_byte(h);
            if (c < 0) {
                ok = false;
                break;
            }
            if (fs::fs_write_string(ho, byte_str(c)) != 0) {
                ok = false;
                break;
            }
        }
        if (fs::fs_close(ho) != 0) ok = false;
        if (!ok) {
            fs::fs_close(h);
            return error65("truncated bundle");
        }
    }
    fs::fs_close(h);
    return 0;
}

int bundle_extract_all(string path, string dest, string expected_sha, int name_s, int name_l) {
    int st = bundle_pass1(path);
    if (st != 0) return st;
    string hv2 = hash::hash_file(path);
    if (hv2.length == 0 || hv2 != expected_sha) {
        io::write_error("lpkg: sha256 mismatch for ");
        write_stderr_slice(name_s, name_l);
        io::write_error("\n");
        return 65;
    }
    return bundle_pass2(path, dest);
}

string git_cache_key(string url, string rev) {
    int h = hash::hash_new();
    if (h < 1) return "";
    if (hash::hash_update(h, url) != 0) {
        hash::hash_final(h);
        return "";
    }
    if (hash::hash_update(h, "\0") != 0) {
        hash::hash_final(h);
        return "";
    }
    if (hash::hash_update(h, rev) != 0) {
        hash::hash_final(h);
        return "";
    }
    return hash::hash_final(h);
}

bool valid_rev_str(string rev) {
    if (rev.length != 40) return false;
    for (int i = 0; i < rev.length; i++) {
        int c = int(rev[i]);
        if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
    }
    return true;
}

int resolve_git_dep(int git_s, int git_l, int git_raw_s, int git_raw_l, int git_raw_ok,
                    int rev_s, int rev_l, int rev_raw_s, int rev_raw_l, int rev_raw_ok) {
    string url_str = "";
    if (git_raw_ok != 0) {
        url_str = strings::str_slice(cur_manifest_content, git_raw_s, git_raw_l);
    }
    if (url_str.length == 0) {
        io::write_error("lpkg: cannot resolve git url: ");
        write_stderr_slice(git_s, git_l);
        io::write_error("\n");
        return 65;
    }
    string rev_str = "";
    if (rev_raw_ok != 0) {
        rev_str = strings::str_slice(cur_manifest_content, rev_raw_s, rev_raw_l);
    }
    if (!valid_rev_str(rev_str)) {
        io::write_error("lpkg: invalid git rev: ");
        write_stderr_slice(rev_s, rev_l);
        io::write_error("\n");
        return 65;
    }
    string key_str = git_cache_key(url_str, rev_str);
    if (key_str.length != 64) return error65("hash failure");
    reg_sel_sha_str = key_str;
    string gc = global_cache_ensure();
    string gpath = "";
    if (gc.length > 0) gpath = fs::fs_join(gc, key_str);
    string lpath = fs::fs_join(".lpkg/cache", key_str);
    if (lpath.length > 0 && fs::fs_is_dir(lpath) == 1) {
        reg_dest_str = lpath;
        return 0;
    }
    if (gpath.length > 0 && fs::fs_is_dir(gpath) == 1) {
        ensure_lpkg_cache();
        if (!copy_tree(gpath, lpath)) return error65("cannot copy cached package");
        reg_dest_str = lpath;
        return 0;
    }
    if (offline_flag != 0) {
        int err_s = git_s;
        int err_l = git_l;
        bool err_use_lock = false;
        bool found = false;
        if (load_lock()) {
            for (int i = 0; i < lock_count; i++) {
                if (lock_kind_arr[i] == 0) continue;
                string lock_git = strings::str_slice(lock_content, lock_git_start_arr[i], lock_git_len_arr[i]);
                string lock_rev = strings::str_slice(lock_content, lock_rev_start_arr[i], lock_rev_len_arr[i]);
                if (!text_slice_eq_str(lock_content, lock_git_start_arr[i], lock_git_len_arr[i], url_str)) continue;
                if (!text_slice_eq_str(lock_content, lock_rev_start_arr[i], lock_rev_len_arr[i], rev_str)) continue;
                string lock_key = git_cache_key(lock_git, lock_rev);
                if (lock_key != key_str) continue;
                err_s = lock_name_start_arr[i];
                err_l = lock_name_len_arr[i];
                err_use_lock = true;
                found = true;
                string lgpath = "";
                if (gc.length > 0 && lock_key.length > 0) lgpath = fs::fs_join(gc, lock_key);
                if (lgpath.length > 0 && fs::fs_is_dir(lgpath) == 1) {
                    ensure_lpkg_cache();
                    if (!copy_tree(lgpath, lpath)) return error65("cannot copy cached package");
                    reg_dest_str = lpath;
                    return 0;
                }
                break;
            }
        }
        io::write_error("lpkg: package not cached (offline): ");
        if (err_use_lock) {
            write_stderr_slice(err_s, err_l);
        } else {
            io::write_error(url_str);
        }
        io::write_error("\n");
        return 65;
    }
    if (gpath.length == 0 || lpath.length == 0) {
        io::write_error("lpkg: cannot install cache entry: ");
        io::write_error(key_str);
        io::write_error("\n");
        return 65;
    }
    string bare_dir = fs::fs_join(gc, ".bare-tmp");
    string tmp_extract = fs::fs_join(gc, ".tmp-extract");
    if (bare_dir.length == 0 || tmp_extract.length == 0) {
        io::write_error("lpkg: cannot install cache entry: ");
        io::write_error(key_str);
        io::write_error("\n");
        return 65;
    }
    if (git::git_fetch(url_str, rev_str, bare_dir) != 0) {
        io::write_error("lpkg: git fetch failed for ");
        io::write_error(url_str);
        io::write_error("\n");
        return 65;
    }
    if (git::git_verify(bare_dir, rev_str) != 1) {
        io::write_error("lpkg: git fetch failed for ");
        io::write_error(url_str);
        io::write_error("\n");
        return 65;
    }
    if (git::git_materialize(bare_dir, rev_str, tmp_extract) != 0) {
        io::write_error("lpkg: git materialize failed for ");
        io::write_error(url_str);
        io::write_error("\n");
        return 65;
    }
    if (fs::fs_is_dir(gpath) != 1) {
        if (fs::fs_rename(tmp_extract, gpath) != 0) {
            io::write_error("lpkg: cannot install cache entry: ");
            io::write_error(key_str);
            io::write_error("\n");
            return 65;
        }
    }
    ensure_lpkg_cache();
    if (!copy_tree(gpath, lpath)) return error65("cannot copy cached package");
    reg_dest_str = lpath;
    return 0;
}

int resolve_registry_dep(int name_s, int name_l, int name_raw_s, int name_raw_l, int name_raw_ok,
                         int range_s, int range_l, int has_range,
                         int reg_raw_s, int reg_raw_l, int reg_raw_ok, int has_reg) {
    string name_str = "";
    if (name_raw_ok != 0) {
        name_str = strings::str_slice(cur_manifest_content, name_raw_s, name_raw_l);
    }
    if (name_str.length == 0) {
        io::write_error("lpkg: cannot resolve registry package name: ");
        write_stderr_slice(name_s, name_l);
        io::write_error("\n");
        return 65;
    }
    string base_str = "";
    if (has_reg != 0) {
        if (reg_raw_ok != 0) {
            base_str = strings::str_slice(cur_manifest_content, reg_raw_s, reg_raw_l);
        }
    } else {
        if (!load_registry_url()) {
            io::write_error("lpkg: no registry configured for ");
            write_stderr_slice(name_s, name_l);
            io::write_error("\n");
            return 65;
        }
        base_str = strings::str_slice(regurl_content, regurl_start, regurl_len);
    }
    if (base_str.length == 0) {
        io::write_error("lpkg: cannot resolve registry url for ");
        write_stderr_slice(name_s, name_l);
        io::write_error("\n");
        return 65;
    }
    if (offline_flag != 0) {
        if (!load_lock()) {
            io::write_error("lpkg: package not cached (offline): ");
            write_stderr_slice(name_s, name_l);
            io::write_error("\n");
            return 65;
        }
        int found_s = 0;
        int found_l = 0;
        bool found = false;
        for (int i = 0; i < lock_count; i++) {
            if (!arena_eq_text(name_s, name_l, lock_content, lock_name_start_arr[i], lock_name_len_arr[i])) continue;
            int os = lock_origin_start_arr[i];
            int ol = lock_origin_len_arr[i];
            int last = -1;
            for (int k = 0; k < ol; k++) {
                if (int(lock_content[os + k]) == 47) last = os + k;
            }
            if (last >= 0 && last + 1 < os + ol) {
                found_s = last + 1;
                found_l = os + ol - (last + 1);
                found = true;
            } else if (lock_sha_arr_len[i] > 0) {
                found_s = lock_sha_arr_start[i];
                found_l = lock_sha_arr_len[i];
                found = true;
            }
            break;
        }
        if (!found) {
            io::write_error("lpkg: package not cached (offline): ");
            write_stderr_slice(name_s, name_l);
            io::write_error("\n");
            return 65;
        }
        reg_sel_sha_str = strings::str_slice(lock_content, found_s, found_l);
        string s_str = reg_sel_sha_str;
        string lpath = "";
        if (s_str.length > 0) lpath = fs::fs_join(".lpkg/cache", s_str);
        if (lpath.length == 0 || fs::fs_is_dir(lpath) != 1) {
            string gc = global_cache_ensure();
            string gpath = "";
            if (s_str.length > 0) {
                gpath = fs::fs_join(gc, s_str);
            }
            if (gpath.length > 0 && fs::fs_is_dir(gpath) == 1) {
                string l2 = fs::fs_join(".lpkg/cache", s_str);
                ensure_lpkg_cache();
                if (!copy_tree(gpath, l2)) return error65("cannot copy cached package");
                lpath = l2;
            }
        }
        if (lpath.length == 0 || fs::fs_is_dir(lpath) != 1) {
            io::write_error("lpkg: package not cached (offline): ");
            write_stderr_slice(name_s, name_l);
            io::write_error("\n");
            return 65;
        }
        reg_dest_str = lpath;
        return 0;
    }
    fs::fs_mkdir(".lpkg");
    string meta_url = fs::fs_join(base_str, name_str);
    int code = http::http_get_file(meta_url, ".lpkg/meta.tmp");
    if (code != 0) {
        io::write_error("lpkg: registry metadata fetch failed for ");
        write_stderr_slice(name_s, name_l);
        io::write_error(" (");
        write_stderr_int(code);
        io::write_error(")\n");
        return 65;
    }
    if (!parse_metadata()) {
        io::write_error("lpkg: invalid registry metadata for ");
        write_stderr_slice(name_s, name_l);
        io::write_error("\n");
        return 65;
    }
    for (int i = 0; i < meta_count; i++) {
        if (!valid_sha_str(meta_content, meta_sha_start[i], meta_sha_len[i])) {
            io::write_error("lpkg: invalid sha256 in registry metadata for ");
            write_stderr_slice(name_s, name_l);
            io::write_error("\n");
            return 65;
        }
    }
    int rs = range_s;
    int rl = range_l;
    if (has_range == 0) {
        if (def_range_made == 0) {
            string dr = ">=0.0.0";
            def_range_start = arena_used;
            for (int k = 0; k < dr.length; k++) {
                if (!arena_put(int(dr[k]))) return error65("package data too large");
            }
            def_range_len = arena_used - def_range_start;
            def_range_made = 1;
        }
        rs = def_range_start;
        rl = def_range_len;
    }
    int best = -1;
    int best_ver_s = 0;
    int best_ver_l = 0;
    for (int i = 0; i < meta_count; i++) {
        int ver_s = copy_text_slice_to_arena(meta_content, meta_ver_start[i], meta_ver_len[i]);
        if (ver_s < 0) return error65("package data too large");
        int ev = sv_eval(ver_s, meta_ver_len[i], rs, rl);
        if (ev == -2) {
            io::write_error("lpkg: invalid version range for package ");
            write_stderr_slice(name_s, name_l);
            io::write_error(": ");
            write_stderr_slice(rs, rl);
            io::write_error("\n");
            return 65;
        }
        if (ev == 1) {
            if (best < 0) {
                best = i;
                best_ver_s = ver_s;
                best_ver_l = meta_ver_len[i];
            } else if (ver_cmp_slice(ver_s, meta_ver_len[i], best_ver_s, best_ver_l) > 0) {
                best = i;
                best_ver_s = ver_s;
                best_ver_l = meta_ver_len[i];
            }
        }
    }
    if (best < 0) {
        io::write_error("lpkg: no version of ");
        write_stderr_slice(name_s, name_l);
        io::write_error(" satisfies range ");
        write_stderr_slice(rs, rl);
        io::write_error("\n");
        return 65;
    }
    reg_sel_sha_str = strings::str_slice(meta_content, meta_sha_start[best], meta_sha_len[best]);
    int file_s = meta_file_start[best];
    int file_l = meta_file_len[best];
    string s_str = reg_sel_sha_str;
    string lpath = "";
    if (s_str.length > 0) {
        lpath = fs::fs_join(".lpkg/cache", s_str);
    }
    if (lpath.length > 0 && fs::fs_is_dir(lpath) == 1) {
        reg_dest_str = lpath;
        return 0;
    }
    string gc = global_cache_ensure();
    string gpath = "";
    if (s_str.length > 0) {
        gpath = fs::fs_join(gc, s_str);
    }
    if (gpath.length > 0 && fs::fs_is_dir(gpath) == 1) {
        if (lpath.length == 0) lpath = fs::fs_join(".lpkg/cache", s_str);
        ensure_lpkg_cache();
        if (!copy_tree(gpath, lpath)) return error65("cannot copy cached package");
        reg_dest_str = lpath;
        return 0;
    }
    ensure_lpkg_cache();
    string file_str = strings::str_slice(meta_content, file_s, file_l);
    if (file_str.length == 0) {
        io::write_error("lpkg: cannot resolve bundle file for ");
        write_stderr_slice(name_s, name_l);
        io::write_error("\n");
        return 65;
    }
    string bundle_url = fs::fs_join(fs::fs_join(base_str, name_str), file_str);
    string bundle_path = ".lpkg/cache/.tmp-bundle";
    code = http::http_get_file(bundle_url, bundle_path);
    if (code != 0) {
        io::write_error("lpkg: download failed for ");
        write_stderr_slice(name_s, name_l);
        io::write_error(" (");
        write_stderr_int(code);
        io::write_error(")\n");
        return 65;
    }
    string hv = hash::hash_file(bundle_path);
    if (hv.length == 0 || hv != reg_sel_sha_str) {
        io::write_error("lpkg: sha256 mismatch for ");
        write_stderr_slice(name_s, name_l);
        io::write_error("\n");
        return 65;
    }
    s_str = hv;
    lpath = fs::fs_join(".lpkg/cache", s_str);
    gpath = fs::fs_join(gc, s_str);
    string tmpdir = "";
    if (gc.length > 0) tmpdir = fs::fs_join(gc, ".tmp-extract");
    if (tmpdir.length == 0 || gpath.length == 0) {
        io::write_error("lpkg: cannot install cache entry: ");
        io::write_error(s_str);
        io::write_error("\n");
        return 65;
    }
    fs::fs_mkdir(tmpdir);
    int ex = bundle_extract_all(bundle_path, tmpdir, s_str, name_s, name_l);
    if (ex != 0) return ex;
    if (fs::fs_is_dir(gpath) == 1) {
        io::write_error("lpkg: cannot install cache entry: ");
        io::write_error(s_str);
        io::write_error("\n");
        return 65;
    }
    if (fs::fs_rename(tmpdir, gpath) != 0) {
        io::write_error("lpkg: cannot install cache entry: ");
        io::write_error(s_str);
        io::write_error("\n");
        return 65;
    }
    ensure_lpkg_cache();
    if (!copy_tree(gpath, lpath)) return error65("cannot copy cached package");
    reg_dest_str = lpath;
    return 0;
}

int resolve_all() {
    arena_used = 0;
    pkg_count = 1;
    edge_count = 0;
    range_check_count = 0;
    int root_start = arena_used;
    arena_put(46);
    dirkey_start[0] = root_start;
    dirkey_len[0] = 1;
    origin_start[0] = root_start;
    origin_len[0] = 1;
    name_len[0] = 0;
    prefix_len[0] = 0;
    source_len_arr[0] = 0;
    source_norm_len[0] = 0;
    sha_len[0] = 0;
    sha_start[0] = 0;
    pkgver_len[0] = 0;
    pkgver_has[0] = 0;
    pkg_git_has[0] = 0;
    pkg_git_len[0] = 0;
    pkg_rev_len[0] = 0;
    string root_canon = fs::fs_realpath(".");
    if (root_canon.length == 0) return error65("cannot resolve current directory");
    pkg_canon_start[0] = arena_used;
    for (int k = 0; k < root_canon.length; k++) {
        if (!arena_put(int(root_canon[k]))) return error65("package data too large");
    }
    pkg_canon_len[0] = arena_used - pkg_canon_start[0];
    int q = 0;
    while (q < pkg_count) {
        string cur_dir_str = pkg_dir_string(q);
        if (resolve_err != 0) return error65("invalid package directory");
        string manifest_path = fs::fs_join(cur_dir_str, "lpkg.l");
        if (fs::fs_exists(manifest_path) != 1) {
            io::write_error("lpkg: missing package manifest: ");
            io::write_error(manifest_path);
            io::write_error("\n");
            return 65;
        }
        if (!read_file_to_buf(manifest_path)) {
            if (load_err == 1) return error65("package manifest too large");
            if (load_err == 2) return error65("unexpected NUL byte in package manifest");
            io::write_error("lpkg: cannot read package manifest: ");
            io::write_error(manifest_path);
            io::write_error("\n");
            return 65;
        }
        cur_manifest_content = fs::fs_read_at(manifest_path, 0, 65535);
        if (!parse_manifest()) return report_parse_error();
        if (!valid_name_slice(cur_name_start, cur_name_len)) {
            io::write_error("lpkg: invalid package name: ");
            write_stderr_slice(cur_name_start, cur_name_len);
            io::write_error("\n");
            return 65;
        }
        if (!valid_prefix_slice(cur_prefix_start, cur_prefix_len)) {
            io::write_error("lpkg: invalid module prefix: ");
            write_stderr_slice(cur_prefix_start, cur_prefix_len);
            io::write_error("\n");
            return 65;
        }
        if (!valid_path_slice(cur_source_start, cur_source_len)) {
            io::write_error("lpkg: invalid source path: ");
            write_stderr_slice(cur_source_start, cur_source_len);
            io::write_error("\n");
            return 65;
        }
        name_start[q] = cur_name_start;
        name_len[q] = cur_name_len;
        prefix_start[q] = cur_prefix_start;
        prefix_len[q] = cur_prefix_len;
        source_start[q] = cur_source_start;
        source_len_arr[q] = cur_source_len;
        if (cur_has_pkgver != 0) {
            pkgver_start[q] = cur_pkgver_start;
            pkgver_len[q] = cur_pkgver_len;
            pkgver_has[q] = 1;
        } else {
            pkgver_len[q] = 0;
            pkgver_has[q] = 0;
        }
        build_norm(0, 0, cur_source_start, cur_source_len);
        if (norm_err != 0) return error65("package path too large");
        source_norm_start[q] = norm_start;
        source_norm_len[q] = norm_len;
        string src_dir_str = resolve_path_str(cur_dir_str, cur_source_start, cur_source_len);
        if (resolve_err == 1) {
            io::write_error("lpkg: absolute source path is not supported: ");
            write_stderr_slice(cur_source_start, cur_source_len);
            io::write_error("\n");
            return 65;
        }
        if (resolve_err == 0) {
            string src_canon = fs::fs_realpath(src_dir_str);
            if (src_canon.length > 0 && !canon_inside_slice(pkg_canon_start[q], pkg_canon_len[q], src_canon)) {
                io::write_error("lpkg: source escapes package: ");
                io::write_error(src_dir_str);
                io::write_error("\n");
                return 65;
            }
        }
        if (stack_top > 0 && stack_kind[0] == 0) {
            io::write_error("lpkg: source directory must be inside its package: ");
            write_stderr_slice(cur_source_start, cur_source_len);
            io::write_error("\n");
            return 65;
        }
        if (resolve_err != 0 || fs::fs_is_dir(src_dir_str) != 1) {
            io::write_error("lpkg: missing source directory: ");
            write_stderr_slice(cur_source_start, cur_source_len);
            io::write_error("\n");
            return 65;
        }
        for (int d = 0; d < cur_dep_count; d++) {
            int ds = cur_dep_start[d];
            int dl = cur_dep_len[d];
            if (cur_dep_kind[d] == 2) {
                int ggit_s = cur_dep_git_start[d];
                int ggit_l = cur_dep_git_len[d];
                int grev_s = cur_dep_rev_start[d];
                int grev_l = cur_dep_rev_len[d];
                int grange_s = cur_dep_range_start[d];
                int grange_l = cur_dep_range_len[d];
                int grange_has = cur_dep_has_range[d];
                int gst = resolve_git_dep(ggit_s, ggit_l,
                                          cur_dep_git_raw_start[d], cur_dep_git_raw_len[d],
                                          cur_dep_git_raw_ok[d],
                                          grev_s, grev_l,
                                          cur_dep_rev_raw_start[d], cur_dep_rev_raw_len[d],
                                          cur_dep_rev_raw_ok[d]);
                if (gst != 0) return gst;
                string git_dir_str = reg_dest_str;
                string git_canon_str = fs::fs_realpath(git_dir_str);
                if (git_canon_str.length == 0 || fs::fs_is_dir(git_dir_str) != 1) {
                    io::write_error("lpkg: dependency directory not found: ");
                    io::write_error(git_dir_str);
                    io::write_error("\n");
                    return 65;
                }
                int dk_s = arena_used;
                string cache_pfx = ".lpkg/cache/";
                for (int k = 0; k < cache_pfx.length; k++) {
                    if (!arena_put(int(cache_pfx[k]))) return error65("package data too large");
                }
                for (int k = 0; k < reg_sel_sha_str.length; k++) {
                    if (!arena_put(int(reg_sel_sha_str[k]))) return error65("package data too large");
                }
                int dk_l = arena_used - dk_s;
                int og_s = arena_used;
                if (!arena_put(46)) return error65("package data too large");
                int og_l = 1;
                int target = -1;
                for (int i = 0; i < pkg_count; i++) {
                    if (str_eq_slice(git_canon_str, pkg_canon_start[i], pkg_canon_len[i])) target = i;
                }
                if (target < 0) {
                    if (pkg_count >= max_packages) return error65("too many packages (max 64)");
                    target = pkg_count;
                    pkg_count++;
                    dirkey_start[target] = dk_s;
                    dirkey_len[target] = dk_l;
                    origin_start[target] = og_s;
                    origin_len[target] = og_l;
                    name_len[target] = 0;
                    prefix_len[target] = 0;
                    source_len_arr[target] = 0;
                    source_norm_len[target] = 0;
                    sha_len[target] = 0;
                    sha_start[target] = 0;
                    pkgver_len[target] = 0;
                    pkgver_has[target] = 0;
                    pkg_git_has[target] = 1;
                    pkg_git_start[target] = ggit_s;
                    pkg_git_len[target] = ggit_l;
                    pkg_rev_start[target] = grev_s;
                    pkg_rev_len[target] = grev_l;
                    pkg_canon_start[target] = arena_used;
                    for (int k = 0; k < git_canon_str.length; k++) {
                        if (!arena_put(int(git_canon_str[k]))) return error65("package data too large");
                    }
                    pkg_canon_len[target] = arena_used - pkg_canon_start[target];
                }
                bool dup_any = false;
                bool dup_same_path = false;
                for (int e = 0; e < edge_count; e++) {
                    if (edge_from[e] == q && edge_to[e] == target) {
                        dup_any = true;
                        if (slices_equal(ggit_s, ggit_l, edge_path_start[e], edge_path_len[e])) dup_same_path = true;
                    }
                }
                if (dup_same_path) return error65("duplicate package dependency");
                if (grange_has != 0) {
                    if (range_check_count >= max_edges) return error65("too many package dependencies");
                    range_check_target[range_check_count] = target;
                    range_check_start[range_check_count] = grange_s;
                    range_check_len[range_check_count] = grange_l;
                    range_check_count++;
                }
                if (dup_any) continue;
                if (edge_count >= max_edges) return error65("too many package dependencies");
                edge_from[edge_count] = q;
                edge_to[edge_count] = target;
                edge_path_start[edge_count] = ggit_s;
                edge_path_len[edge_count] = ggit_l;
                edge_range_start[edge_count] = grange_s;
                edge_range_len[edge_count] = grange_l;
                edge_range_has[edge_count] = grange_has;
                edge_kind[edge_count] = 2;
                edge_git_start[edge_count] = ggit_s;
                edge_git_len[edge_count] = ggit_l;
                edge_rev_start[edge_count] = grev_s;
                edge_rev_len[edge_count] = grev_l;
                edge_count++;
                continue;
            }
            if (cur_dep_kind[d] == 1) {
                int rname_s = cur_dep_name_start[d];
                int rname_l = cur_dep_name_len[d];
                if (!valid_name_slice(rname_s, rname_l)) {
                    io::write_error("lpkg: invalid registry package name: ");
                    write_stderr_slice(rname_s, rname_l);
                    io::write_error("\n");
                    return 65;
                }
                int rrange_s = cur_dep_range_start[d];
                int rrange_l = cur_dep_range_len[d];
                int rrange_has = cur_dep_has_range[d];
                int rst = resolve_registry_dep(rname_s, rname_l,
                                               cur_dep_name_raw_start[d], cur_dep_name_raw_len[d],
                                               cur_dep_name_raw_ok[d],
                                               rrange_s, rrange_l, rrange_has,
                                               cur_dep_reg_raw_start[d], cur_dep_reg_raw_len[d],
                                               cur_dep_reg_raw_ok[d],
                                               cur_dep_has_reg[d]);
                if (rst != 0) return rst;
                string reg_dir_str = reg_dest_str;
                string reg_canon_str = fs::fs_realpath(reg_dir_str);
                if (reg_canon_str.length == 0 || fs::fs_is_dir(reg_dir_str) != 1) {
                    io::write_error("lpkg: dependency directory not found: ");
                    io::write_error(reg_dir_str);
                    io::write_error("\n");
                    return 65;
                }
                int dk_s = arena_used;
                string cache_pfx = ".lpkg/cache/";
                for (int k = 0; k < cache_pfx.length; k++) {
                    if (!arena_put(int(cache_pfx[k]))) return error65("package data too large");
                }
                for (int k = 0; k < reg_sel_sha_str.length; k++) {
                    if (!arena_put(int(reg_sel_sha_str[k]))) return error65("package data too large");
                }
                int dk_l = arena_used - dk_s;
                int target = -1;
                for (int i = 0; i < pkg_count; i++) {
                    if (str_eq_slice(reg_canon_str, pkg_canon_start[i], pkg_canon_len[i])) target = i;
                }
                if (target < 0) {
                    if (pkg_count >= max_packages) return error65("too many packages (max 64)");
                    target = pkg_count;
                    pkg_count++;
                    dirkey_start[target] = dk_s;
                    dirkey_len[target] = dk_l;
                    origin_start[target] = dk_s;
                    origin_len[target] = dk_l;
                    name_len[target] = 0;
                    prefix_len[target] = 0;
                    source_len_arr[target] = 0;
                    source_norm_len[target] = 0;
                    sha_len[target] = 0;
                    sha_start[target] = 0;
                    pkgver_len[target] = 0;
                    pkgver_has[target] = 0;
                    pkg_git_has[target] = 0;
                    pkg_git_len[target] = 0;
                    pkg_rev_len[target] = 0;
                    pkg_canon_start[target] = arena_used;
                    for (int k = 0; k < reg_canon_str.length; k++) {
                        if (!arena_put(int(reg_canon_str[k]))) return error65("package data too large");
                    }
                    pkg_canon_len[target] = arena_used - pkg_canon_start[target];
                }
                bool dup_any = false;
                bool dup_same_path = false;
                for (int e = 0; e < edge_count; e++) {
                    if (edge_from[e] == q && edge_to[e] == target) {
                        dup_any = true;
                        if (slices_equal(rname_s, rname_l, edge_path_start[e], edge_path_len[e])) dup_same_path = true;
                    }
                }
                if (dup_same_path) return error65("duplicate package dependency");
                if (rrange_has != 0) {
                    if (range_check_count >= max_edges) return error65("too many package dependencies");
                    range_check_target[range_check_count] = target;
                    range_check_start[range_check_count] = rrange_s;
                    range_check_len[range_check_count] = rrange_l;
                    range_check_count++;
                }
                if (dup_any) continue;
                if (edge_count >= max_edges) return error65("too many package dependencies");
                edge_from[edge_count] = q;
                edge_to[edge_count] = target;
                edge_path_start[edge_count] = rname_s;
                edge_path_len[edge_count] = rname_l;
                edge_range_start[edge_count] = rrange_s;
                edge_range_len[edge_count] = rrange_l;
                edge_range_has[edge_count] = rrange_has;
                edge_kind[edge_count] = 1;
                edge_count++;
                continue;
            }
            if (!valid_path_slice(ds, dl)) {
                io::write_error("lpkg: invalid dependency path: ");
                write_stderr_slice(ds, dl);
                io::write_error("\n");
                return 65;
            }
            build_norm(dirkey_start[q], dirkey_len[q], ds, dl);
            if (norm_err != 0) return error65("package path too large");
            int dk_start = norm_start;
            int dk_len = norm_len;
            build_norm(origin_start[q], origin_len[q], ds, dl);
            if (norm_err != 0) return error65("package path too large");
            int og_start = norm_start;
            int og_len = norm_len;
            string dep_dir_str = resolve_path_str(cur_dir_str, ds, dl);
            if (resolve_err == 1) {
                io::write_error("lpkg: absolute dependency path is not supported: ");
                write_stderr_slice(ds, dl);
                io::write_error("\n");
                return 65;
            }
            string dep_canon_str = "";
            if (resolve_err == 0) dep_canon_str = fs::fs_realpath(dep_dir_str);
            if (resolve_err != 0 || dep_canon_str.length == 0 || fs::fs_is_dir(dep_dir_str) != 1) {
                io::write_error("lpkg: dependency directory not found: ");
                if (dep_dir_str.length > 0) {
                    io::write_error(dep_dir_str);
                } else {
                    write_stderr_slice(og_start, og_len);
                }
                io::write_error("\n");
                return 65;
            }
            int target = -1;
            for (int i = 0; i < pkg_count; i++) {
                if (str_eq_slice(dep_canon_str, pkg_canon_start[i], pkg_canon_len[i])) target = i;
            }
            if (target < 0) {
                if (pkg_count >= max_packages) return error65("too many packages (max 64)");
                target = pkg_count;
                pkg_count++;
                dirkey_start[target] = dk_start;
                dirkey_len[target] = dk_len;
                origin_start[target] = og_start;
                origin_len[target] = og_len;
                name_len[target] = 0;
                prefix_len[target] = 0;
                source_len_arr[target] = 0;
                source_norm_len[target] = 0;
                sha_len[target] = 0;
                sha_start[target] = 0;
                pkgver_len[target] = 0;
                pkgver_has[target] = 0;
                if (pkg_git_has[q] != 0) {
                    pkg_git_has[target] = 1;
                    pkg_git_start[target] = pkg_git_start[q];
                    pkg_git_len[target] = pkg_git_len[q];
                    pkg_rev_start[target] = pkg_rev_start[q];
                    pkg_rev_len[target] = pkg_rev_len[q];
                } else {
                    pkg_git_has[target] = 0;
                    pkg_git_len[target] = 0;
                    pkg_rev_len[target] = 0;
                }
                pkg_canon_start[target] = arena_used;
                for (int k = 0; k < dep_canon_str.length; k++) {
                    if (!arena_put(int(dep_canon_str[k]))) return error65("package data too large");
                }
                pkg_canon_len[target] = arena_used - pkg_canon_start[target];
            }
            int dep_rs = cur_dep_range_start[d];
            int dep_rl = cur_dep_range_len[d];
            int dep_has_r = cur_dep_has_range[d];
            bool dup_any = false;
            bool dup_same_path = false;
            for (int e = 0; e < edge_count; e++) {
                if (edge_from[e] == q && edge_to[e] == target) {
                    dup_any = true;
                    if (slices_equal(ds, dl, edge_path_start[e], edge_path_len[e])) dup_same_path = true;
                }
            }
            if (dup_same_path) return error65("duplicate package dependency");
            if (dep_has_r != 0) {
                if (range_check_count >= max_edges) return error65("too many package dependencies");
                range_check_target[range_check_count] = target;
                range_check_start[range_check_count] = dep_rs;
                range_check_len[range_check_count] = dep_rl;
                range_check_count++;
            }
            if (dup_any) continue;
            if (edge_count >= max_edges) return error65("too many package dependencies");
            edge_from[edge_count] = q;
            edge_to[edge_count] = target;
            edge_path_start[edge_count] = ds;
            edge_path_len[edge_count] = dl;
            edge_range_start[edge_count] = dep_rs;
            edge_range_len[edge_count] = dep_rl;
            edge_range_has[edge_count] = dep_has_r;
            edge_kind[edge_count] = 0;
            edge_count++;
        }
        q++;
    }
    for (int i = 0; i < pkg_count; i++) colors[i] = 0;
    if (visit_pkg(0)) return error65("package dependency cycle");
    for (int i = 0; i < pkg_count; i++) {
        if (colors[i] == 0) return error65("unreachable package in graph");
    }
    for (int i = 0; i < pkg_count; i++) {
        for (int j = i + 1; j < pkg_count; j++) {
            if (slices_equal(name_start[i], name_len[i], name_start[j], name_len[j])) {
                io::write_error("lpkg: duplicate package name: ");
                write_stderr_slice(name_start[i], name_len[i]);
                io::write_error("\n");
                return 65;
            }
            if (slices_equal(prefix_start[i], prefix_len[i], prefix_start[j], prefix_len[j])) {
                io::write_error("lpkg: duplicate module prefix: ");
                write_stderr_slice(prefix_start[i], prefix_len[i]);
                io::write_error("\n");
                return 65;
            }
        }
    }
    int vst = validate_ranges();
    if (vst != 0) return vst;
    return 0;
}

bool ident_string(string s) {
    if (s.length <= 0) return false;
    for (int i = 0; i < s.length; i++) {
        int c = int(s[i]);
        if (i == 0) {
            if (!letter(c)) return false;
        } else if (!letter(c) && !is_digit(c)) {
            return false;
        }
    }
    return true;
}

bool module_file_string(string s) {
    int len = s.length;
    if (len < 3) return false;
    if (int(s[len - 2]) != 46 || int(s[len - 1]) != 108) return false;
    for (int i = 0; i < len - 2; i++) {
        int c = int(s[i]);
        if (i == 0) {
            if (!letter(c)) return false;
        } else if (!letter(c) && !is_digit(c)) {
            return false;
        }
    }
    return true;
}

bool append_rel_slice(int rel_start, int rel_len, string entry) {
    if (rel_len > 0) {
        for (int k = 0; k < rel_len; k++) {
            if (!arena_put(int(arena[rel_start + k]))) return false;
        }
        if (!arena_put(47)) return false;
    }
    for (int k = 0; k < entry.length; k++) {
        if (!arena_put(int(entry[k]))) return false;
    }
    return true;
}

bool collect_files(string dir_str, int rel_start, int rel_len, int depth) {
    if (depth > 64) {
        hash_err = 5;
        return false;
    }
    int idx = 0;
    while (true) {
        string entry = fs::fs_list(dir_str, idx);
        if (entry.length == 0) break;
        idx++;
        hash_entries++;
        if (hash_entries > max_entries) {
            hash_err = 5;
            return false;
        }
        string child = fs::fs_join(dir_str, entry);
        if (child.length == 0) {
            hash_err = 6;
            return false;
        }
        if (fs::fs_is_dir(child) == 1) {
            if (!ident_string(entry)) continue;
            int cs = arena_used;
            if (!append_rel_slice(rel_start, rel_len, entry)) {
                hash_err = 7;
                return false;
            }
            int cl = arena_used - cs;
            if (!collect_files(child, cs, cl, depth + 1)) return false;
        } else {
            if (!module_file_string(entry)) continue;
            if (skip_descriptor != 0 && rel_len == 0 && entry.length == 6 &&
                int(entry[0]) == 108 && int(entry[1]) == 112 && int(entry[2]) == 107 &&
                int(entry[3]) == 103 && int(entry[4]) == 46 && int(entry[5]) == 108) {
                continue;
            }
            int cs = arena_used;
            if (!append_rel_slice(rel_start, rel_len, entry)) {
                hash_err = 7;
                return false;
            }
            int cl = arena_used - cs;
            string file_canon = fs::fs_realpath(child);
            if (!canon_inside_slice(walk_base_start, walk_base_len, file_canon)) {
                hash_err = 8;
                err_slice_start = cs;
                err_slice_len = cl;
                return false;
            }
            if (file_count >= max_files) {
                hash_err = 1;
                return false;
            }
            file_starts[file_count] = cs;
            file_lens[file_count] = cl;
            file_count++;
        }
    }
    return true;
}

int cmp_files(int a, int b) {
    int a_start = file_starts[a];
    int a_len = file_lens[a];
    int b_start = file_starts[b];
    int b_len = file_lens[b];
    int n = a_len;
    if (b_len < n) n = b_len;
    for (int i = 0; i < n; i++) {
        int ca = int(arena[a_start + i]);
        int cb = int(arena[b_start + i]);
        if (ca != cb) {
            if (ca < cb) return -1;
            return 1;
        }
    }
    if (a_len == b_len) return 0;
    if (a_len < b_len) return -1;
    return 1;
}

void sort_files() {
    for (int i = 0; i < file_count; i++) {
        for (int j = 0; j + 1 < file_count - i; j++) {
            if (cmp_files(j, j + 1) > 0) {
                int ts = file_starts[j];
                file_starts[j] = file_starts[j + 1];
                file_starts[j + 1] = ts;
                int tl = file_lens[j];
                file_lens[j] = file_lens[j + 1];
                file_lens[j + 1] = tl;
            }
        }
    }
}

void feed_u32(int h, int v) {
    if (hash::hash_update(h, byte_str((v / 16777216) % 256)) != 0) hash_err = 6;
    if (hash::hash_update(h, byte_str((v / 65536) % 256)) != 0) hash_err = 6;
    if (hash::hash_update(h, byte_str((v / 256) % 256)) != 0) hash_err = 6;
    if (hash::hash_update(h, byte_str(v % 256)) != 0) hash_err = 6;
}

bool compute_one_hash(int p) {
    hash_err = 0;
    err_slice_len = 0;
    err_slice_start = 0;
    string dir_str = pkg_dir_string(p);
    if (resolve_err != 0) {
        hash_err = 4;
        return false;
    }
    string src_str = resolve_path_str(dir_str, source_start[p], source_len_arr[p]);
    if (resolve_err != 0 || fs::fs_is_dir(src_str) != 1) {
        hash_err = 4;
        err_slice_start = source_start[p];
        err_slice_len = source_len_arr[p];
        return false;
    }
    skip_descriptor = 0;
    if (source_norm_len[p] == 1 && int(arena[source_norm_start[p]]) == 46) skip_descriptor = 1;
    string src_canon = fs::fs_realpath(src_str);
    if (src_canon.length == 0) {
        hash_err = 4;
        err_slice_start = source_start[p];
        err_slice_len = source_len_arr[p];
        return false;
    }
    walk_base_start = arena_used;
    for (int k = 0; k < src_canon.length; k++) {
        if (!arena_put(int(src_canon[k]))) {
            hash_err = 7;
            return false;
        }
    }
    walk_base_len = arena_used - walk_base_start;
    int arena_mark = arena_used;
    file_count = 0;
    hash_entries = 0;
    if (!collect_files(src_str, 0, 0, 0)) {
        arena_used = arena_mark;
        return false;
    }
    sort_files();
    int h = hash::hash_new();
    if (h < 1) {
        hash_err = 6;
        arena_used = arena_mark;
        return false;
    }
    if (hash::hash_update(h, "lpkg-source-hash-v1\0") != 0) hash_err = 6;
    for (int f = 0; f < file_count && hash_err == 0; f++) {
        int rel_start2 = file_starts[f];
        int rel_len2 = file_lens[f];
        string fpath = resolve_path_str(src_str, rel_start2, rel_len2);
        if (resolve_err != 0) {
            hash_err = 3;
            err_slice_start = rel_start2;
            err_slice_len = rel_len2;
            break;
        }
        int fh = fs::fs_open(fpath);
        if (fh < 1) {
            hash_err = 3;
            err_slice_start = rel_start2;
            err_slice_len = rel_len2;
            break;
        }
        input_len = 0;
        bool bad = false;
        bool toolarge = false;
        while (true) {
            int c = fs::fs_read_byte(fh);
            if (c == -1) break;
            if (c < -1) {
                bad = true;
                break;
            }
            if (input_len >= max_text) {
                toolarge = true;
                break;
            }
            buf[input_len] = byte(c);
            input_len++;
        }
        fs::fs_close(fh);
        if (toolarge) {
            hash_err = 2;
            err_slice_start = rel_start2;
            err_slice_len = rel_len2;
            break;
        }
        if (bad) {
            hash_err = 3;
            err_slice_start = rel_start2;
            err_slice_len = rel_len2;
            break;
        }
        feed_u32(h, rel_len2);
        feed_u32(h, input_len);
        for (int k = 0; k < rel_len2; k++) {
            if (hash::hash_update(h, byte_str(int(arena[rel_start2 + k]))) != 0) {
                hash_err = 6;
                break;
            }
        }
        if (hash_err != 0) break;
        for (int k = 0; k < input_len; k++) {
            if (hash::hash_update(h, byte_str(int(buf[k]))) != 0) {
                hash_err = 6;
                break;
            }
        }
    }
    string digest = "";
    if (hash_err == 0) {
        digest = hash::hash_final(h);
    } else {
        hash::hash_final(h);
    }
    if (hash_err != 0) {
        arena_used = arena_mark;
        return false;
    }
    if (digest.length != 64) {
        hash_err = 6;
        arena_used = arena_mark;
        return false;
    }
    arena_used = arena_mark;
    sha_start[p] = arena_used;
    for (int k = 0; k < digest.length; k++) {
        if (!arena_put(int(digest[k]))) {
            hash_err = 7;
            return false;
        }
    }
    sha_len[p] = arena_used - sha_start[p];
    return true;
}

int compute_hashes() {
    for (int i = 1; i < pkg_count; i++) {
        if (!compute_one_hash(i)) {
            if (hash_err == 1) return error65("too many source files");
            if (hash_err == 2) {
                io::write_error("lpkg: source file too large: ");
                write_stderr_slice(err_slice_start, err_slice_len);
                io::write_error("\n");
                return 65;
            }
            if (hash_err == 3) {
                io::write_error("lpkg: cannot read source file: ");
                write_stderr_slice(err_slice_start, err_slice_len);
                io::write_error("\n");
                return 65;
            }
            if (hash_err == 4) {
                io::write_error("lpkg: missing source directory: ");
                write_stderr_slice(err_slice_start, err_slice_len);
                io::write_error("\n");
                return 65;
            }
            if (hash_err == 8) {
                io::write_error("lpkg: source file escapes package: ");
                write_stderr_slice(err_slice_start, err_slice_len);
                io::write_error("\n");
                return 65;
            }
            if (hash_err == 5) return error65("source tree has too many entries");
            if (hash_err == 7) return error65("package data too large");
            return error65("hash failure");
        }
    }
    return 0;
}

void w_str(int h, string s) {
    if (werr == 0 && fs::fs_write_string(h, s) != 0) werr = 1;
}

void w_file_byte(int h, int b) {
    w_str(h, byte_str(b));
}

void w_json_slice(int h, int start, int len) {
    w_file_byte(h, 34);
    for (int i = 0; i < len; i++) {
        int b = int(arena[start + i]);
        if (b == 34 || b == 92) {
            w_file_byte(h, 92);
            w_file_byte(h, b);
        } else if (b < 32) {
            w_str(h, "\\u00");
            w_file_byte(h, hex_char(b / 16));
            w_file_byte(h, hex_char(b % 16));
        } else {
            w_file_byte(h, b);
        }
    }
    w_file_byte(h, 34);
}

void w_json_string_value(int h, string s) {
    w_file_byte(h, 34);
    for (int i = 0; i < s.length; i++) {
        int b = int(s[i]);
        if (b == 34 || b == 92) {
            w_file_byte(h, 92);
            w_file_byte(h, b);
        } else if (b < 32) {
            w_str(h, "\\u00");
            w_file_byte(h, hex_char(b / 16));
            w_file_byte(h, hex_char(b % 16));
        } else {
            w_file_byte(h, b);
        }
    }
    w_file_byte(h, 34);
}

void w_lq_slice(int h, int start, int len) {
    w_file_byte(h, 34);
    for (int i = 0; i < len; i++) {
        int b = int(arena[start + i]);
        if (b == 34) {
            w_file_byte(h, 92);
            w_file_byte(h, 34);
        } else if (b == 92) {
            w_file_byte(h, 92);
            w_file_byte(h, 92);
        } else if (b == 10) {
            w_file_byte(h, 92);
            w_file_byte(h, 110);
        } else if (b == 13) {
            w_file_byte(h, 92);
            w_file_byte(h, 114);
        } else if (b == 9) {
            w_file_byte(h, 92);
            w_file_byte(h, 116);
        } else if (b == 0) {
            w_file_byte(h, 92);
            w_file_byte(h, 48);
        } else if (b >= 32 && b <= 126) {
            w_file_byte(h, b);
        } else {
            w_file_byte(h, 92);
            w_file_byte(h, 120);
            w_file_byte(h, hex_char(b / 16));
            w_file_byte(h, hex_char(b % 16));
        }
    }
    w_file_byte(h, 34);
}

void w_lq_string_value(int h, string s) {
    w_file_byte(h, 34);
    for (int i = 0; i < s.length; i++) {
        int b = int(s[i]);
        if (b == 34) {
            w_file_byte(h, 92);
            w_file_byte(h, 34);
        } else if (b == 92) {
            w_file_byte(h, 92);
            w_file_byte(h, 92);
        } else if (b == 10) {
            w_file_byte(h, 92);
            w_file_byte(h, 110);
        } else if (b == 13) {
            w_file_byte(h, 92);
            w_file_byte(h, 114);
        } else if (b == 9) {
            w_file_byte(h, 92);
            w_file_byte(h, 116);
        } else if (b == 0) {
            w_file_byte(h, 92);
            w_file_byte(h, 48);
        } else if (b >= 32 && b <= 126) {
            w_file_byte(h, b);
        } else {
            w_file_byte(h, 92);
            w_file_byte(h, 120);
            w_file_byte(h, hex_char(b / 16));
            w_file_byte(h, hex_char(b % 16));
        }
    }
    w_file_byte(h, 34);
}

// Atomic-write finish: the caller streamed content to `tmp` via
// fs_open_write and closed it; rename it over `target` now. On failure the
// tmp file is left behind (there is no delete host).
int rename_or_err(string tmp, string target) {
    if (fs::fs_rename(tmp, target) != 0) {
        io::write_error("lpkg: cannot replace ");
        io::write_error(target);
        io::write_error("\n");
        return 65;
    }
    return 0;
}

int write_manifest_file() {
    fs::fs_mkdir(".lpkg");
    string path = fs::fs_join(".lpkg", "manifest.json");
    string tmp_path = fs::fs_join(".lpkg", ".tmp-manifest.json");
    int h = fs::fs_open_write(tmp_path);
    if (h < 1) {
        io::write_error("lpkg: cannot write .lpkg/manifest.json\n");
        return 65;
    }
    werr = 0;
    w_str(h, "{\"version\":1,\"package\":");
    w_json_slice(h, name_start[0], name_len[0]);
    w_str(h, ",\"module_roots\":[");
    for (int i = 0; i < pkg_count; i++) {
        if (i > 0) w_str(h, ",");
        w_str(h, "{\"package\":");
        w_json_slice(h, name_start[i], name_len[i]);
        w_str(h, ",\"prefix\":");
        w_json_slice(h, prefix_start[i], prefix_len[i]);
        w_str(h, ",\"path\":");
        string src_str = pkg_source_string(i);
        if (resolve_err != 0) {
            werr = 1;
        } else {
            string mp = fs::fs_join("..", src_str);
            if (mp.length == 0) werr = 1;
            else w_json_string_value(h, mp);
        }
        w_str(h, "}");
    }
    w_str(h, "],\"dependencies\":[");
    for (int e = 0; e < edge_count; e++) {
        if (e > 0) w_str(h, ",");
        w_str(h, "{\"from\":");
        w_json_slice(h, name_start[edge_from[e]], name_len[edge_from[e]]);
        w_str(h, ",\"to\":");
        w_json_slice(h, name_start[edge_to[e]], name_len[edge_to[e]]);
        w_str(h, "}");
    }
    w_str(h, "]}\n");
    int cr = fs::fs_close(h);
    if (werr != 0 || cr != 0) {
        io::write_error("lpkg: cannot write .lpkg/manifest.json\n");
        return 65;
    }
    return rename_or_err(tmp_path, path);
}

int write_lock_file() {
    string tmp_path = ".lpkg-tmp-lock";
    int h = fs::fs_open_write(tmp_path);
    if (h < 1) {
        io::write_error("lpkg: cannot write lpkg.lock\n");
        return 65;
    }
    werr = 0;
    w_str(h, "{\n  version = 1;\n  root = ");
    w_lq_slice(h, name_start[0], name_len[0]);
    w_str(h, ";\n  packages = [\n");
    for (int i = 0; i < pkg_count; i++) {
        w_str(h, "    {\n");
        w_str(h, "      name = ");
        w_lq_slice(h, name_start[i], name_len[i]);
        w_str(h, ";\n");
        w_str(h, "      prefix = ");
        w_lq_slice(h, prefix_start[i], prefix_len[i]);
        w_str(h, ";\n");
        w_str(h, "      source = ");
        w_lq_slice(h, source_norm_start[i], source_norm_len[i]);
        w_str(h, ";\n");
        if (pkg_git_has[i] != 0) {
            w_str(h, "      origin = {\n        git = ");
            w_lq_slice(h, pkg_git_start[i], pkg_git_len[i]);
            w_str(h, ";\n        rev = ");
            w_lq_slice(h, pkg_rev_start[i], pkg_rev_len[i]);
            w_str(h, ";\n        path = ");
            w_lq_slice(h, origin_start[i], origin_len[i]);
            w_str(h, ";\n      };\n");
        } else {
            w_str(h, "      origin = {\n        path = ");
            w_lq_slice(h, origin_start[i], origin_len[i]);
            w_str(h, ";\n      };\n");
        }
        int cnt = 0;
        for (int e = 0; e < edge_count; e++) {
            if (edge_from[e] == i) cnt++;
        }
        if (cnt == 0) {
            w_str(h, "      dependencies = [];\n");
        } else {
            w_str(h, "      dependencies = [\n");
            for (int e = 0; e < edge_count; e++) {
                if (edge_from[e] != i) continue;
                w_str(h, "        {\n");
                if (edge_kind[e] == 2) {
                    w_str(h, "          git = ");
                    w_lq_slice(h, edge_git_start[e], edge_git_len[e]);
                    w_str(h, ";\n");
                    w_str(h, "          rev = ");
                    w_lq_slice(h, edge_rev_start[e], edge_rev_len[e]);
                    w_str(h, ";\n");
                } else {
                    w_str(h, "          path = ");
                    w_lq_slice(h, edge_path_start[e], edge_path_len[e]);
                    w_str(h, ";\n");
                }
                w_str(h, "          package = ");
                w_lq_slice(h, name_start[edge_to[e]], name_len[edge_to[e]]);
                w_str(h, ";\n");
                w_str(h, "        },\n");
            }
            w_str(h, "      ];\n");
        }
        if (i != 0) {
            w_str(h, "      sha256 = ");
            w_lq_slice(h, sha_start[i], sha_len[i]);
            w_str(h, ";\n");
        }
        w_str(h, "    },\n");
    }
    w_str(h, "  ];\n}\n");
    int cr = fs::fs_close(h);
    if (werr != 0 || cr != 0) {
        io::write_error("lpkg: cannot write lpkg.lock\n");
        return 65;
    }
    return rename_or_err(tmp_path, "lpkg.lock");
}

int do_install() {
    int st = resolve_all();
    if (st != 0) return st;
    st = compute_hashes();
    if (st != 0) return st;
    st = write_manifest_file();
    if (st != 0) return st;
    return write_lock_file();
}

int do_check() {
    int st = resolve_all();
    if (st != 0) return st;
    return compute_hashes();
}

int do_init(string dir) {
    fs::fs_mkdir(dir);
    string srcdir = fs::fs_join(dir, "src");
    fs::fs_mkdir(srcdir);
    string lpkg_path = fs::fs_join(dir, "lpkg.l");
    int h = fs::fs_open_write(lpkg_path);
    if (h < 1) {
        io::write_error("lpkg: cannot write lpkg.l\n");
        return 65;
    }
    werr = 0;
    w_str(h, "{\n  version = 1;\n  name = \"hello\";\n  prefix = \"hello\";\n  source = \"src\";\n  dependencies = [];\n}\n");
    int cr = fs::fs_close(h);
    if (werr != 0 || cr != 0) {
        io::write_error("lpkg: cannot write lpkg.l\n");
        return 65;
    }
    string main_path = fs::fs_join(srcdir, "main.l");
    h = fs::fs_open_write(main_path);
    if (h < 1) {
        io::write_error("lpkg: cannot write src/main.l\n");
        return 65;
    }
    werr = 0;
    w_str(h, "module hello.main;\n\npub let main = fn(): int => 42;\n");
    cr = fs::fs_close(h);
    if (werr != 0 || cr != 0) {
        io::write_error("lpkg: cannot write src/main.l\n");
        return 65;
    }
    return 0;
}

int do_add(int cmd_idx) {
    int argc = env::env_argc();
    string add_name = "";
    string add_range = "";
    string add_reg = "";
    string add_git = "";
    string add_rev = "";
    int has_range = 0;
    int has_reg = 0;
    int has_git_flag = 0;
    int has_rev_flag = 0;
    int have_name = 0;
    for (int i = cmd_idx + 1; i < argc; i++) {
        string a = env::env_arg(i);
        if (a == "--offline") {
            offline_flag = 1;
            continue;
        }
        if (a == "--range") {
            if (i + 1 >= argc) {
                io::write_error("lpkg: usage: lpkg add <name> [--range <range>] [--registry <url>] | lpkg add --git <url> --rev <rev> [--range <range>]\n");
                return 64;
            }
            i++;
            add_range = env::env_arg(i);
            has_range = 1;
            continue;
        }
        if (a == "--registry") {
            if (i + 1 >= argc) {
                io::write_error("lpkg: usage: lpkg add <name> [--range <range>] [--registry <url>] | lpkg add --git <url> --rev <rev> [--range <range>]\n");
                return 64;
            }
            i++;
            add_reg = env::env_arg(i);
            has_reg = 1;
            continue;
        }
        if (a == "--git") {
            if (i + 1 >= argc) {
                io::write_error("lpkg: usage: lpkg add <name> [--range <range>] [--registry <url>] | lpkg add --git <url> --rev <rev> [--range <range>]\n");
                return 64;
            }
            i++;
            add_git = env::env_arg(i);
            has_git_flag = 1;
            continue;
        }
        if (a == "--rev") {
            if (i + 1 >= argc) {
                io::write_error("lpkg: usage: lpkg add <name> [--range <range>] [--registry <url>] | lpkg add --git <url> --rev <rev> [--range <range>]\n");
                return 64;
            }
            i++;
            add_rev = env::env_arg(i);
            has_rev_flag = 1;
            continue;
        }
        if (a.length > 0 && int(a[0]) == 45) {
            io::write_error("lpkg: usage: lpkg add <name> [--range <range>] [--registry <url>] | lpkg add --git <url> --rev <rev> [--range <range>]\n");
            return 64;
        }
        if (have_name == 0) {
            add_name = a;
            have_name = 1;
        }
    }
    if (has_git_flag != 0) {
        if (have_name != 0 || has_rev_flag == 0 || has_reg != 0 ||
            add_git.length == 0 || add_rev.length == 0) {
            io::write_error("lpkg: usage: lpkg add <name> [--range <range>] [--registry <url>] | lpkg add --git <url> --rev <rev> [--range <range>]\n");
            return 64;
        }
    } else if (has_rev_flag != 0) {
        io::write_error("lpkg: usage: lpkg add <name> [--range <range>] [--registry <url>] | lpkg add --git <url> --rev <rev> [--range <range>]\n");
        return 64;
    }
    if (has_git_flag == 0 && (have_name == 0 || add_name.length == 0)) {
        io::write_error("lpkg: usage: lpkg add <name> [--range <range>] [--registry <url>] | lpkg add --git <url> --rev <rev> [--range <range>]\n");
        return 64;
    }
    for (int i = 0; i < add_name.length; i++) {
        int c = int(add_name[i]);
        if (i == 0) {
            if (!letter(c)) return error65("invalid package name");
        } else if (!letter(c) && !is_digit(c) && c != 45) {
            return error65("invalid package name");
        }
    }
    if (fs::fs_exists("lpkg.l") != 1) return error65("cannot read package manifest: lpkg.l");
    if (!read_file_to_buf("lpkg.l")) {
        if (load_err == 1) return error65("package manifest too large");
        if (load_err == 2) return error65("unexpected NUL byte in package manifest");
        return error65("cannot read package manifest: lpkg.l");
    }
    if (!parse_manifest()) return report_parse_error();
    int h = fs::fs_open_write(".lpkg-tmp-lpkg");
    if (h < 1) {
        io::write_error("lpkg: cannot write lpkg.l\n");
        return 65;
    }
    werr = 0;
    w_str(h, "{\n  version = 1;\n  name = ");
    w_lq_slice(h, cur_name_start, cur_name_len);
    w_str(h, ";\n  prefix = ");
    w_lq_slice(h, cur_prefix_start, cur_prefix_len);
    w_str(h, ";\n  source = ");
    w_lq_slice(h, cur_source_start, cur_source_len);
    w_str(h, ";\n");
    if (cur_has_pkgver != 0) {
        w_str(h, "  pkg_version = ");
        w_lq_slice(h, cur_pkgver_start, cur_pkgver_len);
        w_str(h, ";\n");
    }
    w_str(h, "  dependencies = [\n");
    for (int d = 0; d < cur_dep_count; d++) {
        if (cur_dep_obj[d] == 0) {
            w_str(h, "    ");
            w_lq_slice(h, cur_dep_start[d], cur_dep_len[d]);
            w_str(h, ",\n");
        } else if (cur_dep_kind[d] == 2) {
            w_str(h, "    { git = ");
            w_lq_slice(h, cur_dep_git_start[d], cur_dep_git_len[d]);
            w_str(h, "; rev = ");
            w_lq_slice(h, cur_dep_rev_start[d], cur_dep_rev_len[d]);
            w_str(h, ";");
            if (cur_dep_has_path[d] != 0) {
                w_str(h, " path = ");
                w_lq_slice(h, cur_dep_start[d], cur_dep_len[d]);
                w_str(h, ";");
            }
            if (cur_dep_has_range[d] != 0) {
                w_str(h, " range = ");
                w_lq_slice(h, cur_dep_range_start[d], cur_dep_range_len[d]);
                w_str(h, ";");
            }
            w_str(h, " },\n");
        } else if (cur_dep_kind[d] == 1) {
            w_str(h, "    { name = ");
            w_lq_slice(h, cur_dep_name_start[d], cur_dep_name_len[d]);
            w_str(h, ";");
            if (cur_dep_has_range[d] != 0) {
                w_str(h, " range = ");
                w_lq_slice(h, cur_dep_range_start[d], cur_dep_range_len[d]);
                w_str(h, ";");
            }
            if (cur_dep_has_reg[d] != 0) {
                w_str(h, " registry = ");
                w_lq_slice(h, cur_dep_reg_start[d], cur_dep_reg_len[d]);
                w_str(h, ";");
            }
            w_str(h, " },\n");
        } else {
            w_str(h, "    { path = ");
            w_lq_slice(h, cur_dep_start[d], cur_dep_len[d]);
            w_str(h, ";");
            if (cur_dep_has_range[d] != 0) {
                w_str(h, " range = ");
                w_lq_slice(h, cur_dep_range_start[d], cur_dep_range_len[d]);
                w_str(h, ";");
            }
            w_str(h, " },\n");
        }
    }
    if (has_git_flag != 0) {
        w_str(h, "    { git = ");
        w_lq_string_value(h, add_git);
        w_str(h, "; rev = ");
        w_lq_string_value(h, add_rev);
        w_str(h, ";");
        if (has_range != 0) {
            w_str(h, " range = ");
            w_lq_string_value(h, add_range);
            w_str(h, ";");
        }
        w_str(h, " }\n");
    } else {
        w_str(h, "    { name = ");
        w_lq_string_value(h, add_name);
        w_str(h, ";");
        if (has_range != 0) {
            w_str(h, " range = ");
            w_lq_string_value(h, add_range);
            w_str(h, ";");
        }
        if (has_reg != 0) {
            w_str(h, " registry = ");
            w_lq_string_value(h, add_reg);
            w_str(h, ";");
        }
        w_str(h, " }\n");
    }
    w_str(h, "  ];\n}\n");
    int cr = fs::fs_close(h);
    if (werr != 0 || cr != 0) {
        io::write_error("lpkg: cannot write lpkg.l\n");
        return 65;
    }
    int rn = rename_or_err(".lpkg-tmp-lpkg", "lpkg.l");
    if (rn != 0) return rn;
    return do_install();
}

int main() {
    int argc = env::env_argc();
    offline_flag = 0;
    for (int i = 1; i < argc; i++) {
        if (env::env_arg(i) == "--offline") offline_flag = 1;
    }
    string cmd = "";
    int cmd_idx = -1;
    for (int i = 1; i < argc; i++) {
        string a = env::env_arg(i);
        if (a == "init" || a == "install" || a == "check" || a == "add" || a == "tree") {
            cmd = a;
            cmd_idx = i;
            break;
        }
    }
    if (cmd_idx < 0) {
        io::write_error("lpkg: usage: lpkg init|install|check|add|tree\n");
        return 64;
    }
    if (cmd == "init") {
        string dir = ".";
        if (cmd_idx + 1 < argc) {
            string rest = env::env_arg(cmd_idx + 1);
            if (rest.length > 0) dir = rest;
        }
        return do_init(dir);
    }
    if (cmd == "add") return do_add(cmd_idx);
    if (cmd == "tree") return do_tree();
    if (cmd == "install") return do_install();
    return do_check();
}
