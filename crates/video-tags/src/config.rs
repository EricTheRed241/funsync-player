//! What the CLI needs from the app's `config.json`, read only: the library
//! sources (`settings.library.sources[].path`) and the backend port. Errors
//! never quote the file: it holds the EroScripts session cookie.

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

/// The FunSync server's port (crates/funsync-server), when config.json names none.
pub const DEFAULT_BACKEND_PORT: u16 = 5300;

#[derive(Debug, PartialEq)]
pub struct AppConfig {
    pub sources: Vec<PathBuf>,
    pub backend_port: u16,
}

pub fn read(user_data: &Path) -> Result<AppConfig, String> {
    from_json(user_data, &read_json(user_data)?)
}

/// `config.json` as JSON, for callers that need more of it than
/// [`AppConfig`] (pass it to [`from_json`] for the sources and port).
pub fn read_json(user_data: &Path) -> Result<Value, String> {
    let path = user_data.join("config.json");
    let raw = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(&raw).map_err(|e| {
        format!(
            "{} is not valid JSON (line {}, column {})",
            path.display(),
            e.line(),
            e.column()
        )
    })
}

/// The sources and port of a `config.json` read with [`read_json`].
pub fn from_json(user_data: &Path, v: &Value) -> Result<AppConfig, String> {
    parse(v).ok_or_else(|| {
        format!(
            "{} lists no library sources (settings.library.sources)",
            user_data.join("config.json").display()
        )
    })
}

/// The settings object of a parsed `config.json` (`settings`; Null when it
/// has none).
pub fn settings(config: &Value) -> &Value {
    config.get("settings").unwrap_or(&Value::Null)
}

/// The library sources of a parsed `config.json`
/// (`settings.library.sources[]`) that name a folder: (path, entry).
pub fn sources(config: &Value) -> impl Iterator<Item = (&str, &Value)> {
    settings(config)
        .pointer("/library/sources")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|s| Some((s.get("path")?.as_str().filter(|p| !p.is_empty())?, s)))
}

fn parse(v: &Value) -> Option<AppConfig> {
    let sources: Vec<PathBuf> = sources(v).map(|(p, _)| PathBuf::from(p)).collect();
    if sources.is_empty() {
        return None;
    }
    let backend_port = settings(v)
        .pointer("/backend/port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p != 0)
        .unwrap_or(DEFAULT_BACKEND_PORT);
    Some(AppConfig {
        sources,
        backend_port,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_sources_and_port() {
        let v = json!({ "settings": {
            "library": { "sources": [{ "path": "/V/EroScripts", "enabled": true }, { "path": "" }, { "name": "x" }] },
            "backend": { "port": 5200 },
            "eroscripts": { "session": { "cookie": "secret" } },
        } });
        assert_eq!(
            parse(&v),
            Some(AppConfig {
                sources: vec![PathBuf::from("/V/EroScripts")],
                backend_port: 5200
            })
        );
    }

    #[test]
    fn defaults_the_port_and_needs_sources() {
        let v = json!({ "settings": { "library": { "sources": [{ "path": "/V/Other" }] } } });
        assert_eq!(parse(&v).unwrap().backend_port, DEFAULT_BACKEND_PORT);
        assert_eq!(parse(&json!({ "settings": { "library": {} } })), None);
        // A bare settings object (the Electron app's old shape) has none.
        assert_eq!(
            parse(&json!({ "library": { "sources": [{ "path": "/V" }] } })),
            None
        );
    }
}
