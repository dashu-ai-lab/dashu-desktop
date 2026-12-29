use serde_json::Value;
use std::{
    env,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{ChildStdin, Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
};
use tauri::{ipc::Channel, AppHandle, State};
#[cfg(debug_assertions)]
use tauri::Manager;

#[derive(Default)]
pub struct ChatState(Mutex<ChatRuntime>);

#[derive(Default)]
struct ChatRuntime {
    home: Option<tempfile::TempDir>,
    #[cfg(debug_assertions)]
    history: Option<(PathBuf, std::fs::File)>,
    active: Option<(String, Option<ChildStdin>)>,
}

#[cfg(debug_assertions)]
const MAX_HISTORY_BYTES: usize = 8 * 1024 * 1024;

#[cfg(debug_assertions)]
fn history_root<'a>(runtime: &'a mut ChatRuntime, app: &AppHandle) -> Result<&'a Path, String> {
    use std::fs::{self, DirBuilder, OpenOptions};
    if runtime.history.is_none() {
        let root = app.path().app_local_data_dir().map_err(|_| "无法定位本机应用数据目录。")?
            .join("local-dev-chat-v1");
        let mut builder = DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&root).map_err(|_| "无法创建本机会话目录。")?;
        let meta = fs::symlink_metadata(&root).map_err(|_| "无法检查本机会话目录。")?;
        if !meta.is_dir() { return Err("本机会话目录无效。".into()); }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 { return Err("本机会话目录权限不安全。".into()); }
        }
        let mut lock_options = OpenOptions::new();
        lock_options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            lock_options.mode(0o600);
        }
        let lock = lock_options.open(root.join("instance.lock")).map_err(|_| "无法打开会话目录锁。")?;
        lock.try_lock().map_err(|_| "本机会话目录已被占用，请关闭其他客户端实例后重试。")?;
        runtime.history = Some((root, lock));
    }
    runtime.history.as_ref().map(|(root, _)| root.as_path()).ok_or_else(|| "本机会话目录不可用。".into())
}

fn enterprise_mode() -> bool { env::var_os("ENTERPRISE_CONTROL_URL").is_some() || env::var_os("ENTERPRISE_CONTROL_TOKEN").is_some() }
impl ChatRuntime {
    fn session_home(&mut self, app: &AppHandle) -> Result<&Path, String> {
        #[cfg(debug_assertions)]
        if !enterprise_mode() { return history_root(self, app); }
        let _ = app;
        if self.home.is_none() {
            self.home = Some(tempfile::Builder::new().prefix("enterprise-harness-chat-").tempdir()
                .map_err(|_| "无法初始化对话工作目录。")?);
        }
        self.home.as_ref().map(tempfile::TempDir::path).ok_or_else(|| "对话工作目录不可用。".into())
    }
}

#[tauri::command]
pub fn harness_history_load(app: AppHandle, state: State<'_, ChatState>) -> Result<Value, String> {
    if enterprise_mode() { return Ok(Value::Null); }
    #[cfg(debug_assertions)]
    {
        use std::{fs::File, io::Read};
        let mut runtime = state.0.lock().map_err(|_| "无法访问对话运行状态。")?;
        let path = history_root(&mut runtime, &app)?.join("history.json");
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(serde_json::json!({"version":1,"conversations":[]})),
            Err(_) => return Err("无法读取本机会话记录。".into()),
        };
        let mut bytes = Vec::new();
        file.take((MAX_HISTORY_BYTES + 1) as u64).read_to_end(&mut bytes).map_err(|_| "无法读取本机会话记录。")?;
        if bytes.len() > MAX_HISTORY_BYTES { return Err("本机会话记录超过大小限制。".into()); }
        serde_json::from_slice(&bytes).map_err(|_| "本机会话记录损坏，未覆盖原文件。".into())
    }
    #[cfg(not(debug_assertions))]
    { let _ = (app, state); Ok(Value::Null) }
}

