/* Byte-oriented queries on immutable strings. */
module std.strings;

/* Search the inclusive range of start offsets; callers ensure the needle fits. */
let find_first = fn(text: string, needle: string, first: int, last: int, length: int): int => do {
    if (length == 0) return first;
    var tail = length - 1;
    var head_byte = needle[0];
    var tail_byte = needle[tail];
    for start in first..(last + 1): do {
        if (text[start] != head_byte) continue;
        if (tail == 0) return start;
        if (text[start + tail] != tail_byte) continue;
        var i = 1;
        while i < tail: do {
            if (text[start + i] != needle[i]) break;
            i = i + 1;
        }
        if (i == tail) return start;
    }
    return -1;
};

pub let starts_with = fn(text: string, prefix: string): bool =>
    let length = prefix.length; in
    if length <= text.length then find_first(text, prefix, 0, 0, length) == 0
    else false;

pub let ends_with = fn(text: string, suffix: string): bool =>
    let length = suffix.length; start = text.length - length; in
    if start >= 0 then find_first(text, suffix, start, start, length) == start
    else false;

pub let index_of = fn(text: string, needle: string): int =>
    let length = needle.length; last = text.length - length; in
    if last < 0 then -1 else find_first(text, needle, 0, last, length);

pub let contains = fn(text: string, needle: string): bool => index_of(text, needle) != -1;

/* Compares bytes as unsigned values; a shorter prefix sorts first. */
/* Returns -1 if a sorts before b, 0 if the bytes are equal, else 1. */
pub let compare = fn(a: string, b: string): int => do {
    var shared = if a.length < b.length then a.length else b.length;
    for i in 0..shared: do {
        if (a[i] == b[i]) continue;
        if (int(a[i]) < int(b[i])) return -1;
        return 1;
    }
    if (a.length == b.length) return 0;
    if (a.length < b.length) return -1;
    return 1;
};

/* Returns the first offset of the byte in text, or -1 if absent. */
pub let index_of_byte = fn(text: string, value: byte): int => do {
    for i in 0..text.length: do {
        if (text[i] == value) return i;
    }
    return -1;
};

/* Returns the last offset of the byte in text, or -1 if absent. */
pub let last_index_of_byte = fn(text: string, value: byte): int => do {
    var i = text.length - 1;
    while i >= 0: do {
        if (text[i] == value) return i;
        i = i - 1;
    }
    return -1;
};

/* Reports whether a nonempty needle that fits at start matches text there. */
let matches_at = fn(text: string, needle: string, start: int): bool => do {
    for i in 0..needle.length: do {
        if (text[start + i] != needle[i]) return false;
    }
    return true;
};

/* Returns the last matching byte offset, or -1 if absent. */
/* An empty needle matches at text.length. */
pub let last_index_of = fn(text: string, needle: string): int => do {
    var length = needle.length;
    var last = text.length - length;
    if (length == 0) return last;
    var start = last;
    while start >= 0: do {
        if (matches_at(text, needle, start)) return start;
        start = start - 1;
    }
    return -1;
};

/* Returns how often the byte occurs in text. */
pub let count_byte = fn(text: string, value: byte): int => do {
    var found = 0;
    for i in 0..text.length: do {
        if (text[i] == value) found = found + 1;
    }
    return found;
};

/* Counts nonoverlapping occurrences from the left. */
/* An empty needle occurs zero times. */
pub let count = fn(text: string, needle: string): int => do {
    var length = needle.length;
    if (length == 0) return 0;
    var last = text.length - length;
    var found = 0;
    var start = 0;
    while start <= last: do {
        var at = find_first(text, needle, start, last, length);
        if (at == -1) break;
        found = found + 1;
        start = at + length;
    }
    return found;
};
