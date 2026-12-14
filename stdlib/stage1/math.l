/* Standard integer math helpers. */
module std.math;

/* Returns the smaller of a and b. */
pub let min = fn(a: int, b: int): int => if a < b then a else b;

/* Returns the larger of a and b. */
pub let max = fn(a: int, b: int): int => if a > b then a else b;

/* Returns -1 for negative values, 0 for zero, and 1 for positive values. */
pub let sign = fn(value: int): int =>
    if value < 0 then -1 else if value > 0 then 1 else 0;

/* Limits value to the inclusive bounds, swapping them if reversed. */
pub let clamp = fn(value: int, lower: int, upper: int): int =>
    let low = min(lower, upper); high = max(lower, upper); in
    if value < low then low else if value > high then high else value;
