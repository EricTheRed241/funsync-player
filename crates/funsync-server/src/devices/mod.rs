//! Device output, driven by the server. Playback comes from the web remote
//! (its playback state over `/api/remote/sync`, sent by
//! `web/remote/remote-sync.js`) or from the PCVR companion bridge
//! (HereSphere's timestamp server); the newest source owns the session. A
//! 60 Hz engine plays the video's scripts and sends TCode to a wired device:
//! USB serial on this computer, or USB on another computer through the browser
//! relay. Settings: `settings.tcode` (with its device profiles),
//! `settings.vr`,
//! `settings.player.{smoothing,speedLimit,orgasmConfig,orgasmSwitchMode}`.

mod dashboard;
mod interp;
mod profiles;
mod relay;
mod routing;
pub(crate) mod script;
mod tcode;
mod vr;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Json, Response};
use axum::routing::get;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;

use crate::data::now_ms;
use crate::server::AppState;
use interp::Action;

pub use dashboard::status;

/// Device links: the TCode output, and the VR bridge (an input).
const KINDS: [&str; 2] = ["tcode", "vr"];
/// One engine tick, in ms (60 Hz).
const TICK: f64 = 1000.0 / 60.0;
/// What the old backend tells a phone another source replaced.
const KICK_REPLACED: &str = "Another device took over this session.";
/// FUNSR MINI settings are sent again this long after each connect.
const FUNSR_RESEND: Duration = Duration::from_millis(2500);
/// Gap between FUNSR MINI settings commands (each one is a flash write).
const FUNSR_GAP: Duration = Duration::from_millis(800);
/// Sessions kept in `settings.sessions.history` (a web-remote session is
/// one video: an hour's run is 25 of them), and how many the pages get.
const HISTORY_MAX: usize = 300;
const HISTORY_SHOWN: usize = 50;
/// After a phone's session ends, how long a video rated out while it played
/// keeps its file: a dropped connection that comes back within it changes
/// nothing.
const LEFT_GRACE: Duration = Duration::from_secs(30);

type Axes = Arc<Vec<(String, Vec<Action>)>>;

#[derive(Clone)]
struct Play {
    session: u64,
    /// `web-remote` or `vr`.
    source: &'static str,
    video_id: String,
    name: String,
    axes: Axes,
    at: f64,
    paused: bool,
    rate: f64,
    stamp: Instant,
    /// The Orgasm Switch's looping script and when it started.
    orgasm: Option<(Axes, Instant)>,
    /// Stopped by the Orgasm Switch's finish (toggle mode) until `play`.
    halted: bool,
    /// The Edge hold: devices idle while it lasts.
    edge: bool,
}

impl Play {
    /// Media time now, extrapolated from the last state.
    fn time(&self) -> f64 {
        self.time_at(Instant::now())
    }

    /// Media time at `when` (not before the last state).
    fn time_at(&self, when: Instant) -> f64 {
        if self.paused {
            self.at
        } else {
            let since = when.saturating_duration_since(self.stamp);
            self.at + since.as_secs_f64() * 1000.0 * self.rate
        }
    }

    /// Apply a phone message (`play`, `pause`, `seek`, `state`, `ended`).
    fn apply(&mut self, m: &Value) {
        self.at = m["at"].as_f64().unwrap_or_else(|| self.time());
        self.paused = match m["type"].as_str() {
            Some("play") => {
                self.halted = false;
                false
            }
            Some("pause" | "ended") => true,
            Some("state") => m["paused"].as_bool().unwrap_or(self.paused),
            _ => self.paused,
        };
        self.rate = m["rate"].as_f64().unwrap_or(self.rate);
        self.stamp = Instant::now();
    }

    /// What to play now: the orgasm loop, or the video's scripts at its
    /// time; None when nothing should move.
    fn now(&self) -> Option<(&Axes, f64)> {
        if let Some((axes, start)) = &self.orgasm {
            let len = axes[0].1.last().map_or(1.0, |a| a.at.max(1.0));
            return Some((axes, start.elapsed().as_secs_f64() * 1000.0 % len));
        }
        (!self.paused && !self.halted && !self.edge).then(|| (&self.axes, self.time()))
    }
}

/// A device link, as `/api/status` and the dashboard report it.
#[derive(Default)]
struct Status {
    running: bool,
    connected: bool,
    /// Connected at least once since Connect.
    ever: bool,
    /// Connected since / down since.
    since: Option<u64>,
    attempts: u32,
    retry_ms: u64,
    next_retry: Option<u64>,
    error: Option<(String, u64)>,
    commands: u64,
    bytes: u64,
    last_send: Option<u64>,
    /// Frames the link wrote to the device (the relay: handed to the tab),
    /// and those it couldn't.
    written: u64,
    failed: u64,
}

struct Out<T> {
    tx: watch::Sender<T>,
    task: Mutex<Option<JoinHandle<()>>>,
    status: Mutex<Status>,
}

impl<T: Default> Default for Out<T> {
    fn default() -> Self {
        Self {
            tx: watch::channel(T::default()).0,
            task: Mutex::default(),
            status: Mutex::default(),
        }
    }
}

#[derive(Default)]
pub struct Devices {
    play: Mutex<Option<Play>>,
    sessions: AtomicU64,
    /// The source session that drives the devices; older phones are kicked.
    active: AtomicU64,
    kick: Notify,
    /// The current session (`session-tracker.js` shape).
    current: Mutex<Option<Value>>,
    /// `(ip, videoId)` of the active phone.
    phone: Mutex<Option<(String, String)>>,
    ticking: AtomicBool,
    /// The Devices page's stroke test is running.
    testing: AtomicBool,
    tcode: Out<String>,
    vr: Out<()>,
    vr_link: Mutex<vr::Link>,
    telem: Mutex<dashboard::Telem>,
    relay: Mutex<relay::Relay>,
    /// The scene a headset last asked for: when, and `{player, video, ip}`.
    headset: Mutex<Option<(u64, Value)>>,
}

