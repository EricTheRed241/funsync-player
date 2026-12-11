//! PCVR companion bridge (ported from the old Electron app): a TCP client
//! to HereSphere / DeoVR's
//! timestamp server (port 23554). Packets are a 4-byte little-endian length
//! and JSON (`path`, `currentTime` s, `playbackSpeed`, `playerState` 0 =
//! playing, 1 = paused); four zero bytes every second keep it open. The
//! headset's video is looked up in the library and played on the engine.

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::data::now_ms;
use crate::scan::Video;
use crate::server::AppState;

/// No packet for this long drops the link (the old app's liveness timeout).
const LIVENESS: Duration = Duration::from_secs(8);
const MEDIA_EXT: [&str; 18] = [
    "mp4", "mkv", "webm", "avi", "mov", "wmv", "flv", "m4v", "mp3", "wav", "ogg", "flac", "aac",
    "m4a", "3gp", "ts", "mts", "m2ts",
];

#[derive(Default)]
pub struct Link {
    pub host: String,
    pub video: Option<String>,
    pub last_packet: Option<u64>,
    /// How far the last packet's time was from the script clock while
    /// playing (ms; the clock takes a share of it, `eased`).
    pub correction_ms: Option<f64>,
    deltas: VecDeque<u64>,
}

impl Link {
    /// Take a packet's arrival time (HereSphere sends about one a second).
    fn arrived(&mut self, now: u64) {
        if let Some(prev) = self.last_packet.replace(now)
            && (1..3000).contains(&(now - prev))
        {
            self.deltas.push_back(now - prev);
            if self.deltas.len() > 20 {
                self.deltas.pop_front();
            }
        }
    }

    /// Spread of the packet arrival intervals (≈ network jitter), ms.
    fn jitter(&self) -> Option<u64> {
        if self.deltas.len() < 4 {
            return None;
        }
        let n = self.deltas.len() as f64;
        let mean = self.deltas.iter().sum::<u64>() as f64 / n;
        let var = self
            .deltas
            .iter()
            .map(|d| (*d as f64 - mean).powi(2))
            .sum::<f64>()
            / n;
        Some(var.sqrt().round() as u64)
    }
}

/// `vrBridge` of `/api/status` and the dashboard's `vr`.
pub fn json(st: &AppState) -> Value {
    let d = &st.devices;
    let (connected, error) = {
        let s = d.status("vr").lock().unwrap();
        (s.connected, s.error.as_ref().map(|e| e.0.clone()))
    };
    let l = d.vr_link.lock().unwrap();
    let age = l
        .last_packet
        .filter(|_| connected)
        .map(|t| now_ms().saturating_sub(t));
    json!({
        "connected": connected,
        "linkState": match age {
            None if !connected => "disconnected",
            Some(a) if a < 5000 => "receiving",
            _ => "waiting",
        },
        "player": "heresphere",
        "host": l.host,
        "lastPacketAgeMs": age,
        "jitterMs": l.jitter(),
        "correctionMs": l.correction_ms.map(f64::round),
        "video": l.video,
        "lastError": error,
    })
}

/// The headset's path or URL as a comparable name (`vr-bridge.js`
/// `_normalizePath`): file name, URL-decoded, without media extension,
/// lower case, `_ . -` as spaces.
fn normalize(raw: &str) -> String {
    let path = match raw.split_once("://") {
        Some((_, rest)) => rest.split_once('/').map_or("", |x| x.1),
        None => raw,
    };
    let path = path.split(['?', '#']).next().unwrap_or("");
    let name = path.rsplit(['/', '\\']).next().unwrap_or("");
    let (b, mut bytes, mut i) = (name.as_bytes(), Vec::new(), 0);
    while i < b.len() {
        let hex = b
            .get(i + 1..i + 3)
            .and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok());
        match (b[i], hex) {
            (b'%', Some(x)) => {
                bytes.push(x);
                i += 3;
            }
            (c, _) => {
                bytes.push(c);
                i += 1;
            }
        }
    }
    let name = String::from_utf8_lossy(&bytes).to_lowercase();
    let name = match name.rsplit_once('.') {
        Some((stem, ext)) if MEDIA_EXT.contains(&ext) => stem.to_string(),
        _ => name,
    };
    name.replace(['_', '.', '-'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// The library video the headset plays: this server's stream URL, else
/// the same normalized file name.
pub fn find<'a>(videos: &'a [Video], raw: &str) -> Option<&'a Video> {
    if let Some((_, rest)) = raw.split_once("/api/media/stream/") {
        let id = rest.split(['?', '/', '#']).next().unwrap_or("");
        return videos.iter().find(|v| v.id == id);
    }
    let want = normalize(raw);
    videos.iter().find(|v| normalize(&v.name) == want)
}

