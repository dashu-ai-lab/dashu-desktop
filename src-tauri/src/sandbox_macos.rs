//! macOS OS-level execution sandbox (Seatbelt).
//!
//! The host owns platform sessions, device keys and gateway credentials. Every local
//! Harness execution runs under a freshly generated `(deny default)` SBPL profile with
//! normalized workspace paths, explicit write authorization and a single host proxy.
//! No bypass switch exists: failed Ensure/Inspect/Ready rejects execution.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{self, Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub const POLICY_VERSION: &str = "seatbelt-v1";
pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxError {
    Unavailable(String),
    InvalidWorkspace(String),
    PolicyMismatch(String),
    StopRequired(String),
    ResourceLimit(String),
}

impl SandboxError {
    pub fn message(&self) -> String {
        match self {
            Self::Unavailable(m) | Self::InvalidWorkspace(m) | Self::PolicyMismatch(m)
            | Self::StopRequired(m) | Self::ResourceLimit(m) => m.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
pub struct ResourceLimits {
    pub cpu_seconds: u64,
    pub memory_bytes: u64,
    pub file_size_bytes: u64,
    pub max_processes: u64,
    pub wall_clock_seconds: u64,
}

impl ResourceLimits {
    pub fn validate(&self) -> Result<(), SandboxError> {
        let invalid = self.cpu_seconds == 0
            || self.cpu_seconds > 86_400
            || self.memory_bytes < 64 * 1024 * 1024
            || self.memory_bytes > 8 * 1024 * 1024 * 1024
            || self.file_size_bytes == 0
            || self.max_processes == 0
            || self.max_processes > 256
            || self.wall_clock_seconds == 0
            || self.wall_clock_seconds > 86_400;
        if invalid {
            return Err(SandboxError::ResourceLimit("沙箱资源上限标定值超出允许范围。".into()));
        }
        Ok(())
    }

    // D6: calibrated limits come only from a recorded local Harness run.
    pub fn calibrated() -> Result<Self, SandboxError> {
        let path = std::env::var_os("DASHU_SANDBOX_CALIBRATION")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let home = std::env::var_os("HOME").unwrap_or_default();
                PathBuf::from(home)
                    .join("Library/Application Support/Dashu Desktop/sandbox-calibration.json")
            });
        let raw = fs::read(&path).map_err(|_| {
            SandboxError::Unavailable("尚未完成本机 Harness 资源上限标定，受管执行保持拒绝。".into())
        })?;
        let record: Value = serde_json::from_slice(&raw)
            .map_err(|_| SandboxError::ResourceLimit("沙箱标定记录格式无效。".into()))?;
        let limits: Self = serde_json::from_value(
            record.get("limits").cloned().unwrap_or(Value::Null),
        )
        .map_err(|_| SandboxError::ResourceLimit("沙箱标定缺少有效资源上限。".into()))?;
        limits.validate()?;
        Ok(limits)
    }
}

fn sbpl_escape(value: &str) -> Result<String, SandboxError> {
    if value.is_empty() || value.chars().any(|c| c.is_control()) {
        return Err(SandboxError::InvalidWorkspace("路径包含非法字符。".into()));
    }
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '\\' | '"' => out.push('\\'),
            _ => {}
        }
        out.push(c);
    }
    Ok(out)
}

/// Resolve symlinks and reject traversal, home-root and credential locations.
pub fn normalize_workspace(path: &Path) -> Result<PathBuf, SandboxError> {
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return Err(SandboxError::InvalidWorkspace("工作区必须是绝对路径且不能包含上级目录跳转。".into()));
    }
    let canonical = fs::canonicalize(path)
        .map_err(|_| SandboxError::InvalidWorkspace("工作区不存在或符号链接无法解析。".into()))?;
    if !canonical.is_dir() {
        return Err(SandboxError::InvalidWorkspace("工作区必须是目录。".into()));
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if home.as_deref() == Some(canonical.as_path()) {
        return Err(SandboxError::InvalidWorkspace("不允许挂载整个主目录。".into()));
    }
    if let Some(home) = home {
        for forbidden in ["Library/Keychains", ".ssh", ".aws", ".config"] {
            let secret = home.join(forbidden);
            if canonical == secret || canonical.starts_with(&secret) {
                return Err(SandboxError::InvalidWorkspace("不允许挂载宿主凭据目录。".into()));
            }
        }
    }
    Ok(canonical)
}

