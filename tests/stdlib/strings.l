module app.strings;

import std.strings as strings;

int main() {
    // An empty pattern matches even an empty input.
    if (!strings::starts_with("", "") || !strings::starts_with("abc", "")) return 1;
    if (!strings::ends_with("", "") || !strings::ends_with("abc", "")) return 1;
    if (strings::index_of("", "") != 0 || strings::index_of("abc", "") != 0) return 1;
    if (!strings::contains("", "") || !strings::contains("abc", "")) return 1;
    if (strings::starts_with("", "a") || strings::ends_with("", "a") ||
        strings::index_of("", "a") != -1 || strings::contains("", "a")) return 1;

    // Too-long patterns fail; same-length patterns must match every byte.
    if (strings::starts_with("abc", "abcd") || strings::ends_with("abc", "zabc") ||
        strings::index_of("abc", "abcd") != -1 || strings::contains("abc", "abcd")) return 2;
    if (!strings::starts_with("abc", "abc") || !strings::ends_with("abc", "abc") ||
        strings::index_of("abc", "abc") != 0 || !strings::contains("abc", "abc")) return 2;
    if (strings::starts_with("abc", "abd") || strings::ends_with("abc", "abd") ||
        strings::index_of("abc", "abd") != -1 || strings::contains("abc", "abd")) return 2;

    // A match elsewhere in the input is not a prefix or suffix match.
    if (!strings::starts_with("abcab", "abc") || !strings::ends_with("abcab", "cab")) return 3;
    if (strings::starts_with("abcab", "cab") || strings::ends_with("abcab", "abc")) return 3;

    // Overlapping candidates, first match among repeats, and last possible start.
    if (strings::index_of("aaab", "aab") != 1 || !strings::contains("aaab", "aab")) return 4;
    if (strings::index_of("aaaa", "aab") != -1 || strings::contains("aaaa", "aab")) return 4;
    if (strings::index_of("xababab", "aba") != 1 || !strings::contains("xababab", "aba")) return 4;
    if (strings::index_of("abcab", "abc") != 0 || strings::index_of("abcab", "cab") != 2 ||
        !strings::contains("abcab", "cab")) return 4;

    // Match through NUL and count byte offsets, including after a UTF-8 pair.
    string payload = "\xC3\xA9\0\x80\xFF";
    if (!strings::starts_with(payload, "\xC3\xA9\0\x80") ||
        strings::starts_with(payload, "\xC3\xA9\0\x81")) return 5;
    if (!strings::ends_with(payload, "\0\x80\xFF") || strings::ends_with(payload, "\0\x80\x7F")) return 5;
    if (strings::index_of(payload, "\0\x80") != 2 || !strings::contains(payload, "\0\x80") ||
        strings::index_of(payload, "\xFF") != 4 || !strings::contains(payload, "\xFF")) return 5;
    if (strings::index_of(payload, "\0\x81") != -1 || strings::contains(payload, "\0\x81")) return 5;

    // Ordering is by unsigned byte value; a shorter prefix sorts first.
    if (strings::compare("", "") != 0 || strings::compare("abc", "abc") != 0 ||
        strings::compare("\0", "\0") != 0 || strings::compare(payload, "\xC3\xA9\0\x80\xFF") != 0) return 6;
    if (strings::compare("", "a") != -1 || strings::compare("a", "") != 1 ||
        strings::compare("ab", "abc") != -1 || strings::compare("abc", "ab") != 1 ||
        strings::compare("\0", "\0\0") != -1) return 6;
    if (strings::compare("abc", "abd") != -1 || strings::compare("abd", "abc") != 1 ||
        strings::compare("ab\0", "ab") != 1 || strings::compare("ab\0c", "ab\0d") != -1) return 6;
    // NUL sorts first and high bytes sort after ASCII, by unsigned value.
    if (strings::compare("\0", "\x01") != -1 || strings::compare("a\0b", "a\x01b") != -1 ||
        strings::compare("", "\0") != -1) return 7;
    if (strings::compare("\x7f", "\x80") != -1 || strings::compare("\xFF", "a") != 1 ||
        strings::compare("\x80\x7f", "\x7f\xFF") != 1 || strings::compare("z", "\x80") != -1) return 7;
    if (strings::compare("a\xFF", "a") != 1 || strings::compare("\xC3\xA9", "\xC3\xB9") != -1) return 7;

    // Single-byte search over empty, single-byte, NUL and high-byte texts.
    if (strings::index_of_byte("", byte(97)) != -1 || strings::index_of_byte("", byte(0)) != -1) return 8;
    if (strings::index_of_byte("a", byte(97)) != 0 || strings::index_of_byte("a", byte(98)) != -1) return 8;
    if (strings::index_of_byte("abcabc", byte(98)) != 1 || strings::index_of_byte("abc", byte(99)) != 2) return 8;
    if (strings::index_of_byte(payload, byte(0)) != 2 || strings::index_of_byte(payload, byte(195)) != 0 ||
        strings::index_of_byte(payload, byte(255)) != 4 || strings::index_of_byte(payload, byte(65)) != -1) return 8;

    // Reverse single-byte search.
    if (strings::last_index_of_byte("", byte(97)) != -1) return 9;
    if (strings::last_index_of_byte("a", byte(97)) != 0 || strings::last_index_of_byte("a", byte(0)) != -1) return 9;
    if (strings::last_index_of_byte("abcabc", byte(98)) != 4 || strings::last_index_of_byte("abc", byte(97)) != 0) return 9;
    if (strings::last_index_of_byte("aaa", byte(97)) != 2 || strings::last_index_of_byte("abc", byte(99)) != 2) return 9;
    if (strings::last_index_of_byte(payload, byte(0)) != 2 || strings::last_index_of_byte(payload, byte(128)) != 3 ||
        strings::last_index_of_byte(payload, byte(255)) != 4) return 9;
    if (strings::last_index_of_byte("\0\0", byte(0)) != 1) return 9;

    // Last occurrence with repeated and overlapping candidates.
    if (strings::last_index_of("abcabc", "abc") != 3 || strings::last_index_of("abcabc", "bc") != 4 ||
        strings::last_index_of("abcabc", "a") != 3 || strings::last_index_of("abcabc", "c") != 5) return 10;
    if (strings::last_index_of("aaaa", "aa") != 2 || strings::last_index_of("aaaa", "aab") != -1 ||
        strings::last_index_of("xababab", "aba") != 3 || strings::last_index_of("abab", "ab") != 2) return 10;
    if (strings::last_index_of("aaab", "aab") != 1 || strings::last_index_of("aaab", "aa") != 1) return 10;
    if (strings::last_index_of("abc", "abcd") != -1 || strings::last_index_of("", "a") != -1 ||
        strings::last_index_of("abc", "abd") != -1 || strings::last_index_of("abc", "zabc") != -1) return 10;
    // An empty needle matches at the text length.
    if (strings::last_index_of("abc", "") != 3 || strings::last_index_of("", "") != 0 ||
        strings::last_index_of("a", "") != 1) return 11;
    // NUL and high bytes are ordinary bytes.
    if (strings::last_index_of(payload, "\x80") != 3 || strings::last_index_of(payload, "\xFF") != 4 ||
        strings::last_index_of(payload, "\0\x80\xFF") != 2 || strings::last_index_of(payload, "\xC3\xA9") != 0) return 11;
    if (strings::last_index_of("a\0b\0c", "\0") != 3 || strings::last_index_of("\0\0", "\0\0") != 0 ||
        strings::last_index_of("a\0b\0c", "b\0") != 2 || strings::last_index_of("abab", "ab") != 2) return 11;

    // Byte counts over empty, single, NUL and high-byte texts.
    if (strings::count_byte("", byte(97)) != 0 || strings::count_byte("a", byte(97)) != 1 ||
        strings::count_byte("a", byte(0)) != 0) return 12;
    if (strings::count_byte("aaa", byte(97)) != 3 || strings::count_byte("abcabc", byte(98)) != 2 ||
        strings::count_byte("abc", byte(100)) != 0) return 12;
    if (strings::count_byte(payload, byte(0)) != 1 || strings::count_byte(payload, byte(255)) != 1 ||
        strings::count_byte(payload, byte(128)) != 1 || strings::count_byte("\0\0", byte(0)) != 2) return 12;

    // Non-overlapping counts scan from the left; an empty needle counts zero.
    if (strings::count("aaaa", "aa") != 2 || strings::count("aaaaa", "aa") != 2 ||
        strings::count("aaaa", "a") != 4 || strings::count("aaaa", "aaa") != 1 ||
        strings::count("aaaa", "aaaaa") != 0 || strings::count("aaaa", "aaaa") != 1) return 13;
    if (strings::count("aaaa", "aab") != 0) return 13;
    if (strings::count("abc", "") != 0 || strings::count("", "") != 0 || strings::count("aaaa", "") != 0) return 13;
    if (strings::count("", "a") != 0 || strings::count("", "\0") != 0 || strings::count("ab", "abc") != 0) return 13;
    if (strings::count("abcabc", "abc") != 2 || strings::count("abcabc", "b") != 2 ||
        strings::count("abcabc", "bc") != 2 || strings::count("abcabc", "abcd") != 0) return 13;
    if (strings::count("xababab", "aba") != 1 || strings::count("ababab", "ab") != 3 ||
        strings::count("ababab", "ba") != 2 || strings::count("aaab", "aab") != 1) return 13;
    if (strings::count(payload, "\x80") != 1 || strings::count(payload, "\0") != 1 ||
        strings::count("a\0b\0c", "\0") != 2 || strings::count("\0\0\0", "\0\0") != 1 ||
        strings::count(payload, "\xC3\xA9\0\x80\xFF") != 1) return 13;
    if (strings::count("a", "a") != 1 || strings::count("a", "b") != 0) return 13;

    return 0;
}
