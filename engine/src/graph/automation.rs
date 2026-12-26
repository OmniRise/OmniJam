//! Linear automation of track gain (v0.1: gain only). Values interpolate
//! linearly between sorted (seconds, value) points and clamp at the ends.

#[derive(Clone, Debug, Default)]
pub struct Automation {
    /// Sorted ascending by time in seconds.
    points: Vec<(f64, f32)>,
}

impl Automation {
    pub fn new(mut points: Vec<(f64, f32)>) -> Self {
        points.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        Self { points }
    }

    pub fn is_empty(&self) -> bool {
        self.points.is_empty()
    }

    /// Interpolated value at `t` seconds; `None` when there are no points.
    pub fn value_at(&self, t: f64) -> Option<f32> {
        let (first_t, first_v) = self.points.first()?;
        if t <= *first_t {
            return Some(*first_v);
        }
        let (last_t, last_v) = self.points.last().copied()?;
        if t >= last_t {
            return Some(last_v);
        }
        let idx = self.points.partition_point(|p| p.0 <= t);
        let (t0, v0) = self.points[idx - 1];
        let (t1, v1) = self.points[idx];
        let a = ((t - t0) / (t1 - t0)) as f32;
        Some(v0 + (v1 - v0) * a)
    }
}
