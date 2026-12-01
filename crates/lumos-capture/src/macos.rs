//! macOS backend. Displays and the Screen Recording check use CoreGraphics
//! directly; capture, cameras, microphones and the camera/mic permissions go
//! through `lumos-capture-helper` (ScreenCaptureKit, AVFoundation and
//! AVAssetWriter in Swift, see swift/helper.swift), driven with JSON lines.
//!
//! Helper lookup: `LUMOS_CAPTURE_HELPER`, then next to the running binary, then
//! the path baked in by build.rs (development).

use std::ffi::c_void;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use lumos_model::manifest::TrackKind;
use lumos_model::sources::{CaptureSource, Device, Display, Permission, PermissionState, PermissionStatus, Rect, WindowInfo};
use lumos_model::{ErrorCode, ToolError, ToolResult};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::mpsc;

use crate::{CaptureBackend, CaptureSession, MicMonitor, SegmentOutput, SessionConfig, TrackInfo};

#[repr(C)]
#[derive(Clone, Copy)]
struct CGPoint {
    x: f64,
    y: f64,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct CGSize {
    width: f64,
    height: f64,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGMainDisplayID() -> u32;
    fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayBounds(display: u32) -> CGRect;
    fn CGDisplayCopyDisplayMode(display: u32) -> *mut c_void;
    fn CGDisplayModeGetPixelWidth(mode: *mut c_void) -> usize;
    fn CGDisplayModeGetRefreshRate(mode: *mut c_void) -> f64;
    fn CGDisplayModeRelease(mode: *mut c_void);
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFBooleanTrue: *const c_void;
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
    fn CFStringCreateWithCString(alloc: *const c_void, s: *const std::ffi::c_char, encoding: u32) -> *const c_void;
    fn CFDictionaryCreate(
        alloc: *const c_void,
        keys: *const *const c_void,
        values: *const *const c_void,
        count: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> *const c_void;
    fn CFRelease(cf: *const c_void);
}

/// Show macOS's "Lumos would like to control this computer" prompt, which also adds Lumos (switched off)
/// to the Accessibility list. Returns whether it is already trusted.
fn prompt_accessibility() -> bool {
    const UTF8: u32 = 0x0800_0100;
    // SAFETY: CoreFoundation calls with valid arguments; both objects we create are released below.
    unsafe {
        let key = CFStringCreateWithCString(std::ptr::null(), c"AXTrustedCheckOptionPrompt".as_ptr(), UTF8);
        let keys = [key];
        let values = [kCFBooleanTrue];
        let opts = CFDictionaryCreate(
            std::ptr::null(),
            keys.as_ptr(),
            values.as_ptr(),
            1,
            &raw const kCFTypeDictionaryKeyCallBacks,
            &raw const kCFTypeDictionaryValueCallBacks,
        );
        let trusted = AXIsProcessTrustedWithOptions(opts);
        CFRelease(opts);
        CFRelease(key);
        trusted
    }
}

/// Longest a single helper call may take (a segment's writers finishing).
const CALL_TIMEOUT: Duration = Duration::from_secs(60);

pub struct MacBackend;

fn helper_path() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("LUMOS_CAPTURE_HELPER") {
        return Some(p.into());
    }
    let beside = std::env::current_exe().ok()?.parent()?.join("lumos-capture-helper");
    if beside.is_file() {
        return Some(beside);
    }
    option_env!("LUMOS_HELPER_BUILD_PATH").map(PathBuf::from).filter(|p| p.is_file())
}

fn helper_missing() -> ToolError {
    ToolError::backend("lumos-capture-helper was not found or could not be built (needs the Swift toolchain); set LUMOS_CAPTURE_HELPER")
}

/// Mic levels kept when nobody collects them (paused, countdown): about 1.5 s.
const MAX_LEVELS: usize = 64;

/// One helper process. A reader task splits its output: replies go to `replies`, level events
/// to `levels`. Reading all the time also keeps the helper from blocking on a full pipe.
struct Helper {
    child: Child,
    stdin: ChildStdin,
    replies: mpsc::UnboundedReceiver<Result<Value, String>>,
    levels: Arc<Mutex<Vec<f32>>>,
}

impl Helper {
    async fn spawn() -> ToolResult<Self> {
        let path = helper_path().ok_or_else(helper_missing)?;
        let mut child = Command::new(&path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| ToolError::backend(format!("cannot start {}: {e}", path.display())))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let mut out = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
        let (tx, replies) = mpsc::unbounded_channel();
        let levels = Arc::new(Mutex::new(Vec::new()));
        let sink = levels.clone();
        tokio::spawn(async move {
            while let Ok(Some(line)) = out.next_line().await {
                let msg = serde_json::from_str::<Value>(&line).map_err(|e| format!("bad helper reply: {e}: {line}"));
                if let Ok(v) = &msg
                    && v.get("event").is_some()
                {
                    if let Some(level) = v["mic"].as_f64() {
                        let mut l = sink.lock().unwrap();
                        if l.len() >= MAX_LEVELS {
                            l.remove(0);
                        }
                        l.push(level as f32);
                    }
                    continue;
                }
                if tx.send(msg).is_err() {
                    break;
                }
            }
        });
        Ok(Self { child, stdin, replies, levels })
    }

