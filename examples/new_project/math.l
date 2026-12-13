module app.math;

pub let sum = fn(n: int): int => if n == 0 then 0 else n + sum(n - 1);
