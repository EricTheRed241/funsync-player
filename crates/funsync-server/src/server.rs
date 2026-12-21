//! HTTP: health, status, library listing, scan, media (stream, thumbnail,
//! script, subtitle) and the web UI.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Router;
use axum::body::Body;
use axum::extract::{Path as UrlPath, Query, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::RwLock;
use tower::ServiceExt;
use tower_http::services::{ServeDir, ServeFile};

use crate::data::{self, Library, SCAN_FILE, now_ms};
use crate::media::Media;
use crate::scan::{self, Source, Video};

/// The UI: the web remote and this app's pages (`web/remote/`), its English
/// strings (`web/locales/en.json`) and the nav bar script (`web/site-nav.js`).
const WEB: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/web/remote");
const LOCALES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/web/locales");
const NAV_JS: &str = include_str!("../web/site-nav.js");

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub scanned_at: Option<u64>,
    pub scan_ms: u64,
    pub videos: Vec<Video>,
    pub unmatched_funscripts: usize,
    pub failed_paths: Vec<String>,
    /// Videos whose main script embeds a twist axis (read once per scan).
    #[serde(default)]
    pub embedded_twist: HashSet<String>,
}

impl Snapshot {
    pub fn ids_by_path(&self) -> std::collections::HashMap<&str, &str> {
        self.videos
            .iter()
            .map(|v| (v.path.as_str(), v.id.as_str()))
            .collect()
    }
}

/// Probed durations and frame sizes, kept between runs.
pub const MEDIA_CACHE_FILE: &str = "media-cache.json";
/// Wait before each poster download (≤ 1 request/s per site).
const POSTER_DELAY: std::time::Duration = std::time::Duration::from_secs(1);
/// How often the server looks whether the day turned (`prefs::draw_day`).
const DAY_CHECK: std::time::Duration = std::time::Duration::from_secs(600);

pub struct AppState {
    pub data_dir: PathBuf,
    pub library: RwLock<Library>,
    pub snapshot: RwLock<Arc<Snapshot>>,
    pub media: Media,
    pub scanning: AtomicBool,
    pub started_at: u64,
    pub devices: crate::devices::Devices,
}

