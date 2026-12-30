#[cfg(not(all(target_os = "macos", feature = "managed-login-ui", not(feature = "offline-trial"))))]
mod harness;
#[cfg(not(feature = "offline-trial"))]
#[allow(dead_code)] // Wired only when the native managed login controller is available.
mod identity_callback;
#[cfg(not(feature = "offline-trial"))]
#[allow(dead_code)] // Requires a provisioned managed profile and native identity adapter.
mod managed_login;
// Native managed identity owns the verified binding for narrow recovery IPC.
#[cfg(all(target_os = "macos", feature = "task-recovery-native", not(feature = "offline-trial")))]
mod task_recovery;
#[cfg(all(target_os = "macos", feature = "sandbox-macos", not(feature = "offline-trial")))]
mod sandbox_macos;

#[cfg(all(feature = "managed-login-ui", not(feature = "offline-trial"), not(target_os = "macos")))]
compile_error!("managed-login-ui currently requires macOS");

#[cfg(all(target_os = "macos", feature = "managed-login-ui", not(feature = "offline-trial")))]
fn main() {
    use managed_login::{ipc, session::ManagedSessionController};
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .manage(std::sync::Arc::new(ManagedSessionController::default()));
    #[cfg(feature = "sandbox-macos")]
    {
        builder = builder.manage(std::sync::Arc::new(sandbox_macos::SandboxSupervisor::default()));
    }
    builder
        .invoke_handler(tauri::generate_handler![
            ipc::managed_status,
            ipc::managed_refresh_permissions,
            ipc::managed_login_methods,
            ipc::managed_connect,
            ipc::managed_connect_password,
            ipc::managed_cancel,
            ipc::managed_read_tasks,
            ipc::managed_read_usage,
            ipc::managed_read_resources,
            ipc::managed_workflow_definition,
            ipc::managed_disconnect,
            #[cfg(feature = "task-recovery-native")]
            ipc::task_recovery_reserve,
            #[cfg(feature = "task-recovery-native")]
            ipc::task_recovery_read,
            #[cfg(feature = "task-recovery-native")]
            ipc::task_recovery_remove,
            #[cfg(feature = "sandbox-macos")]
            ipc::sandbox_ensure,
            #[cfg(feature = "sandbox-macos")]
            ipc::sandbox_inspect,
            #[cfg(feature = "sandbox-macos")]
            ipc::sandbox_ready,
            #[cfg(feature = "sandbox-macos")]
            ipc::sandbox_attach,
            #[cfg(feature = "sandbox-macos")]
            ipc::sandbox_stop,
            #[cfg(feature = "sandbox-macos")]
            ipc::sandbox_reclaim
        ])
        .run(tauri::generate_context!())
        .expect("managed desktop application failed to start");
}

#[cfg(not(all(target_os = "macos", feature = "managed-login-ui", not(feature = "offline-trial"))))]
fn main() {
    tauri::Builder::default()
        .manage(harness::ChatState::default())
        .invoke_handler(tauri::generate_handler![harness::harness_status, harness::harness_demo, harness::harness_chat, harness::harness_chat_stop, harness::harness_history_load, harness::harness_history_save])
        .run(tauri::generate_context!())
        .expect("desktop application failed to start");
}
