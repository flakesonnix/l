/* Standard integer math helpers. */
module std.math;

/* Returns the smaller of a and b. */
pub int min(int a, int b) {
    if (a < b) return a;
    return b;
}

/* Returns the larger of a and b. */
pub int max(int a, int b) {
    if (a > b) return a;
    return b;
}

/* Returns -1 for negative values, 0 for zero, and 1 for positive values. */
pub int sign(int value) {
    if (value < 0) return -1;
    if (value > 0) return 1;
    return 0;
}

/* Limits value to the inclusive bounds, swapping them if reversed. */
pub int clamp(int value, int lower, int upper) {
    if (lower > upper) {
        int previous_lower = lower;
        lower = upper;
        upper = previous_lower;
    }
    if (value < lower) return lower;
    if (value > upper) return upper;
    return value;
}