    async fn call(&mut self, req: Value) -> ToolResult<Value> {
        let mut line = req.to_string();
        line.push('\n');
        self.stdin.write_all(line.as_bytes()).await.map_err(|e| ToolError::backend(format!("capture helper is gone: {e}")))?;
        let v = tokio::time::timeout(CALL_TIMEOUT, self.replies.recv())
            .await
            .map_err(|_| ToolError::new(ErrorCode::Timeout, "capture helper did not answer in time"))?
            .ok_or_else(|| ToolError::backend("capture helper exited unexpectedly"))?
            .map_err(ToolError::backend)?;
        if v["ok"].as_bool() == Some(true) {
            return Ok(v);
        }
        let code = serde_json::from_value::<ErrorCode>(v["code"].clone()).unwrap_or(ErrorCode::BackendError);
        Err(ToolError::new(code, v["message"].as_str().unwrap_or("capture helper failed")))
    }

    /// Ask the helper to stop, then reap it.
    async fn quit(mut self) {
        let _ = self.call(json!({ "cmd": "quit" })).await;
        let _ = tokio::time::timeout(Duration::from_secs(5), self.child.wait()).await;
    }
}

/// Run one command on a short-lived helper.
async fn once(cmd: Value) -> ToolResult<Value> {
    let mut h = Helper::spawn().await?;
    let r = h.call(cmd).await;
    h.quit().await;
    r
}

fn perm(v: &Value) -> PermissionState {
    match v.as_str() {
        Some("granted") => PermissionState::Granted,
        Some("denied") => PermissionState::Denied,
        Some("restricted") => PermissionState::Restricted,
        Some("notRequested") => PermissionState::NotRequested,
        _ => PermissionState::Unknown,
    }
}

fn devices(v: &Value, key: &str) -> Vec<Device> {
    v[key]
        .as_array()
        .into_iter()
        .flatten()
        .map(|d| Device {
            id: d["id"].as_str().unwrap_or_default().into(),
            name: d["name"].as_str().unwrap_or_default().into(),
            default: d["default"].as_bool().unwrap_or(false),
        })
        .collect()
}

#[async_trait::async_trait]
impl CaptureBackend for MacBackend {
    fn name(&self) -> &'static str {
        "macos"
    }

    fn can_record(&self) -> bool {
        helper_path().is_some()
    }

    async fn permissions(&self) -> PermissionStatus {
        // Screen Recording is read in the helper: a new process sees a grant at once, while this
        // long-running one keeps its first answer until Lumos restarts. The helper does all capture.
        // SAFETY: plain C call with no arguments.
        let here = if unsafe { CGPreflightScreenCaptureAccess() } { PermissionState::Granted } else { PermissionState::Denied };
        let (screen, camera, microphone) = match once(json!({ "cmd": "permissions" })).await {
            Ok(v) => {
                let screen = match perm(&v["screen"]) {
                    PermissionState::Unknown => here,
                    s => s,
                };
                (screen, perm(&v["camera"]), perm(&v["microphone"]))
            }
            Err(_) => (here, PermissionState::Unknown, PermissionState::Unknown),
        };
        if std::env::var_os("LUMOS_DEBUG_PERMISSIONS").is_some() {
            eprintln!("screen recording: this process {here:?}, helper {screen:?}");
        }
        // SAFETY: plain C call with no arguments. It answers for the process hosting the engine.
        let accessibility = if unsafe { AXIsProcessTrusted() } { PermissionState::Granted } else { PermissionState::Denied };
        PermissionStatus { screen, camera, microphone, accessibility }
    }

