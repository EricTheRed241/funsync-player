//! Room on the library drive for a download (the scouts' `--fetch`): the drive must keep
//! `disk.minFreePercent` (5) of its size free (shared/content-preferences.json,
//! `scout_report::drive::limits`) after the download, so `free − size ≥ 5% of total`; a size
//! that isn't known needs `free ≥ 5% of total`. These fetches download one video at a time,
//! so nothing else of the run is in flight when a download starts. A drive `df` can't measure
//! lets the download go. A video that doesn't fit is left for later (the fetch goes on with
//! the next, which may be smaller, and exits 2); scripts are too small to check. GB are 10^9
//! bytes, as on the swipe page.
//!
//! A download that can wait (an SLR video without its script) keeps the drive's spare room
//! instead: `disk.warnFreePercent` (10) free after it ([`gate_spare`]), so it never takes the
//! space of the downloads that come complete.

use scout_report::drive::DiskLimits;
use std::io::Write;
use std::path::Path;

/// Canned-network runs (tests) take the free bytes from this variable instead of `df`
/// (unset: not measured); see [`gate`].
pub const FAKE_FREE_ENV: &str = "FUNSYNC_FAKE_FREE_BYTES";
/// With [`FAKE_FREE_ENV`], the drive's size (unset: [`FAKE_TOTAL_DEFAULT`]).
pub const FAKE_TOTAL_ENV: &str = "FUNSYNC_FAKE_TOTAL_BYTES";
/// 1 TB: 5% is 50 GB.
pub const FAKE_TOTAL_DEFAULT: u64 = 1_000_000_000_000;

/// Free and total bytes of a drive.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Space {
    pub free: u64,
    pub total: u64,
}

fn measured(dir: &Path) -> Option<Space> {
    scout_report::free_space::drives(&[dir.to_path_buf()])
        .into_iter()
        .map(|d| Space {
            free: d.free,
            total: d.total,
        })
        .next()
}

/// Whether a download of `bytes` (None: size unknown) into `dir` leaves the library drive
/// its minimum free space; the reason when it doesn't. `dir` must exist to be measured.
pub fn room(dir: &Path, bytes: Option<u64>) -> Result<(), String> {
    verdict(dir, bytes, false, false)
}

/// [`room`], keeping the warning line free rather than the minimum when `spare`; with canned
/// network (`fake`, tests) the free space comes from [`FAKE_FREE_ENV`] and
/// [`FAKE_TOTAL_ENV`] rather than the real drive.
pub fn verdict(dir: &Path, bytes: Option<u64>, fake: bool, spare: bool) -> Result<(), String> {
    let mut limits = scout_report::drive::limits()?;
    if spare {
        limits.min_free_percent = limits.warn_free_percent;
    }
    let space = if fake { fake_space() } else { measured(dir) };
    room_with(space, limits, bytes)
}

/// The free space a canned-network run (tests) takes: [`FAKE_FREE_ENV`] and
/// [`FAKE_TOTAL_ENV`]; None when the free bytes aren't set.
fn fake_space() -> Option<Space> {
    let var = |name| {
        std::env::var(name)
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
    };
    Some(Space {
        free: var(FAKE_FREE_ENV)?,
        total: var(FAKE_TOTAL_ENV).unwrap_or(FAKE_TOTAL_DEFAULT),
    })
}

/// The check a fetch makes before a video download into `dir`, under the item's header
/// line: whether to download it. Not enough room prints `  skipped: not enough disk space
/// (…); left for later` and gives false; a dry run prints the result either way and gives
/// true. With canned network (`fake`, tests) the free space comes from [`FAKE_FREE_ENV`] and
/// [`FAKE_TOTAL_ENV`] rather than the real drive.
pub fn gate(
    dir: &Path,
    bytes: Option<u64>,
    fake: bool,
    dry_run: bool,
    out: &mut dyn Write,
) -> std::io::Result<bool> {
    report(verdict(dir, bytes, fake, false), dry_run, out)
}

/// [`gate`] for a download that can wait: it keeps the drive's spare room.
pub fn gate_spare(
    dir: &Path,
    bytes: Option<u64>,
    fake: bool,
    dry_run: bool,
    out: &mut dyn Write,
) -> std::io::Result<bool> {
    report(verdict(dir, bytes, fake, true), dry_run, out)
}

