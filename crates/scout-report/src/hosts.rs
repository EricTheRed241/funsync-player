//! What `eroscripts:scout --fetch` would do with each video of a waiting post right now: the
//! deck's `download` on EroScripts cards. From `eroscripts-scout-hosts.json` (`mega.until`:
//! MEGA's free bandwidth is used up until then; `pixeldrain.captcha`: pixeldrain files, by file
//! id, that answered with a CAPTCHA, so only a download by hand gets them) and
//! `eroscripts-scout-rejected.json` (scenes the fetch gave up on: gone, broken, the wrong video;
//! or downloaded once and turned down since, which it never takes again).

use crate::report::str_of;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub const HOSTS_FILE: &str = "eroscripts-scout-hosts.json";
pub const REJECTED_FILE: &str = "eroscripts-scout-rejected.json";
/// The rejected file's version (shared/rejected-videos.js); another one reads as empty there too.
const REJECTED_VERSION: u64 = 1;

/// One video's download state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    /// The next fetch takes it.
    Ok,
    /// On MEGA, whose free bandwidth is used up until `until`.
    MegaWait,
    /// pixeldrain wants a CAPTCHA for the file: save it by hand (the fetch then takes it from
    /// the Downloads folder).
    ByHand,
    /// The host no longer has it.
    Gone,
    /// Its archive can't be unpacked.
    Broken,
    /// Its length doesn't fit the script.
    WrongVideo,
    /// Downloaded already (and turned down since, or kept as another copy).
    Fetched,
}

/// A scene video's state on the deck card.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Download {
    /// The scene's video name (the scout's `video.name`).
    pub video: String,
    /// The scout's host name: `mega`, `pixeldrain`, `rule34video`, `forum`, `slr`, …
    pub host: Option<String>,
    pub state: State,
    /// MegaWait: when MEGA's bandwidth resets (ISO).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
}

/// eroscripts-scout-hosts.json as the deck reads it.
#[derive(Debug, Default)]
pub struct Hosts {
    /// `mega.until`, as ms since 1970 and as written.
    mega_until: Option<(i64, String)>,
    /// `pixeldrain.captcha`'s file ids.
    captcha: HashSet<String>,
}

impl Hosts {
    pub fn parse(v: &Value) -> Hosts {
        Hosts {
            mega_until: v
                .pointer("/mega/until")
                .and_then(Value::as_str)
                .and_then(|s| Some((epoch_ms(s)?, s.to_string()))),
            captcha: v
                .pointer("/pixeldrain/captcha")
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(|m| m.keys().cloned())
                .collect(),
        }
    }
}

/// eroscripts-scout-rejected.json: the state of each rejected `<topic id>|<video>`. Scenes
/// turned down as too short are left out: a swiped scene downloads whatever its length.
#[derive(Debug, Default)]
pub struct Rejected(HashMap<String, State>);

impl Rejected {
    pub fn parse(v: &Value) -> Rejected {
        if v.get("version").and_then(Value::as_u64) != Some(REJECTED_VERSION) {
            return Rejected::default();
        }
        let states = v
            .get("entries")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|e| {
                let state = match e.get("reason").and_then(Value::as_str)? {
                    "gone" => State::Gone,
                    "broken" => State::Broken,
                    "wrong-video" => State::WrongVideo,
                    "low-rating" | "no-thank-you" | "duplicate" => State::Fetched,
                    _ => return None,
                };
                Some((str_of(e, "key")?, state))
            })
            .collect();
        Rejected(states)
    }
}

/// The pixeldrain file id of a download link (`…/api/file/<id>…` or a `/u/<id>` page), as
/// scripts/eroscripts-scout-lib.mjs pixeldrainFileId reads it.
pub fn pixeldrain_id(url: &str) -> Option<&str> {
    static RE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"pixeldrain\.(?:com|net)/(?:api/file|u)/([A-Za-z0-9]+)")
            .expect("pixeldrain id pattern")
    });
    RE.captures(url).and_then(|c| c.get(1)).map(|m| m.as_str())
}

/// Each scene video of waiting post `topic` (its `scenes`, the scout's) with its state at
/// `now_ms`: rejected first (gone, broken, wrong video, fetched), then a pixeldrain file waiting
/// on a CAPTCHA (by hand), then MEGA out of bandwidth (mega-wait), else ok.
pub fn status(
    topic: u64,
    scenes: &[Value],
    hosts: &Hosts,
    rejected: &Rejected,
    now_ms: i64,
) -> Vec<Download> {
    scenes
        .iter()
        .filter_map(|scene| {
            let video = scene.get("video").unwrap_or(&Value::Null);
            let name = str_of(video, "name")?;
            let host = str_of(video, "host");
            let mut until = None;
            let state = if let Some(s) = rejected.0.get(&format!("{topic}|{name}")) {
                *s
            } else if host.as_deref() == Some("pixeldrain")
                && video
                    .get("url")
                    .and_then(Value::as_str)
                    .and_then(pixeldrain_id)
                    .is_some_and(|id| hosts.captcha.contains(id))
            {
                State::ByHand
            } else if let Some((ms, iso)) = &hosts.mega_until
                && host.as_deref() == Some("mega")
                && *ms > now_ms
            {
                until = Some(iso.clone());
                State::MegaWait
            } else {
                State::Ok
            };
            Some(Download {
                video: name,
                host,
                state,
                until,
            })
        })
        .collect()
}

