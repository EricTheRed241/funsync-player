//! Which file names count as videos: what the library scan pairs with scripts
//! (`LIBRARY_EXTS`), and the narrower set the scouts download and count
//! (`VIDEO_EXTS`).

use std::path::Path;

/// Media the library scan pairs with scripts (funsync-server `scan`,
/// `VIDEO_EXTS` in shared/library-scan.js): videos and audio.
pub const LIBRARY_EXTS: &[&str] = &[
    "mp4", "m4v", "mkv", "webm", "avi", "mov", "mp3", "wav", "ogg", "flac", "m4a",
];

/// Videos the scouts count (`isVideoName` in scripts/eroscripts-scout-lib.mjs).
pub const VIDEO_EXTS: &[&str] = &["mp4", "m4v", "mkv", "webm", "mov"];

/// Whether `name` ends in one of [`VIDEO_EXTS`] (any case).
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
