//! What `deck:pictures` (crates/deck-pictures) found out about the deck's pictures, in
//! `<userData>/deck-picture-checks.json` (FILE): per picture, by the URL its card lists, whether
//! it's broken (its host answered 404 or 410, or it isn't a picture), its size, whether it is
//! blank (one colour: a black frame, a corrupt thumbnail) and its fingerprint (`hash`, a
//! difference hash, and `gray`, its 8 × 8 grey levels). A dealt card leaves out the pictures
//! that are broken, blank or strips (STRIP_RATIO: a script's heatmap, a banner), and those that
//! look the same as one it shows before them (same_picture: a looping video's frames);
//! pictures nobody checked yet stay.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

pub const FILE: &str = "deck-picture-checks.json";
pub const BACKUP: &str = "deck-picture-checks.json.bak";
pub const VERSION: u64 = 1;
/// A picture this many times wider than tall, or taller than wide, is a strip, not a scene
/// (scene pictures stay under 3:1; script heatmaps are over 6:1).
pub const STRIP_RATIO: u32 = 4;
/// A picture whose grey levels (64 × 64) spread less than this is one colour…
pub const BLANK_SPREAD: f64 = 5.0;
/// …and so is one whose 8 × 8 blocks are all within this many levels of each other: fine
/// stripes, PMVHaven's corrupt timeline stills (real pictures differ by 14 and more).
pub const BLANK_BLOCKS: u8 = 4;
/// Two pictures are the same when their difference hashes differ in at most this many bits…
pub const SAME_BITS: u32 = 5;
/// …and their 8 × 8 grey levels by at most this much on average (12 also took two different
/// pictures with wide black bars for one).
pub const SAME_GRAY: u32 = 8;
/// The side of the grey picture a fingerprint is taken from (`fingerprint`).
pub const SIDE: usize = 64;

/// One picture's check.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    /// When it was checked.
    pub at: String,
    /// Why it can't show: `http 404`, `http 410`, `not a picture`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broken: Option<String>,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub blank: bool,
    /// Difference hash, 16 hex digits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    /// 8 × 8 grey levels, row by row, 128 hex digits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gray: Option<String>,
}

impl Check {
    /// Nothing to see: broken, blank or a strip.
    pub fn useless(&self) -> bool {
        self.broken.is_some() || self.blank || self.is_strip()
    }

    fn is_strip(&self) -> bool {
        let (w, h) = (self.width, self.height);
        w > 0 && h > 0 && (w > STRIP_RATIO * h || h > STRIP_RATIO * w)
    }
}

/// The checks file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Checks {
    pub version: u64,
    pub pictures: BTreeMap<String, Check>,
}

impl Default for Checks {
    fn default() -> Self {
        Checks {
            version: VERSION,
            pictures: BTreeMap::new(),
        }
    }
}

impl Checks {
    /// The file in `user_data`; none (missing) is empty, an unreadable one is empty and a
    /// line in `problems`.
    pub fn read(user_data: &Path, problems: &mut Vec<String>) -> Checks {
        match std::fs::read(user_data.join(FILE)) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                problems.push(format!("{FILE}: {e}"));
                Checks::default()
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Checks::default(),
            Err(e) => {
                problems.push(format!("{FILE}: {e}"));
                Checks::default()
            }
        }
    }

    /// Leave out of a card's `images` (URLs, or anything that is one: crate::deck::Image) the
    /// useless ones and those the same as one kept before.
    pub fn keep<T: AsRef<str>>(&self, images: &mut Vec<T>) {
        let mut kept: Vec<&Check> = Vec::new();
        images.retain(|url| match self.pictures.get(url.as_ref()) {
            None => true,
            Some(c) if c.useless() || kept.iter().any(|k| same_picture(k, c)) => false,
            Some(c) => {
                kept.push(c);
                true
            }
        });
    }
}

