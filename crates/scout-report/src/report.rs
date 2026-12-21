//! The scouts' files in userData and the readers the deck builds on (the deck keeps what they
//! read between requests, crate::cache); a missing file reads as `Null` (an empty section).

use crate::swipes::{Store, Swipes};
use serde_json::Value;
use std::path::Path;

pub const STATE_FILE: &str = "eroscripts-scout-state.json";
pub const WAITING_FILE: &str = "eroscripts-scout.json";

pub const FORUM_TOPIC: &str = "https://discuss.eroscripts.com/t/";

/// eroscripts:scout's host name for a video on vrbangers.com. Nothing downloads from there
/// (it takes a paid membership), and the scout lists no such scene; a waiting list written
/// while it did still holds some.
const MEMBERS_ONLY_HOST: &str = "vrbangers";

/// Read and parse `<user_data>/<name>`: `Value::Null` when missing, or when
/// unreadable / unparsable (then also a line in `problems`).
pub fn read_json(user_data: &Path, name: &str, problems: &mut Vec<String>) -> Value {
    match std::fs::read(user_data.join(name)) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            problems.push(format!("{name}: {e}"));
            Value::Null
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
        Err(e) => {
            problems.push(format!("{name}: {e}"));
            Value::Null
        }
    }
}

/// The waiting list (WAITING_FILE) as the deck, the swipe route and the Downloads page take
/// it, which is how eroscripts:scout reads it too (withoutRetiredHosts in
/// scripts/eroscripts-scout-lib.mjs): without the scenes whose video nothing downloads
/// (MEMBERS_ONLY_HOST) and without that host's name in a post's `hosts`; a post that leaves
/// with no scene is not on the list. A post with another video keeps that one.
pub fn read_waiting(user_data: &Path, problems: &mut Vec<String>) -> Value {
    let mut list = read_json(user_data, WAITING_FILE, problems);
    drop_members_only(&mut list);
    list
}

fn drop_members_only(list: &mut Value) {
    let Some(posts) = list.get_mut("candidates").and_then(Value::as_array_mut) else {
        return;
    };
    posts.retain_mut(|post| {
        let mut named = false;
        if let Some(hosts) = post.get_mut("hosts").and_then(Value::as_array_mut) {
            let listed = hosts.len();
            hosts.retain(|h| h.as_str() != Some(MEMBERS_ONLY_HOST));
            named = hosts.len() < listed;
        }
        let Some(scenes) = post.get_mut("scenes").and_then(Value::as_array_mut) else {
            return !named;
        };
        let listed = scenes.len();
        scenes.retain(|s| {
            s.pointer("/video/host").and_then(Value::as_str) != Some(MEMBERS_ONLY_HOST)
        });
        !scenes.is_empty() || !(named || scenes.len() < listed)
    });
}

/// A deck's swipes; an unreadable file is a line in `problems` and no swipes.
pub fn read_swipes(user_data: &Path, store: Store, problems: &mut Vec<String>) -> Swipes {
    store.read(user_data).unwrap_or_else(|e| {
        problems.push(e);
        Swipes::default()
    })
}

pub(crate) fn str_of(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub(crate) fn strings_of(v: &Value, key: &str) -> Option<Vec<String>> {
    v.get(key).and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    })
}

/// A topic id from a number or a numeric string.
pub(crate) fn id_of(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

/// Total size of the scenes' videos whose size is known, in GB (10^9 bytes, 2 decimals).
pub(crate) fn total_gb(scenes: &[Value]) -> Option<f64> {
    let sizes: Vec<f64> = scenes
        .iter()
        .filter_map(|s| s.pointer("/video/size").and_then(Value::as_f64))
        .collect();
    if sizes.is_empty() {
        return None;
    }
    let gb = sizes.iter().sum::<f64>() / 1e9;
    Some((gb * 100.0).round() / 100.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_waiting_list_comes_without_vrbangers_videos() {
        let dir = std::env::temp_dir().join(format!("scout-report-waiting-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let on_site = |name: &str| {
            json!({"axes": [], "video": {"name": name, "host": "vrbangers",
            "url": "https://vrbangers.com/video/x/", "size": 9_000_000_000u64}})
        };
        let mega = json!({"axes": ["twist"], "video": {"name": "m.mp4", "host": "mega"}});
        std::fs::write(
            dir.join(WAITING_FILE),
            json!({"generatedAt": "2026-12-18T00:00:00.000Z", "candidates": [
                {"id": 1, "hosts": ["vrbangers"], "scenes": [on_site("a.mp4")]},
                {"id": 2, "hosts": ["MEGA", "vrbangers", "gofile (unreadable)"],
                 "scenes": [on_site("b.mp4"), mega, on_site("c.mp4")]},
                {"id": 3, "hosts": ["MEGA"], "scenes": [mega]},
                // A post naming the studio whose video is elsewhere is like any other.
                {"id": 4, "title": "VRBangers - Scene", "scenes": [mega]},
                {"id": 5},
                {"id": 6, "scenes": []},
                // A list that names the host for a post whose scenes are all elsewhere.
                {"id": 7, "hosts": ["vrbangers", "MEGA"], "scenes": [mega]}
            ]})
            .to_string(),
        )
        .unwrap();
        let mut problems = Vec::new();
        let list = read_waiting(&dir, &mut problems);
        assert!(problems.is_empty());
        assert_eq!(
            list,
            json!({"generatedAt": "2026-12-18T00:00:00.000Z", "candidates": [
                {"id": 2, "hosts": ["MEGA", "gofile (unreadable)"], "scenes": [mega]},
                {"id": 3, "hosts": ["MEGA"], "scenes": [mega]},
                {"id": 4, "title": "VRBangers - Scene", "scenes": [mega]},
                {"id": 5},
                {"id": 6, "scenes": []},
                {"id": 7, "hosts": ["MEGA"], "scenes": [mega]}
            ]})
        );
        // Missing and broken files read as read_json's.
        std::fs::remove_file(dir.join(WAITING_FILE)).unwrap();
        assert!(read_waiting(&dir, &mut problems).is_null() && problems.is_empty());
        std::fs::write(dir.join(WAITING_FILE), b"[1").unwrap();
        assert!(read_waiting(&dir, &mut problems).is_null());
        assert_eq!(problems.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
