//! Flags and `--help`.

use std::ffi::OsString;
use std::path::PathBuf;

pub const DEFAULT_PORT: u16 = 5131;

pub const USAGE: &str = "\
scout-report: the swipe deck: swipe through the EroScripts Discovery scout's waiting
list (npm run eroscripts:scout) and the site scouts' scenes to pick what the scouts
download

Usage:
  npm run scout:report [-- --lan] [-- --port N] [-- --user-data <dir>]

Options:
  --user-data <dir>    FunSync's userData folder
                       (default $FUNSYNC_USER_DATA, else ~/Library/Application Support/funsync-player)
  --port N             Port to listen on (default 5131; 0 picks a free one)
  --lan                Serve the home network too (every interface, 0.0.0.0), not just this Mac
  -h, --help           This text

The page is http://127.0.0.1:<port>/swipe (/ redirects there), bound to the loopback
interface only; with --lan it also answers on the Mac's network address, which the
banner prints. With an access PIN set (npm run access:pin -- set <pin>,
<userData>/access-pin.json, reread on every request) other devices first get the
/login page; a login lasts 30 days and also unlocks the app's backend on the same
address. Without a PIN anyone on the network can swipe while it runs; this Mac never
needs the PIN.

The deck deals one card at a time, loosely
highest score first, from every source: the EroScripts waiting posts not in the
library, and the scenes of slr-scout.json (npm run slr:scout), pmvhaven-scout.json
(npm run pmvhaven:scout) and faptap-scout.json (npm run faptap:scout) not downloaded
(fetchedAt) and not in the library (inLibrary). A post whose only video is on vrbangers.com
has nothing to download and isn't dealt; one with a free link too (MEGA, pixeldrain, …)
comes with that video. Three tabs pick the stack: Twist (default: posts and scenes whose
script has a hand-made twist, the one axis besides stroke the device plays), VR (the rest
that's VR, other hand-made axes and archives not unpacked yet included, and everything that
downloads from SexLikeReal, so costs the account's quota: SLR scenes, posts and creator
posts whose video is on SLR, whatever their axes) and Flat (the rest); Twist and Flat never
show SLR videos. A scene a waiting post brings (the same SLR scene id) only shows
as the post: its script is free. Cards go by score plus a bonus for being new
(swipeDeck.recency in shared/content-preferences.json: up to 8 points for a post or scene
dated today, halving every 120 days), so the best and the newest come first. Each deal
shifts every card by up to 2 either way on every swipe tab (JITTER). Every swipe
tab deals the last year first (DECK_YEARS) and, while that holds fewer than 100 cards
(DECK_MIN), goes on with the best older ones, so a tab only runs out when it's empty. A
request naming its window gets just that (/api/deck?years=N, 0 = every card; the deck's
`older` says what the next window back adds).
A tab deals a card only once it has 4 pictures that pass the picture checks (MIN_PICTURES:
frames of its video, the post's own and its replies', a scene's stills, the creators'
pictures). A card with fewer waits: it isn't dealt or counted in `remaining`, the deck says
how many of its window wait (`waitingPictures`; the counter: 212 left · 340 waiting for
pictures), and it comes in by itself once its pictures exist (the hourly deck-frames job,
the scouts' scans).
On a wide window (900 px and up) the card puts the image on the left and every
detail beside it: all tags with their tag scores, likes, hosts, size, dates and the
scene list (a scene: performers, studio, script, score parts). Right = wanted: the
next download of that source's scout takes it (EroScripts: npm run eroscripts:scout --
--fetch --auto, whatever its score or axes; a scene: that scout's --fetch). Left =
hidden from the deck only. Skip (up) puts the card back a few cards later, saving
nothing. Undo forgets the swipe or skip, on any tab. Swipes go to the source's own file,
by the site's id (atomically; the previous copy is kept as .bak):
eroscripts-scout-swipes.json, slr-scout-swipes.json,
pmvhaven-scout-swipes.json and faptap-scout-swipes.json. Besides them the CLI writes
only the job runner's start requests (Scan now, below). The VR tab also shows the SLR
account's download quota slr:scout last read: videos left in the 7-day window,
hand-crafted and AI scripts left this month; an SLR scene's card says where its script
comes from (EroScripts, SLR hand-crafted, SLR AI).

Under the tabs a bar shows the library drive's free space in GB and percent (df on the
library sources in config.json; with sources on several drives, the one with the smallest
share free), with a mark where swiping stops and one where the warning starts.
Below disk.minFreePercent (5%) of the drive free (shared/content-preferences.json) it counts
as full: Twist, VR and Flat take no swipes (the page turns them off, the swipe routes
answer 507) until space is freed; skip, undo and the Free space tab still work. Below
disk.warnFreePercent (10%) it is low (a warning). The bar rereads /api/drive every minute.

