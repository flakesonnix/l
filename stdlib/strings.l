/* Byte-oriented queries on immutable strings. */
module std.strings;

/* Host-bound substring: bytes [start, start+length) of s as a new
   string, or "" when the range is out of bounds. Bound by the CLI
   for `l run`; embedders via l_bind_host (stdlib::std::strings::str_slice). */
pub extern string str_slice(string s, int start, int length);

/* Search the inclusive range of start offsets; callers ensure the needle fits. */
int find_first(string text, string needle, int first, int last, int length) {
    if (length == 0) return first;
    int tail = length - 1;
    byte head_byte = needle[0];
    byte tail_byte = needle[tail];
    for (int start = first; start <= last; start++) {
        if (text[start] != head_byte) continue;
        if (tail == 0) return start;
        /* Reject mismatching endpoints before scanning the interior. */
        if (text[start + tail] != tail_byte) continue;
        int i = 1;
        while (i < tail) {
            if (text[start + i] != needle[i]) break;
            i++;
        }
        if (i == tail) return start;
    }
    return -1;
}

pub bool starts_with(string text, string prefix) {
    int length = prefix.length;
    return length <= text.length && find_first(text, prefix, 0, 0, length) == 0;
}

pub bool ends_with(string text, string suffix) {
    int length = suffix.length;
    int start = text.length - length;
    return start >= 0 && find_first(text, suffix, start, start, length) == start;
}

/* Returns the first matching byte offset, or -1 if absent. */
pub int index_of(string text, string needle) {
    int length = needle.length;
    int last = text.length - length;
    if (last < 0) return -1;
    return find_first(text, needle, 0, last, length);
}

pub bool contains(string text, string needle) {
    return index_of(text, needle) != -1;
}

/* Compares bytes as unsigned values; a shorter prefix sorts first. */
/* Returns -1 if a sorts before b, 0 if the bytes are equal, else 1. */
pub int compare(string a, string b) {
    int shared = a.length;
    if (b.length < shared) shared = b.length;
    for (int i = 0; i < shared; i++) {
        if (a[i] == b[i]) continue;
        if (int(a[i]) < int(b[i])) return -1;
        return 1;
    }
    if (a.length == b.length) return 0;
    if (a.length < b.length) return -1;
    return 1;
}

/* Returns the first offset of the byte in text, or -1 if absent. */
pub int index_of_byte(string text, byte value) {
    for (int i = 0; i < text.length; i++) {
        if (text[i] == value) return i;
    }
    return -1;
}

/* Returns the last offset of the byte in text, or -1 if absent. */
pub int last_index_of_byte(string text, byte value) {
    for (int i = text.length - 1; i >= 0; i--) {
        if (text[i] == value) return i;
    }
    return -1;
}

/* Reports whether a nonempty needle that fits at start matches text there. */
bool matches_at(string text, string needle, int start) {
    for (int i = 0; i < needle.length; i++) {
        if (text[start + i] != needle[i]) return false;
    }
    return true;
}

/* Returns the last matching byte offset, or -1 if absent. */
/* An empty needle matches at text.length. */
pub int last_index_of(string text, string needle) {
    int length = needle.length;
    int last = text.length - length;
    if (length == 0) return last;
    for (int start = last; start >= 0; start--) {
        if (matches_at(text, needle, start)) return start;
    }
    return -1;
}

/* Returns how often the byte occurs in text. */
pub int count_byte(string text, byte value) {
    int found = 0;
    for (int i = 0; i < text.length; i++) {
        if (text[i] == value) found++;
    }
    return found;
}

/* Counts nonoverlapping occurrences from the left. */
/* An empty needle occurs zero times. */
pub int count(string text, string needle) {
    int length = needle.length;
    if (length == 0) return 0;
    int last = text.length - length;
    int found = 0;
    int start = 0;
    while (start <= last) {
        int at = find_first(text, needle, start, last, length);
        if (at == -1) break;
        found++;
        start = at + length;
    }
    return found;
}