#[tauri::command]
pub fn harness_history_save(app: AppHandle, state: State<'_, ChatState>, snapshot: Value) -> Result<(), String> {
    if enterprise_mode() { return Err("企业联调会话不保存跨重启历史。".into()); }
    #[cfg(debug_assertions)]
    {
        if snapshot.get("version").and_then(Value::as_u64) != Some(1) || !snapshot.get("conversations").is_some_and(Value::is_array) {
            return Err("会话记录格式无效。".into());
        }
        let bytes = serde_json::to_vec(&snapshot).map_err(|_| "无法序列化本机会话记录。")?;
        if bytes.len() > MAX_HISTORY_BYTES { return Err("本机会话记录超过大小限制，新消息未保存。".into()); }
        let mut runtime = state.0.lock().map_err(|_| "无法访问对话运行状态。")?;
        let root = history_root(&mut runtime, &app)?;
        let mut file = tempfile::NamedTempFile::new_in(root).map_err(|_| "无法准备本机会话记录。")?;
        file.write_all(&bytes).and_then(|_| file.as_file().sync_all()).map_err(|_| "无法写入本机会话记录。")?;
        file.persist(root.join("history.json")).map_err(|_| "无法保存本机会话记录，旧记录已保留。")?;
        Ok(())
    }
    #[cfg(not(debug_assertions))]
    { let _ = (app, state, snapshot); Ok(()) }
}

static RUNNING: AtomicBool = AtomicBool::new(false);
struct RunGuard;
impl Drop for RunGuard {
    fn drop(&mut self) { RUNNING.store(false, Ordering::Release); }
}

fn launch_var(name: &str) -> Result<PathBuf, String> {
    if let Some(path) = env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute() && p.is_file()) {
        return Ok(path);
    }
    // Development binaries opened by the IDE may not inherit the npm launcher's variables.
    #[cfg(debug_assertions)]
    {
        if let Some(root) = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent() {
            let relative = match name {
                "ENTERPRISE_DESKTOP_NODE" => ".toolchain/harness/node_modules/.bin/node",
                "ENTERPRISE_DESKTOP_BRIDGE" => "runtime/harness.mjs",
                _ => "",
            };
            let path = root.join(relative);
            if !relative.is_empty() && path.is_file() { return Ok(path); }
        }
    }
    Err("请使用 npm run desktop 启动开发版客户端。".to_owned())
}
fn bridge_command(mode: &str) -> Result<Command, String> {
    if cfg!(feature = "offline-trial") {
        return Err("离线试用版未启用模型和本机运行组件。".to_owned());
    }
    let node = launch_var("ENTERPRISE_DESKTOP_NODE")?;
    let script = launch_var("ENTERPRISE_DESKTOP_BRIDGE")?;
    let mut command = Command::new(node);
    command.arg(script).arg(mode).env_clear().env("ENTERPRISE_DESKTOP_AUTO_ENV", "1");
    for key in ["PATH", "HOME", "TMPDIR", "LANG", "HARNESS_DSH_BIN", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "DSH_MODEL", "DSH_MODELS", "ENTERPRISE_LOCAL_SKILLS_DIR", "ENTERPRISE_DEV_MCP_CONFIG", "ENTERPRISE_CONTROL_URL", "ENTERPRISE_CONTROL_TOKEN"] {
        if let Some(value) = env::var_os(key) { command.env(key, value); }
    }
    Ok(command)
}
fn run_bridge(mode: &str) -> Result<Value, String> {
    read_result(bridge_command(mode)?.output().map_err(|_| "无法启动 Harness SDK 本地进程。".to_owned())?)
}
fn read_result(result: std::process::Output) -> Result<Value, String> {
    if !result.status.success() { return Err("Harness SDK 本地进程异常退出。".to_owned()); }
    let payload: Value = serde_json::from_slice(&result.stdout).map_err(|_| "Harness SDK 响应格式异常。".to_owned())?;
    if let Some(message) = payload.get("error").and_then(Value::as_str) { return Err(message.to_owned()); }
    Ok(payload)
}
#[tauri::command]
pub async fn harness_status() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| run_bridge("--check")).await.map_err(|_| "SDK 检查异常。".to_owned())?
}
#[tauri::command]
pub async fn harness_demo() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        if RUNNING.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() { return Err("已有 SDK 演示在运行。".to_owned()); }
        let _guard = RunGuard;
        run_bridge("--run-demo")
    }).await.map_err(|_| "SDK 演示进程异常。".to_owned())?
}