impl Devices {
    fn out_status(&self, kind: &str) -> (&Mutex<Status>, &Mutex<Option<JoinHandle<()>>>) {
        match kind {
            "tcode" => (&self.tcode.status, &self.tcode.task),
            _ => (&self.vr.status, &self.vr.task),
        }
    }

    fn status(&self, kind: &str) -> &Mutex<Status> {
        self.out_status(kind).0
    }

    fn connected(&self, kind: &str) -> bool {
        self.status(kind).lock().unwrap().connected
    }

    /// The session going on now, as the history will keep it.
    pub(crate) fn current(&self) -> Option<Value> {
        self.current.lock().unwrap().clone()
    }

    /// Whether the current session (a phone's player, the VR bridge) has
    /// this video open.
    pub fn playing(&self, video_id: &str) -> bool {
        self.current
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|c| c["videoId"] == video_id)
    }

    pub(crate) fn event(&self, kind: &str, level: &str, text: String) {
        self.telem.lock().unwrap().event(kind, level, text);
    }

    /// A headset asked for a scene (`headset` of `/api/status`).
    pub(crate) fn headset_asked(&self, player: &str, video: &str, ip: String) {
        let what = json!({"player": player, "video": video, "ip": ip});
        *self.headset.lock().unwrap() = Some((now_ms(), what));
    }

    /// The TCode link wrote a frame to the device, or failed to.
    fn wrote(&self, ok: bool) {
        let mut s = self.tcode.status.lock().unwrap();
        if ok {
            s.written += 1;
        } else {
            s.failed += 1;
        }
    }
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/remote/sync", get(sync))
        .route("/api/devices", get(get_devices).post(post_devices))
        .route("/api/devices/routing", get(get_routing).post(post_routing))
        .route("/api/devices/test", axum::routing::post(device_test))
        .route("/api/remote/edge", axum::routing::post(edge))
        .route("/api/remote/tcode-relay", get(relay::endpoint))
        .merge(dashboard::routes())
}

/// Start the engine and reconnect the links that were connected.
pub async fn start(st: &Arc<AppState>) {
    ensure_ticker(st);
    for kind in KINDS {
        if settings(st, kind).await["autoConnect"] == true {
            connect(st, kind);
        }
    }
}

async fn settings(st: &AppState, kind: &str) -> Value {
    st.library.read().await.config["settings"][kind].clone()
}

/// `{tcode, vr, player: {…}}`, without cloning the rest of `settings`.
fn settings_of(lib: &crate::data::Library) -> Value {
    let s = &lib.config["settings"];
    let p = &s["player"];
    json!({
        "tcode": s["tcode"],
        "vr": s["vr"],
        "player": {"smoothing": p["smoothing"], "speedLimit": p["speedLimit"],
                   "orgasmConfig": p["orgasmConfig"], "orgasmSwitchMode": p["orgasmSwitchMode"]},
    })
}

async fn device_settings(st: &AppState) -> Value {
    settings_of(&*st.library.read().await)
}

fn disconnect(st: &AppState, kind: &str) {
    if let Some(h) = st.devices.out_status(kind).1.lock().unwrap().take() {
        h.abort();
        st.devices
            .event("link", "info", format!("{kind} disconnected"));
    }
    *st.devices.status(kind).lock().unwrap() = Status::default();
}

/// Send the FUNSR MINI's `D` settings, when it is the active profile: one
/// command at a time, `FUNSR_GAP` apart. The Mini saves each setting to
/// flash ("saved, please reboot!") and drops what arrives meanwhile, so a
/// burst kept only the first ones (seen 2026-12-03: `DSP1` after `DAG` /
/// `DKP` never stuck).
fn send_funsr(st: &Arc<AppState>, tc: &Value) {
    let cmds = profiles::funsr_commands(&tc["funsr"]);
    if profiles::active(tc) != "funsr-mini" || cmds.is_empty() || !st.devices.connected("tcode") {
        return;
    }
    let st = st.clone();
    tokio::spawn(async move {
        for cmd in cmds {
            if !st.devices.connected("tcode") {
                break;
            }
            st.devices.tcode.tx.send_replace(cmd);
            tokio::time::sleep(FUNSR_GAP).await;
        }
    });
}

/// One TCode frame outside playback (the stroke test), counted like the engine's.
fn send_tcode(d: &Devices, frame: String) {
    let mut s = d.tcode.status.lock().unwrap();
    s.commands += 1;
    s.bytes += frame.len() as u64;
    s.last_send = Some(now_ms());
    drop(s);
    d.telem.lock().unwrap().command(&frame);
    d.tcode.tx.send_replace(frame);
}

/// The Device tab's **Test**: the stroke axis to its min, then min → max →
/// min, then (twist on) the same on the twist axis and back to its middle
/// (`tcode::device_test`, 6 s + 7 s), to see that the device and its twist
/// move and how far. Refused (409) while a video drives the devices, with no
/// TCode device connected, with both axes off or while a test runs; it stops
/// when playback starts or the device drops.
async fn device_test(State(st): State<Arc<AppState>>) -> Response {
    let d = &st.devices;
    let playing = |d: &Devices| {
        d.play
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|p| p.now().is_some())
    };
    let steps = tcode::device_test(&settings(&st, "tcode").await);
    let refuse = if !d.connected("tcode") {
        Some("No TCode device connected.")
    } else if playing(d) {
        Some("A video is playing: pause it first.")
    } else if steps.is_empty() {
        Some("The stroke (L0) and twist (R0) axes are off.")
    } else if d.testing.swap(true, Ordering::SeqCst) {
        Some("A test is already running.")
    } else {
        None
    };
    if let Some(why) = refuse {
        return (StatusCode::CONFLICT, why).into_response();
    }
    let ms: u64 = steps.iter().map(|s| s.1).sum();
    let twist = steps.iter().any(|s| s.0.starts_with("R0"));
    let what = if twist { "stroke and twist" } else { "stroke" };
    d.event("link", "info", format!("device test: {what} min, max, min"));
    let st2 = st.clone();
    tokio::spawn(async move {
        let d = &st2.devices;
        for (frame, hold) in steps {
            if !d.connected("tcode") || playing(d) {
                break;
            }
            send_tcode(d, frame);
            tokio::time::sleep(Duration::from_millis(hold)).await;
        }
        d.testing.store(false, Ordering::SeqCst);
    });
    Json(json!({"ok": true, "ms": ms})).into_response()
}

