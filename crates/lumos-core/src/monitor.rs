//! Mic check before recording: `audio.monitor` reads the mic and sends `audio.level` events
//! without recording. It is a lease the caller renews: a closed toolbar never leaves the mic on.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use lumos_capture::MicMonitor;
use lumos_model::api::{MonitorParams, MonitorResult};
use lumos_model::recorder::RecorderState;
use lumos_model::{ToolError, ToolResult, events};
use serde_json::json;

use crate::engine::Inner;

/// The monitor stops this long after the last `audio.monitor { on: true }`.
const LEASE: Duration = Duration::from_secs(6);
const TICK: Duration = Duration::from_millis(100);

static GENERATION: AtomicU64 = AtomicU64::new(0);

pub(crate) struct Monitor {
    mon: Box<dyn MicMonitor>,
    device: Option<String>,
    expires: Instant,
    generation: u64,
}

impl Inner {
    pub(crate) async fn monitor(self: &Arc<Self>, p: MonitorParams) -> ToolResult<MonitorResult> {
        let mut m = self.monitor.lock().await;
        if !p.on {
            if let Some(old) = m.take() {
                old.mon.stop().await;
            }
            return Ok(MonitorResult { monitoring: false });
        }
        if !matches!(self.recorder.lock().await.state, RecorderState::Idle | RecorderState::Failed) {
            return Err(ToolError::invalid_state("a recording is in progress; its levels come with it"));
        }
        if let Some(cur) = m.as_mut()
            && cur.device == p.device_id
        {
            cur.expires = Instant::now() + LEASE;
            return Ok(MonitorResult { monitoring: true });
        }
        if let Some(old) = m.take() {
            old.mon.stop().await;
        }
        let mon = self.backend.monitor_mic(p.device_id.clone()).await?;
        let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
        *m = Some(Monitor { mon, device: p.device_id, expires: Instant::now() + LEASE, generation });
        drop(m);
        self.spawn_monitor_ticker(generation);
        Ok(MonitorResult { monitoring: true })
    }

    /// Recording takes over the mic.
    pub(crate) async fn stop_monitor(&self) {
        if let Some(old) = self.monitor.lock().await.take() {
            old.mon.stop().await;
        }
    }

    fn spawn_monitor_ticker(self: &Arc<Self>, generation: u64) {
        let me = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(TICK);
            loop {
                interval.tick().await;
                let mut m = me.monitor.lock().await;
                let Some(cur) = m.as_mut().filter(|c| c.generation == generation) else { break };
                if Instant::now() > cur.expires {
                    if let Some(old) = m.take() {
                        old.mon.stop().await;
                    }
                    break;
                }
                let levels = cur.mon.take_levels();
                if !levels.is_empty() {
                    let mic: Vec<f64> = levels.iter().map(|&v| (v as f64 * 1000.0).round() / 1000.0).collect();
                    me.emit(events::AUDIO_LEVEL, json!({ "mic": mic }));
                }
            }
        });
    }
}