/// Now, in ms since 1970.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// ms since 1970 of an ISO time `YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]` (no zone = UTC).
pub fn epoch_ms(s: &str) -> Option<i64> {
    let day = crate::deck::day_of(s)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_iso_times() {
        assert_eq!(epoch_ms("1970-01-01T00:00:01.5Z"), Some(1500));
        assert_eq!(epoch_ms("1970-01-02T00:00:00.123Z"), Some(86_400_123));
        assert_eq!(epoch_ms("1970-01-01T01:00:00+01:00"), Some(0));
        assert_eq!(epoch_ms("1970-01-01T00:00:00-00:30"), Some(1_800_000));
        assert_eq!(epoch_ms("2026-11-30T19:56:42Z"), Some(1_796_068_602_000));
        for bad in [
            "",
            "2026-11-30",
            "2026-11-30T19",
            "2026-11-30T19:56:42Q",
            "soon",
        ] {
            assert_eq!(epoch_ms(bad), None, "{bad}");
        }
    }

    #[test]
    fn pixeldrain_ids() {
        assert_eq!(
            pixeldrain_id("https://pixeldrain.com/api/file/AbC123?download"),
            Some("AbC123")
        );
        assert_eq!(pixeldrain_id("https://pixeldrain.net/u/xyz"), Some("xyz"));
        assert_eq!(pixeldrain_id("https://mega.nz/file/abc"), None);
    }

    #[test]
    fn each_video_gets_its_state() {
        let now = epoch_ms("2026-12-01T12:00:00.000Z").unwrap();
        let scene = |name: &str, host: &str, url: &str| json!({"base": name, "video": {"name": name, "host": host, "url": url}});
        let scenes = [
            scene("m.mp4", "mega", "https://mega.nz/file/x"),
            scene(
                "p.mp4",
                "pixeldrain",
                "https://pixeldrain.com/api/file/Cap1?download",
            ),
            scene(
                "q.mp4",
                "pixeldrain",
                "https://pixeldrain.com/api/file/Free2?download",
            ),
            scene("g.mp4", "rule34video", "https://rule34video.com/video/1/"),
            scene("b.zip", "mega", "https://mega.nz/file/y"),
            scene(
                "w.mp4",
                "forum",
                "https://discuss.eroscripts.com/uploads/w.mp4",
            ),
            scene(
                "d.mp4",
                "pornhub",
                "https://www.pornhub.com/view_video.php?viewkey=1",
            ),
            scene("s.mp4", "slr", "https://www.sexlikereal.com/scenes/1"),
            json!({"base": "no video"}),
        ];
        let rejected = Rejected::parse(&json!({"version": 1, "entries": [
            {"key": "7|g.mp4", "reason": "gone"},
            {"key": "7|b.zip", "reason": "broken"},
            {"key": "7|w.mp4", "reason": "wrong-video"},
            {"key": "7|d.mp4", "reason": "duplicate"},
            {"key": "7|s.mp4", "reason": "short"},
            {"key": "8|m.mp4", "reason": "gone"}
        ]}));
        let hosts = |until: &str| {
            Hosts::parse(&json!({"mega": {"until": until},
                "pixeldrain": {"captcha": {"Cap1": "2026-12-01T10:00:00.000Z"}}}))
        };
        let states = |h: &Hosts| -> Vec<(String, State, Option<String>)> {
            status(7, &scenes, h, &rejected, now)
                .into_iter()
                .map(|d| (d.video, d.state, d.until))
                .collect()
        };
        let until = "2026-12-01T13:00:00.000Z";
        let s = |v: &str, st, u: Option<&str>| (v.to_string(), st, u.map(String::from));
        assert_eq!(
            states(&hosts(until)),
            [
                s("m.mp4", State::MegaWait, Some(until)),
                s("p.mp4", State::ByHand, None),
                s("q.mp4", State::Ok, None),
                s("g.mp4", State::Gone, None),
                s("b.zip", State::Broken, None),
                s("w.mp4", State::WrongVideo, None),
                s("d.mp4", State::Fetched, None),
                s("s.mp4", State::Ok, None),
            ]
        );
        // MEGA's bandwidth back: ok again.
        let past = states(&hosts("2026-12-01T11:00:00.000Z"));
        assert_eq!(past[0], s("m.mp4", State::Ok, None));
        // No hosts file, no rejected file of this version: every video ok.
        let none = status(
            7,
            &scenes,
            &Hosts::parse(&Value::Null),
            &Rejected::parse(
                &json!({"version": 2, "entries": [{"key": "7|g.mp4", "reason": "gone"}]}),
            ),
            now,
        );
        assert!(none.iter().all(|d| d.state == State::Ok), "{none:?}");
        assert_eq!(
            serde_json::to_value(status(7, &scenes[..1], &hosts(until), &rejected, now)).unwrap(),
            json!([{"video": "m.mp4", "host": "mega", "state": "mega-wait", "until": until}])
        );
    }
}