/// A USB serial device that was replugged into another socket has another
/// port name: when the saved port is gone and its adapter is on one other port
/// (`tcode::moved_port`), save that port and connect there.
async fn follow_port(st: &AppState, cfg: &mut Value) {
    let old = cfg["port"].as_str().unwrap_or("").to_string();
    let Some(port) = tcode::moved_local_port(&old) else {
        return;
    };
    st.library
        .write()
        .await
        .section_mut("tcode")
        .insert("port".into(), json!(port));
    let _ = st.save().await;
    st.devices.event(
        "link",
        "info",
        format!("tcode device moved from {old} to {port}"),
    );
    cfg["port"] = json!(port);
}

/// (Re)connect `kind`, retrying every 5 s for a minute, then every minute;
/// a USB serial port that isn't there is looked for every 5 s (hot-plug), on
/// whatever port its adapter shows up (`follow_port`).
fn connect(st: &Arc<AppState>, kind: &'static str) {
    disconnect(st, kind);
    ensure_ticker(st);
    st.devices.status(kind).lock().unwrap().running = true;
    let st2 = st.clone();
    let h = tokio::spawn(async move {
        let d = &st2.devices;
        loop {
            let mut cfg = settings(&st2, kind).await;
            if kind == "tcode" && cfg["transport"] == "serial" {
                follow_port(&st2, &mut cfg).await;
            }
            let on = || {
                *d.status(kind).lock().unwrap() = Status {
                    running: true,
                    connected: true,
                    ever: true,
                    since: Some(now_ms()),
                    ..Status::default()
                };
                let to = if kind == "tcode" {
                    dashboard::address(&cfg)
                } else {
                    format!("{}:{}", cfg["lastHost"], cfg["lastPort"])
                };
                d.event("link", "ok", format!("{kind} connected to {to}"));
                if kind == "tcode" {
                    let (st3, cfg) = (st2.clone(), cfg.clone());
                    tokio::spawn(async move {
                        let known = json!({"id": "tcode", "label": dashboard::label(&cfg), "type": "tcode"});
                        register_known(&st3, known).await;
                        tokio::time::sleep(FUNSR_RESEND).await;
                        send_funsr(&st3, &cfg);
                    });
                }
            };
            let r = match kind {
                "tcode" if cfg["transport"] == "remote-serial" => {
                    relay::session(&st2, &mut d.tcode.tx.subscribe(), on).await
                }
                "tcode" => {
                    let rx = &mut d.tcode.tx.subscribe();
                    tcode::session(&cfg, rx, on, |ok| d.wrote(ok)).await
                }
                _ => vr::session(&st2, &cfg, on).await,
            };
            let err = r.err().unwrap_or_default();
            let unplugged = kind == "tcode"
                && cfg["transport"] == "serial"
                && !std::path::Path::new(cfg["port"].as_str().unwrap_or("")).exists();
            let (wait, dropped) = {
                let mut s = d.status(kind).lock().unwrap();
                let now = now_ms();
                let dropped = s.connected;
                if dropped {
                    s.connected = false;
                    s.attempts = 0;
                    s.since = Some(now);
                    d.event("link", "bad", format!("{kind} dropped: {err}"));
                } else if s.error.as_ref().is_none_or(|e| e.0 != err) {
                    d.event("link", "warn", format!("{kind} connect failed: {err}"));
                }
                s.since.get_or_insert(now);
                s.attempts += 1;
                s.retry_ms = if cfg["transport"] == "remote-serial" && kind == "tcode" {
                    // A tab attaching should start the device at once.
                    1000
                } else if kind == "vr" {
                    // A headset drops off Wi-Fi for seconds at a time and HereSphere is
                    // opened long after the server (4 drops of 11–18 s in a 44 min
                    // session, 2026-12-09): every second for half a minute, then every
                    // 5 s for as long as the bridge is on.
                    if s.attempts <= 30 { 1000 } else { 5000 }
                } else if s.attempts <= 12 || unplugged {
                    5000
                } else {
                    60_000
                };
                s.next_retry = Some(now + s.retry_ms);
                s.error = Some((err, now));
                (s.retry_ms, dropped)
            };
            // The session counts the device's drops (`last_run.rs`).
            if dropped
                && kind == "tcode"
                && let Some(c) = d.current.lock().unwrap().as_mut()
            {
                c["drops"] = json!(c["drops"].as_u64().unwrap_or(0) + 1);
            }
            tokio::time::sleep(Duration::from_millis(wait)).await;
        }
    });
    *st.devices.out_status(kind).1.lock().unwrap() = Some(h);
}

/// Keep the TCode device in `settings.knownDevices` as the renderer does
/// (`_registerKnownDevice`).
async fn register_known(st: &AppState, entry: Value) {
    let changed = {
        let mut lib = st.library.write().await;
        let settings = lib.config["settings"].as_object_mut();
        let Some(settings) = settings else { return };
        let known = settings.entry("knownDevices").or_insert_with(|| json!([]));
        if !known.is_array() {
            *known = json!([]);
        }
        let known = known.as_array_mut().unwrap();
        let before = known.clone();
        match known.iter_mut().find(|k| k["id"] == entry["id"]) {
            Some(k) => {
                for (key, v) in entry.as_object().unwrap() {
                    k[key] = v.clone();
                }
            }
            None => known.push(entry),
        }
        *known != before
    };
    if changed {
        let _ = st.save().await;
    }
}

