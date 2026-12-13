module app.main;

import app.math as math;

pub let main = fn(): int => int(math::scale(byte(math::sum(6)), math::factor));
