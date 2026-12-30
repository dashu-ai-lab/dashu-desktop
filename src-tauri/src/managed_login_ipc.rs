//! Narrow managed IPC. Never expose an access/refresh token or arbitrary HTTPS.
use super::{
    session::{IdentitySnapshot, ManagedSessionController, SessionError},
    *,
};
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{State, WebviewWindow};

fn admit(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("当前窗口不能管理企业登录。".into());
    }
    Ok(())
}

fn trusted_login_page(url: &Url, dev: bool) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && ((url.scheme() == "tauri"
            && url.host_str() == Some("localhost")
            && url.port().is_none())
            || (dev
                && url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(1420)))
}

fn admit_login_page(window: &WebviewWindow) -> Result<(), String> {
    admit(window)?;
    if !window
        .url()
        .is_ok_and(|url| trusted_login_page(&url, cfg!(debug_assertions)))
    {
        return Err("当前页面不能提交受管登录。".into());
    }
    Ok(())
}

fn public_error(error: SessionError) -> String {
    match error {
        SessionError::Busy => "正在处理登录，请先等待或取消。",
        SessionError::Stale => "登录状态已变化，请重新检查。",
        SessionError::Unconfigured | SessionError::Login(LoginError::InvalidProfile) => {
            "尚未配置有效的受管登录。"
        }
        SessionError::Login(LoginError::Canceled) => "本次登录已取消。",
        SessionError::Login(LoginError::Expired) => "登录已过期，请重新登录。",
        SessionError::Login(LoginError::DeviceProofUnavailable) => "系统设备证明不可用。",
        SessionError::Login(LoginError::BrowserUnavailable) => "无法打开系统默认浏览器。",
        SessionError::Login(LoginError::ControlIdentityMismatch) => "企业身份与受管环境不匹配。",
        _ => "受管登录暂不可用，请联系管理员。",
    }
    .into()
}
fn identity_value(identity: IdentitySnapshot) -> Value {
    json!({"generation":identity.generation.to_string(), "employee":identity.employee,
        "tenant":identity.tenant, "environment":identity.environment, "profile":identity.profile,
        "expiresAtMs": identity.expires_at.duration_since(SystemTime::UNIX_EPOCH).ok().and_then(|d| u64::try_from(d.as_millis()).ok()),
        "displayName": identity.display_name, "policyRevision": identity.policy_revision,
        "capabilityCount": identity.capability_count,
        "adminNavigation": identity.admin_navigation, "permissionIssue": identity.permission_issue})
}
fn id(value: &str) -> Result<u64, String> {
    value
        .parse::<u64>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == value)
        .ok_or_else(|| "登录编号无效。".into())
}
// A Tokio blocking-pool task still has a runtime context. The login adapter owns
// its own runtime and must be created/dropped on an independent OS thread.
async fn worker<T: Send + 'static>(
    run: impl FnOnce() -> Result<T, SessionError> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("managed-identity".into())
        .spawn(move || {
            let _ = tx.send(run());
        })
        .map_err(|_| "无法启动原生登录线程。".to_string())?;
    rx.await
        .map_err(|_| "原生登录线程异常结束。".to_string())?
        .map_err(public_error)
}

#[tauri::command]
pub(crate) fn managed_status(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
) -> Result<Value, String> {
    admit(&window)?;
    let availability = match ManagedProfile::embedded() {
        Ok(Some(_)) => "configured",
        Ok(None) => "unconfigured",
        Err(_) => "invalid",
    };
    let snapshot = state.snapshot().map_err(public_error)?;
    Ok(
        json!({"availability":availability,"active":snapshot.active.map(identity_value),
        "pendingAttempt":snapshot.pending_attempt.map(|v|v.to_string()),"canceling": snapshot.canceling}),
    )
}
#[tauri::command]
pub(crate) async fn managed_refresh_permissions(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    let generation = id(&generation)?;
    let state = Arc::clone(state.inner());
    worker(move || state.refresh_permissions(generation).map(identity_value)).await
}

