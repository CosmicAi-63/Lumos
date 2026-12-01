//! In-app updates from GitHub releases.
//!
//! `check` asks the GitHub API for the latest release and compares its tag with this build's version.
//! `install` downloads that release's zip, checks it (sha256 digest, signature, bundle id, version),
//! then hands the swap to a small shell script that waits for Lumos to quit, replaces the bundle,
//! puts the old one back if anything fails, and reopens Lumos.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::process::Command;

pub const REPO: &str = "CosmicAi-63/Lumos";
const ASSET: &str = "Lumos-macos-arm64.zip";
const BUNDLE_ID: &str = "dev.lumos.app";
/// GitHub allows 60 unauthenticated API calls an hour per IP, so a result is reused for this long.
const CACHE_FOR: Duration = Duration::from_secs(30 * 60);
/// Written by the swap script when an update could not be put in place; read on the next check.
const FAILED_MARKER: &str = "update-failed";

pub const CURRENT: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone)]
struct Release {
    version: String,
    zip_url: String,
    sha256: Option<String>,
}

static CACHE: Mutex<Option<(Instant, Option<Release>)>> = Mutex::new(None);

/// "v0.2.0" or "0.2.0" → [0, 2, 0]. Anything after a '-' (pre-release) is ignored.
fn parse_version(v: &str) -> Vec<u64> {
    v.trim_start_matches('v').split('-').next().unwrap_or("").split('.').map(|p| p.parse().unwrap_or(0)).collect()
}

fn is_newer(latest: &str, current: &str) -> bool {
    let (mut a, mut b) = (parse_version(latest), parse_version(current));
    let n = a.len().max(b.len());
    a.resize(n, 0);
    b.resize(n, 0);
    a > b
}

async fn run(cmd: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = Command::new(cmd).args(args).output().await.map_err(|e| format!("{cmd}: {e}"))?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(format!("{cmd} failed: {}", String::from_utf8_lossy(&out.stderr).trim()))
    }
}

/// The latest release, from the API (which also gives the zip's sha256). The API allows only 60 calls an
/// hour per IP, which a shared network or VPN can use up, so when it fails the release page's redirect
/// is read instead. That path has no digest; the signature, bundle id and version checks still apply.
async fn fetch_latest() -> Result<Option<Release>, String> {
    match fetch_latest_api().await {
        Ok(r) => Ok(r),
        Err(api) => {
            tracing::debug!("release API failed ({api}); trying the release page");
            fetch_latest_web().await.map_err(|web| format!("{api}; {web}"))
        }
    }
}

/// `github.com/<repo>/releases/latest` redirects to `.../releases/tag/<tag>`.
async fn fetch_latest_web() -> Result<Option<Release>, String> {
    let url = format!("https://github.com/{REPO}/releases/latest");
    let head = run("curl", &["-fsSI", "--max-time", "10", "-H", "User-Agent: Lumos-updater", &url]).await?;
    let Some(tag) = tag_from_redirect(&String::from_utf8_lossy(&head)) else { return Ok(None) };
    // Pinned to the tag, so a release published in between can't swap the file under us.
    let zip_url = format!("https://github.com/{REPO}/releases/download/{tag}/{ASSET}");
    Ok(Some(Release { version: tag.trim_start_matches('v').to_owned(), zip_url, sha256: None }))
}

/// The tag in a `location: https://github.com/o/r/releases/tag/v1.2.3` response header.
fn tag_from_redirect(headers: &str) -> Option<String> {
    let loc = headers.lines().rev().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case("location").then(|| v.trim())
    })?;
    let tag = loc.split("/releases/tag/").nth(1)?.split(['?', '#', '/']).next()?.trim();
    (!tag.is_empty()).then(|| tag.to_owned())
}

/// What a person sees when both ways of checking fail; the details go to the log. The release page
/// isn't rate-limited like the API, so a failure there almost always means no connection.
const CHECK_FAILED: &str = "Couldn't reach GitHub to check for updates. Check your internet connection and try again.";

