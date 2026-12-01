//! First-run onboarding: the welcome window, its saved progress, the "drag Lumos into the list"
//! helper that sits over System Settings, and quitting and reopening Lumos after Screen Recording
//! is switched on (macOS only applies that permission to a fresh process).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tauri::{ActivationPolicy, AppHandle, LogicalPosition, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::App;

const STATE_FILE: &str = "onboarding.json";
const WINDOW: &str = "onboarding";
const TIP: &str = "dragtip";
const TIP_W: f64 = 452.0;
const TIP_H: f64 = 128.0;

/// Bumped each time the drag helper opens or closes, so an older tracking loop stops.
static TIP_GEN: AtomicU64 = AtomicU64::new(0);

/// Saved progress: `{ "step": "welcome" | "permissions" | "finish", "done": bool }`.
fn read_state(home: &Path) -> Value {
    std::fs::read(home.join(STATE_FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(|| json!({}))
}

fn write_state(home: &Path, v: &Value) {
    let _ = std::fs::create_dir_all(home);
    let _ = std::fs::write(home.join(STATE_FILE), v.to_string());
}

/// At launch: show onboarding unless it was finished. A copy that already has the two required
/// permissions (someone updating from an older Lumos) skips it, unless it is resuming mid-way.
pub fn maybe_show(app: &AppHandle) {
    let state = app.state::<Arc<App>>().inner().clone();
    let saved = read_state(&state.paths.home);
    if saved["done"].as_bool() == Some(true) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if saved["step"].is_null() {
            let perms = state.engine.call_as(&state.me, "permissions.status", Value::Null).await.unwrap_or(Value::Null);
            if perms["screen"] == "granted" && perms["accessibility"] == "granted" {
                write_state(&state.paths.home, &json!({ "step": "finish", "done": true }));
                return;
            }
        }
        open(&app);
    });
}

/// Open (or bring forward) the onboarding window. While it is open Lumos shows in the Dock and the
/// app switcher, so it is easy to come back to from System Settings.
pub fn open(app: &AppHandle) {
    let _ = app.set_activation_policy(ActivationPolicy::Regular);
    if let Some(w) = app.get_webview_window(WINDOW) {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let built = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("onboarding.html".into()))
        .title("Welcome to Lumos")
        .inner_size(720.0, 640.0)
        .resizable(false)
        .maximizable(false)
        .center()
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .focused(true)
        .build();
    match built {
        Ok(w) => {
            let _ = w.set_focus();
        }
        Err(e) => tracing::warn!("could not open onboarding: {e}"),
    }
}

/// Close onboarding and go back to living in the menu bar only.
fn close(app: &AppHandle) {
    hide_tip(app);
    if let Some(w) = app.get_webview_window(WINDOW) {
        let _ = w.destroy();
    }
    let _ = app.set_activation_policy(ActivationPolicy::Accessory);
}

/// Closing the window early keeps the step reached, and Lumos returns to the menu bar.
pub fn on_closed(app: &AppHandle) {
    hide_tip(app);
    let _ = app.set_activation_policy(ActivationPolicy::Accessory);
}

#[tauri::command]
pub fn onboarding_state(state: State<'_, Arc<App>>) -> Value {
    read_state(&state.paths.home)
}

#[tauri::command]
pub fn onboarding_save(state: State<'_, Arc<App>>, step: String) {
    write_state(&state.paths.home, &json!({ "step": step, "done": false }));
}

/// The last step's buttons. `open_menu` drops the menu-bar popover open, ready to record.
#[tauri::command]
pub fn onboarding_finish(app: AppHandle, state: State<'_, Arc<App>>, open_menu: bool) {
    write_state(&state.paths.home, &json!({ "step": "finish", "done": true }));
    close(&app);
    if open_menu {
        let rect = app.tray_by_id("lumos").and_then(|t| t.rect().ok().flatten());
        if let Some(rect) = rect {
            // Give the window a moment to go, so the popover gets focus.
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(250)).await;
                let _ = app.clone().run_on_main_thread(move || crate::toggle_menu(&app, rect));
            });
        }
    }
}