#[tauri::command]
pub(crate) async fn managed_connect(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
) -> Result<(), String> {
    admit(&window)?;
    let state = Arc::clone(state.inner());
    worker(move || state.connect().map(|_| ())).await
}
#[tauri::command]
pub(crate) async fn managed_login_methods(window: WebviewWindow) -> Result<Value, String> {
    admit_login_page(&window)?;
    worker(|| {
        let profile = ManagedProfile::embedded()
            .map_err(SessionError::Login)?
            .ok_or(SessionError::Unconfigured)?;
        let methods = https::login_methods(&profile).map_err(SessionError::Login)?;
        Ok(json!({"password": methods.password, "browser": methods.browser}))
    })
    .await
}

#[tauri::command]
pub(crate) async fn managed_connect_password(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    account: String,
    password: String,
) -> Result<(), String> {
    let password = zeroize::Zeroizing::new(password);
    admit_login_page(&window)?;
    let state = Arc::clone(state.inner());
    worker(move || state.connect_password(&account, password).map(|_| ())).await
}

#[tauri::command]
pub(crate) fn managed_cancel(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    attempt: String,
) -> Result<(), String> {
    admit(&window)?;
    state.cancel(id(&attempt)?).map_err(public_error)
}
#[tauri::command]
pub(crate) async fn managed_disconnect(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
) -> Result<(), String> {
    admit(&window)?;
    let generation = id(&generation)?;
    let state = Arc::clone(state.inner());
    worker(move || state.disconnect(generation)).await
}

#[tauri::command]
pub(crate) async fn managed_workflow_definition(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
    operation: super::https::WorkflowOperation,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    let generation = id(&generation)?;
    let state = Arc::clone(state.inner());
    let result = worker(move || state.workflow_definition(generation, operation)).await?;
    admit_login_page(&window)?;
    result.ok_or_else(|| "workflowDefinitionUnavailable".to_string())
}

#[tauri::command]
pub(crate) async fn managed_read_resources(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
    request: super::https::ResourceRead,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    let generation = id(&generation)?;
    let state = Arc::clone(state.inner());
    let page = worker(move || state.read_resources(generation, request)).await?;
    admit_login_page(&window)?;
    Ok(page)
}

#[tauri::command]
pub(crate) async fn managed_read_tasks(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
    cursor: Option<String>,
    task_id: Option<String>,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    let generation = id(&generation)?;
    let state = Arc::clone(state.inner());
    let page = worker(move || state.read_tasks(generation, cursor, task_id)).await?;
    admit_login_page(&window)?;
    Ok(page)
}

#[tauri::command]
pub(crate) async fn managed_read_usage(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
    query: super::https::UsageRead,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    let generation = id(&generation)?;
    let state = Arc::clone(state.inner());
    let page = worker(move || state.read_usage(generation, query)).await?;
    admit_login_page(&window)?;
    Ok(page)
}

// macOS OS 级沙箱窄 IPC：会话代次与策略由原生宿主核验，页面不能传入命令或绕过开关。
#[cfg(feature = "sandbox-macos")]
fn fixed_bridge_file(name: &str, relative: &str) -> Result<std::path::PathBuf, String> {
    let from_env = std::env::var_os(name)
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file());
    let candidate = from_env.or_else(|| {
        #[cfg(debug_assertions)]
        {
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .map(|root| root.join(relative))
                .filter(|p| p.is_file())
        }
        #[cfg(not(debug_assertions))]
        {
            let _ = relative;
            None
        }
    });
    let canonical = std::fs::canonicalize(candidate.ok_or_else(|| {
        "固定版本 Node 桥接不可用，拒绝启动沙箱执行。".to_string()
    })?)
    .map_err(|_| "固定版本 Node 桥接路径无法规范化。".to_string())?;
    Ok(canonical)
}