    async fn request_screen_access(&self) {
        // SAFETY: plain C call with no arguments. It returns at once; the dialog is shown by macOS.
        let _ = unsafe { CGRequestScreenCaptureAccess() };
    }

    async fn request_permission(&self, permission: Permission) {
        match permission {
            Permission::Screen => self.request_screen_access().await,
            Permission::Accessibility => {
                prompt_accessibility();
            }
            // The helper waits for the answer to macOS's dialog (or times out; the state is read again after).
            Permission::Camera => {
                let _ = once(json!({ "cmd": "request", "media": "camera" })).await;
            }
            Permission::Microphone => {
                let _ = once(json!({ "cmd": "request", "media": "microphone" })).await;
            }
        }
    }

    async fn displays(&self) -> ToolResult<Vec<Display>> {
        let mut ids = [0u32; 16];
        let mut count = 0u32;
        // SAFETY: buffer of 16 ids, CoreGraphics writes at most `max` entries.
        let err = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
        if err != 0 {
            return Err(ToolError::backend(format!("CGGetActiveDisplayList failed ({err})")));
        }
        // SAFETY: no arguments.
        let main = unsafe { CGMainDisplayID() };
        let mut out = Vec::new();
        for (i, &id) in ids[..count as usize].iter().enumerate() {
            // SAFETY: `id` came from CGGetActiveDisplayList; the mode is released below.
            let (bounds, scale, hz) = unsafe {
                let b = CGDisplayBounds(id);
                let mode = CGDisplayCopyDisplayMode(id);
                let (px, hz) = if mode.is_null() {
                    (b.size.width as usize, 0.0)
                } else {
                    let r = (CGDisplayModeGetPixelWidth(mode), CGDisplayModeGetRefreshRate(mode));
                    CGDisplayModeRelease(mode);
                    r
                };
                (b, if b.size.width > 0.0 { px as f64 / b.size.width } else { 1.0 }, hz)
            };
            out.push(Display {
                id: id.to_string(),
                name: if id == main { "Main display".into() } else { format!("Display {}", i + 1) },
                main: id == main,
                bounds: Rect { x: bounds.origin.x, y: bounds.origin.y, w: bounds.size.width, h: bounds.size.height },
                scale,
                refresh_hz: hz,
            });
        }
        Ok(out)
    }

    async fn windows(&self) -> ToolResult<Vec<WindowInfo>> {
        // The helper checks Screen Recording first and reports it missing rather than prompting.
        let reply = once(json!({ "cmd": "windows" })).await?;
        Ok(reply["windows"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|w| {
                Some(WindowInfo {
                    id: w["id"].as_u64()?,
                    app: w["app"].as_str().unwrap_or_default().into(),
                    title: w["title"].as_str().unwrap_or_default().into(),
                    bounds: Rect {
                        x: w["bounds"]["x"].as_f64().unwrap_or(0.0),
                        y: w["bounds"]["y"].as_f64().unwrap_or(0.0),
                        w: w["bounds"]["w"].as_f64().unwrap_or(0.0),
                        h: w["bounds"]["h"].as_f64().unwrap_or(0.0),
                    },
                })
            })
            .collect())
    }

    async fn cameras(&self) -> ToolResult<Vec<Device>> {
        Ok(devices(&once(json!({ "cmd": "devices" })).await?, "cameras"))
    }

    async fn microphones(&self) -> ToolResult<Vec<Device>> {
        Ok(devices(&once(json!({ "cmd": "devices" })).await?, "mics"))
    }

    async fn monitor_mic(&self, device: Option<String>) -> ToolResult<Box<dyn MicMonitor>> {
        let mut helper = Helper::spawn().await?;
        if let Err(e) = helper.call(json!({ "cmd": "monitor", "mic": { "deviceId": device } })).await {
            helper.quit().await;
            return Err(e);
        }
        Ok(Box::new(MacMonitor { helper }))
    }