/// Whether two checked pictures show the same thing (SAME_BITS, SAME_GRAY).
pub fn same_picture(a: &Check, b: &Check) -> bool {
    let hash = |c: &Check| {
        c.hash
            .as_deref()
            .and_then(|h| u64::from_str_radix(h, 16).ok())
    };
    let gray = |c: &Check| c.gray.as_deref().and_then(unhex);
    match (hash(a), hash(b), gray(a), gray(b)) {
        (Some(ha), Some(hb), Some(ga), Some(gb)) if ga.len() == gb.len() && !ga.is_empty() => {
            let diff: u32 = ga
                .iter()
                .zip(&gb)
                .map(|(x, y)| u32::from(x.abs_diff(*y)))
                .sum();
            (ha ^ hb).count_ones() <= SAME_BITS
                && diff <= SAME_GRAY * u32::try_from(ga.len()).unwrap_or(u32::MAX)
        }
        _ => false,
    }
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// The fingerprint of a SIDE × SIDE grey picture (row by row): (hash, gray, blank; BLANK_SPREAD,
/// BLANK_BLOCKS).
pub fn fingerprint(gray: &[u8]) -> Option<(String, String, bool)> {
    if gray.len() != SIDE * SIDE {
        return None;
    }
    let n = gray.len() as f64;
    let mean = gray.iter().map(|&v| f64::from(v)).sum::<f64>() / n;
    let spread = (gray
        .iter()
        .map(|&v| (f64::from(v) - mean).powi(2))
        .sum::<f64>()
        / n)
        .sqrt();
    // Area averages: 9 × 8 for the difference hash (each pixel brighter than its right
    // neighbour is a 1), 8 × 8 for the grey levels.
    let cells = |cols: usize, rows: usize| -> Vec<u8> {
        let mut out = Vec::with_capacity(cols * rows);
        for r in 0..rows {
            for c in 0..cols {
                let (y0, y1) = (r * SIDE / rows, (r + 1) * SIDE / rows);
                let (x0, x1) = (c * SIDE / cols, (c + 1) * SIDE / cols);
                let mut sum = 0u32;
                for y in y0..y1 {
                    for x in x0..x1 {
                        sum += u32::from(gray[y * SIDE + x]);
                    }
                }
                let count = u32::try_from((y1 - y0) * (x1 - x0)).unwrap_or(1).max(1);
                out.push(u8::try_from(sum / count).unwrap_or(u8::MAX));
            }
        }
        out
    };
    let wide = cells(9, 8);
    let mut bits = 0u64;
    for r in 0..8 {
        for c in 0..8 {
            bits = (bits << 1) | u64::from(wide[r * 9 + c] > wide[r * 9 + c + 1]);
        }
    }
    let blocks = cells(8, 8);
    let even =
        blocks.iter().max().unwrap_or(&0) - blocks.iter().min().unwrap_or(&0) <= BLANK_BLOCKS;
    let gray8: String = blocks.iter().map(|v| format!("{v:02x}")).collect();
    Some((format!("{bits:016x}"), gray8, spread < BLANK_SPREAD || even))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A SIDE × SIDE picture from `f(x, y)`.
    fn picture(f: impl Fn(usize, usize) -> u8) -> Vec<u8> {
        (0..SIDE * SIDE).map(|i| f(i % SIDE, i / SIDE)).collect()
    }

    fn checked(gray: &[u8]) -> Check {
        let (hash, gray, blank) = fingerprint(gray).unwrap();
        Check {
            at: "t".into(),
            width: 1280,
            height: 720,
            blank,
            hash: Some(hash),
            gray: Some(gray),
            ..Check::default()
        }
    }

    #[test]
    fn blank_and_same_pictures() {
        let black = picture(|_, _| 3);
        let noisy_black = picture(|x, y| u8::try_from((x * 7 + y * 13) % 9).unwrap());
        let scene = picture(|x, y| u8::try_from(x * 2 + y).unwrap());
        let moved = picture(|x, y| u8::try_from(x * 2 + y + 5).unwrap());
        let other = picture(|x, y| if (x / 16 + y / 16) % 2 == 0 { 220 } else { 30 });
        assert!(checked(&black).blank);
        assert!(checked(&noisy_black).blank);
        // Fine stripes (a corrupt still) are one colour from any distance.
        let stripes = picture(|x, _| if x % 2 == 0 { 200 } else { 40 });
        assert!(checked(&stripes).blank);
        assert!(!checked(&scene).blank);
        // A frame a moment later is the same picture; another scene is not.
        assert!(same_picture(&checked(&scene), &checked(&moved)));
        assert!(!same_picture(&checked(&scene), &checked(&other)));
        // No fingerprint, no match.
        assert!(!same_picture(&Check::default(), &Check::default()));
        assert!(fingerprint(&[0; 10]).is_none());
    }

    #[test]
    fn a_card_keeps_the_pictures_worth_showing() {
        let scene = picture(|x, y| u8::try_from(x * 2 + y).unwrap());
        let other = picture(|x, y| if (x / 16 + y / 16) % 2 == 0 { 220 } else { 30 });
        let mut checks = Checks::default();
        let mut add = |url: &str, c: Check| {
            checks.pictures.insert(url.into(), c);
        };
        add("https://x/a.jpg", checked(&scene));
        add("frames/eroscripts/1/50.jpg", checked(&scene));
        add("https://x/b.jpg", checked(&other));
        add("https://x/black.jpg", checked(&picture(|_, _| 0)));
        add(
            "https://x/gone.jpg",
            Check {
                broken: Some("http 404".into()),
                ..Check::default()
            },
        );
        add(
            "https://x/heat.png",
            Check {
                width: 640,
                height: 103,
                ..checked(&other)
            },
        );
        // The strip is checked against nothing: a tall one counts too.
        assert!(
            Check {
                width: 100,
                height: 401,
                ..Check::default()
            }
            .useless()
        );
        let mut images: Vec<String> = [
            "https://x/gone.jpg",
            "https://x/a.jpg",
            "https://x/heat.png",
            "https://x/unchecked.jpg",
            "frames/eroscripts/1/50.jpg",
            "https://x/black.jpg",
            "https://x/b.jpg",
        ]
        .map(String::from)
        .to_vec();
        checks.keep(&mut images);
        assert_eq!(
            images,
            [
                "https://x/a.jpg",
                "https://x/unchecked.jpg",
                "https://x/b.jpg"
            ]
        );
    }
}
