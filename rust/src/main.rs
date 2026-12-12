use pocket_serve_manager::api_client::Auth;
use pocket_serve_manager::server::{serve_app, AppState};
use tracing::info;
use tracing_subscriber::{fmt, EnvFilter};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    fmt().with_env_filter(EnvFilter::from_default_env()).init();

    let opencode_port = parse_port("POCKET_OPENCODE_PORT", 4096)?;
    let manager_port = parse_port("POCKET_MANAGER_PORT", 4097)?;
    let token = std::env::var("POCKET_MANAGER_TOKEN")
        .map_err(|_| anyhow::anyhow!("Set POCKET_MANAGER_TOKEN before launching the manager"))?;

    let state = AppState::new(opencode_port, serve_binary(), Auth::from_env(), token)?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", manager_port)).await?;
    state.manager.ensure_running().await?;
    let manager = state.manager.clone();
    info!("manager HTTP server listening on 127.0.0.1:{}", manager_port);

    axum::serve(listener, serve_app(state))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    manager.stop().await?;
    Ok(())
}

fn parse_port(name: &str, default: u16) -> anyhow::Result<u16> {
    match std::env::var(name) {
        Ok(value) => Ok(value.parse()?),
        Err(std::env::VarError::NotPresent) => Ok(default),
        Err(error) => Err(error.into()),
    }
}

fn serve_binary() -> Vec<String> {
    if let Some(command) = std::env::var("POCKET_SERVE_BINARY").ok() {
        return command.split_whitespace().map(str::to_owned).collect();
    }
    let desktop = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .map(|path| path.join("ai.opencode.desktop/cli/2.2.1-x64/opencode-cli.exe"))
        .filter(|path| path.is_file());
    let executable = std::env::var("POCKET_OPENCODE_BINARY")
        .ok()
        .or_else(|| desktop.map(|path| path.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "opencode".into());
    vec![executable, "serve".into()]
}
