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

    return 0;
}
