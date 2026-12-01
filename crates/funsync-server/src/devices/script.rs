//! A video's scripts as TCode axes: the main script (L0), its companion
//! axis files and the axes embedded in it (`shared/embedded-multi-axis.js`).
//! Hand-made beats generated per axis: a generated companion plays only for
//! an axis with no hand-made file and nothing embedded.

use std::collections::BTreeMap;

use serde_json::Value;

use super::interp::Action;
use crate::scan::{Axis, Video};

/// FunSync axis suffix ↔ TCode axis.
const AXES: [(&str, &str); 9] = [
    ("surge", "L1"),
    ("sway", "L2"),
    ("twist", "R0"),
    ("roll", "R1"),
    ("pitch", "R2"),
    ("vib", "V0"),
    ("lube", "V1"),
    ("suction", "V2"),
    ("valve", "A0"),
];

pub fn tcode_of(suffix: &str) -> Option<&'static str> {
    AXES.iter().find(|a| a.0 == suffix).map(|a| a.1)
}

/// Axis name (alias or TCode id, any case) → suffix.
fn suffix_of(name: &str) -> Option<&'static str> {
    let n = name.trim().to_lowercase();
    let alias = match n.as_str() {
        "rotate" => "twist",
        "vibrate" | "vibration" => "vib",
        "suck" => "suction",
        "pump" => return None,
        n => n,
    };
    AXES.iter()
        .find(|a| a.0 == alias || a.1.eq_ignore_ascii_case(alias))
        .map(|a| a.0)
}

/// A funscript action array (or `{actions}`), sorted, at least 2 actions.
fn actions(v: &Value) -> Option<Vec<Action>> {
    let arr = v.as_array().or_else(|| v["actions"].as_array())?;
    let mut out: Vec<Action> = arr
        .iter()
        .map(|a| {
            Some(Action {
                at: a["at"].as_f64()?,
                pos: a["pos"].as_f64().unwrap_or(0.0),
            })
        })
        .collect::<Option<_>>()?;
    out.sort_by(|a, b| a.at.total_cmp(&b.at));
    (out.len() >= 2).then_some(out)
}

/// Axes embedded in a main script, by suffix; earlier formats win.
pub fn embedded(s: &Value) -> BTreeMap<&'static str, Vec<Action>> {
    let mut out = BTreeMap::new();
    let mut put = |name: &str, v: &Value| {
        if let (Some(k), Some(a)) = (suffix_of(name), actions(v)) {
            out.entry(k).or_insert(a);
        }
    };
    for e in s["additional_axes"].as_array().into_iter().flatten() {
        put(e["axis"].as_str().unwrap_or(""), &e["actions"]);
    }
    for (k, v) in s["raw"].as_object().into_iter().flatten() {
        put(k, &v["actions"]);
    }
    for e in s["axes"].as_array().into_iter().flatten() {
        put(e["id"].as_str().unwrap_or(""), &e["actions"]);
    }
    for (k, v) in s["channels"].as_object().into_iter().flatten() {
        put(k, v);
    }
    const SKIP: [&str; 4] = ["actions", "raw", "axes", "channels"];
    for (k, v) in s.as_object().into_iter().flatten() {
        if !SKIP.contains(&k.as_str()) {
            put(k, v);
        }
    }
    // Inline TCode values on each action (`{"at":0,"pos":50,"R0":80}`).
    for (suffix, id) in AXES {
        let inline: Vec<Value> = s["actions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| Some(serde_json::json!({"at": a["at"], "pos": a.get(id)?})))
            .collect();
        put(suffix, &Value::Array(inline));
    }
    out
}

fn read(path: &str) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// A funscript file's actions (at least 2).
pub fn read_actions(path: &str) -> Option<Vec<Action>> {
    actions(&read(path)?)
}