/// Quit, then start Lumos again once this process is gone. Screen Recording needs it.
#[tauri::command]
pub async fn relaunch(app: AppHandle, state: State<'_, Arc<App>>) -> Result<(), String> {
    let status = state.engine.call_as(&state.me, "recording.status", Value::Null).await.unwrap_or(Value::Null);
    if !matches!(status["state"].as_str(), None | Some("idle") | Some("failed")) {
        return Err("Stop the recording first.".into());
    }
    let target = bundle_or_exe().ok_or("Lumos can't find itself to reopen.")?;
    let script = r#"
pid=$1; target=$2; home=$3
i=0
while kill -0 "$pid" 2>/dev/null && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done
case "$target" in
  *.app) if [ -n "$home" ]; then open -n --env LUMOS_HOME="$home" "$target"; else open "$target"; fi ;;
  *) "$target" >/dev/null 2>&1 & ;;
esac
"#;
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(script)
        .arg("lumos-relaunch")
        .arg(std::process::id().to_string())
        .arg(&target)
        // A copy started with its own data folder (LUMOS_HOME) reopens with the same one.
        .arg(std::env::var("LUMOS_HOME").unwrap_or_default())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    {
        use std::os::unix::process::CommandExt;
        // Its own process group, so it outlives Lumos quitting.
        cmd.process_group(0);
    }
    cmd.spawn().map_err(|e| format!("Couldn't reopen Lumos: {e}"))?;
    state.quitting.store(true, Ordering::SeqCst);
    state.shutdown().await;
    app.exit(0);
    Ok(())
}

fn bundle_or_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app")).map(Path::to_path_buf).unwrap_or(exe))
}

/// Open System Settings on one Privacy pane and float the drag helper over it.
#[tauri::command]
pub fn show_drag_tip(app: AppHandle, kind: String) -> Result<(), String> {
    let pane = match kind.as_str() {
        "screen" => "Privacy_ScreenCapture",
        "accessibility" => "Privacy_Accessibility",
        "camera" => "Privacy_Camera",
        "microphone" => "Privacy_Microphone",
        other => return Err(format!("unknown permission '{other}'")),
    };
    std::process::Command::new("open")
        .arg(format!("x-apple.systempreferences:com.apple.preference.security?{pane}"))
        .spawn()
        .map_err(|e| e.to_string())?;
    if kind != "screen" && kind != "accessibility" {
        return Ok(());
    }
    // The helper is a native panel. Destroying a panel made from a Tauri window throws an
    // Objective-C exception that aborts Lumos, so it is built once, then hidden and reused.
    if let Some(win) = app.get_webview_window(TIP) {
        let _ = win.hide();
        let _ = win.eval(format!("window.setKind && window.setKind({})", json!(kind)));
        let (x, y) = tip_position(None, &app);
        let _ = win.set_position(LogicalPosition::new(x, y));
        track_settings(app.clone(), TIP_GEN.fetch_add(1, Ordering::SeqCst) + 1);
        return Ok(());
    }
    let (x, y) = tip_position(None, &app);
    let win = WebviewWindowBuilder::new(&app, TIP, WebviewUrl::App(format!("dragtip.html?kind={kind}").into()))
        .title("Lumos")
        .inner_size(TIP_W, TIP_H)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .accept_first_mouse(true)
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        let w2 = win.clone();
        let _ = win.run_on_main_thread(move || crate::make_overlay_panel(&w2));
    }
    track_settings(app.clone(), TIP_GEN.fetch_add(1, Ordering::SeqCst) + 1);
    Ok(())
}

#[tauri::command]
pub fn hide_drag_tip(app: AppHandle) {
    hide_tip(&app);
}

fn hide_tip(app: &AppHandle) {
    TIP_GEN.fetch_add(1, Ordering::SeqCst);
    // Hide, never destroy: see `show_drag_tip`.
    if let Some(w) = app.get_webview_window(TIP) {
        let _ = w.hide();
    }
}