async fn packet(r: &mut tokio::net::tcp::OwnedReadHalf) -> Result<Value, String> {
    let len = r.read_u32_le().await.map_err(|e| e.to_string())?;
    let mut buf = vec![0; len as usize];
    r.read_exact(&mut buf).await.map_err(|e| e.to_string())?;
    Ok(serde_json::from_slice(&buf).unwrap_or_default())
}

/// Connect to `settings.vr` (`lastHost`, `lastPort`) and follow the headset
/// until the link drops; the bridge owns the engine from its first packet.
pub async fn session(
    st: &Arc<AppState>,
    cfg: &Value,
    connected: impl FnOnce(),
) -> Result<(), String> {
    let host = cfg["lastHost"].as_str().unwrap_or("127.0.0.1").to_string();
    let port = cfg["lastPort"].as_u64().unwrap_or(23554) as u16;
    let sock = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::TcpStream::connect((host.as_str(), port)),
    )
    .await
    .map_err(|_| "connect timed out".to_string())?
    .map_err(|e| e.to_string())?;
    let (mut r, mut w) = sock.into_split();
    // Stops with this function, also when the bridge task is aborted.
    struct Abort(tokio::task::JoinHandle<()>);
    impl Drop for Abort {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let _keepalive = Abort(tokio::spawn(async move {
        let mut iv = tokio::time::interval(Duration::from_secs(1));
        loop {
            iv.tick().await;
            if w.write_all(&[0; 4]).await.is_err() {
                return;
            }
        }
    }));
    *st.devices.vr_link.lock().unwrap() = Link {
        host: format!("{host}:{port}"),
        ..Link::default()
    };
    connected();
    let d = &st.devices;
    let n = d.sessions.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let (mut begun, mut path) = (false, String::new());
    // The loaded video's path and the time (s) at which it counts as played through.
    let mut watch: Option<(String, f64)> = None;
    let res = loop {
        let v = match tokio::time::timeout(LIVENESS, packet(&mut r)).await {
            Err(_) => break Err("no packets for 8 s".to_string()),
            Ok(Err(e)) => break Err(e),
            Ok(Ok(v)) => v,
        };
        // The packet's time is the headset's as it arrived, whatever a new
        // video's script takes to load below.
        let arrived = Instant::now();
        d.vr_link.lock().unwrap().arrived(now_ms());
        if !begun {
            begun = true;
            super::session_begin(st, n, "vr", host.clone()).await;
        }
        let raw = v["path"].as_str().unwrap_or("");
        if !raw.is_empty() && raw != path {
            path = raw.to_string();
            let video = find(&st.snapshot.read().await.videos, raw).cloned();
            d.vr_link.lock().unwrap().video =
                Some(video.as_ref().map_or(raw.to_string(), |v| v.name.clone()));
            super::load_play(st, n, "vr", video.as_ref(), None).await;
            let lib = st.library.read().await;
            watch = video
                .map(|v| {
                    let at =
                        crate::remote::PLAYED_AT_FRACTION * crate::remote::duration(&lib, &v.path);
                    (v.path, at)
                })
                .filter(|(p, at)| *at > 0.0 && !crate::remote::is_watched(&lib, p));
        }
        let at_s = v["currentTime"].as_f64().unwrap_or(0.0);
        let paused = v["playerState"].as_i64().unwrap_or(1) == 1;
        if !paused && watch.as_ref().is_some_and(|w| at_s >= w.1) {
            let (p, _) = watch.take().unwrap();
            if crate::remote::mark_played(&mut *st.library.write().await, &p, at_s) {
                let st = st.clone();
                tokio::spawn(async move {
                    let _ = st.library_changed().await;
                });
            }
        }
        // The offset as saved now (a change applies at the next packet); as in the
        // old app negative = the device earlier, so it comes off the media time.
        let offset = super::settings(st, "vr").await["offset"]
            .as_f64()
            .unwrap_or(0.0);
        let correction = {
            let mut play = d.play.lock().unwrap();
            play.as_mut().filter(|p| p.session == n).and_then(|p| {
                let rate = v["playbackSpeed"].as_f64().unwrap_or(1.0);
                let reported = at_s * 1000.0 - offset;
                let clock = p.time_at(arrived);
                let playing = !(paused || p.paused || rate != p.rate);
                p.at = if playing {
                    eased(clock, reported)
                } else {
                    reported
                };
                p.paused = paused;
                p.rate = rate;
                p.stamp = arrived;
                playing.then_some(reported - clock)
            })
        };
        d.vr_link.lock().unwrap().correction_ms = correction;
    };
    super::session_end(st, n).await;
    res
}

