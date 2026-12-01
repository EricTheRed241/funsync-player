//! The running FunSync server (`--backend`, else `http://127.0.0.1:<port>`
//! with the port from config.json): the video list and VR flags it serves,
//! and the remote edits (rating, playlist) it applies. Plain HTTP/1.1
//! (`video_tags::http`).
//!
//! Writes come after minutes of judging, and the server may be restarting by
//! then (a rebuild; the LaunchAgent starts it again): a write that finds
//! nobody listening waits for it to come back, up to `WRITE_WAIT`, before it
//! counts as failed. Nothing was sent when the connection is refused, so
//! retrying is safe.

use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;
use std::net::SocketAddr;
use std::path::Path;
use std::time::{Duration, Instant};
use video_tags::host::HttpBase;
use video_tags::http;

/// The server URL: `--backend`, else this machine on the app's port from
/// `config.json` (the default port when it can't be read).
pub fn url(flag: Option<&str>, user_data: &Path) -> String {
    flag.map(str::to_string).unwrap_or_else(|| {
        let port = video_tags::config::read(user_data)
            .map(|c| c.backend_port)
            .unwrap_or(video_tags::config::DEFAULT_BACKEND_PORT);
        format!("http://127.0.0.1:{port}")
    })
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IO_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a write waits for a server that isn't answering (a restart takes
/// about a minute).
const WRITE_WAIT: Duration = Duration::from_secs(180);
const WRITE_RETRY_EVERY: Duration = Duration::from_secs(5);

/// Why a request failed: nobody answered (the server isn't running), or it
/// answered with something unusable.
#[derive(Debug, PartialEq)]
pub enum Error {
    Down(String),
    Bad(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Down(m) | Error::Bad(m) => f.write_str(m),
        }
    }
}

/// One registered video, as `GET /api/remote/videos` lists it.
#[derive(Debug, Clone, PartialEq)]
pub struct Video {
    /// The server's id (`md5(path)[:12]`), the one `/api/media/*/<id>` takes.
    pub id: String,
    pub path: String,
    pub favorite: bool,
    pub rating: f64,
    /// Seconds; 0 when not known yet.
    pub duration: f64,
}

#[derive(Debug, Clone)]
pub struct Backend {
    host: String,
    addr: SocketAddr,
    write_wait: Duration,
    retry_every: Duration,
}

impl Backend {
    /// From `http://host:port` (a trailing `/` is fine).
    pub fn new(url: &str) -> Result<Self, String> {
        let base = HttpBase::parse(url).map_err(|e| format!("backend {e}"))?;
        let addr = base.resolve().map_err(|e| format!("backend {url}: {e}"))?;
        Ok(Backend {
            host: base.host,
            addr,
            write_wait: WRITE_WAIT,
            retry_every: WRITE_RETRY_EVERY,
        })
    }

    /// Change how long a write waits for the server, and how often it tries.
    pub fn with_write_wait(mut self, wait: Duration, every: Duration) -> Self {
        self.write_wait = wait;
        self.retry_every = every;
        self
    }

    /// `GET /api/remote/videos`.
    pub fn videos(&self) -> Result<Vec<Video>, Error> {
        let v = self.get("/api/remote/videos")?;
        parse_videos(&v).map_err(|e| Error::Bad(format!("/api/remote/videos: {e}")))
    }

    /// `GET /api/media/vr-flags`: path → is VR (videos still pending are
    /// missing, i.e. flat).
    pub fn vr_flags(&self) -> Result<HashMap<String, bool>, Error> {
        let v = self.get("/api/media/vr-flags")?;
        Ok(v.get("flags")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(k, v)| Some((k.clone(), v.as_bool()?)))
            .collect())
    }

    /// `POST /api/remote/rating {videoId, rating}`.
    pub fn rate(&self, id: &str, rating: f64) -> Result<(), Error> {
        self.post(
            "/api/remote/rating",
            &serde_json::json!({ "videoId": id, "rating": rating }),
        )
        .map(drop)
    }

    /// `POST /api/remote/delete-duplicate {videoId, keepId}`: the server deletes `id` from
    /// disk as a copy of `keep` (rejection reason `duplicate`, favourite or not).
    pub fn delete_duplicate(&self, id: &str, keep: &str) -> Result<(), Error> {
        self.post(
            "/api/remote/delete-duplicate",
            &serde_json::json!({ "videoId": id, "keepId": keep }),
        )
        .map(drop)
    }

    /// `POST /api/remote/playlists/add-video {videoId, name}` (the server
    /// creates the playlist when no playlist has that name).
    pub fn add_to_playlist(&self, id: &str, name: &str) -> Result<(), Error> {
        self.post(
            "/api/remote/playlists/add-video",
            &serde_json::json!({ "videoId": id, "name": name }),
        )
        .map(drop)
    }

    /// `GET <path>` as JSON (null for an empty body).
    pub fn get(&self, path: &str) -> Result<Value, Error> {
        self.request("GET", path, None)
    }

    /// `GET <path>`, waiting up to `timeout` for the answer: its HTTP status
    /// (the body is read and dropped).
    pub fn status(&self, path: &str, timeout: Duration) -> Result<u16, Error> {
        self.exchange("GET", path, "", timeout)
            .map(|(status, _)| status)
    }

    fn post(&self, path: &str, body: &Value) -> Result<Value, Error> {
        let deadline = Instant::now() + self.write_wait;
        loop {
            match self.request("POST", path, Some(body.to_string())) {
                Err(Error::Down(_)) if Instant::now() + self.retry_every <= deadline => {
                    std::thread::sleep(self.retry_every)
                }
                result => return result,
            }
        }
    }

    fn request(&self, method: &str, path: &str, body: Option<String>) -> Result<Value, Error> {
        let (status, payload) =
            self.exchange(method, path, &body.unwrap_or_default(), IO_TIMEOUT)?;
        if !(200..300).contains(&status) {
            let detail = String::from_utf8_lossy(&payload);
            let detail: String = detail.chars().take(200).collect();
            return Err(Error::Bad(format!(
                "{method} {path}: HTTP {status} {detail}"
            )));
        }
        if payload.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&payload)
            .map_err(|e| Error::Bad(format!("{method} {path}: not JSON ({e})")))
    }

    /// One request with a JSON `body` (none when empty): the status and the
    /// whole body.
    fn exchange(
        &self,
        method: &str,
        path: &str,
        body: &str,
        timeout: Duration,
    ) -> Result<(u16, Vec<u8>), Error> {
        let addr = self.addr;
        let mut stream = http::connect(addr, CONNECT_TIMEOUT, timeout)
            .map_err(|e| Error::Down(format!("backend {addr}: {e} (is FunSync running?)")))?;
        let bad = |e: std::io::Error| Error::Bad(format!("{method} {path}: {e}"));
        let headers = if body.is_empty() {
            ""
        } else {
            "Content-Type: application/json\r\n"
        };
        http::send(
            &mut stream,
            method,
            path,
            &self.host,
            headers,
            body.as_bytes(),
        )
        .map_err(bad)?;
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).map_err(bad)?;
        http::parse_response(&raw).map_err(|e| Error::Bad(format!("{method} {path}: {e}")))
    }
}