async fn fetch_latest_api() -> Result<Option<Release>, String> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let body = run(
        "curl",
        &["-fsSL", "--max-time", "10", "-H", "Accept: application/vnd.github+json", "-H", "User-Agent: Lumos-updater", &url],
    )
    .await?;
    let v: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let Some(tag) = v["tag_name"].as_str() else { return Ok(None) };
    // A release without the zip (v0.1.0) can't be installed from inside the app.
    let Some(asset) = v["assets"].as_array().and_then(|a| a.iter().find(|x| x["name"] == ASSET)) else { return Ok(None) };
    let Some(zip_url) = asset["browser_download_url"].as_str() else { return Ok(None) };
    let sha256 = asset["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).map(str::to_owned);
    Ok(Some(Release { version: tag.trim_start_matches('v').to_owned(), zip_url: zip_url.to_owned(), sha256 }))
}

async fn latest(force: bool) -> Result<Option<Release>, String> {
    if !force {
        if let Some((at, r)) = CACHE.lock().unwrap().as_ref() {
            if at.elapsed() < CACHE_FOR {
                return Ok(r.clone());
            }
        }
    }
    let r = fetch_latest().await?;
    *CACHE.lock().unwrap() = Some((Instant::now(), r.clone()));
    Ok(r)
}

/// The Lumos.app this process runs from, or `None` when running from a source build.
fn bundle_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app")).map(Path::to_path_buf)
}

/// Why this copy can't replace itself, in words for the popover. `None` when it can.
fn cannot_install(bundle: Option<&Path>) -> Option<String> {
    let Some(app) = bundle else { return Some("This copy runs from source. Update it with git pull.".into()) };
    let s = app.to_string_lossy();
    if s.contains("/AppTranslocation/") || s.starts_with("/Volumes/") {
        return Some("Move Lumos to your Applications folder to update it here.".into());
    }
    let parent = app.parent()?;
    let probe = parent.join(format!(".lumos-write-test-{}", std::process::id()));
    match std::fs::write(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            None
        }
        Err(_) => Some(format!("Lumos can't write to {}. Download the update instead.", parent.display())),
    }
}

/// What the popover and Settings show. Never fails: a check that couldn't reach GitHub says so in
/// `error`, so it never looks the same as "up to date".
pub async fn check(home: &Path, force: bool) -> Value {
    let failed = std::fs::read_to_string(home.join(FAILED_MARKER)).ok();
    if failed.is_some() {
        let _ = std::fs::remove_file(home.join(FAILED_MARKER));
    }
    let mut error = None;
    let release = match latest(force).await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!("update check failed: {e}");
            error = Some(CHECK_FAILED);
            None
        }
    };
    let available = release.as_ref().is_some_and(|r| is_newer(&r.version, CURRENT));
    let reason = if available { cannot_install(bundle_path().as_deref()) } else { None };
    json!({
        "current": CURRENT,
        "latest": release.map(|r| r.version),
        "available": available,
        "canInstall": available && reason.is_none(),
        "reason": reason,
        "failed": failed.map(|s| s.trim().to_owned()),
        "error": error,
    })
}

async fn plist_value(app: &Path, key: &str) -> Result<String, String> {
    let plist = app.join("Contents/Info.plist");
    let out = run("/usr/libexec/PlistBuddy", &["-c", &format!("Print :{key}"), &plist.to_string_lossy()]).await?;
    Ok(String::from_utf8_lossy(&out).trim().to_owned())
}