Under the top bar a status line (/api/summary) says how many right swipes wait for a
download run (the Downloads page's Waiting tab), how many pixeldrain files wait to be
saved by hand (eroscripts-scout-hosts.json's pixeldrain.captcha) and the drive's free
share, amber when low, red when full; it links to the Downloads page. On a phone (600 px
and narrower) the drive bar and Last scanned fold into it; a tap on its drive part opens
them. An empty Twist, VR or Flat tab lists the scan jobs that bring its cards
(deploy/jobs.json: eroscripts-scout, pmvhaven-scout, faptap-scout, creators,
slr-downloads, and deck-frames, whose frames bring in the cards waiting for pictures; /api/jobs) with their next run and a Scan now button, which asks the job
runner's scheduler to run it now (POST /api/jobs/start {job}, as npm run jobs -- start
<job> does; scan jobs only).

On a wide window a card also has a Watch link: a post's first video on its host
(rule34video, pixeldrain's viewer page, MEGA, SLR, …), a scene's video file (PMVHaven) or
page; each scene in the list links to its video too.

The Downloads page, /downloads (the Downloads link in the top bar; /api/downloads as
JSON), lists every right swipe: Waiting (not in the library yet; the next download run
takes it), Downloaded (in the last 30 days, newest first) and Won't download (turned down
when fetched, deleted later, or gone from its list), each with its picture, links and
when it was swiped / downloaded; above them the download job (eroscripts-scout) as the
job runner last saw it, with its log's last line while it runs.

A card's pictures are mostly its video's: first the preview frames the scouts took
(<userData>/scout-frames/eroscripts/<topic id>/, listed in the post's record of
eroscripts-scout-frames.json, and scout-frames/slr/<scene id>/, in the scene's frames
record in slr-scout.json), then the post's first post's images and its replies', or a
scene's own stills, then the creators' pictures; at most five, less the broken, blank,
strip and repeated ones npm run deck:pictures found (deck-picture-checks.json). Each
says where it comes from (`images: [{url, from}]`, from frame, post, reply, scene or
creator), and the page shows that as an icon on the picture. A host's picture
deck:pictures made a card-sized copy of (<userData>/deck-thumbs/) is listed as that
copy. Frames are served at /frames/<eroscripts|slr>/<id>/<name>.jpg, copies at
/thumbs/<key>.jpg, and nothing else from userData. Stop it with Ctrl-C.

Exit codes: 0 ok, 1 error (2 and 3 are not used).
";

#[derive(Debug, PartialEq, Eq)]
pub struct Options {
    pub help: bool,
    pub user_data: Option<PathBuf>,
    pub port: u16,
    /// Listen on every interface (0.0.0.0) instead of loopback only.
    pub lan: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            help: false,
            user_data: None,
            port: DEFAULT_PORT,
            lan: false,
        }
    }
}

pub fn parse(args: &[OsString]) -> Result<Options, String> {
    parse_with_port(args, DEFAULT_PORT)
}

/// The same flags for a site whose port defaults to `default_port` (creator-report).
pub fn parse_with_port(args: &[OsString], default_port: u16) -> Result<Options, String> {
    let mut o = Options {
        port: default_port,
        ..Options::default()
    };
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        let arg = arg
            .to_str()
            .ok_or_else(|| format!("argument is not UTF-8: {}", arg.to_string_lossy()))?;
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v)),
            _ => (arg, None),
        };
        let mut value = |name: &str| -> Result<String, String> {
            match inline {
                Some(v) => Ok(v.to_string()),
                None => it
                    .next()
                    .and_then(|v| v.to_str())
                    .map(str::to_string)
                    .ok_or_else(|| format!("{name} needs a value")),
            }
        };
        match flag {
            "-h" | "--help" if inline.is_none() => o.help = true,
            "--lan" if inline.is_none() => o.lan = true,
            "--user-data" => o.user_data = Some(PathBuf::from(value(flag)?)),
            "--port" => {
                let v = value(flag)?;
                o.port = v
                    .parse()
                    .map_err(|_| format!("--port must be 0..65535, got {v}"))?;
            }
            "--help" => return Err("--help takes no value".into()),
            _ => return Err(format!("unknown argument {arg} (see --help)")),
        }
    }
    Ok(o)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_flags() {
        assert_eq!(parse(&args(&[])).unwrap(), Options::default());
        assert_eq!(Options::default().port, 5131);
        let o = parse(&args(&["--user-data", "/u", "--port", "8000"])).unwrap();
        assert_eq!(o.user_data, Some(PathBuf::from("/u")));
        assert_eq!(o.port, 8000);
        let o = parse(&args(&["--user-data=/v", "--port=0"])).unwrap();
        assert_eq!(o.user_data, Some(PathBuf::from("/v")));
        assert_eq!(o.port, 0);
        assert!(parse(&args(&["--help"])).unwrap().help);
        assert!(!parse(&args(&[])).unwrap().lan);
        assert!(parse(&args(&["--lan"])).unwrap().lan);
        assert!(parse(&args(&["-h"])).unwrap().help);
    }

    #[test]
    fn rejects_bad_arguments() {
        for bad in [
            &["--port"][..],
            &["--port", "70000"],
            &["--port", "x"],
            &["--user-data"],
            &["--help=1"],
            &["--lan=1"],
            &["--host", "0.0.0.0"],
            &["--bogus"],
        ] {
            assert!(parse(&args(bad)).is_err(), "{bad:?}");
        }
    }
}
