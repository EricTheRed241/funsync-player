//! TCode: frames (`L09999I17 R05000I17`) from `settings.tcode` and the wired
//! transport, USB serial via a raw tty (the browser relay is `relay.rs`). Wi-Fi
//! devices (WebSocket, UDP) were dropped on 2026-12-02 (user: "we only have wired
//! devices until further notice").

use std::collections::HashMap;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;

use super::interp::{self, Action};

/// One axis command: value 0–100 over `precision` digits, `I<ms>` move time.
pub fn command(axis: &str, value: f64, precision: usize, ms: u32) -> String {
    let max = 10f64.powi(precision as i32) - 1.0;
    let v = (value.clamp(0.0, 100.0) / 100.0 * max).round() as u32;
    format!("{axis}{v:0precision$}I{ms}")
}

/// The frame for media time `t`: every enabled axis, smoothed, speed
/// limited against `last`, inverted and mapped into the axis' min..max.
pub fn frame(
    axes: &[(String, Vec<Action>)],
    t: f64,
    tcode: &Value,
    player: &Value,
    dt_ms: f64,
    last: &mut HashMap<String, f64>,
) -> String {
    let precision = match tcode["precision"].as_u64() {
        Some(3) => 3,
        _ => 4,
    };
    let mode = player["smoothing"].as_str().unwrap_or("linear");
    let limit = player["speedLimit"].as_f64().unwrap_or(0.0);
    let mut out = Vec::new();
    for (id, acts) in axes {
        let cfg = &tcode["axes"][id];
        if cfg["enabled"] == false {
            continue;
        }
        let Some(mut p) = interp::position(mode, acts, t) else {
            continue;
        };
        if let Some(&prev) = last.get(id) {
            p = interp::speed_limit(p, prev, dt_ms, limit);
        }
        last.insert(id.clone(), p);
        if cfg["inverted"] == true {
            p = 100.0 - p;
        }
        let (min, max) = (
            cfg["min"].as_f64().unwrap_or(0.0),
            cfg["max"].as_f64().unwrap_or(100.0),
        );
        out.push(command(
            id,
            min + p / 100.0 * (max - min),
            precision,
            dt_ms.round() as u32,
        ));
    }
    if out.is_empty() {
        String::new()
    } else {
        out.join(" ") + "\n"
    }
}

/// The Device tab's Test: the stroke axis (L0) to its min, then slowly min →
/// max → min (6 s); then, with the twist axis (R0) switched on, the same sweep
/// on R0 and back to the middle of its range (7 s). Each step is `(frame, how
/// long the device takes)`: the move time rides on the command (`I<ms>`), so
/// the device glides. An axis that is off is skipped (L0 when `enabled` is
/// false, R0 unless `enabled` is true: a stroke-only device has no R0 entry);
/// empty when both are.
pub fn device_test(tcode: &Value) -> Vec<(String, u64)> {
    let precision = match tcode["precision"].as_u64() {
        Some(3) => 3,
        _ => 4,
    };
    let range = |cfg: &Value| {
        (
            cfg["min"].as_f64().unwrap_or(0.0),
            cfg["max"].as_f64().unwrap_or(100.0),
        )
    };
    let mut steps = Vec::new();
    let stroke = &tcode["axes"]["L0"];
    if stroke["enabled"] != false {
        let (min, max) = range(stroke);
        steps.extend([("L0", min, 1000), ("L0", max, 2500), ("L0", min, 2500)]);
    }
    let twist = &tcode["axes"]["R0"];
    if twist["enabled"] == true {
        let (min, max) = range(twist);
        steps.extend([
            ("R0", min, 1000),
            ("R0", max, 2500),
            ("R0", min, 2500),
            ("R0", (min + max) / 2.0, 1000),
        ]);
    }
    steps
        .into_iter()
        .map(|(axis, pos, ms)| (command(axis, pos, precision, ms) + "\n", u64::from(ms)))
        .collect()
}

/// How often an idle serial link checks that its port is still there.
const PORT_CHECK: Duration = Duration::from_secs(2);