impl AppState {
    pub fn load(data_dir: PathBuf) -> Result<Arc<Self>, String> {
        let library = crate::import::load(&data_dir)?;
        // A missing or unreadable snapshot only means a scan is needed.
        let snapshot: Snapshot = std::fs::read(data_dir.join(SCAN_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let _ = crate::remote::CUSTOM_THUMBS.set(data_dir.join("custom-thumbs"));
        crate::stereo::load(&data_dir);
        Ok(Arc::new(Self {
            media: Media::new(data_dir.join("thumb-cache"))
                .with_cache(data_dir.join(MEDIA_CACHE_FILE)),
            data_dir,
            library: RwLock::new(library),
            snapshot: RwLock::new(Arc::new(snapshot)),
            scanning: AtomicBool::new(false),
            started_at: now_ms(),
            devices: Default::default(),
        }))
    }

    /// Scan the enabled sources; false when a scan is already running.
    pub async fn rescan(self: &Arc<Self>) -> Result<bool, String> {
        if self.scanning.swap(true, Ordering::SeqCst) {
            return Ok(false);
        }
        let (sources, associations) = {
            let lib = self.library.read().await;
            let sources: Vec<Source> = lib
                .sources()
                .into_iter()
                .filter(|s| s.enabled)
                .map(|s| Source {
                    name: s.name,
                    path: s.path,
                })
                .collect();
            (sources, lib.lib()["associations"].clone())
        };
        let started = std::time::Instant::now();
        let res = tokio::task::spawn_blocking(move || {
            let mut r = scan::scan_library(&sources);
            crate::associate::apply(&associations, &mut r.videos);
            let ms = started.elapsed().as_millis() as u64;
            let embedded = crate::prefs::embedded_twist(&r.videos);
            (r, ms, embedded)
        })
        .await;
        let out = match res {
            Ok((r, scan_ms, embedded_twist)) => {
                let snap = Snapshot {
                    scanned_at: Some(now_ms()),
                    scan_ms,
                    unmatched_funscripts: r.unmatched_funscripts.len(),
                    failed_paths: r.failed_paths,
                    videos: r.videos,
                    embedded_twist,
                };
                let bytes = serde_json::to_vec(&snap).map_err(|e| e.to_string());
                *self.snapshot.write().await = Arc::new(snap);
                bytes
                    .and_then(|b| {
                        data::write_atomic(&self.data_dir.join(SCAN_FILE), &b)
                            .map_err(|e| e.to_string())
                    })
                    .map(|_| true)
            }
            Err(e) => Err(e.to_string()),
        };
        self.scanning.store(false, Ordering::SeqCst);
        if out.is_ok()
            && let Err(e) = self.refresh_prefs().await
        {
            eprintln!("funsync-server: library rules after the scan: {e}");
        }
        let s = self.clone();
        tokio::spawn(async move { s.after_scan().await });
        out
    }

    /// The rules the old app runs after a scan (`prefs::refresh`: tags,
    /// categories, playlists, collections, scores),
    /// on a blocking thread (it reads new scripts and the side files), then
    /// saved. Does nothing after an incomplete scan.
    pub async fn refresh_prefs(self: &Arc<Self>) -> Result<(), String> {
        let st = self.clone();
        let snap = self.snapshot.read().await.clone();
        tokio::task::spawn_blocking(move || {
            let mut lib = st.library.blocking_write();
            let side = crate::prefs::SideFiles::load(crate::prefs::side_dir(&lib).as_deref());
            // Moved / deleted videos: only after a complete scan, like the rules.
            if snap.failed_paths.is_empty() && !snap.videos.is_empty() {
                crate::assoc::upkeep(&mut lib, &snap.videos, crate::assoc::path_state);
            }
            let dims = |p: &str| st.media.cached(p).map(|m| (m.width, m.height));
            crate::prefs::refresh_with(&mut lib, &snap, Some(&side), now_ms(), dims)
        })
        .await
        .map_err(|e| e.to_string())?;
        self.save().await
    }

    /// Write `library.json` (after an edit), and the same state into the
    /// shared `config.json` the CLIs read. One save at a time: two
    /// concurrent saves could otherwise land an older snapshot last.
    pub async fn save(&self) -> Result<(), String> {
        static SAVING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _one = SAVING.lock().await;
        let lib = self.library.read().await;
        let bytes = serde_json::to_vec(&*lib).map_err(|e| e.to_string())?;
        data::write_atomic(&self.data_dir.join(data::LIBRARY_FILE), &bytes)
            .map_err(|e| e.to_string())?;
        match (lib.imported_from.as_deref(), PORT.get()) {
            (Some(cfg), Some(port)) => {
                crate::import::write_through(&lib.config, Path::new(cfg), *port)
            }
            _ => Ok(()),
        }
    }

    /// Every library edit ends here: when this server owns the library,
    /// triage deletes videos rated at or below the delete rating and takes
    /// the video file of those rated out first; then the library rules again
    /// (scores, lists; tag merges and the playlist cleanup are for scans),
    /// then saved.
    pub async fn library_changed(&self) -> Result<(), String> {
        if data::owns_library() {
            self.sweep_rejected().await;
        }
        let snap = self.snapshot.read().await.clone();
        {
            let mut lib = self.library.write().await;
            let dims = |p: &str| self.media.cached(p).map(|m| (m.width, m.height));
            crate::prefs::refresh_with(&mut lib, &snap, None, now_ms(), dims);
        }
        self.save().await
    }

    /// A player left a video: a delete or removal held back for it goes now.
    pub async fn left_player(&self) {
        if data::owns_library() && self.sweep_rejected().await {
            let _ = self.library_changed().await;
        }
    }

    /// `sweepRejected`: delete every rejected video, and take the video file
    /// of every rated-out one, which goes to the Removed list (see
    /// `delete.rs`, `removed.rs`). Never a video a player has open: the
    /// headset would be left on a dead stream, the phone's player too. True
    /// when anything went.
    async fn sweep_rejected(&self) -> bool {
        let snap = self.snapshot.read().await.clone();
        let (targets, rated_out, sources) = {
            let lib = self.library.read().await;
            let rated: Vec<&String> = lib.lib()["ratings"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(p, _)| p)
                .filter(|p| !crate::heresphere::in_headset(p))
                .collect();
            // With what the Overview's numbers keep of a deleted video.
            let targets: Vec<(String, Option<Value>)> = rated
                .iter()
                .filter(|p| crate::delete::rejected(&lib, p))
                .map(|p| {
                    let v = snap.videos.iter().find(|v| v.path == **p);
                    let entry = v.map(|v| crate::removed::entry(&lib, v, now_ms()));
                    (p.to_string(), entry)
                })
                .collect();
            let rated_out: Vec<(Video, Value)> = rated
                .iter()
                .filter(|p| crate::delete::rated_out(&lib, p))
                .filter_map(|p| snap.videos.iter().find(|v| v.path == **p))
                .filter(|v| !self.devices.playing(&v.id))
                .map(|v| (v.clone(), crate::removed::entry(&lib, v, now_ms())))
                .collect();
            let sources: Vec<String> = lib.sources().into_iter().map(|s| s.path).collect();
            (targets, rated_out, sources)
        };
        let user_data = data::default_old_user_data().unwrap_or_else(|| self.data_dir.clone());
        let mut gone = Vec::new();
        let mut ledger = Vec::new();
        for (p, entry) in targets {
            match crate::delete::delete_video(
                &p,
                &sources,
                &user_data,
                now_ms(),
                "low-rating",
                false,
            ) {
                Ok(files) => {
                    gone.push(p);
                    if let Some(e) = entry.filter(|_| !files.is_empty()) {
                        ledger.push((crate::removed::DELETED_KEY, e));
                    }
                }
                Err(e) => eprintln!("funsync-server: triage delete of {p} failed: {e}"),
            }
        }
        for (v, mut entry) in rated_out {
            // Its picture first: it can't be grabbed once the file is gone.
            entry["thumb"] = json!(crate::removed::keep_thumb(self, &v).await);
            match crate::delete::delete_video(
                &v.path,
                &sources,
                &user_data,
                now_ms(),
                crate::delete::RATED_OUT,
                true,
            ) {
                Ok(files) if !files.is_empty() => {
                    gone.push(v.path);
                    ledger.push((crate::removed::KEY, entry));
                }
                // Not on disk right now (a drive that isn't mounted): next time.
                Ok(_) => {}
                Err(e) => eprintln!("funsync-server: removing {} failed: {e}", v.path),
            }
        }
        if !ledger.is_empty() {
            let mut lib = self.library.write().await;
            for (key, e) in ledger {
                crate::removed::record(&mut lib, key, e);
            }
        }
        self.forget_deleted(&gone).await;
        !gone.is_empty()
    }

    /// A video's picture: its poster, else its frame from the thumbnail
    /// cache (grabbed when missing). `(file, content type, a poster)`.
    pub async fn thumb_file(&self, v: &Video) -> Result<(PathBuf, &'static str, bool), String> {
        if let Some(p) = crate::remote::poster(&*self.library.read().await, &v.path) {
            let ct = match p
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .as_deref()
            {
                Some("png") => "image/png",
                Some("webp") => "image/webp",
                _ => "image/jpeg",
            };
            return Ok((p, ct, true));
        }
        // The VR crop needs the frame size; the thumbnail probes it anyway.
        let dims = self
            .media
            .metadata(Path::new(&v.path))
            .await
            .ok()
            .map(|m| (m.width, m.height));
        let (crop, pin) = {
            let lib = self.library.read().await;
            let crop = crate::vr::thumb_crop(crate::vr::detect(&lib, v, dims));
            (crop, crate::remote::pin(&lib, &v.path))
        };
        let file = self
            .media
            .thumbnail(&v.id, Path::new(&v.path), crop, pin)
            .await?;
        Ok((file, "image/jpeg", false))
    }

    /// Drop deleted videos from the library and the listing.
    pub async fn forget_deleted(&self, paths: &[String]) {
        if paths.is_empty() {
            return;
        }
        let mut lib = self.library.write().await;
        for p in paths {
            crate::delete::forget(&mut lib, p);
        }
        let mut snap = self.snapshot.write().await;
        let mut next = Snapshot {
            videos: snap.videos.clone(),
            ..Default::default()
        };
        next.videos.retain(|v| !paths.contains(&v.path));
        next.scanned_at = snap.scanned_at;
        next.scan_ms = snap.scan_ms;
        next.unmatched_funscripts = snap.unmatched_funscripts;
        next.failed_paths = snap.failed_paths.clone();
        next.embedded_twist = snap.embedded_twist.clone();
        *snap = Arc::new(next);
    }

    /// What the old app and its backend do in the background after a scan,
    /// one run at a time: ffprobe every video without a duration
    /// (`durationCache`, saved every 25) or frame size (`media-cache.json`),
    /// look at the frames of videos nothing else calls VR or flat
    /// (`stereo`), run the library rules again when that changed anything,
    /// import FapTap / rule34video posters (`posters`) and, after a scan
    /// that read every source, drop thumbnails no video uses.
    async fn after_scan(self: &Arc<Self>) {
        static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _one = ONE.lock().await;
        let snap = self.snapshot.read().await.clone();
        let mut done = 0;
        for v in &snap.videos {
            let known = self.library.read().await.lib()["durationCache"]
                .get(&v.path)
                .is_some();
            if known && self.media.cached(&v.path).is_some() {
                continue;
            }
            let Ok(md) = self.media.metadata(Path::new(&v.path)).await else {
                continue;
            };
            if !known && md.duration > 0.0 {
                self.library.write().await.lib_mut("durationCache")[&v.path] = json!(md.duration);
                done += 1;
                if done % 25 == 0 {
                    let _ = self.save().await;
                }
            }
        }
        self.media.save_cache();
        let targets: Vec<(String, f64)> = {
            let lib = self.library.read().await;
            snap.videos
                .iter()
                .filter(|v| crate::vr::needs_frames(&lib, v))
                .map(|v| {
                    (
                        v.path.clone(),
                        self.media.cached(&v.path).map_or(0.0, |m| m.duration),
                    )
                })
                .collect()
        };
        let st = self.clone();
        let looked = tokio::task::spawn_blocking(move || crate::stereo::check(&st.media, &targets))
            .await
            .unwrap_or(0);
        // New durations and VR decisions move videos between lists.
        if done > 0 || looked > 0 {
            let _ = self.refresh_prefs().await;
        }
        let (st, videos) = (self.clone(), snap.videos.clone());
        let posters = tokio::task::spawn_blocking(move || {
            let dir = st.data_dir.join("custom-thumbs");
            let http = crate::posters::Curl;
            crate::posters::run(
                &st.library,
                &videos,
                &st.media,
                &dir,
                &http,
                POSTER_DELAY,
                now_ms(),
            )
        })
        .await
        .unwrap_or_default();
        if !posters.is_empty() {
            let _ = self.save().await;
        }
        if snap.failed_paths.is_empty() && !snap.videos.is_empty() {
            let keep = {
                let lib = self.library.read().await;
                snap.videos
                    .iter()
                    .map(|v| {
                        let used = crate::media::stat_key(Path::new(&v.path)).ok().map(|key| {
                            if crate::remote::poster(&lib, &v.path).is_some() {
                                return HashSet::new();
                            }
                            let dims = self.media.cached(&v.path).map(|m| (m.width, m.height));
                            let crop = crate::vr::thumb_crop(crate::vr::detect(&lib, v, dims));
                            let pin = crate::remote::pin(&lib, &v.path);
                            HashSet::from([crate::media::thumb_file_name(&v.id, &key, crop, pin)])
                        });
                        (v.id.clone(), used)
                    })
                    .collect()
            };
            self.media.prune(&keep);
        }
    }

    pub async fn video(&self, id: &str) -> Option<Video> {
        self.snapshot
            .read()
            .await
            .videos
            .iter()
            .find(|v| v.id == id)
            .cloned()
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    router_with_pin(state, data::default_old_user_data().unwrap_or_default())
}

/// The app with the access PIN read from `pin_dir` (the old app's folder).
pub fn router_with_pin(state: Arc<AppState>, pin_dir: PathBuf) -> Router {
    let remote_files = Router::new()
        .fallback_service(ServeDir::new(WEB))
        .layer(axum::middleware::map_response(with_extras))
        .layer(axum::middleware::map_response(revalidate));
    let locales = Router::new()
        .fallback_service(ServeDir::new(LOCALES))
        .layer(axum::middleware::map_response(revalidate));
    Router::new()
        .route(
            "/",
            get(|| async { axum::response::Redirect::to("/remote/") }),
        )
        .route(
            "/remote",
            get(|| async { axum::response::Redirect::to("/remote/") }),
        )
        .route("/site-nav.js", get(nav))
        .route("/health", get(health))
        .route("/api/status", get(status))
        .route("/api/videos", get(videos))
        .route("/api/videos/{id}", get(video))
        .route("/api/scan", post(scan_now))
        .route("/api/media/stream/{id}", get(stream))
        .route("/api/media/warm/{id}", get(warm))
        .route("/api/media/thumb/{id}", get(thumb))
        .route("/api/media/pin-thumb/{id}", post(pin_thumb))
        .route("/api/media/script/{id}", get(script))
        .route("/api/media/subtitle/{id}", get(subtitle))
        .merge(crate::remote::routes())
        .merge(crate::sites::routes())
        .merge(crate::settings::routes())
        .merge(crate::heresphere::routes())
        .merge(crate::devices::routes())
        .merge(crate::edits::routes())
        .merge(crate::removed::routes())
        .merge(crate::stats::routes())
        .merge(crate::last_run::routes())
        .merge(crate::queue::routes())
        .merge(crate::eroscripts::routes())
        .merge(crate::prefs::routes())
        .nest_service("/remote/", remote_files)
        .nest_service("/locales", locales)
        .with_state(state)
        .layer(axum::middleware::from_fn_with_state(
            crate::access::Access::new(pin_dir),
            crate::access::layer,
        ))
        .layer(axum::middleware::from_fn(crate::log::requests))
}

/// The UI's files change whenever the checkout they are served from is
/// updated: `no-cache` has the browser ask each time (a 304 when unchanged)
/// instead of running a copy it guessed to be fresh. Without it Chrome kept an
/// old script module for hours after an update.
async fn revalidate(mut resp: Response) -> Response {
    resp.headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-cache"));
    resp
}

/// The web remote's pages get `extras.js` (web/remote/extras.js: the desktop
/// player's keyboard shortcuts, screenshot, PiP, …) before `</body>`.
async fn with_extras(resp: Response) -> Response {
    let html = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|c| c.to_str().ok())
        .is_some_and(|c| c.starts_with("text/html"));
    if !html {
        return resp;
    }
    let (mut parts, body) = resp.into_parts();
    let page = axum::body::to_bytes(body, 8 << 20)
        .await
        .unwrap_or_default();
    let page = String::from_utf8_lossy(&page).replacen(
        "</body>",
        "<script src=\"/remote/extras.js\" defer></script></body>",
        1,
    );
    parts.headers.remove(header::CONTENT_LENGTH);
    Response::from_parts(parts, Body::from(page))
}

/// The port this server listens on (written into config.json for the CLIs).
static PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();

/// Hold `<userData>/SingletonLock` (`<host>-<pid>`), the lock the CLIs check
/// before writing `config.json` themselves (`appRunning`).
fn hold_singleton_lock(dir: &Path) {
    let lock = dir.join("SingletonLock");
    if let Ok(target) = std::fs::read_link(&lock) {
        let pid = target
            .to_string_lossy()
            .rsplit('-')
            .next()
            .and_then(|p| p.parse::<u32>().ok());
        if pid.is_some_and(|p| p != std::process::id() && video_tags::host::pid_alive(p)) {
            return;
        }
        let _ = std::fs::remove_file(&lock);
    }
    let _ = std::os::unix::fs::symlink(format!("funsync-server-{}", std::process::id()), &lock);
}

pub async fn serve(state: Arc<AppState>, addr: SocketAddr, supervise: bool) -> Result<(), String> {
    let _ = PORT.set(addr.port());
    if let Some(dir) = state
        .library
        .read()
        .await
        .imported_from
        .as_deref()
        .and_then(|c| Path::new(c).parent())
    {
        hold_singleton_lock(dir);
    }
    if supervise {
        crate::sites::supervise(&data::default_old_user_data().unwrap_or_default());
    }
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("bind {addr}: {e}"))?;
    crate::log::line(format!(
        "funsync-server: http://{addr}/ (data {})",
        state.data_dir.display()
    ));
    crate::settings::watch_drives(state.clone());
    crate::devices::start(&state).await;
    crate::eroscripts::start(&state);
    let s = state.clone();
    tokio::spawn(async move {
        if let Err(e) = s.rescan().await {
            crate::log::line(format!("funsync-server: startup scan failed: {e}"));
        }
    });
    // The random playlists are drawn once a day: the library rules run again when the day
    // turns, looked at every DAY_CHECK.
    let s = state.clone();
    tokio::spawn(async move {
        let mut day = crate::prefs::draw_day(now_ms());
        loop {
            tokio::time::sleep(DAY_CHECK).await;
            let today = crate::prefs::draw_day(now_ms());
            if today != day {
                day = today;
                if let Err(e) = s.library_changed().await {
                    crate::log::line(format!("funsync-server: the day's library rules: {e}"));
                }
            }
        }
    });
    let app = router(state).into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(|e| e.to_string())
}

fn err(code: StatusCode, msg: impl Into<String>) -> Response {
    (code, Json(json!({ "error": msg.into() }))).into_response()
}

async fn nav() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/javascript"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        format!(
            "window.FUNSYNC_NAV={};\n{NAV_JS}",
            crate::sites::nav_links()
        ),
    )
}

