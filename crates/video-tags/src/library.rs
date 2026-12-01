//! Which file names the scouts count as videos (`isVideoName` in
//! scripts/eroscripts-scout-lib.mjs).

use std::path::Path;

/// Videos the scouts count (`isVideoName` in scripts/eroscripts-scout-lib.mjs).
pub const VIDEO_EXTS: &[&str] = &["mp4", "m4v", "mkv", "webm", "mov"];

pub fn is_video_name(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| VIDEO_EXTS.iter().any(|v| e.eq_ignore_ascii_case(v)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_names_like_the_scouts() {
        assert!(is_video_name("a.mp4") && is_video_name("b.MKV") && is_video_name("c.mov"));
        assert!(!is_video_name("a.funscript") && !is_video_name("mp4"));
    }
}