/// Connect per `settings.tcode` and write every frame until a write fails or
/// the serial port goes away (unplugged: its `/dev` node goes with it, which an
/// idle link would otherwise only notice at its next frame).
pub async fn session(
    cfg: &Value,
    rx: &mut watch::Receiver<String>,
    connected: impl FnOnce(),
) -> Result<(), String> {
    let s = |k: &str| cfg[k].as_str().unwrap_or("").to_string();
    let e = |e: std::io::Error| e.to_string();
    match cfg["transport"].as_str().unwrap_or("") {
        "serial" => {
            let port = callout_path(&s("port"));
            let baud = cfg["baudRate"].as_u64().unwrap_or(115200).to_string();
            // Open first, then set the line on that open port (stty works on its
            // stdin): a separate `stty -f` open hung or failed on macOS, and its
            // settings needn't outlive its own open.
            let file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&port)
                .map_err(e)?;
            let ok = tokio::process::Command::new("stty")
                .args([&baud, "raw", "-echo", "clocal"])
                .stdin(file.try_clone().map_err(e)?)
                .status()
                .await
                .map_err(e)?;
            if !ok.success() {
                return Err(format!("stty {port} failed"));
            }
            let mut f = tokio::fs::File::from_std(file);
            connected();
            let unplugged = async {
                while std::path::Path::new(&port).exists() {
                    tokio::time::sleep(PORT_CHECK).await;
                }
            };
            tokio::pin!(unplugged);
            loop {
                tokio::select! {
                    r = rx.changed() => r.map_err(|e| e.to_string())?,
                    _ = &mut unplugged => return Err(format!("{port} unplugged")),
                }
                let fr = rx.borrow_and_update().clone();
                f.write_all(fr.as_bytes()).await.map_err(e)?;
            }
        }
        t @ ("websocket" | "udp") => Err(format!(
            "Wi-Fi devices ({t}) aren't supported: connect the device by USB, to this computer or through the browser relay"
        )),
        t => Err(format!("unsupported transport {t:?}")),
    }
}

/// macOS: the callout device (`/dev/cu.*`) for a `/dev/tty.*` port. Opening the
/// dial-in `tty.*` waits for a carrier a USB-serial stroker never raises, so the
/// open (and any `stty` on it) hangs; `cu.*` opens at once.
fn callout_path(port: &str) -> String {
    match port.strip_prefix("/dev/tty.") {
        Some(rest) if cfg!(target_os = "macos") => format!("/dev/cu.{rest}"),
        _ => port.to_string(),
    }
}

/// The USB serial ports in `names` (a `/dev` listing), as `/dev/<name>`, sorted: macOS
/// callout devices (`cu.*`) without the built-in and Bluetooth ones (`cu.Bluetooth-…`,
/// `cu.debug-console`, `cu.wlan-debug`, a paired device's Bluetooth port has no
/// `usb` in its name), Linux `ttyUSB*` / `ttyACM*`.
pub fn usb_serial_ports<'a>(names: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = names
        .into_iter()
        .filter(|n| {
            n.strip_prefix("cu.")
                .is_some_and(|rest| rest.to_ascii_lowercase().contains("usb"))
                || n.starts_with("ttyUSB")
                || n.starts_with("ttyACM")
        })
        .map(|n| format!("/dev/{n}"))
        .collect();
    out.sort();
    out
}

