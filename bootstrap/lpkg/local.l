// Pure-L local package installer v1 (Stage0 syntax).
//
// Runs via the CLI host bindings granted to `l run`:
//   l run build/local.lbc -- init
//   l run build/local.lbc -- install
//   l run build/local.lbc -- check
// The program scans its arguments for the first init|install|check token;
// init takes an optional following directory (default "."). No command is
// a usage error (64); every other failure is 65 with "lpkg: ..." on stderr.
//
// install/check resolve the lpkg.l graph BFS from the current directory
// (local path dependencies only; git records are rejected), validate
// duplicate names/prefixes and cycles, and compute the Node-compatible
// per-package source SHA-256 (domain "lpkg-source-hash-v1\0", files sorted
// by relative path, u32be-framed). install additionally writes
// .lpkg/manifest.json (Stage0 compiler manifest, paths relative to the
// .lpkg directory) and lpkg.lock in the Node v1 formatData shape.
// At most 64 packages are supported by this v1. Package identity is the
// lexically normalized relative path (symlink aliases are not canonicalized
// in v1, unlike the Node installer), and the stat-based fs hosts follow
// symlinks inside source trees. Existing output files are overwritten in
// place through fs_write_string, which cannot truncate a longer previous
// file (the CLI host has no truncate/delete), so a reinstall that shrinks
// lpkg.lock or .lpkg/manifest.json can leave a stale tail.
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

module lpkg.local;

import std.io as io;
import std.fs as fs;
import std.env as env;
import std.hash as hash;

const int max_packages = 64;
const int max_edges = 512;
const int max_text = 65535;
const int max_files = 1024;
const int max_entries = 16384;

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

static int edge_from[max_edges];
static int edge_to[max_edges];
static int edge_path_start[max_edges];
static int edge_path_len[max_edges];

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
static int cur_dep_count = 0;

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
    while (true) {
        if (pos >= input_len) {
            parse_err = 2;
            return false;
        }
        int c = int(buf[pos]);
        pos++;
        if (c == 34) {
            str_len = arena_used - str_start;
            return true;
        }
        if (c == 92) {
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
    return -1;
}

bool parse_manifest() {
    pos = 0;
    parse_err = 0;
    cur_seen = 0;
    cur_version = 0;
    cur_dep_count = 0;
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
        } else if (kind == 1 || kind == 2 || kind == 3) {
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
            } else {
                cur_source_start = str_start;
                cur_source_len = str_len;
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
                if (peek_byte() == 123) {
                    parse_err = 20;
                    return false;
                }
                if (peek_byte() != 34) {
                    parse_err = 18;
                    return false;
                }
                if (!parse_string_arena()) return false;
                if (cur_dep_count >= max_edges) {
                    parse_err = 14;
                    return false;
                }
                cur_dep_start[cur_dep_count] = str_start;
                cur_dep_len[cur_dep_count] = str_len;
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
    if (cur_seen != 31) {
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
    if (parse_err == 20) return error65("git dependencies are not supported by the local installer yet");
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

int resolve_all() {
    arena_used = 0;
    pkg_count = 1;
    edge_count = 0;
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
        build_norm(0, 0, cur_source_start, cur_source_len);
        if (norm_err != 0) return error65("package path too large");
        if (stack_top > 0 && stack_kind[0] == 0) {
            io::write_error("lpkg: source directory must be inside its package: ");
            write_stderr_slice(cur_source_start, cur_source_len);
            io::write_error("\n");
            return 65;
        }
        source_norm_start[q] = norm_start;
        source_norm_len[q] = norm_len;
        string src_dir_str = resolve_path_str(cur_dir_str, cur_source_start, cur_source_len);
        if (resolve_err == 1) {
            io::write_error("lpkg: absolute source path is not supported: ");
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
            if (!valid_path_slice(ds, dl)) {
                io::write_error("lpkg: invalid dependency path: ");
                write_stderr_slice(ds, dl);
                io::write_error("\n");
                return 65;
            }
            string dep_dir_str = resolve_path_str(cur_dir_str, ds, dl);
            if (resolve_err == 1) {
                io::write_error("lpkg: absolute dependency path is not supported: ");
                write_stderr_slice(ds, dl);
                io::write_error("\n");
                return 65;
            }
            if (resolve_err != 0 || fs::fs_is_dir(dep_dir_str) != 1) {
                io::write_error("lpkg: missing dependency directory: ");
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
            int target = -1;
            for (int i = 0; i < pkg_count; i++) {
                if (slices_equal(dk_start, dk_len, dirkey_start[i], dirkey_len[i])) target = i;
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
            }
            for (int e = 0; e < edge_count; e++) {
                if (edge_from[e] == q && edge_to[e] == target) return error65("duplicate package dependency");
            }
            if (edge_count >= max_edges) return error65("too many package dependencies");
            edge_from[edge_count] = q;
            edge_to[edge_count] = target;
            edge_path_start[edge_count] = ds;
            edge_path_len[edge_count] = dl;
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

int write_manifest_file() {
    fs::fs_mkdir(".lpkg");
    string path = fs::fs_join(".lpkg", "manifest.json");
    int h = fs::fs_open(path);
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
    return 0;
}

int write_lock_file() {
    int h = fs::fs_open("lpkg.lock");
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
        w_str(h, "      origin = {\n        path = ");
        w_lq_slice(h, origin_start[i], origin_len[i]);
        w_str(h, ";\n      };\n");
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
                w_str(h, "          path = ");
                w_lq_slice(h, edge_path_start[e], edge_path_len[e]);
                w_str(h, ";\n");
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
    return 0;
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
    int h = fs::fs_open(lpkg_path);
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
    h = fs::fs_open(main_path);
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

int main() {
    int argc = env::env_argc();
    string cmd = "";
    int cmd_idx = -1;
    for (int i = 1; i < argc; i++) {
        string a = env::env_arg(i);
        if (a == "init" || a == "install" || a == "check") {
            cmd = a;
            cmd_idx = i;
            break;
        }
    }
    if (cmd_idx < 0) {
        io::write_error("lpkg: usage: lpkg init|install|check\n");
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
    if (cmd == "install") return do_install();
    return do_check();
}
