//! Ask the running FunSync server to rescan the library (`POST
//! /api/remote/request-rescan` on `http://127.0.0.1:<port>`), so it merges
//! the new file.

use crate::host::HttpBase;
use crate::http;
use std::time::Duration;

pub const PATH: &str = "/api/remote/request-rescan";
pub const TIMEOUT: Duration = Duration::from_secs(2);

/// Send the request to the server at `base` (`http://host:port`);
/// `Ok(status line)` on a 2xx answer.
pub fn request_rescan(base: &str, timeout: Duration) -> Result<String, String> {
    let base = HttpBase::parse(base)?;
    let addr = base.resolve()?;
    let fail = |e: std::io::Error| format!("{addr}: {e}");
    let mut stream = http::connect(addr, timeout, timeout).map_err(fail)?;
    http::send(&mut stream, "POST", PATH, &base.host, "", b"").map_err(fail)?;
    let status = http::status_line(&mut stream).map_err(fail)?;
    match http::status_code(&status) {
        Some(200..=299) => Ok(status),
        _ if status.is_empty() => Err(format!("{addr}: no answer")),
        _ => Err(format!("{addr}: {status}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    /// Answer one request; the server returns the request's first line and
    /// its Host header.
    fn serve_once(answer: &'static str) -> (String, thread::JoinHandle<(String, String)>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(conn.try_clone().unwrap());
            let mut first = String::new();
            reader.read_line(&mut first).unwrap();
            let mut host = String::new();
            reader.read_line(&mut host).unwrap();
            conn.write_all(answer.as_bytes()).unwrap();
            (first, host)
        });
        (url, handle)
    }

    #[test]
    fn posts_to_the_rescan_endpoint() {
        let (url, server) = serve_once("HTTP/1.1 200 OK\r\ncontent-length: 9\r\n\r\n{\"seq\":3}");
        assert_eq!(
            request_rescan(&format!("{url}/"), TIMEOUT),
            Ok("HTTP/1.1 200 OK".to_string())
        );
        let (first, host) = server.join().unwrap();
        assert_eq!(first, format!("POST {PATH} HTTP/1.1\r\n"));
        assert_eq!(
            host,
            format!("Host: {}\r\n", url.trim_start_matches("http://"))
        );
    }

    #[test]
    fn reports_an_error_status_or_no_backend() {
        let (url, server) = serve_once("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
        assert!(
            request_rescan(&url, TIMEOUT)
                .unwrap_err()
                .ends_with("HTTP/1.1 404 Not Found")
        );
        server.join().unwrap();
        // A port nobody listens on (bound, then released).
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        assert!(request_rescan(&format!("http://127.0.0.1:{port}"), TIMEOUT).is_err());
        assert!(request_rescan("https://127.0.0.1:1", TIMEOUT).is_err());
    }
}
