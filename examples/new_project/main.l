module app.main;

import app.math as math;
import app.greeting as greeting;

pub let main = fn(): int =>
    if greeting::greet(greeting::name) == "Hello from L"
    then int(math::scale(byte(math::sum(6)), math::factor))
    else 0;
