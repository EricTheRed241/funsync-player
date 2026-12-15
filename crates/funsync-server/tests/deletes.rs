//! End to end: triage and duplicate deletes happen only when the server owns
//! the library (`FUNSYNC_OWNS_LIBRARY=1`); temp dirs only.

mod common;

use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant};

use common::{Kill, call};
use serde_json::{Value, json};

/// A library of three scenes under `Artist/`, served; the ids by file stem.
fn serve(
    lib: &Path,
    data: &Path,
    user_data: &Path,
    owns: bool,
) -> (Kill, u16, Vec<(String, String)>) {
    for name in ["A", "B", "C"] {
        let dir = lib.join("Artist").join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{name}.mp4")), b"0").unwrap();
        std::fs::write(dir.join(format!("{name}.funscript")), b"{}").unwrap();
    }
    let library = json!({"version": 1, "config": {"settings": {"library": {"sources": [
        {"id": "1", "name": "Lib", "path": lib, "enabled": true}]}}}});
    std::fs::write(data.join("library.json"), library.to_string()).unwrap();
    let owns = if owns { "1" } else { "0" };
    let user_data = user_data.to_str().unwrap();
    let (srv, port) = common::start(
        data,
        &[
            ("FUNSYNC_OWNS_LIBRARY", owns),
            ("FUNSYNC_USER_DATA", user_data),
        ],
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            let v = call(port, "GET", "/api/remote/videos", None).1;
            if let Some(a) = v["videos"].as_array().filter(|a| a.len() == 3) {
                let ids = a
                    .iter()
                    .map(|v| {
                        let stem = v["name"].as_str().unwrap().to_string();
                        (stem, v["id"].as_str().unwrap().to_string())
                    })
                    .collect();
                return (srv, port, ids);
            }
        }
        assert!(Instant::now() < deadline, "server never listed the videos");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn id<'a>(ids: &'a [(String, String)], stem: &str) -> &'a str {
    &ids.iter().find(|(n, _)| n.starts_with(stem)).unwrap().1
}

#[test]
fn deletes_only_when_owning_the_library() {
    let (lib, data, ud) = (
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
    );
    let (srv, port, ids) = serve(lib.path(), data.path(), ud.path(), false);
    let a = lib.path().join("Artist/A/A.mp4");
    call(
        port,
        "POST",
        "/api/remote/rating",
        Some(json!({"videoId": id(&ids, "A"), "rating": 1})),
    );
    assert!(a.exists(), "not owning: a low rating deletes nothing");
    let (code, v) = call(
        port,
        "POST",
        "/api/remote/delete-duplicate",
        Some(json!({"videoId": id(&ids, "B"), "keepId": id(&ids, "C")})),
    );
    assert_eq!(
        (code, v["detail"].as_str()),
        (
            409,
            Some("library changes are turned off (FUNSYNC_OWNS_LIBRARY=0)")
        )
    );
    drop(srv);

    let (lib, data) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (_srv, port, ids) = serve(lib.path(), data.path(), ud.path(), true);
    let artist = lib.path().join("Artist");
    // A favourite is kept; a plain 2★ goes.
    call(
        port,
        "POST",
        "/api/remote/rating",
        Some(json!({"videoId": id(&ids, "A"), "rating": 2, "favorite": true})),
    );
    assert!(artist.join("A/A.mp4").exists());
    call(
        port,
        "POST",
        "/api/remote/rating",
        Some(json!({"videoId": id(&ids, "A"), "favorite": false})),
    );
    assert!(!artist.join("A").exists(), "scene folder deleted");
    let (code, _) = call(
        port,
        "POST",
        "/api/remote/delete-duplicate",
        Some(json!({"videoId": id(&ids, "B"), "keepId": id(&ids, "C")})),
    );
    assert_eq!(code, 200);
    assert!(!artist.join("B").exists() && artist.join("C/C.mp4").exists());
    let v = call(port, "GET", "/api/remote/videos", None).1;
    assert_eq!(v["videos"].as_array().unwrap().len(), 1);
    let saved: Value =
        serde_json::from_slice(&std::fs::read(data.path().join("library.json")).unwrap()).unwrap();
    assert_eq!(saved["config"]["settings"]["library"]["ratings"], json!({}));
}

