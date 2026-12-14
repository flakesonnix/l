module app.math;

pub let factor: byte = byte(offset + 1);
let offset = 1;

pub let scale = fn(n: byte, multiplier: byte): byte => byte(int(n) * int(multiplier));
pub let sum = fn(n: int): int => if n == 0 then 0 else n + sum(n - 1);
