//! Warms the thumbnail cache: asks the running FunSync server for each
//! registered video's thumbnail (`GET /api/media/thumb/<id>`), which makes it
//! generate and cache the missing ones. One request at a time: the server's
//! generator is the bottleneck. The server client is `age_screen::backend`.

pub mod cli;

use age_screen::backend::{Backend, Error};
use std::ffi::OsString;
use std::io::Write;
use std::time::{Duration, Instant};
use video_tags::http::url_encode;

/// One thumbnail: the server gives up on a frame after 25 s (`THUMB_TIMEOUT`
/// in crates/funsync-server/src/media.rs) and answers 503; this leaves room
/// for that.
const THUMB_TIMEOUT: Duration = Duration::from_secs(40);

/// What one thumbnail request came to.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Outcome {
    Ok,
    /// 404: the server doesn't know the video or its file is gone.
    Missing,
    Failed,
}

pub fn outcome(status: u16) -> Outcome {
    match status {
        200..=299 => Outcome::Ok,
        404 => Outcome::Missing,
        _ => Outcome::Failed,
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct Counts {
    pub ok: usize,
    pub failed: usize,
    pub missing: usize,
}

impl Counts {
    pub fn add(&mut self, o: Outcome) {
        match o {
            Outcome::Ok => self.ok += 1,
            Outcome::Missing => self.missing += 1,
            Outcome::Failed => self.failed += 1,
        }
    }

    /// 0 when nothing failed (missing files are skipped), else 2.
    pub fn exit_code(&self) -> i32 {
        if self.failed == 0 { 0 } else { 2 }
    }

    pub fn summary(&self, elapsed: Duration) -> String {
        format!(
            "Thumbnails: {} ok, {} failed, {} missing (of {}) in {:.1}s",
            self.ok,
            self.failed,
            self.missing,
            self.ok + self.failed + self.missing,
            elapsed.as_secs_f64()
        )
    }
}

pub fn run(args: &[OsString], out: &mut dyn Write, err: &mut dyn Write) -> i32 {
    let opts = match cli::parse(args) {
        Ok(o) => o,
        Err(e) => {
            let _ = writeln!(err, "{e}");
            return 1;
        }
    };
    if opts.help {
        let _ = write!(out, "{}", cli::USAGE);
        return 0;
    }
    match warm(&opts, out, err) {
        Ok(code) => code,
        Err(e) => {
            let _ = writeln!(err, "{e}");
            1
        }
    }
}

fn warm(opts: &cli::Options, out: &mut dyn Write, err: &mut dyn Write) -> Result<i32, String> {
    let url = match &opts.backend {
        Some(u) => u.trim_end_matches('/').to_string(),
        None => {
            let user_data = match &opts.user_data {
                Some(d) => d.clone(),
                None => video_tags::host::default_user_data()
                    .ok_or("no userData folder (give --user-data)")?,
            };
            let port = video_tags::config::read(&user_data)?.backend_port;
            format!("http://127.0.0.1:{port}")
        }
    };
    let backend = Backend::new(&url)?;
    let down = || format!("The FunSync app isn't running (no backend at {url})");
    let started = Instant::now();
    let mut videos = match backend.videos() {
        Ok(v) => v,
        Err(Error::Down(_)) => return Err(down()),
        Err(Error::Bad(e)) => return Err(e),
    };
    if let Some(n) = opts.limit {
        videos.truncate(n);
    }
    let mut counts = Counts::default();
    for v in &videos {
        let path = format!("/api/media/thumb/{}", url_encode(&v.id));
        let o = match backend.status(&path, THUMB_TIMEOUT) {
            Ok(status) => {
                let o = outcome(status);
                if o != Outcome::Ok {
                    let _ = writeln!(err, "{}: HTTP {status}", v.path);
                }
                o
            }
            // The app quit mid-run: the rest would fail the same way.
            Err(Error::Down(_)) => return Err(down()),
            Err(Error::Bad(e)) => {
                let _ = writeln!(err, "{}: {e}", v.path);
                Outcome::Failed
            }
        };
        counts.add(o);
    }
    let _ = writeln!(out, "{}", counts.summary(started.elapsed()));
    Ok(counts.exit_code())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_and_exit_code() {
        let mut c = Counts::default();
        c.add(outcome(200));
        c.add(outcome(404));
        assert_eq!(c.exit_code(), 0);
        c.add(outcome(503));
        c.add(outcome(500));
        assert_eq!(
            c,
            Counts {
                ok: 1,
                failed: 2,
                missing: 1
            }
        );
        assert_eq!(c.exit_code(), 2);
        assert_eq!(
            c.summary(Duration::from_millis(1300)),
            "Thumbnails: 1 ok, 2 failed, 1 missing (of 4) in 1.3s"
        );
    }
}
