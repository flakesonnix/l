/* ASCII byte classification and case conversion. */
module std.ascii;

let case_offset: int = 32;

let between = fn(code: int, low: int, high: int): bool =>
    if code < low then false else code <= high;

let is_upper_code = fn(code: int): bool => between(code, 65, 90); /* A..Z */
let is_lower_code = fn(code: int): bool => between(code, 97, 122); /* a..z */

/* True for the uppercase letters A..Z. */
pub let is_upper = fn(value: byte): bool => is_upper_code(int(value));

/* True for the lowercase letters a..z. */
pub let is_lower = fn(value: byte): bool => is_lower_code(int(value));

pub let is_digit = fn(value: byte): bool => between(int(value), 48, 57);

pub let is_alpha = fn(value: byte): bool =>
    let code = int(value); in
    if is_upper_code(code) then true else is_lower_code(code);

pub let is_alnum = fn(value: byte): bool =>
    if is_alpha(value) then true else is_digit(value);

pub let is_space = fn(value: byte): bool =>
    let code = int(value); in
    if code == 32 then true else between(code, 9, 13);

/* True for the printable bytes 32..126, which include the space. */
pub let is_print = fn(value: byte): bool => between(int(value), 32, 126);

/* True for the printable bytes 33..126, which exclude the space. */
pub let is_graph = fn(value: byte): bool => between(int(value), 33, 126);

/* True for a printable byte that is neither alphanumeric nor the space. */
pub let is_punct = fn(value: byte): bool =>
    if is_graph(value) then !is_alnum(value) else false;

/* True for the bytes 0..31 and 127. */
pub let is_control = fn(value: byte): bool =>
    let code = int(value); in
    if code <= 31 then true else code == 127;

/* True for 0..9, a..f and A..F. */
pub let is_hex_digit = fn(value: byte): bool => digit_value(value) >= 0;

/* Returns 0..15 for a hexadecimal digit and -1 for any other byte. */
pub let digit_value = fn(value: byte): int =>
    let code = int(value); in
    if between(code, 48, 57) then code - 48 /* 0..9 */
    else if between(code, 65, 70) then code - 55 /* A..F */
    else if between(code, 97, 102) then code - 87 /* a..f */
    else -1;

pub let to_lower = fn(value: byte): byte =>
    let code = int(value); in
    if is_upper_code(code) then byte(code + case_offset) else value;

pub let to_upper = fn(value: byte): byte =>
    let code = int(value); in
    if is_lower_code(code) then byte(code - case_offset) else value;