/// Store the new path of route `slot`'s script, found again in the video's
/// folder, in the video's association.
async fn heal_route(st: &AppState, path: &str, slot: usize, script: String) {
    {
        let mut lib = st.library.write().await;
        let routes = &mut lib.lib_mut("associations")[path]["custom"]["routes"];
        if routes[slot].is_object() {
            routes[slot]["scriptPath"] = json!(script);
        }
    }
    let _ = st.save().await;
}

/// The engine takes the device settings this often, in ticks (10 times a second).
const SETTINGS_TICKS: u64 = 6;
/// A tick this late (ms) is named in the dashboard's timeline.
const TICK_STALL_MS: u64 = 100;

/// The 60 Hz engine: one task, started with the server. Also takes the
/// dashboard's sample once a second.
fn ensure_ticker(st: &Arc<AppState>) {
    if st.devices.ticking.swap(true, Ordering::SeqCst) {
        return;
    }
    let st = st.clone();
    tokio::spawn(async move {
        let d = &st.devices;
        let mut iv = tokio::time::interval(Duration::from_secs_f64(TICK / 1000.0));
        iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last = HashMap::new();
        let (mut s, mut stale) = (Value::Null, true);
        // The longest time between two ticks since the last sample.
        let (mut prev, mut gap) = (Instant::now(), 0u64);
        for n in 0u64.. {
            iv.tick().await;
            gap = gap.max(prev.elapsed().as_millis() as u64);
            prev = Instant::now();
            // Never wait for the library: a write to it (a rating, the refresh
            // after a headset's play event, a scan) would hold every tick, and
            // the device with it. The settings are taken when it is free.
            stale |= n % SETTINGS_TICKS == 0;
            if stale && let Ok(lib) = st.library.try_read() {
                s = settings_of(&lib);
                stale = false;
            }
            let play = d.play.lock().unwrap().clone();
            if n % 60 == 0 {
                let mut sample = dashboard::sample(&st, play.as_ref(), &s);
                sample["sync"]["tickGapMs"] = json!(gap);
                if gap >= TICK_STALL_MS {
                    d.event(
                        "engine",
                        "warn",
                        format!("the sync engine stood still for {gap} ms"),
                    );
                }
                gap = 0;
                d.telem.lock().unwrap().sample(sample);
            }
            let Some((axes, t)) = play.as_ref().and_then(Play::now) else {
                continue;
            };
            let (tc, player) = (&s["tcode"], &s["player"]);
            if d.connected("tcode") {
                // Negative = commands earlier (the old app's convention): the
                // device plays the script that much ahead of the media time.
                let off = tc["defaultOffset"].as_f64().unwrap_or(0.0);
                let f = tcode::frame(axes, t - off, tc, player, TICK, &mut last);
                let sent = d.tcode.tx.send_if_modified(|v| {
                    !f.is_empty() && *v != f && {
                        v.clone_from(&f);
                        true
                    }
                });
                if sent {
                    let mut s = d.tcode.status.lock().unwrap();
                    s.commands += 1;
                    s.bytes += f.len() as u64;
                    s.last_send = Some(now_ms());
                    drop(s);
                    d.telem.lock().unwrap().command(&f);
                }
            }
        }
    });
}

/// Start a session for `source`; the current one (another source, or
/// another phone) ends and is kept in the history, last wins: an evicted
/// phone is kicked, an evicted VR bridge is disconnected.
async fn session_begin(st: &Arc<AppState>, n: u64, source: &str, identifier: String) {
    let d = &st.devices;
    let old = d.current.lock().unwrap().replace(json!({
        "id": n, "source": source, "identifier": identifier,
        "startedAt": now_ms(), "endedAt": null, "videoName": null, "videoId": null, "videos": [],
    }));
    d.active.store(n, Ordering::SeqCst);
    d.kick.notify_waiters();
    if source == "vr" {
        *d.phone.lock().unwrap() = None;
    }
    if let Some(old) = old {
        if old["source"] == "vr" && source != "vr" {
            disconnect(st, "vr");
            d.event(
                "session",
                "info",
                "the web remote took over from the VR bridge".into(),
            );
        } else if old["source"] == "web-remote" && source == "vr" {
            d.event(
                "session",
                "info",
                "the VR bridge took over from the web remote".into(),
            );
        }
        finish(st, old).await;
    }
}

/// End session `n` if it is still the current one.
async fn session_end(st: &AppState, n: u64) {
    let old = {
        let mut cur = st.devices.current.lock().unwrap();
        let mine = cur.as_ref().is_some_and(|c| c["id"] == n);
        if mine { cur.take() } else { None }
    };
    if let Some(old) = old {
        finish(st, old).await;
    }
}

/// Close a session and keep it in `settings.sessions.history` (newest last,
/// [`HISTORY_MAX`] at most).
async fn finish(st: &AppState, mut s: Value) {
    let now = now_ms();
    s["endedAt"] = json!(now);
    if let Some(v) = s["videos"].as_array_mut().and_then(|v| v.last_mut()) {
        v["endedAt"] = json!(now);
    }
    {
        let mut lib = st.library.write().await;
        let sec = lib.section_mut("sessions");
        let h = sec.entry("history").or_insert_with(|| json!([]));
        if !h.is_array() {
            *h = json!([]);
        }
        let h = h.as_array_mut().unwrap();
        h.push(s);
        let extra = h.len().saturating_sub(HISTORY_MAX);
        h.drain(..extra);
    }
    let _ = st.save().await;
}