/// A reported time further than this from where the script clock is: a seek.
const SEEK_MS: f64 = 1000.0;
/// The share of a smaller difference taken up per packet.
const EASE: f64 = 0.25;

/// The script clock after a timestamp packet while playing: HereSphere sends
/// about one a second, each arriving up to a few hundred ms late, so taking
/// every `reported` time as it is made the device jump back and forth
/// (70 corrections of 0.5–2 s in a 44 min session, 2026-12-09). A small
/// difference from `clock` (where the clock stands) is eased in, a quarter per
/// packet, as the old app's slew did; a seek is taken at once.
fn eased(clock: f64, reported: f64) -> f64 {
    let off = reported - clock;
    if off.abs() >= SEEK_MS {
        reported
    } else {
        clock + off * EASE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headset_paths_match_names() {
        assert_eq!(normalize("C:\\VR\\My_Scene-4K.mp4"), "my scene 4k");
        assert_eq!(
            normalize("http://192.168.1.2:5300/files/My%20Scene.4K.MP4?x=1"),
            "my scene 4k"
        );
        assert_eq!(normalize("/a/b/Scene.funscript"), "scene funscript");
    }

    #[test]
    fn late_timestamps_are_eased_in_and_seeks_taken_at_once() {
        // 400 ms off: a quarter of it now.
        assert_eq!(eased(10_000.0, 10_400.0), 10_100.0);
        assert_eq!(eased(10_000.0, 9_600.0), 9_900.0);
        // Packets alternately 200 ms early and late leave the clock within 50 ms.
        let mut clock = 0.0;
        for i in 0..20 {
            let truth = i as f64 * 1000.0;
            clock = eased(
                clock + if i == 0 { 0.0 } else { 1000.0 },
                truth + if i % 2 == 0 { 200.0 } else { -200.0 },
            );
            if i > 4 {
                assert!((clock - truth).abs() <= 60.0, "{i}: {clock} vs {truth}");
            }
        }
        // A second or more is a seek.
        assert_eq!(eased(10_000.0, 11_000.0), 11_000.0);
        assert_eq!(eased(10_000.0, 3_000.0), 3_000.0);
    }

    #[test]
    fn jitter_is_the_spread_of_packets_a_second_apart() {
        let mut l = Link::default();
        for at in [10_000, 11_000, 12_050, 13_000, 14_100, 15_000] {
            l.arrived(at);
        }
        // Intervals 1000, 1050, 950, 1100, 900.
        assert_eq!(l.jitter(), Some(71));
        // A gap of several seconds (paused, the link down) isn't an interval.
        let mut l = Link::default();
        for at in [0, 5000, 10_000, 15_000, 20_000] {
            l.arrived(at);
        }
        assert_eq!(l.jitter(), None);
    }
}
