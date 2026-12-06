//! The Launcher tab (`web/remote/launcher-panel.js`): apps on this computer
//! that the web remote starts (user, 2026-12-06: the Fap Hero: JOURNEY game).
//! The list is `<data dir>/launchers.json`,
//! `{"launchers": [{"id", "name", "command": [program, args…], "takesDevice", "process"}]}`,
//! read on every request and written by hand: no API changes it, so a browser
//! can start the listed apps and nothing else. An app that `takesDevice`
//! gets the TCode device to itself (a serial port has one owner): the
//! server's link is closed while the app runs and connected again when it
//! has exited.
//!
//! `process` is text of the app's own command line (as `ps` shows it). The
//! server keeps nothing about a started app but its child command, which a
//! server restart loses (seen 2026-12-06: the restarted server took the
//! device back from the running game). With `process` the app is looked for
//! among the running processes instead: it counts as running, and keeps
//! the device, across a restart, and whoever started it.

use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::server::AppState;

const FILE: &str = "launchers.json";

/// The ids of the apps started here whose command hasn't exited.
#[derive(Default)]
pub struct Launchers(Mutex<HashSet<String>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct App {
    id: String,
    name: String,
    command: Vec<String>,
    #[serde(default)]
    takes_device: bool,
    process: Option<String>,
}

/// How often a running app is looked for again.
const POLL: Duration = Duration::from_secs(2);

/// The command line of every process on this computer; none when `ps` fails.
async fn command_lines() -> Vec<String> {
    let out = tokio::process::Command::new("ps")
        .args(["-axww", "-o", "command="])
        .stdin(Stdio::null())
        .output()
        .await;
    match out {
        Ok(o) => String::from_utf8_lossy(&o.stdout)
            .lines()
            .map(str::to_owned)
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// The apps whose `process` text is in a running process's command line
/// (`ps` is run only when an app names one).
async fn found(apps: &[App]) -> HashSet<String> {
    if apps.iter().all(|a| a.process.is_none()) {
        return HashSet::new();
    }
    let lines = command_lines().await;
    apps.iter()
        .filter(|a| {
            a.process
                .as_deref()
                .is_some_and(|p| !p.is_empty() && lines.iter().any(|l| l.contains(p)))
        })
        .map(|a| a.id.clone())
        .collect()
}

/// The name of a running app that has the TCode device (`takesDevice` and
/// its `process` found), for a server that starts while it runs.
pub async fn device_holder(st: &AppState) -> Option<String> {
    let apps = read(&st.data_dir).ok()?;
    let found = found(&apps).await;
    apps.into_iter()
        .find(|a| a.takes_device && found.contains(&a.id))
        .map(|a| a.name)
}

/// Returns once no running app has the TCode device.
pub async fn until_device_free(st: &AppState) {
    while device_holder(st).await.is_some() {
        tokio::time::sleep(POLL).await;
    }
}

#[derive(Deserialize)]
struct File {
    launchers: Vec<App>,
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/launchers", get(list))
        .route("/api/launchers/start", post(start))
}

/// The apps of `launchers.json`; none while the file doesn't exist.
fn read(data_dir: &Path) -> Result<Vec<App>, String> {
    let bytes = match std::fs::read(data_dir.join(FILE)) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{FILE}: {e}")),
    };
    serde_json::from_slice::<File>(&bytes)
        .map(|f| f.launchers)
        .map_err(|e| format!("{FILE}: {e}"))
}

/// `{launchers: [{id, name, takesDevice, running}]}`, never the commands;
/// `error` when the file can't be read.
async fn list_json(st: &AppState) -> Value {
    let apps = match read(&st.data_dir) {
        Ok(apps) => apps,
        Err(e) => return json!({"launchers": [], "error": e}),
    };
    let found = found(&apps).await;
    let started = st.launchers.0.lock().unwrap();
    let apps: Vec<Value> = apps
        .iter()
        .map(|a| {
            json!({"id": a.id, "name": a.name, "takesDevice": a.takes_device,
                   "running": started.contains(&a.id) || found.contains(&a.id)})
        })
        .collect();
    json!({"launchers": apps})
}

async fn list(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(list_json(&st).await)
}

#[derive(Deserialize)]
struct StartBody {
    id: String,
}

/// `{id}`: start that app; 404 when it isn't listed, 409 while it runs.
async fn start(State(st): State<Arc<AppState>>, Json(b): Json<StartBody>) -> Response {
    let apps = match read(&st.data_dir) {
        Ok(apps) => apps,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };
    let Some(app) = apps.into_iter().find(|a| a.id == b.id) else {
        return (
            StatusCode::NOT_FOUND,
            format!("{FILE} lists no \"{}\"", b.id),
        )
            .into_response();
    };
    let Some((program, args)) = app.command.split_first() else {
        let msg = format!("{FILE}: \"{}\" has no command", app.id);
        return (StatusCode::INTERNAL_SERVER_ERROR, msg).into_response();
    };
    let running = !found(std::slice::from_ref(&app)).await.is_empty();
    if running || !st.launchers.0.lock().unwrap().insert(app.id.clone()) {
        let msg = format!("{} is already running", app.name);
        return (StatusCode::CONFLICT, msg).into_response();
    }
    let handed = app.takes_device && crate::devices::release_tcode(&st);
    let exited = {
        let (st, id) = (st.clone(), app.id.clone());
        move || {
            st.launchers.0.lock().unwrap().remove(&id);
            if handed {
                crate::devices::reclaim_tcode(&st);
            }
        }
    };
    // Its own process group, so launchd leaves it alone when the server
    // exits (a restart must not close the app).
    let child = tokio::process::Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn();
    match child {
        Ok(mut child) => {
            let watched = st.clone();
            tokio::spawn(async move {
                let _ = child.wait().await;
                // A command that returns before its app does (`open` without -W).
                while !found(std::slice::from_ref(&app)).await.is_empty() {
                    tokio::time::sleep(POLL).await;
                }
                exited();
            });
            Json(list_json(&watched).await).into_response()
        }
        Err(e) => {
            exited();
            let msg = format!("{}: {e}", app.name);
            (StatusCode::INTERNAL_SERVER_ERROR, msg).into_response()
        }
    }
}