fn report(
    verdict: Result<(), String>,
    dry_run: bool,
    out: &mut dyn Write,
) -> std::io::Result<bool> {
    match (verdict, dry_run) {
        (Ok(()), false) => Ok(true),
        (Ok(()), true) => writeln!(out, "  disk space: enough").map(|()| true),
        (Err(why), true) => {
            writeln!(out, "  disk space: {why}; a real run leaves it for later").map(|()| true)
        }
        (Err(why), false) => writeln!(out, "  skipped: {why}; left for later").map(|()| false),
    }
}

/// The rule itself: the drive's `space` (None: not measured, allowed), `limits` (the share to
/// keep free), `bytes` the download's size (None: unknown).
pub fn room_with(
    space: Option<Space>,
    limits: DiskLimits,
    bytes: Option<u64>,
) -> Result<(), String> {
    let Some(Space { free, total }) = space else {
        return Ok(());
    };
    let min = limits.min_free_bytes(total);
    let need = min.saturating_add(bytes.unwrap_or(0));
    if free >= need {
        return Ok(());
    }
    let pct = limits.min_free_percent;
    Err(match bytes {
        Some(_) => format!(
            "not enough disk space ({} free, {} needed to keep {pct}% ({}) free)",
            gb(free),
            gb(need),
            gb(min)
        ),
        None => format!(
            "not enough disk space ({} free, size unknown, under the {pct}% ({}) to keep free)",
            gb(free),
            gb(min)
        ),
    })
}

/// `48.3 GB`, `50 GB`.
fn gb(bytes: u64) -> String {
    let s = format!("{:.1}", bytes as f64 / 1e9);
    format!("{} GB", s.strip_suffix(".0").unwrap_or(&s))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: u64 = 50_000_000_000;
    const LIMITS: DiskLimits = DiskLimits {
        min_free_percent: 5.0,
        warn_free_percent: 10.0,
    };

    fn space(free: u64) -> Option<Space> {
        Some(Space {
            free,
            total: FAKE_TOTAL_DEFAULT,
        })
    }

    #[test]
    fn a_download_fits_when_5_percent_stays_free() {
        let size = 3_000_000_000;
        // Exactly the minimum left after it.
        assert_eq!(room_with(space(MIN + size), LIMITS, Some(size)), Ok(()));
        // One byte short.
        assert_eq!(
            room_with(space(MIN + size - 1), LIMITS, Some(size)),
            Err("not enough disk space (53 GB free, 53 GB needed to keep 5% (50 GB) free)".into())
        );
        assert_eq!(
            room_with(space(48_300_000_000), LIMITS, Some(size)),
            Err(
                "not enough disk space (48.3 GB free, 53 GB needed to keep 5% (50 GB) free)".into()
            )
        );
        // A smaller one may still fit.
        assert_eq!(
            room_with(space(MIN + size - 1), LIMITS, Some(size / 2)),
            Ok(())
        );
        // A bigger drive keeps more.
        let big = Some(Space {
            free: 90_000_000_000,
            total: 2_000_000_000_000,
        });
        assert_eq!(
            room_with(big, LIMITS, Some(size)),
            Err(
                "not enough disk space (90 GB free, 103 GB needed to keep 5% (100 GB) free)".into()
            )
        );
    }

    #[test]
    fn an_unknown_size_needs_the_minimum_free() {
        assert_eq!(room_with(space(MIN), LIMITS, None), Ok(()));
        assert_eq!(
            room_with(space(MIN - 1), LIMITS, None),
            Err(
                "not enough disk space (50 GB free, size unknown, under the 5% (50 GB) to keep free)"
                    .into()
            )
        );
    }

    #[test]
    fn an_unmeasured_drive_lets_it_go() {
        assert_eq!(room_with(None, LIMITS, Some(u64::MAX)), Ok(()));
        assert_eq!(room_with(None, LIMITS, None), Ok(()));
        // A folder df can't measure (missing) is allowed too.
        assert_eq!(
            room(Path::new("/nonexistent/slr-scout-disk"), Some(1)),
            Ok(())
        );
    }

    #[test]
    fn a_huge_size_does_not_overflow() {
        assert!(room_with(space(u64::MAX - 1), LIMITS, Some(u64::MAX)).is_err());
    }
}
