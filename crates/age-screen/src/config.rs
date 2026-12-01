//! Read only, the library sources from the app's `config.json`
//! (`video_tags::config::sources`), used to name videos by their path
//! inside a source.

use std::path::Path;

/// The library source folders; empty when `config.json` is missing or
/// lists none (titles then fall back to the last path segments).
pub fn sources(user_data: &Path) -> Result<Vec<String>, String> {
    if let Err(e) = std::fs::metadata(user_data.join("config.json"))
        && e.kind() == std::io::ErrorKind::NotFound
    {
        return Ok(Vec::new());
    }
    let v = video_tags::config::read_json(user_data)?;
    Ok(video_tags::config::sources(&v)
        .map(|(p, _)| p.trim_end_matches('/').to_string())
        .collect())
}

/// A video's name for the judge: its path inside the library source that
/// holds it (`EroScripts/<creator>/<scene>/<file>` minus the source), or the
/// last three path segments when no source holds it.
pub fn title(path: &str, sources: &[String]) -> String {
    let inside = sources
        .iter()
        .filter_map(|s| path.strip_prefix(s.as_str())?.strip_prefix('/'))
        .min_by_key(|rest| rest.len());
    match inside {
        Some(rest) if !rest.is_empty() => rest.to_string(),
        _ => {
            let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
            parts[parts.len().saturating_sub(3)..].join("/")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_source_paths_and_needs_no_config() {
        let dir = std::env::temp_dir().join(format!("age-screen-config-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(sources(&dir), Ok(Vec::new()));
        let config =
            r#"{"settings": {"library": {"sources": [{"path": "/V/EroScripts/"}, {"path": ""}]}}}"#;
        std::fs::write(dir.join("config.json"), config).unwrap();
        assert_eq!(sources(&dir), Ok(vec!["/V/EroScripts".to_string()]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn titles_are_paths_inside_the_source() {
        let sources = vec!["/V/GVP/Other".to_string(), "/V/GVP".to_string()];
        assert_eq!(title("/V/GVP/Other/A/S/s.mp4", &sources), "A/S/s.mp4");
        assert_eq!(title("/V/GVP/Others/A/s.mp4", &sources), "Others/A/s.mp4");
        assert_eq!(title("/elsewhere/x/y/A/s.mp4", &sources), "y/A/s.mp4");
    }
}