/// Load the video's script (or variant) for session `n` and make it what
/// the engine plays, keeping the playback state. True when it has one.
async fn load_play(
    st: &AppState,
    n: u64,
    source: &'static str,
    video: Option<&crate::scan::Video>,
    variant: Option<&str>,
) -> bool {
    let d = &st.devices;
    let entry = match video {
        Some(v) => st.library.read().await.lib()["associations"][&v.path].clone(),
        None => Value::Null,
    };
    let loaded = match video {
        Some(v) => {
            let (v, variant) = (v.clone(), variant.map(String::from));
            tokio::task::spawn_blocking(move || {
                let mut axes = script::load(&v, variant.as_deref())?;
                let dir = std::path::Path::new(&v.path).parent()?;
                let route = routing::load(&entry, dir);
                let routed = route.is_some();
                let moved = route.and_then(|r| {
                    axes[0].1 = r.actions;
                    r.moved
                });
                Some((axes, routed, moved))
            })
            .await
            .ok()
            .flatten()
        }
        None => None,
    };
    let loaded = match (video, loaded) {
        (Some(v), Some((a, routed, moved))) => {
            if let Some((slot, script)) = moved {
                heal_route(st, &v.path, slot, script).await;
            }
            Some((a, routed))
        }
        _ => None,
    };
    // The script's axes, and whether a device is there to play them: kept
    // with the video for the Last run block (`last_run.rs`).
    let axes: Vec<&str> = loaded
        .iter()
        .flat_map(|(a, _)| a.iter().map(|x| x.0.as_str()))
        .collect();
    let device = d.connected("tcode");
    if let Some(v) = video {
        let mut cur = d.current.lock().unwrap();
        if let Some(c) = cur.as_mut().filter(|c| c["id"] == n) {
            if let Some(prev) = c["videos"].as_array_mut().and_then(|x| x.last_mut()) {
                prev["endedAt"] = json!(now_ms());
            }
            c["videoName"] = json!(v.name);
            c["videoId"] = json!(v.id);
            c["videos"].as_array_mut().unwrap().push(json!({
                "name": v.name, "startedAt": now_ms(), "endedAt": null,
                "axes": axes, "device": device,
            }));
        }
    }
    if let (Some(v), Some((_, routed))) = (video, &loaded) {
        let what = variant.map_or(String::new(), |l| format!(" ({l})"));
        let routed = if *routed { ", custom routing" } else { "" };
        d.event(
            "script",
            "info",
            format!("{}{what}: axes {}{routed}", v.name, axes.join(" ")),
        );
    }
    let ready = loaded.is_some();
    let mut play = d.play.lock().unwrap();
    let prev = play.take().filter(|p| p.session == n);
    *play = loaded.map(|(a, _)| {
        let mut p = prev.unwrap_or(Play {
            session: n,
            source,
            video_id: video.map_or(String::new(), |v| v.id.clone()),
            name: video.map_or(String::new(), |v| v.name.clone()),
            axes: Arc::default(),
            at: 0.0,
            paused: true,
            rate: 1.0,
            stamp: Instant::now(),
            orgasm: None,
            halted: false,
            edge: false,
        });
        if let Some(v) = video {
            (p.video_id, p.name) = (v.id.clone(), v.name.clone());
        }
        p.axes = Arc::new(a);
        p
    });
    ready
}

async fn device_status(st: &AppState) -> Value {
    let tc = settings(st, "tcode").await;
    let mut devices = Vec::new();
    if st.devices.connected("tcode") {
        devices.push(json!({"kind": "tcode", "label": dashboard::label(&tc),
                            "offsetMs": tc["defaultOffset"].as_i64().unwrap_or(0)}));
    }
    json!({"type": "device-status", "devices": devices})
}

/// The Orgasm Switch's state for the phone's button.
async fn orgasm_state(st: &AppState, n: u64) -> Value {
    let p = &device_settings(st).await["player"];
    let active = st
        .devices
        .play
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|x| x.session == n && x.orgasm.is_some());
    json!({"type": "orgasm-state", "configured": script_configured(&p["orgasmConfig"]),
           "active": active, "mode": if p["orgasmSwitchMode"] == "toggle" { "toggle" } else { "hold" }})
}

fn script_configured(cfg: &Value) -> bool {
    cfg["active"].is_string()
}

/// `orgasm-hold` from the phone: hold mode plays the looping orgasm script
/// while held; toggle mode starts it on one press and on the next stops the
/// devices until playback starts again.
async fn orgasm_hold(st: &AppState, n: u64, active: bool) {
    let p = device_settings(st).await["player"].clone();
    let toggle = p["orgasmSwitchMode"] == "toggle";
    if toggle && !active {
        return;
    }
    let running = st
        .devices
        .play
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|x| x.orgasm.is_some());
    let start = if toggle { !running } else { active };
    let plan = if start {
        let cfg = p["orgasmConfig"].clone();
        tokio::task::spawn_blocking(move || script::orgasm(&cfg))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    if let Some(x) = st
        .devices
        .play
        .lock()
        .unwrap()
        .as_mut()
        .filter(|x| x.session == n)
    {
        x.halted = toggle && running;
        if plan.is_some() {
            x.edge = false;
        }
        x.orgasm = plan.map(|a| (Arc::new(a), Instant::now()));
    }
}

#[derive(Deserialize)]
struct SyncQuery {
    #[serde(rename = "videoId")]
    video_id: String,
}

async fn sync(
    ws: WebSocketUpgrade,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Query(q): Query<SyncQuery>,
    State(st): State<Arc<AppState>>,
) -> Response {
    ws.on_upgrade(move |sock| sync_session(st, q.video_id, addr.ip().to_string(), sock))
}

async fn send(sock: &mut WebSocket, v: Value) {
    let _ = sock.send(Message::text(v.to_string())).await;
}

async fn send_script(sock: &mut WebSocket, ready: bool) {
    let kind = if ready {
        "script-ready"
    } else {
        "script-missing"
    };
    send(sock, json!({"type": kind})).await;
}