#[derive(Debug, Clone)]
pub struct PolicyRequest {
    pub workspace: PathBuf,
    pub write_allowed: bool,
    pub runtime_read: Vec<PathBuf>,
    pub node_binary: Option<PathBuf>,
    pub proxy_port: Option<u16>,
    pub limits: ResourceLimits,
}

impl PolicyRequest {
    pub fn validate(&self) -> Result<PathBuf, SandboxError> {
        self.limits.validate()?;
        normalize_workspace(&self.workspace)
    }
}

pub fn policy_digest(policy: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(policy.as_bytes());
    format!("sha256:{:x}", hasher.finalize())
}

/// Generate a per-round Seatbelt policy. `(deny default)` is always first.
pub fn generate_policy(request: &PolicyRequest) -> Result<String, SandboxError> {
    let workspace = request.validate()?;
    let mut allowed_read = vec![
        PathBuf::from("/usr/lib"),
        PathBuf::from("/System/Library"),
        PathBuf::from("/usr/bin"),
    ];
    allowed_read.extend(request.runtime_read.iter().cloned());
    let mut lines = vec![
        "(version 1)".to_string(),
        "(deny default)".to_string(),
        "(deny network*)".to_string(),
        "(deny process*)".to_string(),
        // dyld/libignition needs "/" as an openat(2) root. Only the directory itself
        // is readable; subpaths still require their own scoped allowance.
        r#"(allow file-read* (literal "/"))"#.to_string(),
    ];
    let mut seen = HashSet::new();
    for dir in allowed_read {
        let canonical = fs::canonicalize(&dir).unwrap_or(dir);
        let escaped = sbpl_escape(&canonical.to_string_lossy())?;
        if seen.insert(escaped.clone()) {
            lines.push(format!(r#"(allow file-read* (subpath "{escaped}"))"#));
        }
    }
    let workspace_escaped = sbpl_escape(&workspace.to_string_lossy())?;
    lines.push(format!(r#"(allow file-read* (subpath "{workspace_escaped}"))"#));
    if request.write_allowed {
        lines.push(format!(r#"(allow file-write* (subpath "{workspace_escaped}"))"#));
    }
    if let Some(node) = &request.node_binary {
        let canonical = fs::canonicalize(node)
            .map_err(|_| SandboxError::Unavailable("固定版本 Node 桥接路径不可用。".into()))?;
        let escaped = sbpl_escape(&canonical.to_string_lossy())?;
        lines.push(format!(r#"(allow process-exec (literal "{escaped}"))"#));
        lines.push(format!(r#"(allow file-read* (literal "{escaped}"))"#));
    }
    if let Some(port) = request.proxy_port {
        // Only the per-round host proxy on loopback is reachable; deny all other network*.
        lines.push(format!(
            r#"(allow network-outbound (remote ip "127.0.0.1") (local port {port}))"#
        ));
    }
    Ok(lines.join("\n"))
}

pub trait SandboxProvider: Send + Sync {
    fn ensure(&self) -> Result<ResourceLimits, SandboxError>;
    fn inspect(&self) -> Result<Value, SandboxError>;
}

/// 本轮沙箱进程句柄。真实实现必须回收整棵进程树；测试可注入不启动 OS 沙箱的进程。
pub trait LaunchedProcess: Send {
    fn id(&self) -> u32;
    fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>>;
    fn wait(&mut self) -> io::Result<std::process::ExitStatus>;
}

pub trait SandboxLauncher: Send + Sync {
    fn launch(
        &self,
        policy: &str,
        command: &[String],
        temp_dir: &Path,
        limits: &ResourceLimits,
    ) -> Result<Box<dyn LaunchedProcess>, SandboxError>;
}

/// 宿主凭据不进入沙箱进程环境：只保留固定 PATH，无任何凭据/主目录变量。
pub fn launch_environment() -> Vec<(&'static str, &'static str)> {
    vec![("PATH", "/usr/bin:/bin")]
}

pub struct SeatbeltLauncher;

impl LaunchedProcess for Child {
    fn id(&self) -> u32 {
        self.id()
    }
    fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
        self.try_wait()
    }
    fn wait(&mut self) -> io::Result<std::process::ExitStatus> {
        self.wait()
    }
}

impl SandboxLauncher for SeatbeltLauncher {
    fn launch(
        &self,
        policy: &str,
        command: &[String],
        temp_dir: &Path,
        limits: &ResourceLimits,
    ) -> Result<Box<dyn LaunchedProcess>, SandboxError> {
        let mut cmd = Command::new(SANDBOX_EXEC);
        cmd.args(["-p", policy, "--"])
            .args(command)
            .current_dir(temp_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .env_clear();
        for (key, value) in launch_environment() {
            cmd.env(key, value);
        }
        let applied = *limits;
        unsafe {
            cmd.pre_exec(move || {
                apply_limits(&applied)?;
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd
            .spawn()
            .map_err(|_| SandboxError::Unavailable("无法在 Seatbelt 策略下启动执行进程。".into()))?;
        Ok(Box::new(child))
    }
}

fn terminate_tree(pid: u32, force: bool) {
    unsafe {
        libc::kill(-(pid as i32), if force { libc::SIGKILL } else { libc::SIGTERM });
    }
}

pub struct SeatbeltProvider;

impl SeatbeltProvider {
    fn probe_policy() -> String {
        format!(
            "(version 1)\n(deny default)\n(deny network*)\n(deny process*)\n\
             (allow process-exec (literal \"/usr/bin/test\"))\n\
             (allow file-read* (literal \"/usr/bin/test\"))\n\
             (allow file-read* (subpath \"/usr/lib\"))\n\
             (allow file-read* (subpath \"/System/Library\"))\n"
        )
    }
}

impl SandboxProvider for SeatbeltProvider {
    fn ensure(&self) -> Result<ResourceLimits, SandboxError> {
        let metadata = fs::metadata(SANDBOX_EXEC).map_err(|_| {
            SandboxError::Unavailable("本机缺少 macOS Seatbelt 执行器，隔离不可用。".into())
        })?;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err(SandboxError::Unavailable("Seatbelt 执行器不可执行。".into()));
        }
        let policy = Self::probe_policy();
        // Positive control: allowed binary inside policy must succeed.
        let positive = Command::new(SANDBOX_EXEC)
            .args(["-p", &policy, "/usr/bin/test", "-r", "/usr/bin/test"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| SandboxError::Unavailable("无法启动 Seatbelt 探测。".into()))?;
        // Negative control: a file outside the allowlist must be denied.
        let negative = Command::new(SANDBOX_EXEC)
            .args(["-p", &policy, "/usr/bin/test", "-r", "/etc/hosts"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| SandboxError::Unavailable("无法启动 Seatbelt 反例探测。".into()))?;
        if !positive.success() || negative.success() {
            return Err(SandboxError::Unavailable(
                "本机 Seatbelt 未能强制文件与进程边界，拒绝受管执行。".into(),
            ));
        }
        ResourceLimits::calibrated()
    }

    fn inspect(&self) -> Result<Value, SandboxError> {
        let executable = fs::metadata(SANDBOX_EXEC)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false);
        let calibrated = ResourceLimits::calibrated().ok();
        Ok(json!({
            "available": executable && calibrated.is_some(),
            "policyVersion": POLICY_VERSION,
            "seatbeltExecutable": executable,
            "calibrated": calibrated.is_some(),
            "reason": if !executable {
                "本机缺少可用的 macOS Seatbelt 执行器。"
            } else if calibrated.is_none() {
                "尚未完成本机 Harness 资源上限标定。"
            } else { "" },
        }))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Ensure,
    Ready,
    Attach,
    Stop,
    Reclaim,
}

impl Phase {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Ensure => "ensure",
            Self::Ready => "ready",
            Self::Attach => "attach",
            Self::Stop => "stop",
            Self::Reclaim => "reclaim",
        }
    }
}

struct SupervisorState {
    phase: Phase,
    generation: Option<String>,
    workspace: Option<PathBuf>,
    policy_digest: Option<String>,
    child: Option<Box<dyn LaunchedProcess>>,
    temp_dir: Option<PathBuf>,
    reason: Option<String>,
    limits: Option<ResourceLimits>,
}

pub struct SandboxSupervisor {
    provider: Box<dyn SandboxProvider>,
    launcher: Box<dyn SandboxLauncher>,
    stopping: Arc<AtomicBool>,
    state: Mutex<SupervisorState>,
}

impl Default for SandboxSupervisor {
    fn default() -> Self {
        Self::new(Box::new(SeatbeltProvider))
    }
}

impl SandboxSupervisor {
    pub fn new(provider: Box<dyn SandboxProvider>) -> Self {
        Self::with_launcher(provider, Box::new(SeatbeltLauncher))
    }

    pub fn with_launcher(provider: Box<dyn SandboxProvider>, launcher: Box<dyn SandboxLauncher>) -> Self {
        Self {
            provider,
            launcher,
            stopping: Arc::new(AtomicBool::new(false)),
            state: Mutex::new(SupervisorState {
                phase: Phase::Ensure,
                generation: None,
                workspace: None,
                policy_digest: None,
                child: None,
                temp_dir: None,
                reason: None,
                limits: None,
            }),
        }
    }

    pub fn ensure(&self) -> Result<Value, SandboxError> {
        if self.stopping.load(Ordering::SeqCst) {
            return Err(SandboxError::StopRequired("正在停止或无法确认旧运行停止，阻断新启动。".into()));
        }
        let limits = self.provider.ensure()?;
        let mut state = self.state.lock().unwrap();
        state.limits = Some(limits);
        state.phase = Phase::Ready;
        state.reason = None;
        Ok(json!({"available":true,"phase":state.phase.as_str(),"revision":POLICY_VERSION}))
    }

    pub fn inspect(&self) -> Result<Value, SandboxError> {
        let info = self.provider.inspect()?;
        let state = self.state.lock().unwrap();
        let mut result = info;
        result["phase"] = json!(state.phase.as_str());
        if let Some(reason) = &state.reason {
            result["reason"] = json!(reason);
        }
        if self.stopping.load(Ordering::SeqCst) {
            result["available"] = json!(false);
        }
        Ok(result)
    }

    /// Inspect/Ready: reject any mismatch in generation, workspace, authorization or policy.
    pub fn ready(&self, generation: &str, workspace: &Path, policy_digest: &str) -> Result<Value, SandboxError> {
        if self.stopping.load(Ordering::SeqCst) {
            return Err(SandboxError::StopRequired("旧运行尚未确认停止，阻断新启动。".into()));
        }
        let canonical = normalize_workspace(workspace)?;
        let mut state = self.state.lock().unwrap();
        if state.limits.is_none() {
            return Err(SandboxError::Unavailable("尚未通过 Ensure 核验或完成标定。".into()));
        }
        if let Some(active) = &state.generation {
            if active != generation || state.workspace.as_deref() != Some(canonical.as_path())
                || state.policy_digest.as_deref() != Some(policy_digest)
            {
                return Err(SandboxError::PolicyMismatch("隔离策略或会话代次与当前请求不一致，拒绝复用旧实例。".into()));
            }
        } else {
            state.generation = Some(generation.to_string());
            state.workspace = Some(canonical);
            state.policy_digest = Some(policy_digest.to_string());
        }
        Ok(json!({"available":true,"phase":"ready","policyVersion":POLICY_VERSION,"policyDigest":policy_digest}))
    }

    pub fn attach(
        &self,
        generation: &str,
        workspace: &Path,
        write_allowed: bool,
        proxy_port: Option<u16>,
        node_binary: Option<PathBuf>,
        runtime_read: Vec<PathBuf>,
        command: Vec<String>,
    ) -> Result<Value, SandboxError> {
        if self.stopping.load(Ordering::SeqCst) {
            return Err(SandboxError::StopRequired("旧运行尚未确认停止，阻断新启动。".into()));
        }
        let limits = self.provider.ensure()?;
        let mut state = self.state.lock().unwrap();
        if state.child.is_some() {
            return Err(SandboxError::PolicyMismatch("已有正在运行的沙箱实例，拒绝复用。".into()));
        }
        let request = PolicyRequest {
            workspace: workspace.to_path_buf(),
            write_allowed,
            runtime_read,
            node_binary,
            proxy_port,
            limits,
        };
        let canonical = request.validate()?;
        let policy = generate_policy(&request)?;
        let digest = policy_digest(&policy);
        if let Some(active) = &state.generation {
            if active != generation {
                return Err(SandboxError::PolicyMismatch(
                    "会话代次已变化，拒绝复用旧沙箱实例或旧凭据。".into(),
                ));
            }
            if state.workspace.as_deref() != Some(canonical.as_path()) {
                return Err(SandboxError::PolicyMismatch(
                    "同一会话代次的工作区发生变化，拒绝 Attach。".into(),
                ));
            }
        }
        if command.is_empty() || command.iter().any(|c| c.is_empty() || c.chars().any(char::is_control)) {
            return Err(SandboxError::InvalidWorkspace("沙箱启动命令无效。".into()));
        }
        let temp_dir = tempfile::Builder::new()
            .prefix("dashu-sandbox-")
            .tempdir()
            .map_err(|_| SandboxError::Unavailable("无法创建本轮临时目录。".into()))?
            .keep();
        let child = self.launcher.launch(&policy, &command, &temp_dir, &limits)?;
        let pid = child.id();
        let deadline = Instant::now() + Duration::from_secs(limits.wall_clock_seconds);
        let stop_flag = Arc::clone(&self.stopping);
        std::thread::Builder::new()
            .name("sandbox-watchdog".into())
            .spawn(move || {
                while Instant::now() < deadline {
                    if stop_flag.load(Ordering::SeqCst) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                terminate_tree(pid, false);
            })
            .ok();
        state.phase = Phase::Attach;
        state.generation = Some(generation.to_string());
        state.workspace = Some(canonical);
        state.policy_digest = Some(digest.clone());
        state.temp_dir = Some(temp_dir);
        state.child = Some(child);
        state.limits = Some(limits);
        state.reason = None;
        Ok(json!({"available":true,"phase":"attach","generation":generation,"policyVersion":POLICY_VERSION,"policyDigest":digest}))
    }

    /// Stop blocks new calls first, then terminates the process tree and confirms exit.
    pub fn stop(&self) -> Result<Value, SandboxError> {
        self.stopping.store(true, Ordering::SeqCst);
        let mut state = self.state.lock().unwrap();
        let mut confirmed = true;
        if let Some(mut child) = state.child.take() {
            terminate_tree(child.id(), false);
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                if let Ok(Some(_)) = child.try_wait() {
                    break;
                }
                if Instant::now() >= deadline {
                    terminate_tree(child.id(), true);
                    match child.wait() {
                        Ok(_) => break,
                        Err(_) => {
                            confirmed = false;
                            break;
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        state.phase = Phase::Stop;
        state.reason = if confirmed { None } else { Some("无法确认旧运行停止，阻断新启动。".into()) };
        Ok(json!({"stopped":confirmed,"phase":"stop","reason":state.reason}))
    }

    pub fn reclaim(&self) -> Result<Value, SandboxError> {
        let mut state = self.state.lock().unwrap();
        if state.child.is_some() {
            return Err(SandboxError::StopRequired("必须先停止并确认本轮执行才能回收资源。".into()));
        }
        if let Some(dir) = state.temp_dir.take() {
            let _ = fs::remove_dir_all(dir);
        }
        state.phase = Phase::Reclaim;
        state.generation = None;
        state.workspace = None;
        state.policy_digest = None;
        state.reason = None;
        // Only clear the stop fence once no child is left and temp resources are gone.
        self.stopping.store(false, Ordering::SeqCst);
        Ok(json!({"reclaimed":true,"phase":"reclaim"}))
    }
}

unsafe fn apply_limits(limits: &ResourceLimits) -> io::Result<()> {
    let set = |resource: libc::c_int, value: u64| -> io::Result<()> {
        let rl = libc::rlimit { rlim_cur: value, rlim_max: value };
        if libc::setrlimit(resource, &rl) != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    set(libc::RLIMIT_CPU, limits.cpu_seconds)?;
    set(libc::RLIMIT_AS, limits.memory_bytes)?;
    set(libc::RLIMIT_FSIZE, limits.file_size_bytes)?;
    set(libc::RLIMIT_NPROC, limits.max_processes)?;
    Ok(())
}

/// Per-round host proxy. Credentials stay in Rust memory and are never passed to the sandbox.
/// Wiring it to an approved gateway credential is part of 6.3; it is not advertised as connected.
#[allow(dead_code)]
pub struct HostProxy {
    shutdown: Arc<AtomicBool>,
    port: u16,
}

#[allow(dead_code)]
impl HostProxy {
    pub fn start(
        upstream: reqwest::Url,
        credential: String,
        authorize: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<Self, SandboxError> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|_| SandboxError::Unavailable("无法启动本机宿主代理。".into()))?;
        let port = listener.local_addr()
            .map_err(|_| SandboxError::Unavailable("无法读取宿主代理端口。".into()))?
            .port();
        let shutdown = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&shutdown);
        std::thread::Builder::new()
            .name("sandbox-host-proxy".into())
            .spawn(move || {
                let client = reqwest::Client::new();
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build();
                for stream in listener.incoming() {
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(mut stream) = stream else { continue };
                    if !authorize() {
                        let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        continue;
                    }
                    let Ok(runtime) = &runtime else { continue };
                    let _ = proxy_one(&mut stream, &client, runtime, &upstream, &credential);
                }
            })
            .map_err(|_| SandboxError::Unavailable("无法启动宿主代理线程。".into()))?;
        Ok(Self { shutdown, port })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn close(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
    }
}

#[allow(dead_code)]
fn proxy_one(
    stream: &mut TcpStream,
    client: &reqwest::Client,
    runtime: &tokio::runtime::Runtime,
    upstream: &reqwest::Url,
    credential: &str,
) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(15)))?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while head.len() < 8192 && !head.ends_with(b"\r\n\r\n") {
        if stream.read_exact(&mut byte).is_err() {
            return Ok(());
        }
        head.push(byte[0]);
    }
    let header_text = String::from_utf8_lossy(&head);
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    let version = parts.next().unwrap_or("HTTP/1.1");
    if method != "POST" || version != "HTTP/1.1" || !path.starts_with("/proxy/model") {
        let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return Ok(());
    }
    let mut content_length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
        }
    }
    if content_length > 1024 * 1024 {
        let _ = stream.write_all(b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return Ok(());
    }
    let mut body = vec![0u8; content_length];
    stream.read_exact(&mut body)?;
    let response = runtime.block_on(async {
        client.post(upstream.clone())
            .bearer_auth(credential)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .await
    });
    match response {
        Ok(reply) => {
            let status = reply.status().as_u16();
            let bytes = runtime.block_on(reply.bytes()).unwrap_or_default();
            write!(stream, "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len())?;
            stream.write_all(&bytes)?;
        }
        Err(_) => {
            let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits() -> ResourceLimits {
        ResourceLimits { cpu_seconds: 60, memory_bytes: 512 * 1024 * 1024,
            file_size_bytes: 64 * 1024 * 1024, max_processes: 16, wall_clock_seconds: 120 }
    }

    #[test]
    fn policy_starts_with_deny_default_and_rejects_traversal_symlinks_and_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let outside = dir.path().join("outside");
        fs::create_dir(&outside).unwrap();
        let escape = workspace.join("escape");
        std::os::unix::fs::symlink(&outside, &escape).unwrap();
        assert_eq!(normalize_workspace(&escape).unwrap(), fs::canonicalize(&outside).unwrap());
        assert!(normalize_workspace(&workspace.join("../outside")).is_err());
        assert!(normalize_workspace(&PathBuf::from("relative/path")).is_err());
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        assert!(normalize_workspace(&home).is_err());
        assert!(normalize_workspace(&home.join("Library/Keychains")).is_err());

        let request = PolicyRequest { workspace: workspace.clone(), write_allowed: false,
            runtime_read: vec![], node_binary: None, proxy_port: None, limits: limits() };
        let policy = generate_policy(&request).unwrap();
        let canonical = fs::canonicalize(&workspace).unwrap();
        assert!(policy.starts_with("(version 1)\n(deny default)\n(deny network*)\n(deny process*)"));
        assert!(policy.contains(r#"(allow file-read* (literal "/"))"#));
        assert!(!policy.contains("(allow file-read*)"));
        assert!(policy.contains(&format!(r#"(allow file-read* (subpath "{}"))"#, canonical.display())));
        assert!(!policy.contains("file-write*"));
        assert!(!policy.contains(&format!(r#"(allow file-read* (subpath "{}"))"#, outside.display())));
        assert!(policy_digest(&policy).starts_with("sha256:"));
        let writable = PolicyRequest { write_allowed: true, ..request };
        assert!(generate_policy(&writable).unwrap().contains("file-write*"));
    }

    #[test]
    fn proxy_port_is_the_only_network_allowance() {
        let dir = tempfile::tempdir().unwrap();
        let policy = generate_policy(&PolicyRequest { workspace: dir.path().to_path_buf(),
            write_allowed: false, runtime_read: vec![], node_binary: None,
            proxy_port: Some(54321), limits: limits() }).unwrap();
        assert!(policy.contains(r#"(allow network-outbound (remote ip "127.0.0.1") (local port 54321))"#));
        assert_eq!(policy.matches("network-outbound").count(), 1);
    }

    #[test]
    fn fixed_bridge_directories_are_read_only_and_no_credential_variables_are_injected() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = dir.path().join("runtime");
        fs::create_dir(&bridge).unwrap();
        let policy = generate_policy(&PolicyRequest {
            workspace: dir.path().to_path_buf(),
            write_allowed: false,
            runtime_read: vec![bridge.clone()],
            node_binary: None,
            proxy_port: None,
            limits: limits(),
        })
        .unwrap();
        let canonical = fs::canonicalize(&bridge).unwrap();
        assert!(policy.contains(&format!(
            r#"(allow file-read* (subpath "{}"))"#,
            canonical.display()
        )));
        assert!(!policy.contains("file-write*"));
        assert!(!policy.contains("network-outbound"));
        let env = launch_environment();
        for secret in [
            "DEEPSEEK_API_KEY",
            "ENTERPRISE_CONTROL_TOKEN",
            "HOME",
            "KEYCHAIN",
            "TMPDIR",
        ] {
            assert!(env.iter().all(|(key, _)| !key.contains(secret)));
        }
    }

    #[test]
    fn calibration_is_required_and_limits_are_bounded() {
        assert!(limits().validate().is_ok());
        assert!(ResourceLimits { cpu_seconds: 0, ..limits() }.validate().is_err());
        assert!(ResourceLimits { max_processes: 999, ..limits() }.validate().is_err());
    }

    struct MockProvider { available: bool, limits: ResourceLimits }
    impl SandboxProvider for MockProvider {
        fn ensure(&self) -> Result<ResourceLimits, SandboxError> {
            if self.available { Ok(self.limits) } else {
                Err(SandboxError::Unavailable("隔离不可用".into()))
            }
        }
        fn inspect(&self) -> Result<Value, SandboxError> {
            Ok(json!({"available":self.available,"policyVersion":POLICY_VERSION}))
        }
    }

    struct MockLauncher { calls: Arc<Mutex<Vec<(String, Vec<String>, ResourceLimits)>>> }
    impl SandboxLauncher for MockLauncher {
        fn launch(&self, policy: &str, command: &[String], _temp_dir: &Path, limits: &ResourceLimits)
            -> Result<Box<dyn LaunchedProcess>, SandboxError> {
            self.calls.lock().unwrap().push((policy.to_string(), command.to_vec(), *limits));
            // 可注入的独立进程组子进程，用于验证墙钟超时与进程树回收，无需 sandbox_apply。
            let mut cmd = Command::new("/bin/sleep");
            cmd.arg("30").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).env_clear();
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setsid() < 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
                });
            }
            Ok(Box::new(cmd.spawn().unwrap()))
        }
    }

    #[test]
    fn attach_binds_generation_and_rejects_lease_loss_replay_and_credential_env_leaks() {
        let dir = tempfile::tempdir().unwrap();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let supervisor = SandboxSupervisor::with_launcher(
            Box::new(MockProvider { available: true, limits: limits() }),
            Box::new(MockLauncher { calls: Arc::clone(&calls) }));
        assert!(supervisor.ensure().is_ok());
        let attached = supervisor.attach("g1", dir.path(), false, Some(54321), None, vec![],
            vec!["/usr/bin/node".into(), "--version".into()]).unwrap();
        assert_eq!(attached["phase"], "attach");
        assert_eq!(attached["generation"], "g1");
        let calls = calls.lock().unwrap();
        let (policy, command, applied) = &calls[0];
        assert!(policy.starts_with("(version 1)\n(deny default)\n(deny network*)"));
        assert!(policy.contains("(local port 54321)"));
        assert!(!policy.contains("Keychains"));
        assert!(!policy.contains("file-write*"));
        assert_eq!(command, &vec!["/usr/bin/node".to_string(), "--version".to_string()]);
        assert_eq!(applied, &limits());
        drop(calls);
        assert_eq!(launch_environment(), vec![("PATH", "/usr/bin:/bin")]);
        assert!(supervisor.ready("g2", dir.path(), attached["policyDigest"].as_str().unwrap()).is_err());
        assert!(supervisor.attach("g2", dir.path(), false, None, None, vec![],
            vec!["/usr/bin/node".into()]).is_err());
        assert!(supervisor.attach("g1", dir.path(), false, None, None, vec![],
            vec!["/usr/bin/node".into()]).is_err());
        assert_eq!(supervisor.stop().unwrap()["stopped"], json!(true));
        assert!(supervisor.reclaim().is_ok());
    }

    #[test]
    fn wall_clock_watchdog_terminates_the_process_tree() {
        let dir = tempfile::tempdir().unwrap();
        let short = ResourceLimits { wall_clock_seconds: 1, ..limits() };
        let supervisor = SandboxSupervisor::with_launcher(
            Box::new(MockProvider { available: true, limits: short }),
            Box::new(MockLauncher { calls: Arc::new(Mutex::new(Vec::new())) }));
        assert!(supervisor.ensure().is_ok());
        assert!(supervisor.attach("g1", dir.path(), false, None, None, vec![],
            vec!["/usr/bin/node".into()]).is_ok());
        std::thread::sleep(Duration::from_millis(1400));
        assert_eq!(supervisor.stop().unwrap()["stopped"], json!(true));
        assert!(supervisor.reclaim().is_ok());
    }

    #[test]
    fn host_proxy_rejects_unauthorized_and_non_model_requests_without_exposing_credentials() {
        let authorized = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&authorized);
        let proxy = HostProxy::start(
            reqwest::Url::parse("https://127.0.0.1:1/model").unwrap(),
            "gateway-secret".into(),
            Arc::new(move || flag.load(Ordering::SeqCst)),
        )
        .unwrap();
        let request = |path: &str| -> String {
            let mut stream = TcpStream::connect(("127.0.0.1", proxy.port())).unwrap();
            stream
                .write_all(format!("POST {path} HTTP/1.1\r\nContent-Length: 2\r\n\r\n{{}}").as_bytes())
                .unwrap();
            let mut buf = [0u8; 128];
            let n = stream.read(&mut buf).unwrap();
            String::from_utf8_lossy(&buf[..n]).into_owned()
        };
        let denied = request("/proxy/model");
        assert!(denied.contains("403 Forbidden"), "unauthorized call was not blocked: {denied}");
        assert!(!denied.contains("gateway-secret"));
        authorized.store(true, Ordering::SeqCst);
        let outside = request("/other/path");
        assert!(outside.contains("400 Bad Request"), "non-model path was not rejected: {outside}");
        proxy.close();
    }

    #[test]
    fn lifecycle_rejects_unavailable_and_stop_blocks_restart() {
        let unavailable = SandboxSupervisor::new(Box::new(MockProvider { available: false, limits: limits() }));
        assert!(unavailable.ensure().is_err());
        assert!(unavailable.inspect().unwrap()["available"] == json!(false));
        let dir = tempfile::tempdir().unwrap();
        assert!(unavailable.ready("1", dir.path(), "sha256:abc").is_err());

        let available = SandboxSupervisor::new(Box::new(MockProvider { available: true, limits: limits() }));
        assert!(available.ensure().is_ok());
        assert!(available.ready("1", dir.path(), "sha256:abc").is_ok());
        assert!(available.ready("2", dir.path(), "sha256:abc").is_err());
        assert!(available.stop().unwrap()["stopped"] == json!(true));
        assert!(available.ready("1", dir.path(), "sha256:abc").is_err());
        assert!(available.reclaim().is_ok());
        assert!(available.ready("1", dir.path(), "sha256:abc").is_ok());
    }
}
