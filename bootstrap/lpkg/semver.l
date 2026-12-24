// Select the highest version satisfying a conjunction of semver constraints.
// Wire format (all u16 little-endian): candidate count, then per candidate a
// u16 length plus version bytes; then conjunct count, then per conjunct a u16
// operator plus a u16 length and version bytes. Operators: 0 '=', 1 '!=',
// 2 '>=', 3 '<=', 4 '>', 5 '<', 6 '^', 7 '~'. Output is the u16LE index of
// the chosen candidate. Conjuncts are desugared into primitive comparators
// over full versions (with one internal range-exclusion primitive for
// partial '!=', e.g. '!=1.2' excludes every 1.2.x).
module lpkg.semver;

import std.io as io;

const int max_candidates = 1024;
const int max_conjuncts = 1024;
const int max_prims = 2048;
const int max_text = 65535;
const int max_component = 999999;

static byte text[max_text];
static int used = 0;
static int raw_start = 0;
static int raw_len = 0;

static int cand_maj[max_candidates];
static int cand_min[max_candidates];
static int cand_pat[max_candidates];
static int cand_has_pre[max_candidates];
static int cand_pre_start[max_candidates];
static int cand_pre_len[max_candidates];

static int o_op[max_conjuncts];
static int o_maj[max_conjuncts];
static int o_min[max_conjuncts];
static int o_pat[max_conjuncts];
static int o_parts[max_conjuncts];
static int o_has_pre[max_conjuncts];
static int o_pre_start[max_conjuncts];
static int o_pre_len[max_conjuncts];
static int conj_total = 0;

// Primitive operators 0..5 mirror '=', '!=', '>=', '<=', '>', '<';
// 6 is the internal "not in [version, high)" used for partial '!='.
static int prim_op[max_prims];
static int prim_maj[max_prims];
static int prim_min[max_prims];
static int prim_pat[max_prims];
static int prim_has_pre[max_prims];
static int prim_pre_start[max_prims];
static int prim_pre_len[max_prims];
static int prim_hmaj[max_prims];
static int prim_hmin[max_prims];
static int prim_hpat[max_prims];
static int prim_count = 0;

// Scratch results of parse_version.
static int v_maj = 0;
static int v_min = 0;
static int v_pat = 0;
static int v_parts = 0;
static int v_has_pre = 0;
static int v_pre_start = 0;
static int v_pre_len = 0;

int error(string reason) {
    io::write_error("lpkg: ");
    io::write_error(reason);
    io::write_error("\n");
    return 65;
}

int read_number() {
    int lo = io::read_byte();
    int hi = io::read_byte();
    if (hi < 0 || lo < 0) return -1;
    return lo + 256 * hi;
}

bool read_raw() {
    int length = read_number();
    if (length < 0 || length > max_text - used) return false;
    raw_start = used;
    raw_len = length;
    for (int i = 0; i < length; i++) {
        int c = io::read_byte();
        if (c <= 0) return false;
        text[used++] = byte(c);
    }
    return true;
}