/// One phone playing one video; the newest source drives the devices and
/// an older phone is sent `kicked`.
async fn sync_session(st: Arc<AppState>, id: String, ip: String, mut sock: WebSocket) {
    let d = &st.devices;
    ensure_ticker(&st);
    let n = d.sessions.fetch_add(1, Ordering::SeqCst) + 1;
    session_begin(&st, n, "web-remote", ip.clone()).await;
    *d.phone.lock().unwrap() = Some((ip, id.clone()));
    let video = st.video(&id).await;
    // The time (ms) at which this video counts as played through, while it isn't watched yet.
    let mut watch_at = match &video {
        Some(v) => {
            let lib = st.library.read().await;
            let at = crate::remote::PLAYED_AT_FRACTION * crate::remote::duration(&lib, &v.path);
            (at > 0.0 && !crate::remote::is_watched(&lib, &v.path)).then_some(at * 1000.0)
        }
        None => None,
    };
    let mut stall = Stall::default();
    let ready = load_play(&st, n, "web-remote", video.as_ref(), None).await;
    send_script(&mut sock, ready).await;
    send(&mut sock, device_status(&st).await).await;
    send(&mut sock, orgasm_state(&st, n).await).await;
    loop {
        let kicked = d.kick.notified();
        tokio::pin!(kicked);
        kicked.as_mut().enable();
        if d.active.load(Ordering::SeqCst) != n {
            send(
                &mut sock,
                json!({"type": "kicked", "reason": KICK_REPLACED}),
            )
            .await;
            d.event("phone", "info", "another source took over".into());
            return;
        }
        let msg = tokio::select! {
            m = sock.recv() => m,
            _ = kicked => continue,
        };
        let Some(Ok(msg)) = msg else { break };
        let Message::Text(text) = msg else { continue };
        let Ok(m) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        match m["type"].as_str() {
            Some("bye") => break,
            Some("set-offset") => {
                if m["device"] == "tcode" {
                    let ms = m["ms"].as_f64().unwrap_or(0.0).clamp(-2000.0, 2000.0);
                    st.library
                        .write()
                        .await
                        .section_mut("tcode")
                        .insert("defaultOffset".into(), json!(ms as i64));
                    let _ = st.save().await;
                }
                send(&mut sock, device_status(&st).await).await;
            }
            Some("switch-variant") => {
                let label = m["label"].as_str().unwrap_or("");
                // The variant that is the main script plays as the main script.
                let variant = video
                    .as_ref()
                    .and_then(|v| {
                        v.variants.iter().find(|x| {
                            x.label == label && Some(&x.path) != v.funscript_path.as_ref()
                        })
                    })
                    .map(|x| x.label.as_str());
                let ready = load_play(&st, n, "web-remote", video.as_ref(), variant).await;
                send_script(&mut sock, ready).await;
                send(
                    &mut sock,
                    json!({"type": "variant-changed", "label": label}),
                )
                .await;
            }
            Some("orgasm-hold") => {
                orgasm_hold(&st, n, m["active"] == true).await;
                send(&mut sock, orgasm_state(&st, n).await).await;
            }
            _ => {
                let (playing_at, stalled) = {
                    let mut play = d.play.lock().unwrap();
                    match play.as_mut().filter(|p| p.session == n) {
                        Some(p) => {
                            let was_playing = !p.paused;
                            p.apply(&m);
                            // A `seek` message says nothing about playing or not.
                            let known = matches!(
                                m["type"].as_str(),
                                Some("state" | "play" | "pause" | "ended")
                            );
                            let ended = known
                                .then(|| {
                                    let why = m["why"].as_str();
                                    stall.note(was_playing, p.paused, why, Instant::now())
                                })
                                .flatten();
                            ((!p.paused).then_some(p.at), ended.map(|e| (e, p.at)))
                        }
                        None => (None, None),
                    }
                };
                if let Some(((why, ms), at)) = stalled {
                    let (level, text) = stall_event(&why, ms, at);
                    d.event("phone", level, text);
                }
                if let (Some(at), Some(v)) = (playing_at, &video)
                    && watch_at.is_some_and(|w| at >= w)
                {
                    watch_at = None;
                    let marked = crate::remote::mark_played(
                        &mut *st.library.write().await,
                        &v.path,
                        at / 1000.0,
                    );
                    if marked {
                        let _ = st.library_changed().await;
                    }
                }
            }
        }
    }
    {
        let mut play = d.play.lock().unwrap();
        if play.as_ref().is_some_and(|p| p.session == n) {
            *play = None;
        }
    }
    if d.active.load(Ordering::SeqCst) == n {
        *d.phone.lock().unwrap() = None;
    }
    session_end(&st, n).await;
    // What was held back while this video played (`AppState::sweep_rejected`).
    tokio::spawn(async move {
        tokio::time::sleep(LEFT_GRACE).await;
        st.left_player().await;
    });
}