/// This computer's USB serial ports (usb_serial_ports of `/dev`).
pub fn local_serial_ports() -> Vec<String> {
    let names: Vec<String> = std::fs::read_dir("/dev")
        .map(|d| {
            d.filter_map(|e| e.ok()?.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default();
    usb_serial_ports(names.iter().map(String::as_str))
}

/// Where the device of a saved USB serial port is now, when that port isn't
/// among `ports` (usb_serial_ports): the one port of the same adapter, i.e. with
/// the same name up to its trailing digits. macOS names a port after the USB
/// socket (`cu.wchusbserial2110` is `cu.wchusbserial2120` one socket over),
/// Linux counts them (`ttyUSB0`, `ttyUSB1`). None with no such port or several
/// (never a guess), so another kind of adapter (a 3D printer's `cu.usbmodem…`)
/// is never taken for the device.
pub fn moved_port<'a>(saved: &str, ports: &'a [String]) -> Option<&'a str> {
    fn stem(p: &str) -> &str {
        p.trim_end_matches(|c: char| c.is_ascii_digit())
    }
    let saved = callout_path(saved);
    if ports.contains(&saved) {
        return None;
    }
    let mut same = ports.iter().filter(|p| stem(p) == stem(&saved));
    match (same.next(), same.next()) {
        (Some(p), None) => Some(p),
        _ => None,
    }
}

/// [`moved_port`] on this computer, for a saved port that is gone.
pub fn moved_local_port(saved: &str) -> Option<String> {
    if std::path::Path::new(&callout_path(saved)).exists() {
        return None;
    }
    moved_port(saved, &local_serial_ports()).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn commands_have_fixed_digits() {
        assert_eq!(command("L0", 100.0, 4, 16), "L09999I16");
        assert_eq!(command("R0", 0.0, 4, 16), "R00000I16");
        assert_eq!(command("R1", 50.0, 4, 17), "R15000I17");
        assert_eq!(command("L0", 150.0, 3, 5), "L0999I5");
    }

    #[test]
    fn frame_maps_axes_into_min_max_and_skips_disabled() {
        let a = vec![
            Action { at: 0.0, pos: 0.0 },
            Action {
                at: 100.0,
                pos: 100.0,
            },
        ];
        let axes = vec![
            ("L0".to_string(), a.clone()),
            ("R0".to_string(), a.clone()),
            ("R1".to_string(), a),
        ];
        let tc = json!({"axes": {
            "L0": {"min": 10, "max": 90},
            "R0": {"enabled": false},
            "R1": {"inverted": true}}});
        let mut last = HashMap::new();
        let f = frame(&axes, 100.0, &tc, &json!({}), 17.0, &mut last);
        assert_eq!(f, "L08999I17 R10000I17\n");
        // Speed limit 400/s over 17 ms: at most 6.8 units from the last.
        let f = frame(
            &axes,
            0.0,
            &tc,
            &json!({"speedLimit": 400}),
            17.0,
            &mut last,
        );
        assert_eq!(f, "L08455I17 R10680I17\n");
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn macos_serial_ports_open_as_callout_devices() {
        assert_eq!(
            callout_path("/dev/tty.wchusbserial2110"),
            "/dev/cu.wchusbserial2110"
        );
        assert_eq!(
            callout_path("/dev/cu.wchusbserial2110"),
            "/dev/cu.wchusbserial2110"
        );
    }

    #[test]
    fn a_replugged_device_is_found_on_its_new_port() {
        let ports = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let saved = "/dev/cu.wchusbserial2110";
        // Another USB socket: same adapter, new location digits.
        let moved = ports(&["/dev/cu.usbmodem1101", "/dev/cu.wchusbserial2120"]);
        assert_eq!(moved_port(saved, &moved), Some("/dev/cu.wchusbserial2120"));
        assert_eq!(
            moved_port("/dev/ttyUSB0", &ports(&["/dev/ttyACM0", "/dev/ttyUSB1"])),
            Some("/dev/ttyUSB1")
        );
        // Still where it was saved: nothing to follow.
        let both = ports(&["/dev/cu.wchusbserial2110", "/dev/cu.wchusbserial2120"]);
        assert_eq!(moved_port(saved, &both), None);
        // Unplugged, and only another kind of adapter is there: not the device.
        assert_eq!(moved_port(saved, &ports(&["/dev/cu.usbmodem1101"])), None);
        assert_eq!(moved_port(saved, &[]), None);
        // Two of the same adapter and neither is the saved port: no guess.
        let two = ports(&["/dev/cu.wchusbserial10", "/dev/cu.wchusbserial2120"]);
        assert_eq!(moved_port(saved, &two), None);
        // No port saved yet: connecting is the Device tab's step.
        assert_eq!(moved_port("", &moved), None);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn a_saved_tty_port_is_followed_as_its_callout_twin() {
        let ports = vec!["/dev/cu.wchusbserial2110".to_string()];
        assert_eq!(moved_port("/dev/tty.wchusbserial2110", &ports), None);
        let ports = vec!["/dev/cu.wchusbserial2120".to_string()];
        assert_eq!(
            moved_port("/dev/tty.wchusbserial2110", &ports),
            Some("/dev/cu.wchusbserial2120")
        );
    }

    #[test]
    fn usb_serial_ports_leave_out_bluetooth_and_built_in_ports() {
        let names = [
            "cu.wchusbserial2110",
            "tty.wchusbserial2110",
            "cu.usbserial-1410",
            "cu.usbmodem101",
            "cu.Bluetooth-Incoming-Port",
            "cu.FUNSR-MINI-31857",
            "cu.debug-console",
            "cu.wlan-debug",
            "ttyACM0",
            "ttyUSB1",
            "ttyS0",
            "null",
        ];
        assert_eq!(
            usb_serial_ports(names),
            [
                "/dev/cu.usbmodem101",
                "/dev/cu.usbserial-1410",
                "/dev/cu.wchusbserial2110",
                "/dev/ttyACM0",
                "/dev/ttyUSB1"
            ]
        );
    }

    #[test]
    fn device_test_sweeps_the_stroke_then_the_twist_range() {
        let tc = json!({"precision": 4, "axes": {
            "L0": {"min": 3, "max": 97},
            "R0": {"enabled": true, "min": 20, "max": 80},
        }});
        assert_eq!(
            device_test(&tc),
            [
                ("L00300I1000\n".to_string(), 1000),
                ("L09699I2500\n".to_string(), 2500),
                ("L00300I2500\n".to_string(), 2500),
                ("R02000I1000\n".to_string(), 1000),
                ("R07999I2500\n".to_string(), 2500),
                ("R02000I2500\n".to_string(), 2500),
                ("R05000I1000\n".to_string(), 1000),
            ]
        );
        // No range set: the whole stroke; no R0 entry (stroke-only device): no twist.
        let stroke_only = device_test(&json!({"precision": 3}));
        assert_eq!(stroke_only.len(), 3);
        assert_eq!(stroke_only[1].0, "L0999I2500\n");
        // Stroke off: only the twist moves. Both off: nothing.
        let twist_only =
            device_test(&json!({"axes": {"L0": {"enabled": false}, "R0": {"enabled": true}}}));
        assert_eq!(twist_only[0].0, "R00000I1000\n");
        assert_eq!(twist_only.len(), 4);
        assert!(device_test(&json!({"axes": {"L0": {"enabled": false}}})).is_empty());
    }
}
