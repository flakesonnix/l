/* ASCII byte classification and case conversion. */
module std.ascii;

let case_offset: int = 32;

let between = fn(code: int, low: int, high: int): bool =>
    if code < low then false else code <= high;

let is_upper = fn(code: int): bool => between(code, 65, 90); /* A..Z */
let is_lower = fn(code: int): bool => between(code, 97, 122); /* a..z */

pub let is_digit = fn(value: byte): bool => between(int(value), 48, 57);

pub let is_alpha = fn(value: byte): bool =>
    let code = int(value); in
    if is_upper(code) then true else is_lower(code);

pub let is_alnum = fn(value: byte): bool =>
    if is_alpha(value) then true else is_digit(value);

pub let is_space = fn(value: byte): bool =>
    let code = int(value); in
    if code == 32 then true else between(code, 9, 13);

pub let to_lower = fn(value: byte): byte =>
    let code = int(value); in
    if is_upper(code) then byte(code + case_offset) else value;

pub let to_upper = fn(value: byte): byte =>
    let code = int(value); in
    if is_lower(code) then byte(code - case_offset) else value;