#[cfg(feature = "sandbox-macos")]
fn sandbox_command() -> Result<(std::path::PathBuf, Vec<std::path::PathBuf>, Vec<String>), String> {
    let node = fixed_bridge_file("ENTERPRISE_DESKTOP_NODE", ".toolchain/harness/node_modules/.bin/node")?;
    let bridge = fixed_bridge_file("ENTERPRISE_DESKTOP_BRIDGE", "runtime/harness.mjs")?;
    let mut runtime_read = vec![];
    for path in [&node, &bridge] {
        if let Some(parent) = path.parent() {
            runtime_read.push(parent.to_path_buf());
        }
    }
    // 固定桥脚本以 --check 启动，不注入任何凭据变量；模型请求必须经宿主代理（6.3 待接线）。
    let command = vec![
        node.to_string_lossy().into_owned(),
        bridge.to_string_lossy().into_owned(),
        "--check".into(),
    ];
    Ok((node, runtime_read, command))
}

#[cfg(feature = "sandbox-macos")]
fn active_generation(state: &Arc<ManagedSessionController>, generation: &str) -> Result<(), String> {
    let snapshot = state.snapshot().map_err(public_error)?;
    if snapshot.active.is_none_or(|identity| identity.generation.to_string() != generation) {
        return Err("沙箱仅可在当前已核验会话代次内启动。".into());
    }
    Ok(())
}

#[cfg(feature = "sandbox-macos")]
#[tauri::command]
pub(crate) fn sandbox_ensure(
    window: WebviewWindow,
    sandbox: State<'_, Arc<crate::sandbox_macos::SandboxSupervisor>>,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    sandbox.ensure().map_err(|e| e.message())
}

#[cfg(feature = "sandbox-macos")]
#[tauri::command]
pub(crate) fn sandbox_inspect(
    window: WebviewWindow,
    sandbox: State<'_, Arc<crate::sandbox_macos::SandboxSupervisor>>,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    sandbox.inspect().map_err(|e| e.message())
}

#[cfg(feature = "sandbox-macos")]
#[tauri::command]
pub(crate) fn sandbox_ready(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    sandbox: State<'_, Arc<crate::sandbox_macos::SandboxSupervisor>>,
    generation: String,
    workspace: String,
    policy_digest: String,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    active_generation(state.inner(), &generation)?;
    sandbox
        .ready(&generation, std::path::Path::new(&workspace), &policy_digest)
        .map_err(|e| e.message())
}

#[cfg(feature = "sandbox-macos")]
#[tauri::command]
pub(crate) fn sandbox_attach(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    sandbox: State<'_, Arc<crate::sandbox_macos::SandboxSupervisor>>,
    generation: String,
    workspace: String,
    write_allowed: bool,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    active_generation(state.inner(), &generation)?;
    let (node_binary, runtime_read, command) = sandbox_command()?;
    sandbox
        .attach(
            &generation,
            std::path::Path::new(&workspace),
            write_allowed,
            None,
            Some(node_binary),
            runtime_read,
            command,
        )
        .map_err(|e| e.message())
}

#[cfg(feature = "sandbox-macos")]
#[tauri::command]
pub(crate) fn sandbox_stop(
    window: WebviewWindow,
    sandbox: State<'_, Arc<crate::sandbox_macos::SandboxSupervisor>>,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    sandbox.stop().map_err(|e| e.message())
}

#[cfg(feature = "sandbox-macos")]
#[tauri::command]
pub(crate) fn sandbox_reclaim(
    window: WebviewWindow,
    sandbox: State<'_, Arc<crate::sandbox_macos::SandboxSupervisor>>,
) -> Result<Value, String> {
    admit_login_page(&window)?;
    sandbox.reclaim().map_err(|e| e.message())
}

// 受控恢复记录窄 IPC：绑定只从原生会话代次推导，渲染层不能自报租户/员工或原始路径。
#[cfg(feature = "task-recovery-native")]
use crate::task_recovery;

