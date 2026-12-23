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