/// A low rating given in the headset deletes the video once the headset has
/// left it: until then it keeps answering, so the headset isn't left on a dead
/// stream.
#[test]
fn a_video_open_in_the_headset_is_deleted_when_the_headset_leaves_it() {
    let (lib, data, ud) = (
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
    );
    let (_srv, port, ids) = serve(lib.path(), data.path(), ud.path(), true);
    let (a, b) = (id(&ids, "A"), id(&ids, "B"));
    let file = lib.path().join("Artist/A/A.mp4");
    let event = |id: &str, event: u8| {
        let path = format!("/heresphere/events/{id}");
        call(
            port,
            "POST",
            &path,
            Some(json!({"event": event, "time": 1000})),
        )
    };
    event(a, 1);
    let (code, _) = call(
        port,
        "POST",
        &format!("/heresphere/{a}"),
        Some(json!({"rating": 1})),
    );
    assert_eq!(code, 200);
    assert!(file.exists(), "still open in the headset");
    let (code, _) = call(port, "GET", &format!("/api/videos/{a}"), None);
    assert_eq!(code, 200);
    // The headset plays another video.
    event(b, 1);
    assert!(!file.exists(), "deleted once the headset left it");
    assert!(lib.path().join("Artist/B/B.mp4").exists());
}

fn rate(port: u16, id: &str, body: Value) -> Value {
    let mut body = body;
    body["videoId"] = json!(id);
    let (code, v) = call(port, "POST", "/api/remote/rating", Some(body));
    assert_eq!(code, 200, "{v}");
    v
}

/// A rating below 4 stars takes the video file and nothing else: the script
/// stays, the video leaves the library and is listed as removed. Favourites
/// and 4 stars stay on disk.
#[test]
fn a_rating_below_four_removes_the_video_file_and_lists_it() {
    let (lib, data, ud) = (
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
    );
    let (_srv, port, ids) = serve(lib.path(), data.path(), ud.path(), true);
    let artist = lib.path().join("Artist");
    let answer = rate(port, id(&ids, "A"), json!({"rating": 3.5}));
    assert_eq!(answer["removesVideo"], true);
    assert!(!artist.join("A/A.mp4").exists(), "the video file went");
    assert!(artist.join("A/A.funscript").exists(), "the script stays");
    let answer = rate(port, id(&ids, "B"), json!({"rating": 4}));
    assert_eq!(answer["removesVideo"], false);
    rate(port, id(&ids, "C"), json!({"rating": 3, "favorite": true}));
    assert!(artist.join("B/B.mp4").exists(), "4 stars stays");
    assert!(artist.join("C/C.mp4").exists(), "a favourite stays");

    let videos = call(port, "GET", "/api/remote/videos", None).1;
    let names: Vec<&str> = videos["videos"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["B", "C"]);
    let removed = call(port, "GET", "/api/remote/removed", None).1;
    let list = removed["videos"].as_array().unwrap();
    assert_eq!(list.len(), 1, "{removed}");
    assert_eq!(
        (
            &list[0]["name"],
            &list[0]["rating"],
            &list[0]["hasFunscript"]
        ),
        (&json!("A"), &json!(3.5), &json!(true))
    );
    assert_eq!(removed["bytes"], 1);
    // The web remote finds the list under Collections.
    let collections = call(port, "GET", "/api/remote/collections?flat=1", None).1;
    let listed = collections["collections"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["kind"] == "removed")
        .expect("the Removed collection");
    assert_eq!(listed["videoCount"], 1);
    // Its rating left with it: nothing rates a file that isn't there.
    let saved: Value =
        serde_json::from_slice(&std::fs::read(data.path().join("library.json")).unwrap()).unwrap();
    let ratings = saved["config"]["settings"]["library"]["ratings"]
        .as_object()
        .unwrap();
    assert_eq!(ratings.len(), 2, "{ratings:?}");
}

/// A video rated below 4 while the phone plays it keeps its file until the
/// phone has left it.
#[tokio::test]
async fn a_video_playing_on_the_phone_keeps_its_file_until_the_phone_leaves() {
    use futures_util::StreamExt;
    let (lib, data, ud) = (
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
    );
    let (_srv, port, ids) = serve(lib.path(), data.path(), ud.path(), true);
    let (a, b) = (id(&ids, "A"), id(&ids, "B"));
    let file = lib.path().join("Artist/A/A.mp4");
    let url = format!("ws://127.0.0.1:{port}/api/remote/sync?videoId={a}");
    let (mut phone, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    // The server's first message: the session has the video open.
    phone.next().await;
    rate(port, a, json!({"rating": 3}));
    assert!(file.exists(), "still playing on the phone");
    drop(phone);
    // Gone at the first library edit after the session ended.
    let deadline = Instant::now() + Duration::from_secs(10);
    while file.exists() {
        assert!(Instant::now() < deadline, "never removed");
        tokio::time::sleep(Duration::from_millis(100)).await;
        rate(port, b, json!({"rating": 5}));
    }
    assert!(lib.path().join("Artist/A/A.funscript").exists());
}
