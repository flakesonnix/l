module app.math;

import std.math as math;

int main() {
    int min_int = -2147483648;
    int max_int = 2147483647;

    if (math::min(min_int, max_int) != min_int ||
        math::min(max_int, min_int) != min_int ||
        math::min(7, 7) != 7) return 1;

    if (math::max(min_int, max_int) != max_int ||
        math::max(max_int, min_int) != max_int ||
        math::max(-7, -7) != -7) return 2;

    if (math::sign(min_int) != -1 || math::sign(-7) != -1 ||
        math::sign(0) != 0 ||
        math::sign(7) != 1 || math::sign(max_int) != 1) return 3;

    if (math::clamp(min_int, -4, 6) != -4 ||
        math::clamp(-4, -4, 6) != -4 ||
        math::clamp(2, -4, 6) != 2 ||
        math::clamp(6, -4, 6) != 6 ||
        math::clamp(max_int, -4, 6) != 6 ||
        math::clamp(0, min_int, max_int) != 0) return 4;

    if (math::clamp(min_int, 3, 3) != 3 ||
        math::clamp(3, 3, 3) != 3 ||
        math::clamp(max_int, 3, 3) != 3) return 5;

    if (math::clamp(min_int, 6, -4) != -4 ||
        math::clamp(-4, 6, -4) != -4 ||
        math::clamp(2, 6, -4) != 2 ||
        math::clamp(6, 6, -4) != 6 ||
        math::clamp(max_int, 6, -4) != 6 ||
        math::clamp(0, max_int, min_int) != 0) return 6;

    return 0;
}
