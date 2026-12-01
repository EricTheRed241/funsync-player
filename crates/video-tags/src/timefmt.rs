//! ISO-8601 UTC timestamps in the shape of JavaScript's `toISOString()`
//! (`2026-11-04T12:00:00.000Z`), so the app and the CLIs write the same form,
//! reading them back, and the civil-date arithmetic under both (Howard
//! Hinnant's algorithms, proleptic Gregorian).

use std::time::{SystemTime, UNIX_EPOCH};

/// The current time.
pub fn now_iso() -> String {
    iso_utc(SystemTime::now())
}

/// Milliseconds since 1970 now.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Format a time as `YYYY-MM-DDTHH:MM:SS.mmmZ` (UTC). Times before 1970
/// (a broken clock) read as 1970-01-01.
pub fn iso_utc(t: SystemTime) -> String {
    iso_ms(t.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64)
}

/// Format milliseconds since 1970 as `YYYY-MM-DDTHH:MM:SS.mmmZ` (UTC):
/// `new Date(ms).toISOString()`.
pub fn iso_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (y, m, day) = civil_from_days(secs.div_euclid(86_400));
    let rem = secs.rem_euclid(86_400);
    format!(
        "{y:04}-{m:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        ms.rem_euclid(1000)
    )
}

/// Milliseconds since 1970 of an ISO time
/// `YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]` (no zone = UTC; digits past the
/// milliseconds are dropped).
pub fn parse_iso(s: &str) -> Option<i64> {
    let day = day_of(s)?;
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    if !matches!(s.as_bytes().get(10), Some(b'T' | b' ')) {
        return None;
    }
    let (h, m, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let mut rest = s.get(19..)?;
    let mut ms = 0;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.bytes().take_while(u8::is_ascii_digit).count();
        let first3 = &frac[..digits.min(3)];
        ms = first3.parse::<i64>().unwrap_or(0) * 10_i64.pow(3 - first3.len() as u32);
        rest = &frac[digits..];
    }
    let offset_min = match rest.as_bytes().first() {
        None | Some(b'Z') => 0,
        Some(sign @ (b'+' | b'-')) => {
            let (oh, om) = (
                rest.get(1..3)?.parse::<i64>().ok()?,
                rest.get(4..6)?.parse::<i64>().ok()?,
            );
            let off = oh * 60 + om;
            if *sign == b'+' { off } else { -off }
        }
        _ => return None,
    };
    Some(((day * 86_400 + h * 3600 + m * 60 + sec) - offset_min * 60) * 1000 + ms)
}

/// Days since 1970-01-01 of a date or time starting `YYYY-MM-DD`; None otherwise.
pub fn day_of(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(days_from_civil(y, m, d))
}

/// Days since 1970-01-01 → (year, month, day) (`civil_from_days`).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

/// (year, month, day) → days since 1970-01-01 (`days_from_civil`).
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn matches_javascript_to_iso_string() {
        assert_eq!(iso_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_ms(1_793_793_600_123), "2026-11-04T12:00:00.123Z");
        assert_eq!(iso_ms(951_868_799_999), "2000-02-29T23:59:59.999Z");
        let at = |ms| UNIX_EPOCH + Duration::from_millis(ms);
        assert_eq!(iso_utc(at(1_793_793_600_123)), "2026-11-04T12:00:00.123Z");
    }

    #[test]
    fn parses_back() {
        for ms in [0, 1_793_793_600_123, 951_868_799_999] {
            assert_eq!(parse_iso(&iso_ms(ms)), Some(ms));
        }
        assert_eq!(parse_iso("2026-11-04T12:00:00Z"), Some(1_793_793_600_000));
        assert_eq!(parse_iso("2026-11-04T12:00:00"), Some(1_793_793_600_000));
        assert_eq!(parse_iso("2026-11-04T12:00:00.5Z"), Some(1_793_793_600_500));
        assert_eq!(
            parse_iso("2026-11-04T12:00:00.123456Z"),
            Some(1_793_793_600_123)
        );
        assert_eq!(parse_iso("1970-01-01T01:00:00+01:00"), Some(0));
        assert_eq!(parse_iso("1970-01-01T00:00:00-00:30"), Some(1_800_000));
        for bad in [
            "",
            "2026-11-04",
            "2026-11-04T12",
            "2026-13-04T12:00:00Z",
            "2026-11-04T12:00:00Q",
            "x",
        ] {
            assert_eq!(parse_iso(bad), None, "{bad}");
        }
    }

    #[test]
    fn days_of_dates() {
        assert_eq!(day_of("1970-01-01"), Some(0));
        assert_eq!(day_of("2026-11-26T23:59:59Z"), Some(20_783));
        assert_eq!(
            day_of("2024-03-01"),
            Some(day_of("2024-02-29").unwrap() + 1)
        );
        assert_eq!(days_from_civil(1969, 12, 31), -1);
        for bad in ["", "2026-11", "2026/11/26", "2026-13-01", "nope"] {
            assert_eq!(day_of(bad), None, "{bad}");
        }
    }
}