/// The video list (`{videos: [...]}`). Entries without an id or a path are
/// left out.
pub fn parse_videos(v: &Value) -> Result<Vec<Video>, String> {
    let list = v
        .get("videos")
        .and_then(Value::as_array)
        .ok_or("expected a list of videos")?;
    Ok(list
        .iter()
        .filter_map(|e| {
            let id = e.get("id")?.as_str().filter(|i| !i.is_empty())?;
            let path = e.get("path")?.as_str().filter(|p| !p.is_empty())?;
            Some(Video {
                id: id.to_string(),
                path: path.to_string(),
                favorite: e.get("favorite").and_then(Value::as_bool).unwrap_or(false),
                rating: e.get("rating").and_then(Value::as_f64).unwrap_or(0.0),
                duration: e.get("duration").and_then(Value::as_f64).unwrap_or(0.0),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn reads_the_video_list() {
        let entry = json!({ "id": "ab12", "path": "/V/a.mp4", "favorite": true, "rating": 1.5, "duration": 61.2 });
        let want = vec![Video {
            id: "ab12".into(),
            path: "/V/a.mp4".into(),
            favorite: true,
            rating: 1.5,
            duration: 61.2,
        }];
        let list = json!({ "videos": [entry, { "id": "x" }, { "path": "/p" }, { "id": "", "path": "/q" }] });
        assert_eq!(parse_videos(&list).unwrap(), want);
        assert!(parse_videos(&json!({ "nope": 1 })).is_err());
    }

    #[test]
    fn a_closed_port_is_down() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let b = Backend::new(&format!("http://127.0.0.1:{port}/")).unwrap();
        assert!(matches!(b.videos(), Err(Error::Down(_))));
        assert!(matches!(
            b.status("/x", Duration::from_secs(1)),
            Err(Error::Down(_))
        ));
        assert!(Backend::new("https://x:1").is_err());
        assert!(Backend::new("http://127.0.0.1:5123/api").is_err());
    }

    #[test]
    fn the_backend_flag_wins_else_the_config_port() {
        let none = Path::new("/no/such/userData");
        assert_eq!(
            url(Some("http://10.0.0.2:5200"), none),
            "http://10.0.0.2:5200"
        );
        assert_eq!(url(None, none), "http://127.0.0.1:5300");
    }

    #[test]
    fn a_write_waits_for_a_restarting_app() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        // The app comes back 300 ms after the write is first tried.
        let server = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            let listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
            let (mut s, _) = listener.accept().unwrap();
            // Read the whole request (head + body) before answering, or the
            // early close resets the client's connection.
            let mut req = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = s.read(&mut buf).unwrap();
                req.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&req).to_string();
                let done = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                    let len = head
                        .lines()
                        .find_map(|l| l.strip_prefix("Content-Length: "))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    body.len() >= len
                });
                if done || n == 0 {
                    break;
                }
            }
            s.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 11\r\n\r\n{\"ok\":true}")
                .unwrap();
        });
        let b = Backend::new(&format!("http://127.0.0.1:{port}"))
            .unwrap()
            .with_write_wait(Duration::from_secs(5), Duration::from_millis(50));
        assert_eq!(b.add_to_playlist("v1", "Underage review"), Ok(()));
        server.join().unwrap();
    }

    #[test]
    fn a_write_gives_up_after_the_wait() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let b = Backend::new(&format!("http://127.0.0.1:{port}"))
            .unwrap()
            .with_write_wait(Duration::from_millis(200), Duration::from_millis(50));
        let started = Instant::now();
        assert!(matches!(b.rate("v1", 1.0), Err(Error::Down(_))));
        assert!(started.elapsed() >= Duration::from_millis(150));
    }
}
