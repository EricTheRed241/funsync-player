//! The library drive's free space. The library drive keeps `disk.minFreePercent` (5) of its
//! size free and warns below `disk.warnFreePercent` (10) (the shared preferences,
//! `shared/content-preferences.json`, embedded at compile time). A right swipe queues a
//! download, so the download tabs stop swiping while the drive holding the library sources
//! (config.json) is under the minimum. Measured with `df` (crate::free_space::drives) on every
//! request; with sources on several drives, the one with the smallest share free counts. The
//! Free space tab's marks are never refused: deleting is how the drive gets room again. GB
//! here are 10^9 bytes, as everywhere on the page.

use crate::free_space::{self, Drive};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub(crate) const SHARED: &str = include_str!("../../../shared/content-preferences.json");

#[derive(Deserialize)]
struct Shared {
    disk: DiskLimits,
}

/// `disk` in the shared preferences: percent of the drive's size to keep free, and to warn under.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskLimits {
    pub min_free_percent: f64,
    pub warn_free_percent: f64,
}

impl DiskLimits {
    /// Bytes a drive of `total` bytes keeps free (downloads never go below, swipes stop under).
    pub fn min_free_bytes(&self, total: u64) -> u64 {
        (total as f64 * self.min_free_percent / 100.0) as u64
    }

    /// Bytes under which a drive of `total` bytes is low (a warning only).
    pub fn warn_free_bytes(&self, total: u64) -> u64 {
        (total as f64 * self.warn_free_percent / 100.0) as u64
    }
}

/// `disk` from shared/content-preferences.json.
pub fn limits() -> Result<DiskLimits, String> {
    let shared: Shared = serde_json::from_str(SHARED)
        .map_err(|e| format!("shared/content-preferences.json: {e}"))?;
    let d = shared.disk;
    let ok = |p: f64| p.is_finite() && (0.0..100.0).contains(&p);
    if !(ok(d.min_free_percent) && ok(d.warn_free_percent)) {
        return Err(
            "content-preferences.json: disk.minFreePercent and disk.warnFreePercent must be 0 to under 100"
                .into(),
        );
    }
    Ok(d)
}

/// What the page shows and the swipe routes obey (`GET /api/drive`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The library drive with the smallest share free; None when no source is mounted (then a
    /// line in `problems`).
    pub drive: Option<Drive>,
    /// Swiping stops below this (`disk.minFreePercent` of the drive); None without a drive or
    /// when the preferences can't be read.
    pub min_free_bytes: Option<u64>,
    /// Below this the drive is low (`disk.warnFreePercent`); None as `min_free_bytes`.
    pub warn_free_bytes: Option<u64>,
    pub min_free_percent: Option<f64>,
    pub warn_free_percent: Option<f64>,
    /// The drive has less than `min_free_bytes` free: post and scene swipes are refused.
    pub full: bool,
    /// The drive has less than `warn_free_bytes` free: a warning only.
    pub low: bool,
    pub problems: Vec<String>,
}

/// Read config.json from `user_data` and measure the drives of its library sources.
pub fn status(user_data: &Path) -> Status {
    let mut problems = Vec::new();
    let drives = match video_tags::config::read(user_data) {
        Ok(config) => free_space::drives(&config.sources),
        Err(e) => {
            problems.push(e);
            Vec::new()
        }
    };
    if drives.is_empty() && problems.is_empty() {
        problems.push("no library source is mounted".into());
    }
    let limits = limits().map_err(|e| problems.push(e)).ok();
    judge(drives, limits, problems)
}

/// The free share of `d` (0 for a drive of no size).
fn share(d: &Drive) -> f64 {
    if d.total == 0 {
        0.0
    } else {
        d.free as f64 / d.total as f64
    }
}

/// The tightest of `drives` (smallest free/total), and whether it's under the limits (never
/// full or low without them).
pub fn judge(drives: Vec<Drive>, limits: Option<DiskLimits>, problems: Vec<String>) -> Status {
    let drive = drives
        .into_iter()
        .min_by(|a, b| share(a).total_cmp(&share(b)));
    let min_free = limits
        .zip(drive.as_ref())
        .map(|(l, d)| l.min_free_bytes(d.total));
    let warn_free = limits
        .zip(drive.as_ref())
        .map(|(l, d)| l.warn_free_bytes(d.total));
    let below = |limit: Option<u64>| matches!((&drive, limit), (Some(d), Some(m)) if d.free < m);
    Status {
        full: below(min_free),
        low: below(warn_free),
        min_free_bytes: min_free,
        warn_free_bytes: warn_free,
        min_free_percent: limits.map(|l| l.min_free_percent),
        warn_free_percent: limits.map(|l| l.warn_free_percent),
        drive,
        problems,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GB: u64 = 1_000_000_000;
    const LIMITS: DiskLimits = DiskLimits {
        min_free_percent: 5.0,
        warn_free_percent: 10.0,
    };

    fn d(mount: &str, free: u64, total: u64) -> Drive {
        Drive {
            mount: mount.into(),
            free,
            total,
        }
    }

    #[test]
    fn the_shared_limits_are_5_and_10_percent() {
        assert_eq!(limits().unwrap(), LIMITS);
        assert_eq!(LIMITS.min_free_bytes(2000 * GB), 100 * GB);
        assert_eq!(LIMITS.warn_free_bytes(2000 * GB), 200 * GB);
    }

    #[test]
    fn the_tightest_share_decides_and_full_is_strictly_below_the_limit() {
        // /b has more GB free but a smaller share.
        let s = judge(
            vec![d("/a", 80 * GB, 500 * GB), d("/b", 90 * GB, 2000 * GB)],
            Some(LIMITS),
            vec![],
        );
        assert_eq!(s.drive.as_ref().unwrap().mount, "/b");
        assert_eq!(
            (s.full, s.low, s.min_free_bytes, s.warn_free_bytes),
            (true, true, Some(100 * GB), Some(200 * GB))
        );
        let one = |free| judge(vec![d("/a", free, 1000 * GB)], Some(LIMITS), vec![]);
        assert_eq!((one(50 * GB).full, one(50 * GB).low), (false, true));
        assert!(one(50 * GB - 1).full);
        assert_eq!((one(100 * GB).full, one(100 * GB).low), (false, false));
        assert!(one(100 * GB - 1).low);
        // No drive measured, or no limits: swiping stays on.
        assert!(!judge(vec![], Some(LIMITS), vec![]).full);
        let s = judge(vec![d("/a", 0, GB)], None, vec![]);
        assert_eq!((s.full, s.low, s.min_free_bytes), (false, false, None));
    }

    #[test]
    fn measures_the_sources_in_config() {
        let dir = std::env::temp_dir().join(format!("scout-report-drive-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let lib = dir.join("Library Source");
        std::fs::create_dir_all(&lib).unwrap();
        let config = serde_json::json!({"settings": {"library": {"sources": [
            {"path": lib.to_str().unwrap()}, {"path": dir.join("unplugged").to_str().unwrap()}
        ]}}});
        std::fs::write(dir.join("config.json"), config.to_string()).unwrap();
        let s = status(&dir);
        let drive = s.drive.expect("the temp dir's drive");
        assert!(drive.total > 0 && drive.free <= drive.total);
        assert_eq!(s.min_free_bytes, Some(LIMITS.min_free_bytes(drive.total)));
        assert_eq!(s.problems, Vec::<String>::new());

        std::fs::remove_dir_all(&lib).unwrap();
        let s = status(&dir);
        assert_eq!((s.drive.is_none(), s.full), (true, false));
        assert_eq!(s.problems, ["no library source is mounted"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
