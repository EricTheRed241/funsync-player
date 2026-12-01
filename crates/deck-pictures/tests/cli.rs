//! The binary end to end, on temp userData folders (no network: no deck card shows a host's
//! picture there).

use std::fs;
use std::path::PathBuf;
use std::process::Command;

fn temp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("deck-pictures-cli-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_deck-pictures"))
}

#[test]
fn help_and_exit_codes() {
    let out = bin().arg("--help").output().unwrap();
    assert_eq!(out.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&out.stdout).contains("deck-picture-checks.json"));
    assert_eq!(
        bin().arg("--bogus").output().unwrap().status.code(),
        Some(1)
    );

    // An empty deck: nothing to check, and the file says so.
    let ud = temp("empty");
    let out = bin().arg("--user-data").arg(&ud).output().unwrap();
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(String::from_utf8_lossy(&out.stdout).starts_with("0 pictures"));
    let file: serde_json::Value =
        serde_json::from_slice(&fs::read(ud.join("deck-picture-checks.json")).unwrap()).unwrap();
    assert_eq!(file, serde_json::json!({"version": 1, "pictures": {}}));

    // Another run (this test's pid, alive) holds the lock.
    fs::write(
        ud.join("deck-pictures.lock"),
        format!("{}", std::process::id()),
    )
    .unwrap();
    let out = bin().arg("--user-data").arg(&ud).output().unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("holds deck-pictures.lock"));
    let _ = fs::remove_dir_all(&ud);
}