async fn health() -> impl IntoResponse {
    Json(json!({ "status": "ok", "app": "funsync-server" }))
}

/// The server's own status, plus the device part (`issues`, `devices`,
/// `session`, `phone`, `backend`).
async fn status(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    let mut out = crate::devices::status(&st).await;
    let lib = st.library.read().await;
    let snap = st.snapshot.read().await.clone();
    let sources: Vec<_> = lib
        .sources()
        .into_iter()
        .map(|s| {
            json!({
                "name": s.name, "path": s.path, "enabled": s.enabled,
                "present": Path::new(&s.path).is_dir(),
                "videos": snap.videos.iter().filter(|v| v.path.starts_with(&s.path)).count(),
            })
        })
        .collect();
    let own = json!({
        "version": env!("CARGO_PKG_VERSION"),
        "dataDir": st.data_dir,
        "startedAt": st.started_at,
        "importedFrom": lib.imported_from,
        "importedAt": lib.imported_at,
        "sources": sources,
        "scanning": st.scanning.load(Ordering::SeqCst),
        "scannedAt": snap.scanned_at,
        "scanMs": snap.scan_ms,
        "videos": snap.videos.len(),
        "withScript": snap.videos.iter().filter(|v| v.funscript_path.is_some()).count(),
        "unmatchedFunscripts": snap.unmatched_funscripts,
        "failedPaths": snap.failed_paths,
        "eroscripts": crate::eroscripts::status(&st.data_dir),
    });
    for (k, v) in own.as_object().into_iter().flatten() {
        out[k] = v.clone();
    }
    Json(out)
}