#[cfg(feature = "task-recovery-native")]
fn with_recovery_store<T>(
    state: &Arc<ManagedSessionController>,
    generation: &str,
    run: impl FnOnce(&task_recovery::Binding<'_>, &task_recovery::KeychainRecoveryStore) -> Result<T, String>,
) -> Result<T, String> {
    let snapshot = state.snapshot().map_err(public_error)?;
    let active = snapshot
        .active
        .filter(|identity| identity.generation.to_string() == generation)
        .ok_or_else(|| "恢复记录仅可在当前已核验会话代次内访问。".to_string())?;
    let dir = task_recovery::private_dir().map_err(|_| "本机受保护恢复目录不可用。".to_string())?;
    let store = task_recovery::KeychainRecoveryStore::new(&dir)
        .map_err(|_| "本机受保护恢复存储不可用。".to_string())?;
    let binding = task_recovery::Binding {
        tenant: &active.tenant,
        environment: &active.environment,
        employee: &active.employee,
        profile: &active.profile,
    };
    run(&binding, &store)
}

#[cfg(feature = "task-recovery-native")]
#[tauri::command]
pub(crate) fn task_recovery_reserve(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
    record_json: String,
) -> Result<bool, String> {
    admit(&window)?;
    with_recovery_store(state.inner(), &generation, |binding, store| {
        store
            .reserve(binding, &record_json)
            .map_err(|_| "无法保存待核对恢复记录。".to_string())
    })
}

#[cfg(feature = "task-recovery-native")]
#[tauri::command]
pub(crate) fn task_recovery_read(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
) -> Result<Option<String>, String> {
    admit(&window)?;
    with_recovery_store(state.inner(), &generation, |binding, store| {
        store
            .read(binding)
            .map_err(|_| "无法读取待核对恢复记录。".to_string())
    })
}

#[cfg(feature = "task-recovery-native")]
#[tauri::command]
pub(crate) fn task_recovery_remove(
    window: WebviewWindow,
    state: State<'_, Arc<ManagedSessionController>>,
    generation: String,
    key: String,
) -> Result<(), String> {
    admit(&window)?;
    with_recovery_store(state.inner(), &generation, |binding, store| {
        store
            .remove(binding, &key)
            .map_err(|_| "无法核对并移除恢复记录。".to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credential_commands_accept_only_the_bundled_page_or_exact_dev_origin() {
        let trusted = |value: &str, dev| trusted_login_page(&Url::parse(value).unwrap(), dev);
        assert!(trusted("tauri://localhost/", false));
        assert!(trusted("http://127.0.0.1:1420/", true));
        assert!(!trusted("http://127.0.0.1:1420/", false));
        for url in [
            "http://127.0.0.1:1421/",
            "http://user@127.0.0.1:1420/",
            "tauri://localhost:9999/",
            "https://localhost/",
            "tauri://other/",
        ] {
            assert!(!trusted(url, true));
        }
    }
    #[test]
    fn snapshot_exposes_only_display_fields_and_ids_are_lossless() {
        let value = identity_value(IdentitySnapshot {
            generation: u64::MAX,
            employee: "a".into(),
            tenant: "b".into(),
            environment: "pilot".into(),
            profile: "p".into(),
            expires_at: SystemTime::UNIX_EPOCH + Duration::from_secs(60),
            display_name: Some("员工甲".into()),
            policy_revision: Some("rev-1".into()),
            capability_count: Some(0),
            admin_navigation: false,
            permission_issue: None,
        });
        assert_eq!(value.as_object().unwrap().len(), 11);
        assert_eq!(value["permissionIssue"], Value::Null);
        assert_eq!(value["adminNavigation"], false);
        assert_eq!(value["policyRevision"], "rev-1");
        assert_eq!(value["capabilityCount"], 0);
        assert_eq!(id(value["generation"].as_str().unwrap()).unwrap(), u64::MAX);
        assert_eq!(value["expiresAtMs"], 60000);
        for bad in ["0", "01", "-1", "+1", " 1", "18446744073709551616"] {
            assert!(id(bad).is_err());
        }
    }
    #[test]
    fn worker_runs_without_inherited_tokio_context() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        assert!(runtime
            .block_on(worker(
                || Ok(tokio::runtime::Handle::try_current().is_err())
            ))
            .unwrap());
        assert!(runtime
            .block_on(worker(|| -> Result<(), SessionError> {
                Err(SessionError::Busy)
            }))
            .is_err());
    }
}
