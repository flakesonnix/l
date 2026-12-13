module app.points_demo;

import app.geometry as geometry;

pub let main = fn(): int =>
    let p: geometry::Point = geometry::point(4, 5); in
    geometry::distance_squared(p) + 1;