// Parses text[start .. start+length) as a version. On success the v_*
// scratch fields hold the zero-filled core, the number of core components
// actually present, and the prerelease slice (if any). Build metadata and
// leading-zero numerics are rejected.
bool parse_version(int start, int length, bool allow_partial) {
    v_maj = 0;
    v_min = 0;
    v_pat = 0;
    v_parts = 0;
    v_has_pre = 0;
    v_pre_start = start;
    v_pre_len = 0;
    if (length <= 0) return false;
    int end = start + length;
    for (int i = start; i < end; i++) {
        if (int(text[i]) == 43) return false;
    }
    int pre_sep = -1;
    for (int i = start; i < end; i++) {
        if (int(text[i]) == 45) {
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
    int pos = start;
    while (pos < core_end) {
        int comp_end = pos;
        while (comp_end < core_end && int(text[comp_end]) != 46) comp_end++;
        if (comp_end == pos) return false;
        if (comp_end - pos > 1 && int(text[pos]) == 48) return false;
        int value = 0;
        for (int k = pos; k < comp_end; k++) {
            int c = int(text[k]);
            if (c < 48 || c > 57) return false;
            value = value * 10 + (c - 48);
            if (value > max_component) return false;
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
            pos = core_end;
            break;
        }
        pos = comp_end + 1;
        if (pos >= core_end) return false;
    }
    if (parts < 1 || parts > 3) return false;
    if (!allow_partial && parts != 3) return false;

    if (pre_sep >= 0) {
        if (parts != 3) return false;
        int ps = pre_sep + 1;
        if (ps >= end) return false;
        v_has_pre = 1;
        v_pre_start = ps;
        v_pre_len = end - ps;
        int tpos = ps;
        while (tpos < end) {
            int tend = tpos;
            while (tend < end && int(text[tend]) != 46) tend++;
            if (tend == tpos) return false;
            bool numeric = true;
            for (int k = tpos; k < tend; k++) {
                int c = int(text[k]);
                if (c >= 48 && c <= 57) {
                    // Digit: token may still be numeric.
                } else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 45) {
                    numeric = false;
                } else {
                    return false;
                }
            }
            if (numeric && tend - tpos > 1 && int(text[tpos]) == 48) return false;
            if (tend == end) break;
            tpos = tend + 1;
            if (tpos >= end) return false;
        }
    }

    v_maj = maj;
    v_min = minv;
    v_pat = pat;
    v_parts = parts;
    return true;
}

bool token_numeric(int start, int end) {
    for (int i = start; i < end; i++) {
        int c = int(text[i]);
        if (c < 48 || c > 57) return false;
    }
    return true;
}

// Compares two prerelease slices token by token: numeric tokens sort below
// alphanumeric ones, numerics by stripped length then bytewise, alphanumeric
// bytewise, and a shorter token list that is a prefix sorts lower.
int compare_pre(int a_start, int a_len, int b_start, int b_len) {
    int ai = a_start;
    int bi = b_start;
    int ae = a_start + a_len;
    int be = b_start + b_len;
    while (true) {
        if (ai >= ae && bi >= be) return 0;
        if (ai >= ae) return -1;
        if (bi >= be) return 1;
        int aj = ai;
        while (aj < ae && int(text[aj]) != 46) aj++;
        int bj = bi;
        while (bj < be && int(text[bj]) != 46) bj++;
        bool a_num = token_numeric(ai, aj);
        bool b_num = token_numeric(bi, bj);
        int cmp = 0;
        if (a_num && b_num) {
            int a_s = ai;
            while (a_s + 1 < aj && int(text[a_s]) == 48) a_s++;
            int b_s = bi;
            while (b_s + 1 < bj && int(text[b_s]) == 48) b_s++;
            int a_len2 = aj - a_s;
            int b_len2 = bj - b_s;
            if (a_len2 != b_len2) {
                cmp = -1;
                if (a_len2 > b_len2) cmp = 1;
            } else {
                for (int k = 0; k < a_len2; k++) {
                    int ca = int(text[a_s + k]);
                    int cb = int(text[b_s + k]);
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
                int ca = int(text[ai + k]);
                int cb = int(text[bi + k]);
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

// -1/0/1 for candidate `cand` against the given full version.
int compare_to(int cand, int maj, int minv, int pat, int has_pre, int pre_start, int pre_len) {
    if (cand_maj[cand] != maj) {
        if (cand_maj[cand] < maj) return -1;
        return 1;
    }
    if (cand_min[cand] != minv) {
        if (cand_min[cand] < minv) return -1;
        return 1;
    }
    if (cand_pat[cand] != pat) {
        if (cand_pat[cand] < pat) return -1;
        return 1;
    }
    if (cand_has_pre[cand] == 0 && has_pre == 0) return 0;
    if (cand_has_pre[cand] == 0) return 1;
    if (has_pre == 0) return -1;
    return compare_pre(cand_pre_start[cand], cand_pre_len[cand], pre_start, pre_len);
}

int compare_candidates(int a, int b) {
    return compare_to(a, cand_maj[b], cand_min[b], cand_pat[b], cand_has_pre[b], cand_pre_start[b], cand_pre_len[b]);
}

void push_prim(int op, int maj, int minv, int pat, int has_pre, int pre_start, int pre_len, int hmaj, int hmin, int hpat) {
    prim_op[prim_count] = op;
    prim_maj[prim_count] = maj;
    prim_min[prim_count] = minv;
    prim_pat[prim_count] = pat;
    prim_has_pre[prim_count] = has_pre;
    prim_pre_start[prim_count] = pre_start;
    prim_pre_len[prim_count] = pre_len;
    prim_hmaj[prim_count] = hmaj;
    prim_hmin[prim_count] = hmin;
    prim_hpat[prim_count] = hpat;
    prim_count++;
}

// Desugars the conjunct currently in the v_* scratch fields into primitives.
void desugar(int op) {
    if (op == 0) {
        if (v_parts == 3) {
            push_prim(0, v_maj, v_min, v_pat, v_has_pre, v_pre_start, v_pre_len, v_maj, v_min, v_pat);
        } else if (v_parts == 1) {
            push_prim(2, v_maj, 0, 0, 0, 0, 0, v_maj, 0, 0);
            push_prim(5, v_maj + 1, 0, 0, 0, 0, 0, v_maj + 1, 0, 0);
        } else {
            push_prim(2, v_maj, v_min, 0, 0, 0, 0, v_maj, v_min, 0);
            push_prim(5, v_maj, v_min + 1, 0, 0, 0, 0, v_maj, v_min + 1, 0);
        }
    } else if (op == 1) {
        if (v_parts == 3) {
            push_prim(1, v_maj, v_min, v_pat, v_has_pre, v_pre_start, v_pre_len, v_maj, v_min, v_pat);
        } else if (v_parts == 1) {
            push_prim(6, v_maj, 0, 0, 0, 0, 0, v_maj + 1, 0, 0);
        } else {
            push_prim(6, v_maj, v_min, 0, 0, 0, 0, v_maj, v_min + 1, 0);
        }
    } else if (op == 2) {
        push_prim(2, v_maj, v_min, v_pat, v_has_pre, v_pre_start, v_pre_len, v_maj, v_min, v_pat);
    } else if (op == 3) {
        if (v_parts == 3) {
            push_prim(3, v_maj, v_min, v_pat, v_has_pre, v_pre_start, v_pre_len, v_maj, v_min, v_pat);
        } else if (v_parts == 1) {
            push_prim(5, v_maj + 1, 0, 0, 0, 0, 0, v_maj + 1, 0, 0);
        } else {
            push_prim(5, v_maj, v_min + 1, 0, 0, 0, 0, v_maj, v_min + 1, 0);
        }
    } else if (op == 4) {
        if (v_parts == 3) {
            push_prim(4, v_maj, v_min, v_pat, v_has_pre, v_pre_start, v_pre_len, v_maj, v_min, v_pat);
        } else if (v_parts == 1) {
            push_prim(2, v_maj + 1, 0, 0, 0, 0, 0, v_maj + 1, 0, 0);
        } else {
            push_prim(2, v_maj, v_min + 1, 0, 0, 0, 0, v_maj, v_min + 1, 0);
        }
    } else if (op == 5) {
        push_prim(5, v_maj, v_min, v_pat, v_has_pre, v_pre_start, v_pre_len, v_maj, v_min, v_pat);
    } else if (op == 6) {
        push_prim(2, v_maj, v_min, v_pat, v_has_pre, v_pre_start, v_pre_len, v_maj, v_min, v_pat);
        int umaj = v_maj;
        int umin = 0;
        int upat = 0;
        if (v_parts == 1) {
            umaj = v_maj + 1;
        } else if (v_parts == 2) {
            if (v_maj > 0) {
                umaj = v_maj + 1;
            } else {
                umaj = 0;
                umin = v_min + 1;
            }
        } else if (v_maj > 0) {
            umaj = v_maj + 1;
        } else if (v_min > 0) {
            umaj = 0;
            umin = v_min + 1;
        } else {
            umaj = 0;
            umin = 0;
            upat = v_pat + 1;
        }
        push_prim(5, umaj, umin, upat, 0, 0, 0, umaj, umin, upat);
    } else {
        push_prim(2, v_maj, v_min, v_pat, v_has_pre, v_pre_start, v_pre_len, v_maj, v_min, v_pat);
        int umaj = v_maj;
        int umin = 0;
        if (v_parts == 1) {
            umaj = v_maj + 1;
        } else {
            umin = v_min + 1;
        }
        push_prim(5, umaj, umin, 0, 0, 0, 0, umaj, umin, 0);
    }
}

bool prim_ok(int cand, int p) {
    int cmp = compare_to(cand, prim_maj[p], prim_min[p], prim_pat[p], prim_has_pre[p], prim_pre_start[p], prim_pre_len[p]);
    int op = prim_op[p];
    if (op == 0) return cmp == 0;
    if (op == 1) return cmp != 0;
    if (op == 2) return cmp >= 0;
    if (op == 3) return cmp <= 0;
    if (op == 4) return cmp > 0;
    if (op == 5) return cmp < 0;
    if (cmp < 0) return true;
    int cmp_high = compare_to(cand, prim_hmaj[p], prim_hmin[p], prim_hpat[p], 0, 0, 0);
    return cmp_high >= 0;
}

// A prerelease candidate is eligible only when some original conjunct has a
// prerelease with the same major.minor.patch, or an exact '=' conjunct
// equals the candidate.
bool eligible(int cand) {
    if (cand_has_pre[cand] == 0) return true;
    for (int j = 0; j < conj_total; j++) {
        if (o_has_pre[j] == 1 && o_maj[j] == cand_maj[cand] && o_min[j] == cand_min[cand] && o_pat[j] == cand_pat[cand]) {
            return true;
        }
        if (o_op[j] == 0 && o_parts[j] == 3) {
            int cmp = compare_to(cand, o_maj[j], o_min[j], o_pat[j], o_has_pre[j], o_pre_start[j], o_pre_len[j]);
            if (cmp == 0) return true;
        }
    }
    return false;
}

bool candidate_ok(int cand) {
    for (int p = 0; p < prim_count; p++) {
        if (!prim_ok(cand, p)) return false;
    }
    return eligible(cand);
}

int main() {
    int cand_count = read_number();
    if (cand_count < 1 || cand_count > max_candidates) return error("invalid candidate count");
    for (int i = 0; i < cand_count; i++) {
        if (!read_raw()) return error("invalid input");
        if (!parse_version(raw_start, raw_len, false)) return error("invalid version");
        cand_maj[i] = v_maj;
        cand_min[i] = v_min;
        cand_pat[i] = v_pat;
        cand_has_pre[i] = v_has_pre;
        cand_pre_start[i] = v_pre_start;
        cand_pre_len[i] = v_pre_len;
    }
    int conj_count = read_number();
    if (conj_count < 0 || conj_count > max_conjuncts) return error("invalid conjunct count");
    conj_total = conj_count;
    for (int j = 0; j < conj_count; j++) {
        int op = read_number();
        if (op < 0 || op > 7) return error("invalid operator");
        if (!read_raw()) return error("invalid input");
        if (!parse_version(raw_start, raw_len, true)) return error("invalid version");
        o_op[j] = op;
        o_maj[j] = v_maj;
        o_min[j] = v_min;
        o_pat[j] = v_pat;
        o_parts[j] = v_parts;
        o_has_pre[j] = v_has_pre;
        o_pre_start[j] = v_pre_start;
        o_pre_len[j] = v_pre_len;
        desugar(op);
    }
    if (io::read_byte() != -1) return error("trailing data");

    int best = -1;
    bool tie = false;
    for (int i = 0; i < cand_count; i++) {
        if (!candidate_ok(i)) continue;
        if (best < 0) {
            best = i;
            tie = false;
            continue;
        }
        int cmp = compare_candidates(i, best);
        if (cmp > 0) {
            best = i;
            tie = false;
        } else if (cmp == 0) {
            tie = true;
        }
    }
    if (best < 0) return error("no satisfying candidate");
    if (tie) return error("ambiguous candidate");
    io::write_byte(byte(best % 256));
    io::write_byte(byte(best / 256));
    return 0;
}