/// Keep the helper docked to the bottom of the System Settings window while it moves. The helper
/// shows once System Settings is up, and goes away when System Settings closes.
fn track_settings(app: AppHandle, generation: u64) {
    tauri::async_runtime::spawn(async move {
        let mut seen = false;
        let mut missing = 0u32;
        let mut last = (f64::NAN, f64::NAN);
        for _ in 0..(20 * 60 * 10) {
            if TIP_GEN.load(Ordering::SeqCst) != generation {
                return;
            }
            let Some(win) = app.get_webview_window(TIP) else { return };
            let frame = settings_frame();
            match frame {
                Some(_) => {
                    missing = 0;
                    let pos = tip_position(frame, &app);
                    if pos != last {
                        last = pos;
                        let _ = win.set_position(LogicalPosition::new(pos.0, pos.1));
                    }
                    if !seen {
                        seen = true;
                        let _ = win.show();
                    }
                }
                None => {
                    missing += 1;
                    // System Settings closed (or never opened): after 1.5 s without it, stop.
                    if (seen && missing > 15) || (!seen && missing > 60) {
                        if !seen {
                            let _ = win.show();
                        } else {
                            hide_tip(&app);
                        }
                        return;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });
}

/// Where the helper goes: over the bottom of System Settings, or bottom-center of the main display.
fn tip_position(settings: Option<(f64, f64, f64, f64)>, app: &AppHandle) -> (f64, f64) {
    if let Some((x, y, w, h)) = settings {
        return ((x + (w - TIP_W) / 2.0).round(), (y + h - TIP_H - 14.0).round());
    }
    let (sw, sh) = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| (m.size().width as f64 / m.scale_factor(), m.size().height as f64 / m.scale_factor()))
        .unwrap_or((1440.0, 900.0));
    (((sw - TIP_W) / 2.0).round(), (sh - TIP_H - 120.0).round())
}

/// The frontmost System Settings window, in points from the top-left of the main display.
/// Window bounds don't need Screen Recording permission; window titles would.
#[cfg(target_os = "macos")]
fn settings_frame() -> Option<(f64, f64, f64, f64)> {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;
    use core_graphics::geometry::CGRect;
    use core_graphics::window::{copy_window_info, kCGNullWindowID, kCGWindowListExcludeDesktopElements, kCGWindowListOptionOnScreenOnly};
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;

    let pids: Vec<i64> = NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str("com.apple.systempreferences"))
        .iter()
        .map(|a| a.processIdentifier() as i64)
        .collect();
    if pids.is_empty() {
        return None;
    }
    let list = copy_window_info(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID)?;
    let num = |d: &CFDictionary<CFString, CFType>, k: &'static str| d.find(CFString::from_static_string(k)).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_i64());
    // Front to back: the first normal window of System Settings is the one the user sees.
    for item in list.iter() {
        // SAFETY: every entry of the window list is a CFDictionary; get-rule retains it for this scope.
        let d: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(*item as CFDictionaryRef) };
        if num(&d, "kCGWindowLayer") != Some(0) || !num(&d, "kCGWindowOwnerPID").is_some_and(|p| pids.contains(&p)) {
            continue;
        }
        let Some(bounds) = d.find(CFString::from_static_string("kCGWindowBounds")).and_then(|v| v.downcast::<CFDictionary>()) else { continue };
        let Some(r) = CGRect::from_dict_representation(&bounds) else { continue };
        if r.size.width < 300.0 || r.size.height < 200.0 {
            continue;
        }
        return Some((r.origin.x, r.origin.y, r.size.width, r.size.height));
    }
    None
}

#[cfg(not(target_os = "macos"))]
fn settings_frame() -> Option<(f64, f64, f64, f64)> {
    None
}

/// Start dragging Lumos.app out of the helper, so it can be dropped on the permission list.
#[tauri::command]
pub fn start_app_drag(app: AppHandle) -> Result<(), String> {
    let win = app.get_webview_window(TIP).ok_or("no drag helper")?;
    let target = bundle_or_exe().ok_or("Lumos can't find itself.")?;
    let w2 = win.clone();
    win.run_on_main_thread(move || {
        let icon = include_bytes!("../icons/drag.png").to_vec();
        if let Err(e) = drag::start_drag(&w2, drag::DragItem::Files(vec![target]), drag::Image::Raw(icon), |_, _| {}, drag::Options::default()) {
            tracing::warn!("could not start dragging Lumos: {e}");
        }
    })
    .map_err(|e| e.to_string())
}
