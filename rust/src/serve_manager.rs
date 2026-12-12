use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Child;
use tokio::sync::Mutex;
use tokio::time::sleep;
use tracing::info;

use crate::api_client::ApiClient;

/// Manages the lifecycle of an `opencode serve` process.
///
/// Responsibilities:
/// - Spawn `opencode serve` on a configured port
/// - Health-check via the V2 `GET /api/info` endpoint
/// - Manage only the child process this manager launches
#[derive(Clone)]
pub struct ServeManager {
    port: u16,
    serve_binary: Vec<String>,
    api: ApiClient,
    /// Child process handle for the serve we spawned (if any)
    child: Arc<Mutex<Option<Child>>>,
}

impl ServeManager {
    pub fn new(port: u16, serve_binary: Vec<String>, api: ApiClient) -> Self {
        Self {
            port,
            serve_binary,
            api,
            child: Arc::new(Mutex::new(None)),
        }
    }

    pub async fn ensure_running(&self) -> anyhow::Result<()> {
        match self.api.health().await {
            HealthState::Ok => return Ok(()),
            HealthState::Auth => anyhow::bail!("OpenCode on port {} rejected credentials. Check OPENCODE_PASSWORD.", self.port),
            HealthState::Down => {}
        }

        let mut guard = self.child.lock().await;
        // Recheck after taking the lock, in case another request started it.
        match self.api.health().await {
            HealthState::Ok => return Ok(()),
            HealthState::Auth => anyhow::bail!("OpenCode on port {} rejected credentials.", self.port),
            HealthState::Down => {}
        }
        let mut child = self.spawn_serve()?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
        while tokio::time::Instant::now() < deadline {
            sleep(Duration::from_millis(500)).await;
            if let Some(status) = child.try_wait()? {
                anyhow::bail!("OpenCode exited during startup: {}", status);
            }
            match self.api.health().await {
                HealthState::Ok => {
                    *guard = Some(child);
                    return Ok(());
                }
                HealthState::Auth => anyhow::bail!("OpenCode on port {} rejected credentials.", self.port),
                HealthState::Down => {}
            }
        }
        anyhow::bail!("OpenCode did not start on port {} within 120 seconds.", self.port)
    }

    /// Spawn a fresh `opencode serve` process.
    fn spawn_serve(&self) -> anyhow::Result<Child> {
        let (executable, args) = self.serve_binary.split_first().ok_or_else(|| anyhow::anyhow!("OpenCode executable is required"))?;
        let mut cmd = tokio::process::Command::new(executable);
        cmd.args(args).kill_on_drop(true);
        cmd.arg("--port")
            .arg(self.port.to_string())
            .arg("--hostname")
            .arg("127.0.0.1")
            .arg("--log-level")
            .arg("WARN")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .stdin(std::process::Stdio::null());

        info!("spawning opencode serve: {:?}", cmd);
        Ok(cmd.spawn()?)
    }

    /// Kill the managed child process if any.
    pub async fn stop(&self) -> anyhow::Result<()> {
        let mut guard = self.child.lock().await;
        if let Some(mut child) = guard.take() {
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
        Ok(())
    }

}

#[derive(Debug, Clone, PartialEq)]
pub enum HealthState {
    Ok,
    Auth,
    Down,
}

/// In-flight prompt sessions tracked by the manager.
/// Maps session ID -> (opencode session ID, last activity timestamp)
#[derive(Default)]
pub struct SessionMap {
    inner: Mutex<HashMap<String, SessionInfo>>,
}

#[derive(Debug, Clone)]
pub struct SessionInfo {
    pub opencode_session_id: String,
    pub last_activity: std::time::SystemTime,
}

impl SessionMap {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&self, session_id: String, opencode_session_id: String) {
        self.inner.try_lock().unwrap().insert(
            session_id,
            SessionInfo {
                opencode_session_id,
                last_activity: std::time::SystemTime::now(),
            },
        );
    }

    pub fn get(&self, session_id: &str) -> Option<String> {
        self.inner.try_lock().unwrap().get(session_id).map(|s| s.opencode_session_id.clone())
    }

    pub fn remove(&self, session_id: &str) {
        self.inner.try_lock().unwrap().remove(session_id);
    }
}
