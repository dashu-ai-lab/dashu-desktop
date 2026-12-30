//! Identity service wire adapter; intended for a dedicated native login worker.
use super::*;
use reqwest::{header, Client, StatusCode};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{future::Future, time::UNIX_EPOCH};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use tokio::runtime::{Builder, Handle, Runtime};

const WIRE_BUDGET: Duration = Duration::from_secs(8);
const POLL_CANCEL: Duration = Duration::from_millis(25);
const MAX_RESPONSE: usize = 48 * 1024;

#[cfg(test)]
#[path = "managed_login_https/tests.rs"]
mod tests;

/// A native provider must keep its private key outside the renderer and generate
/// a fresh, standards-compliant POST proof for this exact endpoint on each call.
/// It must honor cancellation/deadline and never expose the private key.
pub(crate) trait DeviceProofProvider {
    fn thumbprint(&self) -> &str;
    fn sign_exchange(
        &self,
        endpoint: &Url,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<String, LoginError>;
    fn sign_password(
        &self,
        _endpoint: &Url,
        _deadline: Instant,
        _canceled: &dyn Fn() -> bool,
    ) -> Result<String, LoginError> {
        Err(LoginError::DeviceProofUnavailable)
    }
}

pub(crate) struct HttpsIdentityAdapter<P> {
    origin: Url,
    connection: String,
    tenant: String,
    proof: P,
    client: Client,
    control_client: Client,
    control_origin: Url,
    runtime: Runtime,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope<T> {
    code: i32,
    #[serde(rename = "message")]
    _message: String,
    data: T,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireTransaction {
    login_transaction_id: String,
    authorization_url: String,
    expires_at: String,
}

// Deliberately not Debug/Serialize: tokens stay native and out of logs/IPC.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NativeSession {
    session_id: String,
    access_token: String,
    refresh_token: String,
    token_type: String,
    access_expires_at: String,
    refresh_expires_at: String,
    session_expires_at: String,
}

#[derive(Default, Debug, PartialEq, Eq)]
pub(crate) struct LoginMethods {
    pub password: bool,
    pub browser: bool,
}

#[derive(Deserialize)]
struct WireProvider {
    connection_id: String,
    provider: String,
    login_enabled: bool,
}

#[derive(Deserialize)]
struct WireProviders {
    items: Vec<WireProvider>,
    next_cursor: Option<String>,
}

fn enabled_methods(list: WireProviders, fixed_connection: &str) -> LoginMethods {
    let mut methods = LoginMethods::default();
    // This build supports one provisioned external connection. Do not show
    // another tenant's or unprovisioned connection, nor infer a brand.
    if list.next_cursor.is_none() {
        for entry in list.items.into_iter().filter(|entry| entry.login_enabled) {
            if entry.provider == "localaccount" && entry.connection_id == "platform-account" {
                methods.password = true;
            } else if entry.provider != "localaccount"
                && entry.connection_id != "platform-account"
                && entry.connection_id == fixed_connection
                && identifier(&entry.provider)
            {
                methods.browser = true;
            }
        }
    }
    methods
}

pub(crate) fn login_methods(profile: &ManagedProfile) -> Result<LoginMethods, LoginError> {
    struct DiscoveryOnly;
    impl DeviceProofProvider for DiscoveryOnly {
        fn thumbprint(&self) -> &str {
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        }
        fn sign_exchange(
            &self,
            _: &Url,
            _: Instant,
            _: &dyn Fn() -> bool,
        ) -> Result<String, LoginError> {
            Err(LoginError::DeviceProofUnavailable)
        }
    }
    HttpsIdentityAdapter::new(profile, DiscoveryOnly)?
        .discover(Instant::now() + WIRE_BUDGET, &|| false)
}

fn identity_client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .tls_backend_rustls()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
}

#[cfg(all(target_os = "macos", debug_assertions))]
fn scoped_local_tls(profile: &ManagedProfile) -> Result<Option<(Client, Client)>, LoginError> {
    let roots = (
        option_env!("WB_DEBUG_IDENTITY_CA_PEM"),
        option_env!("WB_DEBUG_CONTROL_CA_PEM"),
    );
    match roots {
        (None, None) => Ok(None),
        (Some(identity), Some(control)) if allow_debug_tls(profile) && identity != control => {
            fn client(pem: &str) -> Result<Client, LoginError> {
                let cert = reqwest::Certificate::from_pem(pem.as_bytes())
                    .map_err(|_| LoginError::InvalidProfile)?;
                identity_client_builder()
                    .min_tls_version(reqwest::tls::Version::TLS_1_3)
                    .tls_certs_only([cert])
                    .build()
                    .map_err(|_| LoginError::InvalidProfile)
            }
            Ok(Some((client(identity)?, client(control)?)))
        }
        _ => Err(LoginError::InvalidProfile),
    }
}

#[cfg(all(target_os = "macos", debug_assertions))]
fn allow_debug_tls(profile: &ManagedProfile) -> bool {
    profile.environment == LOCAL_MANAGED
        && profile.id == "password-window-local"
        && profile.issuer == profile.identity_origin
        && profile.identity_origin != profile.control_origin
        && [&profile.identity_origin, &profile.control_origin]
            .into_iter()
            .all(|url| {
                url.scheme() == "https"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port().is_some()
            })
}

fn managed_tls_clients(profile: &ManagedProfile) -> Result<(Client, Client), LoginError> {
    #[cfg(all(target_os = "macos", debug_assertions))]
    if let Some(clients) = scoped_local_tls(profile)? {
        return Ok(clients);
    }
    let _ = profile;
    // Release builds always use platform trust; runners cannot supply certificate overrides.
    let client = identity_client_builder()
        .build()
        .map_err(|_| LoginError::TransactionUnavailable)?;
    Ok((client.clone(), client))
}

impl<P: DeviceProofProvider> HttpsIdentityAdapter<P> {
    pub(crate) fn new(profile: &ManagedProfile, proof: P) -> Result<Self, LoginError> {
        if Handle::try_current().is_ok() || !canonical_secret(proof.thumbprint()) {
            return Err(LoginError::InvalidAttempt);
        }
        let runtime = Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| LoginError::TransactionUnavailable)?;
        // On macOS the previous Secure Transport backend cannot offer TLS 1.3.
        // Rustls negotiates it while reqwest's platform verifier checks system trust.
        let (client, control_client) = managed_tls_clients(profile)?;
        Ok(Self {
            origin: profile.identity_origin.clone(),
            connection: profile.connection_id.clone(),
            tenant: profile.tenant.clone(),
            proof,
            client,
            control_client,
            control_origin: profile.control_origin.clone(),
            runtime,
        })
    }

