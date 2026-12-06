//! End to end: the TCode device, a fake browser tab with its USB port open on
//! the serial relay (the wired links are USB serial and that relay), receives
//! the script's strokes while a fake phone plays the video over `/api/remote/sync`.

mod common;

use std::time::Duration;

use common::Kill;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;

async fn get(port: u16, path: &str) -> serde_json::Value {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let req = format!("GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = String::new();
    s.read_to_string(&mut buf).await.unwrap();
    serde_json::from_str(buf.split("\r\n\r\n").nth(1).unwrap_or("")).unwrap_or_default()
}

async fn raw(port: u16, path: &str) -> String {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let req = format!("GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = String::new();
    s.read_to_string(&mut buf).await.unwrap();
    buf
}

async fn post(port: u16, path: &str, body: &str) -> serde_json::Value {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = String::new();
    s.read_to_string(&mut buf).await.unwrap();
    serde_json::from_str(buf.split("\r\n\r\n").nth(1).unwrap_or("")).unwrap()
}

#[tokio::test]
async fn phone_playback_drives_the_tcode_device() {
    let lib = tempfile::tempdir().unwrap();
    std::fs::write(lib.path().join("Scene.mp4"), b"0").unwrap();
    std::fs::write(
        lib.path().join("Scene.funscript"),
        br#"{"actions":[{"at":0,"pos":0},{"at":500,"pos":100},{"at":1000,"pos":0},{"at":60000,"pos":100}]}"#,
    )
    .unwrap();
    // A variant with its own hand-made twist, a generated twist (at 0) and a
    // generated roll.
    let flat = br#"{"actions":[{"at":0,"pos":100},{"at":60000,"pos":100}]}"#;
    for f in [
        "Scene (Soft).funscript",
        "Scene (Soft).twist.funscript",
        "Scene (Soft).generated.roll.funscript",
    ] {
        std::fs::write(lib.path().join(f), flat).unwrap();
    }
    std::fs::write(
        lib.path().join("Scene (Soft).generated.twist.funscript"),
        br#"{"actions":[{"at":0,"pos":0},{"at":60000,"pos":0}]}"#,
    )
    .unwrap();
    let (_srv, port, _data) = serve(serde_json::json!({"settings": {
        "library": {"sources": [{"id": "1", "name": "Lib", "path": lib.path(), "enabled": true}]},
        "tcode": {"transport": "remote-serial", "axes": {"L0": {"min": 0, "max": 100}}},
    }}));

    let mut device = relay_device(port).await;

    let id = loop {
        let v = get(port, "/api/videos").await;
        if let Some(id) = v[0]["id"].as_str() {
            break id.to_string();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let status = get(port, "/api/devices").await;
    assert_eq!(status["status"]["tcode"]["connected"], true, "{status}");

    let url = format!("ws://127.0.0.1:{port}/api/remote/sync?videoId={id}");
    let (mut phone, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let mut got = Vec::new();
    while got.len() < 3 {
        if let Some(Ok(Message::Text(t))) = phone.next().await {
            got.push(serde_json::from_str::<serde_json::Value>(&t).unwrap());
        }
    }
    assert_eq!(got[0]["type"], "script-ready");
    assert_eq!(got[1]["type"], "device-status");
    assert_eq!(got[1]["devices"][0]["kind"], "tcode");
    assert_eq!(got[2]["type"], "orgasm-state");
    assert_eq!(got[2]["configured"], false);

    for m in [
        r#"{"type":"hello","duration":60}"#,
        r#"{"type":"state","at":0,"paused":false,"rate":1,"duration":60}"#,
    ] {
        phone.send(Message::text(m)).await.unwrap();
    }
    let mut frames = Vec::new();
    while frames.len() < 10 {
        let m = tokio::time::timeout(Duration::from_secs(5), device.next())
            .await
            .expect("no TCode frames")
            .unwrap()
            .unwrap();
        frames.push(m.into_text().unwrap().to_string());
    }
    for f in &frames {
        let cmd = f.trim_end();
        assert!(f.ends_with('\n'), "{f:?}");
        assert!(cmd.starts_with("L0") && cmd[2..6].bytes().all(|b| b.is_ascii_digit()));
        assert_eq!(&cmd[6..], "I17", "{f:?}");
    }
    // Rising toward 100 during the first half second.
    let pos = |f: &str| f[2..6].parse::<u32>().unwrap();
    assert!(pos(&frames[9]) > pos(&frames[0]), "{frames:?}");

    // Paused: the device gets nothing more.
    phone
        .send(Message::text(r#"{"type":"pause"}"#))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    while let Ok(Some(_)) = tokio::time::timeout(Duration::from_millis(50), device.next()).await {}
    assert!(
        tokio::time::timeout(Duration::from_millis(300), device.next())
            .await
            .is_err()
    );

    // Switch to the variant: its hand-made twist plays, not its generated
    // one; its generated roll plays too (no hand-made roll).
    phone
        .send(Message::text(r#"{"type":"switch-variant","label":"Soft"}"#))
        .await
        .unwrap();
    let mut types = Vec::new();
    while !types.contains(&"variant-changed".to_string()) {
        if let Some(Ok(Message::Text(t))) = phone.next().await {
            let m: serde_json::Value = serde_json::from_str(&t).unwrap();
            types.push(m["type"].as_str().unwrap().to_string());
        }
    }
    assert_eq!(types, ["script-ready", "variant-changed"]);
    phone
        .send(Message::text(r#"{"type":"play"}"#))
        .await
        .unwrap();
    let f = loop {
        let m = tokio::time::timeout(Duration::from_secs(5), device.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let f = m.into_text().unwrap().to_string();
        if f.starts_with("L09999") {
            break f;
        }
    };
    assert_eq!(f, "L09999I17 R19999I17 R09999I17\n");

    // The status API and the dashboard (this computer only).
    let status = get(port, "/api/status").await;
    assert_eq!(status["devices"]["tcode"]["link"]["state"], "connected");
    assert_eq!(status["session"]["state"], "playing");
    assert_eq!(status["phone"]["connected"], true);
    assert_eq!(status["issues"], serde_json::json!([]));
    assert_eq!(status["videos"], 1, "the server's own status stays");
    let tele = get(port, "/api/device/telemetry").await;
    assert!(
        tele["commands"][0]["cmd"]
            .as_str()
            .unwrap()
            .starts_with("L0")
    );
    let page = raw(port, "/device/").await;
    assert!(page.starts_with("HTTP/1.1 200"));

    // A newer phone takes over; the older one is told so.
    let url = format!("ws://127.0.0.1:{port}/api/remote/sync?videoId={id}");
    let (_phone2, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let kicked = loop {
        let m = tokio::time::timeout(Duration::from_secs(5), phone.next())
            .await
            .unwrap();
        if let Some(Ok(Message::Text(t))) = m {
            let m: serde_json::Value = serde_json::from_str(&t).unwrap();
            if m["type"] == "kicked" {
                break m;
            }
        }
    };
    assert_eq!(kicked["reason"], "Another device took over this session.");

    // Picking the FUNSR MINI profile swaps the TCode settings.
    let d = post(
        port,
        "/api/devices",
        r#"{"kind":"tcode","profile":"funsr-mini"}"#,
    )
    .await;
    assert_eq!(d["profile"], "funsr-mini");
    assert_eq!(d["tcode"]["transport"], "serial");
    assert_eq!(d["tcode"]["axes"]["L0"]["max"], 95);
    let d = post(
        port,
        "/api/devices",
        r#"{"kind":"tcode","profile":"custom","action":"disconnect"}"#,
    )
    .await;
    assert_eq!(d["tcode"]["transport"], "remote-serial");
}

/// FUNSR MINI settings reach the device one command at a time: the Mini
/// writes each to flash and drops bytes meanwhile, so a burst lost the last
/// ones (2026-12-03: `DSP1` never stuck).
#[tokio::test]
async fn funsr_settings_go_to_the_device_one_command_at_a_time() {
    let (_srv, port, _data) = serve(serde_json::json!({"settings": {
        "tcode": {"transport": "remote-serial", "profiles": {"active": "funsr-mini"}},
    }}));
    let mut device = relay_device(port).await;
    status_until(port, |s| s["devices"]["tcode"]["connected"] == true).await;

    post(
        port,
        "/api/devices",
        r#"{"kind":"tcode","settings":{"funsr":{"dag":1.2,"dkp":2,"dsp":1}}}"#,
    )
    .await;
    assert_eq!(frame_starting(&mut device, "D").await, "DAG1.20\n");
    assert_eq!(frame_starting(&mut device, "D").await, "DKP2.0\n");
    assert_eq!(frame_starting(&mut device, "D").await, "DSP1\n");
}

/// The Device tab's Test: with nothing playing, the device gets the stroke
/// axis' min, max and min again, then the twist axis' min, max, min and
/// middle, each with its move time.
#[tokio::test]
async fn device_test_sweeps_the_stroke_then_the_twist_on_the_device() {
    let (_srv, port, _data) = serve(serde_json::json!({"settings": {
        "tcode": {"transport": "remote-serial", "axes": {
            "L0": {"min": 3, "max": 97},
            "R0": {"enabled": true, "min": 20, "max": 80},
        }},
    }}));
    let mut device = relay_device(port).await;
    status_until(port, |s| s["devices"]["tcode"]["connected"] == true).await;

    let started = post(port, "/api/devices/test", "").await;
    assert_eq!(started, serde_json::json!({"ok": true, "ms": 13000}));
    let t0 = tokio::time::Instant::now();
    assert_eq!(frame_starting(&mut device, "L0").await, "L00300I1000\n");
    assert_eq!(frame_starting(&mut device, "L0").await, "L09699I2500\n");
    assert_eq!(frame_starting(&mut device, "L0").await, "L00300I2500\n");
    // The twist starts once the stroke sweep had its time.
    assert_eq!(frame_starting(&mut device, "R0").await, "R02000I1000\n");
    assert!(
        t0.elapsed() >= Duration::from_millis(5500),
        "{:?}",
        t0.elapsed()
    );
    assert_eq!(frame_starting(&mut device, "R0").await, "R07999I2500\n");
}

/// Import `cfg` with TCode auto-connect on again (an import never carries it
/// over; the Devices page's Connect sets it).
fn data_dir(cfg: serde_json::Value) -> tempfile::TempDir {
    let data = common::import(&cfg);
    let lib_file = data.path().join("library.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&lib_file).unwrap()).unwrap();
    saved["config"]["settings"]["tcode"]["autoConnect"] = true.into();
    std::fs::write(&lib_file, saved.to_string()).unwrap();
    data
}

/// `data_dir(cfg)`, served.
fn serve(cfg: serde_json::Value) -> (Kill, u16, tempfile::TempDir) {
    let data = data_dir(cfg);
    let (srv, port) = common::start(data.path(), &[]);
    (srv, port, data)
}

/// The next TCode frame the fake device gets that starts with `prefix`
/// (frames already queued that don't match are skipped; a generous budget,
/// the suite runs many servers at once).
async fn frame_starting(device: &mut Tab, prefix: &str) -> String {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(20), device.next())
            .await
            .unwrap_or_else(|_| panic!("no frame starting with {prefix}"))
            .unwrap()
            .unwrap();
        let f = m.into_text().unwrap().to_string();
        if f.starts_with(prefix) {
            return f;
        }
    }
}

/// Poll `/api/status` until `ok` holds (20 s at most).
async fn status_until(port: u16, ok: impl Fn(&serde_json::Value) -> bool) -> serde_json::Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let s = get(port, "/api/status").await;
        if ok(&s) {
            return s;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "status never got there: {s}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn headset_bridge_then_phone_take_over_and_orgasm_switch() {
    let hs = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hs_port = hs.local_addr().unwrap().port();
    let lib = tempfile::tempdir().unwrap();
    std::fs::write(lib.path().join("Scene.mp4"), b"0").unwrap();
    std::fs::write(
        lib.path().join("Scene.funscript"),
        br#"{"actions":[{"at":0,"pos":0},{"at":60000,"pos":100}]}"#,
    )
    .unwrap();
    let finisher = lib.path().join("finisher.json");
    std::fs::write(
        &finisher,
        br#"{"actions":[{"at":0,"pos":20},{"at":1000,"pos":20}]}"#,
    )
    .unwrap();
    let (_srv, port, _data) = serve(serde_json::json!({"settings": {
        "library": {"sources": [{"id": "1", "name": "Lib", "path": lib.path(), "enabled": true}]},
        "tcode": {"transport": "remote-serial", "axes": {"L0": {"min": 0, "max": 100}}},
        "vr": {"lastHost": "127.0.0.1", "lastPort": hs_port},
        "player": {"orgasmConfig": {"active": "single", "single": finisher}},
    }}));
    let mut device = relay_device(port).await;
    let id = loop {
        if let Some(id) = get(port, "/api/videos").await[0]["id"].as_str() {
            break id.to_string();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };

    // The headset plays Scene.mp4 at 30 s: the bridge connects and drives.
    post(port, "/api/devices", r#"{"kind":"vr","action":"connect"}"#).await;
    let (mut headset, _) = tokio::time::timeout(Duration::from_secs(30), hs.accept())
        .await
        .unwrap()
        .unwrap();
    tokio::spawn(async move {
        for i in 0.. {
            let p = serde_json::json!({"path": "C:\\VR\\Scene.mp4",
                "currentTime": 30.0 + i as f64 * 0.1, "playbackSpeed": 1, "playerState": 0})
            .to_string();
            let mut buf = (p.len() as u32).to_le_bytes().to_vec();
            buf.extend(p.as_bytes());
            if headset.write_all(&buf).await.is_err() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });
    // Wait on the server's state (one status reads its parts one after the
    // other, so wait until they all agree), then on the frames it makes.
    let s = status_until(port, |s| {
        s["vrBridge"]["linkState"] == "receiving"
            && s["sessions"]["current"]["state"] == "playing"
            && s["session"]["source"] == "VR"
    })
    .await;
    assert_eq!(s["vrBridge"]["video"], "Scene.mp4");
    assert_eq!(s["sessions"]["current"]["source"], "vr");
    assert_eq!(s["session"]["source"], "VR");
    let f = frame_starting(&mut device, "L0").await;
    let pos: u32 = f[2..6].parse().unwrap();
    assert!((4500..5600).contains(&pos), "{f}");

    // A phone opens the video: last wins, the bridge is dropped.
    let url = format!("ws://127.0.0.1:{port}/api/remote/sync?videoId={id}");
    let (mut phone, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let mut configured = None;
    while configured.is_none() {
        if let Some(Ok(Message::Text(t))) = phone.next().await {
            let m: serde_json::Value = serde_json::from_str(&t).unwrap();
            if m["type"] == "orgasm-state" {
                configured = Some(m["configured"].clone());
            }
        }
    }
    assert_eq!(configured, Some(true.into()));
    let s = get(port, "/api/status").await;
    assert_eq!(s["vrBridge"]["connected"], false, "{s}");
    assert_eq!(s["sessions"]["current"]["source"], "web-remote");
    assert_eq!(s["sessions"]["history"][0]["source"], "vr");
    assert_eq!(
        s["sessions"]["history"][0]["videos"][0]["name"],
        "Scene.mp4"
    );

    // Hold the Orgasm Switch: the finisher loop plays though the video is
    // paused (once the server says it's on; older VR frames may still be
    // queued on the device socket).
    phone
        .send(Message::text(r#"{"type":"orgasm-hold","active":true}"#))
        .await
        .unwrap();
    loop {
        if let Some(Ok(Message::Text(t))) = phone.next().await {
            let m: serde_json::Value = serde_json::from_str(&t).unwrap();
            if m["type"] == "orgasm-state" && m["active"] == true {
                break;
            }
        }
    }
    while frame_starting(&mut device, "L0").await != "L02000I17\n" {}
}

/// Offsets are "negative = the device earlier": with −6 s on the VR bridge and
/// −6 s on the TCode device, the device plays the script 12 s ahead of the
/// headset's time.
#[tokio::test]
async fn negative_offsets_send_the_script_early() {
    let hs = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hs_port = hs.local_addr().unwrap().port();
    let lib = tempfile::tempdir().unwrap();
    std::fs::write(lib.path().join("Scene.mp4"), b"0").unwrap();
    std::fs::write(
        lib.path().join("Scene.funscript"),
        br#"{"actions":[{"at":0,"pos":0},{"at":60000,"pos":100}]}"#,
    )
    .unwrap();
    let (_srv, port, _data) = serve(serde_json::json!({"settings": {
        "library": {"sources": [{"id": "1", "name": "Lib", "path": lib.path(), "enabled": true}]},
        "tcode": {"transport": "remote-serial", "defaultOffset": -6000,
                  "axes": {"L0": {"min": 0, "max": 100}}},
        "vr": {"lastHost": "127.0.0.1", "lastPort": hs_port, "offset": -6000},
    }}));
    let mut device = relay_device(port).await;
    while get(port, "/api/videos").await[0]["id"].is_null() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // The headset plays Scene.mp4 at 10 s: 0→100 over 60 s is at 16.7 % there
    // and at 36.7 % 12 s on (late instead of early it would be before 0 s: 0 %).
    post(port, "/api/devices", r#"{"kind":"vr","action":"connect"}"#).await;
    let (mut headset, _) = tokio::time::timeout(Duration::from_secs(30), hs.accept())
        .await
        .unwrap()
        .unwrap();
    tokio::spawn(async move {
        for i in 0.. {
            let p = serde_json::json!({"path": "C:\\VR\\Scene.mp4",
                "currentTime": 10.0 + i as f64 * 0.1, "playbackSpeed": 1, "playerState": 0})
            .to_string();
            let mut buf = (p.len() as u32).to_le_bytes().to_vec();
            buf.extend(p.as_bytes());
            if headset.write_all(&buf).await.is_err() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });
    let f = frame_starting(&mut device, "L0").await;
    let pos: u32 = f[2..6].parse().unwrap();
    assert!((3600..4700).contains(&pos), "{f}");
}

#[tokio::test]
async fn routing_editor_sends_tcode_another_script_and_edge_holds_it() {
    let lib = tempfile::tempdir().unwrap();
    std::fs::write(lib.path().join("Scene.mp4"), b"0").unwrap();
    std::fs::write(
        lib.path().join("Scene.funscript"),
        br#"{"actions":[{"at":0,"pos":0},{"at":60000,"pos":100}]}"#,
    )
    .unwrap();
    let alt = lib.path().join("Alt.funscript");
    std::fs::write(
        &alt,
        br#"{"actions":[{"at":0,"pos":30},{"at":60000,"pos":30}]}"#,
    )
    .unwrap();
    let (_srv, port, data) = serve(serde_json::json!({"settings": {
        "library": {"sources": [{"id": "1", "name": "Lib", "path": lib.path(), "enabled": true}]},
        "tcode": {"transport": "remote-serial", "axes": {"L0": {"min": 0, "max": 100}}},
    }}));
    let mut device = relay_device(port).await;
    let id = loop {
        if let Some(id) = get(port, "/api/videos").await[0]["id"].as_str() {
            break id.to_string();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };

    // The editor lists the folder's scripts and the TCode device; routes of
    // anything else are dropped.
    let r = get(port, &format!("/api/devices/routing?videoId={id}")).await;
    assert_eq!(r["scripts"].as_array().unwrap().len(), 2, "{r}");
    assert_eq!(r["devices"].as_array().unwrap().len(), 1, "{r}");
    assert_eq!(r["devices"][0]["deviceId"], "tcode");
    let body = serde_json::json!({"videoId": id, "routes": [
        {"deviceId": "other", "scriptPath": alt},
        {"deviceId": "tcode", "scriptPath": alt},
    ]})
    .to_string();
    let r = post(port, "/api/devices/routing", &body).await;
    assert_eq!(r["active"], "custom");
    assert_eq!(r["routes"].as_array().unwrap().len(), 1, "{r}");
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(data.path().join("library.json")).unwrap()).unwrap();
    let entry = &saved["config"]["settings"]["library"]["associations"]
        [lib.path().join("Scene.mp4").to_str().unwrap()];
    assert_eq!(entry["mode"], "custom");
    assert_eq!(entry["routes"][0]["deviceId"], "tcode");
    assert!(entry.get("single").is_some() && entry.get("multi").is_some());

    let url = format!("ws://127.0.0.1:{port}/api/remote/sync?videoId={id}");
    let (mut phone, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    phone
        .send(Message::text(
            r#"{"type":"state","at":1000,"paused":false,"rate":1}"#,
        ))
        .await
        .unwrap();
    assert_eq!(frame_starting(&mut device, "L0").await, "L03000I17\n");

    // Edge: nothing is sent while it is held.
    let e = post(port, "/api/remote/edge", r#"{"active":true}"#).await;
    assert_eq!(e["active"], true);
    tokio::time::sleep(Duration::from_millis(100)).await;
    while let Ok(Some(_)) = tokio::time::timeout(Duration::from_millis(50), device.next()).await {}
    assert!(
        tokio::time::timeout(Duration::from_millis(300), device.next())
            .await
            .is_err()
    );
    post(port, "/api/remote/edge", r#"{"active":false}"#).await;
    // The phone's next state resumes the stream (a frame differing from the last).
    phone
        .send(Message::text(r#"{"type":"seek","at":2000}"#))
        .await
        .unwrap();
    let r = post(
        port,
        "/api/devices/routing",
        &serde_json::json!({"videoId": id, "routes": []}).to_string(),
    )
    .await;
    assert_eq!(r["active"], serde_json::Value::Null);
    let f = frame_starting(&mut device, "L0").await;
    assert_ne!(f, "L03000I17\n", "back on the main script");

    // The device is remembered as the renderer does.
    let lib_file = data.path().join("library.json");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&lib_file).unwrap()).unwrap();
        let known = &saved["config"]["settings"]["knownDevices"];
        if known[0]["id"] == "tcode" {
            assert_eq!(known[0]["type"], "tcode");
            assert_eq!(known.as_array().unwrap().len(), 1);
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "{known}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

type Tab =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A browser tab attaching to the serial relay, as `serial-relay.js` does.
async fn sink(
    port: u16,
    origin: Option<&str>,
) -> Result<Tab, tokio_tungstenite::tungstenite::Error> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut req = format!("ws://127.0.0.1:{port}/api/remote/tcode-relay?role=sink")
        .into_client_request()
        .unwrap();
    if let Some(o) = origin {
        req.headers_mut().insert("Origin", o.parse().unwrap());
    }
    tokio_tungstenite::connect_async(req).await.map(|x| x.0)
}

/// The TCode device: a tab on the relay with the device's USB port open, once the
/// server has connected to it (its `config` message read).
async fn relay_device(port: u16) -> Tab {
    let mut tab = sink(port, Some(&format!("http://127.0.0.1:{port}")))
        .await
        .unwrap();
    let first = tokio::time::timeout(Duration::from_secs(20), tab.next())
        .await
        .expect("no config from the relay");
    assert!(matches!(first, Some(Ok(Message::Text(t))) if t.contains("config")));
    tab.send(Message::text(
        r#"{"type":"port","open":true,"info":{"usbVendorId":6790},"baudRate":115200}"#,
    ))
    .await
    .unwrap();
    status_until(port, |s| {
        s["devices"]["tcode"]["link"]["state"] == "connected"
    })
    .await;
    tab
}

#[tokio::test]
async fn browser_serial_relay_carries_tcode_to_the_tab() {
    let lib = tempfile::tempdir().unwrap();
    std::fs::write(lib.path().join("Scene.mp4"), b"0").unwrap();
    std::fs::write(
        lib.path().join("Scene.funscript"),
        br#"{"actions":[{"at":0,"pos":0},{"at":60000,"pos":100}]}"#,
    )
    .unwrap();
    let (_srv, port, _data) = serve(serde_json::json!({"settings": {
        "library": {"sources": [{"id": "1", "name": "Lib", "path": lib.path(), "enabled": true}]},
        "tcode": {"transport": "remote-serial", "remoteBaudRate": 250000,
                  "axes": {"L0": {"min": 0, "max": 100}}},
    }}));
    // Pages from elsewhere may not attach.
    assert!(sink(port, None).await.is_err());
    assert!(sink(port, Some("http://evil.example")).await.is_err());

    let origin = format!("http://127.0.0.1:{port}");
    let mut tab = sink(port, Some(&origin)).await.unwrap();
    let Some(Ok(Message::Text(cfg))) = tab.next().await else {
        panic!("no config")
    };
    assert_eq!(cfg.as_str(), r#"{"baudRate":250000,"type":"config"}"#);
    let port_msg = r#"{"type":"port","open":true,"info":{"usbVendorId":6790},"baudRate":250000}"#;
    tab.send(Message::text(port_msg)).await.unwrap();
    status_until(port, |s| {
        s["tcodeRelay"]["sink"]["portOpen"] == true
            && s["devices"]["tcode"]["link"]["state"] == "connected"
    })
    .await;

    let id = loop {
        if let Some(id) = get(port, "/api/videos").await[0]["id"].as_str() {
            break id.to_string();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let url = format!("ws://127.0.0.1:{port}/api/remote/sync?videoId={id}");
    let (mut phone, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    phone
        .send(Message::text(
            r#"{"type":"state","at":30000,"paused":false,"rate":1}"#,
        ))
        .await
        .unwrap();
    let frame = loop {
        let m = tokio::time::timeout(Duration::from_secs(20), tab.next())
            .await
            .expect("no TCode at the tab")
            .unwrap()
            .unwrap();
        let t = m.into_text().unwrap().to_string();
        if t.starts_with("L0") {
            break t;
        }
    };
    assert!(frame.ends_with("I17\n"), "{frame}");

    // A newer tab replaces it.
    let _newer = sink(port, Some(&origin)).await.unwrap();
    let kicked = loop {
        match tokio::time::timeout(Duration::from_secs(20), tab.next())
            .await
            .unwrap()
        {
            Some(Ok(Message::Text(t))) if t.contains("kicked") => break true,
            Some(Ok(_)) => continue,
            _ => break false,
        }
    };
    assert!(kicked);
    let s = status_until(port, |s| s["tcodeRelay"]["sink"]["portOpen"] == false).await;
    assert_eq!(s["tcodeRelay"]["sink"]["attached"], true);
    assert!(s["tcodeRelay"]["forwarded"].as_u64().unwrap() > 0);
}

/// The Launcher tab: an app of `launchers.json` that takes the device has the
/// TCode link closed while it runs, and connected again once it exits.
#[tokio::test]
async fn launched_app_takes_the_tcode_device_and_gives_it_back() {
    let (_srv, port, data) = serve(serde_json::json!({"settings": {
        "tcode": {"transport": "remote-serial", "axes": {"L0": {"min": 0, "max": 100}}},
    }}));
    // The "app" runs until the test makes its stop file.
    let stop = data.path().join("stop");
    let wait = format!("while [ ! -e '{}' ]; do sleep 0.05; done", stop.display());
    std::fs::write(
        data.path().join("launchers.json"),
        serde_json::json!({"launchers": [
            {"id": "game", "name": "Game", "command": ["/bin/sh", "-c", wait], "takesDevice": true},
        ]})
        .to_string(),
    )
    .unwrap();
    let _device = relay_device(port).await;
    let tcode_link = |s: &serde_json::Value| s["devices"]["tcode"]["link"]["state"].clone();
    let start = |id: &str| {
        let body = serde_json::json!({"id": id});
        common::call(port, "POST", "/api/launchers/start", Some(body))
    };

    // The list names the app, never its command.
    assert_eq!(
        get(port, "/api/launchers").await,
        serde_json::json!({"launchers": [
            {"id": "game", "name": "Game", "takesDevice": true, "running": false},
        ]})
    );

    let (status, started) = start("game");
    assert_eq!(status, 200);
    assert_eq!(started["launchers"][0]["running"], true);
    status_until(port, |s| tcode_link(s) == "stopped").await;
    // Not started twice, and nothing that isn't listed.
    assert_eq!(start("game").0, 409);
    assert_eq!(start("other").0, 404);

    std::fs::write(&stop, b"").unwrap();
    status_until(port, |s| tcode_link(s) == "connected").await;
    assert_eq!(
        get(port, "/api/launchers").await["launchers"][0]["running"],
        false
    );
}

/// A server that starts while a Launcher app has the device (the server was
/// restarted under the running app) leaves the device to it, shows it as
/// running, and connects once the app is gone. The app is known by its
/// `process` text only: this server never started it.
#[tokio::test]
async fn server_started_while_a_launched_app_runs_leaves_it_the_device() {
    let data = data_dir(serde_json::json!({"settings": {
        "tcode": {"transport": "remote-serial", "axes": {"L0": {"min": 0, "max": 100}}},
    }}));
    let stop = data.path().join("stop");
    let wait = format!("while [ ! -e '{}' ]; do sleep 0.05; done", stop.display());
    let _app = Kill(
        std::process::Command::new("/bin/sh")
            .args(["-c", &wait])
            .spawn()
            .unwrap(),
    );
    std::fs::write(
        data.path().join("launchers.json"),
        serde_json::json!({"launchers": [
            {"id": "game", "name": "Game", "command": ["/bin/sh", "-c", wait],
             "takesDevice": true, "process": stop.display().to_string()},
        ]})
        .to_string(),
    )
    .unwrap();
    let (_srv, port) = common::start(data.path(), &[]);
    let tcode_link = |s: &serde_json::Value| s["devices"]["tcode"]["link"]["state"].clone();
    let running =
        || async move { get(port, "/api/launchers").await["launchers"][0]["running"].clone() };

    assert_eq!(running().await, true);
    let body = serde_json::json!({"id": "game"});
    assert_eq!(
        common::call(port, "POST", "/api/launchers/start", Some(body)).0,
        409
    );
    assert_eq!(tcode_link(&get(port, "/api/status").await), "stopped");

    std::fs::write(&stop, b"").unwrap();
    status_until(port, |s| tcode_link(s) != "stopped").await;
    let _device = relay_device(port).await;
    assert_eq!(running().await, false);
}