fn valid_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().enumerate().all(|(i, b)| {
        if [8, 13, 18, 23].contains(&i) { b == b'-' } else { b.is_ascii_hexdigit() }
    })
}

#[tauri::command]
pub async fn harness_chat(app: AppHandle, state: State<'_, ChatState>, session_id: String, request_id: String, text: String, model_id: String, skill_id: String, skill_ids: Vec<String>, mcp_ids: Vec<String>, require_resume: bool, on_stream: Channel<Value>) -> Result<Value, String> {
    if !valid_id(&session_id) || !valid_id(&request_id) || text.trim().is_empty() || text.len() > 48_000 {
        return Err("会话参数无效，或消息超过 48 KB。".into());
    }
    if model_id.len() > 128 || skill_id.len() > 64 || skill_ids.len() > 16 || mcp_ids.len() > 16 || skill_ids.iter().chain(mcp_ids.iter()).any(|id| id.len() > 96) { return Err("模型或资源选择参数无效。".into()); }
    if RUNNING.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() { return Err("已有 Harness 请求在运行。".into()); }
    let _guard = RunGuard;
    let input = serde_json::json!({"sessionId":session_id,"text":text,"modelId":model_id,"skillId":skill_id,"skillIds":skill_ids,"mcpIds":mcp_ids,"requireResume":require_resume}).to_string();
    let mut child = {
        let mut runtime = state.0.lock().map_err(|_| "无法访问对话运行状态。")?;
        if runtime.active.is_some() { return Err("已有一条回复正在生成。".into()); }
        let home = runtime.session_home(&app)?;
        let mut child = bridge_command("--chat")?.env("ENTERPRISE_CHAT_HOME", home)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .spawn().map_err(|_| "无法启动 Harness 对话进程。")?;
        let mut stdin = child.stdin.take().expect("piped stdin");
        if writeln!(stdin, "{input}").is_err() {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            return Err("无法提交对话消息。".into());
        }
        runtime.active = Some((request_id, Some(stdin)));
        child
    };
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Value,String> {
        let stdout = child.stdout.take().ok_or("无法读取 Harness 输出。")?;
        let mut final_reply = None;
        let mut invalid = false;
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { invalid = true; break; };
            let Ok(frame) = serde_json::from_str::<Value>(&line) else { invalid = true; continue; };
            match frame.get("kind").and_then(Value::as_str) {
                Some("reset") if final_reply.is_none() => { let _ = on_stream.send(serde_json::json!({"kind":"reset"})); }
                Some("delta") if final_reply.is_none() => {
                    if let Some(text) = frame.get("text").and_then(Value::as_str) {
                        let _ = on_stream.send(serde_json::json!({"kind":"delta","text":text}));
                    }
                }
                None if final_reply.is_none() => final_reply = Some(frame),
                _ => invalid = true,
            }
        }
        let status = child.wait().map_err(|_| "无法等待 Harness 对话进程。")?;
        if !status.success() || invalid { return Err("Harness 对话输出异常。".into()); }
        let payload = final_reply.ok_or("Harness 没有返回最终结果。")?;
        if let Some(error) = payload.get("error").and_then(Value::as_str) { return Err(error.to_owned()); }
        Ok(payload)
    }).await;
    state.0.lock().map_err(|_| "无法访问对话运行状态。")?.active = None;
    result.map_err(|_| "Harness 对话进程异常。")?
}

#[tauri::command]
pub fn harness_chat_stop(state: State<'_, ChatState>, request_id: String) -> Result<bool, String> {
    let mut runtime = state.0.lock().map_err(|_| "无法访问对话运行状态。")?;
    if let Some((id, stdin)) = runtime.active.as_mut() {
        if *id == request_id { return Ok(stdin.take().is_some()); }
    }
    Ok(false)
}
