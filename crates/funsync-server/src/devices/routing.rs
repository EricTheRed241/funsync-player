//! Custom routing (ported from the old Electron app): a video's
//! association (`settings.library.associations[path]`, `active: "custom"`)
//! gives the TCode device (`deviceId: "tcode"`) a script of its own. A
//! route's script that moved is looked for by name in the video's folder
//! (and the new path stored).

use std::path::Path;

use serde_json::Value;

use super::interp::Action;
use super::script;

#[derive(Debug, PartialEq)]
pub struct Route {
    pub actions: Vec<Action>,
    /// `(position in the stored custom.routes, new path)` of a script found
    /// again in the video's folder.
    pub moved: Option<(usize, String)>,
}

/// The script an association entry routes the TCode device to, with `dir`
/// the video's folder; None when it plays the video's own script (no custom
/// routing, or its `main` route).
pub fn load(entry: &Value, dir: &Path) -> Option<Route> {
    if entry["active"] != "custom" {
        return None;
    }
    let routes = entry["custom"]["routes"].as_array()?;
    for (slot, r) in routes.iter().enumerate() {
        if r["deviceId"] != "tcode" {
            continue;
        }
        if r["role"] == "main" {
            return None;
        }
        let Some(p) = r["scriptPath"].as_str() else {
            continue;
        };
        let found_again = || {
            let again = dir.join(Path::new(p).file_name()?);
            let actions = script::read_actions(again.to_str()?)?;
            let moved = Some((slot, again.to_string_lossy().into_owned()));
            Some(Route { actions, moved })
        };
        let route = script::read_actions(p)
            .map(|actions| Route {
                actions,
                moved: None,
            })
            .or_else(found_again);
        if route.is_some() {
            return route;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_entries_route_tcode_and_find_moved_scripts() {
        let t = tempfile::tempdir().unwrap();
        let flat = r#"{"actions":[{"at":0,"pos":5},{"at":9,"pos":5}]}"#;
        std::fs::write(t.path().join("moved.funscript"), flat).unwrap();
        let routes = serde_json::json!([
            {"deviceId": "other", "scriptPath": "/old/place/moved.funscript"},
            {"deviceId": "tcode", "scriptPath": "/nope.funscript"},
            {"deviceId": "tcode", "scriptPath": "/old/place/moved.funscript"},
        ]);
        let e = serde_json::json!({"active": "custom", "custom": {"routes": routes}});
        let r = load(&e, t.path()).unwrap();
        assert_eq!(r.actions[0].pos, 5.0);
        let p = t
            .path()
            .join("moved.funscript")
            .to_string_lossy()
            .into_owned();
        assert_eq!(r.moved, Some((2, p.clone())));

        // Where it is stored: nothing to heal.
        let e = serde_json::json!({"active": "custom", "custom": {"routes": [
            {"deviceId": "tcode", "scriptPath": p},
        ]}});
        assert_eq!(load(&e, t.path()).unwrap().moved, None);

        // The main route, and an entry that isn't custom, play the video's script.
        let e = serde_json::json!({"active": "custom", "custom": {"routes": [
            {"deviceId": "tcode", "role": "main", "scriptPath": p},
        ]}});
        assert_eq!(load(&e, t.path()), None);
        let e = serde_json::json!({"active": "single", "custom": {"routes": routes}});
        assert_eq!(load(&e, t.path()), None);
    }
}
