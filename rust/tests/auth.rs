use axum::{extract::Request, http::StatusCode, routing::get, Router};
use pocket_serve_manager::{
    api_client::Auth,
    server::{serve_app, AppState},
};
use tokio::net::TcpListener;

#[tokio::test]
async fn control_routes_require_the_configured_manager_token() {
    assert!(AppState::new(4096, vec![], Auth::from_env(), "  ".into()).is_err());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/health", listener.local_addr().unwrap());
    let state = AppState::new(4096, vec![], Auth::from_env(), "private-key".into()).unwrap();
    let server = tokio::spawn(async { axum::serve(listener, serve_app(state)).await.unwrap() });
    let client = reqwest::Client::new();

    assert_eq!(client.get(&url).send().await.unwrap().status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        client.get(&url).bearer_auth("wrong").send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client.get(&url).bearer_auth("private-key").send().await.unwrap().status(),
        StatusCode::OK
    );
    server.abort();
}

#[tokio::test]
async fn authentication_failure_leaves_existing_process_alone() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let upstream = Router::new().route("/api/info", get(|_: Request| async { StatusCode::UNAUTHORIZED }));
    let server = tokio::spawn(async { axum::serve(listener, upstream).await.unwrap() });
    let state = AppState::new(port, vec![], Auth::from_env(), "private-key".into()).unwrap();

    let error = state.manager.ensure_running().await.unwrap_err();
    assert!(error.to_string().contains("rejected credentials"));
    assert!(!server.is_finished());
    server.abort();
}