    async fn open(&self, config: SessionConfig) -> ToolResult<Box<dyn CaptureSession>> {
        let source = match &config.source {
            CaptureSource::Display { display_id } => json!({ "kind": "display", "displayId": display_id }),
            CaptureSource::Area { display_id, rect } => {
                json!({ "kind": "area", "displayId": display_id, "rect": { "x": rect.x, "y": rect.y, "w": rect.w, "h": rect.h } })
            }
            CaptureSource::Window { window_id, app, title_contains } => {
                json!({ "kind": "window", "windowId": window_id, "app": app, "titleContains": title_contains })
            }
        };
        let device = |d: &Option<Option<String>>| d.as_ref().map(|id| json!({ "deviceId": id }));
        let mut helper = Helper::spawn().await?;
        let reply = helper
            .call(json!({
                "cmd": "open",
                "dir": config.bundle_dir,
                "source": source,
                "fps": config.fps,
                "maxShortSide": config.max_short_side,
                "showCursor": config.show_cursor,
                "highlightClicks": config.highlight_clicks,
                "hide": {
                    "desktopIcons": config.hide.desktop_icons,
                    "menuBar": config.hide.menu_bar,
                    "dock": config.hide.dock,
                    "notifications": config.hide.notifications,
                },
                "encoder": if config.software_encoder { "software" } else { "hardware" },
                "screenBitrate": config.screen_bitrate_kbps.map(|k| k as u64 * 1000),
                "cameraBitrate": config.camera_bitrate_kbps.map(|k| k as u64 * 1000),
                "mic": device(&config.mic),
                "camera": device(&config.camera),
                "system": config.system_audio,
            }))
            .await;
        let reply = match reply {
            Ok(r) => r,
            Err(e) => {
                helper.quit().await;
                return Err(e);
            }
        };
        let tracks = reply["tracks"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|t| {
                Some(TrackInfo {
                    kind: serde_json::from_value::<TrackKind>(t["kind"].clone()).ok()?,
                    codec: t["codec"].as_str().unwrap_or_default().into(),
                    device_name: t["deviceName"].as_str().map(str::to_owned),
                })
            })
            .collect();
        Ok(Box::new(MacSession { helper, name: reply["sourceName"].as_str().unwrap_or("Screen").to_owned(), tracks }))
    }
}

struct MacSession {
    helper: Helper,
    name: String,
    tracks: Vec<TrackInfo>,
}

#[async_trait::async_trait]
impl CaptureSession for MacSession {
    fn source_name(&self) -> String {
        self.name.clone()
    }

    fn tracks(&self) -> Vec<TrackInfo> {
        self.tracks.clone()
    }

    async fn begin_segment(&mut self, index: u32) -> ToolResult<()> {
        self.helper.call(json!({ "cmd": "begin", "index": index })).await.map(|_| ())
    }

    async fn end_segment(&mut self) -> ToolResult<SegmentOutput> {
        let v = self.helper.call(json!({ "cmd": "end" })).await?;
        let files = v["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|f| Some((serde_json::from_value::<TrackKind>(f[0].clone()).ok()?, f[1].as_str()?.to_owned())))
            .collect();
        Ok(SegmentOutput {
            duration_us: v["durationUs"].as_i64().unwrap_or(0),
            files,
            bytes: v["bytes"].as_u64().unwrap_or(0),
        })
    }

    async fn set_mic_muted(&mut self, muted: bool) -> ToolResult<()> {
        self.helper.call(json!({ "cmd": "mute", "on": muted })).await.map(|_| ())
    }

    fn take_mic_levels(&mut self) -> Vec<f32> {
        std::mem::take(&mut *self.helper.levels.lock().unwrap())
    }

    async fn close(self: Box<Self>) -> ToolResult<()> {
        self.helper.quit().await;
        Ok(())
    }
}

struct MacMonitor {
    helper: Helper,
}

#[async_trait::async_trait]
impl MicMonitor for MacMonitor {
    fn take_levels(&mut self) -> Vec<f32> {
        std::mem::take(&mut *self.helper.levels.lock().unwrap())
    }

    async fn stop(self: Box<Self>) {
        self.helper.quit().await;
    }
}