    fn admit(
        &self,
        endpoint: &Url,
        route: &str,
        thumbprint: &str,
        key: &str,
    ) -> Result<(), LoginError> {
        if self.origin.join(&format!("{ROOT}/{route}")).ok().as_ref() != Some(endpoint) {
            return Err(LoginError::InvalidProfile);
        }
        if !canonical_secret(thumbprint)
            || thumbprint != self.proof.thumbprint()
            || !base64url(key, 16, 128)
        {
            return Err(LoginError::InvalidAttempt);
        }
        Ok(())
    }

    fn post(
        &self,
        request: Post<'_>,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<WireResponse, LoginError> {
        let mut builder = self
            .client
            .post(request.endpoint)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json")
            .header("Idempotency-Key", request.key)
            .body(serde_json::to_vec(&request.body).map_err(|_| LoginError::InvalidAttempt)?);
        if let Some(proof) = request.proof {
            builder = builder.header("DPoP", proof);
        }
        self.send(
            builder,
            request.expected,
            request.failure,
            deadline,
            canceled,
        )
    }

    fn send(
        &self,
        builder: reqwest::RequestBuilder,
        expected: StatusCode,
        failure: LoginError,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<WireResponse, LoginError> {
        check(deadline, canceled)?;
        if Handle::try_current().is_ok() {
            return Err(failure);
        }
        let budget = deadline.min(Instant::now() + WIRE_BUDGET);
        self.runtime
            .block_on(await_wire(budget, canceled, async move {
                let response = builder.send().await.map_err(|_| ())?;
                read_wire(response, expected).await
            }))
            .and_then(|result| result.map_err(|_| failure))
    }

    pub(crate) fn discover(
        &self,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<LoginMethods, LoginError> {
        let mut endpoint = self
            .origin
            .join(&format!("{ROOT}/login-providers"))
            .map_err(|_| LoginError::InvalidProfile)?;
        endpoint
            .query_pairs_mut()
            .append_pair("tenant_hint", &self.tenant);
        let reply = self.send(
            self.client
                .get(endpoint)
                .header(header::ACCEPT, "application/json"),
            StatusCode::OK,
            LoginError::TransactionUnavailable,
            deadline,
            canceled,
        )?;
        let list = decode(&reply.bytes).map_err(|_| LoginError::TransactionUnavailable)?;
        Ok(enabled_methods(list, &self.connection))
    }

    pub(crate) fn password_session(
        &self,
        account: &str,
        password: &str,
        key: &str,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<NativeSession, LoginError> {
        #[derive(serde::Serialize)]
        struct Credentials<'a> {
            tenant_id: &'a str,
            account: &'a str,
            password: &'a str,
        }
        check(deadline, canceled)?;
        if account.is_empty()
            || account.len() > 128
            || account.trim() != account
            || password.is_empty()
            || password.len() > 1024
        {
            return Err(LoginError::InvalidAttempt);
        }
        let endpoint = self
            .origin
            .join(&format!("{ROOT}/password-sessions"))
            .map_err(|_| LoginError::InvalidProfile)?;
        self.admit(&endpoint, "password-sessions", self.proof.thumbprint(), key)?;
        let proof = proof_header(&self.proof.sign_password(&endpoint, deadline, canceled)?)?;
        check(deadline, canceled)?;
        // Serialize borrowed fields directly. The TLS transport necessarily owns
        // the request bytes until completion; neither body nor tokens are logged.
        let body = serde_json::to_vec(&Credentials {
            tenant_id: &self.tenant,
            account,
            password,
        })
        .map_err(|_| LoginError::InvalidAttempt)?;
        let request = self
            .client
            .post(endpoint)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json")
            .header("Idempotency-Key", key)
            .header("DPoP", proof)
            .body(body);
        let result = self.send(
            request,
            StatusCode::OK,
            LoginError::ExchangeUnavailable,
            deadline,
            canceled,
        )?;
        let session: NativeSession =
            decode(&result.bytes).map_err(|_| LoginError::ExchangeUnavailable)?;
        session
            .validate(SystemTime::now())
            .map_err(|_| LoginError::ExchangeUnavailable)?;
        Ok(session)
    }

    pub(crate) fn list_tasks(&self, session: &NativeSession, cursor: Option<String>) -> Value {
        if cursor
            .as_ref()
            .is_some_and(|c| c.is_empty() || c.len() > 2048)
        {
            return json!({"state":"invalidCursor"});
        }
        let Ok(mut url) = self.control_origin.join("/api/v2/tasks") else {
            return json!({"state":"connectionError"});
        };
        url.query_pairs_mut().append_pair("limit", "20");
        if let Some(cursor) = cursor {
            url.query_pairs_mut().append_pair("cursor", &cursor);
        }
        self.read_tasks(session, url, None)
    }

    pub(crate) fn task_detail(&self, session: &NativeSession, task_id: &str) -> Value {
        let Some(url) = task_detail_url(&self.control_origin, task_id) else {
            return json!({"state":"invalidTask"});
        };
        self.read_tasks(session, url, Some(task_id))
    }

    pub(crate) fn read_resources(&self, session: &NativeSession, query: ResourceRead) -> Value {
        let Some(url) = query.url(&self.control_origin) else {
            return json!({"state":"invalidQuery"});
        };
        let not_found = match query {
            ResourceRead::Detail { .. } => "resourceNotFound",
            ResourceRead::List { .. } => "notConnected",
        };
        self.read_control(session, url, not_found, |headers, body| {
            response_metadata(StatusCode::OK, headers, StatusCode::OK).ok()?;
            let mut cache = headers.get_all(header::CACHE_CONTROL).iter();
            if cache.next()?.to_str().ok()? != "no-store" || cache.next().is_some() {
                return None;
            }
            query.project(body)
        })
    }

    pub(crate) fn workflow_definition(
        &self,
        session: &NativeSession,
        operation: WorkflowOperation,
    ) -> Option<Value> {
        let request = operation
            .request(&self.control_client, &self.control_origin)?
            .bearer_auth(&session.access_token)
            .header(header::ACCEPT, "application/json");
        self.runtime.block_on(async move {
            tokio::time::timeout(Duration::from_secs(5), async move {
                let mut reply = request.send().await.ok()?;
                let status = reply.status();
                let headers = reply.headers();
                let mut tags = headers.get_all(header::ETAG).iter();
                let etag = tags
                    .next()
                    .and_then(|tag| tag.to_str().ok())
                    .map(str::to_owned);
                if tags.next().is_some() {
                    return None;
                }
                if status == StatusCode::OK {
                    response_metadata(status, headers, StatusCode::OK).ok()?;
                    let mut cache = headers.get_all(header::CACHE_CONTROL).iter();
                    if cache.next()?.to_str().ok()? != "no-store" || cache.next().is_some() {
                        return None;
                    }
                }
                let mut bytes = Vec::new();
                while let Some(chunk) = reply.chunk().await.ok()? {
                    if chunk.len() > WORKFLOW_BODY_LIMIT - bytes.len() {
                        return None;
                    }
                    bytes.extend_from_slice(&chunk);
                }
                let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                let projected = if status == StatusCode::OK {
                    json!({"code":body.get("code"),"data":body.get("data")})
                } else {
                    json!({"code":body.get("code")})
                };
                let mut result = json!({"status":status.as_u16(),"body":projected});
                if status == StatusCode::OK {
                    if let Some(tag) = etag {
                        result["etag"] = json!(tag);
                    }
                }
                Some(result)
            })
            .await
            .ok()
            .flatten()
        })
    }

    fn read_tasks(&self, session: &NativeSession, url: Url, task_id: Option<&str>) -> Value {
        let not_found = if task_id.is_some() {
            "taskNotFound"
        } else {
            "notConnected"
        };
        self.read_control(session, url, not_found, |_, body| match task_id {
            Some(id) => project_task_detail(body, id),
            None => project_task_page(body),
        })
    }

    pub(crate) fn read_usage(&self, session: &NativeSession, query: UsageRead) -> Value {
        let Some(url) = query.url(&self.control_origin) else {
            return json!({"state":"invalidQuery"});
        };
        let not_found = match query {
            UsageRead::Employees { .. } => "notConnected",
            UsageRead::Invocation { .. } => "usageNotFound",
        };
        self.read_control(session, url, not_found, |_, body| query.project(body))
    }

    fn read_control(
        &self,
        session: &NativeSession,
        url: Url,
        not_found: &str,
        project: impl FnOnce(&header::HeaderMap, &[u8]) -> Option<Value>,
    ) -> Value {
        let request = self
            .control_client
            .get(url)
            .bearer_auth(&session.access_token)
            .header(header::ACCEPT, "application/json");
        self.runtime.block_on(async move {
            tokio::time::timeout(Duration::from_secs(5), async move {
                let Ok(mut response) = request.send().await else {
                    return json!({"state":"connectionError"});
                };
                let status = response.status();
                if status != StatusCode::OK {
                    let state = match status.as_u16() {
                        401 => "unauthenticated",
                        403 => "forbidden",
                        404 => not_found,
                        503 => "dependencyUnavailable",
                        _ => "requestFailed",
                    };
                    return json!({"state":state,"httpStatus":status.as_u16()});
                }
                const LIMIT: usize = 1024 * 1024;
                let mut body = Vec::new();
                loop {
                    match response.chunk().await {
                        Ok(Some(chunk)) if chunk.len() <= LIMIT - body.len() => {
                            body.extend_from_slice(&chunk)
                        }
                        Ok(None) => break,
                        _ => return json!({"state":"invalidResponse","httpStatus":200}),
                    }
                }
                project(response.headers(), &body)
                    .unwrap_or_else(|| json!({"state":"invalidResponse","httpStatus":200}))
            })
            .await
            .unwrap_or_else(|_| json!({"state":"timeout"}))
        })
    }

    // 已登录时仅重查固定 /me 路径，首次登录仍要求完整环境与身份核验。
    pub(crate) fn refresh_permissions(
        &self,
        profile: &ManagedProfile,
        session: &NativeSession,
    ) -> Result<VerifiedIdentity, LoginError> {
        let failure = LoginError::ControlIdentityUnavailable;
        if Handle::try_current().is_ok() || profile.control_origin != self.control_origin {
            return Err(failure);
        }
        session
            .validate(SystemTime::now())
            .map_err(|_| LoginError::Expired)?;
        let url = self
            .control_origin
            .join("/api/v2/me")
            .map_err(|_| LoginError::InvalidProfile)?;
        let request = self
            .control_client
            .get(url)
            .bearer_auth(&session.access_token)
            .header(header::ACCEPT, "application/json");
        let reply = self
            .runtime
            .block_on(async move {
                tokio::time::timeout(WIRE_BUDGET, async move {
                    let response = request
                        .send()
                        .await
                        .map_err(|_| LoginError::ControlIdentityUnavailable)?;
                    let status = response.status();
                    match status {
                        StatusCode::UNAUTHORIZED => return Err(LoginError::Expired),
                        StatusCode::FORBIDDEN => return Err(LoginError::PermissionDenied),
                        StatusCode::SERVICE_UNAVAILABLE | StatusCode::OK => (),
                        _ => return Err(LoginError::ControlIdentityUnavailable),
                    }
                    let wire = read_wire(response, status)
                        .await
                        .map_err(|_| LoginError::ControlIdentityUnavailable)?;
                    if status != StatusCode::OK {
                        return Err(permission_failure(status, &wire.bytes));
                    }
                    Ok(wire.bytes)
                })
                .await
            })
            .map_err(|_| failure)??;
        verify_me(profile, session, &reply)
    }

    pub(crate) fn verify_control(
        &self,
        profile: &ManagedProfile,
        session: &NativeSession,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<VerifiedIdentity, LoginError> {
        if profile.control_origin != self.control_origin
            || profile.identity_origin != self.origin
            || profile.tenant != self.tenant
        {
            return Err(LoginError::ControlIdentityMismatch);
        }
        verify_control_with(
            profile,
            session,
            deadline,
            canceled,
            |url, authorization| {
                let mut builder = self
                    .control_client
                    .get(url)
                    .header(header::ACCEPT, "application/json");
                if let Some(value) = authorization {
                    builder = builder.header(header::AUTHORIZATION, value);
                }
                self.send(
                    builder,
                    StatusCode::OK,
                    LoginError::ControlIdentityUnavailable,
                    deadline,
                    canceled,
                )
                .map(|reply| reply.bytes)
            },
        )
    }
}

fn control_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

fn task_detail_url(origin: &Url, id: &str) -> Option<Url> {
    if !control_id(id) {
        return None;
    }
    origin.join(&format!("/api/v2/tasks/{id}")).ok()
}

const WORKFLOW_BODY_LIMIT: usize = 1024 * 1024;
const WORKFLOW_DEFINITIONS: &str = "/api/v2/workflow-definitions";

// The webview supplies business arguments only, never a URL or arbitrary headers.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum WorkflowOperation {
    List {
        cursor: Option<String>,
    },
    Open {
        id: String,
    },
    Save {
        id: String,
        etag: String,
        key: String,
        body: String,
    },
}

fn workflow_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

impl WorkflowOperation {
    fn request(self, client: &Client, origin: &Url) -> Option<reqwest::RequestBuilder> {
        let draft_url = |id: &str| {
            if !workflow_uuid(id) {
                return None;
            }
            origin
                .join(&format!("{WORKFLOW_DEFINITIONS}/{id}/draft"))
                .ok()
        };
        match self {
            Self::List { cursor } => {
                let mut url = origin.join(WORKFLOW_DEFINITIONS).ok()?;
                url.query_pairs_mut().append_pair("limit", "20");
                if let Some(cursor) = cursor {
                    if cursor.is_empty()
                        || cursor.len() > 4096
                        || cursor.chars().any(char::is_control)
                    {
                        return None;
                    }
                    url.query_pairs_mut().append_pair("cursor", &cursor);
                }
                Some(client.get(url))
            }
            Self::Open { id } => Some(client.get(draft_url(&id)?)),
            Self::Save {
                id,
                etag,
                key,
                body,
            } => {
                let tag = etag.strip_prefix('"')?.strip_suffix('"')?;
                if tag.is_empty()
                    || tag.len() > 256
                    || !tag.bytes().all(|b| matches!(b, 0x21 | 0x23..=0x7e))
                    || !workflow_uuid(&key)
                    || body.len() > WORKFLOW_BODY_LIMIT
                {
                    return None;
                }
                let parsed: Value = serde_json::from_str(&body).ok()?;
                let fields = parsed.as_object()?;
                if fields.len() != 2
                    || !fields.get("layout")?.is_object()
                    || fields.get("dsl")?.get("workflow_id")?.as_str()? != id
                {
                    return None;
                }
                Some(
                    client
                        .put(draft_url(&id)?)
                        .header(header::CONTENT_TYPE, "application/json")
                        .header(header::IF_MATCH, etag)
                        .header("Idempotency-Key", key)
                        .body(body),
                )
            }
        }
    }
}

#[cfg(test)]
#[test]
fn workflow_operations_build_only_fixed_requests() {
    let client = Client::new();
    let origin = Url::parse("https://127.0.0.1:55443").unwrap();
    let id = "65e81382-8acd-4a86-b05e-64605431d06b";
    let key = "344ad48f-a845-429d-ae5b-53555f0c50ed";
    let list = WorkflowOperation::List {
        cursor: Some("a&limit=99".into()),
    }
    .request(&client, &origin)
    .unwrap()
    .build()
    .unwrap();
    assert_eq!(list.method(), reqwest::Method::GET);
    assert_eq!(list.url().path(), WORKFLOW_DEFINITIONS);
    assert_eq!(list.url().query_pairs().count(), 2);
    assert_eq!(list.url().query_pairs().last().unwrap().1, "a&limit=99");
    let body = format!(r#"{{"dsl":{{"workflow_id":"{id}"}},"layout":{{}}}}"#);
    let save = |etag: &str, body: String| {
        WorkflowOperation::Save {
            id: id.into(),
            etag: etag.into(),
            key: key.into(),
            body,
        }
        .request(&client, &origin)
    };
    let put = save("\"draft-1\"", body.clone()).unwrap().build().unwrap();
    assert_eq!(put.method(), reqwest::Method::PUT);
    assert_eq!(
        put.url().path(),
        format!("{WORKFLOW_DEFINITIONS}/{id}/draft")
    );
    assert_eq!(put.headers()[header::IF_MATCH], "\"draft-1\"");
    assert_eq!(put.headers()["idempotency-key"], key);
    assert_eq!(put.body().unwrap().as_bytes().unwrap(), body.as_bytes());
    assert!(save("W/\"draft-1\"", body).is_none());
    assert!(save(
        "\"draft-1\"",
        r#"{"dsl":{"workflow_id":"other"},"layout":{}}"#.into()
    )
    .is_none());
    assert!(WorkflowOperation::Open {
        id: "../other".into()
    }
    .request(&client, &origin)
    .is_none());
    assert!(serde_json::from_value::<WorkflowOperation>(
        json!({"kind":"list","url":"https://elsewhere.invalid"})
    )
    .is_err());
}

const RESOURCE_PAGE_SIZE: usize = 20;

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum ResourceRead {
    List {
        kind: String,
        #[serde(rename = "accessState")]
        access_state: String,
        q: Option<String>,
        cursor: Option<String>,
    },
    Detail {
        id: String,
    },
}

fn bounded_text(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.chars().take(max + 1).count() <= max
}

impl ResourceRead {
    fn url(&self, origin: &Url) -> Option<Url> {
        match self {
            Self::Detail { id } if control_id(id) => {
                origin.join(&format!("/api/v2/resources/{id}")).ok()
            }
            Self::List {
                kind,
                access_state,
                q,
                cursor,
            } if matches!(kind.as_str(), "MODEL" | "SKILL" | "MCP")
                && matches!(access_state.as_str(), "AVAILABLE" | "REQUESTABLE")
                && q.as_deref()
                    .is_none_or(|s| bounded_text(s, 256) && !s.chars().any(char::is_control))
                && cursor
                    .as_deref()
                    .is_none_or(|s| bounded_text(s, 2048) && !s.chars().any(char::is_control)) =>
            {
                let mut url = origin.join("/api/v2/resources").ok()?;
                {
                    let mut pairs = url.query_pairs_mut();
                    pairs
                        .append_pair("kind", kind)
                        .append_pair("access_state", access_state)
                        .append_pair("limit", &RESOURCE_PAGE_SIZE.to_string());
                    if let Some(q) = q {
                        pairs.append_pair("q", q);
                    }
                    if let Some(cursor) = cursor {
                        pairs.append_pair("cursor", cursor);
                    }
                }
                Some(url)
            }
            _ => None,
        }
    }

    fn project(&self, body: &[u8]) -> Option<Value> {
        match self {
            Self::Detail { id } => {
                let ResourceEnvelope { code: 0, data: row } =
                    serde_json::from_slice::<ResourceEnvelope<ResourceWire>>(body).ok()?
                else {
                    return None;
                };
                if row.id != *id {
                    return None;
                }
                Some(json!({"state":"ready", "detail":row.project()?}))
            }
            Self::List {
                kind,
                access_state,
                cursor,
                ..
            } => {
                // The cursor must be present, even on the last page (JSON null).
                let ResourceEnvelope {
                    code: 0,
                    data: page,
                } = serde_json::from_slice::<ResourceEnvelope<ResourcePageWire>>(body).ok()?
                else {
                    return None;
                };
                let next = match page.next_cursor {
                    Value::Null => None,
                    Value::String(s)
                        if bounded_text(&s, 2048)
                            && !s.chars().any(char::is_control)
                            && cursor.as_ref() != Some(&s) =>
                    {
                        Some(s)
                    }
                    _ => return None,
                };
                if page.items.len() > RESOURCE_PAGE_SIZE {
                    return None;
                }
                let mut seen = std::collections::HashSet::new();
                let mut items = Vec::with_capacity(page.items.len());
                for row in &page.items {
                    if &row.kind != kind
                        || &row.access_state != access_state
                        || !seen.insert(&row.id)
                    {
                        return None;
                    }
                    items.push(row.project()?);
                }
                Some(json!({"state":"ready", "items":items, "nextCursor":next}))
            }
        }
    }
}

#[derive(Deserialize)]
struct ResourceEnvelope<T> {
    code: u32,
    data: T,
}

#[derive(Deserialize)]
struct ResourcePageWire {
    items: Vec<ResourceWire>,
    next_cursor: Value,
}

#[derive(Deserialize)]
struct ResourceWire {
    id: String,
    kind: String,
    name: String,
    description: String,
    active_version_id: Option<String>,
    access_state: String,
    compatibility: String,
}

impl ResourceWire {
    fn project(&self) -> Option<Value> {
        if !control_id(&self.id)
            || !bounded_text(&self.name, 256)
            || !bounded_text(&self.description, 4096)
            || self
                .active_version_id
                .as_deref()
                .is_some_and(|id| !control_id(id))
            || !matches!(self.kind.as_str(), "MODEL" | "SKILL" | "MCP")
            || !matches!(
                self.access_state.as_str(),
                "AVAILABLE" | "REQUESTABLE" | "BLOCKED" | "NOT_AUTHORIZED"
            )
            || !matches!(
                self.compatibility.as_str(),
                "COMPATIBLE" | "ADAPTER_REQUIRED" | "INCOMPATIBLE" | "UNKNOWN"
            )
            || self.access_state == "AVAILABLE" && self.compatibility != "COMPATIBLE"
        {
            return None;
        }
        Some(
            json!({"id":self.id,"kind":self.kind,"name":self.name,"description":self.description,
            "version":self.active_version_id,"accessState":self.access_state,"compatibility":self.compatibility}),
        )
    }
}

// 只读个人用量：固定两条真实 /api/v2 路径，参数白名单，未知结算保持 null。
#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum UsageRead {
    Employees {
        from: String,
        to: String,
        #[serde(rename = "subjectRef")]
        subject_ref: String,
    },
    Invocation {
        #[serde(rename = "invocationId")]
        invocation_id: String,
    },
}

fn iso_time(value: &str) -> bool {
    value.len() >= 20
        && value.len() <= 64
        && value.ends_with('Z')
        && !value.chars().any(char::is_control)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-:.+Z".contains(&b))
}

fn money(value: &Value) -> Option<Value> {
    match value {
        Value::Null => Some(Value::Null),
        Value::String(s) if bounded_text(s, 64) && !s.chars().any(char::is_control) => {
            Some(Value::String(s.clone()))
        }
        _ => None,
    }
}

impl UsageRead {
    fn url(&self, origin: &Url) -> Option<Url> {
        match self {
            Self::Employees {
                from,
                to,
                subject_ref,
            } if iso_time(from) && iso_time(to) && control_id(subject_ref) => {
                let mut url = origin.join("/api/v2/usage/employees").ok()?;
                url.query_pairs_mut()
                    .append_pair("from", from)
                    .append_pair("to", to)
                    .append_pair("subject_ref", subject_ref);
                Some(url)
            }
            Self::Invocation { invocation_id } if control_id(invocation_id) => origin
                .join(&format!("/api/v2/usage/invocations/{invocation_id}"))
                .ok(),
            _ => None,
        }
    }

    fn project(&self, body: &[u8]) -> Option<Value> {
        let envelope: Value = serde_json::from_slice(body).ok()?;
        if envelope["code"].as_u64()? != 0 {
            return None;
        }
        let data = &envelope["data"];
        match self {
            Self::Employees { .. } => {
                let items = data["items"].as_array()?;
                if items.len() > 100 {
                    return None;
                }
                let rows = items
                    .iter()
                    .map(|row| {
                        let employee_id = row["employee_id"].as_str()?;
                        if !control_id(employee_id) {
                            return None;
                        }
                        let metrics = &row["metrics"];
                        let invocation_count = metrics["invocation_count"].as_u64()?;
                        let unknown_count = metrics["unknown_count"].as_u64()?;
                        let cost_unknown_count = metrics["cost_unknown_count"]
                            .as_u64()
                            .unwrap_or(0);
                        let costs = metrics["costs"].as_array();
                        let cost = costs.and_then(|list| list.first());
                        let currency = cost
                            .and_then(|c| c["currency"].as_str())
                            .filter(|s| bounded_text(s, 16) && !s.chars().any(char::is_control));
                        Some(json!({
                            "employeeId": employee_id,
                            "displayName": row["display_name"].as_str().filter(|s| bounded_text(s, 256)),
                            "invocationCount": invocation_count,
                            "unknownCount": unknown_count,
                            "costCurrency": currency,
                            "confirmedCost": cost.and_then(|c| money(&c["confirmed_amount"])).unwrap_or(Value::Null),
                            "estimatedCost": cost.and_then(|c| money(&c["estimated_amount"])).unwrap_or(Value::Null),
                            "costUnknownCount": cost_unknown_count,
                            "asOf": data["as_of"].as_str().filter(|s| iso_time(s)),
                        }))
                    })
                    .collect::<Option<Vec<_>>>()?;
                Some(json!({"state":"ready","items":rows}))
            }
            Self::Invocation { invocation_id } => {
                if data["invocation_id"].as_str()? != invocation_id {
                    return None;
                }
                let str_field = |key: &str| match &data[key] {
                    Value::Null => Some(Value::Null),
                    Value::String(s)
                        if bounded_text(s, 256) && !s.chars().any(char::is_control) =>
                    {
                        Some(Value::String(s.clone()))
                    }
                    _ => None,
                };
                Some(json!({
                    "state":"ready",
                    "invocationId":invocation_id,
                    "employeeId":str_field("employee_id")?,
                    "taskId":str_field("task_id")?,
                    "resourceId":str_field("resource_id")?,
                    "modelRef":str_field("model_ref")?,
                    "unit":str_field("unit")?,
                    "reserved":money(&data["reserved"])?,
                    "settled":money(&data["settled"])?,
                    "cost":money(&data["cost"])?,
                }))
            }
        }
    }
}

fn project_task_detail(body: &[u8], id: &str) -> Option<Value> {
    let envelope: Value = serde_json::from_slice(body).ok()?;
    let row = &envelope["data"];
    if envelope["code"].as_u64()? != 0 || row["id"].as_str()? != id {
        return None;
    }
    let refs = row["artifact_refs"]
        .as_array()?
        .iter()
        .map(|item| Some(json!({"id":item["id"].as_str()?,"version":item["version_id"].as_str()?})))
        .collect::<Option<Vec<_>>>()?;
    Some(
        json!({"state":"ready","id":id,"status":row["status"].as_str()?,
        "stage":row["stage"].as_str()?,"artifacts":refs}),
    )
}

// Only the fields rendered by the workspace leave the native boundary.
fn project_task_page(body: &[u8]) -> Option<Value> {
    let envelope: Value = serde_json::from_slice(body).ok()?;
    if envelope["code"].as_u64()? != 0 {
        return None;
    }
    let data = envelope["data"].as_object()?;
    let cursor = match data.get("next_cursor")? {
        Value::Null => None,
        Value::String(s) if !s.is_empty() && s.len() <= 2048 => Some(s),
        _ => return None,
    };
    let items = data.get("items")?.as_array()?;
    if items.len() > 20 {
        return None;
    }
    let items = items
        .iter()
        .map(|row| {
            Some(
                json!({"id":row["id"].as_str()?,"kind":row["kind"].as_str()?,
            "status":row["status"].as_str()?,"stage":row["stage"].as_str()?,
            "updatedAt":row["updated_at"].as_str()?}),
            )
        })
        .collect::<Option<Vec<_>>>()?;
    Some(json!({"state":"ready","items":items,"nextCursor":cursor}))
}

// The target /me projection is a UI hint, never an authorization decision.
#[derive(Clone)]
pub(crate) struct CapabilityProjection {
    pub display_name: String,
    pub revision: String,
    pub capabilities: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct VerifiedIdentity {
    pub employee: String,
    pub tenant: String,
    pub environment: String,
    pub profile: String,
    pub expires_at: SystemTime,
    pub projection: Option<CapabilityProjection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireEnvironment {
    environment_ref: String,
    issuer: String,
    audience: String,
    api_versions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WirePrincipal {
    employee_id: String,
    tenant_id: String,
    environment_ref: String,
    expires_at: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireActor {
    employee_id: String,
    tenant_id: String,
    environment_ref: String,
    expires_at: String,
    display_name: String,
    policy_revision: String,
    capabilities: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum WireMe {
    Actor(WireActor),
    Principal(WirePrincipal),
}

impl WireMe {
    fn into_parts(self) -> Result<(WirePrincipal, Option<CapabilityProjection>), LoginError> {
        match self {
            Self::Principal(principal) => Ok((principal, None)),
            Self::Actor(actor) => {
                if actor.display_name.trim().is_empty()
                    || actor.display_name.chars().count() > 256
                    || actor.display_name.chars().any(char::is_control)
                    || !identifier(&actor.policy_revision)
                    || actor.capabilities.len() > 100
                    || !actor.capabilities.iter().all(|value| identifier(value))
                {
                    return Err(LoginError::ControlIdentityMismatch);
                }
                Ok((
                    WirePrincipal {
                        employee_id: actor.employee_id,
                        tenant_id: actor.tenant_id,
                        environment_ref: actor.environment_ref,
                        expires_at: actor.expires_at,
                    },
                    Some(CapabilityProjection {
                        display_name: actor.display_name,
                        revision: actor.policy_revision,
                        capabilities: actor.capabilities,
                    }),
                ))
            }
        }
    }
}

fn verify_control_with(
    profile: &ManagedProfile,
    session: &NativeSession,
    deadline: Instant,
    canceled: &dyn Fn() -> bool,
    mut fetch: impl FnMut(Url, Option<header::HeaderValue>) -> Result<Vec<u8>, LoginError>,
) -> Result<VerifiedIdentity, LoginError> {
    use LoginError::{
        ControlIdentityMismatch as Mismatch, ControlIdentityUnavailable as Unavailable,
    };
    let url = |path| {
        profile
            .control_origin
            .join(path)
            .map_err(|_| LoginError::InvalidProfile)
    };
    check(deadline, canceled)?;
    let environment: WireEnvironment =
        decode(&fetch(url("/api/v2/environment")?, None)?).map_err(|_| Unavailable)?;
    let issuer = environment
        .issuer
        .strip_suffix('/')
        .unwrap_or(&environment.issuer);
    if managed_origin(issuer, &profile.environment).ok().as_ref() != Some(&profile.issuer)
        || environment.audience != "control-plane-api"
        || environment.environment_ref != profile.environment
        || environment.api_versions.as_slice() != ["v2"]
    {
        return Err(Mismatch);
    }
    check(deadline, canceled)?;
    session
        .validate(SystemTime::now())
        .map_err(|_| LoginError::Expired)?;
    let mut authorization =
        header::HeaderValue::from_str(&format!("Bearer {}", session.access_token))
            .map_err(|_| Mismatch)?;
    authorization.set_sensitive(true);
    let reply = fetch(url("/api/v2/me")?, Some(authorization))?;
    check(deadline, canceled)?;
    verify_me(profile, session, &reply)
}

fn verify_me(
    profile: &ManagedProfile,
    session: &NativeSession,
    bytes: &[u8],
) -> Result<VerifiedIdentity, LoginError> {
    use LoginError::ControlIdentityMismatch as Mismatch;
    let me: WireMe = decode(bytes).map_err(|_| LoginError::ControlIdentityUnavailable)?;
    let (principal, projection) = me.into_parts()?;
    if !identifier(&principal.employee_id)
        || principal.tenant_id != profile.tenant
        || principal.environment_ref != profile.environment
    {
        return Err(Mismatch);
    }
    let expires_at = timestamp(&principal.expires_at)
        .map_err(|_| Mismatch)?
        .min(timestamp(&session.access_expires_at).map_err(|_| Mismatch)?);
    if expires_at <= SystemTime::now() {
        return Err(LoginError::Expired);
    }
    Ok(VerifiedIdentity {
        employee: principal.employee_id,
        tenant: principal.tenant_id,
        environment: principal.environment_ref,
        profile: profile.id.clone(),
        expires_at,
        projection,
    })
}

struct Post<'a> {
    endpoint: Url,
    key: &'a str,
    proof: Option<header::HeaderValue>,
    body: Value,
    expected: StatusCode,
    failure: LoginError,
}

struct WireResponse {
    location: Option<String>,
    bytes: Vec<u8>,
}

async fn read_wire(
    mut response: reqwest::Response,
    expected: StatusCode,
) -> Result<WireResponse, ()> {
    let location = response_metadata(response.status(), response.headers(), expected)?;
    if response
        .content_length()
        .is_some_and(|n| n > MAX_RESPONSE as u64)
    {
        return Err(());
    }
    let mut bytes = Vec::new();
    while let Some(part) = response.chunk().await.map_err(|_| ())? {
        if part.len() > MAX_RESPONSE - bytes.len() {
            return Err(());
        }
        bytes.extend_from_slice(&part);
    }
    Ok(WireResponse { location, bytes })
}

// 仅 /me 的明确权限故障可进入已核验会话的降级路径；其他 503 不是空权限。
fn permission_failure(status: StatusCode, body: &[u8]) -> LoginError {
    if status == StatusCode::SERVICE_UNAVAILABLE {
        if let Ok(value) = serde_json::from_slice::<Value>(body) {
            if value["code"].as_u64() == Some(503002)
                && value.get("data").is_some_and(Value::is_null)
                && value["message"].as_str().is_some_and(|s| !s.is_empty())
            {
                return LoginError::PermissionUnavailable;
            }
        }
    }
    LoginError::ControlIdentityUnavailable
}

fn response_metadata(
    status: StatusCode,
    headers: &header::HeaderMap,
    expected: StatusCode,
) -> Result<Option<String>, ()> {
    let mut content = headers.get_all(header::CONTENT_TYPE).iter();
    let media = content.next().ok_or(())?.to_str().map_err(|_| ())?;
    if status != expected
        || content.next().is_some()
        || !media
            .split(';')
            .next()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
    {
        return Err(());
    }
    let mut locations = headers.get_all(header::LOCATION).iter();
    match (expected, locations.next(), locations.next()) {
        (StatusCode::CREATED, Some(location), None) => {
            let location = location.to_str().map_err(|_| ())?;
            if location.is_empty() || location.len() > 2048 {
                return Err(());
            }
            Ok(Some(location.to_owned()))
        }
        (StatusCode::OK | StatusCode::SERVICE_UNAVAILABLE, None, None) => Ok(None),
        _ => Err(()),
    }
}

async fn await_wire<T>(
    deadline: Instant,
    canceled: &dyn Fn() -> bool,
    future: impl Future<Output = T>,
) -> Result<T, LoginError> {
    check(deadline, canceled)?;
    let mut ticker = tokio::time::interval(POLL_CANCEL);
    let timeout = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline));
    tokio::pin!(future, timeout);
    loop {
        tokio::select! {
            biased;
            _ = &mut timeout => return Err(LoginError::Expired),
            _ = ticker.tick() => check(deadline, canceled)?,
            value = &mut future => { check(deadline, canceled)?; return Ok(value); }
        }
    }
}

fn decode<T: DeserializeOwned>(body: &[u8]) -> Result<T, ()> {
    let result: Envelope<T> = serde_json::from_slice(body).map_err(|_| ())?;
    if result.code == 0 {
        Ok(result.data)
    } else {
        Err(())
    }
}

fn timestamp(value: &str) -> Result<SystemTime, ()> {
    let value = OffsetDateTime::parse(value, &Rfc3339).map_err(|_| ())?;
    let seconds = u64::try_from(value.unix_timestamp()).map_err(|_| ())?;
    UNIX_EPOCH
        .checked_add(Duration::new(seconds, value.nanosecond()))
        .ok_or(())
}

fn token(value: &str) -> bool {
    let bare = value.trim_end_matches('=');
    value.len() <= 16_384
        && !bare.is_empty()
        && bare
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._~+/-".contains(&b))
}

impl NativeSession {
    fn validate(&self, now: SystemTime) -> Result<(), ()> {
        let (access, refresh, session) = (
            timestamp(&self.access_expires_at)?,
            timestamp(&self.refresh_expires_at)?,
            timestamp(&self.session_expires_at)?,
        );
        if identifier(&self.session_id)
            && self.token_type == "Bearer"
            && token(&self.access_token)
            && token(&self.refresh_token)
            && self.access_token != self.refresh_token
            && now < access
            && now < refresh
            && access <= session
            && refresh <= session
        {
            Ok(())
        } else {
            Err(())
        }
    }
}

fn proof_header(value: &str) -> Result<header::HeaderValue, LoginError> {
    let mut parts = value.split('.');
    if value.len() > 8192
        || !(0..3).all(|_| parts.next().is_some_and(|p| base64url(p, 1, 8192)))
        || parts.next().is_some()
    {
        return Err(LoginError::InvalidAttempt);
    }
    let mut value = header::HeaderValue::from_str(value).map_err(|_| LoginError::InvalidAttempt)?;
    value.set_sensitive(true);
    Ok(value)
}

impl<P: DeviceProofProvider> IdentityAdapter for HttpsIdentityAdapter<P> {
    type Session = NativeSession;

    fn create(
        &self,
        request: TransactionRequest<'_>,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<Transaction, LoginError> {
        if request.connection_id != self.connection {
            return Err(LoginError::InvalidProfile);
        }
        self.admit(
            &request.endpoint,
            "login-transactions",
            request.device_thumbprint,
            request.idempotency_key,
        )?;
        let reply = self.post(Post {
            endpoint: request.endpoint, key: request.idempotency_key, proof: None, expected: StatusCode::CREATED,
            failure: LoginError::TransactionUnavailable,
            body: json!({"connection_id":request.connection_id, "redirect_uri":request.redirect_uri,
                "client_state":request.state, "code_challenge":request.challenge, "device_key_thumbprint":request.device_thumbprint}),
        }, deadline, canceled)?;
        let tx: WireTransaction =
            decode(&reply.bytes).map_err(|_| LoginError::TransactionUnavailable)?;
        Ok(Transaction {
            id: tx.login_transaction_id,
            authorization_url: tx.authorization_url,
            location: reply.location.ok_or(LoginError::TransactionUnavailable)?,
            expires_at: timestamp(&tx.expires_at)
                .map_err(|_| LoginError::TransactionUnavailable)?,
        })
    }

    fn exchange(
        &self,
        request: ExchangeRequest<'_>,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<NativeSession, LoginError> {
        check(deadline, canceled)?;
        self.admit(
            &request.endpoint,
            "session-exchanges",
            request.device_thumbprint,
            request.idempotency_key,
        )?;
        let proof = self
            .proof
            .sign_exchange(&request.endpoint, deadline, canceled)?;
        let reply = self.post(Post {
            endpoint: request.endpoint, key: request.idempotency_key, proof: Some(proof_header(&proof)?),
            expected: StatusCode::OK, failure: LoginError::ExchangeUnavailable,
            body: json!({"login_transaction_id":request.transaction_id, "exchange_code":request.code, "code_verifier":request.verifier}),
        }, deadline, canceled)?;
        let session: NativeSession =
            decode(&reply.bytes).map_err(|_| LoginError::ExchangeUnavailable)?;
        session
            .validate(SystemTime::now())
            .map_err(|_| LoginError::ExchangeUnavailable)?;
        Ok(session)
    }
}