async fn videos(State(st): State<Arc<AppState>>) -> Response {
    let snap = st.snapshot.read().await.clone();
    Json(&snap.videos).into_response()
}

async fn video(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<String>) -> Response {
    match st.video(&id).await {
        Some(v) => Json(v).into_response(),
        None => err(StatusCode::NOT_FOUND, "no such video"),
    }
}

async fn scan_now(State(st): State<Arc<AppState>>) -> Response {
    match st.rescan().await {
        Ok(true) => status(State(st)).await.into_response(),
        Ok(false) => err(StatusCode::CONFLICT, "a scan is already running"),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// What a response reads from its file at a time: tower-http's default.
const CHUNK: usize = 64 * 1024;
/// The same for a video stream: fewer, larger reads while a player fills its
/// buffer at the link's speed.
const STREAM_CHUNK: usize = 1024 * 1024;

async fn send_file(
    path: &str,
    req: Request,
    content_type: Option<&'static str>,
    chunk: usize,
) -> Response {
    if !Path::new(path).is_file() {
        return err(StatusCode::NOT_FOUND, "file missing");
    }
    let file = ServeFile::new(path).with_buf_chunk_size(chunk);
    match file.oneshot(req).await {
        Ok(r) => {
            let mut r = r.map(Body::new);
            if let Some(ct) = content_type {
                r.headers_mut()
                    .insert(header::CONTENT_TYPE, HeaderValue::from_static(ct));
            }
            r
        }
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn stream(
    State(st): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    req: Request,
) -> Response {
    let Some(v) = st.video(&id).await else {
        return err(StatusCode::NOT_FOUND, "no such video");
    };
    send_file(&v.path, req, None, STREAM_CHUNK).await
}

/// Read the start and end of a video the player is about to open (the web
/// remote's next-up video) into the system's file cache, so its first
/// requests don't wait for the external drive.
async fn warm(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<String>) -> StatusCode {
    let Some(v) = st.video(&id).await else {
        return StatusCode::NOT_FOUND;
    };
    tokio::task::spawn_blocking(move || crate::media::warm(Path::new(&v.path)));
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
struct PinBody {
    pct: Option<f64>,
}

/// Pin the frame at `pct` (0–1 of the length) as the video's thumbnail,
/// replacing any custom one as the old app's frame picker does; `pct` null
/// takes a pin away (the generated frame comes back).
async fn pin_thumb(
    State(st): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    Json(b): Json<PinBody>,
) -> Response {
    let Some(v) = st.video(&id).await else {
        return err(StatusCode::NOT_FOUND, "no such video");
    };
    {
        let mut lib = st.library.write().await;
        let thumbs = lib.lib_mut("customThumbnails");
        match b.pct.filter(|p| p.is_finite()) {
            Some(p) => thumbs[&v.path] = json!({"seekPct": p.clamp(0.0, 0.999)}),
            None if thumbs
                .get(&v.path)
                .is_some_and(|t| t["seekPct"].is_number()) =>
            {
                thumbs.as_object_mut().map(|m| m.remove(&v.path));
            }
            None => {}
        }
    }
    if let Err(e) = st.library_changed().await {
        return err(StatusCode::INTERNAL_SERVER_ERROR, e);
    }
    let url = crate::remote::thumb_url(&*st.library.read().await, &v);
    Json(json!({"ok": true, "thumbUrl": url})).into_response()
}

async fn thumb(
    State(st): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    req: Request,
) -> Response {
    let Some(v) = st.video(&id).await else {
        return err(StatusCode::NOT_FOUND, "no such video");
    };
    // `?v=` names one version for good (crate::remote::thumb_url).
    let versioned = req
        .uri()
        .query()
        .is_some_and(|q| q.split('&').any(|p| p.starts_with("v=")));
    let (file, ct, poster) = match st.thumb_file(&v).await {
        Ok(f) => f,
        Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, e),
    };
    let cache = if versioned {
        "public, max-age=31536000, immutable"
    } else if poster {
        "public, max-age=3600"
    } else {
        "public, max-age=86400"
    };
    let mut r = send_file(&file.to_string_lossy(), req, Some(ct), CHUNK).await;
    r.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    r
}

#[derive(Deserialize)]
struct ScriptQuery {
    variant: Option<String>,
    axis: Option<String>,
}

/// The video's main script, a variant by label, or an axis companion.
async fn script(
    State(st): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    Query(q): Query<ScriptQuery>,
    req: Request,
) -> Response {
    let Some(v) = st.video(&id).await else {
        return err(StatusCode::NOT_FOUND, "no such video");
    };
    let path = if let Some(axis) = &q.axis {
        // Hand-made beats generated.
        v.axes
            .iter()
            .filter(|a| &a.axis == axis)
            .min_by_key(|a| a.generated)
            .map(|a| a.path.clone())
    } else if let Some(label) = &q.variant {
        v.variants
            .iter()
            .find(|x| &x.label == label)
            .map(|x| x.path.clone())
    } else {
        v.funscript_path.clone()
    };
    match path {
        Some(p) => send_file(&p, req, Some("application/json"), CHUNK).await,
        None => err(StatusCode::NOT_FOUND, "no such script"),
    }
}

/// WebVTT → SRT: the cues numbered, `.` → `,` in their timings (hours added,
/// cue settings dropped); the header, notes, styles and regions left out.
pub fn vtt_to_srt(vtt: &str) -> String {
    fn stamp(t: &str) -> String {
        let t = t.replace('.', ",");
        if t.matches(':').count() == 1 {
            format!("00:{t}")
        } else {
            t
        }
    }
    let text = vtt.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut out = String::new();
    let mut n = 0;
    for block in text.split("\n\n") {
        let lines: Vec<&str> = block.lines().collect();
        let Some(at) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let Some((start, rest)) = lines[at].split_once("-->") else {
            continue;
        };
        let end = rest.split_whitespace().next().unwrap_or_default();
        n += 1;
        out.push_str(&format!(
            "{n}\n{} --> {}\n",
            stamp(start.trim()),
            stamp(end)
        ));
        for l in &lines[at + 1..] {
            out.push_str(l);
            out.push('\n');
        }
        out.push('\n');
    }
    out
}

/// SRT → WebVTT: a header, and `,` → `.` in the cue timings.
pub fn srt_to_vtt(srt: &str) -> String {
    let mut out = String::from("WEBVTT\n\n");
    for line in srt
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .lines()
    {
        if line.contains("-->") {
            out.push_str(&line.replace(',', "."));
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

#[derive(Deserialize)]
struct SubtitleQuery {
    track: Option<usize>,
    format: Option<String>,
}

const VTT_TYPE: &str = "text/vtt; charset=utf-8";
const SRT_TYPE: &str = "application/x-subrip; charset=utf-8";

/// One of the video's subtitles (`track`: its place in the scan's list, the
/// first when left out) as WebVTT, the one format browsers read, or with
/// `format=srt` as SubRip, which HereSphere reads (srt / ssa / ass, no
/// WebVTT). A file in the other format is converted on the way out.
async fn subtitle(
    State(st): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    Query(q): Query<SubtitleQuery>,
    req: Request,
) -> Response {
    let track = q.track.unwrap_or(0);
    let Some(p) = st
        .video(&id)
        .await
        .and_then(|v| v.subtitles.into_iter().nth(track))
        .map(|s| s.path)
    else {
        return err(StatusCode::NOT_FOUND, "no subtitle");
    };
    let want_srt = q.format.as_deref() == Some("srt");
    let content_type = if want_srt { SRT_TYPE } else { VTT_TYPE };
    if p.to_lowercase().ends_with(".srt") == want_srt {
        return send_file(&p, req, Some(content_type), CHUNK).await;
    }
    match tokio::fs::read(&p).await {
        Ok(b) => {
            let text = String::from_utf8_lossy(&b);
            let body = if want_srt {
                vtt_to_srt(&text)
            } else {
                srt_to_vtt(&text)
            };
            ([(header::CONTENT_TYPE, content_type)], body).into_response()
        }
        Err(e) => err(StatusCode::NOT_FOUND, e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn srt_conversion() {
        let v = srt_to_vtt("\u{feff}1\r\n00:00:01,500 --> 00:00:02,000\r\nHi, there\r\n");
        assert_eq!(v, "WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.000\nHi, there\n");
    }

    #[test]
    fn vtt_conversion() {
        let vtt = "\u{feff}WEBVTT - made by hand\r\n\r\nNOTE a comment\r\n\r\nintro\r\n00:01.500 --> 00:02.000 line:80%\r\nHi. There\r\nagain\r\n\r\n01:00:03.000 --> 01:00:04.250\r\nBye\r\n";
        assert_eq!(
            vtt_to_srt(vtt),
            "1\n00:00:01,500 --> 00:00:02,000\nHi. There\nagain\n\n2\n01:00:03,000 --> 01:00:04,250\nBye\n\n"
        );
    }
}