/// Download and check the new bundle, then start the swap script. The caller quits Lumos right after,
/// and the script reopens it.
pub async fn install(home: &Path) -> Result<(), String> {
    let bundle = bundle_path();
    if let Some(why) = cannot_install(bundle.as_deref()) {
        return Err(why);
    }
    let app = bundle.expect("checked by cannot_install");
    let release = latest(true)
        .await
        .map_err(|e| {
            tracing::warn!("update check failed: {e}");
            CHECK_FAILED.to_string()
        })?
        .ok_or("There is no update to install.")?;
    if !is_newer(&release.version, CURRENT) {
        return Err("Lumos is already up to date.".into());
    }

    let work = std::env::temp_dir().join(format!("lumos-update-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let zip = work.join(ASSET);
    let zip_s = zip.to_string_lossy().into_owned();
    run("curl", &["-fsSL", "--max-time", "600", "-o", &zip_s, &release.zip_url]).await.map_err(|e| format!("Download failed. {e}"))?;

    if let Some(want) = &release.sha256 {
        let out = run("shasum", &["-a", "256", &zip_s]).await?;
        let got = String::from_utf8_lossy(&out);
        if got.split_whitespace().next() != Some(want.as_str()) {
            return Err("The download was damaged. Try again.".into());
        }
    }

    let unpacked = work.join("new");
    run("ditto", &["-x", "-k", &zip_s, &unpacked.to_string_lossy()]).await?;
    let new_app = unpacked.join("Lumos.app");
    let new_s = new_app.to_string_lossy().into_owned();
    run("codesign", &["--verify", "--deep", "--strict", &new_s]).await.map_err(|_| "The update's signature didn't check out.".to_string())?;
    if plist_value(&new_app, "CFBundleIdentifier").await? != BUNDLE_ID {
        return Err("The download isn't Lumos.".into());
    }
    let new_version = plist_value(&new_app, "CFBundleShortVersionString").await?;
    if new_version != release.version {
        return Err(format!("Expected Lumos {}, got {new_version}.", release.version));
    }
    let _ = run("xattr", &["-dr", "com.apple.quarantine", &new_s]).await;

    // Waits for this process to exit, swaps the bundles, restores the old one if a step fails,
    // and reopens whichever bundle is in place.
    let script = r#"
pid=$1; new=$2; app=$3; work=$4; marker=$5
i=0
while kill -0 "$pid" 2>/dev/null && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done
old="$app.old-$$"
if mv "$app" "$old"; then
  if mv "$new" "$app"; then
    rm -rf "$old"
  else
    mv "$old" "$app"
    echo "Lumos couldn't replace $app." > "$marker"
  fi
else
  echo "Lumos couldn't move $app aside to update it." > "$marker"
fi
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app" >/dev/null 2>&1
open "$app"
rm -rf "$work"
"#;
    let marker = home.join(FAILED_MARKER);
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(script)
        .arg("lumos-update")
        .arg(std::process::id().to_string())
        .arg(&new_app)
        .arg(&app)
        .arg(&work)
        .arg(&marker)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    {
        use std::os::unix::process::CommandExt;
        // Its own process group, so it outlives Lumos quitting.
        cmd.process_group(0);
    }
    cmd.spawn().map_err(|e| format!("Couldn't start the installer: {e}"))?;
    tracing::info!(from = CURRENT, to = %release.version, "installing update; Lumos will reopen");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newer_versions() {
        assert!(is_newer("v0.2.0", "0.1.0"));
        assert!(is_newer("0.10.0", "0.9.9"));
        assert!(is_newer("1.0", "0.9.9"));
        assert!(!is_newer("v0.2.0", "0.2.0"));
        assert!(!is_newer("0.1.9", "0.2.0"));
        assert!(!is_newer("0.2.0-beta", "0.2.0"));
    }

    #[test]
    fn tag_from_release_page_redirect() {
        let h = "HTTP/2 302\r\ndate: Mon, 30 Nov 2026 22:00:00 GMT\r\nLocation: https://github.com/CosmicAi-63/Lumos/releases/tag/v0.3.0\r\n\r\n";
        assert_eq!(tag_from_redirect(h).as_deref(), Some("v0.3.0"));
        // curl -I can print several responses; the last location wins.
        let two = "HTTP/2 301\r\nlocation: https://github.com/old/Lumos/releases/latest\r\n\r\nHTTP/2 302\r\nlocation: https://github.com/CosmicAi-63/Lumos/releases/tag/v1.2.3?x=1\r\n\r\n";
        assert_eq!(tag_from_redirect(two).as_deref(), Some("v1.2.3"));
        assert_eq!(tag_from_redirect("HTTP/2 302\r\nlocation: https://github.com/CosmicAi-63/Lumos/releases\r\n"), None);
        assert_eq!(tag_from_redirect("HTTP/2 200\r\ncontent-type: text/html\r\n"), None);
    }
}
