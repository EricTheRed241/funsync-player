//! FunSync: one server that owns the library and serves the web UI (port
//! 5300): library scan and rules, media, devices, headsets, EroScripts.

pub mod access;
pub mod assoc;
pub mod associate;
pub mod autostart;
pub mod cli;
pub mod data;
pub mod delete;
pub mod devices;
pub mod edits;
pub mod eroscripts;
pub mod heresphere;
pub mod import;
pub mod last_run;
pub mod log;
pub mod media;
pub mod posters;
pub mod prefs;
pub mod previews;
pub mod queue;
pub mod remote;
pub mod removed;
pub mod scan;
pub mod server;
pub mod settings;
pub mod sites;
pub mod stats;
pub mod stereo;
pub mod vr;
