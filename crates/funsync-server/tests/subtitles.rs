//! End to end: a video's subtitle files reach the web remote as WebVTT and
//! HereSphere as SubRip, one entry per language, and count in its score.

mod common;

use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

fn request(port: u16, method: &str, path: &str) -> (String, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(
        s,
        "{method} {path} HTTP/1.1\r\nHost: hs.local:9\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{{}}"
    )
    .unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).unwrap();
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    (head.to_ascii_lowercase(), body.to_string())
}

const SRT: &str = "1\r\n00:00:01,000 --> 00:00:03,500\r\nHello, there\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,000\r\nSecond line\r\n";
const VTT: &str = "WEBVTT\n\n00:01.000 --> 00:03.500\nこんにちは\n";

#[test]
fn subtitles_per_language_for_the_browser_and_the_headset() {
    let lib = tempfile::tempdir().unwrap();
    let dir = lib.path().join("Artist/Scene");
    std::fs::create_dir_all(&dir).unwrap();
    let video = dir.join("Scene.mp4");
    std::fs::write(&video, b"0123456789").unwrap();
    std::fs::write(dir.join("Scene.en.srt"), SRT).unwrap();
    std::fs::write(dir.join("Scene.ja.vtt"), VTT).unwrap();
    // The same post without a subtitle file, and a video that isn't JAV.
    let bare = lib.path().join("Artist/Bare/Bare.mp4");
    std::fs::create_dir_all(bare.parent().unwrap()).unwrap();
    std::fs::write(&bare, b"0123456789").unwrap();
    let cfg = json!({
        "settings": {"library": {
            "sources": [{"id": "1", "name": "Lib", "path": lib.path(), "enabled": true}],
            "scriptTags": {
                video.to_str().unwrap(): {"tags": ["jav", "japanese"]},
                bare.to_str().unwrap(): {"tags": ["jav", "japanese"]},
            },
            "tagScores": {"jav": -1, "japanese": -2},
        }},
    });
    let data = common::import(&cfg);
    let (_srv, port) = common::start(data.path(), &[]);
    let deadline = Instant::now() + Duration::from_secs(10);
    let videos = loop {
        let (_, body) = request(port, "GET", "/api/remote/videos");
        let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        // Listed and scored (the library rules run after the scan).
        if v["videos"]
            .as_array()
            .is_some_and(|a| a.len() == 2 && a.iter().all(|x| x["score"].is_number()))
        {
            break v["videos"].clone();
        }
        assert!(Instant::now() < deadline, "the videos never came");
        std::thread::sleep(Duration::from_millis(100));
    };
    let by_name = |name: &str| {
        videos
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == name)
            .unwrap()
            .clone()
    };
    let scene = by_name("Scene");
    let id = scene["id"].as_str().unwrap();

    // The web remote: one entry per language, English first.
    assert_eq!(
        scene["subtitles"],
        json!([
            {"url": format!("/api/media/subtitle/{id}?track=0"), "label": "English", "lang": "en"},
            {"url": format!("/api/media/subtitle/{id}?track=1"), "label": "Japanese", "lang": "ja"},
        ])
    );
    assert_eq!(by_name("Bare")["subtitles"], json!([]));
    // Subtitles give back what the JAV tags cost: -3 without them, 0 with.
    assert_eq!(scene["score"], 0.0);
    assert_eq!(by_name("Bare")["score"], -3.0);

    // Browsers read WebVTT only: the SRT file is converted, the VTT file sent as it is.
    for path in [
        format!("/api/media/subtitle/{id}"),
        format!("/api/media/subtitle/{id}?track=0"),
    ] {
        let (head, body) = request(port, "GET", &path);
        assert!(head.starts_with("http/1.1 200"), "{head}");
        assert!(
            head.contains("content-type: text/vtt; charset=utf-8"),
            "{head}"
        );
        assert_eq!(
            body,
            "WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.500\nHello, there\n\n2\n00:00:04.000 --> 00:00:06.000\nSecond line\n"
        );
    }
    let (head, body) = request(port, "GET", &format!("/api/media/subtitle/{id}?track=1"));
    assert!(
        head.contains("content-type: text/vtt; charset=utf-8"),
        "{head}"
    );
    assert_eq!(body, VTT);

    // HereSphere reads SubRip: the SRT file as it is, the VTT file converted.
    let (head, body) = request(
        port,
        "GET",
        &format!("/api/media/subtitle/{id}?track=0&format=srt"),
    );
    assert!(
        head.contains("content-type: application/x-subrip; charset=utf-8"),
        "{head}"
    );
    assert_eq!(body, SRT);
    let (_, body) = request(
        port,
        "GET",
        &format!("/api/media/subtitle/{id}?track=1&format=srt"),
    );
    assert_eq!(body, "1\n00:00:01,000 --> 00:00:03,500\nこんにちは\n\n");

    for missing in [
        format!("/api/media/subtitle/{id}?track=2"),
        format!(
            "/api/media/subtitle/{}",
            by_name("Bare")["id"].as_str().unwrap()
        ),
    ] {
        let (head, _) = request(port, "GET", &missing);
        assert!(head.starts_with("http/1.1 404"), "{missing}: {head}");
    }

    // HereSphere's scene: `subtitles` with name, language and url, one per file.
    let (_, body) = request(port, "POST", &format!("/heresphere/{id}"));
    let hs: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(
        hs["subtitles"],
        json!([
            {"name": "Scene.en.srt", "language": "English",
             "url": format!("http://hs.local:9/api/media/subtitle/{id}?track=0&format=srt")},
            {"name": "Scene.ja.srt", "language": "Japanese",
             "url": format!("http://hs.local:9/api/media/subtitle/{id}?track=1&format=srt")},
        ])
    );
    let (_, body) = request(
        port,
        "POST",
        &format!("/heresphere/{}", by_name("Bare")["id"].as_str().unwrap()),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap()["subtitles"],
        json!([])
    );
}
