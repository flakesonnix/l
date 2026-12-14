module app.config_demo;

import app.config as config;

let matches = fn(value: config::Config, workers: int, port: int, verbose: bool): bool =>
    if value.workers != workers then false
    else if value.port != port then false
    else value.verbose == verbose;

pub let main = fn(): int =>
    let base: config::Config = config::defaults();
        dev: config::Config = config::for_profile("development", 12);
        fallback: config::Config = config::for_profile("unknown", 12);
    in if !matches(base, 4, 8080, false) then 1
       else if !matches(dev, 8, 8080, true) then 2
       else if !matches(fallback, 4, 8080, false) then 3
       else 0;