/// The current session (with its live state) and the history.
async fn sessions_json(st: &AppState) -> Value {
    let mut cur = st.devices.current.lock().unwrap().clone();
    if let Some(c) = cur.as_mut() {
        let play = st.devices.play.lock().unwrap().clone();
        let p = play.filter(|p| c["id"] == p.session);
        c["state"] = json!(match &p {
            None if c["videoId"].is_null() => "idle",
            None => "no-script",
            Some(p) if p.paused => "paused",
            Some(_) => "playing",
        });
        c["currentTime"] = json!(p.as_ref().map(|p| (p.time() / 1000.0).max(0.0)));
        c["actionCount"] = json!(p.as_ref().map(|p| p.axes[0].1.len()));
    }
    let lib = st.library.read().await;
    let history = lib.config["settings"]["sessions"]["history"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    json!({"current": cur, "history": history[history.len().saturating_sub(HISTORY_SHOWN)..]})
}

async fn devices_json(st: &AppState) -> Value {
    let mut s = device_settings(st).await;
    let status = |k: &str| {
        let s = st.devices.status(k).lock().unwrap();
        json!({"connected": s.connected, "error": s.error.as_ref().map(|e| &e.0)})
    };
    let mut tc = status("tcode");
    tc["label"] = json!(dashboard::label(&s["tcode"]));
    s["status"] = json!({"tcode": tc, "vr": vr::json(st)});
    s["profile"] = json!(profiles::active(&s["tcode"]));
    s["sessions"] = sessions_json(st).await;
    // For the Device tab's FUNSR setup: the USB serial ports this computer has now.
    s["serialPorts"] = json!(tcode::local_serial_ports());
    s
}

async fn get_devices(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(devices_json(&st).await)
}

/// `{kind: tcode|vr|player, settings?: {…merged…}, action?:
/// connect|disconnect, profile?: funsr-mini|custom}`. Picking another
/// TCode profile disconnects, swaps the settings and connects the new one
/// (unless it was disconnected last time).
async fn post_devices(State(st): State<Arc<AppState>>, Json(b): Json<Value>) -> Response {
    let Some(kind) = ["tcode", "vr", "player"]
        .into_iter()
        .find(|k| b["kind"] == *k)
    else {
        return (StatusCode::BAD_REQUEST, "kind: tcode, vr or player").into_response();
    };
    let mut action = b["action"].as_str();
    let (switched, tc) = {
        let mut lib = st.library.write().await;
        let sec = lib.section_mut(kind);
        let switched = kind == "tcode"
            && b["profile"]
                .as_str()
                .is_some_and(|p| profiles::switch(sec, p));
        for (k, v) in b["settings"].as_object().into_iter().flatten() {
            sec.insert(k.clone(), v.clone());
        }
        if switched && action.is_none() && sec.get("autoConnect") != Some(&json!(false)) {
            action = Some("connect");
        }
        if kind != "player" && action.is_some() {
            sec.insert("autoConnect".into(), json!(action == Some("connect")));
        }
        (switched, Value::Object(sec.clone()))
    };
    if let Err(e) = st.save().await {
        return (StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }
    if switched {
        disconnect(&st, "tcode");
    }
    let kind = KINDS.into_iter().find(|k| *k == kind);
    match (kind, action) {
        (Some(k), Some("connect")) => connect(&st, k),
        (Some(k), Some("disconnect")) => disconnect(&st, k),
        (Some("tcode"), None) if b["settings"].get("funsr").is_some() => send_funsr(&st, &tc),
        (Some("tcode"), None) if b["settings"].get("remoteBaudRate").is_some() => {
            relay::reconfigure(&st, &tc)
        }
        _ => {}
    }
    Json(devices_json(&st).await).into_response()
}

#[derive(Deserialize)]
struct EdgeBody {
    active: bool,
}

/// The Edge hold (Z in the old player, `extras.js` here): the devices idle
/// while it is held (`player.edgeHoldMode` `toggle`: each press flips it);
/// ignored while the Orgasm Switch plays.
async fn edge(State(st): State<Arc<AppState>>, Json(b): Json<EdgeBody>) -> Json<Value> {
    let toggle = device_settings(&st).await["player"]["edgeHoldMode"] == "toggle";
    let mut play = st.devices.play.lock().unwrap();
    let Some(p) = play.as_mut().filter(|p| p.orgasm.is_none()) else {
        return Json(json!({"active": false}));
    };
    if !toggle {
        p.edge = b.active;
    } else if b.active {
        p.edge = !p.edge;
    }
    Json(json!({"active": p.edge}))
}

#[derive(Deserialize)]
struct RoutingQuery {
    #[serde(rename = "videoId")]
    video_id: String,
}

/// The custom-routing editor's data: the video, the scripts in its folder,
/// the TCode device to route and the stored routes.
async fn get_routing(State(st): State<Arc<AppState>>, Query(q): Query<RoutingQuery>) -> Response {
    let Some(v) = st.video(&q.video_id).await else {
        return (StatusCode::NOT_FOUND, "no such video").into_response();
    };
    let dir = std::path::Path::new(&v.path)
        .parent()
        .map(|d| d.to_path_buf());
    let mut scripts: Vec<String> = dir
        .and_then(|d| std::fs::read_dir(d).ok())
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path().to_string_lossy().into_owned())
        .filter(|p| {
            p.ends_with(".funscript") && !p.rsplit('/').next().unwrap_or("").starts_with("._")
        })
        .collect();
    scripts.sort();
    let tc = settings(&st, "tcode").await;
    let devices = [json!({"deviceId": "tcode", "label": dashboard::label(&tc),
                          "connected": st.devices.connected("tcode")})];
    let entry = st.library.read().await.lib()["associations"][&v.path].clone();
    Json(json!({
        "video": {"id": v.id, "name": v.name, "funscript": v.funscript_path},
        "scripts": scripts, "devices": devices,
        "active": entry["active"], "routes": entry["custom"]["routes"],
    }))
    .into_response()
}

#[derive(Deserialize)]
struct RoutingBody {
    #[serde(rename = "videoId")]
    video_id: String,
    /// `[{deviceId, scriptPath}]`; empty clears the routing.
    routes: Vec<Value>,
}

/// Save a video's custom routing (routes of the `tcode` device) as the
/// renderer's association entry (`buildAssociationEntry('custom', single,
/// multi, {routes})`: the `single` / `multi` slots stay, `mode` / `routes`
/// mirror the active custom slot); no routes makes the entry inactive. The
/// playing video picks it up at once.
async fn post_routing(State(st): State<Arc<AppState>>, Json(b): Json<RoutingBody>) -> Response {
    let Some(v) = st.video(&b.video_id).await else {
        return (StatusCode::NOT_FOUND, "no such video").into_response();
    };
    let routes: Vec<Value> = b
        .routes
        .into_iter()
        .filter(|r| r["deviceId"] == "tcode" && r["scriptPath"].is_string())
        .map(|mut r| {
            if r["scriptPath"].as_str() == v.funscript_path.as_deref() {
                r["role"] = json!("main");
            }
            r
        })
        .collect();
    {
        let mut lib = st.library.write().await;
        let e = &mut lib.lib_mut("associations")[&v.path];
        if !e.is_object() {
            *e = json!({"active": null, "single": null, "multi": null, "custom": null});
        }
        let o = e.as_object_mut().unwrap();
        o.remove("mode");
        o.remove("routes");
        if routes.is_empty() {
            if o.get("active") == Some(&json!("custom")) {
                o.insert("active".into(), Value::Null);
            }
            o.insert("custom".into(), Value::Null);
        } else {
            // Only the active slot is mirrored at the top level.
            for k in ["main", "axes"] {
                o.remove(k);
            }
            o.insert("active".into(), json!("custom"));
            o.insert("custom".into(), json!({"routes": routes}));
            o.insert("mode".into(), json!("custom"));
            o.insert("routes".into(), json!(routes));
        }
    }
    if let Err(e) = st.save().await {
        return (StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }
    let playing = st
        .devices
        .play
        .lock()
        .unwrap()
        .clone()
        .filter(|p| p.video_id == v.id);
    if let Some(p) = playing {
        load_play(&st, p.session, p.source, Some(&v), None).await;
    }
    get_routing(State(st), Query(RoutingQuery { video_id: v.id })).await
}

/// `m:ss` of a media time in ms.
pub(crate) fn mmss(ms: f64) -> String {
    let s = (ms / 1000.0).max(0.0) as u64;
    format!("{}:{:02}", s / 60, s % 60)
}

/// A stall of the phone's player: it was playing, then reports itself not
/// advancing with a `why` (`seek`, `buffer`) instead of a pause.
#[derive(Default)]
struct Stall(Option<(String, Instant)>);

impl Stall {
    /// Take a playback report (`paused` and `why` after it, `was_playing`
    /// before it). The stall that ended with it: its `why` and length in ms.
    /// A stall the user pauses in isn't one.
    fn note(
        &mut self,
        was_playing: bool,
        paused: bool,
        why: Option<&str>,
        now: Instant,
    ) -> Option<(String, u64)> {
        if !paused {
            let (why, since) = self.0.take()?;
            return Some((why, now.duration_since(since).as_millis() as u64));
        }
        match why {
            Some(w) if self.0.is_none() && was_playing => self.0 = Some((w.to_string(), now)),
            Some(_) => {}
            None => self.0 = None,
        }
        None
    }
}

/// The timeline line for a stall that ended: its level and text. Buffering
/// for a second or more is a warning.
fn stall_event(why: &str, ms: u64, at: f64) -> (&'static str, String) {
    let what = if why == "seek" { "seek" } else { "buffering" };
    let level = if why != "seek" && ms >= 1000 {
        "warn"
    } else {
        "info"
    };
    (
        level,
        format!("web remote: {what} took {ms} ms at {}", mmss(at)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stalls_are_timed_from_playing_until_playing_again() {
        let t0 = Instant::now();
        let at = |ms| t0 + Duration::from_millis(ms);
        let mut s = Stall::default();
        assert_eq!(s.note(true, true, Some("buffer"), at(0)), None);
        assert_eq!(s.note(false, true, Some("buffer"), at(500)), None);
        let ended = s.note(false, false, None, at(1400));
        assert_eq!(ended, Some(("buffer".to_string(), 1400)));
        assert_eq!(
            stall_event("buffer", 1400, 125_000.0),
            ("warn", "web remote: buffering took 1400 ms at 2:05".into())
        );
        assert_eq!(stall_event("seek", 1400, 0.0).0, "info");
        // The user's own pause isn't a stall, nor is a stall they pause in.
        assert_eq!(s.note(true, true, None, at(0)), None);
        assert_eq!(s.note(false, false, None, at(900)), None);
        s.note(true, true, Some("seek"), at(0));
        s.note(false, true, None, at(100));
        assert_eq!(s.note(false, false, None, at(200)), None);
        // A seek while paused isn't timed.
        assert_eq!(s.note(false, true, Some("seek"), at(0)), None);
        assert_eq!(s.note(false, false, None, at(300)), None);
    }

    /// A library write (a rating, the refresh after a play event) used to
    /// hold every tick up, and the device stood still for as long.
    #[tokio::test]
    async fn the_engine_keeps_sending_while_the_library_is_being_written() {
        let dir = tempfile::tempdir().unwrap();
        let st = Arc::new(AppState {
            data_dir: dir.path().into(),
            library: Default::default(),
            snapshot: Default::default(),
            media: crate::media::Media::new(dir.path().join("thumbs")),
            scanning: Default::default(),
            started_at: now_ms(),
            devices: Default::default(),
        });
        let d = &st.devices;
        d.tcode.status.lock().unwrap().connected = true;
        let stroke = vec![
            Action { at: 0.0, pos: 0.0 },
            Action {
                at: 2000.0,
                pos: 100.0,
            },
        ];
        *d.play.lock().unwrap() = Some(Play {
            session: 1,
            source: "web-remote",
            video_id: "v".into(),
            name: "v".into(),
            axes: Arc::new(vec![("L0".to_string(), stroke)]),
            at: 0.0,
            paused: false,
            rate: 1.0,
            stamp: Instant::now(),
            orgasm: None,
            halted: false,
            edge: false,
        });
        let mut rx = d.tcode.tx.subscribe();
        ensure_ticker(&st);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let writing = st.library.write().await;
        rx.borrow_and_update();
        let mut frames = 0;
        let until = tokio::time::Instant::now() + Duration::from_millis(400);
        while let Ok(Ok(())) = tokio::time::timeout_at(until, rx.changed()).await {
            frames += 1;
        }
        drop(writing);
        assert!(frames >= 10, "{frames} frames in 400 ms of a library write");
    }
}
