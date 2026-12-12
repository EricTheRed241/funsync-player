//! Card-sized copies of the hosts' pictures the deck's cards show (user, 2026-12-12: "lots of
//! buffering on loading card thumbnails; I'm okay reducing thumbnail quality"): forum uploads
//! are often multi-MB animated GIFs and WebPs, scene stills 2000 px JPEGs, where a card shows
//! a picture at most about 800 CSS px wide. `npm run deck:pictures` (crates/deck-pictures),
//! which downloads each picture to check it anyway, writes one JPEG per picture into
//! `<userData>/deck-thumbs/<key>.jpg` (key: url_key of the picture's URL): its first frame, at
//! most MAX_SIDE px to a side, JPEG quality QUALITY, and drops those of pictures no card shows
//! any more. A dealt card lists such a picture as its copy (`thumbs/<key>.jpg`, served at
//! `/thumbs/<key>.jpg` and nowhere else; crate::deck::card_images); a picture without one yet
//! stays the host's URL.

use std::path::{Path, PathBuf};

pub const DIR: &str = "deck-thumbs";
/// Longest side of a copy (px): a card is about 375 CSS px wide on a phone and up to 820 on a
/// desktop, and most pictures it shows (frames of 480p streams, forum GIFs) have less.
pub const MAX_SIDE: u32 = 960;
/// JPEG quality as ffmpeg's `-q:v` (2 best … 31): 6 is about quality 75.
pub const QUALITY: u32 = 6;

/// A picture URL's key: its FNV-1a hash, 16 hex digits.
pub fn url_key(url: &str) -> String {
    let h = url.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{h:016x}")
}

/// The copy of picture `url` in `user_data` (it may not exist).
pub fn file(user_data: &Path, url: &str) -> PathBuf {
    user_data.join(DIR).join(format!("{}.jpg", url_key(url)))
}

/// Whether a card's picture is a host's (an http(s) URL), the kind that gets a copy.
pub fn is_remote(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

/// The URL a card lists for a host's picture `url` when its copy exists (`thumbs/<key>.jpg`,
/// relative like the frames'), else None.
pub fn served(user_data: &Path, url: &str) -> Option<String> {
    let key = url_key(url);
    (is_remote(url) && user_data.join(DIR).join(format!("{key}.jpg")).is_file())
        .then(|| format!("thumbs/{key}.jpg"))
}

/// The file a request path names: `/thumbs/<16 lower-case hex digits>.jpg`, else None.
pub fn file_for(user_data: &Path, path: &str) -> Option<PathBuf> {
    let name = path.strip_prefix("/thumbs/")?;
    let key = name.strip_suffix(".jpg")?;
    (key.len() == 16 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .then(|| user_data.join(DIR).join(name))
}

/// ffmpeg's arguments to write the copy of picture file `input` to `out` (a JPEG): its first
/// frame (a GIF's or an animated WebP's too), scaled down to fit MAX_SIDE × MAX_SIDE.
pub fn ffmpeg_args(input: &Path, out: &Path) -> Vec<std::ffi::OsString> {
    let fit = format!(
        "scale='min({MAX_SIDE},iw)':'min({MAX_SIDE},ih)':force_original_aspect_ratio=decrease"
    );
    let mut args: Vec<std::ffi::OsString> = ["-v", "error", "-nostdin", "-y", "-i"]
        .map(Into::into)
        .to_vec();
    args.push(input.into());
    for a in [
        "-frames:v",
        "1",
        "-vf",
        &fit,
        "-q:v",
        &QUALITY.to_string(),
        "-f",
        "mjpeg",
    ] {
        args.push(a.into());
    }
    args.push(out.into());
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_by_key_served_by_that_name_only() {
        let ud = std::env::temp_dir().join(format!("scout-report-thumbs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&ud);
        let url = "https://eroscripts-discourse.eroscripts.com/original/4X/a/b/c/abc.gif";
        let key = url_key(url);
        assert_eq!(key.len(), 16);
        assert_ne!(key, url_key("https://x/other.gif"));
        // No copy yet: the host's URL stays.
        assert_eq!(served(&ud, url), None);
        std::fs::create_dir_all(ud.join(DIR)).unwrap();
        std::fs::write(file(&ud, url), b"jpeg").unwrap();
        let local = format!("thumbs/{key}.jpg");
        assert_eq!(served(&ud, url).as_deref(), Some(local.as_str()));
        assert_eq!(file_for(&ud, &format!("/{local}")), Some(file(&ud, url)));
        // Local pictures never get one, whatever is on disk.
        std::fs::write(file(&ud, "frames/eroscripts/1/25.jpg"), b"jpeg").unwrap();
        assert_eq!(served(&ud, "frames/eroscripts/1/25.jpg"), None);
        for bad in [
            "/thumbs/",
            "/thumbs/abc.jpg",
            "/thumbs/0123456789ABCDEF.jpg",
            "/thumbs/0123456789abcdef.png",
            "/thumbs/0123456789abcdef.jpg/",
            "/thumbs/../0123456789abcdef.jpg",
            "/thumbs/0123456789abcde/.jpg",
            "/thumbs/0123456789abcdef0.jpg",
            "/x/thumbs/0123456789abcdef.jpg",
        ] {
            assert_eq!(file_for(&ud, bad), None, "{bad}");
        }
        let _ = std::fs::remove_dir_all(&ud);
    }
}
