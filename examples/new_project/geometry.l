module app.geometry;

pub type Point = {
    x: int;
    y: int;
};

pub let point = fn(x: int, y: int): Point => Point { y = y; x = x; };
pub let distance_squared = fn(p: Point): int => p.x * p.x + p.y * p.y;
