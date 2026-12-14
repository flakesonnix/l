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
