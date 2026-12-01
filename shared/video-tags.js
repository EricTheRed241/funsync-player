'use strict';

// The video tags file: video → tags a tagging job decided (vision-classified
// `vr`, `pov`, `creampie`, `riding`), kept in userData beside config.json.
//
// The server owns config.json and rebuilds `library.scriptTags` from the
// scene sidecars and the EroScripts links on every scan, so tags written
// straight into scriptTags would be lost. The `video-tags` CLI
// (crates/video-tags, Rust) writes this file instead; the server reads it on
// every library scan and merges it into `library.scriptTags`
// (crates/funsync-server/src/prefs/tags.rs). The CLIs that rename scenes move
// its keys with them (`rewriteVideoTagsFile`).
//
// The pornstar tags file (`pornstar-tags.json`, crates/pornstar-tags) is
// merged the same way; its CLI recomputes it from the library on every run,
// so renames heal there.

const fs = require('fs');
const path = require('path');

const VIDEO_TAGS_FILE = 'video-tags.json';

/**
 * Rewrite the file's content in place after scenes were renamed, e.g.
 * `(data) => remapPaths(data, moves)`. Missing or unparsable: left alone.
 * On a change the previous file is kept as `video-tags.json.bak` and the
 * new one written atomically (temp file + rename), as the CLI does.
 *
 * @param {string} userDataDir
 * @param {(data: object) => {value: object, changed: number}} update
 * @returns {number} how many paths changed
 */
function rewriteVideoTagsFile(userDataDir, update) {
  const file = path.join(userDataDir, VIDEO_TAGS_FILE);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return 0;
  }
  const { value, changed } = update(data);
  if (!changed) return 0;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.copyFileSync(file, `${file}.bak`);
  fs.renameSync(tmp, file);
  return changed;
}

module.exports = { rewriteVideoTagsFile };
