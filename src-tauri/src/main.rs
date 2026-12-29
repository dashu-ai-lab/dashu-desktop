#[cfg(not(all(target_os = "macos", feature = "managed-login-ui", not(feature = "offline-trial"))))]
mod harness;
#[cfg(not(feature = "offline-trial"))]
#[allow(dead_code)] // Wired only when the native managed login controller is available.
mod identity_callback;
#[cfg(not(feature = "offline-trial"))]
#[allow(dead_code)] // Requires a provisioned managed profile and native identity adapter.
mod managed_login;
// Not an IPC command. Native managed identity must own the binding first.
#[cfg(all(target_os = "macos", feature = "task-recovery-native", not(feature = "offline-trial")))]
#[allow(dead_code)]
mod task_recovery;

// Open only the deployment-configured Dify Studio URL. No renderer-supplied
// command, arbitrary navigation, token or workspace credential is forwarded.
#[cfg(not(all(target_os = "macos", feature = "managed-login-ui", not(feature = "offline-trial"))))]
#[tauri::command]
fn open_dify_studio(url: String) -> Result<(), String> {
    if cfg!(feature = "offline-trial") { return Err("离线试用版未启用外部编排入口。".into()); }
    let configured = std::env::var("CONTROL_DIFY_STUDIO_URL")
        .map_err(|_| "桌面端未配置 CONTROL_DIFY_STUDIO_URL。".to_string())?;
    if configured.trim() != url { return Err("编排入口与桌面启动配置不一致。".into()); }
    let parsed = tauri::Url::parse(&url).map_err(|_| "编排地址无效。".to_string())?;
    let loopback = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "::1"));
    if !(parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback))
        || parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some()
        || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("编排地址必须为 HTTPS 或本机 HTTP，且不包含凭据。".into());
    }
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let mut command = std::process::Command::new("/usr/bin/xdg-open");
    #[cfg(target_os = "windows")]
    let mut command = std::process::Command::new("explorer.exe");
    let mut child = command.arg(parsed.as_str()).spawn().map_err(|_| "无法打开系统浏览器。".to_string())?;
    std::thread::spawn(move || { let _ = child.wait(); });
    Ok(())
}

#[cfg(all(feature = "managed-login-ui", not(feature = "offline-trial"), not(target_os = "macos")))]
compile_error!("managed-login-ui currently requires macOS");

#[cfg(all(target_os = "macos", feature = "managed-login-ui", not(feature = "offline-trial")))]
fn main() {
    use managed_login::{ipc, session::ManagedSessionController};
    tauri::Builder::default()
        .manage(std::sync::Arc::new(ManagedSessionController::default()))
        .invoke_handler(tauri::generate_handler![
            ipc::managed_status,
            ipc::managed_refresh_permissions,
            ipc::managed_login_methods,
            ipc::managed_connect,
            ipc::managed_connect_password,
            ipc::managed_cancel,
            ipc::managed_read_tasks,
            ipc::managed_read_resources,
            ipc::managed_workflow_definition,
            ipc::managed_disconnect
        ])
        .run(tauri::generate_context!())
        .expect("managed desktop application failed to start");
}

#[cfg(not(all(target_os = "macos", feature = "managed-login-ui", not(feature = "offline-trial"))))]
fn main() {
    tauri::Builder::default()
        .manage(harness::ChatState::default())
        .invoke_handler(tauri::generate_handler![harness::harness_status, harness::harness_demo, harness::harness_chat, harness::harness_chat_stop, harness::harness_history_load, harness::harness_history_save, open_dify_studio])
        .run(tauri::generate_context!())
        .expect("desktop application failed to start");
}
