module app.geometry;

pub type Position = Point;

pub type Point = {
    x: Count;
    y: Count;
};

type Count = int;

pub let point = fn(x: Count, y: Count): Position => Position { y = y; x = x; };
pub let distance_squared = fn(p: Point): Count => p.x * p.x + p.y * p.y;