/// The Orgasm Switch plan (`settings.player.orgasmConfig`, an association
/// entry): `single` plays one script, `multi` a main script and its axes,
/// `custom` falls back to `single` or the main route's script.
pub fn orgasm(cfg: &Value) -> Option<Vec<(String, Vec<Action>)>> {
    let main_route = || {
        cfg["custom"]["routes"]
            .as_array()?
            .iter()
            .find(|r| r["role"] == "main")?["scriptPath"]
            .as_str()
    };
    let (main, axes) = match cfg["active"].as_str()? {
        "single" => (cfg["single"].as_str()?, None),
        "multi" => (
            cfg["multi"]["main"].as_str()?,
            cfg["multi"]["axes"].as_object(),
        ),
        "custom" => (cfg["single"].as_str().or_else(main_route)?, None),
        _ => return None,
    };
    let mut out = vec![("L0".to_string(), read_actions(main)?)];
    for (suffix, p) in axes.into_iter().flatten() {
        if let (Some(id), Some(a)) = (tcode_of(suffix), p.as_str().and_then(read_actions)) {
            out.push((id.to_string(), a));
        }
    }
    Some(out)
}

/// Axis companions next to a script: `<stem>.<axis>.funscript` and
/// `<stem>.generated[-vN].<axis>.funscript`.
fn companions(script: &str) -> Vec<Axis> {
    let p = std::path::Path::new(script);
    let (Some(dir), Some(stem)) = (p.parent(), p.file_stem().and_then(|s| s.to_str())) else {
        return Vec::new();
    };
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some((head, axis)) = name
            .strip_suffix(".funscript")
            .and_then(|n| n.rsplit_once('.'))
        else {
            continue;
        };
        if name.starts_with("._") || !AXES.iter().any(|a| a.0 == axis) {
            continue;
        }
        let (base, generated) = match crate::scan::strip_generated(head) {
            Some(b) => (b, true),
            None => (head, false),
        };
        if base == stem {
            out.push(Axis {
                axis: axis.into(),
                path: dir.join(&name).to_string_lossy().into_owned(),
                generated,
            });
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// `(TCode axis, actions)` for every axis the video plays (its main script,
/// or the variant labelled `variant` with that variant's own axes; the
/// video's hand-made axes fill in, and beat generated ones of the same axis);
/// None without a playable script.
pub fn load(v: &Video, variant: Option<&str>) -> Option<Vec<(String, Vec<Action>)>> {
    let (path, axes_files) = match variant {
        None => {
            let files = if v.manual_axes.is_empty() {
                &v.axes
            } else {
                &v.manual_axes
            };
            (v.funscript_path.clone()?, files.clone())
        }
        Some(label) => {
            let p = v.variants.iter().find(|x| x.label == label)?.path.clone();
            let mut files: Vec<Axis> = v.axes.iter().filter(|a| !a.generated).cloned().collect();
            files.extend(companions(&p));
            (p, files)
        }
    };
    let main = read(&path)?;
    let mut axes = vec![("L0".to_string(), actions(&main["actions"])?)];
    let mut by_suffix = embedded(&main);
    let mut generated = Vec::new();
    for a in &axes_files {
        let Some(k) = suffix_of(&a.axis) else {
            continue;
        };
        if a.generated {
            generated.push((k, a));
        } else if let Some(acts) = read(&a.path).as_ref().and_then(actions) {
            by_suffix.insert(k, acts);
        }
    }
    for (k, a) in generated {
        if by_suffix.contains_key(k) {
            continue;
        }
        if let Some(acts) = read(&a.path).as_ref().and_then(actions) {
            by_suffix.insert(k, acts);
        }
    }
    axes.extend(
        by_suffix
            .into_iter()
            .filter_map(|(k, a)| Some((tcode_of(k)?.to_string(), a))),
    );
    Some(axes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn embedded_formats() {
        let two = json!([{"at": 0, "pos": 0}, {"at": 10, "pos": 9}]);
        let s = json!({
            "actions": [{"at": 0, "pos": 1, "R2": 5}, {"at": 9, "pos": 2, "R2": 6}],
            "additional_axes": [{"axis": "twist", "actions": two}],
            "raw": {"twist": {"actions": [{"at": 0, "pos": 50}, {"at": 1, "pos": 50}]}},
            "axes": [{"id": "r1", "actions": two}, {"id": "L0", "actions": two}],
            "channels": {"L1": two},
            "sway": {"actions": two},
            "vib": [{"at": 0, "pos": 1}],
        });
        let e = embedded(&s);
        let keys: Vec<_> = e.keys().copied().collect();
        assert_eq!(keys, ["pitch", "roll", "surge", "sway", "twist"]);
        assert_eq!(e["twist"][1].pos, 9.0, "additional_axes beats raw");
        assert_eq!(e["pitch"][1].pos, 6.0);
    }
}
